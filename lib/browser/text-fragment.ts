// 网页原文引用（#109）：解析 Text Fragment 链接（`#:~:text=`），并在已打开的页面里定位、高亮原文。
//
// 模型总结网页时会在观点后写 `[n](<原 URL>#:~:text=<百分号编码原文>)`。聊天界面点击这类链接时：
// 当前窗口里已开着同一页面 → 激活该标签页并注入 `highlightTextDirective`（text-fragment-highlight.ts）高亮原文；
// 没开着 → 新开标签页，由浏览器原生的 Text Fragment 机制滚动到原文。
//
// 只在扩展页（侧边栏）调用：要用 chrome.tabs / chrome.scripting。toast 等界面反馈由调用方负责
//（本目录不得依赖 lib/ui）。

import { awaitPageScript } from './tab-actions';
import { highlightTextDirective, type HighlightOutcome, type TextDirective } from './text-fragment-highlight';

/** 解析后的引用链接。 */
interface TextFragmentLink {
  /** 页面所在的主机名（Tooltip 里展示，让用户看清引用指向哪个网站）。 */
  hostname: string;
  directives: TextDirective[];
}

/** 打开引用的结局：`not-found` 时调用方应提示用户（页面里找不到原文 / 页面不允许注入）。 */
type CitationOpenResult = 'highlighted' | 'opened' | 'not-found';

/** 高亮名称与样式：样式经 chrome.scripting.insertCSS 注入，不受页面 CSP 的 style-src 限制。 */
const HIGHLIGHT_NAME = 'cebian-citation';
const HIGHLIGHT_CSS = `::highlight(${HIGHLIGHT_NAME}) { background-color: #fde047; color: #111827; }`;

/** 等页内高亮脚本返回的上限：页面被 alert 之类卡住时别让点击一直挂着。 */
const HIGHLIGHT_TIMEOUT_MS = 5_000;

// ─── URL 解析（纯函数） ───

/** 解析成 URL 并确认是 http(s)；其它协议 / 非法 URL 返回 null。 */
function parseHttpUrl(url: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
}

/** 拆开 hash：`#/route:~:text=x` → { route: '/route', directive: 'text=x' }；无 `:~:` 时 directive 为 null。 */
function splitHash(parsed: URL): { route: string; directive: string | null } {
  const hash = parsed.hash.slice(1);
  const at = hash.indexOf(':~:');
  return at < 0 ? { route: hash, directive: null } : { route: hash.slice(0, at), directive: hash.slice(at + 3) };
}

/** 转义后含结构含义、不能解开的字符：解开会改变 URL 的切分方式。 */
const STRUCTURAL_CHARS = new Set(['%', '#', '&', '=', '+', '?', '/', ';']);

/**
 * 统一百分号转义：可打印 ASCII（非结构字符）一律解开，其余转义的十六进制统一大写。
 * 例如 Markdown 渲染会把 `?a[]=3` 写成 `?a%5B%5D=3`，而标签页地址保留 `[]`，两边规整后相同。
 */
function canonicalEscapes(s: string): string {
  return s.replace(/%[0-9a-f]{2}/gi, (esc) => {
    const code = parseInt(esc.slice(1), 16);
    const ch = String.fromCharCode(code);
    return code >= 0x21 && code <= 0x7e && !STRUCTURAL_CHARS.has(ch) ? ch : esc.toUpperCase();
  });
}

/** 路由型 hash（SPA 的 `#/route`、`#!/route`）：标签页停在这类 hash 上时不当作同页锚点。 */
function isRouteHash(hash: string): boolean {
  return hash.startsWith('/') || hash.startsWith('!/');
}

/**
 * 地址的「同一页面」身份（已规整转义、去掉 fragment directive）：
 * - `base`：不含 hash 的部分；
 * - `hash`：去掉 directive 后的原 hash（不含 `#`，逐字保留，`##/docs` 与 `#/docs` 不会被合并）。
 */
interface PageIdentity {
  base: string;
  hash: string;
}

function pageIdentity(parsed: URL, hash: string): PageIdentity {
  const href = parsed.href;
  const hashAt = href.indexOf('#');
  return { base: canonicalEscapes(hashAt < 0 ? href : href.slice(0, hashAt)), hash: canonicalEscapes(hash) };
}

/** 任意地址的同一页面身份；非 http(s) 返回 null。 */
function pageIdentityOf(url: string): PageIdentity | null {
  const parsed = parseHttpUrl(url);
  return parsed ? pageIdentity(parsed, splitHash(parsed).route) : null;
}

/**
 * 解析单条 `text=` 指令的值。逗号分隔：首段以 `-` 结尾且后面还有段 → prefix；末段以 `-` 开头且
 * 前面还有段 → suffix；剩下 1 段为 start、2 段为 start,end。结构不合法返回 null；百分号编码非法
 * 时 `decodeURIComponent` 抛错，交给调用方把整条链接当普通链接。
 */
