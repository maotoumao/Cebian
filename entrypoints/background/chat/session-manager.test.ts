// prompt() 里录制 HAR 的落盘时机：被拒绝的提交不写，写了但没发出去的要删掉。
// agent 会话用最小假对象顶替（只覆盖 prompt() 这条路径读到的字段），工作目录走真实 VFS。
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { RecordingAttachment } from '@/lib/agent/attachments';
import { vfs } from '@/lib/persistence/vfs';
import { sessionManager } from './session-manager';
import { sessionStore } from './session-store';
import { composeSystemPrompt, composeUserMessage } from '../agent/prompt-composer';

vi.mock('../agent/prompt-composer', () => ({
  composeUserMessage: vi.fn(async (text: string) => text),
  composeSystemPrompt: vi.fn(async () => 'system'),
}));

const SID = '00000000-0000-4000-8000-0000000000aa';
const HAR_FILE = `/workspaces/${SID}/recordings/recording-x.har`;

const recording = (): RecordingAttachment => ({
  type: 'recording',
  name: 'recording-x.json',
  sizeBytes: 2,
  eventCount: 1,
  durationMs: 100,
  json: '{}',
  networkCount: 1,
  har: { name: 'recording-x.har', json: '{"log":{}}' },
});

type FakeSession = ReturnType<typeof fakeSession>;
function fakeSession(phase: 'idle' | 'running' | 'preparing', isStreaming = false) {
  const session = {
    sessionId: SID,
    sessionCreated: true,
    phase: phase as string,
    modelKey: 'p/m',
    preamble: { systemPrompt: '', tools: [] },
    treeChain: Promise.resolve() as Promise<void>,
    agent: {
      state: { model: { contextWindow: 100_000 }, thinkingLevel: 'off', messages: [], isStreaming },
      // 与 pi-agent-core 一致：调用时同步读当前的进行中状态
      prompt: vi.fn(() => {
        if (session.agent.state.isStreaming) return Promise.reject(new Error('Agent is already processing a prompt.'));
        return Promise.resolve();
      }),
      steer: vi.fn(),
    },
    toolCtx: { hasPending: () => false, cancelAll: vi.fn() },
    permissionBridge: { getPending: () => null, cancel: vi.fn() },
  };
  return session;
}

// prompt() 里用到的私有成员
const internals = sessionManager as unknown as {
  sessions: Map<string, FakeSession>;
  getOrCreateAgent: () => Promise<FakeSession>;
};

function install(session: FakeSession): void {
  internals.sessions.set(SID, session);
  vi.spyOn(internals, 'getOrCreateAgent').mockResolvedValue(session);
}

beforeEach(async () => {
  fakeBrowser.reset();
  await vfs.rm(`/workspaces/${SID}`, { recursive: true, force: true });
  vi.spyOn(sessionStore, 'loadMeta').mockResolvedValue({ id: SID } as Awaited<ReturnType<typeof sessionStore.loadMeta>>);
});

afterEach(() => {
  internals.sessions.delete(SID);
  vi.restoreAllMocks();
});

