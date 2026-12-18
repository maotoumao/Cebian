// prompt() 里录制 HAR 的落盘时机：被拒绝的提交不写，写了但没发出去的要删掉。
// agent 会话用最小假对象顶替（只覆盖 prompt() 这条路径读到的字段），工作目录走真实 VFS。
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { RecordingAttachment } from '@/lib/agent/attachments';
import { vfs } from '@/lib/persistence/vfs';
import { sessionManager } from './session-manager';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { toSessionRecord, type SessionBackupRecord } from '@/lib/persistence/db';
import type { RestoreStrategy } from '@/lib/backup/types';
import { sessionStore } from './session-store';
import { sessionWriteGate } from './session-write-gate';
import { broadcastToViewers } from './viewers';
import { composeSystemPrompt, composeUserMessage } from '../agent/prompt-composer';

// 只记录广播（等待提示 / 复位帧），转发给真实实现
vi.mock('./viewers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./viewers')>();
  return { ...actual, broadcastToViewers: vi.fn(actual.broadcastToViewers) };
});

vi.mock('../agent/prompt-composer', () => ({
  composeUserMessage: vi.fn(async (text: string) => text),
  composeSystemPrompt: vi.fn(async () => 'system'),
}));

/** 一次完成的会话恢复（进入独占 → 提交 → 离开），同 backup-handler 的 PREPARE / COMMIT / FINISH。 */
async function applyRestore(records: SessionBackupRecord[], strategy: RestoreStrategy) {
  const lease = await sessionManager.beginRestore(strategy === 'replace' ? null : new Set(records.map((r) => r.id)));
  try {
    return await lease.commit(records, strategy);
  } finally {
    lease.release();
  }
}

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

