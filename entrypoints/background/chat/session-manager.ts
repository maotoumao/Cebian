// 会话管理器（background 单例）——把 agent 绑到一个持久化的对话会话上。
// 持有 `Map<sessionId, AgentSession>`，每个会话有自己的 Agent + SessionToolContext（每会话隔离）。
//
// TODO(架构重构): 当前这个类同时承担了「会话编排 + 消息同步/落库 + 广播 + 单个
// agent 生命周期」四种职责，已接近上帝类（prompt/retry/cancel/maybeCompact 都几百行）。
// 计划把「单次 agent 运行的生命周期」（agent + toolCtx + phase + controllers，以及
// 单次运行的 prompt/retry/cancel/compaction）抽成独立的 `AgentRun`，本类只留下跨会话
// 的编排：creating 去重、keep-alive、MCP 订阅、DB gating、viewer 广播。
// （不叫 AgentSession：与本文件里的「会话」概念撞词。）
// 前置条件：先完成 rebuilding 简化（retry 原地复用活 agent，退役 rebuilding phase），
// 让单次运行的生命周期变干净后再拆，避免「边拆边改逻辑」。详见讨论记录。

import { Agent, type AgentEvent, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentContext, AgentLoopTurnUpdate } from '@earendil-works/pi-agent-core';
import type { Session } from '@/lib/shims/pi-harness/session/session';
import { SessionError } from '@/lib/shims/pi-harness/session/types';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import { clampThinkingLevel } from '@earendil-works/pi-ai';
import { createCebianAgent, requestPreamble, type AgentPreamble } from '../agent/factory';
import { composeUserMessage, composeSystemPrompt } from '../agent/prompt-composer';
import { discardRecordingHars, saveRecordingHars } from './recording-har';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { resolveProviderApiKey } from '../providers/credentials';
import type { SessionBackupRecord, SessionRecord } from '@/lib/persistence/db';
import type { RestoreStrategy } from '@/lib/backup/types';
import {
  measureContextUsage,
  planCompaction,
  planManualCompaction,
  runCompaction,
  type CompactionDecision,
  type CompactionPlan,
} from '@/lib/agent/compaction';
import { usableModelTarget, type ModelTarget } from '@/lib/providers/model-target';
import {
  createCompactionSummaryMessage,
  createDroppedHistoryMessage,
  type CompactionSummaryMessage,
} from '@/lib/agent/compaction-summary';
import { appendSessionMessage, sessionStore, type AppliedSessions } from './session-store';
import { sessionWriteGate } from './session-write-gate';
import type { SessionTreeMeta } from '@/lib/persistence/session-tree';
import {
  buildBranchInfo,
  projectEntries,
  type BranchEntryInfo,
} from '@/lib/agent/session-projection';
import { extractImages, type Attachment } from '@/lib/agent/attachments';
import { createSessionTools, buildSessionToolArray } from '@/lib/tools';
import { runSkillGate } from '@/lib/tools/run-skill';
import type { SessionToolContext } from '@/lib/tools/session-context';
import {
  createInteractiveBridge,
  INTERACTIVE_CANCELLED,
  type InteractiveBridge,
} from '@/lib/tools/interactive-bridge';
import {
  createPermissionGate,
  createPermissionRequestMessage,
  isPermissionRequest,
  PERMISSION_DECISION_CUSTOM_TYPE,
  type PermissionRequest,
  type PermissionDecision,
  type ToolGate,
} from '@/lib/agent/tool-permissions';
import type {
  BroadcastMessage,
  ContextUsage,
  QueuedPrompt,
  QueuedPromptView,
  TurnSettings,
} from '@/lib/ipc/protocol';
import { PromptQueue } from './prompt-queue';
import { replaceUserText, truncateForRetry, sanitizeAgentMessages } from '@/lib/agent/message-helpers';
import { collectTitleSource, defaultSessionTitle } from '@/lib/agent/session-title';
import { generateSessionTitle } from './title-generator';
import { broadcastAll } from '../ipc/port-registry';
import {
  providerCredentials,
  customProviders as customProvidersStorage,
  builtinExtraModels,
  lastSelectedModel,
  compactionModel,
  compactionSettings,
  resolveCompactionSettings,
  type CompactionSettings,
  autoTitleSettings,
  resolveAutoTitleSettings,
  lastSelectedThinkingLevel,
  userInstructions as userInstructionsStorage,
  memorySettings,
  searchEnginesConfig,
  type FollowUpDelivery,
  type ModelIdentity,
  type ThinkingLevel,
} from '@/lib/persistence/storage';
import { getMCPManager } from '@/lib/mcp/manager';
import { resolveModel } from '@/lib/providers/resolve-model';
import { t } from '@/lib/i18n';
import { acquireKeepAlive, releaseKeepAlive } from '../lifecycle/keepalive';
import { broadcastToViewers, hasViewer } from './viewers';
import { queueStreamEvent, snapshotStreamingTail, dropStreamBroadcast } from './stream-broadcast';

// ─── Types ───

/**
 * Lifecycle phase of an `AgentSession`.
 *
 * - `idle`: agent exists but is not running — waiting for next prompt/retry.
 *   This is the initial state and the resting state after `agent_end`.
 * - `preparing`: a `retry()` has been accepted and the session is doing async
 *   preparation before the agent resumes streaming — refreshing
 *   model / instructions / messages off storage. The `AgentSession`
 *   entry stays in `sessions` throughout this phase so external operations
 *   (notably `cancel`) can still reach it. This phase only ever moves forward
 *   to `running` (via the `agent_start` event) or back to `idle` (on
 *   cancel / error) — never the reverse. (A model switch refreshes the live
 *   agent in place during `prompt()` without entering this phase — it has no
 *   independent resume/cancel window.)
 * - `running`: the agent is actively streaming a turn. Set by the
 *   `agent_start` event, cleared by `agent_end`.
 * - `compacting`: a context-compaction step is running before a fresh turn
 *   is dispatched — an independent `generateSummary` LLM call that may take
 *   several seconds. Entered by `maybeCompact()` right before `agent.prompt()`
 *   when the context exceeds the threshold; reset back to `idle` in that
 *   method's `finally`. Treated as "busy" everywhere (`updateKeepAlive`,
 *   `getSessionState`, the prompt guard) so the SW stays alive and concurrent
 *   prompts are dropped, mirroring the `preparing` window.
 *
 * Invariant: a session entry is in `sessions` iff its lifetime hasn't ended.
 * The previous design temporarily evicted entries during rebuild, which
 *  made `cancel()` silently no-op when it raced the preparation window — that
 * is exactly the bug this phase machine fixes.
 */
type AgentPhase = 'idle' | 'preparing' | 'running' | 'compacting';

/**
 * 注册了执行前授权门禁的工具策略（ToolGate）集合。policy 对象本身是
 * session-independent 的纯策略，所以放模块级单一来源；每个会话只是用它
 * 构造一个绑定到自身 `requestPermissionDecision` 的 `beforeToolCall` 闭包。
 *
 * 目前只有 run_skill 接入；未来 chrome_api / execute_js 等要执行前授权时，
 * 在各自工具文件里实现 ToolGate 并加进这个数组即可，本编排层零改动。
 */
const PERMISSION_GATES: ToolGate[] = [runSkillGate];

/** 把 `AgentSession.modelKey`（`provider/modelId`）还原成模型身份。provider key 不含 `/`
 *  （内置 provider 名与 `custom:<uuid>` 都不含），modelId 可能含（如 OpenRouter 的
 *  `vendor/model`），所以按第一个 `/` 切。 */
function identityFromModelKey(modelKey: string): ModelIdentity {
  const slash = modelKey.indexOf('/');
  return { provider: modelKey.slice(0, slash), modelId: modelKey.slice(slash + 1) };
}

interface AgentSession {
  agent: Agent;
  sessionId: string;
  sessionCreated: boolean;
  phase: AgentPhase;
  /**
   * Set while `phase === 'preparing'`. `cancel()` aborts this signal to
   * interrupt a retry's async preparation; the retry path checks `signal.aborted`
   * at each await boundary and bails cleanly without calling `agent.continue()`.
   * Cleared back to `undefined` when preparation ends (either success or abort).
   */
  prepareController?: AbortController;
  /**
   * Set while `phase === 'compacting'`. `cancel()` aborts this signal to
   * interrupt an in-flight `generateSummary` call; `maybeCompact()` then
   * skips inserting the summary, resets the phase, and signals `prompt()`
   * to abandon the turn. Cleared back to `undefined` when compaction ends.
   */
  compactionController?: AbortController;
  /**
   * 在途的手动压缩（`compact()`）所持有的 controller；它掌管会话时与 `compactionController`
   * 是同一个对象。`agent_start` 据此只中止手动压缩、不误伤轮首自动压缩。
   */
  manualCompaction?: AbortController;
  /**
   * 首轮结束后的自动标题生成在途时持有。`destroySession` 中 abort，让删掉的会话不会
   * 被迟到的生成结果「复活」一条标题写入（rename 对不存在的行返回 false，双保险）。
   */
  titleController?: AbortController;
  /**
   * 首轮自动标题已经向模型发过请求（不论成败）——「只生成一次」的明确标记，不靠标题文本
   * 比对推断。只活在内存：SW 被回收后重建的会话对象不带它，此时若首次调用失败、用户又重试
   * 首轮，会再调一次模型。这是有意的取舍——为一个罕见路径多付一次廉价调用，不值得给会话行
   * 加持久字段。
   */
  titleAttempted?: true;
  modelKey: string;
  /**
   * 活 agent 当前挂的是「兜底模型」——会话行里的模型身份解析不出（被下架 / provider
   * 被删），`createAgent` 用全局种子顶上，好让打开旧会话、切分支这类不发请求的操作
   * 仍然可用（issue #62）。此时会话行与 agent 不一致，**不允许派发**：prompt / retry
   * 只有在本轮 turn 显式带来一个能解析的模型时才清掉此标记并放行，否则诚实报错。
   */
  modelFallback?: boolean;
  /**
   * 本会话的系统提示词与工具集。agent 每次请求前都读它装 system 头，改写字段即在下一次
   * 请求生效（派发前刷新提示词、MCP 配置变更重建工具）。不经 `agent.state`：pi 1.0 的
   * `state.systemPrompt` 只读、由 transcript 里的 system 消息推导；`state.tools` 一旦
   * 非空就与 transcript 的工具声明不一致，loop 会往 transcript 插工具变更 system 消息。
   * 本会话的 transcript 不含 system 消息（见 agent/factory.ts）。
   */
  preamble: AgentPreamble;
  /** Unified interactive tool bridge manager for this session. */
  toolCtx: SessionToolContext;
  /**
   * Per-session bridge for tool pre-execution permission prompts. Kept
   * separate from `toolCtx` because a permission prompt is NOT an LLM tool —
   * it pauses an otherwise-normal tool inside its `beforeToolCall` gate and
   * uses the dedicated permission broadcast path, not `tool_pending`.
   * At most one request is in-flight at a time (gate preflight is sequential).
   */
  permissionBridge: InteractiveBridge<PermissionRequest, PermissionDecision>;
  unsubscribeAgent: () => void;
  /** 占用刷新是否已在途。用于合并同一会话的连发刷新，见 `pushContextUsage`。 */
  contextUsagePending?: boolean;
  /**
   * 轮内压缩是否正在进行。轮首压缩靠 `phase === 'compacting'` 表达，但轮内压缩发生在
   * run 中途、phase 必须保持 `running`，所以单独用这个标志点亮界面的「正在压缩」。
   */
  compactingInTurn: boolean;
  /** `cancel()` 正在拆这个会话（abort 之后、出表之前）。见 `canSteer` / 队列出队。 */
  stopping?: true;
  /**
   * 会话树句柄（transcript 的持久化真相）。行不存在的会话（`sessionCreated=false`）
   * 没有树，所有树操作按 `sessionCreated` 守卫跳过。
   */
  tree?: Session<SessionTreeMeta>;
  /** `agent.state.messages` 前缀中已落树的条数（水位线）。 */
  committedCount: number;
  /** 与已落树前缀逐位对齐的 entryId（长度 == committedCount）。moveLane 类操作
   *  用它把「数组下标语义」翻译成树上的目标 entry。 */
  entryIds: string[];
  /**
   * 本会话树操作的串行链：append / moveLane 与水位线更新必须按事件顺序执行，
   * 否则并发事件会取到交错的水位线。链上的失败已被捕获记录（见 enqueueTreeOp），
   * `flushTree` 等它落定即等价于旧的「flush 落库」。
   */
  treeChain: Promise<void>;
}

/** 一次在等备份恢复的发送 / 重试 / 编辑（见 `SessionManager.enterTurnWrite`）。 */
interface RestoreWait {
  /** 等待中被停止。 */
  cancelled: boolean;
  /** 这一轮已派发出去或已作罢（离开共享计数 / 被停止）时完成：后发的排队消息据此排在它后面。 */
  started: Promise<void>;
  markStarted(): void;
}

/** 备份恢复的会话写入独占（见 `SessionManager.beginRestore`）。 */
interface SessionRestoreLease {
  /** 在独占内把会话写回：一个事务提交，再拆掉被改写会话的活 agent。 */
  commit(records: SessionBackupRecord[], strategy: RestoreStrategy): Promise<AppliedSessions>;
  /** 离开独占，幂等。 */
  release(): void;
}

/** 恢复备份前等相关会话停下的上限；超时放弃这次恢复（issue #101）。 */
const RESTORE_STOP_TIMEOUT_MS = 10_000;
/** 等会话停下时复查状态的间隔。 */
const RESTORE_POLL_MS = 25;

// ─── Session Manager ───

class SessionManager {
  private sessions = new Map<string, AgentSession>();
  /** Guards against concurrent getOrCreateAgent calls for the same session. */
  private creating = new Map<string, Promise<AgentSession>>();
  /**
   * 各会话运行中发送的消息队列（issue #96）。独立于 `sessions`：停止任务会把 AgentSession
   * 出表，而队列要留下等用户处理。纯内存，空了就删；会话被删除时一并丢弃。
   */
  private queues = new Map<string, PromptQueue>();
  /**
   * 已进入 `prompt()`、还没等到 `agent_start` 的会话 → 那次调用的令牌。这段窗口里 phase
   * 仍是 idle，靠它把会话视为忙（见 `isBusy`）。`agent_start` 时清掉；没跑起来的那次在
   * `prompt()` 收尾时清掉自己那一枚。
   */
  private pendingStarts = new Map<string, object>();
  /**
   * 正在等备份恢复结束的发送 / 重试 / 编辑（issue #101），按会话。这时会话还没有在跑的一轮，
   * 页面却已显示运行态与停止键：`cancel` 命中这里就把它们标记为取消，门放行后不再派发。
   */
  private restoreWaits = new Map<string, Set<RestoreWait>>();
  /** True iff we're currently holding a SW keep-alive token. Tracked so
   *  acquire/release stay balanced even across error paths. */
  private keepAliveHeld = false;
  /** Subscription to MCPManager change notifications; pushes refreshed tools into every live session. */
  private mcpUnsubscribe?: () => void;
  /** 搜索引擎配置的 storage watch；变更后重建各会话的 `web_search`（描述里列的引擎会变）。 */
  private searchEnginesUnwatch?: () => void;

  /**
   * 订阅会影响工具集的配置变更（MCP 服务端、搜索引擎），把刷新后的工具集推给所有活跃
   * 会话。由 background 启动序列调用一次；幂等
   */
  watchToolConfig(): void {
    // Subscribe to MCPManager so we react AFTER its internal entries map is
    // reconciled — avoids racing two independent storage watchers.
    if (!this.mcpUnsubscribe) {
      this.mcpUnsubscribe = getMCPManager().subscribe(() => {
        void this.refreshAllSessionTools();
      });
    }
    if (!this.searchEnginesUnwatch) {
      this.searchEnginesUnwatch = searchEnginesConfig.watch(() => {
        void this.refreshAllSessionTools();
      });
    }
  }

  private getPendingToolSnapshot(agentSession: AgentSession): { toolName: string; toolCallId: string; args: any }[] {
    return agentSession.toolCtx.getPendingRequests().map(({ toolName, pending }) => ({
      toolName,
      toolCallId: pending.toolCallId,
      args: pending.request,
    }));
  }

  /** Snapshot of the session's in-flight permission prompt (0 or 1). */
  private getPendingPermissions(agentSession: AgentSession): PermissionRequest[] {
    const pending = agentSession.permissionBridge.getPending();
    return pending ? [pending.request] : [];
  }

  /**
   * Broadcast a full `session_state` snapshot for the session. Used by the
   * permission flow to push the inserted / updated `permissionRequest` card
   * plus the live `pendingPermissions` set in one shot — mirroring how
   * `maybeCompact` delivers an inserted `compactionSummary`.
   */
  private broadcastSessionSnapshot(agentSession: AgentSession): void {
    broadcastToViewers(agentSession.sessionId, {
      type: 'session_state',
      sessionId: agentSession.sessionId,
      messages: this.annotate(agentSession, agentSession.agent.state.messages),
      isRunning: agentSession.phase !== 'idle',
      isCompacting: agentSession.phase === 'compacting' || agentSession.compactingInTurn,
      pendingTools: this.getPendingToolSnapshot(agentSession),
      pendingPermissions: this.getPendingPermissions(agentSession),
    });
  }

  /**
   * IPC 广播用：给消息数组附上逐位对齐的树 entryId（消息编辑等按消息定位的树
   * 操作用它）。产出的是**副本**——entryId 绝不能混进 `agent.state.messages`，
   * 否则会被 syncTail 当消息体冻进树里。水位线之后的尾部消息（乐观 / 流式 /
   * 未落树）没有 id，UI 据此隐藏编辑入口。传入数组须与 state 前缀逐位对齐
   * （state 本体或其截断前缀，以及压缩广播的「+ 待投递 user」尾巴）。
   */
  private annotate(agentSession: AgentSession, messages: AgentMessage[]): BroadcastMessage[] {
    return messages.map((m, i) => {
      const entryId = agentSession.entryIds[i];
      return entryId !== undefined ? { ...m, entryId } : m;
    });
  }

  /**
   * 树操作串行入口：所有对本会话树的写（append / moveLane / decision entry）与
   * 水位线（committedCount / entryIds）更新都经这条链，保证按调用顺序执行。
   * 链上失败会被记录且不中断后续操作（水位线不前进，下一次 syncTail 会重试同一批
   * 消息）；返回本次操作的 promise，调用方可 await 它获得旧「flush 落库」语义。
   */
  private enqueueTreeOp(agentSession: AgentSession, op: () => Promise<void>): Promise<void> {
    const run = agentSession.treeChain.then(op);
    agentSession.treeChain = run.catch((err) => {
      console.error(`[session-manager] tree write failed for ${agentSession.sessionId}:`, err);
    });
    return run;
  }

