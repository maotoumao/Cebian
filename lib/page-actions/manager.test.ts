import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { PAGE_ACTION_KIND, type QuickPromptListing } from '@/lib/page-actions/types';

const EXT_ID = 'cebian-test';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;

const sidePanelOpen = vi.fn<(opts: { windowId: number }) => Promise<void>>();
const getContexts = vi.fn(async () => [] as { windowId: number }[]);

let manager: typeof import('./manager');
let queue: typeof import('./quick-prompt-queue');

/** 扩展页（侧边栏）与内容脚本两种 sender。 */
const extensionPage = { id: EXT_ID, url: `${EXT_ORIGIN}sidepanel.html` };
const contentScript = { id: EXT_ID, url: 'https://example.test/', tab: { id: 9, windowId: 1 } };

/**
 * 模拟一条 runtime 消息到达 background，返回 sendResponse 收到的值：同步回复直接取；监听器返回
 * true（异步回复）时等它回复；都没有就是 undefined。
 */
async function deliver(msg: unknown, sender: object): Promise<unknown> {
  let responded = false;
  let response: unknown;
  let resolve!: (v: unknown) => void;
  const later = new Promise((r) => (resolve = r));
  const results = await fakeBrowser.runtime.onMessage.trigger(msg, sender, (r: unknown) => {
    responded = true;
    response = r;
    resolve(r);
  });
  if (responded) return response;
  return results.some((r: unknown) => r === true) ? later : undefined;
}

const list = async (windowId: number, sender: object = extensionPage) =>
  ((await deliver({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId }, sender)) as QuickPromptListing).prompts;

const confirm = (windowId: number, ids: string[], sender: object = extensionPage) =>
  deliver({ kind: PAGE_ACTION_KIND, type: 'confirm_quick_prompts', windowId, ids }, sender);

const page = (title: string) => ({ text: 'Summarize', tabId: 9, url: `https://example.test/${title}`, title });

beforeEach(async () => {
  vi.clearAllMocks();
  fakeBrowser.reset();
  sidePanelOpen.mockResolvedValue(undefined);
  // fakeBrowser 不实现端口事件；本文件只测一次性消息
  vi.spyOn(fakeBrowser.runtime.onConnect, 'addListener').mockImplementation(() => {});
  vi.stubGlobal('chrome', {
    ...fakeBrowser,
    sidePanel: { open: sidePanelOpen },
    runtime: {
      ...fakeBrowser.runtime,
      id: EXT_ID,
      getURL: (path: string) => `${EXT_ORIGIN}${path}`,
      getContexts,
    },
  });
  vi.resetModules();
  manager = await import('./manager');
  queue = await import('./quick-prompt-queue');
  manager.setupPageActions({
    runStream: async () => ({}),
    materializeHandoff: async () => {},
    onContentPresent: () => {},
  });
});

