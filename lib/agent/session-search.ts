/**
 * 历史会话关键词搜索的纯逻辑（issue #101）：把一个会话当前分支的消息整理成可搜索的
 * 文本、匹配关键词、截取命中片段，以及按会话缓存这些文本。
 *
 * 不碰 IO：读 Dexie、调度分批、取消都在 hooks/useSessionSearch.ts。
 *
 * 缓存不是按「最近使用」淘汰，而是按会话的最后活动时间：搜索每次都从新到旧扫一遍全部会话，
 * 若按最近使用淘汰，会话一多（超过容量）每轮扫描都会把本轮稍后要读的条目挤掉，命中率归零；
 * 按 updatedAt 只留最新的那批，与扫描顺序一致，超出容量的旧会话每次重读、新会话始终命中。
 *
 * 搜索文本 = 用户在聊天区看得见的正文，与页内高亮查找的范围（`[data-message-text]` 的渲染
 * 文本）一致：
 * - user：`extractUserText`（只取信封末尾的 `<user-request>` 块，`<attachments>` 里的引用 /
 *   目标页 / 文件正文、reminder、斜杠提示词都不进来）。用户气泡按纯文本原样显示、不渲染
 *   Markdown，所以这里也不转换——用户贴的 `[文字](网址)` 在气泡里网址就是看得见的；
 * - assistant：`getAssistantText`（只取 text 块，跳过 thinking 与 toolCall），再经
 *   `markdownToPlainText` 转成渲染后的可见文字（链接只留文字、去掉强调 / 标题等标记）；
 * - toolResult / compactionSummary / permissionRequest 等其它 role 一律跳过。
 *
 * 缓存的文本都另拷一份（`detach`）：`extractUserText` 等切出来的子串在 V8 里是 SlicedString，
 * 仍引用整条原始消息（可能是带附件正文的大信封），直接缓存会让计入的字符量远小于实际占用。
 */
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { escapeRegExp } from '@/lib/utils';
import { markdownToPlainText } from '@/lib/content/markdown-text';
import { extractUserText, getAssistantText } from './message-helpers';

/** 一条可搜索的消息。`entryId` 是它在会话树里的 entry（迁移失败的遗留会话没有）。 */
interface SearchDoc {
  entryId?: string;
  role: 'user' | 'assistant';
  text: string;
}

/** 命中处在原串里的区间（右开）。 */
interface TextMatch {
  start: number;
  end: number;
}

/** 命中片段：渲染时 `match` 包进 `<mark>`。截断处带 `…`，空白已合并成单个空格。 */
interface Snippet {
  before: string;
  match: string;
  after: string;
}

/** 一个会话里的一处命中。 */
interface SearchHit {
  entryId?: string;
  role: SearchDoc['role'];
  snippet: Snippet;
}

/** 片段在命中词前后各保留的大致字符数。 */
const SNIPPET_RADIUS = 40;

/**
 * 拷出一份不引用原串的独立字符串。V8 的 `slice` / `substring` 结果（及其上无匹配的
 * `replace`、单元素 `join`）会共用原串内存；`JSON.parse(JSON.stringify(s))` 解析时逐字符
 * 新建字符串，确定能断开引用（Node 探针实测：GC 后堆增量与新建同长字符串一致）。
 */
function detach(text: string): string {
  return JSON.parse(JSON.stringify(text)) as string;
}

/**
 * 把一条消息转成搜索文本；不参与搜索的 role、或没有可见正文的消息返回 null。
 * assistant 要解析 Markdown，长回复可能耗时数百毫秒——调用方可以逐条调用、在消息之间
 * 让出主线程（见 hooks/useSessionSearch.ts）。
 */
function toSearchDoc(msg: AgentMessage, entryId?: string): SearchDoc | null {
  let role: SearchDoc['role'];
  let text: string;
  if (msg.role === 'user') {
    role = 'user';
    text = extractUserText(msg as Message);
  } else if (msg.role === 'assistant') {
    role = 'assistant';
    text = markdownToPlainText(getAssistantText(msg as AssistantMessage));
  } else {
    return null;
  }
  if (!text.trim()) return null;
  // entryId 来自结构化克隆出的 mutation 对象，本身就是独立字符串，不用拷
  return { ...(entryId ? { entryId } : {}), role, text: detach(text) };
}

