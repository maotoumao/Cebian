// Background-only session store（树化门面）。
// background 是 `sessions` / `sessionMutations` 两表的唯一写者——消除多 sidepanel 写冲突。
// transcript 的真相在 mutation 日志（会话树）里；`sessions` 行只承载列表元数据
// （v1 遗留的 `messages` 影子字段仅作迁移保险，不再更新）。

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { uuidv7 } from '@earendil-works/pi-ai';
import type { Session } from '@/lib/shims/pi-harness/session/session';
import { SessionError } from '@/lib/shims/pi-harness/session/types';
import {
  applySessionsTransactional,
  getSession,
  listSessions,
  retryTreeMigration,
  sessionTreeDb,
  updateSessionPlacement,
  updateSessionSettings,
  updateSessionTitle,
  updateSessionTitleIf,
  type SessionBackupRecord,
  type SessionPlacement,
  type SessionRecord,
} from '@/lib/persistence/db';
import { DexieSessionRepo, type SessionTreeMeta } from '@/lib/persistence/session-tree';
import {
  buildBranchInfo,
  messageToEntryBody,
  projectEntries,
  type BranchEntryInfo,
} from '@/lib/agent/session-projection';
import { sanitizeAgentMessages } from '@/lib/agent/message-helpers';
import { omitUndefinedDeep } from '@/lib/utils';
import { planSessionWrites } from '@/lib/backup/sources/sessions';
import type { RestoreStrategy } from '@/lib/backup/types';
import type { ApplySessionsResult } from '@/lib/backup/sources/sessions';

/** `applyAll()` 的结果。 */
interface AppliedSessions {
  result: ApplySessionsResult;
  /** 被写入的会话；`result.cleared` 时其余会话都已被清空。 */
  rewritten: ReadonlySet<string>;
}

/** `open()` 的结果：IPC 兼容的 record 视图 + 树句柄 + 投影对齐的 entryId 表。 */
interface LoadedSession {
  /** meta 行 + 当前 main 分支投影出的 `messages`（`session_loaded` 兼容形状）。 */
  record: SessionRecord;
  /** pi 会话树句柄，后续追加 / moveLane 都经它。 */
  tree: Session<SessionTreeMeta>;
  /** 与 `record.messages` 逐位对齐的来源 entryId（见 session-projection）。 */
  entryIds: string[];
  /** 当前分支上各分支点的兄弟信息（稀疏，仅兄弟数 ≥2）。 */
  branchInfo: Record<string, BranchEntryInfo>;
}

/** 新会话行的应用元数据（id 由调用方生成；messageCount 恒从 0 起）。 */
interface CreateSessionFields {
  id: string;
  title: string;
  model: string;
  provider: string;
  userInstructions: string;
  thinkingLevel: string;
}

/**
 * 树 append 入口：一条消息按共享映射（`messageToEntryBody`）落成 entry。写入前过
 * 两道整形——sanitize（issue #43 防线：append-only 日志一旦冻结坏数据即永久化）与
 * 深度剔除 undefined 字段（issue #74：pi 的 durable payload 契约拒绝任意深度的 undefined，
 * 而工具 `details` 来自第三方，形状不可控；对所有角色生效，compactionSummary 的
 * retainedTail 里同样带着整条 toolResult）。
 *
 * 仍被 pi 拒绝的消息（NaN、非普通对象、函数、数组元素里的 undefined 等）会以 JSON 往返
 * 后的**有损**副本落库（NaN → null、Date → 字符串、函数丢弃）并打 warn，而不是让这条消息
 * 卡住整轮对话的保存——syncTail 的水位线停在一条确定性失败的消息上，本轮之后的所有消息
 * 都不再持久化，这正是 issue #74 的放大机制。JSON 也无法表达（如循环引用）才抛出原错误。
 * 返回新 entry 的 id（供编排层维护投影对齐表）。
 */