describe('prompt() 与录制 HAR', () => {
  it('正常发出：HAR 写进工作目录，消息里带相对路径', async () => {
    const session = fakeSession('idle');
    install(session);
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(HAR_FILE)).toBe(true);
    const [, sent] = vi.mocked(composeUserMessage).mock.calls.at(-1)!;
    expect(sent[0]).toMatchObject({ harPath: 'recordings/recording-x.har' });
    expect(sent[0]).not.toHaveProperty('har');
    expect(session.agent.prompt).toHaveBeenCalledOnce();
  });

  it('会话正忙（重试准备中）时提交被丢弃，不写 HAR', async () => {
    install(fakeSession('preparing'));
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(`/workspaces/${SID}`)).toBe(false);
  });

  it('写完之后被取消：HAR 被删掉，不派发', async () => {
    const session = fakeSession('idle');
    install(session);
    // 模拟 cancel() 在组装系统提示词期间落地（idle 拆除分支把会话移出表）
    vi.mocked(composeSystemPrompt).mockImplementationOnce(async () => {
      internals.sessions.delete(SID);
      return 'system';
    });
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(HAR_FILE)).toBe(false);
    expect(session.agent.prompt).not.toHaveBeenCalled();
  });

  it('撞上进行中的一轮（过期 IPC）：prompt 照旧报错，HAR 被删掉', async () => {
    install(fakeSession('running', true));
    await expect(sessionManager.prompt(SID, 'hi', [recording()])).rejects.toThrow(/already processing/);
    expect(await vfs.exists(HAR_FILE)).toBe(false);
  });

  it('同一份录制重复提交、后一次撞上进行中的一轮：只删后一次的文件，前一条消息的 HAR 保留', async () => {
    const session = fakeSession('idle');
    install(session);
    await sessionManager.prompt(SID, 'hi', [recording()]);
    session.phase = 'running';
    session.agent.state.isStreaming = true;
    await expect(sessionManager.prompt(SID, 'hi', [recording()])).rejects.toThrow(/already processing/);
    expect(await vfs.exists(HAR_FILE)).toBe(true);
    expect(await vfs.readdir(`/workspaces/${SID}/recordings`)).toEqual(['recording-x.har']);
  });

  it('写入之后的步骤抛错：HAR 被删掉，错误照常抛出', async () => {
    install(fakeSession('idle'));
    vi.mocked(composeSystemPrompt).mockRejectedValueOnce(new Error('boom'));
    await expect(sessionManager.prompt(SID, 'hi', [recording()])).rejects.toThrow('boom');
    expect(await vfs.exists(HAR_FILE)).toBe(false);
  });

  it('写入期间会话被删除：重建出来的工作目录一并删掉', async () => {
    vi.mocked(sessionStore.loadMeta).mockResolvedValue(undefined);
    install(fakeSession('idle'));
    vi.mocked(composeSystemPrompt).mockImplementationOnce(async () => {
      internals.sessions.delete(SID);
      return 'system';
    });
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(`/workspaces/${SID}`)).toBe(false);
  });
});