function parseTextDirective(value: string): TextDirective | null {
  const tokens = value.split(',');
  let prefix: string | undefined;
  let suffix: string | undefined;
  if (tokens.length > 1 && tokens[0].endsWith('-')) prefix = tokens.shift()!.slice(0, -1);
  if (tokens.length > 1 && tokens[tokens.length - 1].startsWith('-')) suffix = tokens.pop()!.slice(1);
  if (tokens.length < 1 || tokens.length > 2) return null;
  const start = decodeURIComponent(tokens[0]);
  if (!start.trim()) return null;
  const directive: TextDirective = { start };
  if (tokens.length === 2 && tokens[1]) directive.end = decodeURIComponent(tokens[1]);
  if (prefix) directive.prefix = decodeURIComponent(prefix);
  if (suffix) directive.suffix = decodeURIComponent(suffix);
  return directive;
}

/**
 * 解析 Text Fragment 链接。只处理 http(s)，只在 hash 内找 `:~:`；没有合法的 `text=` 指令、
 * 或百分号编码非法（decodeURIComponent 抛错）时返回 null——调用方按普通链接处理。
 */
function parseTextFragment(url: string): TextFragmentLink | null {
  const parsed = parseHttpUrl(url);
  if (!parsed) return null;
  const { directive } = splitHash(parsed);
  if (directive === null) return null;
  const directives: TextDirective[] = [];
  try {
    for (const part of directive.split('&')) {
      if (!part.startsWith('text=')) continue;
      const parsedDirective = parseTextDirective(part.slice('text='.length));
      if (parsedDirective) directives.push(parsedDirective);
    }
  } catch {
    return null;
  }
  if (directives.length === 0) return null;
  return { hostname: parsed.hostname, directives };
}

/**
 * 在一组标签页里找引用指向的那个（优先当前活动的标签页）：
 * 1. 精确匹配：去掉 directive 后的完整地址（含 hash）相同；
 * 2. 只有引用地址本身不带 hash 时，才再忽略标签页的 hash 宽松匹配一次——用户点过页内目录锚点
 *   （`#section`）后标签页地址变了，但仍是同一篇文档；标签页停在路由型 hash（`#/route`）上则不算。
 *   引用带任何 hash（`#intro`、`#inbox/A`）时只认精确匹配：这类 hash 可能决定页面内容
 *   （如 `#inbox/A` 与 `#inbox/B` 是两封不同的邮件），宁可新开标签页也不激活错的页面。
 */
function findCitationTab<T extends { url?: string; active?: boolean }>(tabs: T[], citationUrl: string): T | undefined {
  const target = pageIdentityOf(citationUrl);
  if (!target) return undefined;
  const ids = tabs.map((tab) => (tab.url ? pageIdentityOf(tab.url) : null));
  const pick = (matches: (id: PageIdentity) => boolean) => {
    const indexes = tabs.map((_, i) => i).filter((i) => ids[i] !== null && matches(ids[i]!));
    const active = indexes.find((i) => tabs[i].active);
    return indexes.length ? tabs[active ?? indexes[0]] : undefined;
  };
  return (
    pick((id) => id.base === target.base && id.hash === target.hash) ??
    (target.hash === '' ? pick((id) => id.base === target.base && !isRouteHash(id.hash)) : undefined)
  );
}

/** Tooltip 里展示的原文：`start … end`，多条指令逐行列出。 */
function describeTextFragment(link: TextFragmentLink): string {
  return link.directives.map((d) => (d.end ? `${d.start} … ${d.end}` : d.start)).join('\n');
}

// ─── 打开引用（扩展页调用） ───

/**
 * 打开一条引用链接：当前窗口里有同一页面的标签页（见 findCitationTab）→
 * 激活它并注入高亮；没有 → 新开标签页，交给浏览器原生 Text Fragment 定位。
 * 休眠（discarded）的标签页注入不了脚本，直接带着 directive 重新载入，同样交给浏览器定位。
 */
async function openCitation(url: string): Promise<CitationOpenResult> {
  const link = parseTextFragment(url);
  // 调用方只对解析成功的引用链接调用；不是引用链接（含非 http(s)）就什么都不打开
  if (!link) return 'not-found';
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const tab = findCitationTab(tabs.filter((t) => t.id != null), url);
  if (!tab?.id) {
    await chrome.tabs.create({ url, active: true });
    return 'opened';
  }
  if (tab.discarded) {
    await chrome.tabs.update(tab.id, { active: true, url });
    return 'opened';
  }
  await chrome.tabs.update(tab.id, { active: true });
  try {
    const target = { tabId: tab.id };
    // 先移除再插入，反复点击不会在页面里堆积重复的样式表
    await chrome.scripting.removeCSS({ target, css: HIGHLIGHT_CSS }).catch(() => {});
    await chrome.scripting.insertCSS({ target, css: HIGHLIGHT_CSS });
    const results = await awaitPageScript(
      chrome.scripting.executeScript({ target, func: highlightTextDirective, args: [link.directives] }),
      { timeoutMs: HIGHLIGHT_TIMEOUT_MS },
    );
    const outcome = results?.[0]?.result as HighlightOutcome | undefined;
    return outcome === 'highlighted' || outcome === 'selected' ? 'highlighted' : 'not-found';
  } catch (err) {
    // 受限页面（chrome://、商店页等）不允许注入
    console.warn('[citation] highlight failed:', err);
    return 'not-found';
  }
}

export type { TextFragmentLink };
export { parseTextFragment, findCitationTab, describeTextFragment, openCitation };
