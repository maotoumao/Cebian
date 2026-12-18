// Hook: 历史面板的跨会话关键词搜索（issue #101）。
//
// 会话正文的真相在 Dexie 的 mutation 日志里（新会话的行上根本没有 messages 影子），所以
// 页面侧直接读同源 Dexie 并投影当前 main 分支（同 lib/backup/sources/sessions.ts 的
// collectSessions）。读是安全的：background 只是唯一的**写者**。迁移失败的遗留行没有日志，
// 退回行上的影子 messages（那是它们的真相）。
//
// 读一次会话要把整条日志载入内存，所以：
// - 模块级缓存每个会话的搜索文本，以 updatedAt（+ 迁移状态）作版本，超出容量时只留最近
//   活动的会话（见 SearchDocCache）；列表里 id 消失 / 版本变了即失效；
// - 备份恢复后作废：background 每次恢复写一条新的 `latestSessionRestore`（带被改写的会话
//   id）。挂载期间监听它，上一条通知正是已处理过的那条时按 id 作废（替换模式全清），否则
//   全清，并重搜；每轮搜索 / 预热开始前再比对一次通知 id，对不上说明有没收到的恢复，
//   不知道改了哪些会话，只能整体清空；
// - 按 updatedAt 新→旧分批读（每批 20），批与批之间让出主线程，结果增量出现；
// - 输入防抖 200ms，新查询取消旧查询；每会话最多 3 处命中，最多 50 个会话；
// - 聚焦搜索框时预热缓存，一旦发生淘汰即停；单个会话读失败只跳过它。

import { useCallback, useEffect, useRef, useState } from 'react';
import { getSession, getSessionMutations } from '@/lib/persistence/db';
import { projectMutationLog } from '@/lib/persistence/migrate-messages';
import { latestSessionRestore } from '@/lib/persistence/session-restore';
import {
  compileQuery,
  SearchDocCache,
  searchDocs,
  sessionsToInvalidate,
  toSearchDoc,
  type SearchDoc,
  type SearchHit,
} from '@/lib/agent/session-search';
import type { SessionMeta } from '@/lib/ipc/protocol';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

const DEBOUNCE_MS = 200;
const BATCH_SIZE = 20;
const MAX_HITS_PER_SESSION = 3;
const MAX_SESSIONS = 50;
/** 建索引时连续占用主线程的上限（毫秒），超过就让出一次。 */
const SLICE_MS = 8;

/** 缓存上限：以总字符量（约 8MB 的 UTF-16 文本）为准；会话数上限只是防极多小会话的兜底。 */
const cache = new SearchDocCache({ maxEntries: 2_000, maxChars: 4_000_000 });
/** 同一会话同一版本的在途读取，搜索与预热共用，避免重复读库。 */
const inflight = new Map<string, Promise<SearchDoc[]>>();
/** 缓存代次：清空时 +1。清空前发起、清空后才落地的读取不得写回缓存（读到的可能是恢复前的数据）。 */
let cacheGeneration = 0;

/** 缓存已处理到的那条恢复通知的 id（null = 没有过恢复）；undefined = 还没比对过。 */
let cacheRestoreId: string | null | undefined;

/** 作废指定会话的缓存（null = 全部）。在途读取一律不再写回：读到的可能是恢复前的数据。 */
function invalidateCache(sessionIds: readonly string[] | null): void {
  cacheGeneration++;
  inflight.clear();
  if (sessionIds === null) cache.clear();
  else for (const id of sessionIds) cache.delete(id);
}

/** 缓存若是在最近一次备份恢复之前建的，整体作废。每轮搜索 / 预热开始前调用。 */
async function syncRestoreId(): Promise<void> {
  const generation = cacheGeneration;
  const latest = (await latestSessionRestore.getValue())?.id ?? null;
  // 等待期间 watch 已经处理过更新的通知：这次读到的可能是旧值，别把它写回去
  if (generation !== cacheGeneration) return;
  if (latest === cacheRestoreId) return;
  // 中间可能隔了不止一次恢复，最新那条通知里的 id 不代表全部改动
  if (cacheRestoreId !== undefined) invalidateCache(null);
  cacheRestoreId = latest;
}