async function appendSessionMessage(
  tree: Session<SessionTreeMeta>,
  message: AgentMessage,
): Promise<string> {
  const [clean] = sanitizeAgentMessages([message]);
  const append = async (payload: AgentMessage): Promise<string> =>
    (await tree.appendEntry({ ...messageToEntryBody(payload), id: uuidv7() }, 'main')).id;

  let durable = clean;
  try {
    durable = omitUndefinedDeep(clean);
  } catch (error) {
    // 归一自身递归过深栈溢出：保留未归一的 clean 继续交给 entry 映射、pi 的 payload 校验
    // 和存储层决定是否接受，不写入半归一的结果；后续错误仍按下面的规则分类
    if (!(error instanceof RangeError)) throw error;
    console.warn('[session-store] omitUndefinedDeep overflowed, persisting the message as-is:', error.message);
  }
  try {
    return await append(durable);
  } catch (error) {
    if (!(error instanceof SessionError) || error.code !== 'invalid_payload') throw error;
    let fallback: AgentMessage;
    try {
      fallback = JSON.parse(JSON.stringify(clean)) as AgentMessage;
    } catch (jsonError) {
      // 兜底也失败（循环引用、BigInt 等）：记下原因再抛 pi 的原错误，否则链上只剩一句泛化的
      // "contains a cycle"，看不出兜底曾被尝试过
      console.warn('[session-store] JSON fallback failed:', jsonError);
      throw error;
    }
    const toolName = 'toolName' in clean && typeof clean.toolName === 'string' ? ` (${clean.toolName})` : '';
    console.warn(
      `[session-store] ${clean.role}${toolName} message rejected as durable payload, persisting a JSON-normalized copy:`,
      error.message,
    );
    return append(fallback);
  }
}

class SessionStore {
  private readonly repo = new DexieSessionRepo(sessionTreeDb);

  /** 打开会话：meta 行 + 树句柄 + 当前 main 分支投影。行不存在返回 undefined。 */
  async open(id: string): Promise<LoadedSession | undefined> {
    let row = await getSession(id);
    if (!row) return undefined;
    if (row.treeMigrationFailed) {
      // v1→v2 迁移失败行的懒重试：原始数据仍在 messages 影子字段。重试失败则
      // **拒绝打开**（抛给调用方 → UI 报错）而不是以空树降级——空树可写会让
      // 后续成功的重建删掉期间写入的新消息（静默丢失）。成功后逐出 repo 缓存
      //（防早前缓存的空树句柄与重建后的日志撞 seq），并重读行——重建清掉了
      // 标记、重算了 messageCount，返回的 record 不能再带旧值。
      await retryTreeMigration(id);
      this.repo.evict(id);
      row = (await getSession(id)) ?? row;
    }
    const tree = await this.repo.open({ id } as SessionTreeMeta);
    const entries = await tree.findEntriesOnBranch({ order: 'oldestFirst' });
    const { messages, entryIds } = projectEntries(entries);
    const branchInfo = buildBranchInfo(await tree.findEntries({ order: 'oldestFirst' }), entryIds);
    // 投影后再兜一道 sanitize（防御历史日志中的脏数据），copy-on-write 常态零分配
    return { record: { ...row, messages: sanitizeAgentMessages(messages) }, tree, entryIds, branchInfo };
  }

  /** 兼容视图：只要 record（IPC `session_loaded` / 标题读取用）。 */
  async load(id: string): Promise<SessionRecord | undefined> {
    return (await this.open(id))?.record;
  }

  /** `load` 的轻量版：只读 meta 行（不打开树、不投影 transcript）。自动标题比对「用户
   *  是否已改名」用。 */
  async loadMeta(id: string): Promise<Omit<SessionRecord, 'messages'> | undefined> {
    const row = await getSession(id);
    if (!row) return undefined;
    const { messages: _messages, ...meta } = row;
    return meta;
  }

  /** 新会话建行（空树）。id 已存在时抛 pi 的 SessionError('already_exists')。 */
  async create(fields: CreateSessionFields): Promise<void> {
    await this.repo.create(fields);
  }

  /** 建行并写入初始消息（划词动作「在侧边栏继续」的固化路径）。 */
  async createWithMessages(fields: CreateSessionFields, messages: AgentMessage[]): Promise<void> {
    const tree = await this.repo.create(fields);
    for (const message of messages) {
      await appendSessionMessage(tree, message);
    }
  }

  async list(): Promise<Omit<SessionRecord, 'messages'>[]> {
    const all = await listSessions();
    return all.map(({ messages: _messages, ...rest }) => rest);
  }

  /** 删除会话：repo 负责 meta 行 + mutation 日志 + 在途写清扫（drain + tombstone）。 */
  async delete(id: string): Promise<void> {
    await this.repo.delete({ id } as SessionTreeMeta);
  }

