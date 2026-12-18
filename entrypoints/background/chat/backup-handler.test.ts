import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  BACKUP_RESTORE_PORT,
  BACKUP_APPLY_PREPARE,
  BACKUP_APPLY_FINISH,
  BACKUP_APPLY_CHUNK,
  BACKUP_APPLY_COMMIT,
  type BackupResponse,
} from '@/lib/backup/sources/sessions';
import { latestSessionRestore } from '@/lib/persistence/session-restore';
import { registerBackupHandler } from './backup-handler';

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => boolean | undefined;
type ConnectListener = (port: chrome.runtime.Port) => void;

const mocks = vi.hoisted(() => ({
  applyAll: vi.fn(),
  flushAll: vi.fn(),
  acquireKeepAlive: vi.fn(),
  releaseKeepAlive: vi.fn(),
  beginRestore: vi.fn(),
  leaseCommit: vi.fn(),
  leaseRelease: vi.fn(),
}));

vi.mock('./session-store', () => ({
  sessionStore: {
    flushAll: mocks.flushAll,
  },
}));

vi.mock('../lifecycle/keepalive', () => ({
  acquireKeepAlive: mocks.acquireKeepAlive,
  releaseKeepAlive: mocks.releaseKeepAlive,
}));

vi.mock('./session-manager', () => ({
  sessionManager: {
    flushAll: mocks.flushAll,
    beginRestore: mocks.beginRestore,
  },
}));

const SESSION = {
  id: '11111111-1111-4111-8111-111111111111',
  createdAt: 1,
  updatedAt: 2,
  messages: [],
};

const PAGE_SENDER: chrome.runtime.MessageSender = { id: chrome.runtime.id, url: chrome.runtime.getURL('/sidepanel.html') };

let listener: MessageListener;
let connectListener: ConnectListener;

function send<T>(message: object, sender: chrome.runtime.MessageSender = PAGE_SENDER): Promise<BackupResponse<T>> {
  return new Promise((resolve) => {
    listener(message, sender, (response) => {
      resolve(response as BackupResponse<T>);
    });
  });
}

/** 恢复专用端口的替身。自己调 `disconnect()` 不触发自己的 onDisconnect（同 Chrome）；`drop()` 模拟对端断开。 */
function fakePort(sender: chrome.runtime.MessageSender = PAGE_SENDER) {
  const messageListeners = new Set<(msg: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  const replies: BackupResponse<void>[] = [];
  const port = {
    name: BACKUP_RESTORE_PORT,
    sender,
    postMessage: vi.fn((msg: BackupResponse<void>) => { replies.push(msg); }),
    disconnect: vi.fn(),
    onMessage: {
      addListener: (fn: (msg: unknown) => void) => messageListeners.add(fn),
      removeListener: (fn: (msg: unknown) => void) => messageListeners.delete(fn),
    },
    onDisconnect: {
      addListener: (fn: () => void) => disconnectListeners.add(fn),
      removeListener: (fn: () => void) => disconnectListeners.delete(fn),
    },
  };
  return {
    port,
    replies,
    emit: (msg: unknown) => { for (const fn of [...messageListeners]) fn(msg); },
    drop: () => { for (const fn of [...disconnectListeners]) fn(); },
  };
}

/** 连上恢复端口并 PREPARE，等到第一条回复。 */
async function prepare(
  nonce: string,
  strategy: 'merge' | 'replace' = 'merge',
  sessionIds: string[] = [],
  sender?: chrome.runtime.MessageSender,
) {
  const fake = fakePort(sender);
  connectListener(fake.port as unknown as chrome.runtime.Port);
  fake.emit({ type: BACKUP_APPLY_PREPARE, nonce, strategy, sessionIds });
  await vi.waitFor(() => expect(fake.replies.length).toBeGreaterThan(0), { interval: 1 });
  return { ...fake, reply: fake.replies[0], finish: () => fake.emit({ type: BACKUP_APPLY_FINISH }) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  fakeBrowser.reset();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key: string) => key);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.applyAll.mockResolvedValue({ written: 0, skipped: 0, cleared: false });
  // mocks.applyAll 只给出回页面的 result；被写入的会话按 result 推出来（写了 = 本次传入的记录）
  mocks.leaseCommit.mockImplementation(async (records: { id: string }[], strategy: string) => {
    const result = await mocks.applyAll(records, strategy);
    return { result, rewritten: new Set(result.written > 0 ? records.map((r) => r.id) : []) };
  });
  mocks.beginRestore.mockResolvedValue({ commit: mocks.leaseCommit, release: mocks.leaseRelease });
  vi.spyOn(chrome.runtime.onMessage, 'addListener').mockImplementation((registered) => {
    listener = registered as MessageListener;
  });
  vi.spyOn(chrome.runtime.onConnect, 'addListener').mockImplementation((registered) => {
    connectListener = registered as ConnectListener;
  });
  registerBackupHandler();
}