  /**
   * 把 `agent.state.messages` 中尚未落树的尾部逐条追加进会话树——**transcript
   * 追加型变更的唯一入口**（message_end / agent_end / 各类取消标记 / 权限卡片 /
   * 压缩摘要都是尾部追加，统一由水位线增量覆盖）。重写型变更（重试回卷、权限
   * 决策）各自走显式树操作。
   *
   * 在链内读取**最新** state：事件间数组可能被 setter 整体替换（截断 / 追加），
   * 水位线语义天然吸收——只补「水位线之后」的增量。
   *
   * 只在构造本会话时确实读到了会话行（`sessionCreated`，此时才有树句柄）才写。
   */
  private syncTail(agentSession: AgentSession): Promise<void> {
    if (!agentSession.sessionCreated || !agentSession.tree) return Promise.resolve();
    return this.enqueueTreeOp(agentSession, async () => {
      while (agentSession.committedCount < agentSession.agent.state.messages.length) {
        const index = agentSession.committedCount;
        const entryId = await appendSessionMessage(
          agentSession.tree!,
          agentSession.agent.state.messages[index],
        );
        agentSession.entryIds.push(entryId);
        agentSession.committedCount = index + 1;
      }
    });
  }

  /** 等本会话已受理的树操作全部落定（等价于旧的「flush 落库」）。链上错误已在
   *  enqueueTreeOp 处记录，这里只等 settle、不再抛。 */
  private flushTree(agentSession: AgentSession): Promise<void> {
    return agentSession.treeChain;
  }

