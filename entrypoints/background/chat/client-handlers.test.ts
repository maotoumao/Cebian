// 会话列表写入与备份恢复（#101）：批量删除整批在会话写入的共享计数内，不会有删到一半的
// 清理跨过替换恢复的提交、把刚恢复进来的同 id 会话删掉。真实 sessionStore + VFS。
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { toSessionRecord, type SessionBackupRecord } from '@/lib/persistence/db';
import type { RestoreStrategy } from '@/lib/backup/types';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { chatClientHandlers } from './client-handlers';
import { sessionManager } from './session-manager';
import { sessionStore } from './session-store';
import { sessionWriteGate } from './session-write-gate';

const user = (text: string, timestamp: number) =>
  ({ role: 'user', content: [{ type: 'text', text }], timestamp }) as unknown as AgentMessage;
const texts = (messages: AgentMessage[]) =>
  messages.map((m) => ((m as unknown as { content: { text: string }[] }).content[0]?.text ?? ''));

async function createSession(): Promise<string> {
  const id = crypto.randomUUID();
  await sessionStore.createWithMessages(
    { id, title: 'S', model: 'm', provider: 'p', userInstructions: '', thinkingLevel: 'off' },
    [user('local', 1)],
  );
  return id;
}

const port = { postMessage: vi.fn() } as unknown as chrome.runtime.Port;
type Handler = (port: chrome.runtime.Port, msg: unknown) => Promise<void>;
const handle = (type: string, msg: object) =>
  (chatClientHandlers as unknown as Record<string, Handler>)[type](port, { type, ...msg });

/** 一次完成的会话恢复（进入独占 → 提交 → 离开），同 backup-handler 的 PREPARE / COMMIT / FINISH。 */
async function applyRestore(records: SessionBackupRecord[], strategy: RestoreStrategy) {
  const lease = await sessionManager.beginRestore(strategy === 'replace' ? null : new Set(records.map((r) => r.id)));
  try {
    return await lease.commit(records, strategy);
  } finally {
    lease.release();
  }
}

describe('session_delete 与备份恢复（#101）', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key: string) => key);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('批量删除进行中开始替换恢复：恢复等整批删完才提交，恢复进来的同 id 会话不会被删', async () => {
    const a = await createSession();
    const b = await createSession();
    // 第一条的工作区清理卡住：删除停在整批的中途
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((r) => { releaseCleanup = r; });
    const realRm = vfs.rm.bind(vfs);
    vi.spyOn(vfs, 'rm').mockImplementation(async (path, options) => {
      if (path === workspaceRootForSession(a)) await cleanupGate;
      return realRm(path, options);
    });
    const deleting = handle('session_delete', { sessionIds: [a, b] });
    await new Promise((r) => setTimeout(r, 10));
    expect(sessionWriteGate.sharedCount).toBe(1);

    const applyAll = vi.spyOn(sessionStore, 'applyAll');
    const restored = { ...toSessionRecord({ id: b, createdAt: 1, updatedAt: Date.now(), messages: [user('restored', 3)] }), title: 'S' };
    const restore = applyRestore([restored], 'replace');
    await new Promise((r) => setTimeout(r, 60));
    expect(applyAll).not.toHaveBeenCalled();

    releaseCleanup();
    await deleting;
    await restore;
    expect(applyAll).toHaveBeenCalledOnce();
    expect(await sessionStore.loadMeta(a)).toBeUndefined();
    expect(texts((await sessionStore.open(b))!.record.messages)).toEqual(['restored']);
  });

  it('恢复进行中发起删除：等恢复结束再删，不报错', async () => {
    const id = await createSession();
    const leaveRestore = await sessionWriteGate.enterExclusive();
    const deleting = handle('session_delete', { sessionIds: [id] });
    await new Promise((r) => setTimeout(r, 20));
    expect(await sessionStore.loadMeta(id)).toBeDefined();
    leaveRestore();
    await deleting;
    expect(await sessionStore.loadMeta(id)).toBeUndefined();
    expect(vi.mocked(port.postMessage).mock.calls.map(([m]) => (m as { type: string }).type)).not.toContain('session_write_failed');
  });
});

describe('subscribe 快照带上等待状态（#101）', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key: string) => key);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('发送还在等恢复时新订阅的窗口从快照得知在等待；等待结束后的快照为 false', async () => {
    const id = await createSession();
    const lease = await sessionManager.beginRestore(new Set());
    const sending = sessionManager.prompt(id, 'hi');
    await new Promise((r) => setTimeout(r, 10));
    const viewer = { postMessage: vi.fn() } as unknown as chrome.runtime.Port;
    await (chatClientHandlers as unknown as Record<string, Handler>).subscribe(viewer, { type: 'subscribe', sessionId: id });
    const frames = vi.mocked(viewer.postMessage).mock.calls.map(([m]) => m as { type: string; waitingForRestore?: boolean });
    expect(frames.find((m) => m.type === 'session_loaded')?.waitingForRestore).toBe(true);
    expect(frames.some((m) => m.type === 'restore_wait')).toBe(false);
    await sessionManager.cancel(id);
    lease.release();
    await expect(sending).resolves.toBe(false);

    const later = { postMessage: vi.fn() } as unknown as chrome.runtime.Port;
    await (chatClientHandlers as unknown as Record<string, Handler>).subscribe(later, { type: 'subscribe', sessionId: id });
    const laterFrames = vi.mocked(later.postMessage).mock.calls.map(([m]) => m as { type: string; waitingForRestore?: boolean });
    expect(laterFrames.find((m) => m.type === 'session_loaded')?.waitingForRestore).toBe(false);
  });
});