describe('registerBackupHandler 分块提交', () => {
  beforeEach(setup);

  it('接受以标签页打开的扩展页面（#87）', async () => {
    const tab = { id: 7 } as chrome.tabs.Tab;
    const tabSender = { id: chrome.runtime.id, url: chrome.runtime.getURL('/settings.html'), tab };
    expect((await prepare('from-tab', 'merge', [], tabSender)).reply).toEqual({ ok: true, value: undefined });
    expect(await send({ type: BACKUP_APPLY_CHUNK, nonce: 'from-tab', records: [SESSION] }, tabSender))
      .toEqual({ ok: true, value: undefined });
  });

  it('拒绝内容脚本发来的 backup 消息与恢复端口', async () => {
    const tab = { id: 7 } as chrome.tabs.Tab;
    const contentSender = { id: chrome.runtime.id, url: 'https://example.com/', tab };
    const response = await send({ type: BACKUP_APPLY_CHUNK, nonce: 'from-content', records: [SESSION] }, contentSender);
    expect(response.ok).toBe(false);

    const fake = fakePort(contentSender);
    connectListener(fake.port as unknown as chrome.runtime.Port);
    expect(fake.port.disconnect).toHaveBeenCalledOnce();
    fake.emit({ type: BACKUP_APPLY_PREPARE, nonce: 'from-content', strategy: 'replace', sessionIds: [] });
    await flush();
    expect(mocks.beginRestore).not.toHaveBeenCalled();
    expect(mocks.acquireKeepAlive).not.toHaveBeenCalled();
  });

  it('没 PREPARE 过的 nonce：CHUNK 与 COMMIT 一律拒绝，不会提交', async () => {
    expect(await send({ type: BACKUP_APPLY_CHUNK, nonce: 'unprepared', records: [SESSION] })).toEqual({
      ok: false,
      error: 'applyChunk: no prepared restore for nonce',
    });
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce: 'unprepared', expectedCount: 0, strategy: 'replace' })).toEqual({
      ok: false,
      error: 'applyCommit: no prepared restore for nonce',
    });
    expect(mocks.leaseCommit).not.toHaveBeenCalled();
    expect(mocks.acquireKeepAlive).not.toHaveBeenCalled();
  });

  it('独占持有一个 keepalive token：提交后仍持有，FINISH 归还', async () => {
    const restore = await prepare('complete', 'merge', [SESSION.id]);
    expect(mocks.acquireKeepAlive).toHaveBeenCalledTimes(1);
    await send({ type: BACKUP_APPLY_CHUNK, nonce: 'complete', records: [SESSION] });
    const response = await send({ type: BACKUP_APPLY_COMMIT, nonce: 'complete', expectedCount: 1, strategy: 'merge' });
    expect(response.ok).toBe(true);
    expect(mocks.applyAll).toHaveBeenCalledWith([expect.objectContaining({ id: SESSION.id })], 'merge');
    expect(mocks.releaseKeepAlive).not.toHaveBeenCalled();
    restore.finish();
    expect(mocks.acquireKeepAlive).toHaveBeenCalledTimes(1);
    expect(mocks.releaseKeepAlive).toHaveBeenCalledTimes(1);
  });

  it('提交完成后拒绝同 nonce 的 commit 与 chunk 重放', async () => {
    await prepare('replay', 'replace');
    const message = { type: BACKUP_APPLY_COMMIT, nonce: 'replay', expectedCount: 0, strategy: 'replace' };
    expect((await send(message)).ok).toBe(true);
    expect(await send(message)).toEqual({ ok: false, error: 'applyCommit: nonce has already been consumed' });
    expect(await send({ type: BACKUP_APPLY_CHUNK, nonce: 'replay', records: [SESSION] })).toEqual({
      ok: false,
      error: 'applyChunk: nonce has already been consumed',
    });
    expect(mocks.applyAll).toHaveBeenCalledTimes(1);
  });

  it('commit 进行中拒绝同 nonce 的新 chunk 与重复 commit', async () => {
    let finishTransaction!: (value: { written: number; skipped: number; cleared: boolean }) => void;
    mocks.applyAll.mockReturnValueOnce(new Promise((resolve) => {
      finishTransaction = resolve;
    }));
    await prepare('committing', 'merge', [SESSION.id]);
    await send({ type: BACKUP_APPLY_CHUNK, nonce: 'committing', records: [SESSION] });
    const commit = send({ type: BACKUP_APPLY_COMMIT, nonce: 'committing', expectedCount: 1, strategy: 'merge' });
    await vi.waitFor(() => expect(mocks.applyAll).toHaveBeenCalledTimes(1));

    expect(await send({ type: BACKUP_APPLY_CHUNK, nonce: 'committing', records: [SESSION] }))
      .toEqual({ ok: false, error: 'applyChunk: nonce is already committing' });
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce: 'committing', expectedCount: 1, strategy: 'merge' }))
      .toEqual({ ok: false, error: 'applyCommit: nonce is already committing' });

    finishTransaction({ written: 1, skipped: 0, cleared: false });
    expect((await commit).ok).toBe(true);
  });

  it('已结束表淘汰掉最早的 nonce 后，迟到的 commit 仍被拒', async () => {
    const first = await prepare('closed-0', 'replace');
    first.finish();
    for (let i = 1; i <= 256; i += 1) (await prepare(`closed-${i}`, 'replace')).finish();
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce: 'closed-0', expectedCount: 0, strategy: 'replace' })).ok).toBe(false);
    expect(mocks.leaseCommit).not.toHaveBeenCalled();
  });

  it.each([
    { nonce: 'invalid-strategy', expectedCount: 1, strategy: 'invalid', error: 'applyCommit: invalid strategy invalid' },
    { nonce: 'count-mismatch', expectedCount: 2, strategy: 'merge', error: 'applyCommit: expected 2 records but buffered 1' },
  ])('$nonce 校验失败：拒绝提交，缓冲作废', async ({ nonce, expectedCount, strategy, error }) => {
    await prepare(nonce);
    await send({ type: BACKUP_APPLY_CHUNK, nonce, records: [SESSION] });
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce, expectedCount, strategy })).toEqual({ ok: false, error });
    expect(mocks.applyAll).not.toHaveBeenCalled();
    // 不能拿同一个 nonce 修正后再提交
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce, expectedCount: 1, strategy: 'merge' })).ok).toBe(false);
  });
});