  /** 等全部会话的树操作链落定。备份采集前的 flush 信号（backup-handler）调用。 */
  async flushAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.treeChain));
  }

  /** 计算某个活会话当前分支的分支点信息（订阅快照 / agent_end / 切换分支后携带）。
   *  无树 / 无活会话返回 undefined。 */
  async getBranchInfo(sessionId: string): Promise<Record<string, BranchEntryInfo> | undefined> {
    const agentSession = this.sessions.get(sessionId);
    if (!agentSession?.tree) return undefined;
    const all = await agentSession.tree.findEntries({ order: 'oldestFirst' });
    return buildBranchInfo(all, agentSession.entryIds);
  }

  /**
   * 切换到某个分支：把 main lane 移到 `targetEntryId` 兄弟子树的最深叶（沿「最新
   * 子节点」下行——每个分叉处走 seq 最大的孩子，即该分支最近活跃的路径），重投影
   * 灌回 agent，并广播带最新分支信息的快照。仅 agent 空闲时受理（运行中切分支会
   * 拽走在途轮的上下文）。
   */
  async switchBranch(sessionId: string, targetEntryId: string): Promise<void> {
    // 会话写入的共享计数（issue #101）：备份恢复进行中就等它结束
    return sessionWriteGate.withShared(() => this.moveToBranch(sessionId, targetEntryId));
  }

  private async moveToBranch(sessionId: string, targetEntryId: string): Promise<void> {
    const agentSession = await this.getOrCreateAgent(sessionId);
    if (agentSession.phase !== 'idle') {
      console.debug('[session-manager] switch_branch: phase not idle, ignored', sessionId, agentSession.phase);
      return;
    }
    if (!agentSession.sessionCreated || !agentSession.tree) return;
    const tree = agentSession.tree;
    let branchInfo: Record<string, BranchEntryInfo> | undefined;
    let switched = false;
    await this.enqueueTreeOp(agentSession, async () => {
      // 复检 phase：等链 + 读库的窗口里可能有 prompt 抢跑（另一个窗口 / 快速连点），
      // 此刻整体替换 state 会撕碎在途轮的上下文——静默放弃，切换点已被新轮甩开。
      if (agentSession.phase !== 'idle') {
        console.debug('[session-manager] switch_branch: run started mid-switch, abandoned', sessionId);
        return;
      }
      const all = await tree.findEntries({ order: 'oldestFirst' });
      const byId = new Map(all.map((e) => [e.id, e]));
      if (!byId.has(targetEntryId)) throw new Error(`Branch target not found: ${targetEntryId}`);
      // 沿子节点下行到叶：all 是 seq 序，正序扫描时后写的孩子覆盖先写的，
      // latestChild 最终存的即「seq 最大的孩子」
      const latestChild = new Map<string, string>();
      for (const e of all) {
        if (e.parentId !== null) latestChild.set(e.parentId, e.id);
      }
      let leaf = targetEntryId;
      for (let next = latestChild.get(leaf); next !== undefined; next = latestChild.get(leaf)) {
        leaf = next;
      }
      await tree.moveLane('main', leaf);
      const entries = await tree.findEntriesOnBranch({ order: 'oldestFirst' });
      const { messages, entryIds } = projectEntries(entries);
      agentSession.agent.state.messages = sanitizeAgentMessages(messages);
      agentSession.entryIds = entryIds;
      agentSession.committedCount = messages.length;
      // op 内已有全树，就地算分支信息，免二次扫树
      branchInfo = buildBranchInfo(all, entryIds);
      switched = true;
    });
    // 广播前再确认：切换真的发生了、且没有新轮接管（接管者的广播才是权威）
    if (!switched || agentSession.phase !== 'idle') return;
    broadcastToViewers(sessionId, {
      type: 'session_state',
      sessionId,
      messages: this.annotate(agentSession, agentSession.agent.state.messages),
      isRunning: false,
      isCompacting: false,
      pendingTools: this.getPendingToolSnapshot(agentSession),
      pendingPermissions: this.getPendingPermissions(agentSession),
      ...(branchInfo !== undefined ? { branchInfo } : {}),
    });
    // 换了分支就是换了一整条消息序列，占用随之变化；这条路径不跑 agent，没有后续
    // message_end 会来纠正，不补的话环会一直停在另一条分支的数字上。
    this.pushContextUsage(sessionId);
  }

  /**
   * Injected as the permission gate's `RequestDecisionFn`. Runs while a tool
   * is paused in its `beforeToolCall` gate (loop is suspended here).
   *
   * Flow: insert a `pending` permissionRequest message → persist + broadcast →
   * await the user's click on the bridge → write the final decision back onto
   * that message → persist + broadcast → return the decision to the gate.
   *
   * The inserted message lands between the assistant(toolCall) and the
   * (not-yet-produced) toolResult — exactly the order needed so `convertToLlm`
   * filtering keeps toolCall↔toolResult adjacent for the provider.
   *
   * Terminal mapping: an explicit `bridge.resolve(decision)` returns that
   * decision; a `bridge.cancel()` / abort (user sent a new message, or the
   * session is being torn down) surfaces `INTERACTIVE_CANCELLED` → `dismissed`.
   */
  private async requestPermissionDecision(
    sessionId: string,
    request: PermissionRequest,
    signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    const agentSession = this.sessions.get(sessionId);
    // No live session (shouldn't happen — gate fires only for a live agent),
    // fail closed as dismissed so the tool does not execute.
    if (!agentSession) return 'dismissed';

    // ① 插入 pending 卡片消息（setter 赋值，与 compaction 同款）。
    agentSession.agent.state.messages = [
      ...agentSession.agent.state.messages,
      createPermissionRequestMessage(request),
    ];

    // ② 先发起 bridge 请求——它会**同步**置上 pending（Promise executor 同步执行），
    // 这样紧接着的 broadcast 才能在 pendingPermissions 里带上本次请求。若先广播
    // 再 request，那一帧 pendingPermissions 会是空的，UI 会把刚插入的卡片误判为
    // 已失效（失效判定 = toolCallId 不在活 pending 快照里）。
    const decisionPromise = agentSession.permissionBridge.request(request.toolCallId, request, signal);
    // 卡片是尾部追加：syncTail 会把它映射为 permissionRequest CustomEntry 落树
    void this.syncTail(agentSession);
    this.broadcastSessionSnapshot(agentSession);

    // ③ 等用户在卡片上点击（或被取消 / abort）。
    const result = await decisionPromise;
    const decision: PermissionDecision =
      result === INTERACTIVE_CANCELLED ? 'dismissed' : result;

    // 会话在等待期间被销毁 / 替换：放弃回写与广播，避免复活已删会话行。
    if (this.sessions.get(sessionId) !== agentSession) return decision;

    // ④ 决策回写。内存态按 toolCallId 就地更新卡片（UI 真相）；树是 append-only，
    // 不改历史 entry——追加一条 permissionDecision CustomEntry，投影层折叠后与
    // 内存态同形（round-trip 一致）。decision entry 不投影成独立消息，故不动
    // 水位线 / entryIds。
    //
    // 已知边界（接受）：steering 取消（dismissed）时本 entry 与被 steer 的 user
    // 消息在链上竞序，若落在 user entry 之后、且用户随后 retry 回卷到该 user，
    // decision entry 会被留在旧分支外，冷加载后卡片折叠回 pending 形态——UI 的
    // 「不在活 pending 集合即过期」规则会把它渲染成过期卡，无功能影响。
    agentSession.agent.state.messages = agentSession.agent.state.messages.map((m) =>
      isPermissionRequest(m) && m.toolCallId === request.toolCallId
        ? { ...m, decision }
        : m,
    );
    if (agentSession.sessionCreated && agentSession.tree) {
      void this.enqueueTreeOp(agentSession, async () => {
        await agentSession.tree!.appendCustomEntry(PERMISSION_DECISION_CUSTOM_TYPE, {
          toolCallId: request.toolCallId,
          decision,
          timestamp: Date.now(),
        });
      });
    }
    this.broadcastSessionSnapshot(agentSession);

    return decision;
  }

  /**
   * Rebuild every live session's tool array from current MCP + search-engine config.
   * Called when the user adds, removes, enables, disables, or edits an MCP
   * server, or changes the search-engine list. The agent reads `preamble.tools` before every request, so a
   * mid-run update is safe — the next assistant turn picks up the new tools.
   *
   * Sessions refresh in parallel; manager-level dedup prevents fan-out reconnects.
   */
  private async refreshAllSessionTools(): Promise<void> {
    if (this.sessions.size === 0) return;
    await Promise.allSettled(
      Array.from(this.sessions.values()).map(async (agentSession) => {
        try {
          const tools = await buildSessionToolArray(agentSession.toolCtx);
          agentSession.preamble.tools = tools;
        } catch (err) {
          console.warn(`[tools] failed to refresh tools for session ${agentSession.sessionId}:`, err);
        }
      }),
    );
  }

  /**
   * Acquire / release a SW keep-alive token based on whether any session
   * has active work in flight. Counts both `running` (agent streaming) and
   * `preparing` (a retry's async setup) so the SW doesn't suspend
   * mid-preparation — a suspension there would leave the session with
   * phase='preparing' but no actual work in flight, since phase is in-memory
   * state.
   *
   * Uses the shared ref-counted helper in `lifecycle/keepalive.ts` so multiple
   * subsystems (agent runs, active recordings, ...) coexist without
   * stomping each other.
   */
  private updateKeepAlive(): void {
    const hasActive = [...this.sessions.values()].some(s => s.phase !== 'idle');
    if (hasActive && !this.keepAliveHeld) {
      this.keepAliveHeld = true;
      acquireKeepAlive();
    } else if (!hasActive && this.keepAliveHeld) {
      this.keepAliveHeld = false;
      releaseKeepAlive();
    }
  }

  /** 是否有任一会话非 idle。供自动整理调度的 idle 门控：有活跃对话则不自动整理。 */
  hasActiveSession(): boolean {
    return [...this.sessions.values()].some((s) => s.phase !== 'idle');
  }

  /**
   * 解析「本会话该用哪个模型」成 pi-ai 运行时 `Model`。读存储（凭据 + 自定义 provider + 额外模型）
   * 后委托纯函数 `resolveModel`。
   *
   * `identity` 是「本会话的模型身份」——来自会话行或 prompt/retry 携带值；缺省（undefined）
   * 时回退到全局 `lastSelectedModel` 充当「新对话默认种子」（向后兼容：旧消息 / 旧会话行
   * 无模型时仍能解析）。解析失败返回 null，由调用方诚实报错。
   */
  private async resolveSessionModel(
    identity?: ModelIdentity,
  ): Promise<{ model: Model<Api>; provider: string; modelId: string } | null> {
    const [globalModel, creds, customProvs, extraModels] = await Promise.all([
      identity ? Promise.resolve(null) : lastSelectedModel.getValue(),
      providerCredentials.getValue(),
      customProvidersStorage.getValue(),
      builtinExtraModels.getValue(),
    ]);
    const modelCfg = identity ?? globalModel;
    if (!modelCfg) return null;

    const model = resolveModel(modelCfg, creds, customProvs ?? [], extraModels ?? {});
    if (!model) return null;

    return { model, provider: modelCfg.provider, modelId: modelCfg.modelId };
  }

  /**
   * 解析一个「辅助任务」（压缩摘要 / 自动标题）该用哪个模型 + 凭证：
   * - `configuredId` 为 null → 跟随主模型 `fallback`（默认语义）。
   * - 配置了但解析不出（模型被删 / provider 没了）或无可用凭证 → console.warn 后静默
   *   回退主模型。辅助任务是后台增益，绝不因配错而中断本轮发送。
   *
   * 返回 `{ model, apiKey }`；apiKey 可能为 undefined（连主模型都无凭证），由调用方处理
   * （压缩走「无 key 则裸发」，标题直接放弃）。`tag` 只用于日志前缀。
   */
  private async resolveAuxiliaryModel(
    configuredId: ModelIdentity | null,
    fallback: Model<Api>,
    tag: string,
  ): Promise<ModelTarget> {
    if (configuredId) {
      const resolved = await this.resolveSessionModel(configuredId);
      if (!resolved) {
        console.warn(`[${tag}] configured model cannot be resolved (possibly deleted), falling back to main model`, configuredId);
      } else {
        const apiKey = await resolveProviderApiKey(resolved.model.provider);
        const usable = usableModelTarget({ model: resolved.model, apiKey });
        if (usable) return usable;
        console.warn(`[${tag}] configured model has no usable credentials, falling back to main model`, configuredId);
      }
    }
    // 回退主模型（未配置 / 解析失败 / 无凭证）：此刻才解析主模型凭证，避免配置可用时
    // 对主 provider 做无谓的 OAuth 刷新。
    return { model: fallback, apiKey: await resolveProviderApiKey(fallback.provider) };
  }

  /** 压缩（摘要）模型：读全局 `compactionModel` 配置后走辅助模型解析。 */
  private async resolveCompactionModel(fallback: Model<Api>): Promise<ModelTarget> {
    return this.resolveAuxiliaryModel(await compactionModel.getValue(), fallback, 'compaction');
  }

  /**
   * 首轮结束后自动生成标题（设置可开关 / 选模型）。只在「transcript 恰有一条 user 消息、
   * 本轮产出了正文、行标题仍是默认的首句截断」时跑一次；用户在首轮中已改名则让位。
   * 不占 phase（不阻塞下一轮发送、不改 isRunning），但要自己持 keepalive——agent_end
   * 已把 phase 置回 idle，否则 SW 可能在补全返回前被回收。失败只 warn，保留默认标题。
   */
  private async maybeGenerateTitle(agentSession: AgentSession, messages: AgentMessage[]): Promise<void> {
    // 已发过请求（只生成一次）或有一次在途（首轮重试得快）：都不再来。
    if (!agentSession.sessionCreated || agentSession.titleAttempted || agentSession.titleController) return;
    const source = collectTitleSource(messages);
    if (!source) return;

    // 纯同步的资格判断做完就登记 controller、持 keepalive：后面每个 await（读设置 / 读行 /
    // 解析凭证含 OAuth 刷新 / 补全）都可能撞上 cancel / destroySession，必须可 abort；
    // agent_end 已把 phase 置 idle、主流程的保活已放，准备阶段也不能让 SW 被回收。
    const controller = new AbortController();
    agentSession.titleController = controller;
    acquireKeepAlive();
    try {
      const settings = resolveAutoTitleSettings(await autoTitleSettings.getValue());
      if (!settings.enabled || controller.signal.aborted) return;

      const { sessionId } = agentSession;
      const expected = defaultSessionTitle(source.userText);
      const before = await sessionStore.loadMeta(sessionId);
      if (controller.signal.aborted || before?.title !== expected) return;

      const target = await this.resolveAuxiliaryModel(settings.model, agentSession.agent.state.model, 'auto-title');
      if (controller.signal.aborted) return;
      if (!target.apiKey) {
        // 无凭证的 provider（本地 Ollama 等）：开关看着是开的却不会生效，留条 debug 可查。
        console.debug('[auto-title] no usable credentials for the title model, skipping');
        return;
      }

      // 进入模型调用即消耗掉唯一的一次机会（失败也不重来：与「首轮结束生成一次」的语义一致）。
      agentSession.titleAttempted = true;
      const title = await generateSessionTitle({
        model: target.model,
        apiKey: target.apiKey,
        userText: source.userText,
        assistantText: source.assistantText,
        signal: controller.signal,
      });
      if (!title || controller.signal.aborted) return;
      // 生成期间用户可能已改名：条件写——事务内仍是默认标题才替换（手动改名走另一条写路径，
      // 事务外的「读比写」不原子）。
      // 写入走共享计数：恢复进行中就等它结束；恢复停下会话时会中止标题生成，醒来后复查
      const renamed = await sessionWriteGate.withShared(async () =>
        !controller.signal.aborted && sessionStore.renameIfTitle(sessionId, expected, title),
      );
      if (!renamed) return;
      broadcastAll({ type: 'session_renamed', sessionId, title });
    } catch (err) {
      if (!controller.signal.aborted) console.warn('[auto-title] generation failed:', err);
    } finally {
      if (agentSession.titleController === controller) agentSession.titleController = undefined;
      releaseKeepAlive();
    }
  }

  /** Get or create the `AgentSession` for a session id.
   *
   *  `turnModel` 是本轮发送携带的模型身份（prompt / retry / editMessage 的 `turn.model`）。
   *  仅在需要冷建 agent 时生效，用于让用户当下的选择压过会话行里可能已失效的旧模型
   *  （issue #62）。不带 turn 的入口（如 switchBranch）省略即可。
   *
   *  并发去重（`creating`）按 sessionId 合并：同一会话的并发冷建只跑一次，后到者拿到
   *  先到者的 agent；后到者自己的 `turnModel` 随后在 prompt / retry 的 modelChanged
   *  分支里照常生效。但先到者可能正是拿着那份失效身份建失败的——那种情况下带了
   *  `turnModel` 的调用方不该被连坐，清掉失败的 pending 后重跑一轮，用自己的身份建。 */
  private async getOrCreateAgent(
    sessionId: string,
    turnModel?: ModelIdentity,
  ): Promise<AgentSession> {
    for (;;) {
      const existing = this.sessions.get(sessionId);
      if (existing) return existing;

      // Guard against concurrent creation
      const pending = this.creating.get(sessionId);
      if (pending) {
        try {
          return await pending;
        } catch (err) {
          // 自己没带身份 → 没有比先到者更好的牌可打，如实抛出。
          if (!turnModel) throw err;
          if (this.creating.get(sessionId) === pending) this.creating.delete(sessionId);
          continue;
        }
      }

      const promise = this.createAgent(sessionId, turnModel);
      this.creating.set(sessionId, promise);
      try {
        const agentSession = await promise;
        return agentSession;
      } finally {
        // 只清自己那一条：失败重试的窗口里可能已有别的调用方装上了新的 pending。
        if (this.creating.get(sessionId) === promise) this.creating.delete(sessionId);
      }
    }
  }

  /**
   * 创建并安装一个 `AgentSession`（每会话仅一次，由 `getOrCreateAgent` 的 `creating`
   * 去重守卫）。流程：加载会话行（本会话模型 / 思考档的真相来源）→ 解析模型 →
   * 造每会话独立工具 + 授权 bridge → 一次成形 systemPrompt → 构造 Agent → wire 订阅
   * → 入 map。
   *
   * 到达这里时会话行一定已存在：brand-new 会话的行由 prompt() 在本函数前写好（带本轮
   * 携带的选择），已有会话的行带它自己存的选择。in-place 的 retry / 切模型路径复用活
   * agent，不走这里。
   *
   * 模型身份优先级：本轮 turn（`turnModel`）> 会话行 > 全局种子。见下方注释。
   */
  private async createAgent(
    sessionId: string,
    turnModel?: ModelIdentity,
  ): Promise<AgentSession> {
    // 会话行 = 本会话模型 / 思考档的真相来源；transcript 从会话树投影
    //（store.open 已 sanitize，issue #43，此处拿到的即干净数据）。
    const loaded = await sessionStore.open(sessionId);
    const existingSession = loaded?.record;
    const messages: AgentMessage[] = existingSession?.messages ?? [];
    const sessionCreated = !!existingSession;

    // 模型身份三级优先：本轮 turn（`turnModel`）> 会话行 > 全局种子。
    //
    // turn 必须压过会话行：模型被下架（provider 更新模型列表 / pi-ai 升级）后，会话行
    // 里存的旧模型再也解析不出，而用户已经在输入框换成了仍然可用的模型。若此处只认会话
    // 行就会先 throw，用户换任何模型都发不出去（issue #62）。
    //
    // 行里没有可用模型（空串 / 旧备份恢复来的）时传 undefined，让 resolveSessionModel
    // 回退全局种子。
    const sessionIdentity: ModelIdentity | undefined =
      existingSession?.provider && existingSession?.model
        ? { provider: existingSession.provider, modelId: existingSession.model }
        : undefined;
    // 逐级降落。turn 身份解析不出（用户选的模型也没了 / 凭据被并行 tab 拔掉）时要先落回
    // 会话行，而不是直接跳到全局种子——会话行往往仍然有效，跳过它会让本可成功的冷建失败，
    // 连带把并发等在同一次冷建上的其它调用方一起拖垮。
    let resolved = turnModel ? await this.resolveSessionModel(turnModel) : null;
    let usedIdentity: 'turn' | 'row' | 'seed' = 'turn';
    if (!resolved) {
      // sessionIdentity 为空时 resolveSessionModel 自己会回退全局种子（旧会话行 / 旧备份）
      resolved = await this.resolveSessionModel(sessionIdentity);
      usedIdentity = sessionIdentity ? 'row' : 'seed';
    }
    if (!resolved && sessionIdentity) {
      // 会话行的模型也解析不出（下架 / provider 被删）：用全局种子顶上，让「打开旧会话」
      // 「切分支」这类不发请求的操作不至于整体不可用。顶上的身份不落库——会话行保留原身份，
      // UI 据它把失效模型显示出来让用户重选。
      console.warn('[session-manager] session model cannot be resolved, falling back to global default', sessionId, sessionIdentity);
      resolved = await this.resolveSessionModel(undefined);
      usedIdentity = 'seed';
    }
    if (!resolved) throw new Error(t('errors.modelUnavailable'));

    // 活 agent 挂的是全局种子、而会话行明明写着另一个（已失效的）模型：两者不一致，标记之。
    // 派发路径见到该标记会拒发，除非本轮 turn 显式带来一个能解析的模型——所以顶上来的种子
    // 绝不会「悄悄替用户换个模型发出去」。会话行本来就没有模型时不算（那是既有的种子语义）。
    const usedFallback = usedIdentity === 'seed' && !!sessionIdentity;

    // 本轮 turn 压过了会话行的失效身份：把行改正（会话行是真相）。此后 prompt / retry
    // 的 modelChanged 判定会因 modelKey 已等于 turnKey 而为 false，不会重复写库。
    if (
      existingSession &&
      turnModel &&
      usedIdentity === 'turn' &&
      (turnModel.provider !== existingSession.provider || turnModel.modelId !== existingSession.model)
    ) {
      await sessionStore.updateSettings(sessionId, {
        provider: turnModel.provider,
        model: turnModel.modelId,
      });
    }

    const thinkingLvl = existingSession?.thinkingLevel || (await lastSelectedThinkingLevel.getValue());

    // 每会话独立的工具 + bridge。
    const { tools: sessionTools, ctx: toolCtx } = await createSessionTools(sessionId);

    // 工具执行前授权门禁：每会话一个独立 bridge；用它构造绑定到本会话
    // `requestPermissionDecision` 的 beforeToolCall 闭包。requestDecision 在
    // gate 真正触发时才按 sessionId 反查 `AgentSession`（那时一定已入 map），因此
    // 这里不构成与 agent / AgentSession 的循环依赖。
    const permissionBridge = createInteractiveBridge<PermissionRequest, PermissionDecision>();
    const beforeToolCall = createPermissionGate(
      PERMISSION_GATES,
      (request, signal) => this.requestPermissionDecision(sessionId, request, signal),
    );

    // systemPrompt 一次成形（含 skills 索引 + 用户指令）。composeSystemPrompt 是
    // systemPrompt 的单一来源，与切模型 / retry / 派发前刷新走同一条路径，保证四处
    // 产出逐字节一致。
    const preamble: AgentPreamble = {
      systemPrompt: await composeSystemPrompt(sessionId),
      tools: sessionTools,
    };

    // 档位夹到该模型支持范围：off→强制思考模型取最低支持档、超限档取上限、未知值兜底，
    // 保证实际发出的 effective 档与 ChatInput 的 displayThinkingLevel 一致
    const agent = createCebianAgent({
      model: resolved.model,
      preamble,
      thinkingLevel: clampThinkingLevel(resolved.model, (thinkingLvl || 'medium') as ThinkingLevel),
      messages,
      sessionId,
      beforeToolCall,
      // 轮内上下文管理。两者都按 sessionId 反查 AgentSession（同 beforeToolCall 的
      // 做法）——agent 先于 AgentSession 构造，这里还拿不到它的引用。
      prepareNextTurnWithContext: (turn, signal) =>
        this.compactMidTurn(sessionId, turn.context, signal),
      // error / aborted 的 turn 也会走到这里（返回值被忽略），而停轮判据会追加一条说明
      // 消息，所以只对正常结束的 turn 判。
      finishTurn: async (turn, signal) => {
        const { stopReason } = turn.message;
        if (stopReason === 'error' || stopReason === 'aborted') return undefined;
        return (await this.shouldStopForContext(sessionId, signal)) ? { action: 'end' } : undefined;
      },
    });

    const agentSession: AgentSession = {
      agent,
      sessionId,
      sessionCreated,
      phase: 'idle',
      modelKey: `${resolved.provider}/${resolved.modelId}`,
      preamble,
      ...(usedFallback ? { modelFallback: true } : {}),
      toolCtx,
      permissionBridge,
      unsubscribeAgent: () => {},
      compactingInTurn: false,
      tree: loaded?.tree,
      // 水位线与投影对齐表：冷加载的全部消息都已在树上
      committedCount: messages.length,
      entryIds: loaded?.entryIds ? [...loaded.entryIds] : [],
      treeChain: Promise.resolve(),
    };
    this.wireSubscriptions(agentSession);
    this.sessions.set(sessionId, agentSession);
    return agentSession;
  }

  /**
   * Wire agent + toolCtx event subscriptions into an `AgentSession`.
   *
   * Only ever called once per entry, from `createAgent` — the in-place
   * retry / model-switch paths reuse the live agent and toolCtx, so there is
   * no re-wiring. The toolCtx listener is intentionally fire-and-forget:
   * every teardown path (`cancel`, `destroySession`) calls `toolCtx.dispose()`,
   * which clears its listeners, so we don't keep a separate unsubscribe handle
   * for it. The agent listener does keep `unsubscribeAgent` because teardown
   * detaches it explicitly before disposing.
   *
   * The subscription callbacks close over `agentSession`, so the agent / toolCtx
   * fields stay reachable as the object's own properties — there is no stale
   * closure problem.
   */
  private wireSubscriptions(agentSession: AgentSession): void {
    agentSession.unsubscribeAgent = agentSession.agent.subscribe(async (event: AgentEvent) => {
      await this.handleAgentEvent(agentSession, event);
    });
    agentSession.toolCtx.subscribe((toolName, pending) => {
      if (pending) {
        broadcastToViewers(agentSession.sessionId, {
          type: 'tool_pending',
          sessionId: agentSession.sessionId,
          toolName,
          toolCallId: pending.toolCallId,
          args: pending.request,
        });
      } else {
        broadcastToViewers(agentSession.sessionId, {
          type: 'tool_resolved',
          sessionId: agentSession.sessionId,
          toolName,
        });
      }
    });
  }

  private async handleAgentEvent(agentSession: AgentSession, event: AgentEvent): Promise<void> {
    const { sessionId, agent } = agentSession;

    switch (event.type) {
      case 'agent_start':
        // Any path that calls `agent.continue()` / `agent.prompt()` ends up
        // here — including retry, which leaves phase='preparing' until this
        // event flips it forward to 'running'. Direct prompt() entries go
        // 'idle' → 'running'; both transitions are valid and collapse to a
        // single line.
        //
        // 状态机硬约束：进入 running 的唯一入口就是本事件，且只能从
        // preparing / idle 前进（preparing → running 单向不可逆）。其他
        // 任何地方不准手动置 running；这里断言锁死方向。
        //
        // 例外：手动压缩（`compact()`）占着 compacting 时，是准备阶段已越过 idle 门的 prompt
        // 在压缩期间开跑。让用户消息优先：中止在途摘要，compact() 随后静默放弃。只认手动
        // 压缩——轮首自动压缩被抢跑属于既有的并发 prompt 竞态，其取消收尾会提交待投递消息并
        // 广播停止，不能在这里触发。
        if (
          agentSession.phase === 'compacting' &&
          agentSession.manualCompaction &&
          agentSession.compactionController === agentSession.manualCompaction
        ) {
          agentSession.manualCompaction.abort();
          agentSession.manualCompaction = undefined;
        } else if (agentSession.phase !== 'preparing' && agentSession.phase !== 'idle') {
          console.warn(
            `[session-manager] agent_start from unexpected phase '${agentSession.phase}' for ${sessionId}`,
          );
        }
        agentSession.phase = 'running';
        broadcastToViewers(sessionId, { type: 'agent_start', sessionId });
        this.updateKeepAlive();
        this.pendingStarts.delete(sessionId);
        this.resumeQueue(sessionId);
        break;

      case 'message_start':
        // 插话消息被 loop 投进转录：从排队列表里移出（按引用匹配，只认交给 steer 的那个对象）
        if (event.message.role === 'user' && this.queues.get(sessionId)?.consumeSteered(event.message)) {
          this.broadcastQueue(sessionId);
        }
        break;

      case 'message_update':
        if (event.message.role === 'assistant') {
          // 压缩成 StreamOp 增量帧并按时间窗合并——逐条全量克隆整条消息的
          // 成本随回复长度二次增长，见 stream-broadcast.ts 头注释
          queueStreamEvent(sessionId, event.assistantMessageEvent);
        }
        break;

      case 'message_end': {
        // 消息已定稿：待发的流式帧必须丢弃，否则晚到的 trailing 帧会用
        // 过期 partial 覆盖下面这条包含最终内容的广播
        dropStreamBroadcast(sessionId);
        const messages = [...agent.state.messages];
        broadcastToViewers(sessionId, { type: 'message_end', sessionId, messages: this.annotate(agentSession, messages) });
        void this.syncTail(agentSession);
        // 占用指示：单独一帧异步补发，不让读设置 + 估算挡住上面这条定稿广播。
        this.pushContextUsage(sessionId);
        break;
      }

      case 'agent_end': {
        dropStreamBroadcast(sessionId);
        agentSession.phase = 'idle';
        this.updateKeepAlive();
        // Cancel any pending interactive tools on this session
        agentSession.toolCtx.cancelAll();
        // 同理取消在途的授权请求（→ dismissed），否则 run 结束后 gate 还在
        // await 一个永不到来的点击。
        agentSession.permissionBridge.cancel();
        const messages = [...agent.state.messages];
        // 收尾同步 + 等落定（失败已在链上记录，吞掉以免打断 pi 的事件派发）。
        // 通常尾部的 message_end 已把内容同步进树，但
        // pi-agent-core 的 handleRunFailure（abort / error 路径）会把合成的
        // assistant 标记直接 append 进 `state.messages` 且不发 message_end——
        // 若不在此补一次 syncTail，该标记只到达了 viewer 广播、never 落树，
        // 下次冷加载即消失。syncTail 按水位线增量，无新消息时是 no-op，
        // 每次 agent_end 无条件调用是安全的。
        //
        // 先落树再广播：agent_end 携带最新分支结构（retry / 编辑刚造出的新分支
        // 要在本轮 entry 全部进树后才可见），且 annotate 需要齐全的水位线。
        await this.syncTail(agentSession).catch(() => undefined);
        const branchInfo = await this.getBranchInfo(sessionId).catch(() => undefined);
        broadcastToViewers(sessionId, {
          type: 'agent_end',
          sessionId,
          messages: this.annotate(agentSession, messages),
          ...(branchInfo !== undefined ? { branchInfo } : {}),
        });
        this.pushContextUsage(sessionId);
        // 首轮收尾后的自动标题：独立后台任务，不阻塞事件派发、失败不影响会话。
        // 方法内部已 try/catch；这里再兜一层是防 try 之前的同步段抛出变成 unhandled rejection。
        void this.maybeGenerateTitle(agentSession, messages).catch((err) => {
          console.warn('[auto-title] unexpected failure:', err);
        });
        this.settleQueueAfterRun(agentSession);
        break;
      }
    }
  }

  /** Send a prompt to the agent for a session.
   *
   *  `turn` 是页面随本条消息携带的「本次发送所用的模型 / 思考档」——属于该会话
   *  的选择。新会话据它建行；已有会话据它就地刷新活 agent 并落库到会话行（会话
   *  行是真相）。缺省时回退全局 lastSelectedModel 充当「新对话默认种子」（向后兼容）。
   *
   *  `slashPrompt` 是本轮携带的斜杠提示词，在 user 消息信封里自成一块，不与用户
   *  自己敲的话混在一起（见 lib/ai-config/slash-prompt.ts）。
   *
   *  `delivery`：页面认为会话正忙时携带（issue #96）。会话确实还忙就排队 / 插话；已经
   *  空闲了（页面视图过期）则当普通发送。
   *
   *  返回这条消息是否已交出去（交给 agent、提交进转录，或收进队列）。 */
  async prompt(
    sessionId: string,
    text: string,
    attachments: Attachment[] = [],
    turn?: TurnSettings,
    slashPrompt?: SlashPrompt,
    delivery?: FollowUpDelivery,
  ): Promise<boolean> {
    // 普通发送还在等备份恢复时又发来排队 / 插话（页面已显示运行态）：同步记下前面那几条，等它们
    // 派发出去（或作罢）再往下走，保证先发的先到——放行时各自醒来的先后不可靠（issue #101）
    const ahead = delivery ? [...(this.restoreWaits.get(sessionId) ?? [])] : [];
    if (ahead.length > 0) await Promise.all(ahead.map((wait) => wait.started));
    // 会话写入的共享计数（issue #101）：备份恢复进行中就等它结束，下面按会话的最新状态处理。
    // 只包住派发前的准备，派发出去时（startPrompt）就离开，正在跑的回复不占计数。普通发送的
    // 等待可被停止取消；排队 / 插话不进运行态，没有停止键，照常等待后入队
    let leaveWrite: () => void;
    let waited = false;
    if (delivery) {
      leaveWrite = await sessionWriteGate.enterShared();
    } else {
      const entered = await this.enterTurnWrite(sessionId);
      if (!entered) return false;
      ({ leave: leaveWrite, waited } = entered);
    }
    const prompt: QueuedPrompt = { id: crypto.randomUUID(), text, attachments, slashPrompt, turn: turn ?? {} };
    if (ahead.some((wait) => wait.cancelled)) {
      // 读库可能抛错：用 finally 释放共享计数，否则计数泄漏会让之后的恢复一直超时
      try {
        // 新对话的首条在等待中被停止：会话从没建出来，页面已退回「新对话」、丢掉了临时 id，
        // 没有地方能显示或处理暂停的队列。这条随首条一起作罢，不留孤儿队列
        if (!this.sessions.has(sessionId) && !(await sessionStore.loadMeta(sessionId))) {
          if (this.queues.delete(sessionId)) this.broadcastQueue(sessionId);
          return false;
        }
        // 前面那条在等待中被停止：停止语义是排队消息暂停保留（#96），这条也进队列并暂停
        const queue = this.queueFor(sessionId);
        queue.enqueue(prompt);
        queue.paused = true;
        this.broadcastQueue(sessionId);
        return true;
      } finally {
        leaveWrite();
      }
    }
    // 不带 delivery 却撞上一轮正在准备（典型：自动出队刚取走最后一条，页面看着空闲）：
    // 普通发送此刻必然与它撞车，改为排队。
    if ((delivery && this.isBusy(sessionId)) || (!delivery && this.pendingStarts.has(sessionId))) {
      try {
        await this.acceptFollowUp(sessionId, prompt, delivery ?? 'queue');
      } finally {
        leaveWrite();
      }
      return true;
    }

    // 从这里（同步，先于任何 await）到 agent_start，会话看着空闲、其实已有一轮在准备：
    // 记下令牌，让运行中发来的消息和出队派发都把这段窗口当忙。
    const token = {};
    this.pendingStarts.set(sessionId, token);
    let failed = false;
    try {
      return await this.startPrompt(sessionId, text, attachments, leaveWrite, turn, slashPrompt);
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      leaveWrite();
      // 令牌还在 = 这次没跑起来（被取消、上下文到顶、撞上进行中的一轮、抛错）。会话就此
      // 空闲的话，队列里的消息没有收尾会来发，暂停交给用户处理。
      if (this.pendingStarts.get(sessionId) === token) {
        this.pendingStarts.delete(sessionId);
        const queue = this.queues.get(sessionId);
        if (queue && !queue.isEmpty && !this.isBusy(sessionId)) {
          queue.paused = true;
          this.broadcastQueue(sessionId);
        }
      }
      // 等过恢复的这一轮没跑起来就报错了：错误只回给发起的窗口，旁观的窗口也因等待提示进了
      // 运行态，给所有观看者发一次复位
      if (failed && waited) void this.broadcastIdleReset(sessionId);
    }
  }

  /** 普通发送：建会话、换模型、组装消息、轮首压缩，然后派发给 agent。返回值同 `prompt()`。 */
  private async startPrompt(
    sessionId: string,
    text: string,
    attachments: Attachment[],
    /** 派发出去时离开会话写入的共享计数（见 prompt） */
    leaveWrite: () => void,
    turn?: TurnSettings,
    slashPrompt?: SlashPrompt,
  ): Promise<boolean> {
    // Persist + broadcast 'session_created' for brand-new sessions BEFORE any
    // agent setup work (model resolve, tool factory, MCP, createAgent — easily
    // several hundred ms). Without this the UI stays on /chat/new with an empty
    // title and a no-op "new chat" button until the first agent_start arrives.
    //
    // Detection: not in the live sessions map AND no DB record. The DB record
    // we write here is what getOrCreateAgent's sessionStore.load() will find,
    // so `agentSession.sessionCreated` is set to true by createAgent() naturally,
    // and we don't need a second persist-and-broadcast inside this method.
    if (!this.sessions.has(sessionId)) {
      const existing = await sessionStore.load(sessionId);
      if (!existing) {
        const [globalModel, instructions, globalThinking] = await Promise.all([
          lastSelectedModel.getValue(),
          userInstructionsStorage.getValue(),
          lastSelectedThinkingLevel.getValue(),
        ]);
        // 建行用本轮携带的 turn；缺省回退全局种子。模型仍为空则拒绝建行
        // （否则后续 getOrCreateAgent 会 throw，留下一条空模型的孤儿会话行）。
        const modelCfg = turn?.model ?? globalModel;
        const thinkingLvl = turn?.thinkingLevel ?? globalThinking;
        if (!modelCfg) {
          throw new Error(t('errors.modelUnavailable'));
        }
        const sessionTitle = defaultSessionTitle(text);
        try {
          await sessionStore.create({
            id: sessionId,
            title: sessionTitle,
            model: modelCfg.modelId,
            provider: modelCfg.provider,
            userInstructions: instructions || '',
            thinkingLevel: thinkingLvl || 'medium',
          });
          broadcastToViewers(sessionId, {
            type: 'session_created',
            sessionId,
            title: sessionTitle,
          });
        } catch (err) {
          // Race: another concurrent prompt() for the same brand-new id won
          // the create. Re-throw anything that isn't a duplicate-id violation;
          // the winning call has already broadcast 'session_created'.
          if (!(err instanceof SessionError && err.code === 'already_exists')) throw err;
        }
      }
    }

    // 传本轮 turn 的模型：冷建 agent 时它压过会话行里可能已失效的旧模型（issue #62）。
    const agentSession = await this.getOrCreateAgent(sessionId, turn?.model);

    if (agentSession.phase === 'preparing' || agentSession.phase === 'compacting') {
      // A retry's preparation OR a compaction is already in flight for this
      // session. The UI gates the composer to prevent concurrent prompts,
      // but a stale or out-of-order IPC could still arrive — dispatching a
      // fresh turn now would race the in-flight `continue()` / compaction and
      // corrupt the phase machine. Silently dropping matches `retry()`'s
      // phase-guard pattern; the in-flight work's broadcasts reconcile every
      // viewing window to the correct state.
      console.debug('[session-manager] prompt: phase busy, ignored', sessionId, agentSession.phase);
      return false;
    }

    // 会话挂着顶上来的兜底模型（会话行的模型已失效）而本轮没带来任何模型：派发就等于
    // 「悄悄换个模型替用户发出去」。在改动任何会话字段之前就拒绝（issue #62）。
    const turnKey = turn?.model
      ? `${turn.model.provider}/${turn.model.modelId}`
      : null;
    if (agentSession.modelFallback && turnKey == null) {
      throw new Error(t('errors.modelUnavailable'));
    }

    // 模型 / 思考档切换检测：以本轮携带的 turn 为准（而非全局）。model 与
    // thinkingLevel 在协议里各自可选，故分别判断、分别落库——只要任一项变了就刷新活
    // agent 并把变的字段写回会话行（会话行是真相）。turn 缺省（旧客户端不带）时整段
    // 跳过，活 agent 保持会话选择不动。
    if (turn) {
      const modelChanged = turnKey != null && turnKey !== agentSession.modelKey;
      // 本轮显式带来了模型 → 兜底状态就此解除。turnKey 恰好等于兜底模型时 modelChanged
      // 为 false，但那同样是用户的显式选择，一并放行并在下面把会话行改正。
      const clearedFallback = turnKey != null && agentSession.modelFallback === true;
      if (modelChanged) {
        // 就地刷新活 agent。与 retry 不同，这里没有 resume/cancel 窗口：换字段是同步
        // 赋值，下面正常派发会触发 agent_start，故不进 preparing、不挂 controller。
        // `resolveSessionModel` 按 turn 身份解析（自定义 provider 查表 / copilot OAuth
        // baseUrl / openrouter 头一致）。解析失败（模型被删 / 凭据被并行 tab 拔掉）则
        // throw，与 createAgent / retry 三路一致地诚实报错。
        const resolved = await this.resolveSessionModel(turn.model);
        if (!resolved) throw new Error(t('errors.modelUnavailable'));
        agentSession.agent.state.model = resolved.model;
        agentSession.modelKey = turnKey!;
      } else if (turnKey != null) {
        // 同一个模型也按最新配置重新解析：设置页改了自定义模型（工具调用开关、上下文窗口
        // 等）要对已打开的对话生效（#83），否则会话一直用建会话时解析出的旧对象。解析不出
        // （模型被删 / 额外模型的参照下架，#68）就拒发，不能拿缓存的旧对象发出去——
        // 排队消息出队也走这里。此时还没写任何会话字段。
        const refreshed = await this.resolveSessionModel(turn.model);
        if (!refreshed) throw new Error(t('errors.modelUnavailable'));
        // await 期间另一窗口可能已换了模型：只在选择仍是这个模型时写回，免得 state.model 与
        // modelKey 对不上
        if (agentSession.modelKey === turnKey) agentSession.agent.state.model = refreshed.model;
      }
      // 思考档：把 turn 携带的原始偏好对（可能刚换的）当前模型夹成 effective 档，只有
      // effective 变了才更新 + 落库。这样「只换模型、档位没跟着换但新模型不支持现档」也会
      // 重夹（如切到强制思考模型，off→最低支持档）；而原始 'max' 在只到 'high' 的模型上夹成
      // 'high' 不算变化，避免每轮空写。落库写已夹的 effective 档；原始高档偏好留在全局种子，
      // 各读取点（createAgent / seedTurnFromSession）都会再按模型 clamp
      const nextThinking = turn.thinkingLevel != null
        ? clampThinkingLevel(agentSession.agent.state.model, turn.thinkingLevel)
        : null;
      const thinkingChanged = nextThinking != null && nextThinking !== agentSession.agent.state.thinkingLevel;
      if (thinkingChanged) {
        agentSession.agent.state.thinkingLevel = nextThinking!;
      }
      // 落库到会话行——会话行是真相来源。只写变了的字段；全都没变则不调 updateSettings。
      // `clearedFallback` 也要写：那种情况下会话行还留着失效的旧模型，即便本轮 turn 与
      // 兜底模型同键（modelChanged=false），也该把行改正成用户此刻选定的模型。
      const persistModel = modelChanged || clearedFallback;
      if (agentSession.sessionCreated && (persistModel || thinkingChanged)) {
        await sessionStore.updateSettings(sessionId, {
          provider: persistModel ? turn.model!.provider : undefined,
          model: persistModel ? turn.model!.modelId : undefined,
          thinkingLevel: thinkingChanged ? agentSession.agent.state.thinkingLevel : undefined,
        });
      }
      // 会话行确实改正之后（或本来就无需改正）才解除兜底标记：落库失败时标记必须留着，
      // 否则活 agent 变成「无人看守」而行里还写着失效模型。
      if (clearedFallback) agentSession.modelFallback = false;
    }

    // 录制附件里的 HAR 写进会话工作目录，消息里只带相对路径。放在忙碌 / 模型检查之后；
    // 之后这一轮仍可能没发出去（被取消、会话被删、撞上进行中的一轮），见下面的 handedOff
    const { attachments: sentAttachments, written: writtenHars } = await saveRecordingHars(sessionId, attachments);
    // 这一轮的用户消息是否已经交出去（交给 agent 或已提交进转录）。没交出去就删掉上面写下的
    // HAR，不留没有消息指向的文件；抛错的出口同样适用
    let handedOff = false;
    try {
      // 本轮记忆开关的单一快照：同时喂给 user 消息注入与 system prompt 刷新，
      // 保证一轮内两处读同一个值（原子门控，避免读到两个快照而前后不一致）。
      const memoryEnabled = (await memorySettings.getValue()).enabled;
      const enriched = await composeUserMessage(text, sentAttachments, memoryEnabled, slashPrompt);

      const images = extractImages(attachments);

      // Liveness guard. Everything from `getOrCreateAgent` down to the dispatch
      // below runs while `phase === 'idle'` (model resolve, settings reads,
      // `composeUserMessage` — the latter can be slow for image
      // attachments). A `cancel()` landing in that window takes its idle
      // teardown branch (abort + dispose + `sessions.delete`), leaving `agentSession`
      // detached. Dispatching now would steer/prompt a disposed agent, waste an
      // API call, and let `maybeCompact`'s persist resurrect the deleted row.
      // If the entry is gone (or was replaced), the user already stopped this
      // turn — bail; `cancel()` already broadcast the authoritative end state.
      if (this.sessions.get(sessionId) !== agentSession) return false;

      const refreshedSystemPrompt = await composeSystemPrompt(sessionId, memoryEnabled);
      if (this.sessions.get(sessionId) !== agentSession) return false;
      agentSession.preamble.systemPrompt = refreshedSystemPrompt;

      // If any interactive tool OR a permission prompt is pending, the agent is
      // paused waiting for the user — steer the new message into the loop and
      // cancel the pending prompt instead of starting a fresh turn. A cancelled
      // permission prompt surfaces as `dismissed` (implicit non-grant), which
      // blocks the gated tool; the steered message then drives the next turn.
      if (agentSession.toolCtx.hasPending() || agentSession.permissionBridge.getPending()) {
        const content: any[] = [{ type: 'text', text: enriched }];
        if (images.length > 0) content.push(...images);
        const userMessage: AgentMessage = {
          role: 'user',
          content,
          timestamp: Date.now(),
        } as AgentMessage;
        // Enqueue BEFORE cancelling so getSteeringMessages() sees it when the loop drains.
        handedOff = true;
        agentSession.agent.steer(userMessage);
        agentSession.toolCtx.cancelAll();
        agentSession.permissionBridge.cancel();
      } else {
        // 构造本轮「待投递」的用户消息，形状对齐 steering 分支。压缩成功路径不会
        // 用它（由 agent.prompt() 自行 append 真实用户消息），它只用于压缩期间的
        // 广播展示，以及压缩中取消时补进 state 充当「已取消」前的那条用户气泡。
        const pendingContent: any[] = [{ type: 'text', text: enriched }];
        if (images.length > 0) pendingContent.push(...images);
        const pendingUserMessage: AgentMessage = {
          role: 'user',
          content: pendingContent,
          timestamp: Date.now(),
        } as AgentMessage;

        // 压缩设置在进入下面的 idle 门之前读完，读完再做一次与上面同款的存活性检查。
        // 不能把这个 await 挪进 maybeCompact：从「判定该不该压缩」到「同步占住
        // phase='compacting'」之间一旦出现 await，两个并发 prompt 会各自通过 idle 门、
        // 先后进入压缩并互相覆盖 compactionController——取消只找得到后一个，而任一路的
        // finally 都会把它清掉，于是另一路变成不可取消的孤儿。
        const compaction = resolveCompactionSettings(await compactionSettings.getValue());
        if (this.sessions.get(sessionId) !== agentSession) return false;

        // Before a fresh turn, compact the transcript if the context is over
        // threshold (state layer: generate + insert summary + persist +
        // broadcast). Gated on `phase === 'idle'`: a stale prompt arriving
        // mid-run (phase 'running', no pending tool) must NOT enter compaction
        // and clobber the phase machine — compaction is strictly a
        // start-of-turn step. 返回 true = 放弃本轮（压缩中被取消，或上下文已满且压不动，
        // 后者已把用户消息连同说明提交进转录），此时不再派发给模型。
        if (agentSession.phase === 'idle') {
          const cancelled = await this.maybeCompact(agentSession, pendingUserMessage, compaction);
          // 放弃本轮时用户消息通常已连同说明提交进转录（HAR 有消息指向，保留）；会话已被
          // 销毁时则没有提交，以消息是否真的在转录里为准
          if (cancelled) {
            handedOff = agentSession.agent.state.messages.includes(pendingUserMessage);
            return handedOff;
          }
        }
        // 进行中的一轮还没结束（过期的 IPC）时下面的 prompt 会同步抛错，消息不进转录。判断与
        // 调用之间不能有 await，否则那一轮可能恰好结束，这条消息就带着已删掉的 HAR 发出去
        handedOff = !agentSession.agent.state.isStreaming;
        const run = agentSession.agent.prompt(enriched, images.length > 0 ? images : undefined);
        // 已派发：这一轮由恢复的「停止并等待」处理，不再占会话写入的共享计数
        leaveWrite();
        await run;
      }
    } finally {
      if (!handedOff) await discardRecordingHars(sessionId, writtenHars);
    }
    return handedOff;
  }

  // ─── 运行中发送的消息队列（issue #96）───

  /** 会话是否正忙、收不了一次普通发送（也供 IPC 层判断出错时那一轮是否还在跑）：有一轮在准备（还没 agent_start）、在跑，或 pi 还没
   *  收掉刚结束的那一轮（agent_end 收尾窗口：phase 已回 idle，直接 prompt 会抛 already
   *  processing）。 */
  isBusy(sessionId: string): boolean {
    if (this.pendingStarts.has(sessionId)) return true;
    const live = this.sessions.get(sessionId);
    return !!live && (live.phase !== 'idle' || live.agent.state.isStreaming);
  }

  /** 能否把消息插进这一轮：agent 在跑、没被停止、仍是会话当前的那个。 */
  private canSteer(agentSession: AgentSession): boolean {
    return (
      this.sessions.get(agentSession.sessionId) === agentSession &&
      agentSession.phase === 'running' &&
      !agentSession.stopping
    );
  }

  private queueFor(sessionId: string): PromptQueue {
    let queue = this.queues.get(sessionId);
    if (!queue) {
      queue = new PromptQueue();
      this.queues.set(sessionId, queue);
    }
    return queue;
  }

  /** 把会话的排队列表推给观众；队列空了顺手出表。 */
  private broadcastQueue(sessionId: string): void {
    const queue = this.queues.get(sessionId);
    if (queue?.isEmpty) this.queues.delete(sessionId);
    broadcastToViewers(sessionId, { type: 'queue_updated', sessionId, ...this.getQueueState(sessionId) });
  }

  /** 新一轮开始：解除暂停。 */
  private resumeQueue(sessionId: string): void {
    const queue = this.queues.get(sessionId);
    if (queue?.paused) {
      queue.paused = false;
      this.broadcastQueue(sessionId);
    }
  }

  /**
   * 收下一条运行中发来的消息。插话只在 agent 真在跑时才交给 `agent.steer()`；准备 / 压缩
   * 阶段、或组装插话期间这一轮已经结束，都改为排队。
   */
  private async acceptFollowUp(sessionId: string, prompt: QueuedPrompt, delivery: FollowUpDelivery): Promise<void> {
    const live = this.sessions.get(sessionId);
    if (delivery === 'steer' && live && this.canSteer(live)) {
      // 组装失败（写 HAR / 读记忆出错）也改为排队：输入框已经清空，这条不能丢
      try {
        if (await this.steerPrompt(live, prompt)) return;
      } catch (err) {
        console.warn('[queue] steer failed, queued instead:', err);
      }
    }
    this.enqueueFollowUp(sessionId, prompt);
  }

  /** 排进队尾，并补上没人会来处理它的两种情况：会话正被停止 / 已没有任何一轮在进行（暂停），
   *  或这一轮在组装期间彻底结束了（它收尾时的出队已经跑过，补一次出队）。 */
  private enqueueFollowUp(sessionId: string, prompt: QueuedPrompt): void {
    const queue = this.queueFor(sessionId);
    queue.enqueue(prompt);
    const live = this.sessions.get(sessionId);
    const idle = !this.isBusy(sessionId);
    if (live?.stopping || (!live && idle)) queue.paused = true;
    this.broadcastQueue(sessionId);
    if (live && !live.stopping && idle) void this.drainQueue(live);
  }

  /**
   * 把一条消息插进正在跑的这一轮：组装方式与 `prompt()` 相同（HAR 落盘、记忆注入），然后
   * `agent.steer()`，loop 在下一个工具边界投进转录。不应用这条消息的模型 / 思考档——不在
   * 一轮中途换模型。返回 false 表示没插进去（这一轮已结束或会话被停止），由调用方改为排队。
   */
  private async steerPrompt(agentSession: AgentSession, prompt: QueuedPrompt): Promise<boolean> {
    const { sessionId } = agentSession;
    const { attachments: sentAttachments, written } = await saveRecordingHars(sessionId, prompt.attachments);
    let steered = false;
    try {
      const memoryEnabled = (await memorySettings.getValue()).enabled;
      const enriched = await composeUserMessage(prompt.text, sentAttachments, memoryEnabled, prompt.slashPrompt);
      if (!this.canSteer(agentSession)) return false;
      const content: any[] = [{ type: 'text', text: enriched }];
      content.push(...extractImages(prompt.attachments));
      const message = { role: 'user', content, timestamp: Date.now() } as AgentMessage;
      agentSession.agent.steer(message);
      this.queueFor(sessionId).addSteering(prompt, message, written);
      steered = true;
      this.broadcastQueue(sessionId);
      return true;
    } finally {
      if (!steered) await discardRecordingHars(sessionId, written);
    }
  }

  /**
   * 一轮结束后处理队列：没被消费的插话退回队首（pi 在最后一个边界之后不会再取）；这一轮
   * 异常结束（出错 / 中断 / 上下文到顶的说明消息，都是 error / aborted 收尾）就暂停，否则
   * 接着发下一条。
   */
  private settleQueueAfterRun(agentSession: AgentSession): void {
    const { sessionId, agent } = agentSession;
    const queue = this.queues.get(sessionId);
    // 正被停止：停止流程自己收尾队列（暂停、退回插话），这里不能再出队
    if (!queue || agentSession.stopping) return;
    if (queue.hasSteering) this.settleSteering(agentSession, queue);
    const last = agent.state.messages.at(-1) as AssistantMessage | undefined;
    // 只置不清：清暂停是下一轮 agent_start 的事，免得覆盖收尾期间别处设的暂停
    if (last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted')) {
      queue.paused = true;
    }
    this.broadcastQueue(sessionId);
    void this.drainQueue(agentSession);
  }

  /** 这一轮不会再从 agent 插话队列取消息了（结束或停止）：把还没被取走的插话退回成排队项。
   *  按 agent 插话队列的现状区分，已被 loop 取走的算已消费。 */
  private settleSteering(agentSession: AgentSession, queue: PromptQueue): void {
    const inAgent = new Set(agentSession.agent.peekQueuedMessages());
    agentSession.agent.clearSteeringQueue();
    void discardRecordingHars(agentSession.sessionId, queue.settleSteering(inAgent));
  }

  /** 会话空闲且队列没暂停时，取队首发出去。 */
  private async drainQueue(agentSession: AgentSession): Promise<void> {
    const { sessionId } = agentSession;
    // agent_end 的监听器跑完、pi 收掉这一轮之后才能 prompt
    await agentSession.agent.waitForIdle();
    if (this.sessions.get(sessionId) !== agentSession || agentSession.stopping || this.isBusy(sessionId)) return;
    // 备份恢复待进入或进行中不出队（恢复结束时 resumeQueues 补跑）：取出的消息若卡在写入门
    // 外等恢复，替换掉的会话会被它按原 id 重建。从这里到 prompt 进入共享计数之间没有 await
    if (sessionWriteGate.closed) return;
    const queue = this.queues.get(sessionId);
    if (!queue || queue.paused) return;
    const next = queue.takeNext();
    if (!next) return;
    this.broadcastQueue(sessionId);
    // 同步进入 prompt()：它在第一个 await 之前就记下准备令牌，另一路出队随即视会话为忙
    await this.dispatchQueued(sessionId, next);
  }

  /** 把一条排队消息当普通发送派发。没交出去（被取消、撞上别的一轮、派发前就报错）时放回
   *  队首并暂停：不丢用户的原文，剩下的也不会接连失败。 */
  private async dispatchQueued(sessionId: string, prompt: QueuedPrompt): Promise<void> {
    let handedOff = false;
    try {
      handedOff = await this.prompt(sessionId, prompt.text, prompt.attachments, prompt.turn, prompt.slashPrompt);
    } catch (err) {
      broadcastToViewers(sessionId, {
        type: 'error',
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      // 会话在派发期间被删除了就不放回，免得给已删会话重建一个孤儿队列
      // 查不了会话行时按「还在」处理：宁可多留一条，也不丢用户的原文
      if (!handedOff && (await sessionStore.loadMeta(sessionId).catch(() => true))) {
        const queue = this.queueFor(sessionId);
        queue.restore(prompt);
        queue.paused = true;
        this.broadcastQueue(sessionId);
      }
    }
  }

  /** 排队列表快照（订阅时补发、变化时广播）。 */
  getQueueState(sessionId: string): { queue: QueuedPromptView[]; paused: boolean } {
    const queue = this.queues.get(sessionId);
    return { queue: queue?.view() ?? [], paused: queue?.paused ?? false };
  }

  /** 删除一条排队 / 插话中的消息。 */
  removeQueued(sessionId: string, id: string): void {
    const queue = this.queues.get(sessionId);
    if (!queue) return;
    const live = this.sessions.get(sessionId);
    const inAgent = new Set(live?.agent.peekQueuedMessages() ?? []);
    // 已被 loop 取走、只是还没投进转录的插话撤不回来：留着「插话中」，等它投进转录时移出，
    // 列表才与转录一致
    const steered = queue.steeringMessageOf(id);
    if (steered && !inAgent.has(steered)) return;
    const removed = queue.remove(id);
    if (!removed) return;
    if (removed.steering && live) {
      // pi 的插话队列只能整体清空：清掉再把其余插话按原顺序交回。几步都是同步的，loop 取
      // 队列不会夹在中间。
      live.agent.clearSteeringQueue();
      for (const message of queue.steeringMessagesIn(inAgent)) live.agent.steer(message);
      void discardRecordingHars(sessionId, removed.steering.writtenHars);
    }
    this.broadcastQueue(sessionId);
  }

  /** 取回一条排队消息去编辑（插话中的取不回）。 */
  takeQueued(sessionId: string, id: string): QueuedPrompt | undefined {
    const prompt = this.queues.get(sessionId)?.takeQueued(id);
    if (prompt) this.broadcastQueue(sessionId);
    return prompt;
  }

  /**
   * 立即发送一条排队消息：
   * - 会话空闲 → 直接派发；
   * - agent 停下来等工具 / 授权 → 也走普通发送，即现有的「插话 + 取消卡片」；
   * - 正在跑 → 转为插话，插不进去就放回原位；
   * - 一轮在准备 / 压缩 / 收尾中 → 留在队列，等它收尾时出队。
   */
  async sendQueuedNow(sessionId: string, id: string): Promise<void> {
    // 备份恢复进行中先等它结束再取消息（理由同 drainQueue）。醒来后同步复查，从这里到下面
    // 插话 / 派发进入共享计数之间没有 await
    while (sessionWriteGate.closed) await sessionWriteGate.whenOpen();
    const queue = this.queues.get(sessionId);
    if (!queue) return;
    const live = this.sessions.get(sessionId);
    const waitingForUser = !!live && (live.toolCtx.hasPending() || !!live.permissionBridge.getPending());
    if (this.isBusy(sessionId) && !waitingForUser) {
      if (!live || !this.canSteer(live)) return;
      const prompt = queue.takeQueued(id);
      if (!prompt) return;
      let steered = false;
      try {
        steered = await sessionWriteGate.withShared(() => this.steerPrompt(live, prompt));
      } finally {
        if (!steered) {
          this.queueFor(sessionId).restore(prompt);
          this.broadcastQueue(sessionId);
          // 插话期间这一轮结束了：它收尾时的出队没看到这条，补一次
          if (!this.isBusy(sessionId)) void this.drainQueue(live);
        }
      }
      return;
    }
    const prompt = queue.takeQueued(id);
    if (!prompt) return;
    this.broadcastQueue(sessionId);
    // 同步进入 prompt()，准备令牌随即记下：重复点击 / 另一窗口同时点会走上面的忙碌分支
    await this.dispatchQueued(sessionId, prompt);
  }

  /**
   * Compact the session transcript before a fresh turn when the context
   * exceeds the configured threshold.
   *
   * Lossless design: the original messages stay in
   * `agent.state.messages` forever — we only *append* a `compactionSummary`
   * marker at the tail, carrying a copy of the retained region in its
   * `retainedTail`. The LLM-facing fold (last summary + retainedTail +
   * everything after) happens later in `transformContext`; this method never
   * drops history.
   *
   * Flow:
   * 1. Estimate context tokens (last assistant `usage.totalTokens` +
   *    trailing char/4) and bail if under threshold.
   * 2. Find a cut point at a user turn-start, falling back to a turn-internal
   *    assistant boundary (never a toolResult — orphaning one is the root cause
   *    of issue #9's provider 400; the assistant fallback is what lets a
   *    single-prompt, tool-heavy session compact at all — issue #72).
   * 3. Roll the summary: the summarized region is the delta *since the
   *    last summary*, and the previous summary text is fed to `generateSummary`
   *    as `previousSummary` for an UPDATE-style merge. Multiple summaries
   *    accumulate physically; `transformContext` only ever sends the last one.
   * 4. Append a marker at the tail (retained region copied into its
   *    `retainedTail`) and sync to the session tree. On success that marker
   *    carries the summary; when summarization fails (after one internal retry)
   *    it is a `dropped` marker instead, so the earlier history still leaves the
   *    LLM view. Sending the full transcript on failure is not an option — the
   *    context is already over the window, so it would 400 again every turn and
   *    wedge the session for good (issue #72).
   *
   * Concurrency: runs under `phase === 'compacting'` with a dedicated
   * `compactionController`. `cancel()` aborts it; the top-of-`prompt()` guard
   * drops concurrent prompts. Keep-alive is held automatically because
   * `phase !== 'idle'`.
   *
   * @param settings 压缩设置，由调用方在进入 idle 门之前读好传进来——本方法从入口到
   *        「占住 `phase = 'compacting'`」或「走 stuck 分支返回 true」之间不允许有 await，
   *        否则并发 prompt 会互相覆盖 `compactionController`（详见调用处注释）。stuck 分支
   *        自身的 await 发生在决策之后，最坏只是两条并发 prompt 的运行态指示闪一帧。
   * @param pendingUserMessage 本轮「待投递」的用户消息。压缩成功不消费它；压缩中
   *        被取消时由 `commitCompactionCancel` 把它连同 aborted 标记补进 state，
   *        使取消后界面与普通取消一致（用户气泡 + 「已取消」）。
   * @returns `true` 表示调用方应放弃本轮：压缩中被取消，或上下文已满且压不动
   *          （此时本轮用户消息已连同说明一起提交进转录）。`false` = 照常发送
   *          （跳过压缩，或压缩已完成）。
   */
  private async maybeCompact(
    agentSession: AgentSession,
    pendingUserMessage: AgentMessage,
    settings: CompactionSettings,
  ): Promise<boolean> {
    const { sessionId } = agentSession;
    const decision = this.currentCompactionDecision(agentSession, settings);
    // stuck：上下文已超阈值，而压缩救不了场（没有可切的切点，或切完保留区自己仍塞不进
    // 窗口）。此时裸发必然 400，
    // 而且用户每发一条新消息就再 400 一次——会话看起来还能输入，实则彻底卡住。
    // 把用户这条消息连同一条说明一起提交进转录，然后放弃本轮：至少输入不会凭空消失，
    // 界面也讲清楚了为什么发不出去、下一步该怎么办。
    if (decision.kind === 'stuck') {
      return await this.commitContextLimitPause(agentSession, pendingUserMessage);
    }
    if (decision.kind !== 'compact') return false;
    const plan = decision.plan;
    const messages = plan.messages;

    // 进入 compacting 阶段：占用非 idle 状态（自动保活 + 阻止并发 prompt）。
    // 这一步在「任何 await 之前」同步完成，把可取消的忙碌态原子地占住——否则在
    // 解析 apiKey 的 await 窗口里若发生 cancel，会落进 idle 分支拆掉会话，导致
    // 本方法事后往已删除的会话写入并广播（评审指出的竞态）。
    agentSession.phase = 'compacting';
    agentSession.compactionController = new AbortController();
    const signal = agentSession.compactionController.signal;
    this.updateKeepAlive();
    broadcastToViewers(sessionId, {
      type: 'session_state',
      sessionId,
      // 带上待投递的用户消息，压缩期间用户气泡保持可见（前端 session_state 全量
      // 替换，不带就会冲掉乐观插入的气泡）。
      messages: this.annotate(agentSession, [...messages, pendingUserMessage]),
      isRunning: true,
      isCompacting: true,
      pendingTools: [],
    });

    try {
      const marker = await this.summarizeForPlan(agentSession, plan, signal);
      // 取消：丢弃这次压缩，不插摘要，并通知调用方放弃本轮发送。
      if (signal.aborted) return await this.commitCompactionCancel(agentSession, pendingUserMessage);
      // 无凭证：摘要请求发不出去，本轮裸发（详见 summarizeForPlan 的注释）。
      if (!marker) return false;

      const updated = await this.applyCompaction(agentSession, plan, marker);
      broadcastToViewers(sessionId, {
        type: 'session_state',
        sessionId,
        // 同样带上待投递的用户消息，避免摘要插入后到 agent.prompt() 之间
        // 这一帧用户气泡闪掉。agent.prompt() 随后会 append 真实的同内容消息。
        messages: this.annotate(agentSession, [...updated, pendingUserMessage]),
        isRunning: true,
        isCompacting: true,
        pendingTools: [],
      });
      return false;
    } finally {
      agentSession.compactionController = undefined;
      // 若仍停在 compacting（未被其他路径推进），复位回 idle。
      if (agentSession.phase === 'compacting') {
        agentSession.phase = 'idle';
        this.updateKeepAlive();
      }
    }
  }

  /**
   * 手动压缩（issue #85）：用户在占用小窗里点「立即压缩」。
   *
   * 与轮首 `maybeCompact` 共用摘要生成与落库（`summarizeForPlan` / `applyCompaction`），差别：
   * - 判定走 `planManualCompaction`：不看自动压缩开关与阈值。不值得压时只补发一帧占用纠正
   *   界面——按钮本不该出现，多半是过期的点击，不报错；
   * - 没有待投递的用户消息：被取消就什么都不改，直接复位；
   * - 摘要失败不落 `dropped` 标记。自动那条路丢历史是因为已经超窗、不丢就卡死；手动是
   *   可选操作，失败应原样保留并报错。
   *
   * 并发：
   * - 压缩设置与在途树操作在 idle 判定之前等完，从判定到同步占住 `phase = 'compacting'`
   *   之间没有 await（同 `maybeCompact`）；
   * - 会中止本次压缩的有：`cancel()`（含空闲收尾）、`destroySession()`、被 prompt 抢先时的
   *   `agent_start`。它们只 abort，复位与广播由本方法收尾；
   * - 收尾只在本次压缩仍持有 `compactionController` 时进行：迟到的旧压缩（卡在不认 abort 的
   *   凭证解析上）不能清掉后来者的 controller、把它的 compacting 复位成 idle；
   * - 失去会话（被中止 / 抢先 / 出表 / 消息被改）时一律静默退出，连摘要请求抛错也不上报——
   *   此时报错会把正在运行的另一轮在界面上误标成已停止。
   */
  async compact(sessionId: string): Promise<void> {
    // 会话写入的共享计数（issue #101）：备份恢复进行中就等它结束。整个压缩都在计数内——
    // 恢复的「停止」会中止摘要，计数随即释放
    return sessionWriteGate.withShared(() => this.compactNow(sessionId));
  }

  private async compactNow(sessionId: string): Promise<void> {
    // 会话行不存在（另一窗口已删除，这是过期的点击）：别为它建一个占位 agent——之后同 id 的
    // prompt 会复用它而跳过建行。判据同 prompt()。
    if (!this.sessions.has(sessionId) && !(await sessionStore.load(sessionId))) return;
    const agentSession = await this.getOrCreateAgent(sessionId);
    if (!agentSession.sessionCreated) return;
    // 会话挂着顶上来的兜底模型时，摘要会悄悄用另一个模型发出——与 prompt 一样拒绝（issue #62）。
    if (agentSession.modelFallback) throw new Error(t('errors.modelUnavailable'));
    const settings = resolveCompactionSettings(await compactionSettings.getValue());
    // 等已受理的树操作落定（如 switchBranch 不占 phase，判完 idle 后在链上重投影）：否则它会在
    // 压缩之后整体替换消息，把刚落的摘要冲掉。之后才入链的切分支会在链内复检 phase 而放弃。
    await this.flushTree(agentSession);
    // 等待期间会话可能已被销毁 / 同 id 重建
    if (this.sessions.get(sessionId) !== agentSession) return;
    if (agentSession.phase !== 'idle') {
      console.debug('[session-manager] compact: phase not idle, ignored', sessionId, agentSession.phase);
      return;
    }
    // 按最新配置重新解析会话模型：活 agent 缓存的对象可能已过期（额外模型被删、参照或上下文
    // 窗口改了，#68），拿它规划会按旧窗口算、摘要会按旧协议发。过期点击（会话被替换 / 不再
    // idle / 换了模型）先于解析结果判定、静默放弃；仍是这个会话这个模型却解析不出才拒绝压缩。
    const modelKey = agentSession.modelKey;
    const current = await this.resolveSessionModel(identityFromModelKey(modelKey));
    // 解析期间切分支等树操作可能已过了它自己的 idle 检查入链（它们不占 phase）：等链稳定再继续，
    // 否则摘要按旧分支生成、落定时被丢弃，切分支的广播也会因 phase 不是 idle 被跳过。
    // 链稳定之后到置 compacting 之间没有 await，之后入链的切分支会在链内复检 phase 而放弃。
    for (let chain = agentSession.treeChain; ; chain = agentSession.treeChain) {
      await chain;
      if (agentSession.treeChain === chain) break;
    }
    if (
      this.sessions.get(sessionId) !== agentSession ||
      agentSession.phase !== 'idle' ||
      agentSession.modelKey !== modelKey ||
      agentSession.modelFallback
    ) return;
    if (!current) throw new Error(t('errors.modelUnavailable'));
    const state = agentSession.agent.state;
    // 用刚解析的最新对象，规划与摘要（未配独立压缩模型时）都按它来
    state.model = current.model;
    const decision = planManualCompaction({
      messages: state.messages,
      settings,
      contextWindow: state.model.contextWindow,
      ...requestPreamble(agentSession.preamble, state.model),
    });
    if (decision.kind !== 'compact') {
      this.pushContextUsage(sessionId);
      return;
    }
    const { plan } = decision;
    // 计划所依据的消息序列。state.messages 的 setter 会换成新数组、message_end 原地 push，
    // 所以「同一引用 + 同一长度」就说明摘要期间没人动过它。
    const source = state.messages;
    const sourceLength = source.length;

    // 占住可取消的忙碌态（自动保活 + 挡住新的 prompt / 重试 / 切分支），界面据 isCompacting
    // 显示压缩中。判定到这里之间没有 await。
    agentSession.phase = 'compacting';
    const controller = new AbortController();
    agentSession.compactionController = controller;
    agentSession.manualCompaction = controller;
    const { signal } = controller;
    this.updateKeepAlive();
    this.broadcastSessionSnapshot(agentSession);

    // 本次压缩是否仍掌管会话。不掌管的情形（都静默放弃、什么都不改）：
    // - 取消 / 会话被销毁 / 被 prompt 抢先（signal 被 abort；抢先时 phase 已推进到 running）；
    // - 会话已出表（取消的空闲收尾判过 idle 后摘除了会话）；
    // - 消息序列被别的路径改过：拿旧序列覆盖会吞掉新消息并让水位线与状态错位。
    const ownsSession = () =>
      !signal.aborted &&
      agentSession.compactionController === controller &&
      agentSession.phase === 'compacting' &&
      this.sessions.get(sessionId) === agentSession &&
      agentSession.agent.state.messages === source &&
      source.length === sourceLength;

    try {
      let marker: CompactionSummaryMessage | null;
      try {
        marker = await this.summarizeForPlan(agentSession, plan, signal);
      } catch (err) {
        if (!ownsSession()) return;
        throw err;
      }
      // 必须先于「摘要失败」的判断：失去会话时报错会误标正在运行的另一轮
      if (!ownsSession()) return;
      // 无凭证：摘要请求发不出去
      if (!marker) throw new Error(t('errors.compactionUnavailable'));
      if (marker.dropped) throw new Error(t('errors.compactionFailed'));
      await this.applyCompaction(agentSession, plan, marker);
    } finally {
      // 只在仍持有 controller 时收尾：迟到的旧压缩不能动后来者的 controller 与 phase
      if (agentSession.compactionController === controller) {
        agentSession.compactionController = undefined;
        // 被 prompt 抢先时 phase 已是 running，那一轮自己的广播才是权威，这里不复位也不广播
        if (agentSession.phase === 'compacting') {
          agentSession.phase = 'idle';
          this.updateKeepAlive();
          // 被 destroySession / 取消清理移出表时不再广播，免得给新会话的观众发旧数据
          if (this.sessions.get(sessionId) === agentSession) {
            this.broadcastSessionSnapshot(agentSession);
            this.pushContextUsage(sessionId);
          }
        }
      }
      if (agentSession.manualCompaction === controller) agentSession.manualCompaction = undefined;
    }
  }

  /**
   * 量一次当前上下文占用，由 `pushContextUsage` 经独立帧下发给前端画占用环。
   *
   * 与压缩判据共用 `measureContextUsage`，保证界面上的数字就是压缩真正用的那个。
   *
   * **取样顺序是个不变式**：`agent.state` 必须在 `await getValue()` **之后**才读。这样
   * 「广播顺序 == 状态取样顺序」，先发起但后完成的刷新不会拿着旧消息覆盖新数字，调用方
   * 也就不需要序号。谁要是把 state 提到 await 之前取样，乱序就会让界面停在过期值。
   */
  private async currentContextUsage(agentSession: AgentSession): Promise<ContextUsage> {
    const settings = resolveCompactionSettings(await compactionSettings.getValue());
    const state = agentSession.agent.state;
    return measureContextUsage({
      messages: state.messages,
      settings,
      contextWindow: state.model.contextWindow,
      // 按本模型实际发出的提示词与工具估算（关掉工具调用的模型不声明工具、多一段说明）
      ...requestPreamble(agentSession.preamble, state.model),
    });
  }

  /**
   * 补发一帧占用指示。
   *
   * 独立成帧：`message_end` / `agent_end` 必须同步发出（晚一帧会被流式帧盖掉），而算占用
   * 要先读一次 storage。失败就跳过——占用指示是纯展示，不该因为读设置出错而打断对话。
   */
  pushContextUsage(sessionId: string): void {
    const agentSession = this.sessions.get(sessionId);
    if (!agentSession) return;
    // 没人看就不算：侧边栏关着、agent 在后台继续跑是支持的场景，这时每条 message_end
    // 都去读一次设置 + 全扫一遍消息、再广播给零个端口，纯浪费。
    if (!hasViewer(sessionId)) return;
    // 在途就跳过：工具密集的一轮里 message_end 会连发上百次，而指示器只需人眼粒度。
    // 跳过的那些帧不会丢信息——最后一次刷新拿到的永远是最新状态（`agent_end` 也一定
    // 会再推一次收尾）。
    if (agentSession.contextUsagePending) return;
    agentSession.contextUsagePending = true;
    void (async () => {
      try {
        const contextUsage = await this.currentContextUsage(agentSession);
        // 读设置期间会话可能已被销毁 / 同 id 重建：别给新会话的观众发旧会话的数字。
        if (this.sessions.get(sessionId) !== agentSession) return;
        broadcastToViewers(sessionId, { type: 'context_usage', sessionId, contextUsage });
      } catch (err) {
        console.warn('[context-usage] broadcast failed:', err);
      } finally {
        agentSession.contextUsagePending = false;
      }
    })();
  }

  /**
   * 按**持久化记录**算一次占用并下发，用于后台没有活 agent 的冷加载订阅。
   *
   * 为什么要单独一条路径：会话在最后一个观众离开约 60 秒后就被回收，SW 自己也会闲置
   * 终止。于是「关掉侧边栏过一会儿再点开一个长会话」——恰恰是最想看用量的时刻——
   * 走的是从 DB 读的分支，`pushContextUsage` 因为没有活 agent 直接返回，环根本不出现。
   *
   * 与活会话那条路的差别：拿不到 systemPrompt / 工具表（那要先把 agent 建起来）。
   * 历史消息里通常有 assistant 的真实 usage 锚点，而锚点本就含前缀，差值可以忽略；
   * 没有锚点时会偏低一点，属于安全的一侧。
   */
  pushStoredContextUsage(sessionId: string, record: SessionRecord): void {
    if (!hasViewer(sessionId)) return;
    void (async () => {
      try {
        const settings = resolveCompactionSettings(await compactionSettings.getValue());
        // 期间会话可能已经被拉起（用户紧接着发了消息）：那条路更准，让给它。
        if (this.sessions.has(sessionId) || !hasViewer(sessionId)) return;
        const identity = record.provider && record.model
          ? { provider: record.provider, modelId: record.model }
          : undefined;
        const resolved = await this.resolveSessionModel(identity);
        if (!resolved || this.sessions.has(sessionId)) return;
        const contextUsage = measureContextUsage({
          messages: record.messages as AgentMessage[],
          settings,
          contextWindow: resolved.model.contextWindow,
        });
        broadcastToViewers(sessionId, { type: 'context_usage', sessionId, contextUsage });
      } catch (err) {
        console.warn('[context-usage] stored broadcast failed:', err);
      }
    })();
  }

  /** 按当前 agent 状态算一次压缩决策（纯函数 `planCompaction` 的会话态适配器）。 */
  private currentCompactionDecision(
    agentSession: AgentSession,
    settings: CompactionSettings,
  ): CompactionDecision {
    const state = agentSession.agent.state;
    return planCompaction({
      messages: state.messages,
      settings,
      contextWindow: state.model.contextWindow,
      // 按本模型实际发出的提示词与工具估算（关掉工具调用的模型不声明工具、多一段说明）
      ...requestPreamble(agentSession.preamble, state.model),
    });
  }

  /**
   * 按计划生成摘要，返回待追加的标记消息。
   *
   * 摘要成功 → 摘要标记；失败（内部已按块重试）→「早期历史已丢弃」的兜底标记。为什么
   * 失败也必须截：裸发一段本来就超窗的上下文必然再次 400，下一轮再压、再失败、再 400，
   * 会话就此永久卡死——正是 issue #72 里「无法继续、也无法让 AI 把收集的内容整理成
   * 文档」的成因。宁可丢掉早期历史，也要让会话还能往下走。
   *
   * 返回 `null` 有两种情况，调用方都应按「本轮不压缩、照常发送」处理：
   * - 被取消（调用方自行按 signal 走取消路径）；
   * - 无凭证。OAuth 刷新失败 / 凭证被删时发不出独立的摘要请求。这一路仍保留着卡死的
   *   可能，但缺凭证多半是暂时的（刷一次 token 就好），为此永久丢掉用户的历史不划算。
   */
  private async summarizeForPlan(
    agentSession: AgentSession,
    plan: CompactionPlan,
    signal: AbortSignal | undefined,
  ): Promise<CompactionSummaryMessage | null> {
    // 解析压缩模型：配置了专用小模型且凭证可用就用它，否则回退主模型（静默）。
    const { model: compactModel, apiKey } =
      await this.resolveCompactionModel(agentSession.agent.state.model);
    if (signal?.aborted || !apiKey) return null;

    // 旧摘要文本作为 previousSummary 喂给 generateSummary 做 UPDATE 合并。
    const previousSummary = plan.lastSummary?.summary;
    const summary = await runCompaction({
      messagesToSummarize: plan.messagesToSummarize,
      model: compactModel,
      apiKey,
      previousSummary,
      signal,
      thinkingLevel: agentSession.agent.state.thinkingLevel,
    });
    if (signal?.aborted) return null;

    return summary
      ? createCompactionSummaryMessage(summary, plan.tokensBefore, plan.retainedTail)
      // 带上 previousSummary：这一轮失败的是「旧摘要 + 新内容 → 新摘要」的合并，旧摘要
      // 本身仍然有效。不带的话 transformContext 只认最后一条摘要，那段早已压好的历史
      // 会跟着一起被扔掉。
      : createDroppedHistoryMessage(plan.tokensBefore, plan.retainedTail, previousSummary ?? '');
  }

  /**
   * 把摘要标记落到会话状态与树上，返回更新后的完整消息序列（供调用方广播）。
   *
   * 标记**尾部追加**（树是 append-only，entry 落在链尾）：保留区以副本形式挂在
   * `retainedTail` 上，原始消息全保留。LLM 视图由 `transformContext` 重建为
   * 「摘要 + retainedTail + 其后消息」。
   */
  private async applyCompaction(
    agentSession: AgentSession,
    plan: CompactionPlan,
    marker: CompactionSummaryMessage,
  ): Promise<AgentMessage[]> {
    const updated = [...plan.messages, marker];
    agentSession.agent.state.messages = updated;
    // 等落树（旧「persist + flush」语义）：SW 在广播后立刻被杀也不丢摘要。
    // 失败已在链上记录，吞掉——压缩是增益路径，不因落库失败中断本轮发送。
    await this.syncTail(agentSession).catch(() => undefined);
    return updated;
  }

  /**
   * 轮内压缩：agent loop 每完成一个 turn、发起下一次请求之前跑一次。
   *
   * 这是 issue #72 的主因修复。此前压缩**只**在新一轮 user 消息进来之前做，而
   * #72 的现场是「一句指令 + 上百次工具调用」——整段跑在同一个 turn 里，压缩一次
   * 都没机会执行，上下文从零涨到撑爆。pi 专门为此留了 `prepareNextTurnWithContext`
   * 钩子（其源码注释即写着 "Preparation can be long-running (for example, compaction)"）。
   *
   * 两份消息数组要一起更新：`agent.state.messages` 由 `createContextSnapshot` 在 run
   * 开始时 slice 过一份给 loop，二者内容同步但**不是同一个数组**。所以这里既把标记
   * push 进 state（负责持久化与 UI），又把同一条消息接到返回的 context 上（负责下一次
   * 真实请求）。返回 `undefined` = 不改动，loop 沿用原 context。
   *
   * 取消沿用 run 自己的 signal：用户点停止 → 摘要请求 abort → 返回 undefined，loop
   * 随即按正常取消收尾，不需要单独的 compactionController。
   */
  private async compactMidTurn(
    sessionId: string,
    context: AgentContext,
    signal: AbortSignal | undefined,
  ): Promise<AgentLoopTurnUpdate | undefined> {
    const agentSession = this.sessions.get(sessionId);
    if (!agentSession) return undefined;
    const settings = resolveCompactionSettings(await compactionSettings.getValue());
    if (signal?.aborted || this.sessions.get(sessionId) !== agentSession) return undefined;
    const decision = this.currentCompactionDecision(agentSession, settings);
    if (decision.kind !== 'compact') return undefined;

    try {
      // phase 仍是 running（run 还在进行中），只额外点亮「正在压缩」的界面状态。
      // 放在 try 里：广播若抛出，finally 仍会把标志复位，否则它会一直卡在 true。
      agentSession.compactingInTurn = true;
      this.broadcastCompactingState(agentSession, agentSession.agent.state.messages, true);
      const marker = await this.summarizeForPlan(agentSession, decision.plan, signal);
      if (!marker || signal?.aborted) return undefined;
      // 会话在摘要期间被拆除：别再往已删除的会话写入、也别广播。
      if (this.sessions.get(sessionId) !== agentSession) return undefined;

      const updated = await this.applyCompaction(agentSession, decision.plan, marker);
      // 落库也要等，等完再查一次：这期间同样可能被 destroySession 摘掉会话。
      if (this.sessions.get(sessionId) !== agentSession) return undefined;
      return { context: { ...context, messages: [...context.messages, marker] } };
    } catch (err) {
      // 契约要求本钩子不得抛：抛出去会打断 loop 的事件序列。压缩是增益路径，失败就跳过。
      console.warn('[compaction] mid-turn compaction failed:', err);
      return undefined;
    } finally {
      agentSession.compactingInTurn = false;
      // 必须显式广播「压缩结束」。轮首压缩靠随后的 agent_start 顺带把前端的
      // isCompacting 复位，而轮内压缩发生在 run 中途、不会再有 agent_start——不补这一帧
      // 的话「正在压缩」的占位会一直挂到整个 run 结束（工具密集的会话可能是几百个 turn），
      // 期间真实输出还会被前端当成非流式。成功、无凭证、取消、抛异常都要走到这里。
      if (this.sessions.get(sessionId) === agentSession) {
        this.broadcastCompactingState(agentSession, agentSession.agent.state.messages, false);
      }
    }
  }

  /**
   * 轮内停轮判据：已经超阈值、却连切点都找不到（`stuck`）时收尾本次 run。
   *
   * 经 `finishTurn` 调用；pi 的 loop 顺序是 `finishTurn → turn_end → prepareNextTurn → 下一次请求`，
   * 所以这里先于 {@link compactMidTurn} 执行，能在「压不动」的情况下把控制权交回用户，
   * 而不是继续跑到 provider 返回 400。这正是 issue #72 里用户要的「快到上限就中断」。
   *
   * 停轮前补一条说明消息，否则界面上 agent 只是莫名其妙停下。契约要求本钩子不得抛。
   */
  private async shouldStopForContext(sessionId: string, signal: AbortSignal | undefined): Promise<boolean> {
    try {
      const agentSession = this.sessions.get(sessionId);
      if (!agentSession || signal?.aborted) return false;
      const settings = resolveCompactionSettings(await compactionSettings.getValue());
      // 读设置期间用户点了停止：本次收尾归取消路径，别把它显示成「上下文到顶」。
      if (signal?.aborted || this.sessions.get(sessionId) !== agentSession) return false;
      if (this.currentCompactionDecision(agentSession, settings).kind !== 'stuck') return false;

      const notice = this.buildContextLimitNotice(agentSession);
      agentSession.agent.state.messages = [...agentSession.agent.state.messages, notice];
      await this.syncTail(agentSession).catch(() => undefined);
      return true;
    } catch (err) {
      console.warn('[compaction] stop-for-context check failed:', err);
      return false;
    }
  }

  /**
   * 「上下文到顶、已暂停」的提示消息。
   *
   * 复用 `buildAbortedMarker` 的形状，但 `stopReason` 取 `error` 而不是 `aborted`：
   * 前端对 aborted 一律渲染成灰色的「已取消」，对 error 才会把 `errorMessage` 原文显示
   * 出来。这里必须把原因说清楚——用户看到 agent 停下，得知道是上下文到顶了、以及接下来
   * 还能做什么（新建对话 / 分叉 / 换窗口更大的模型），否则就是换了个形式的卡住。用现成的 error 分支也省掉一条
   * 新的渲染规则。
   */
  private buildContextLimitNotice(agentSession: AgentSession): AssistantMessage {
    return {
      ...this.buildAbortedMarker(agentSession),
      stopReason: 'error',
      errorMessage: t('chat.session.contextLimitPaused'),
    };
  }

  /** 轮内压缩的界面状态广播（phase 仍是 running，只切 isCompacting）。 */
  private broadcastCompactingState(
    agentSession: AgentSession,
    messages: AgentMessage[],
    isCompacting: boolean,
  ): void {
    broadcastToViewers(agentSession.sessionId, {
      type: 'session_state',
      sessionId: agentSession.sessionId,
      messages: this.annotate(agentSession, messages),
      isRunning: true,
      isCompacting,
      pendingTools: [],
    });
  }

  /**
   * 轮首发现「压不动」时的收尾：把用户这条消息连同一条说明提交进转录，然后放弃本轮。
   *
   * 形状与 `commitCompactionCancel` 一致（提交 pendingUserMessage + 一条标记 + 落树 +
   * 广播收尾），区别只在标记内容：这里不是「已取消」，而是「上下文已满且压不动」。
   * 不这么做的话，用户每发一条消息就会把同一份超窗上下文再发一次、再 400 一次——
   * 界面看着还能输入，实则彻底卡住，正是 issue #72 里最让人恼火的那一幕。
   *
   * @returns 恒为 `true` —— 调用方据此放弃本轮发送。
   */
  private async commitContextLimitPause(
    agentSession: AgentSession,
    pendingUserMessage: AgentMessage,
  ): Promise<true> {
    const { sessionId } = agentSession;
    // 用身份而不是 has：会话被销毁后又以同 id 重建时，has 会放行，于是往已脱钩的
    // agentSession 写入、却广播给新会话的观众。
    if (this.sessions.get(sessionId) !== agentSession) return true;

    const finalMessages: AgentMessage[] = [
      ...agentSession.agent.state.messages,
      pendingUserMessage,
      this.buildContextLimitNotice(agentSession),
    ];
    agentSession.agent.state.messages = finalMessages;
    await this.syncTail(agentSession).catch(() => undefined);
    if (this.sessions.get(sessionId) !== agentSession) return true;

    broadcastToViewers(sessionId, {
      type: 'session_state',
      sessionId,
      messages: this.annotate(agentSession, finalMessages),
      isRunning: false,
      isCompacting: false,
      pendingTools: [],
    });
    // 这条路径改了消息序列且之后不跑 agent，没有后续 message_end 会来纠正占用。
    this.pushContextUsage(sessionId);
    return true;
  }

  /**
   * 压缩中被取消的收尾。压缩跑在 `agent.prompt()` 之前，本轮用户消息此刻还没进
   * `state.messages`——若直接丢弃，取消后这条消息会凭空消失。这里手动把它连同一条
   * aborted 标记补进 state、持久化并广播，使取消后界面与普通运行中取消一致：
   * 用户气泡保留 + 一行灰斜体「已取消」。
   *
   * 复用 `buildAbortedMarker` 造与 pi-agent-core `handleRunFailure` 同形状的标记，
   * 前端 `stopReason === 'aborted'` 的渲染规则一条通吃。
   *
   * 若会话已被 `destroySession` 移除（它也会 abort 同一个 controller），静默退出，
   * 不持久化/广播，避免复活刚删掉的会话行。
   *
   * @returns 恒为 `true` —— 调用方据此放弃本轮发送。
   */
  private async commitCompactionCancel(
    agentSession: AgentSession,
    pendingUserMessage: AgentMessage,
  ): Promise<true> {
    const { sessionId } = agentSession;
    // destroySession 先 abort 再从 map 移除；命中这里说明是销毁而非用户取消，静默退出。
    if (!this.sessions.has(sessionId)) return true;

    const finalMessages: AgentMessage[] = [
      ...agentSession.agent.state.messages,
      pendingUserMessage,
      this.buildAbortedMarker(agentSession),
    ];
    // 同步内存态，否则下一轮 prompt 会基于缺这两条的旧 state 续写。
    agentSession.agent.state.messages = finalMessages;
    // 等落树（失败已在链上记录，不阻塞广播——落库落后可恢复，不该把停止按钮卡在界面上）
    await this.syncTail(agentSession).catch(() => undefined);

    broadcastToViewers(sessionId, {
      type: 'session_state',
      sessionId,
      messages: this.annotate(agentSession, finalMessages),
      isRunning: false,
      isCompacting: false,
      pendingTools: [],
    });
    // 这条路径改了消息序列且之后不跑 agent，没有后续 message_end 会来纠正占用。
    this.pushContextUsage(sessionId);
    return true;
  }

  /**
   * Re-run the last user turn for a session.
   *
   * Drops trailing assistant / toolResult messages after the most recent
   * user message and resumes the agent loop from there. Used by the chat
   * UI's "Retry" button — covers both genuine failures (`stopReason: 'error'`)
   * and successful turns the user is unhappy with.
   *
   * # In-place refresh (no rebuild)
   *
   * The live agent is reused as-is. We truncate, then refresh the mutable
   * `state.messages` / `model` / `thinkingLevel` / `systemPrompt` fields in
   * place to pick up any settings the user changed while idle, then call
   * `continue()`. Tools are kept current by `refreshAllSessionTools` (MCP /
   * search-engine changes), so they're not touched here. Because the agent is never torn
   * down, a `cancel()` racing this flow always finds a live agent — this is
   * the root-cause fix for the historical "stop button stuck after retry"
   * bug (there is no agent-less window to get stuck in).
   *
   * # Abort handling
   *
   * `prepareController.signal` is checked once, right before `continue()`.
   * If aborted, `commitRetryCancel` appends a synthetic aborted marker to
   * the truncated transcript, writes it back onto the still-live agent,
   * persists, and broadcasts `session_state { isRunning: false }`. No
   * teardown and no map eviction — the agent is reused for the next prompt.
   *
   * No-op if no user message exists in the transcript (defensive throw),
   * or if phase is already non-`idle` (concurrent retry or live run).
   *
   * `turn` 同 prompt：本轮重试携带的模型 / 思考档。带它且与活 agent 当前选择不同
   * 时才换并落库；不带（或相同）时保持活 agent 当前的会话选择不动。
   */
  async retry(sessionId: string, turn?: TurnSettings, entryId?: string): Promise<void> {
    // 会话写入的共享计数（issue #101），续跑开始时提前离开（见 rewindAndResume）。等恢复时
    // 被停止就不再重试
    const entered = await this.enterTurnWrite(sessionId);
    if (!entered) return;
    const { leave: leaveWrite, waited } = entered;
    try {
      await this.rewindAndResume(sessionId, turn, entryId ? { entryId } : null, leaveWrite);
    } catch (err) {
      // 同 prompt：等过恢复后失败，给所有观看者发一次复位
      if (waited) void this.broadcastIdleReset(sessionId);
      throw err;
    } finally {
      leaveWrite();
    }
  }

  /**
   * 编辑一条已发送的 user 消息并从该点重新生成（issue #44）。语义 = 回卷到该
   * 消息之前 + 以新文案重发：与 retry 共用同一条「回卷 + 续跑」路径，区别只在
   * 回卷目标（指定 entry 而非最后一条 user）与替换文本。原分支（该消息本体及
   * 其后的一切）留在树上成为 sibling，不物理删除。附件结构保留（只换
   * `<user-request>` 内文，见 replaceUserText）。
   */
  async editMessage(
    sessionId: string,
    entryId: string,
    text: string,
    turn?: TurnSettings,
  ): Promise<void> {
    const entered = await this.enterTurnWrite(sessionId);
    if (!entered) return;
    const { leave: leaveWrite, waited } = entered;
    try {
      await this.rewindAndResume(sessionId, turn, { entryId, text }, leaveWrite);
    } catch (err) {
      // 同 prompt：等过恢复后失败，给所有观看者发一次复位
      if (waited) void this.broadcastIdleReset(sessionId);
      throw err;
    } finally {
      leaveWrite();
    }
  }

  /** retry / editMessage 共用的回卷 + 续跑实现。`target` 三态：
   *  - null：重试最后一轮（回卷到最后一条 user 并原样重发）；
   *  - { entryId }：重试指定轮（回卷到该 user 消息、含它，重新生成其后内容）；
   *  - { entryId, text }：编辑指定 user 消息（回卷到它之前，以新文案重发）。 */
  private async rewindAndResume(
    sessionId: string,
    turn: TurnSettings | undefined,
    target: { entryId: string; text?: string } | null,
    /** 续跑开始时离开会话写入的共享计数：正在跑的回复不占计数 */
    leaveWrite: () => void,
  ): Promise<void> {
    // Cold-load if needed. If multiple retry() calls land concurrently for
    // a session not yet in the map, they all await the same in-flight
    // createAgent promise via the `creating` map, then race for the
    // synchronous phase check below. JavaScript's microtask semantics
    // guarantee one of them flips phase to 'preparing' before any other
    // awakened microtask reads it — so we don't need a separate mutex.
    //
    // 与 prompt 一致地传本轮 turn 的模型：冷建时压过会话行的失效旧模型（issue #62）。
    const agentSession = await this.getOrCreateAgent(sessionId, turn?.model);

    if (agentSession.phase !== 'idle') {
      // Concurrent retry already in flight (`preparing`) or agent currently
      // streaming (`running`). Silent no-op so the duplicate window doesn't
      // see a misleading toast — the in-flight run's broadcasts reconcile
      // every viewing window to the correct state.
      console.debug('[session-manager] rewind: phase not idle, ignored', sessionId, agentSession.phase);
      return;
    }

    // Take the preparing slot synchronously, BEFORE any further await. A
    // concurrent retry that wakes up after our await(s) below will hit the
    // phase guard above and bail.
    agentSession.phase = 'preparing';
    agentSession.prepareController = new AbortController();
    const signal = agentSession.prepareController.signal;
    this.updateKeepAlive();
    let busySnapshot: AgentMessage[] | null = null;

    try {
      // 本轮模型必须先于任何树 / 转录变更就位：解析失败、或会话仍挂着兜底模型时都要在
      // 回卷之前抛出，否则分支已被改写却没能重跑，留下「回卷了但没生成」的脏状态
      //（issue #62）。这里只解析不应用——应用点仍在下面树回卷之后，与思考档一起处理。
      const turnKey = turn?.model
        ? `${turn.model.provider}/${turn.model.modelId}`
        : null;
      const modelChanged = turnKey != null && turnKey !== agentSession.modelKey;
      // 同一个模型也按最新配置重新解析（同 prompt），设置页改过的自定义模型配置对重试 /
      // 编辑重发同样生效（#83）。解析不出（换的模型不可用，或同一模型已被删 / 参照下架，
      // #68）一律在回卷之前报错，不拿缓存的旧对象重跑。
      const resolved = turnKey != null ? await this.resolveSessionModel(turn!.model) : null;
      if (turnKey != null && !resolved) throw new Error(t('errors.modelUnavailable'));
      // 兜底模型只有被本轮 turn 显式带来的模型解除后才允许重跑，语义同 prompt。
      const clearedFallback = turnKey != null && agentSession.modelFallback === true;
      if (agentSession.modelFallback && !clearedFallback) {
        throw new Error(t('errors.modelUnavailable'));
      }

      const messages = [...agentSession.agent.state.messages];
      // 回卷后的目标转录 truncated 与「树上保留的前缀长度」keepCount：
      // - retry：截到最后一条 user（含），keepCount = truncated.length（全部已落树）；
      // - edit：截到目标 user 之前 + 换文案的新 user 消息，keepCount = 目标下标
      //   （新 user 消息尚未落树，稍后由 syncTail 作为新分支的首个 entry 追加）。
      let truncated: AgentMessage[];
      let keepCount: number;
      if (target) {
        const index = agentSession.entryIds.indexOf(target.entryId);
        const original = index >= 0 ? messages[index] : undefined;
        if (!original || original.role !== 'user') {
          // 目标不存在（已被并发操作回卷走）或不是 user 消息——UI 只在 user 消息上
          // 提供编辑 / 指定轮重试入口，走到这里说明状态已漂移，诚实报错让用户重试。
          throw new Error('Target message not found');
        }
        if (target.text !== undefined) {
          // 编辑：回卷到该消息之前，以新文案重发。
          // IPC 边界防御：空文案会回卷树后空跑一轮（UI 已挡，此处兜底）
          if (!target.text.trim()) throw new Error('Edited message text is empty');
          keepCount = index;
          truncated = [
            ...messages.slice(0, index),
            { ...replaceUserText(original as Message, target.text), timestamp: Date.now() } as AgentMessage,
          ];
        } else {
          // 指定轮重试：保留该 user 消息（含），重新生成其后内容
          keepCount = index + 1;
          truncated = messages.slice(0, index + 1);
        }
      } else {
        const t = truncateForRetry(messages);
        if (!t) {
          // The UI only shows retry on the latest assistant turn, which by
          // definition has a preceding user message. Throwing surfaces the bug
          // instead of silently no-oping.
          throw new Error('No user message found to retry');
        }
        truncated = t;
        keepCount = truncated.length;
      }
      // 编辑路径的忙碌帧：新 user 消息尚未落树，只给已提交前缀附 entryId——
      // annotate(truncated) 会把 entryIds[keepCount]（旧目标 entry 的 id）误附给
      // 新文案，误导以 entryId 为键的消费者（分支导航）并翻动 React key。
      // （指定轮重试的 truncated 全部已提交，走普通 annotate。）
      const isEdit = target?.text !== undefined;
      broadcastToViewers(sessionId, {
        type: 'session_state',
        sessionId,
        messages: isEdit
          ? [...this.annotate(agentSession, truncated.slice(0, keepCount)), truncated[keepCount]]
          : this.annotate(agentSession, truncated),
        isRunning: true,
        pendingTools: this.getPendingToolSnapshot(agentSession),
      });

      // 树侧非破坏回卷 BEFORE continue：moveLane 到 truncated 末条（user）对应的
      // entry——其后的旧 assistant / toolResult 留在旧分支上成为 sibling，不再
      // 物理删除；continue() 产生的新回复将作为该 user entry 的新子分支追加。
      // 操作排进串行链（在途 syncTail 先落定，水位线届时已覆盖全量），await 保证
      // SW 重启不会从盘上复活失败轮。
      //
      // 水位线的回缩（entryIds 截短 / committedCount 下调）只在 moveLane 成功后
      // 执行；op 中途失败则树与水位线都停在「未回卷」状态，与此刻尚未截断的
      // `state.messages` 保持一致——catch 分支据 `busySnapshot === null` 识别
      // 这种情况，广播完整转录解除 UI 的乐观截断，绝不把内存截到树之前。
      if (agentSession.sessionCreated && agentSession.tree) {
        await this.enqueueTreeOp(agentSession, async () => {
          if (keepCount === 0) {
            // 编辑第一条消息：回卷到根（moveLane 到 null 是合法目标）
            await agentSession.tree!.moveLane('main', null);
          } else {
            const target = agentSession.entryIds[keepCount - 1];
            // 对齐表缺位（不应发生）时宁可不动 lane，也不能误把分支清空
            if (target) await agentSession.tree!.moveLane('main', target);
          }
          agentSession.entryIds = agentSession.entryIds.slice(0, keepCount);
          agentSession.committedCount = Math.min(agentSession.committedCount, keepCount);
        });
      }
      // 树已回卷（或无树可回卷）：此后内存态才允许对齐到 truncated
      busySnapshot = truncated;

      // 模型 / 思考档：仅当 retry 携带 turn（用户在重试前切了模型 / 思考）且与活
      // agent 当前选择不同时才换并落库；否则保持不动——没有「空闲时改了
      // 全局」需要补读的场景。Tools 由 `refreshAllSessionTools` 保活（MCP / 搜索引擎变更），
      // 此处不动。model 与 thinking 各自可选、分别判断、分别落库。
      // 模型的解析已在本 try 顶部完成（见那里的注释），此处只负责应用与落库。

      // Single abort checkpoint — cancel landed during the DB flush or the
      // async settings load, both BEFORE we mutate the agent. Commit an
      // aborted marker and bail; the live agent is left untouched.
      if (signal.aborted) {
        await this.commitRetryCancel(agentSession, truncated);
        return;
      }

      // Apply the refreshed state onto the live agent. `cancelAll` defensively
      // drops any stale pending interactive request (the UI hides retry while
      // a tool is pending, but a late port message could still arrive).
      agentSession.toolCtx.cancelAll();
      agentSession.permissionBridge.cancel();
      agentSession.agent.state.messages = truncated;
      // 编辑路径的新 user 消息此刻尚未落树（keepCount = 目标下标）：continue()
      // 之前先补一次 syncTail，SW 在流式开始前被杀也不丢这条消息。retry 路径
      // 水位线已齐，此调用是 no-op。
      await this.syncTail(agentSession).catch(() => undefined);
      if (resolved) {
        agentSession.agent.state.model = resolved.model;
        agentSession.modelKey = turnKey!;
      }
      // 思考档：把 turn 携带的原始偏好对（可能刚换的）当前模型夹成 effective 档，只有
      // effective 变了才更新 + 落库——覆盖「只换模型、现档不被新模型支持」的情形，并避免
      // 原始档 vs 夹后档的每轮空写
      const nextThinking = turn?.thinkingLevel != null
        ? clampThinkingLevel(agentSession.agent.state.model, turn.thinkingLevel)
        : null;
      const thinkingChanged = nextThinking != null && nextThinking !== agentSession.agent.state.thinkingLevel;
      if (thinkingChanged) {
        agentSession.agent.state.thinkingLevel = nextThinking!;
      }
      // 落库到会话行——会话行是真相来源。只写变了的字段；`clearedFallback` 同样要写，
      // 理由见 prompt 中同名分支（行里还留着已失效的旧模型）。
      const persistModel = modelChanged || clearedFallback;
      if (agentSession.sessionCreated && (persistModel || thinkingChanged)) {
        await sessionStore.updateSettings(sessionId, {
          provider: persistModel ? turn!.model!.provider : undefined,
          model: persistModel ? turn!.model!.modelId : undefined,
          thinkingLevel: thinkingChanged ? agentSession.agent.state.thinkingLevel : undefined,
        });
      }
      // 与 prompt 同理：会话行改正落库之后才解除兜底标记。
      if (clearedFallback) agentSession.modelFallback = false;

      // Re-broadcast busy. `continue()` is invoked on the very next line and
      // fires `agent_start` on entry, so the agent IS effectively running.
      // Broadcasting `false` here would flicker the composer back on.
      broadcastToViewers(sessionId, {
        type: 'session_state',
        sessionId,
        messages: this.annotate(agentSession, truncated),
        isRunning: true,
        pendingTools: this.getPendingToolSnapshot(agentSession),
      });

      // Resume the agent loop against the truncated transcript (last message
      // is user). Fires `agent_start` which flips phase to 'running';
      // subsequent `agent_end` flips it back to 'idle'.
      const run = agentSession.agent.continue();
      leaveWrite();
      await run;
    } catch (err) {
      // In-place refresh never tears down the agent, so the `AgentSession` entry
      // stays consistent — there is no half-built zombie to evict (contrast
      // the old rebuild path, which had to delete the entry on failure).
      //
      // But if we threw AFTER pre-persisting the truncated transcript yet
      // BEFORE mutating the agent (e.g. `resolveSessionModel` rejected), the live
      // agent still holds the OLD full transcript while DB holds the truncated
      // one. Align in-memory state to the truncated snapshot so the next prompt
      // doesn't resurrect the messages retry just dropped, then unblock the UI.
      // Guarded on `phase === 'preparing'`: once `continue()` has fired
      // `agent_start` (phase `running`), the `agent_end` path owns state +
      // broadcast and we must not clobber a marker it may have appended.
      if (busySnapshot && agentSession.phase === 'preparing') {
        agentSession.agent.state.messages = busySnapshot;
        // 树已回卷但（编辑路径的）新 user 消息可能尚未落树——补一次 syncTail，
        // 否则此后 SW 被杀，冷加载会缺这条消息且旧分支不可达（编辑内容丢失）
        await this.syncTail(agentSession).catch(() => undefined);
        // 回卷已产生新分支：带上最新分支结构
        const rewoundBranchInfo = await this.getBranchInfo(agentSession.sessionId).catch(() => undefined);
        broadcastToViewers(agentSession.sessionId, {
          type: 'session_state',
          sessionId: agentSession.sessionId,
          messages: this.annotate(agentSession, busySnapshot),
          isRunning: false,
          pendingTools: [],
          ...(rewoundBranchInfo !== undefined ? { branchInfo: rewoundBranchInfo } : {}),
        });
      } else if (agentSession.phase === 'preparing') {
        // moveLane 之前 / 之中失败：树未回卷，内存保持完整转录。广播全量以撤销
        // 上面已发出的乐观截断帧，避免 viewer 停留在「已截断但没在跑」的假象。
        broadcastToViewers(agentSession.sessionId, {
          type: 'session_state',
          sessionId: agentSession.sessionId,
          messages: this.annotate(agentSession, agentSession.agent.state.messages),
          isRunning: false,
          pendingTools: [],
        });
      }
      throw err;
    } finally {
      agentSession.prepareController = undefined;
      // If the success path ran, agent_start already flipped phase to
      // 'running' (and agent_end will later flip to 'idle'). If we threw, or
      // bailed via `commitRetryCancel` on abort, phase is still 'preparing' —
      // reset it to 'idle' so the next retry can proceed. The agent is never
      // torn down, so the `AgentSession` entry is always live here.
      if (agentSession.phase === 'preparing') {
        agentSession.phase = 'idle';
        this.updateKeepAlive();
      }
    }
  }

  /**
   * Commit a retry that was cancelled during its `preparing` window (before
   * `continue()` started). Appends a synthetic aborted marker to the
   * truncated transcript, writes it back onto the still-live agent, persists,
   * and broadcasts so the UI shows the cancel indicator and re-enables the
   * composer.
   *
   * Unlike the old rebuild-abort path, this neither disposes the agent nor
   * evicts the entry: the in-place agent is reused as-is for the next prompt
   * (which appends a fresh user message, so an assistant-aborted tail is
   * fine). Mirrors `commitCompactionCancel`'s shape so all three cancel paths
   * (running / compaction / retry-preparing) leave the same kind of end-state
   * and the UI needs only one rendering rule for "this turn was cancelled".
   */
  private async commitRetryCancel(
    agentSession: AgentSession,
    truncated: AgentMessage[],
  ): Promise<void> {
    // destroySession aborts `prepareController` then removes the entry; if we
    // reached here because of that (not a user cancel), bail without
    // persist/broadcast so we don't resurrect a just-deleted session row.
    // Mirrors `commitCompactionCancel`'s guard.
    if (!this.sessions.has(agentSession.sessionId)) return;

    const finalMessages: AgentMessage[] = [
      ...truncated,
      this.buildAbortedMarker(agentSession),
    ];
    agentSession.agent.state.messages = finalMessages;
    // 标记是尾部追加（moveLane 已在链上先行，水位线 = truncated.length）；等落树，
    // 失败已在链上记录，不阻塞广播
    await this.syncTail(agentSession).catch(() => undefined);
    // moveLane 已产生新分支（旧轮成为 sibling）：带上最新分支结构
    const branchInfo = await this.getBranchInfo(agentSession.sessionId).catch(() => undefined);
    broadcastToViewers(agentSession.sessionId, {
      type: 'session_state',
      sessionId: agentSession.sessionId,
      messages: this.annotate(agentSession, finalMessages),
      isRunning: false,
      pendingTools: [],
      ...(branchInfo !== undefined ? { branchInfo } : {}),
    });
  }

  /**
   * Construct a synthetic `stopReason: 'aborted'` assistant message that
   * mirrors the shape pi-agent-core produces inside `handleRunFailure` when
   * a streaming agent is aborted. Used by `commitRetryCancel` (and
   * `commitCompactionCancel`) so cancelling during the `preparing` /
   * `compacting` window leaves the same kind of marker the running path
   * leaves naturally.
   *
   * Pulls model identity (api / provider / id) off the agent's current
   * state — readable on both the still-wired old agent and the
   * just-installed new agent without needing async model resolution.
   * `usage` is zeroed since no tokens were spent.
   */
  private buildAbortedMarker(agentSession: AgentSession): AssistantMessage {
    const model = agentSession.agent.state.model;
    const marker: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'aborted',
      timestamp: Date.now(),
    };
    return marker;
  }

  /**
   * Cancel an active or in-flight agent for a session.
   *
   * Dispatch by phase:
   *
   * - `preparing`: a `retry()` is mid-preparation. Abort its
   *   `prepareController` so the single signal checkpoint exits via
   *   `commitRetryCancel`, AND call `agent.abort()` defensively in case
   *   `continue()` has already been kicked off (the window after the
   *   checkpoint but before `agent_start` fires). `agent.abort()` is
   *   idempotent — on a dormant or already-dead agent it's a no-op; on an
   *   in-flight agent it stops the loop and `agent_end` broadcasts naturally
   *   through the handler.
   *
   *   We deliberately do NOT touch `sessions`, dispose, or broadcast here:
   *   `retry()`'s own flow (either `commitRetryCancel` for the
   *   pre-`continue()` window or the `agent_end` handler for the
   *   post-`continue()` window) owns those side effects. Duplicating them
   *   from cancel would either flicker the UI between states or double-dispose
   *   a tool context.
   *
   * - `running` / `idle`: standard teardown — abort, unsubscribe, dispose
   *   tool ctx, flush DB, remove from map, broadcast `agent_end`. `idle`
   *   is folded into the same branch so a stale cancel click after an
   *   agent already finished still acts as a session-close (matches
   *   pre-redesign behavior).
   *
   * No-op if no `AgentSession` entry exists — the session has nothing to cancel
   * (either never started or already cleaned up).
   *
   * Waits for the session's tree-write chain to settle BEFORE removing the
   * agent from the map so any concurrent `subscribe` / `prompt` for the same
   * id either reuses the still-live in-memory state or reads a fully-persisted
   * mutation log — never an interleaved half-written snapshot.
   */
  async cancel(sessionId: string): Promise<void> {
    const cancelledWait = this.cancelRestoreWaits(sessionId);
    const agentSession = this.sessions.get(sessionId);
    if (!agentSession) {
      // 只有在等恢复的那一轮：没有 agent 会发 agent_end，自己广播一份当前转录让页面复位
      if (cancelledWait) await this.broadcastStoredTranscript(sessionId);
      return;
    }

    // 停止只停这一轮：队列保留但暂停，没被消费的插话退回成排队项（issue #96）。
    const queue = this.queues.get(sessionId);
    if (queue) {
      this.settleSteering(agentSession, queue);
      queue.paused = true;
      this.broadcastQueue(sessionId);
    }

    if (agentSession.phase === 'preparing') {
      // Signal the preparation to bail at its checkpoint, AND stop the agent
      // if it has already entered `continue()`. Cleanup and broadcast are
      // retry()'s responsibility — see method JSDoc.
      agentSession.prepareController?.abort();
      agentSession.agent.abort();
      return;
    }

    if (agentSession.phase === 'compacting') {
      // 手动压缩（`compact()`）同样走这里：只 abort，复位与广播由它自己的 finally 负责。
      //
      // A pre-turn compaction is running. Abort the in-flight
      // `generateSummary`; `maybeCompact()` detects the abort and routes to
      // `commitCompactionCancel()`, which commits the pending user message +
      // an aborted marker, persists, broadcasts `isRunning: false`, and
      // returns `true` so `prompt()` abandons the turn. No agent run exists
      // yet, so there's nothing to `agent.abort()`. Cleanup and broadcast are
      // the owning method's responsibility — mirrors the `preparing` split
      // where cancel only signals.
      agentSession.compactionController?.abort();
      return;
    }

    // phase === 'running' or 'idle' — standard teardown path.
    //
    // 从这里到出表要等 agent 收尾（几个 await），这期间会话还在表里、phase 也可能还是
    // running：标记一下，别把消息插进 / 从队列派发进一个正被拆掉的 agent。
    agentSession.stopping = true;
    //
    // Snapshot message-count BEFORE abort so we can tell, after the dust
    // settles, whether pi-agent-core's `handleRunFailure` actually appended
    // a synthetic marker. Without this guard the idle branch (stale stop
    // click on an already-finished agent) would write back identical
    // content and bump `updatedAt`, reordering the session in the history
    // list with no real change.
    const preLen = agentSession.agent.state.messages.length;
    // 取消路径随后自行广播 agent_end 快照，待发流式帧同样必须丢弃
    dropStreamBroadcast(sessionId);
    agentSession.agent.abort();
    agentSession.unsubscribeAgent();
    agentSession.toolCtx.dispose();
    // 显式取消在途授权请求。abort() 的 signal 通常已让 bridge.request 解析，
    // 这里再 cancel 一次是幂等的兜底（bridge 内部有 pendingResolve 守卫）。
    agentSession.permissionBridge.cancel();
    // Wait for the agent's lifecycle to actually settle. `waitForIdle()`
    // resolves to `Promise.resolve()` when there's no active run (idle
    // branch falls through cheaply) and otherwise waits for
    // `runWithLifecycle`'s try/catch/finally to complete — that's the
    // only moment we can be sure pi-agent-core's catch path has finished
    // running `handleRunFailure` and the synthetic `stopReason: 'aborted'`
    // marker is observable on `state.messages`.
    //
    // We previously tried to rely on `sessionStore.flush(...)` as an
    // implicit microtask drain. That assumption was wrong: flush is a
    // near-synchronous no-op when no write is pending (the common case
    // at cancel time), so it does NOT serialize with pi-agent-core's
    // async catch chain. The result was a real race where the snapshot
    // could miss the marker, the explicit persist would then store a
    // bare `[user]` transcript, and the late-arriving marker would land
    // on an orphan agent reference — silently lost. `waitForIdle()` is
    // the API pi-agent-core exposes precisely for this synchronization.
    await agentSession.agent.waitForIdle();
    // Snapshot post-abort state. If pi-agent-core appended the marker,
    // length increased by one; if not (idle branch / no active run),
    // length is unchanged and syncTail is a watermark no-op anyway.
    const finalMessages = [...agentSession.agent.state.messages];
    if (finalMessages.length !== preLen) {
      void this.syncTail(agentSession);
    }
    // 等链上全部在途树写（含刚 abort 的 run 尾部 message_end 排入的 syncTail 与
    // 上面的标记同步）落定后再摘除会话；失败已在链上记录，不阻塞广播。
    await this.flushTree(agentSession);
    // 分支信息须在会话出表前算（getBranchInfo 按 sessionId 查活会话）——中断的
    // retry / 编辑可能刚在树上造出新分支，撤下的 agent_end 帧要携带它
    const branchInfo = await this.getBranchInfo(sessionId).catch(() => undefined);
    // 在途的自动标题一并取消：会话出表后 destroySession 就找不到它了。清理期间（上面的
    // await）可能有手动压缩判过 idle 后开始，同样中止。
    agentSession.titleController?.abort();
    agentSession.compactionController?.abort();
    this.sessions.delete(sessionId);
    this.updateKeepAlive();
    // Ensure client knows the agent stopped (abort may not fire agent_end)
    broadcastToViewers(sessionId, {
      type: 'agent_end',
      sessionId,
      messages: this.annotate(agentSession, finalMessages),
      ...(branchInfo !== undefined ? { branchInfo } : {}),
    });
  }

  /** Resolve an interactive tool's pending request */
  resolveTool(sessionId: string, toolName: string, response: any): void {
    const agentSession = this.sessions.get(sessionId);
    // ctx subscription handles broadcasting tool_resolved
    agentSession?.toolCtx.resolve(toolName, response);
  }

  /** Cancel a specific interactive tool */
  cancelTool(sessionId: string, toolName: string): void {
    const agentSession = this.sessions.get(sessionId);
    // ctx subscription handles broadcasting tool_resolved
    agentSession?.toolCtx.cancel(toolName);
  }

  /**
   * Resolve a tool's pending pre-execution permission prompt with the user's
   * explicit choice. `toolCallId` must match the in-flight request (a stale
   * click on an already-resolved / superseded prompt is ignored). The
   * write-back of the decision onto the permissionRequest message and the
   * broadcast happen inside `requestPermissionDecision`, which is awaiting
   * this bridge.
   */
  resolvePermission(
    sessionId: string,
    toolCallId: string,
    decision: 'once' | 'always' | 'denied',
  ): void {
    const agentSession = this.sessions.get(sessionId);
    if (!agentSession) return;
    const pending = agentSession.permissionBridge.getPending();
    if (!pending || pending.toolCallId !== toolCallId) return; // stale / mismatched
    agentSession.permissionBridge.resolve(decision);
  }

  /** Get current state for a session (for reconnecting clients).
   *
   *  `isRunning` is the sidepanel's "busy" signal: true while the session
   *  cannot accept a normal prompt yet. That includes active streaming, a
   *  retry's `preparing` window, and the `compacting` window, so a
   *  reconnecting or second window keeps the composer blocked instead of
   *  dispatching a prompt the manager would ignore while `phase !== 'idle'`. */
  getSessionState(sessionId: string): {
    messages: BroadcastMessage[];
    isRunning: boolean;
    isCompacting: boolean;
    pendingTools: { toolName: string; toolCallId: string; args: any }[];
    pendingPermissions: PermissionRequest[];
  } | null {
    const agentSession = this.sessions.get(sessionId);
    if (!agentSession) return null;
    // 快照补上流式中的 partial 尾巴（pi 把它放在 streamingMessage、不进
    // messages）——mid-stream subscribe 的 session_state 若缺尾巴，会把
    // 该窗口已收到的流式帧回退掉，要等下一个合并窗才恢复。尾巴须经
    // snapshotStreamingTail 出口（注入协议维护的工具参数续写基底）
    const { messages, streamingMessage } = agentSession.agent.state;
    const withTail =
      streamingMessage !== undefined
        ? [...messages, snapshotStreamingTail(sessionId, streamingMessage)]
        : messages;
    return {
      messages: this.annotate(agentSession, withTail),
      isRunning: agentSession.phase !== 'idle',
      isCompacting: agentSession.phase === 'compacting' || agentSession.compactingInTurn,
      pendingTools: this.getPendingToolSnapshot(agentSession),
      pendingPermissions: this.getPendingPermissions(agentSession),
    };
  }

  /**
   * 发送 / 重试 / 编辑进入会话写入的共享计数（issue #101）。门开着时同步进入（同
   * `sessionWriteGate.enterShared`）；有备份恢复时登记一个可取消的等待并广播 `restore_wait`，
   * 页面据此显示「正在等待备份恢复完成」。等待中被 `cancel` 取消就返回 null，调用方直接收场：
   * 这一轮从没开始，复位广播已由 `cancel` 发出。`waited`：这次确实等过恢复。
   */
  private async enterTurnWrite(sessionId: string): Promise<{ leave: () => void; waited: boolean } | null> {
    if (!sessionWriteGate.closed) return { leave: await sessionWriteGate.enterShared(), waited: false };
    let markStarted!: () => void;
    const wait: RestoreWait = {
      cancelled: false,
      started: new Promise<void>((resolve) => { markStarted = resolve; }),
      markStarted: () => markStarted(),
    };
    let waits = this.restoreWaits.get(sessionId);
    if (!waits) {
      waits = new Set();
      this.restoreWaits.set(sessionId, waits);
      broadcastToViewers(sessionId, { type: 'restore_wait', sessionId, waiting: true });
    }
    waits.add(wait);
    let leave: () => void;
    try {
      leave = await sessionWriteGate.enterShared();
    } finally {
      waits.delete(wait);
      if (waits.size === 0 && this.restoreWaits.get(sessionId) === waits) {
        this.restoreWaits.delete(sessionId);
        broadcastToViewers(sessionId, { type: 'restore_wait', sessionId, waiting: false });
      }
    }
    if (wait.cancelled) {
      leave();
      wait.markStarted();
      return null;
    }
    return {
      leave: () => {
        leave();
        wait.markStarted();
      },
      waited: true,
    };
  }

  /** 会话是否有在等备份恢复的发送 / 重试 / 编辑（订阅时据此补发 `restore_wait`）。 */
  isWaitingForRestore(sessionId: string): boolean {
    return this.restoreWaits.has(sessionId);
  }

  /** 取消会话在等备份恢复的发送 / 重试 / 编辑；返回是否有被取消的。 */
  private cancelRestoreWaits(sessionId: string): boolean {
    const waits = this.restoreWaits.get(sessionId);
    if (!waits) return false;
    for (const wait of waits) wait.cancelled = true;
    this.restoreWaits.delete(sessionId);
    broadcastToViewers(sessionId, { type: 'restore_wait', sessionId, waiting: false });
    return true;
  }

  /** 会话没有在跑的一轮时，给所有观看者广播一次当前转录（`agent_end`），清掉运行态与等待提示。
   *  正在跑就不发：那一轮自己的 `agent_end` 会收尾。 */
  private async broadcastIdleReset(sessionId: string): Promise<void> {
    if (this.isBusy(sessionId)) return;
    const live = this.sessions.get(sessionId);
    if (!live) {
      await this.broadcastStoredTranscript(sessionId).catch((err) =>
        console.warn(`[session-manager] failed to reset viewers of ${sessionId}:`, err),
      );
      return;
    }
    broadcastToViewers(sessionId, {
      type: 'agent_end',
      sessionId,
      messages: this.annotate(live, [...live.agent.state.messages]),
    });
  }

  /** 没有活 agent 时按库里的转录广播一次 `agent_end`，让页面去掉乐观消息、退出运行态。
   *  库里还没有这个会话（新对话的第一条）就是空转录。 */
  private async broadcastStoredTranscript(sessionId: string): Promise<void> {
    const loaded = await sessionStore.open(sessionId).catch(() => undefined);
    broadcastToViewers(sessionId, {
      type: 'agent_end',
      sessionId,
      messages: loaded
        ? loaded.record.messages.map((m, i) => {
            const entryId = loaded.entryIds[i];
            return entryId !== undefined ? { ...m, entryId } : m;
          })
        : [],
      ...(loaded ? { branchInfo: loaded.branchInfo } : {}),
    });
  }

  /**
   * 进入备份恢复（issue #101）。恢复流程在写入任何东西（撤销授权、设置、凭据、会话……）之前
   * 调用，拿到会话写入门的独占：
   * 1. 登记独占：之后的会话写入（发送 / 重试 / 编辑 / 压缩 / 切分支 / 删除 / 改名……）都等恢复
   *    结束再继续，排队消息不出队；多个恢复串行；
   * 2. 停下范围内的会话（合并 = 备份里有的会话，替换 = null 即全部），排队消息暂停保留（没被
   *    消费的插话退回排队）；等它们落定、在途的共享写入归零、全部树写落定。
   *
   * 第 2 步共用 RESTORE_STOP_TIMEOUT_MS 期限。超时就离开独占并抛错，调用方据此放弃整次恢复、
   * 什么都不写；已经停下的回复与暂停的排队消息保持原样。
   *
   * 停止会把「已中止」标记落进旧树、刷新 updatedAt，合并时原本该被备份覆盖的会话可能因此
   * 变成本地更新而跳过。接受这个语义：不在事务外预先算改写集合——那份结果在等待期间就会
   * 过期，决策只能留在 `applyAll` 的事务内。
   *
   * 返回的租约：`commit` 在独占内提交会话；`release` 离开独占（幂等），调用方负责在整个恢复
   * （含工作区文件）结束时调用。
   *
   * 已知限制：等在途共享写入归零不分会话，合并时范围外会话的长操作（轮首 / 手动压缩、大工作区的
   * 批量删除）也可能让这次恢复超时，提示「未做任何更改」后可重试。
   */
  async beginRestore(scope: ReadonlySet<string> | null): Promise<SessionRestoreLease> {
    const leave = await sessionWriteGate.enterExclusive();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      leave();
      this.resumeQueues();
    };
    try {
      await this.stopForRestore(scope, Date.now() + RESTORE_STOP_TIMEOUT_MS);
    } catch (err) {
      release();
      throw err;
    }
    return {
      commit: async (records, strategy) => {
        if (released) throw new Error('session restore lease has been released');
        const applied = await sessionStore.applyAll(records, strategy);
        this.releaseRestored(applied);
        return applied;
      },
      release,
    };
  }

  /**
   * 恢复提交前停下范围内的会话（null = 全部），等它们与在途的共享写入落定，再等全部树写
   * 落定；超过 `deadline` 抛错。
   *
   * 停止（`cancel`）对准备 / 压缩中的会话只发 abort 就返回、对还没建好 agent 的会话直接返回，
   * 所以不能只等它的 promise，而是按状态等：没有在建的 agent、没有启动中的 prompt、活 agent
   * 回到空闲且不在停止收尾中，且写入门的共享计数归零。会话在等待期间又进入新阶段（准备刚
   * 做完就派发）就再停一次。
   */
  private async stopForRestore(scope: ReadonlySet<string> | null, deadline: number): Promise<void> {
    const inScope = (sessionId: string) => scope === null || scope.has(sessionId);
    for (const [sessionId, queue] of [...this.queues]) {
      if (!inScope(sessionId)) continue;
      const live = this.sessions.get(sessionId);
      if (live) this.settleSteering(live, queue);
      queue.paused = true;
      this.broadcastQueue(sessionId);
    }
    const timeout = () => new Error(t('errors.restoreStopTimeout'));
    // 已对哪个 agent 的哪个阶段发过停止
    const stopSent = new WeakMap<AgentSession, AgentPhase>();
    for (;;) {
      const unsettled = [...new Set([...this.sessions.keys(), ...this.creating.keys(), ...this.pendingStarts.keys()])]
        .filter((sessionId) => inScope(sessionId) && !this.isSettledForRestore(sessionId));
      if (unsettled.length === 0 && sessionWriteGate.sharedCount === 0) break;
      if (Date.now() >= deadline) throw timeout();
      for (const sessionId of unsettled) {
        const live = this.sessions.get(sessionId);
        // 空闲但 pi 还在收尾（agent_end 窗口）的不用停，等它结束
        if (!live || live.stopping || live.phase === 'idle' || stopSent.get(live) === live.phase) continue;
        stopSent.set(live, live.phase);
        void this.cancel(sessionId).catch((err) => {
          console.warn(`[session-manager] failed to stop ${sessionId} before restore:`, err);
        });
      }
      await new Promise((resolve) => setTimeout(resolve, RESTORE_POLL_MS));
    }
    for (const [sessionId, live] of this.sessions) {
      // 迟到的自动标题会盖掉恢复进来的标题
      if (inScope(sessionId)) live.titleController?.abort();
    }
    // 树写挂起也算超时：不能让恢复无限期占着独占
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.flushAll(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout()), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private isSettledForRestore(sessionId: string): boolean {
    if (this.creating.has(sessionId) || this.pendingStarts.has(sessionId)) return false;
    const live = this.sessions.get(sessionId);
    return !live || (!live.stopping && live.phase === 'idle' && !live.agent.state.isStreaming);
  }

  /** 恢复提交后：拆掉被改写会话的活 agent（树缓存已由 applyAll 逐出）；替换清掉的会话丢弃其队列。 */
  private releaseRestored({ result, rewritten }: AppliedSessions): void {
    for (const sessionId of [...this.sessions.keys()]) {
      if (result.cleared || rewritten.has(sessionId)) this.teardownAgent(sessionId);
    }
    if (!result.cleared) return;
    for (const sessionId of [...this.queues.keys()]) {
      if (rewritten.has(sessionId)) continue;
      // 会话已不在：暂停的排队消息随它丢弃，否则继续发送会按原 id 重建一个空会话
      this.queues.delete(sessionId);
      this.broadcastQueue(sessionId);
    }
  }

  /** 恢复结束：恢复期间被挡住的出队补跑一次（没被停下的会话，如合并时备份里没有的）。 */
  private resumeQueues(): void {
    for (const [sessionId, queue] of this.queues) {
      const live = this.sessions.get(sessionId);
      if (live && !queue.paused && !queue.isEmpty && !this.isBusy(sessionId)) void this.drainQueue(live);
    }
  }

  /** Destroy an `AgentSession` entirely */
  destroySession(sessionId: string): void {
    // 会话被删除：队列一并丢弃（插话写下的 HAR 随工作目录删掉，不用单独清）
    this.queues.delete(sessionId);
    this.teardownAgent(sessionId);
  }

  /** 拆掉会话的活 agent（中止在途尾巴、退订、出表）；队列不动。 */
  private teardownAgent(sessionId: string): void {
    const agentSession = this.sessions.get(sessionId);
    if (agentSession) {
      // Abort in-flight async tails so they can't resurrect a just-deleted
      // session row. Both the compaction path (`maybeCompact` →
      // `commitCompactionCancel`) and the retry preparing path (`retry` →
      // `commitRetryCancel`) check their controller's `signal.aborted` after
      // each await and bail via an entry-presence guard before persisting or
      // broadcasting.
      agentSession.compactionController?.abort();
      agentSession.prepareController?.abort();
      agentSession.titleController?.abort();
      agentSession.unsubscribeAgent();
      agentSession.toolCtx.dispose();
      agentSession.permissionBridge.cancel();
      agentSession.agent.abort();
      dropStreamBroadcast(sessionId);
      this.sessions.delete(sessionId);
      this.updateKeepAlive();
    }
  }
}

export const sessionManager = new SessionManager();
export type { SessionRestoreLease };