/** 让出主线程，让输入与渲染插进来。 */
const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * 逐条把消息转成搜索文本，连续干活超过 SLICE_MS 就让出一次主线程：AI 回复要解析
 * Markdown（约 0.6s / 百万字符），一个长会话一口气转完会卡住输入。单条超长回复的那一次
 * 解析仍是整块的，切不开。
 */
async function buildDocs(
  messages: readonly AgentMessage[],
  entryIds?: readonly (string | undefined)[],
): Promise<SearchDoc[]> {
  const docs: SearchDoc[] = [];
  let sliceStart = performance.now();
  for (let i = 0; i < messages.length; i++) {
    const doc = toSearchDoc(messages[i], entryIds?.[i]);
    if (doc) docs.push(doc);
    if (performance.now() - sliceStart > SLICE_MS) {
      await yieldToMain();
      sliceStart = performance.now();
    }
  }
  return docs;
}

/** 从 Dexie 读一个会话当前分支的搜索文本。 */
async function readSessionDocs(id: string): Promise<SearchDoc[]> {
  const rows = await getSessionMutations(id);
  if (rows.length === 0) {
    const row = await getSession(id);
    return row?.treeMigrationFailed ? buildDocs(row.messages) : [];
  }
  const { messages, entryIds } = projectMutationLog(rows.map((r) => r.mutation));
  return buildDocs(messages, entryIds);
}

/** 取会话的搜索文本：先查缓存，没有再读库并写回缓存。 */
function docsFor(session: SessionMeta): Promise<SearchDoc[]> {
  const cached = cache.get(session);
  if (cached) return Promise.resolve(cached);
  const key = `${session.id}:${session.updatedAt}:${session.treeMigrationFailed ? 'v1' : 'tree'}`;
  const pending = inflight.get(key);
  if (pending) return pending;
  const generation = cacheGeneration;
  const load = readSessionDocs(session.id)
    .then((docs) => {
      if (generation === cacheGeneration) cache.set(session, docs);
      return docs;
    })
    .finally(() => {
      if (inflight.get(key) === load) inflight.delete(key);
    });
  inflight.set(key, load);
  return load;
}