describe('registerBackupHandler 恢复后的通知（#101）', () => {
  beforeEach(setup);

  const commitOne = async (nonce: string, strategy: 'merge' | 'replace') => {
    await prepare(nonce, strategy, [SESSION.id]);
    await send({ type: BACKUP_APPLY_CHUNK, nonce, records: [SESSION] });
    return send({ type: BACKUP_APPLY_COMMIT, nonce, expectedCount: 1, strategy });
  };

  it('合并写入了会话：写入带这些 id 的新通知，每次恢复换一个新值', async () => {
    mocks.applyAll.mockResolvedValueOnce({ written: 1, skipped: 0, cleared: false });
    expect((await commitOne('merge-written', 'merge')).ok).toBe(true);
    const first = await latestSessionRestore.getValue();
    expect(first).toEqual({ id: expect.any(String), sessionIds: [SESSION.id] });

    // 每次恢复都换一个新值，监听方才能收到变化
    mocks.applyAll.mockResolvedValueOnce({ written: 1, skipped: 0, cleared: false });
    expect((await commitOne('merge-written-2', 'merge')).ok).toBe(true);
    const second = await latestSessionRestore.getValue();
    expect(second?.id).toEqual(expect.any(String));
    expect(second?.id).not.toBe(first?.id);
  });

  it('替换模式清空了本地（即使一条都没写）：通知的 sessionIds 为 null', async () => {
    mocks.applyAll.mockResolvedValueOnce({ written: 0, skipped: 0, cleared: true });
    await prepare('replace-empty', 'replace');
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce: 'replace-empty', expectedCount: 0, strategy: 'replace' })).ok).toBe(true);
    expect(await latestSessionRestore.getValue()).toEqual({ id: expect.any(String), sessionIds: null });
  });

  it('合并全部跳过（没写也没清）：不写通知', async () => {
    mocks.applyAll.mockResolvedValueOnce({ written: 0, skipped: 1, cleared: false });
    expect((await commitOne('merge-skipped', 'merge')).ok).toBe(true);
    expect(await latestSessionRestore.getValue()).toBeNull();
  });

  it('提交失败或条数校验失败：不写通知', async () => {
    mocks.applyAll.mockRejectedValueOnce(new Error('transaction failed'));
    expect((await commitOne('tx-failed', 'replace')).ok).toBe(false);
    await prepare('count-mismatch', 'replace');
    await send({ type: BACKUP_APPLY_CHUNK, nonce: 'count-mismatch', records: [SESSION] });
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce: 'count-mismatch', expectedCount: 2, strategy: 'replace' })).ok).toBe(false);
    expect(await latestSessionRestore.getValue()).toBeNull();
  });

  it('写通知失败不影响恢复结果', async () => {
    mocks.applyAll.mockResolvedValueOnce({ written: 1, skipped: 0, cleared: false });
    vi.spyOn(latestSessionRestore, 'setValue').mockRejectedValueOnce(new Error('quota'));
    const response = await commitOne('announce-fails', 'merge');
    expect(response).toEqual({ ok: true, value: { written: 1, skipped: 0, cleared: false } });
  });
});