// #68：模型在会话存活期间失效（额外模型被删 / 参照下架），发送前按最新配置重新解析，解析不出就拒绝，
// 不拿活 agent 缓存的旧模型对象发出去
describe('同一模型失效后拒绝派发', () => {
  const TURN = { model: { provider: 'p', modelId: 'm' }, thinkingLevel: 'off' as const };
  const resolver = () =>
    vi.spyOn(sessionManager as unknown as { resolveSessionModel: () => Promise<unknown> }, 'resolveSessionModel');
  // 报错文案走 chrome.i18n：fake-browser 没实现，按 key 原样返回（扩展消息名把 `.` 换成 `_`）
  beforeEach(() => {
    vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key: string) => key);
  });

  function rewindable(session: FakeSession) {
    return Object.assign(session, {
      entryIds: ['u1', 'a1'],
      committedCount: 2,
      tree: { moveLane: vi.fn() },
      agent: Object.assign(session.agent, {
        state: Object.assign(session.agent.state, {
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
            { role: 'assistant', content: [{ type: 'text', text: 'yo' }], timestamp: 2 },
          ],
        }),
        continue: vi.fn(),
      }),
    });
  }

  it('prompt：同一模型解析不出 → 报 modelUnavailable，不派发', async () => {
    const session = fakeSession('idle');
    install(session);
    resolver().mockResolvedValue(null);
    await expect(sessionManager.prompt(SID, 'hi', [], TURN)).rejects.toThrow(/modelUnavailable/);
    expect(session.agent.prompt).not.toHaveBeenCalled();
  });

  it('prompt：同一模型解析出新配置 → 用新对象派发', async () => {
    const session = fakeSession('idle');
    install(session);
    const fresh = { contextWindow: 200_000, id: 'm' };
    resolver().mockResolvedValue({ model: fresh, provider: 'p', modelId: 'm' });
    await sessionManager.prompt(SID, 'hi', [], TURN);
    expect(session.agent.state.model).toBe(fresh);
    expect(session.agent.prompt).toHaveBeenCalledOnce();
  });

  it('retry / 编辑重发：同一模型解析不出 → 回卷之前就报错，树与转录不动', async () => {
    const session = rewindable(fakeSession('idle'));
    install(session);
    resolver().mockResolvedValue(null);
    await expect(sessionManager.retry(SID, TURN)).rejects.toThrow(/modelUnavailable/);
    await expect(sessionManager.editMessage(SID, 'u1', 'edited', TURN)).rejects.toThrow(/modelUnavailable/);
    expect(session.tree.moveLane).not.toHaveBeenCalled();
    expect(session.agent.continue).not.toHaveBeenCalled();
    expect(session.agent.state.messages).toHaveLength(2);
    expect(session.phase).toBe('idle');
  });

  it('排队消息出队：模型解析不出 → 不派发，放回队首并暂停', async () => {
    const session = fakeSession('idle');
    install(session);
    resolver().mockResolvedValue(null);
    const queued = internals as unknown as {
      dispatchQueued: (sid: string, p: unknown) => Promise<void>;
      getQueueState?: never;
    };
    await queued.dispatchQueued(SID, { id: 'q1', text: 'queued', attachments: [], turn: TURN });
    expect(session.agent.prompt).not.toHaveBeenCalled();
    const state = sessionManager.getQueueState(SID);
    expect(state.paused).toBe(true);
    expect(state.queue.map((q) => q.text)).toEqual(['queued']);
  });

  it('手动压缩：会话模型解析不出 → 拒绝压缩', async () => {
    const session = fakeSession('idle');
    install(session);
    resolver().mockResolvedValue(null);
    await expect(sessionManager.compact(SID)).rejects.toThrow(/modelUnavailable/);
    expect(session.phase).toBe('idle');
  });

  it('手动压缩：过期点击（运行中）静默放弃，不报错也不解析模型', async () => {
    const session = fakeSession('running');
    install(session);
    const resolve = resolver().mockResolvedValue(null);
    await expect(sessionManager.compact(SID)).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
    expect(session.phase).toBe('running');
  });

  it('手动压缩：解析期间入链的树操作（切分支）先落定，压缩才往下判定', async () => {
    const session = fakeSession('idle');
    install(session);
    const order: string[] = [];
    resolver().mockImplementation(async () => {
      // 模拟解析期间切分支过了 idle 检查、把操作挂上树链
      session.treeChain = new Promise<void>((done) => setTimeout(() => {
        order.push(`switch-branch(phase=${session.phase})`);
        done();
      }, 20));
      return { model: { contextWindow: 100_000 }, provider: 'p', modelId: 'm' };
    });
    vi.spyOn(sessionManager as unknown as { pushContextUsage: () => void }, 'pushContextUsage')
      .mockImplementation(() => { order.push('compact-decided'); });
    await sessionManager.compact(SID);
    expect(order).toEqual(['switch-branch(phase=idle)', 'compact-decided']);
  });

  it('手动压缩：解析期间会话开跑 / 换了模型 / 被替换 → 静默放弃，即使解析失败也不报错', async () => {
    for (const mutate of [
      (s: FakeSession) => { s.phase = 'running'; },
      (s: FakeSession) => { s.modelKey = 'p/other'; },
      () => { internals.sessions.set(SID, fakeSession('idle')); },
    ]) {
      const session = fakeSession('idle');
      install(session);
      resolver().mockImplementation(async () => {
        mutate(session);
        return null;
      });
      await expect(sessionManager.compact(SID)).resolves.toBeUndefined();
      vi.mocked(internals.getOrCreateAgent).mockRestore();
    }
  });
});

