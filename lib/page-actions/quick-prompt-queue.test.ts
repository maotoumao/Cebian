import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

let queue: typeof import('./quick-prompt-queue');

const page = (title: string) => ({ text: 'Summarize', tabId: 9, url: `https://example.test/${title}`, title });
const titles = async (windowId: number, instanceId?: string) =>
  (await queue.listQuickPrompts(windowId, instanceId)).prompts.map((p) => p.title);

/** 模拟 SW 被回收后重启：模块内存（含串行化锁）全部重来，session 存储保留。 */
async function restartServiceWorker() {
  vi.resetModules();
  queue = await import('./quick-prompt-queue');
}

beforeEach(async () => {
  fakeBrowser.reset();
  vi.resetModules();
  queue = await import('./quick-prompt-queue');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('待发提问队列（#95）', () => {
  it('暂存时广播「有待发提问」通知', async () => {
    const seen: unknown[] = [];
    fakeBrowser.runtime.onMessage.addListener((m) => {
      seen.push(m);
    });
    await queue.enqueueQuickPrompt(4, page('a'));
    await vi.waitFor(() => expect(seen).toContainEqual({ kind: 'cebian_quick_prompts_pending', windowId: 4 }));
  });

  it('侧边栏迟迟不来取时只保留最近 5 条', async () => {
    for (const title of ['1', '2', '3', '4', '5', '6', '7']) await queue.enqueueQuickPrompt(1, page(title));
    expect(await titles(1)).toEqual(['3', '4', '5', '6', '7']);
  });

  it('并发的暂存 / 读取 / 确认串行执行，不互相覆盖', async () => {
    await Promise.all(['a', 'b', 'c'].map((t) => queue.enqueueQuickPrompt(1, page(t))));
    const { prompts } = await queue.listQuickPrompts(1, undefined);
    expect(prompts.map((p) => p.title).sort()).toEqual(['a', 'b', 'c']);
    await Promise.all([
      queue.removeConfirmedQuickPrompts(1, [prompts[0].id]),
      queue.enqueueQuickPrompt(1, page('d')),
      queue.removeConfirmedQuickPrompts(1, [prompts[1].id]),
    ]);
    expect(await titles(1)).toEqual([prompts[2].title, 'd']);
  });

  it('存在 session 存储里：SW 重启（模块内存清空）后仍能读到，占用状态也还在', async () => {
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.listQuickPrompts(1, 'panel-A');
    await restartServiceWorker();
    expect(await titles(1, 'panel-B')).toEqual([]);
    expect(await titles(1, 'panel-A')).toEqual(['a']);
    expect(Object.keys(await fakeBrowser.storage.session.get('pendingQuickPrompts'))).toEqual(['pendingQuickPrompts']);
  });

  it('60 秒内没发出的提问过期丢弃，不会在以后打开侧边栏时冒出来', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('old'));
    vi.advanceTimersByTime(59_000);
    await queue.enqueueQuickPrompt(1, page('new'));
    expect(await titles(1)).toEqual(['old', 'new']);
    vi.advanceTimersByTime(2_000);
    expect(await titles(1)).toEqual(['new']);
    vi.advanceTimersByTime(60_000);
    expect(await titles(1)).toEqual([]);
  });

  it('被侧边栏读走后有效期放宽到 5 分钟（用户可能去设置里补凭据），之后照样过期', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.listQuickPrompts(1, 'panel-A');
    vi.advanceTimersByTime(4 * 60_000);
    expect(await titles(1, 'panel-A')).toEqual(['a']);
    // 续读会把 5 分钟从这一刻重新算起
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(await titles(1, 'panel-A')).toEqual([]);
  });

  it('只看不占的读取不放宽有效期', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.listQuickPrompts(1, undefined);
    vi.advanceTimersByTime(60_001);
    expect(await titles(1)).toEqual([]);
  });

  it('被一个实例读走后，占用期内别的实例读不到；占用方可重读续期，确认即删', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    const [mine] = (await queue.listQuickPrompts(1, 'panel-A')).prompts;
    expect(mine.title).toBe('a');
    expect(await titles(1, 'panel-B')).toEqual([]);
    // 只看不占的读取（应用级判断）同样看不到别人占着的
    expect(await titles(1)).toEqual([]);
    vi.advanceTimersByTime(8_000);
    expect(await titles(1, 'panel-A')).toEqual(['a']);
    vi.advanceTimersByTime(8_000);
    // 续期过，16 秒时仍归 A
    expect(await titles(1, 'panel-B')).toEqual([]);
    await queue.removeConfirmedQuickPrompts(1, [mine.id]);
    expect(await titles(1, 'panel-A')).toEqual([]);
  });

  it('被别人占着时告诉读取方多久后占用到期；到期后读取方接手', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.listQuickPrompts(1, 'panel-A');
    vi.advanceTimersByTime(3_000);
    const blocked = await queue.listQuickPrompts(1, 'panel-B');
    expect(blocked.prompts).toEqual([]);
    expect(blocked.recheckInMs).toBe(7_000);
    // 应用级只看不占的读取也拿到补查间隔
    expect((await queue.listQuickPrompts(1, undefined)).recheckInMs).toBe(7_000);
    // 占用方没人续期（被关掉了）：到期后 B 读到并占用
    vi.advanceTimersByTime(7_001);
    const taken = await queue.listQuickPrompts(1, 'panel-B');
    expect(taken.prompts.map((p) => p.title)).toEqual(['a']);
    expect(taken.recheckInMs).toBeUndefined();
    expect(await titles(1, 'panel-A')).toEqual([]);
  });

  it('没有提问被别人占着时不带补查间隔', async () => {
    expect((await queue.listQuickPrompts(1, 'panel-A')).recheckInMs).toBeUndefined();
    await queue.enqueueQuickPrompt(1, page('a'));
    expect((await queue.listQuickPrompts(1, 'panel-A')).recheckInMs).toBeUndefined();
  });

  it('暂停标记持久化：SW 重启后读到的仍是已暂停，占用被释放，别的实例可以接手', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    const [p] = (await queue.listQuickPrompts(1, 'panel-A')).prompts;
    expect(p.paused).toBeUndefined();
    await queue.markQuickPromptPaused(1, p.id);
    await restartServiceWorker();
    const seen = await queue.listQuickPrompts(1, 'panel-B');
    expect(seen.prompts).toEqual([{ ...p, paused: true }]);
    expect(seen.recheckInMs).toBeUndefined();
    // 暂停时有效期放宽到 5 分钟
    vi.advanceTimersByTime(4 * 60_000);
    expect((await queue.listQuickPrompts(1, undefined, { peek: true })).prompts.map((x) => x.paused)).toEqual([true]);
  });

  it('只暂停指定的那条，其余不受影响', async () => {
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.enqueueQuickPrompt(1, page('b'));
    const [a] = (await queue.listQuickPrompts(1, undefined, { peek: true })).prompts;
    await queue.markQuickPromptPaused(1, a.id);
    expect((await queue.listQuickPrompts(1, undefined, { peek: true })).prompts.map((x) => [x.title, !!x.paused])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });

  it('peek 读取：本实例自己占用的提问照常可见、不产生补查间隔，也不占用 / 续期', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.listQuickPrompts(1, 'panel-A');
    const own = await queue.listQuickPrompts(1, 'panel-A', { peek: true });
    expect(own.prompts.map((x) => x.title)).toEqual(['a']);
    expect(own.recheckInMs).toBeUndefined();
    // 别的实例 peek：看不到、拿到补查间隔
    const other = await queue.listQuickPrompts(1, 'panel-B', { peek: true });
    expect(other.prompts).toEqual([]);
    expect(other.recheckInMs).toBe(10_000);
    // peek 不续期：10 秒后 A 的占用到期，B 能接手
    vi.advanceTimersByTime(5_000);
    await queue.listQuickPrompts(1, 'panel-A', { peek: true });
    vi.advanceTimersByTime(5_001);
    expect((await queue.listQuickPrompts(1, 'panel-B')).prompts.map((x) => x.title)).toEqual(['a']);
  });

  it('已暂停提问的有效期固定为暂停时刻 + 5 分钟：聊天页反复占用读取也不延长', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    const [p] = (await queue.listQuickPrompts(1, 'panel-A')).prompts;
    await queue.markQuickPromptPaused(1, p.id);
    // 每分钟占用读取一次、再重复标记暂停，都不续期
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(60_000);
      expect(await titles(1, 'panel-A')).toEqual(['a']);
      await queue.markQuickPromptPaused(1, p.id);
    }
    vi.advanceTimersByTime(60_001);
    expect(await titles(1, 'panel-A')).toEqual([]);
  });

  it('未暂停的提问仍按占用续期（对照）', async () => {
    vi.useFakeTimers();
    await queue.enqueueQuickPrompt(1, page('a'));
    for (let i = 0; i < 6; i++) {
      expect(await titles(1, 'panel-A')).toEqual(['a']);
      vi.advanceTimersByTime(60_000);
    }
    expect(await titles(1, 'panel-A')).toEqual(['a']);
  });
});