describe('registerBackupHandler 恢复的会话写入独占（端口上的 PREPARE … FINISH，#101）', () => {
  beforeEach(setup);

  const expired = { ok: false, error: expect.stringMatching(/restoreExpired/) };

  it('合并：按备份里的会话 id 进入独占；commit 在这份独占里提交但不离开，FINISH 才离开', async () => {
    const restore = await prepare('p1', 'merge', [SESSION.id]);
    expect(restore.reply).toEqual({ ok: true, value: undefined });
    expect(mocks.beginRestore).toHaveBeenCalledWith(new Set([SESSION.id]));
    mocks.applyAll.mockResolvedValueOnce({ written: 1, skipped: 0, cleared: false });
    await send({ type: BACKUP_APPLY_CHUNK, nonce: 'p1', records: [SESSION] });
    const committed = await send({ type: BACKUP_APPLY_COMMIT, nonce: 'p1', expectedCount: 1, strategy: 'merge' });
    expect(committed).toEqual({ ok: true, value: { written: 1, skipped: 0, cleared: false } });
    expect(mocks.leaseCommit).toHaveBeenCalledOnce();
    // 工作区文件还没写：独占继续持有
    expect(mocks.leaseRelease).not.toHaveBeenCalled();
    restore.finish();
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
    expect(restore.port.disconnect).toHaveBeenCalled();
    expect(mocks.releaseKeepAlive).toHaveBeenCalledTimes(mocks.acquireKeepAlive.mock.calls.length);
  });

  it('替换：停下全部会话（范围 null）；空恢复的 commit 同样用这份独占', async () => {
    const restore = await prepare('p2', 'replace');
    expect(mocks.beginRestore).toHaveBeenCalledWith(null);
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce: 'p2', expectedCount: 0, strategy: 'replace' })).ok).toBe(true);
    expect(mocks.leaseCommit).toHaveBeenCalledWith([], 'replace');
    expect(mocks.leaseRelease).not.toHaveBeenCalled();
    restore.finish();
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
  });

  it('停不下会话（超时）：PREPARE 报错，不留独占与 keepalive，nonce 可重来', async () => {
    mocks.beginRestore.mockRejectedValueOnce(new Error('timeout'));
    const failed = await prepare('p3');
    expect(failed.reply).toEqual({ ok: false, error: 'timeout' });
    expect(mocks.acquireKeepAlive).not.toHaveBeenCalled();
    expect((await prepare('p3')).reply.ok).toBe(true);
  });

  it('端口断开（页面关闭 / 崩溃 / 刷新）：立即释放独占，迟到的 CHUNK / COMMIT 提示重新发起', async () => {
    const restore = await prepare('gone', 'replace');
    restore.drop();
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
    expect(mocks.releaseKeepAlive).toHaveBeenCalledTimes(1);
    expect(await send({ type: BACKUP_APPLY_CHUNK, nonce: 'gone', records: [SESSION] })).toEqual(expired);
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce: 'gone', expectedCount: 0, strategy: 'replace' })).toEqual(expired);
    expect(mocks.leaseCommit).not.toHaveBeenCalled();
    expect(await latestSessionRestore.getValue()).toBeNull();
  });

  it('等会话停下期间端口断开：进入独占后立刻离开，不留独占', async () => {
    let enter!: () => void;
    mocks.beginRestore.mockImplementationOnce(() => new Promise((resolve) => {
      enter = () => resolve({ commit: mocks.leaseCommit, release: mocks.leaseRelease });
    }));
    const fake = fakePort();
    connectListener(fake.port as unknown as chrome.runtime.Port);
    fake.emit({ type: BACKUP_APPLY_PREPARE, nonce: 'left', strategy: 'replace', sessionIds: [] });
    await flush();
    fake.drop();
    enter();
    await vi.waitFor(() => expect(mocks.leaseRelease).toHaveBeenCalledOnce());
    expect(mocks.acquireKeepAlive).not.toHaveBeenCalled();
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce: 'left', expectedCount: 0, strategy: 'replace' })).toEqual(expired);
  });

  it('端口一直不断：到兜底上限释放独占并断开端口', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakePort();
      connectListener(fake.port as unknown as chrome.runtime.Port);
      fake.emit({ type: BACKUP_APPLY_PREPARE, nonce: 'stuck', strategy: 'merge', sessionIds: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.replies[0]).toEqual({ ok: true, value: undefined });
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(mocks.leaseRelease).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.leaseRelease).toHaveBeenCalledOnce();
      expect(fake.port.disconnect).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce: 'stuck', expectedCount: 0, strategy: 'merge' })).toEqual(expired);
  });

  it('提交进行中端口断开：等提交完成再释放独占', async () => {
    let finishCommit!: () => void;
    mocks.leaseCommit.mockImplementationOnce(() => new Promise((resolve) => {
      finishCommit = () => resolve({ result: { written: 0, skipped: 0, cleared: false }, rewritten: new Set() });
    }));
    const restore = await prepare('slow');
    const committing = send({ type: BACKUP_APPLY_COMMIT, nonce: 'slow', expectedCount: 0, strategy: 'merge' });
    await vi.waitFor(() => expect(mocks.leaseCommit).toHaveBeenCalledOnce());
    restore.drop();
    expect(mocks.leaseRelease).not.toHaveBeenCalled();
    finishCommit();
    expect((await committing).ok).toBe(true);
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
  });

  it('commit 的策略与准备时不一致：拒绝提交，独占留到 FINISH', async () => {
    const restore = await prepare('p6', 'merge');
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce: 'p6', expectedCount: 0, strategy: 'replace' })).ok).toBe(false);
    expect(mocks.leaseCommit).not.toHaveBeenCalled();
    expect(mocks.leaseRelease).not.toHaveBeenCalled();
    restore.finish();
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
  });

  it('合并提交的会话超出 PREPARE 时声明的范围：拒绝提交', async () => {
    const restore = await prepare('scope', 'merge', ['other-session']);
    await send({ type: BACKUP_APPLY_CHUNK, nonce: 'scope', records: [SESSION] });
    expect(await send({ type: BACKUP_APPLY_COMMIT, nonce: 'scope', expectedCount: 1, strategy: 'merge' })).toEqual({
      ok: false,
      error: 'applyCommit: records include sessions outside the prepared scope',
    });
    expect(mocks.leaseCommit).not.toHaveBeenCalled();
    restore.finish();
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
  });

  it('提交失败不写通知，独占由 FINISH 释放', async () => {
    mocks.leaseCommit.mockRejectedValueOnce(new Error('transaction failed'));
    const restore = await prepare('p7');
    expect((await send({ type: BACKUP_APPLY_COMMIT, nonce: 'p7', expectedCount: 0, strategy: 'merge' })).ok).toBe(false);
    expect(await latestSessionRestore.getValue()).toBeNull();
    restore.finish();
    expect(mocks.leaseRelease).toHaveBeenCalledOnce();
  });

  it('同 nonce 的并发 PREPARE：第二个在第一个等会话停下期间就被拒', async () => {
    let enter!: () => void;
    mocks.beginRestore.mockImplementationOnce(() => new Promise((resolve) => {
      enter = () => resolve({ commit: mocks.leaseCommit, release: mocks.leaseRelease });
    }));
    const first = fakePort();
    connectListener(first.port as unknown as chrome.runtime.Port);
    first.emit({ type: BACKUP_APPLY_PREPARE, nonce: 'same', strategy: 'merge', sessionIds: [] });
    await flush();
    expect((await prepare('same')).reply.ok).toBe(false);
    enter();
    await vi.waitFor(() => expect(first.replies[0]).toEqual({ ok: true, value: undefined }));
    expect(mocks.beginRestore).toHaveBeenCalledOnce();
  });

  it('拒绝畸形的 PREPARE 与用过的 nonce；同一端口只受理一次 PREPARE', async () => {
    expect((await prepare('', 'merge')).reply.ok).toBe(false);
    expect((await prepare('bad', 'wipe' as 'merge')).reply.ok).toBe(false);
    expect((await prepare('bad', 'merge', [1 as unknown as string])).reply.ok).toBe(false);
    const done = await prepare('dup');
    done.finish();
    expect((await prepare('dup')).reply.ok).toBe(false);
    expect(mocks.beginRestore).toHaveBeenCalledOnce();

    const once = await prepare('once');
    once.emit({ type: BACKUP_APPLY_PREPARE, nonce: 'twice', strategy: 'merge', sessionIds: [] });
    await flush();
    expect(mocks.beginRestore).toHaveBeenCalledTimes(2);
    expect(once.replies).toHaveLength(1);
  });
});