/** 按最后活动时间新→旧排（列表本身已是这个顺序，这里不依赖它）。 */
const newestFirst = (sessions: readonly SessionMeta[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);

interface SessionSearchResult {
  session: SessionMeta;
  /** 前几处命中（每会话最多 MAX_HITS_PER_SESSION 处）。 */
  hits: SearchHit[];
  /** 该会话命中的消息总数。 */
  total: number;
}

type SessionSearchStatus = 'idle' | 'searching' | 'done' | 'error';

interface SessionSearchState {
  status: SessionSearchStatus;
  /** 这批结果对应的查询词（防抖后、已 trim）。 */
  query: string;
  results: SessionSearchResult[];
  /** 达到会话数上限、还有会话没搜：UI 提示只显示了前 MAX_SESSIONS 个。 */
  limited: boolean;
}

const IDLE: SessionSearchState = { status: 'idle', query: '', results: [], limited: false };

interface SessionSearchApi extends SessionSearchState {
  /** 预热缓存（聚焦搜索框时调用）：按新→旧读到缓存装满为止。 */
  warm: () => void;
}

/**
 * @param sessions 历史面板当前的会话列表（useSessionList）。列表一变就按它失效缓存并重搜。
 * @param query 输入框里的原始文本。
 */
function useSessionSearch(sessions: SessionMeta[], query: string): SessionSearchApi {
  const trimmed = query.trim();
  const [debounced, setDebounced] = useState(trimmed);
  useEffect(() => {
    // 清空是即时的（恢复列表不该等），输入才防抖
    if (!trimmed) {
      setDebounced('');
      return;
    }
    const timer = setTimeout(() => setDebounced(trimmed), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed]);

  // 挂载期间发生备份恢复：缓存立刻作废并重搜一次（列表也会由 useSessionList 重拉）
  const [restoreEpoch, setRestoreEpoch] = useState(0);
  useEffect(() => latestSessionRestore.watch((notice, previous) => {
    if (!notice) return;
    invalidateCache(sessionsToInvalidate(cacheRestoreId, previous?.id ?? null, notice.sessionIds));
    cacheRestoreId = notice.id;
    setRestoreEpoch((n) => n + 1);
  }), []);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  useEffect(() => {
    cache.retain(sessions);
  }, [sessions]);

  const [state, setState] = useState<SessionSearchState>(IDLE);
  // 搜索 effect 需要同步读到「当前显示的结果」（setState 的 updater 可能延后执行）
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const pattern = compileQuery(debounced);
    if (!pattern) {
      setState(IDLE);
      return;
    }
    let cancelled = false;
    // 同一查询词重搜（列表刷新 / 恢复）：旧结果留着，中间批次只在不比旧结果少时才替换，
    // 免得列表先缩水再长回来、选中项被夹回去；整轮跑完再以最终结果为准
    const prev = stateRef.current;
    const same = prev.query === debounced;
    let shown = same ? prev.results.length : 0;
    setState({
      status: 'searching',
      query: debounced,
      results: same ? prev.results : [],
      limited: same ? prev.limited : false,
    });

    void (async () => {
      await syncRestoreId();
      if (cancelled) return;
      const ordered = newestFirst(sessions);
      const results: SessionSearchResult[] = [];
      let loaded = 0;
      let failed = 0;
      let limited = false;
      for (let i = 0; i < ordered.length && !limited; i += BATCH_SIZE) {
        const batch = ordered.slice(i, i + BATCH_SIZE);
        const docsList = await Promise.all(
          batch.map((session) =>
            docsFor(session).catch((err) => {
              console.warn('[history-search] failed to read session', session.id, err);
              failed++;
              return null;
            }),
          ),
        );
        if (cancelled) return;
        for (let k = 0; k < batch.length; k++) {
          const docs = docsList[k];
          if (!docs) continue;
          loaded++;
          const { hits, total } = searchDocs(docs, pattern, MAX_HITS_PER_SESSION);
          if (total === 0) continue;
          if (results.length >= MAX_SESSIONS) {
            limited = true;
            break;
          }
          results.push({ session: batch[k], hits, total });
        }
        if (results.length >= shown) {
          shown = results.length;
          setState({ status: 'searching', query: debounced, results: [...results], limited });
        }
        await yieldToMain();
        if (cancelled) return;
      }
      // 一个会话都没读成功（如数据库打不开）才算出错；部分失败只是少了那几个会话
      const status: SessionSearchStatus = failed > 0 && loaded === 0 ? 'error' : 'done';
      setState({ status, query: debounced, results, limited });
    })().catch((err) => {
      console.warn('[history-search] search failed:', err);
      if (!cancelled) setState({ status: 'error', query: debounced, results: [], limited: false });
    });

    return () => {
      cancelled = true;
    };
  }, [debounced, sessions, restoreEpoch]);

  const warmingRef = useRef(false);
  // 卸载后预热不再继续往下读
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  const warm = useCallback(() => {
    if (warmingRef.current) return;
    warmingRef.current = true;
    void (async () => {
      await syncRestoreId();
      const ordered = newestFirst(sessionsRef.current);
      // 从新到旧读，第一次发生淘汰（或已满）就停：再往旧处读只会读一个挤掉一个
      const evictions = cache.evictions;
      const saturated = () => unmountedRef.current || cache.full || cache.evictions !== evictions;
      for (let i = 0; i < ordered.length && !saturated(); i += BATCH_SIZE) {
        const todo = ordered.slice(i, i + BATCH_SIZE).filter((s) => !cache.has(s));
        await Promise.all(todo.map((s) => docsFor(s).catch(() => null)));
        await yieldToMain();
      }
    })().finally(() => {
      warmingRef.current = false;
    });
  }, []);

  return { ...state, warm };
}

// ─── Public API ───

export { MAX_SESSIONS as SEARCH_MAX_SESSIONS, useSessionSearch };
export type { SessionSearchResult, SessionSearchStatus };