describe('备份恢复：会话写入独占内停下相关会话再提交（#101，真实 sessionStore）', () => {
  const user = (text: string, timestamp: number) =>
    ({ role: 'user', content: [{ type: 'text', text }], timestamp }) as unknown as AgentMessage;
  const reply = (text: string, timestamp: number, stopReason = 'stop') =>
    ({ role: 'assistant', content: [{ type: 'text', text }], stopReason, timestamp }) as unknown as AgentMessage;
  const texts = (messages: AgentMessage[]) =>
    messages.map((m) => ((m as unknown as { content: { text: string }[] }).content[0]?.text ?? ''));

  type Live = Awaited<ReturnType<typeof installLive>>;
  const mgr = sessionManager as unknown as {
    sessions: Map<string, unknown>;
    creating: Map<string, Promise<unknown>>;
    pendingStarts: Map<string, object>;
    queues: Map<string, unknown>;
    queueFor(id: string): { enqueue(p: unknown): void; paused: boolean; view(): { id: string }[] };
    getOrCreateAgent(id: string): Promise<Live>;
    createAgent(id: string): Promise<Live>;
    syncTail(s: Live): Promise<void>;
  };
  const repo = (sessionStore as unknown as { repo: { evict(id: string): void } }).repo;
  /** 模拟冷启动：丢掉树缓存，下次 open 重放盘上日志 */
  const coldOpen = async (id: string) => {
    repo.evict(id);
    return sessionStore.open(id);
  };
  const ids: string[] = [];

  async function createSession(messages: AgentMessage[] = [user('q1', 1), reply('a1', 2)]) {
    const id = crypto.randomUUID();
    ids.push(id);
    await sessionStore.createWithMessages(
      { id, title: 'S', model: 'm', provider: 'p', userInstructions: '', thinkingLevel: 'off' },
      messages,
    );
    return id;
  }

  /** 装一个持有会话真实树句柄的活 agent（假对象，只覆盖停止 / 拆除 / 落树读到的字段）。
   *  `running`：abort 时像 pi 一样补一条 aborted 标记并结束这一轮。 */
  async function installLive(id: string, phase: 'idle' | 'running' | 'compacting' = 'idle') {
    const loaded = (await sessionStore.open(id))!;
    const live = {
      sessionId: id,
      sessionCreated: true,
      phase: phase as string,
      modelKey: 'p/m',
      compactingInTurn: false,
      compactionController: undefined as AbortController | undefined,
      stopping: undefined as true | undefined,
      tree: loaded.tree,
      entryIds: [...loaded.entryIds],
      committedCount: loaded.record.messages.length,
      treeChain: Promise.resolve() as Promise<void>,
      agent: {
        state: { messages: [...loaded.record.messages], isStreaming: phase === 'running' },
        abort: vi.fn(() => {
          if (!live.agent.state.isStreaming) return;
          live.agent.state.messages.push(reply('stopped', 5, 'aborted'));
          live.agent.state.isStreaming = false;
        }),
        waitForIdle: vi.fn(async () => {}),
        peekQueuedMessages: () => [],
        clearSteeringQueue: vi.fn(),
        prompt: vi.fn(),
        steer: vi.fn(),
      },
      unsubscribeAgent: vi.fn(),
      toolCtx: { dispose: vi.fn(), hasPending: () => false, cancelAll: vi.fn() },
      permissionBridge: { cancel: vi.fn(), getPending: () => null },
    };
    mgr.sessions.set(id, live);
    return live;
  }

  const restoreRecord = (id: string, text: string) => ({
    ...toSessionRecord({ id, createdAt: 1, updatedAt: Date.now() + 60_000, messages: [user(text, 3)] }),
    title: 'S',
  });
  const enqueue = (id: string, text: string) => mgr.queueFor(id).enqueue({ id: crypto.randomUUID(), text, attachments: [], turn: {} });
  const deferred = <T = void>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  };

  beforeEach(() => {
    // 用真实的 loadMeta（文件级 beforeEach 把它 mock 成「总在」）
    vi.mocked(sessionStore.loadMeta).mockRestore();
    vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key: string) => key);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const id of ids.splice(0)) {
      mgr.sessions.delete(id);
      mgr.queues.delete(id);
      mgr.creating.delete(id);
      mgr.pendingStarts.delete(id);
    }
  });

  /** 恢复后从库冷建 agent，再追加一轮并经 manager 的树链落库 */
  async function continueAfterRestore(id: string) {
    vi.spyOn(mgr, 'createAgent').mockImplementation(async (sid: string) => {
      const fresh = await installLive(sid);
      return fresh;
    });
    const fresh = await mgr.getOrCreateAgent(id);
    fresh.agent.state.messages.push(user('q-next', 10), reply('a-next', 11));
    await mgr.syncTail(fresh);
  }

  it('运行中的会话被合并覆盖：先停下（排队消息暂停保留），提交后拆掉 agent；续发写在恢复后的树上，冷重开完整', async () => {
    const id = await createSession();
    const live = await installLive(id, 'running');
    enqueue(id, 'queued-1');
    const applied = await applyRestore([restoreRecord(id, 'restored')], 'merge');
    expect(applied.rewritten).toEqual(new Set([id]));
    expect(live.agent.abort).toHaveBeenCalled();
    // 拆掉了：订阅走冷加载，读到恢复后的内容
    expect(sessionManager.getSessionState(id)).toBeNull();
    expect(texts((await sessionStore.open(id))!.record.messages)).toEqual(['restored']);
    expect(sessionManager.getQueueState(id)).toMatchObject({ paused: true, queue: [{ text: 'queued-1' }] });
    await continueAfterRestore(id);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['restored', 'q-next', 'a-next']);
  });

  it('运行中的会话被替换覆盖：同样先停下再提交，续发与冷重开正常', async () => {
    const id = await createSession();
    const live = await installLive(id, 'running');
    await applyRestore([restoreRecord(id, 'restored')], 'replace');
    expect(live.agent.abort).toHaveBeenCalled();
    expect(sessionManager.getSessionState(id)).toBeNull();
    await continueAfterRestore(id);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['restored', 'q-next', 'a-next']);
  });

  it('空闲的活 agent 所在会话被覆盖：提交后拆掉它（队列保留），下次操作在恢复后的树上重建', async () => {
    const id = await createSession();
    const live = await installLive(id);
    enqueue(id, 'queued-1');
    await applyRestore([restoreRecord(id, 'restored')], 'merge');
    expect(live.agent.abort).toHaveBeenCalled();
    expect(live.unsubscribeAgent).toHaveBeenCalled();
    expect(mgr.sessions.has(id)).toBe(false);
    expect(sessionManager.getQueueState(id).queue).toHaveLength(1);
    await continueAfterRestore(id);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['restored', 'q-next', 'a-next']);
  });

  it('合并时备份里没有的会话不受影响：运行中的不停、树缓存与 agent 都保留', async () => {
    const id = await createSession();
    const live = await installLive(id, 'running');
    const other = await createSession();
    await applyRestore([restoreRecord(other, 'restored')], 'merge');
    expect(live.agent.abort).not.toHaveBeenCalled();
    expect(mgr.sessions.get(id)).toBe(live);
    live.agent.state.messages.push(reply('a2', 6));
    await mgr.syncTail(live);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['q1', 'a1', 'a2']);
  });

  it('恢复前一刻用户点了停止：等停止收尾落定再提交，之后读到的是恢复后的内容', async () => {
    const id = await createSession();
    const live = await installLive(id, 'running');
    const settle = deferred();
    live.agent.waitForIdle.mockImplementation(() => settle.promise);
    const stop = sessionManager.cancel(id);
    const restore = applyRestore([restoreRecord(id, 'restored')], 'merge');
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    await new Promise((r) => setTimeout(r, 80));
    expect(applyAll).not.toHaveBeenCalled();
    settle.resolve();
    await stop;
    await restore;
    expect(mgr.sessions.has(id)).toBe(false);
    expect(texts((await sessionStore.open(id))!.record.messages)).toEqual(['restored']);
    await continueAfterRestore(id);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['restored', 'q-next', 'a-next']);
  });

  it('替换后备份里没有当前会话：不重建空会话，排队消息随会话丢弃、不会发出', async () => {
    const id = await createSession();
    await installLive(id, 'running');
    enqueue(id, 'queued-1');
    const other = await createSession();
    const createAgent = vi.spyOn(mgr, 'createAgent');
    await applyRestore([restoreRecord(other, 'restored')], 'replace');
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionManager.getQueueState(id)).toEqual({ queue: [], paused: false });
    expect(mgr.sessions.has(id)).toBe(false);
    expect(createAgent).not.toHaveBeenCalled();
    expect(await sessionStore.loadMeta(id)).toBeUndefined();
  });

  it('prompt 启动中（已进入共享写入）时恢复：等它的共享写入结束才提交', async () => {
    const id = await createSession();
    let failSetup!: (err: Error) => void;
    vi.spyOn(mgr, 'getOrCreateAgent').mockImplementation(() => new Promise<Live>((_, reject) => { failSetup = reject; }));
    const sending = sessionManager.prompt(id, 'hi');
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    const restore = applyRestore([restoreRecord(id, 'restored')], 'merge');
    await new Promise((r) => setTimeout(r, 80));
    expect(applyAll).not.toHaveBeenCalled();
    failSetup(new Error('setup failed'));
    await expect(sending).rejects.toThrow('setup failed');
    await restore;
    expect(applyAll).toHaveBeenCalledOnce();
    expect(sessionWriteGate.sharedCount).toBe(0);
  });

  it('agent 创建中 / 压缩中时恢复：等创建落定、压缩被中止并复位后才提交', async () => {
    const creatingId = await createSession();
    const pendingCreate = deferred();
    mgr.creating.set(creatingId, pendingCreate.promise);
    const compactingId = await createSession();
    const compacting = await installLive(compactingId, 'compacting');
    const controller = new AbortController();
    compacting.compactionController = controller;
    // 压缩的 owner 收到 abort 后稍后才复位（cancel 对 compacting 只发 abort 就返回）
    controller.signal.addEventListener('abort', () => {
      setTimeout(() => { compacting.phase = 'idle'; compacting.compactionController = undefined; }, 40);
    });
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    const restore = applyRestore([], 'replace');
    await new Promise((r) => setTimeout(r, 80));
    expect(controller.signal.aborted).toBe(true);
    expect(applyAll).not.toHaveBeenCalled();
    mgr.creating.delete(creatingId);
    pendingCreate.resolve();
    await restore;
    expect(applyAll).toHaveBeenCalledOnce();
  });

  it('恢复期间：发送 / 重试 / 编辑 / 压缩 / 切分支 / 立即发送排队都等恢复提交后再继续，不报恢复错误', async () => {
    const restoring = await createSession();
    const other = await createSession();
    // 一个创建中的 agent 让恢复停在等待阶段
    const blocker = deferred();
    mgr.creating.set(restoring, blocker.promise);
    let committed = false;
    const real = sessionStore.applyAll.bind(sessionStore);
    vi.spyOn(sessionStore, 'applyAll').mockImplementation(async (records, strategy) => {
      const out = await real(records, strategy);
      committed = true;
      return out;
    });
    const restore = applyRestore([restoreRecord(restoring, 'restored')], 'merge');
    // 每个操作真正开始碰会话时记下恢复是否已提交，然后在这里结束它
    const startedAfterCommit: boolean[] = [];
    vi.spyOn(mgr, 'getOrCreateAgent').mockImplementation(async () => {
      startedAfterCommit.push(committed);
      throw new Error('stop-here');
    });
    const load = vi.spyOn(sessionStore, 'load');
    enqueue(other, 'queued-1');
    const queuedId = mgr.queueFor(other).view()[0].id;
    const ops = [
      sessionManager.prompt(other, 'hi'),
      sessionManager.retry(other),
      sessionManager.editMessage(other, 'e1', 'x'),
      sessionManager.switchBranch(other, 'e1'),
      sessionManager.sendQueuedNow(other, queuedId),
      sessionManager.compact(other),
    ].map((op) => op.then(() => 'ok', (err: Error) => err.message));
    await new Promise((r) => setTimeout(r, 80));
    expect(startedAfterCommit).toEqual([]);
    expect(load).not.toHaveBeenCalledWith(other);
    mgr.creating.delete(restoring);
    blocker.resolve();
    await restore;
    const outcomes = await Promise.all(ops);
    // 全部在提交之后才开始，没有一个因「正在恢复」被拒
    expect(startedAfterCommit.length).toBeGreaterThanOrEqual(5);
    expect(startedAfterCommit.every(Boolean)).toBe(true);
    expect(outcomes.join()).not.toMatch(/restore/i);
    expect(sessionWriteGate.sharedCount).toBe(0);
    expect(sessionWriteGate.closed).toBe(false);
  });

  it('在途的共享写入没结束：恢复等它，结束后才提交', async () => {
    const id = await createSession();
    const leave = await sessionWriteGate.enterShared();
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    const restore = applyRestore([restoreRecord(id, 'restored')], 'merge');
    await new Promise((r) => setTimeout(r, 80));
    expect(applyAll).not.toHaveBeenCalled();
    leave();
    await restore;
    expect(applyAll).toHaveBeenCalledOnce();
  });

  it('连续两次恢复串行：第二次等第一次提交完才开始', async () => {
    const order: string[] = [];
    const first = deferred();
    const real = sessionStore.applyAll.bind(sessionStore);
    vi.spyOn(sessionStore, 'applyAll')
      .mockImplementationOnce(async (records, strategy) => {
        order.push('first:start');
        await first.promise;
        const out = await real(records, strategy);
        order.push('first:end');
        return out;
      })
      .mockImplementationOnce(async (records, strategy) => {
        order.push('second:start');
        return real(records, strategy);
      });
    const a = applyRestore([], 'merge');
    const b = applyRestore([], 'merge');
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['first:start']);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
    expect(sessionWriteGate.closed).toBe(false);
  });

  it('事务失败：离开独占，排队消息保持暂停，会话可继续使用', async () => {
    const id = await createSession();
    const live = await installLive(id);
    enqueue(id, 'queued-1');
    vi.spyOn(sessionStore, 'applyAll').mockRejectedValueOnce(new Error('transaction failed'));
    await expect(applyRestore([restoreRecord(id, 'restored')], 'merge')).rejects.toThrow('transaction failed');
    expect(sessionWriteGate.closed).toBe(false);
    expect(sessionManager.getQueueState(id).paused).toBe(true);
    // 空闲的 agent 没被停、也没被拆，树仍是原来的
    expect(mgr.sessions.get(id)).toBe(live);
    live.agent.state.messages.push(user('q2', 6));
    await mgr.syncTail(live);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['q1', 'a1', 'q2']);
  });

  it('等不到会话停下：超时放弃恢复、什么都不写，并离开独占', async () => {
    const id = await createSession();
    // 压缩中且收到 abort 也不复位
    const stuck = await installLive(id, 'compacting');
    stuck.compactionController = new AbortController();
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const restore = applyRestore([restoreRecord(id, 'restored')], 'merge');
      const outcome = expect(restore).rejects.toThrow(/restoreStopTimeout/);
      await vi.advanceTimersByTimeAsync(10_100);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
    expect(applyAll).not.toHaveBeenCalled();
    expect(sessionWriteGate.closed).toBe(false);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['q1', 'a1']);
  });

  it('在途共享写入一直不结束：超时放弃、什么都不写', async () => {
    const id = await createSession();
    const leave = await sessionWriteGate.enterShared();
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const restore = applyRestore([restoreRecord(id, 'restored')], 'merge');
      const outcome = expect(restore).rejects.toThrow(/restoreStopTimeout/);
      await vi.advanceTimersByTimeAsync(10_100);
      await outcome;
    } finally {
      vi.useRealTimers();
      leave();
    }
    expect(applyAll).not.toHaveBeenCalled();
    expect(sessionWriteGate.closed).toBe(false);
  });

  it('树写落定（flushAll）挂起：同一期限内超时放弃、什么都不写', async () => {
    const id = await createSession();
    vi.spyOn(sessionManager, 'flushAll').mockImplementation(() => new Promise(() => {}));
    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const restore = applyRestore([restoreRecord(id, 'restored')], 'merge');
      const outcome = expect(restore).rejects.toThrow(/restoreStopTimeout/);
      await vi.advanceTimersByTimeAsync(10_100);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
    expect(applyAll).not.toHaveBeenCalled();
    expect(sessionWriteGate.closed).toBe(false);
    expect(texts((await coldOpen(id))!.record.messages)).toEqual(['q1', 'a1']);
  });

  it('beginRestore 租约：进入后新的发送等待；提交后离开，发送才继续', async () => {
    const id = await createSession();
    const lease = await sessionManager.beginRestore(new Set([id]));
    let started = false;
    vi.spyOn(mgr, 'getOrCreateAgent').mockImplementation(async () => {
      started = true;
      throw new Error('stop-here');
    });
    const sending = sessionManager.prompt(id, 'hi');
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toBe(false);
    await lease.commit([restoreRecord(id, 'restored')], 'merge');
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toBe(false);
    lease.release();
    lease.release();
    await expect(sending).rejects.toThrow('stop-here');
    expect(started).toBe(true);
    await expect(lease.commit([], 'merge')).rejects.toThrow(/released/);
  });

  describe('恢复期间等待中的发送 / 重试 / 编辑可被停止', () => {
    const frames = (sessionId: string) =>
      vi.mocked(broadcastToViewers).mock.calls
        .filter(([id]) => id === sessionId)
        .map(([, msg]) => msg as { type: string; waiting?: boolean; messages?: AgentMessage[] });

    beforeEach(() => vi.mocked(broadcastToViewers).mockClear());

    it('发送在等恢复：广播等待提示；点停止后复位成库里的转录，恢复结束后也不派发', async () => {
      const id = await createSession();
      const lease = await sessionManager.beginRestore(new Set());
      const getOrCreate = vi.spyOn(mgr, 'getOrCreateAgent');
      const sending = sessionManager.prompt(id, 'hi');
      await new Promise((r) => setTimeout(r, 10));
      expect(frames(id)).toEqual([{ type: 'restore_wait', sessionId: id, waiting: true }]);
      expect(sessionManager.isWaitingForRestore(id)).toBe(true);

      await sessionManager.cancel(id);
      const afterCancel = frames(id);
      expect(afterCancel[1]).toEqual({ type: 'restore_wait', sessionId: id, waiting: false });
      expect(afterCancel[2]).toMatchObject({ type: 'agent_end', sessionId: id });
      expect(texts(afterCancel[2].messages!)).toEqual(['q1', 'a1']);
      expect(sessionManager.isWaitingForRestore(id)).toBe(false);

      lease.release();
      await expect(sending).resolves.toBe(false);
      expect(getOrCreate).not.toHaveBeenCalled();
      expect(sessionWriteGate.sharedCount).toBe(0);
      expect(mgr.pendingStarts.has(id)).toBe(false);
    });

    it('新对话的第一条在等恢复时被停止：复位成空转录，不建会话', async () => {
      const id = crypto.randomUUID();
      const lease = await sessionManager.beginRestore(null);
      const sending = sessionManager.prompt(id, 'first');
      await new Promise((r) => setTimeout(r, 10));
      await sessionManager.cancel(id);
      expect(frames(id).at(-1)).toEqual({ type: 'agent_end', sessionId: id, messages: [] });
      lease.release();
      await expect(sending).resolves.toBe(false);
      expect(await sessionStore.loadMeta(id)).toBeUndefined();
    });

    it('重试 / 编辑在等恢复时被停止：不回卷、不重跑', async () => {
      const id = await createSession();
      const lease = await sessionManager.beginRestore(new Set());
      const getOrCreate = vi.spyOn(mgr, 'getOrCreateAgent');
      const retrying = sessionManager.retry(id);
      const editing = sessionManager.editMessage(id, 'e1', 'x');
      await new Promise((r) => setTimeout(r, 10));
      await sessionManager.cancel(id);
      lease.release();
      await retrying;
      await editing;
      expect(getOrCreate).not.toHaveBeenCalled();
      expect(texts((await coldOpen(id))!.record.messages)).toEqual(['q1', 'a1']);
    });

    it('没被停止：恢复结束时撤掉等待提示，照常继续；继续后报错就给所有观看者复位', async () => {
      const id = await createSession();
      const lease = await sessionManager.beginRestore(new Set());
      vi.spyOn(mgr, 'getOrCreateAgent').mockRejectedValue(new Error('stop-here'));
      const sending = sessionManager.prompt(id, 'hi');
      await new Promise((r) => setTimeout(r, 10));
      lease.release();
      await expect(sending).rejects.toThrow('stop-here');
      // 错误只回给发起的窗口；旁观的窗口靠这次复位退出运行态
      await vi.waitFor(() => expect(frames(id)).toHaveLength(3));
      expect(frames(id).slice(0, 2)).toEqual([
        { type: 'restore_wait', sessionId: id, waiting: true },
        { type: 'restore_wait', sessionId: id, waiting: false },
      ]);
      expect(frames(id)[2]).toMatchObject({ type: 'agent_end', sessionId: id });
      expect(texts(frames(id)[2].messages!)).toEqual(['q1', 'a1']);
    });

    it('没等过恢复的发送报错：不额外广播复位（错误回给发起的窗口即可）', async () => {
      const id = await createSession();
      vi.spyOn(mgr, 'getOrCreateAgent').mockRejectedValue(new Error('stop-here'));
      await expect(sessionManager.prompt(id, 'hi')).rejects.toThrow('stop-here');
      await new Promise((r) => setTimeout(r, 10));
      expect(frames(id)).toEqual([]);
    });

    it('重试在等过恢复后报错：同样给所有观看者复位（有活 agent 时用它的转录）', async () => {
      const id = await createSession();
      const live = await installLive(id);
      live.agent.state.messages.push(user('q-live', 3));
      const lease = await sessionManager.beginRestore(new Set());
      vi.spyOn(mgr, 'getOrCreateAgent').mockRejectedValue(new Error('stop-here'));
      const retrying = sessionManager.retry(id);
      await new Promise((r) => setTimeout(r, 10));
      lease.release();
      await expect(retrying).rejects.toThrow('stop-here');
      await vi.waitFor(() => expect(frames(id).at(-1)).toMatchObject({ type: 'agent_end', sessionId: id }));
      expect(texts(frames(id).at(-1)!.messages!)).toEqual(['q1', 'a1', 'q-live']);
    });

    it('发送在等恢复时又排队一条：等前一条派发出去后才入队，先发的先到', async () => {
      const id = await createSession();
      const lease = await sessionManager.beginRestore(new Set());
      const starting = deferred();
      const order: string[] = [];
      vi.spyOn(mgr, 'getOrCreateAgent')
        .mockImplementationOnce(async () => {
          order.push('A');
          await starting.promise;
          throw new Error('A-failed');
        })
        .mockImplementationOnce(async () => {
          order.push('B');
          throw new Error('B-failed');
        });
      const sending = sessionManager.prompt(id, 'A');
      await new Promise((r) => setTimeout(r, 10));
      const queuing = sessionManager.prompt(id, 'B', [], undefined, undefined, 'queue');
      await new Promise((r) => setTimeout(r, 10));
      lease.release();
      await new Promise((r) => setTimeout(r, 10));
      // A 还在准备（没派发出去）：B 还没往下走，不会抢在 A 前面
      expect(order).toEqual(['A']);
      expect(sessionManager.getQueueState(id).queue).toEqual([]);
      starting.resolve();
      await expect(sending).rejects.toThrow('A-failed');
      // A 没跑起来、会话空闲：B 照常作为普通发送派发（排在 A 之后）
      await expect(queuing).rejects.toThrow('B-failed');
      expect(order).toEqual(['A', 'B']);
    });

    it('发送在等恢复时又排队一条，前一条派发出去后：这条进队列排在它后面', async () => {
      const id = await createSession();
      const live = await installLive(id);
      // startPrompt 读到的字段（同文件顶部的 fakeSession）
      Object.assign(live, { preamble: { systemPrompt: '', tools: [] } });
      Object.assign(live.agent.state, { model: { contextWindow: 100_000 }, thinkingLevel: 'off' });
      vi.spyOn(mgr, 'getOrCreateAgent').mockResolvedValue(live);
      const lease = await sessionManager.beginRestore(new Set());
      const sending = sessionManager.prompt(id, 'A');
      await new Promise((r) => setTimeout(r, 10));
      const queuing = sessionManager.prompt(id, 'B', [], undefined, undefined, 'queue');
      await new Promise((r) => setTimeout(r, 10));
      // A 派发出去后 agent 进入运行
      live.agent.prompt.mockImplementation(() => {
        live.phase = 'running';
        live.agent.state.isStreaming = true;
        return new Promise(() => {});
      });
      lease.release();
      await expect(queuing).resolves.toBe(true);
      expect(live.agent.prompt).toHaveBeenCalledTimes(1);
      expect(sessionManager.getQueueState(id).queue.map((q) => q.text)).toEqual(['B']);
      void sending;
    });

    it('新对话首条在等恢复时又排队一条，随后点了停止：这条随首条一起作罢，不留孤儿队列', async () => {
      const id = crypto.randomUUID();
      ids.push(id);
      const lease = await sessionManager.beginRestore(null);
      const getOrCreate = vi.spyOn(mgr, 'getOrCreateAgent');
      const sending = sessionManager.prompt(id, 'first');
      await new Promise((r) => setTimeout(r, 10));
      const queuing = sessionManager.prompt(id, 'B', [], undefined, undefined, 'queue');
      await new Promise((r) => setTimeout(r, 10));
      await sessionManager.cancel(id);
      lease.release();
      await expect(sending).resolves.toBe(false);
      await expect(queuing).resolves.toBe(false);
      expect(mgr.queues.has(id)).toBe(false);
      expect(sessionManager.getQueueState(id).queue).toEqual([]);
      expect(getOrCreate).not.toHaveBeenCalled();
      expect(await sessionStore.loadMeta(id)).toBeUndefined();
      expect(sessionWriteGate.sharedCount).toBe(0);
    });

    it('上一条在等待中被停止后读库抛错：排队那条报错，但共享计数照样释放', async () => {
      const id = crypto.randomUUID();
      ids.push(id);
      const lease = await sessionManager.beginRestore(null);
      const sending = sessionManager.prompt(id, 'first');
      await new Promise((r) => setTimeout(r, 10));
      const queuing = sessionManager.prompt(id, 'B', [], undefined, undefined, 'queue');
      await new Promise((r) => setTimeout(r, 10));
      await sessionManager.cancel(id);
      vi.spyOn(sessionStore, 'loadMeta').mockRejectedValueOnce(new Error('db down'));
      lease.release();
      await expect(sending).resolves.toBe(false);
      await expect(queuing).rejects.toThrow('db down');
      expect(sessionWriteGate.sharedCount).toBe(0);
    });

    it('发送在等恢复时又排队一条，随后点了停止：排队的那条暂停保留，不会发出', async () => {
      const id = await createSession();
      const lease = await sessionManager.beginRestore(new Set());
      const getOrCreate = vi.spyOn(mgr, 'getOrCreateAgent');
      const sending = sessionManager.prompt(id, 'A');
      await new Promise((r) => setTimeout(r, 10));
      const queuing = sessionManager.prompt(id, 'B', [], undefined, undefined, 'queue');
      await new Promise((r) => setTimeout(r, 10));
      await sessionManager.cancel(id);
      lease.release();
      await expect(sending).resolves.toBe(false);
      await expect(queuing).resolves.toBe(true);
      const state = sessionManager.getQueueState(id);
      expect(state.queue.map((q) => q.text)).toEqual(['B']);
      expect(state.paused).toBe(true);
      expect(getOrCreate).not.toHaveBeenCalled();
    });

    it('排队 / 插话不登记可取消的等待（没有运行态与停止键），恢复结束后照常入队', async () => {
      const id = await createSession();
      const live = await installLive(id, 'running');
      const lease = await sessionManager.beginRestore(new Set());
      const queuing = sessionManager.prompt(id, 'later', [], undefined, undefined, 'queue');
      await new Promise((r) => setTimeout(r, 10));
      expect(sessionManager.isWaitingForRestore(id)).toBe(false);
      lease.release();
      await expect(queuing).resolves.toBe(true);
      expect(sessionManager.getQueueState(id).queue.map((q) => q.text)).toEqual(['later']);
      expect(live.agent.prompt).not.toHaveBeenCalled();
    });
  });
});