  /**
   * 从源会话的某条 message entry 处分叉出新会话（issue #60）：复制根→`entryId`（含）的
   * 整条路径到一个新 id，标题 / 模型 / 思考档 / userInstructions 沿用源会话的当前值，
   * `parentSessionId` 记源会话。源树不动——fork 走源会话存储的串行写队列，与在途追加
   * 天然有序，调用方无需先 flush。目标 entry 不是 message 时 repo 抛
   * `SessionError('invalid_fork_target')`，原样上抛。
   *
   * 设置字段显式取自 `sessions` 行而非让 repo 从 storage 快照默认继承：模型 / 思考档
   * 的切换只写行（`updateSessionSettings`），storage 的 meta 是打开时的快照，会过期。
   *
   * 返回新会话的 id 与标题（供 IPC 回包与 UI 跳转）。
   */
  async fork(sourceId: string, entryId: string): Promise<{ id: string; title: string }> {
    const row = await getSession(sourceId);
    if (!row) throw new Error(`Session not found: ${sourceId}`);
    const forked = await this.repo.fork({ id: sourceId } as SessionTreeMeta, {
      scope: 'branch',
      entryId,
      position: 'at',
      title: row.title,
      model: row.model,
      provider: row.provider,
      userInstructions: row.userInstructions,
      thinkingLevel: row.thinkingLevel,
    });
    const { id, title } = await forked.getMetadata();
    return { id, title };
  }

  /** 把会话的模型 / 思考档落库（background 是唯一写者，故经由此处）。 */
  async updateSettings(
    id: string,
    settings: { provider?: string; model?: string; thinkingLevel?: string },
  ): Promise<void> {
    await updateSessionSettings(id, settings);
  }

  /** 批量设置会话在历史列表里的位置（置顶 / 归档 / 普通）。单条 = 长度 1 的数组。 */
  async updatePlacement(ids: string[], placement: SessionPlacement): Promise<void> {
    await updateSessionPlacement(ids, placement);
  }

  /** 改标题（已归一化的合法标题；不动 updatedAt）。返回是否命中了会话行。 */
  async rename(id: string, title: string): Promise<boolean> {
    return updateSessionTitle(id, title);
  }

  /** 条件改标题：当前标题仍是 `expectedTitle` 才写（事务内比对）。自动标题避让手动改名用。 */
  async renameIfTitle(id: string, expectedTitle: string, title: string): Promise<boolean> {
    return updateSessionTitleIf(id, expectedTitle, title);
  }

  /**
   * 备份：按恢复策略把会话写回。纯决策（写哪些 / 跳过哪些 / 是否清空）在
   * `planSessionWrites`；执行在 `applySessionsTransactional` 的单个 rw 事务里
   * （含 mutation 日志重建——树化后恢复必须双写，见 db.ts）。
   *
   * 只经 `sessionManager.beginRestore` 的租约调用：它先停下相关会话、在会话写入的独占内提交，提交后
   * 再拆掉被改写会话的活 agent（issue #101）。所以这里逐出被改写会话的树缓存时，持有
   * 旧句柄的 agent 都已空闲、不会再写；没被改写的会话（合并时备份里没有、或本地更新而
   * 跳过）缓存保留，它们的活 agent 照常使用。
   * @returns `result` 回给页面；`rewritten` 是盘上被写入的会话（替换模式下其余会话已被清空）。
   */
  async applyAll(records: SessionBackupRecord[], strategy: RestoreStrategy): Promise<AppliedSessions> {
    let result: ApplySessionsResult = { written: 0, skipped: 0, cleared: false };
    let rewritten: ReadonlySet<string> = new Set();
    await applySessionsTransactional((existing) => {
      const plan = planSessionWrites(existing, records, strategy);
      result = {
        written: plan.toPut.length,
        skipped: plan.skipped.length,
        cleared: plan.clearAll,
      };
      rewritten = new Set(plan.toPut.map((r) => r.id));
      return { clearAll: plan.clearAll, toPut: plan.toPut };
    });
    // 盘上日志已被事务重写：逐出对应的 repo 缓存，下次 open 重放新日志
    if (result.cleared) this.repo.evictAll();
    else for (const id of rewritten) this.repo.evict(id);
    return { result, rewritten };
  }
}

// ─── Public API ───

export const sessionStore = new SessionStore();
export { appendSessionMessage };
export type { AppliedSessions, LoadedSession };
