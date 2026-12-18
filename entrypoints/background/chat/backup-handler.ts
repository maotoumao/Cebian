// 备份相关的 background 响应器。
//
// 仅此一文件负责 backup IPC。会话存 Dexie，而 background 是其唯一**写者**（消除多
// sidepanel 并发写冲突 + 保证替换模式「清空后写入」的事务原子性），所以会话**写回**
// 必须经这里转一手（见 lib/backup/sources/sessions.ts 的 wire 契约）。
//
// 采集（读）已改为页面侧直读同源 Dexie，不再经 background——本文件对读这条线只提供一个
// 无 payload 的 flush 信号，等全部会话的在途树写落定，让页面随后直读时不漏最新消息。
//
// 写回（恢复）：页面先连上一个专用端口并在上面 PREPARE（停下相关会话、拿到会话写入的独占，
// issue #101），再按字节预算把 records 切批，逐批 CHUNK 累积进这次恢复的缓冲，最后 COMMIT
// 一次性在单事务里写入——避免一条巨大的 runtime message 撞 Chrome 的 64MiB 上限。独占一直
// 持有到页面写完全部数据源（含工作区文件）后在端口上发 FINISH；页面关闭 / 崩溃 / 刷新时端口
// 断开，独占立即释放。CHUNK / COMMIT 必须属于一次持有中的 PREPARE。
//
// VFS 与 storage.local 在扩展页面同源可直接读写，不经 background——因此本文件
// 只处理会话这一条线。

import type { AppliedSessions } from './session-store';
import { sessionManager, type SessionRestoreLease } from './session-manager';
import {
  BACKUP_FLUSH_SESSIONS,
  BACKUP_RESTORE_PORT,
  BACKUP_APPLY_PREPARE,
  BACKUP_APPLY_FINISH,
  BACKUP_APPLY_CHUNK,
  BACKUP_APPLY_COMMIT,
  type BackupResponse,
  type ApplySessionsResult,
} from '@/lib/backup/sources/sessions';
import {
  toSessionRecord,
  isValidSessionLike,
  type SessionBackupRecord,
  type SessionRecordLike,
} from '@/lib/persistence/db';
import { isExtensionPageSender } from '@/lib/ipc/sender';
import { acquireKeepAlive, releaseKeepAlive } from '../lifecycle/keepalive';
import { latestSessionRestore } from '@/lib/persistence/session-restore';
import type { RestoreStrategy } from '@/lib/backup/types';
import { t } from '@/lib/i18n';

/** 统一把异步结果包成响应信封发回，错误转成可读字符串（页面侧据此重新抛出）。 */
function respond<T>(
  produce: () => Promise<T>,
  sendResponse: (resp: BackupResponse<T>) => void,
): true {
  void (async () => {
    try {
      const value = await produce();
      sendResponse({ ok: true, value });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      sendResponse({ ok: false, error });
    }
  })();
  // 异步响应
  return true;
}

/**
 * 恢复事务已提交、确实改写了会话之后，写入新的 `latestSessionRestore`（issue #101）：页面据此
 * 重拉受影响的打开中会话、历史列表，并作废这些会话的历史搜索缓存。被改写会话的活 agent 与
 * 树缓存已在会话写入的独占内处理（`sessionManager.beginRestore`）。走 storage 而不是端口广播：设置页
 * 里恢复时聊天页已卸载、端口已断，回到聊天页时仍能比对出来。事务已经提交，写信号失败不影响
 * 恢复本身的结果，只记日志。
 */
async function announceRestore({ result, rewritten }: AppliedSessions): Promise<void> {
  try {
    await latestSessionRestore.setValue({
      id: crypto.randomUUID(),
      sessionIds: result.cleared ? null : [...rewritten],
    });
  } catch (err) {
    console.warn('[backup] failed to announce session restore:', err);
  }
}