/**
 * 把查询词编译成匹配用的正则：字面量匹配（元字符已转义）、忽略大小写（`iu`，按码点
 * 处理），词与词之间的空白可匹配任意空白（含换行）。空查询返回 null。
 *
 * 匹配直接跑在原串上，所以下标就是原串下标，片段与页内高亮都按它切。
 */
function compileQuery(query: string): RegExp | null {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return new RegExp(words.map(escapeRegExp).join('\\s+'), 'iu');
}

/** 在 `text` 里找第一处命中，没有返回 null。 */
function findMatch(text: string, pattern: RegExp): TextMatch | null {
  // 防御：调用方若传了带 g / y 的正则，lastIndex 会让结果依赖上一次调用
  const re = pattern.global || pattern.sticky ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')) : pattern;
  const m = re.exec(text);
  if (!m || m[0].length === 0) return null;
  return { start: m.index, end: m.index + m[0].length };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** 切点若落在一个代理对中间（左边是高位、右边是低位），往外挪一格，把整个字符留在片段里。 */
function widenStart(text: string, index: number): number {
  if (index > 0 && isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index - 1;
  }
  return index;
}

function widenEnd(text: string, index: number): number {
  if (index < text.length && isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}

const collapseSpace = (s: string) => s.replace(/\s+/g, ' ');

/**
 * 以命中处为中心截一段片段：前后各约 `radius` 个 UTF-16 码元，切点不切开代理对
 *（emoji 等不会被劈成乱码），被截断的一侧补 `…`。空白合并成单个空格，便于单行展示。
 */
function buildSnippet(text: string, match: TextMatch, radius = SNIPPET_RADIUS): Snippet {
  const from = widenStart(text, Math.max(0, match.start - radius));
  const to = widenEnd(text, Math.min(text.length, match.end + radius));
  let before = collapseSpace(text.slice(from, match.start));
  let after = collapseSpace(text.slice(match.end, to));
  if (from > 0) before = '…' + before.trimStart();
  else before = before.trimStart();
  if (to < text.length) after = after.trimEnd() + '…';
  else after = after.trimEnd();
  return { before, match: collapseSpace(text.slice(match.start, match.end)), after };
}

/**
 * 在一个会话的文档里搜索：每条消息最多算一处命中，按消息顺序取前 `limit` 处做片段；
 * `total` 是命中的消息总数（UI 据此提示「还有 N 处」）。
 */
function searchDocs(
  docs: readonly SearchDoc[],
  pattern: RegExp,
  limit: number,
): { hits: SearchHit[]; total: number } {
  const hits: SearchHit[] = [];
  let total = 0;
  for (const doc of docs) {
    const match = findMatch(doc.text, pattern);
    if (!match) continue;
    total++;
    if (hits.length < limit) {
      hits.push({
        ...(doc.entryId ? { entryId: doc.entryId } : {}),
        role: doc.role,
        snippet: buildSnippet(doc.text, match),
      });
    }
  }
  return { hits, total };
}

// ─── 按会话缓存搜索文本 ───

/**
 * 判断缓存是否过期所需的会话元数据（`SessionMeta` 的子集）。版本 = `updatedAt` +
 * 是否迁移失败的遗留会话：遗留会话的文本没有 entryId（只能打开、不能定位），它被懒迁移
 * 成树之后 updatedAt 不变，但重读能拿到 entryId，所以迁移状态也计入版本。
 */
interface SessionVersion {
  id: string;
  updatedAt: number;
  treeMigrationFailed?: boolean;
}

interface CachedDocs {
  updatedAt: number;
  legacy: boolean;
  docs: SearchDoc[];
  /** 这份文档的总字符数（计入容量）。 */
  chars: number;
}

interface SearchDocCacheLimits {
  /** 最多缓存的会话数。 */
  maxEntries: number;
  /** 所有缓存文档的总字符数上限（UTF-16 码元）。 */
  maxChars: number;
}

const isSameVersion = (hit: CachedDocs, session: SessionVersion) =>
  hit.updatedAt === session.updatedAt && hit.legacy === !!session.treeMigrationFailed;

/**
 * 会话 id → 搜索文本的缓存。版本（见 `SessionVersion`）对不上即视为失效。
 * 同时按会话数与总字符量限量，超出时淘汰最后活动时间最早的会话（新写入的若本身就最旧，
 * 等于不写入）；单个会话就超过字符上限的不进缓存（照常搜索，只是下次要重读）。
 */
class SearchDocCache {
  private readonly entries = new Map<string, CachedDocs>();
  private totalChars = 0;
  private evictedCount = 0;

  constructor(private readonly limits: SearchDocCacheLimits) {}

  /** 取缓存；版本不符时顺手删掉并返回 undefined。 */
  get(session: SessionVersion): SearchDoc[] | undefined {
    const hit = this.entries.get(session.id);
    if (!hit) return undefined;
    if (!isSameVersion(hit, session)) {
      this.delete(session.id);
      return undefined;
    }
    return hit.docs;
  }

  /** 是否已有该版本的缓存。 */
  has(session: SessionVersion): boolean {
    const hit = this.entries.get(session.id);
    return !!hit && isSameVersion(hit, session);
  }

  set(session: SessionVersion, docs: SearchDoc[]): void {
    this.delete(session.id);
    const chars = docs.reduce((sum, d) => sum + d.text.length, 0);
    if (chars > this.limits.maxChars) return;
    this.entries.set(session.id, {
      updatedAt: session.updatedAt,
      legacy: !!session.treeMigrationFailed,
      docs,
      chars,
    });
    this.totalChars += chars;
    this.evict();
  }

  delete(id: string): void {
    const hit = this.entries.get(id);
    if (!hit) return;
    this.entries.delete(id);
    this.totalChars -= hit.chars;
  }

  /** 按最新的会话列表失效：id 已不在列表里、或版本变了的都删掉。 */
  retain(sessions: Iterable<SessionVersion>): void {
    const live = new Map<string, SessionVersion>();
    for (const s of sessions) live.set(s.id, s);
    for (const [id, hit] of [...this.entries]) {
      const session = live.get(id);
      if (!session || !isSameVersion(hit, session)) this.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalChars = 0;
  }

  /** 已达任一上限。 */
  get full(): boolean {
    return this.entries.size >= this.limits.maxEntries || this.totalChars >= this.limits.maxChars;
  }

  /** 累计因超限淘汰（含新写入的因最旧而没留下）的条目数。预热看到它变了就停手：再往旧处读
   *  只会读一个挤掉一个，白白扫全库。 */
  get evictions(): number {
    return this.evictedCount;
  }

  get size(): number {
    return this.entries.size;
  }

  get chars(): number {
    return this.totalChars;
  }

  /** 超限时逐个淘汰 updatedAt 最早的会话（线性找最小：每次淘汰 O(n)，n 至多几千）。 */
  private evict(): void {
    while (this.entries.size > this.limits.maxEntries || this.totalChars > this.limits.maxChars) {
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      for (const [id, hit] of this.entries) {
        if (hit.updatedAt < oldestAt) {
          oldestAt = hit.updatedAt;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      this.delete(oldestId);
      this.evictedCount++;
    }
  }
}

/**
 * 收到一条会话恢复通知时，缓存里该作废哪些会话（null = 全部）。只有上一条通知正是缓存已经
 * 处理到的那条（中间没漏掉恢复）时，才能只按本次改写的 id 作废；否则不知道漏掉的那几次改了
 * 什么，只能全清。
 * @param processedId 缓存已处理到的通知 id（null = 没有过恢复；undefined = 还没比对过）
 * @param previousId 本条通知之前存储里的那条的 id（null = 之前没有）
 * @param sessionIds 本条通知改写的会话（null = 全部）
 */
function sessionsToInvalidate(
  processedId: string | null | undefined,
  previousId: string | null,
  sessionIds: readonly string[] | null,
): readonly string[] | null {
  return processedId !== undefined && processedId === previousId ? sessionIds : null;
}

// ─── Public API ───

export { buildSnippet, compileQuery, findMatch, SearchDocCache, searchDocs, sessionsToInvalidate, toSearchDoc };
export type { SearchDoc, SearchHit };