describe('openSidePanel', () => {
  it('同步调用 sidePanel.open，成功时报告 true', async () => {
    const opened = manager.openSidePanel(3);
    // 不经任何 await 就已发出打开请求（保住用户手势）
    expect(sidePanelOpen).toHaveBeenCalledWith({ windowId: 3 });
    await expect(opened).resolves.toBe(true);
  });

  it('打开失败时回滚开启态：之后的悬浮球 toggle 会再去打开，而不是当它开着去关', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 对账挂起不返回，只看 openSidePanel 自己的回滚
    getContexts.mockReturnValue(new Promise(() => {}));
    sidePanelOpen.mockRejectedValueOnce(new Error('needs user gesture'));
    await expect(manager.openSidePanel(3)).resolves.toBe(false);

    await deliver({ kind: PAGE_ACTION_KIND, type: 'toggle_sidepanel' }, { ...contentScript, tab: { id: 9, windowId: 3 } });
    expect(sidePanelOpen).toHaveBeenCalledTimes(2);
  });

  it('打开成功后开启态保留：再 toggle 是关闭（不再调用 open）', async () => {
    getContexts.mockReturnValue(new Promise(() => {}));
    await manager.openSidePanel(3);
    await deliver({ kind: PAGE_ACTION_KIND, type: 'toggle_sidepanel' }, { ...contentScript, tab: { id: 9, windowId: 3 } });
    expect(sidePanelOpen).toHaveBeenCalledTimes(1);
  });

  it('面板已开着时再从别的入口打开，不会因 getContexts 报 windowId=-1 丢掉开启态', async () => {
    // 真实 Chromium 里侧边栏上下文的 windowId 是 -1
    getContexts.mockResolvedValue([{ windowId: -1 }]);
    await deliver({ kind: PAGE_ACTION_KIND, type: 'sidepanel_present', windowId: 3 }, extensionPage);
    await manager.openSidePanel(3);
    await new Promise((r) => setTimeout(r, 0));
    await deliver({ kind: PAGE_ACTION_KIND, type: 'toggle_sidepanel' }, { ...contentScript, tab: { id: 9, windowId: 3 } });
    // toggle 判定为「开着」去关，而不是再打开一次
    expect(sidePanelOpen).toHaveBeenCalledTimes(1);
  });
});

describe('待发提问的消息握手（#95）', () => {
  it('按窗口暂存；侧边栏读取不删，确认后才删', async () => {
    await queue.enqueueQuickPrompt(1, page('a'));
    await queue.enqueueQuickPrompt(1, page('b'));
    await queue.enqueueQuickPrompt(2, page('c'));

    const first = await list(1);
    expect(first.map((p) => p.title)).toEqual(['a', 'b']);
    expect(new Set(first.map((p) => p.id)).size).toBe(2);
    // 只读：再读一次还在
    expect((await list(1)).map((p) => p.title)).toEqual(['a', 'b']);
    expect((await list(2)).map((p) => p.title)).toEqual(['c']);

    await confirm(1, [first[0].id]);
    expect((await list(1)).map((p) => p.title)).toEqual(['b']);
    await confirm(1, [first[1].id]);
    expect(await list(1)).toEqual([]);
    // 别的窗口不受影响
    expect((await list(2)).map((p) => p.title)).toEqual(['c']);
  });

  it('只接受扩展页：内容脚本读不到（空列表）也删不掉', async () => {
    await queue.enqueueQuickPrompt(1, page('secret'));
    expect(await list(1, contentScript)).toEqual([]);
    // 伪造前缀的扩展 id 也不行
    expect(await list(1, { id: EXT_ID, url: `chrome-extension://${EXT_ID}evil/x.html` })).toEqual([]);

    const [p] = await list(1);
    await confirm(1, [p.id], contentScript);
    expect((await list(1)).map((x) => x.title)).toEqual(['secret']);
  });

  it('带 instanceId 的读取会占用：别的实例读不到，并拿到占用到期的补查间隔', async () => {
    await queue.enqueueQuickPrompt(1, page('a'));
    const mine = (await deliver(
      { kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 1, instanceId: 'panel-A' },
      extensionPage,
    )) as QuickPromptListing;
    expect(mine.prompts.map((p) => p.title)).toEqual(['a']);
    const other = (await deliver(
      { kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 1, instanceId: 'panel-B' },
      extensionPage,
    )) as QuickPromptListing;
    expect(other.prompts).toEqual([]);
    expect(other.recheckInMs).toBeGreaterThan(0);
  });

  it('暂停只接受扩展页；扩展页暂停后读取带 paused 标记', async () => {
    await queue.enqueueQuickPrompt(1, page('a'));
    const [p] = await list(1);
    const pause = (sender: object) => deliver({ kind: PAGE_ACTION_KIND, type: 'pause_quick_prompt', windowId: 1, id: p.id }, sender);
    expect(await pause(contentScript)).toBe(false);
    expect((await list(1))[0].paused).toBeUndefined();
    expect(await pause(extensionPage)).toBe(true);
    expect((await list(1))[0].paused).toBe(true);
  });
});