// ─── 一次恢复的会话写入独占（issue #101） ───
//
// 每次恢复在页面侧生成一个一次性 nonce：PREPARE 在专用端口上带它进入独占，随后的 CHUNK /
// COMMIT 带它找到这次恢复。独占的存活跟端口走：FINISH 或端口断开（页面关闭 / 崩溃 / 刷新）
// 立即结束，不依赖页面定时器（后台标签页的定时器会被节流）。另有一个较长的兜底上限，防端口
// 异常地一直不断。结束或过期的 nonce 记进一个有界表，迟到的 CHUNK / COMMIT 一律拒绝——否则
// 一次空的替换会清掉独占放开之后新建的会话。
//
// 已知限制：多个恢复串行，后来的 PREPARE 排队等前一个结束，这段排队不计入停下会话的期限；
// 前一个页面崩溃时它的端口随即断开，不会让后来者一直等。

/** 独占的兜底上限：端口一直不断也不会永久挡住会话写入。正常恢复（含大量工作区文件）远在此内。 */
const RESTORE_LEASE_MAX_MS = 10 * 60_000;

/** 已结束 / 已过期 nonce 表的上限：只需挡住迟到的同一次恢复的消息，按插入顺序淘汰最旧的。 */
const CLOSED_NONCE_LIMIT = 256;

/** 一次持有中的恢复。 */
interface PreparedRestore {
  lease: SessionRestoreLease;
  strategy: RestoreStrategy;
  /** 停下的会话范围：合并 = PREPARE 带来的会话 id，替换 = null（全部）。提交的会话不能超出它。 */
  scope: ReadonlySet<string> | null;
  /** 累积的 records（已逐条 toSessionRecord 规整，可能带随包的 mutations 日志，深校验在写库层）。 */
  records: SessionBackupRecord[];
  port: chrome.runtime.Port;
  capTimer: ReturnType<typeof setTimeout>;
  /** 提交进行中：此时到来的结束请求延后到提交完成——事务中途放开写入会让并发写入插进来。 */
  committing: boolean;
  /** 已提交过：之后的 CHUNK / COMMIT 一律拒绝（防重放）。 */
  committed: boolean;
  /** 提交进行中收到的结束请求。 */
  pendingClose?: 'ended' | 'expired';
}

const preparedRestores = new Map<string, PreparedRestore>();
/** 正在 PREPARE（等会话停下）的 nonce：await 之前先占住，挡住同 nonce 的并发 PREPARE。 */
const preparingNonces = new Set<string>();
const closedNonces = new Map<string, 'ended' | 'expired'>();

function markClosed(nonce: string, reason: 'ended' | 'expired'): void {
  closedNonces.set(nonce, reason);
  if (closedNonces.size > CLOSED_NONCE_LIMIT) closedNonces.delete(closedNonces.keys().next().value!);
}

/** 结束一次恢复：释放会话写入、丢弃缓冲，并记下 nonce 拒绝迟到的消息。提交进行中则延后。 */
function closePrepared(nonce: string, reason: 'ended' | 'expired'): void {
  const prepared = preparedRestores.get(nonce);
  if (!prepared) return;
  if (prepared.committing) {
    prepared.pendingClose ??= reason;
    return;
  }
  clearTimeout(prepared.capTimer);
  preparedRestores.delete(nonce);
  prepared.lease.release();
  releaseKeepAlive();
  markClosed(nonce, reason);
  try {
    prepared.port.disconnect();
  } catch {
    /* 端口已断 */
  }
  if (reason === 'expired') console.warn('[backup] session restore lease ended without FINISH:', nonce);
}

/** 取一次持有中的恢复；没有就报错（结束 / 过期 / 从没 PREPARE 过）。 */
function requirePrepared(nonce: string, op: string): PreparedRestore {
  const prepared = preparedRestores.get(nonce);
  if (prepared) return prepared;
  const reason = closedNonces.get(nonce);
  if (reason === 'expired') throw new Error(t('errors.restoreExpired'));
  if (reason === 'ended') throw new Error(`${op}: this restore has already finished`);
  throw new Error(`${op}: no prepared restore for nonce`);
}

/** 端口上的 PREPARE：停下相关会话（合并 = 备份里的会话，替换 = 全部）并进入独占。 */
async function prepareRestore(port: chrome.runtime.Port, msg: Record<string, unknown>): Promise<string> {
  const nonce = msg.nonce;
  if (typeof nonce !== 'string' || nonce === '') throw new Error('applyPrepare: missing nonce');
  if (msg.strategy !== 'merge' && msg.strategy !== 'replace') {
    throw new Error(`applyPrepare: invalid strategy ${String(msg.strategy)}`);
  }
  const sessionIds = msg.sessionIds;
  if (!Array.isArray(sessionIds) || !sessionIds.every((id: unknown) => typeof id === 'string')) {
    throw new Error('applyPrepare: sessionIds must be an array of strings');
  }
  if (preparingNonces.has(nonce) || preparedRestores.has(nonce) || closedNonces.has(nonce)) {
    throw new Error('applyPrepare: nonce is already in use');
  }
  const strategy: RestoreStrategy = msg.strategy;
  // 进入等待之前先占住 nonce，同 nonce 的并发 PREPARE 在上面就被拒
  preparingNonces.add(nonce);
  let portGone = false;
  const onGone = () => { portGone = true; };
  port.onDisconnect.addListener(onGone);
  try {
    const scope = strategy === 'replace' ? null : new Set<string>(sessionIds);
    const lease = await sessionManager.beginRestore(scope);
    if (portGone) {
      // 等会话停下期间页面已经走了：不留独占
      lease.release();
      markClosed(nonce, 'expired');
      throw new Error(t('errors.restoreExpired'));
    }
    // 这个 token 随独占一起持有，结束时在 closePrepared 里归还
    acquireKeepAlive();
    preparedRestores.set(nonce, {
      lease,
      strategy,
      scope,
      records: [],
      port,
      capTimer: setTimeout(() => closePrepared(nonce, 'expired'), RESTORE_LEASE_MAX_MS),
      committing: false,
      committed: false,
    });
    return nonce;
  } finally {
    preparingNonces.delete(nonce);
    port.onDisconnect.removeListener(onGone);
  }
}

/** 受理恢复专用端口：第一条消息是 PREPARE，之后只认 FINISH；端口断开即结束这次恢复。 */
function acceptRestorePort(port: chrome.runtime.Port): void {
  if (!port.sender || !isExtensionPageSender(port.sender)) {
    port.disconnect();
    return;
  }
  let nonce: string | null = null;
  let preparing = false;
  let gone = false;
  port.onMessage.addListener((msg: Record<string, unknown>) => {
    if (msg?.type === BACKUP_APPLY_PREPARE && nonce === null && !preparing) {
      preparing = true;
      void prepareRestore(port, msg).then(
        (prepared) => {
          nonce = prepared;
          // 兜底：端口在进入独占之后、这里之前断开
          if (gone) {
            closePrepared(prepared, 'expired');
            return;
          }
          port.postMessage({ ok: true, value: undefined } satisfies BackupResponse<void>);
        },
        (err: unknown) => {
          try {
            port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) } satisfies BackupResponse<void>);
          } catch {
            /* 端口已断 */
          }
        },
      );
      return;
    }
    if (msg?.type === BACKUP_APPLY_FINISH && nonce !== null) closePrepared(nonce, 'ended');
  });
  port.onDisconnect.addListener(() => {
    gone = true;
    if (nonce !== null) closePrepared(nonce, 'expired');
  });
}

/** 注册备份 IPC 响应器。在 background 入口调用一次。 */
export function registerBackupHandler(): void {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === BACKUP_RESTORE_PORT) acceptRestorePort(port);
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const isBackup =
      msg?.type === BACKUP_FLUSH_SESSIONS ||
      msg?.type === BACKUP_APPLY_CHUNK ||
      msg?.type === BACKUP_APPLY_COMMIT;
    // 非 backup 消息，交给其它监听器
    if (!isBackup) return false;

    // 破坏性 backup 操作只允许扩展自身页面发起（侧边栏或以标签页打开的设置页），
    // 拒绝内容脚本，避免页面脚本触发刷写 / 累积 / 写回会话。
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'backup messages are only accepted from extension pages' });
      return true;
    }

    // flush：等全部会话的在途树写落定，供页面随后直读 Dexie 采集。无 payload、无返回值。
    if (msg.type === BACKUP_FLUSH_SESSIONS) {
      return respond<void>(() => sessionManager.flushAll(), sendResponse);
    }

    // chunk：校验并规整这一批 records，累积进这次恢复的缓冲。逐条 isValidSessionLike
    // 守卫（坏了就拒整批）后 toSessionRecord 补默认 + 重算 messageCount，保证最终写库
    // 形态完整。
    if (msg.type === BACKUP_APPLY_CHUNK) {
      return respond<void>(async () => {
        if (typeof msg.nonce !== 'string' || msg.nonce === '') {
          throw new Error('applyChunk: missing nonce');
        }
        if (!Array.isArray(msg.records)) {
          throw new Error('applyChunk: records must be an array');
        }
        if (!msg.records.every(isValidSessionLike)) {
          throw new Error('applyChunk: malformed session record in payload');
        }
        const prepared = requirePrepared(msg.nonce, 'applyChunk');
        if (prepared.committing) throw new Error('applyChunk: nonce is already committing');
        if (prepared.committed) throw new Error('applyChunk: nonce has already been consumed');
        for (const r of msg.records as SessionRecordLike[]) {
          const record: SessionBackupRecord = toSessionRecord(r);
          // 随包的 mutation 日志（新备份带分支）：此处只做形状保留，严格 replay
          // 校验在 applySessionsTransactional 落库时做，失败会回退 messages 重建
          const log = (r as { mutations?: unknown }).mutations;
          if (Array.isArray(log) && log.length > 0) {
            record.mutations = log as SessionBackupRecord['mutations'];
          }
          prepared.records.push(record);
        }
      }, sendResponse);
    }

    // commit：校验累积条数 === 页面声明的 expectedCount（不符说明有 chunk 丢失 → 拒绝写入，
    // 绝不在替换模式下清空本地却只恢复一部分），再在这次恢复的独占内单事务写回。无论成功
    // 失败都清掉缓冲、不能再提交；独占留到 FINISH / 端口断开。
    return respond<ApplySessionsResult>(async () => {
      if (typeof msg.nonce !== 'string' || msg.nonce === '') {
        throw new Error('applyCommit: missing nonce');
      }
      if (typeof msg.expectedCount !== 'number' || !Number.isInteger(msg.expectedCount) || msg.expectedCount < 0) {
        throw new Error(`applyCommit: invalid expectedCount ${String(msg.expectedCount)}`);
      }
      const nonce: string = msg.nonce;
      const prepared = requirePrepared(nonce, 'applyCommit');
      if (prepared.committing) throw new Error('applyCommit: nonce is already committing');
      if (prepared.committed) throw new Error('applyCommit: nonce has already been consumed');
      prepared.committed = true;
      const records = prepared.records;
      prepared.records = [];
      if (msg.strategy !== 'merge' && msg.strategy !== 'replace') {
        throw new Error(`applyCommit: invalid strategy ${String(msg.strategy)}`);
      }
      // 停下的范围按 PREPARE 时的策略算，提交的策略必须一致
      if (prepared.strategy !== msg.strategy) {
        throw new Error(`applyCommit: strategy ${msg.strategy} does not match the prepared ${prepared.strategy}`);
      }
      if (records.length !== msg.expectedCount) {
        throw new Error(`applyCommit: expected ${msg.expectedCount} records but buffered ${records.length}`);
      }
      // 合并只停下了 PREPARE 时声明的会话：范围外的会话可能正在运行，不能改写
      const { scope } = prepared;
      if (scope && records.some((r) => !scope.has(r.id))) {
        throw new Error('applyCommit: records include sessions outside the prepared scope');
      }
      prepared.committing = true;
      try {
        // 提交后拆掉被改写会话的 agent（见 SessionRestoreLease.commit）
        const applied = await prepared.lease.commit(records, msg.strategy);
        if (applied.result.cleared || applied.result.written > 0) await announceRestore(applied);
        return applied.result;
      } finally {
        prepared.committing = false;
        // 提交期间端口断开 / 到了兜底上限：现在补上结束
        if (prepared.pendingClose) closePrepared(nonce, prepared.pendingClose);
      }
    }, sendResponse);
  });
}
