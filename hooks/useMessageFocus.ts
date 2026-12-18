// Hook: 从历史搜索结果跳进会话后，把命中的那条消息定位出来（issue #101）。
//
// 目标由导航 state 带来（`{ entryId, query }`，见 App 的 handleSelectSession）：等会话的消息
// 到齐、渲染出带 `data-entry-id` 的节点后，用 useStickToBottom 的 scrollToElement 把它滚到
// 视口顶部附近（长消息里命中词会因此落在视口外时，改为让命中词停在视口约 1/3 处；不用
// scrollIntoView，会连带滚动外层容器，#91），闪一下框，并用 CSS Custom Highlight 高亮消息里
// 的命中词。搜索只索引当前分支：找不到节点（已切到别的分支 / 消息被
// 编辑掉）就当普通打开，不报错。
//
// 必须排在 ChatPage「切会话强制回底部」的 effect 之后：同一次提交里 effect 按声明顺序执行，
// 定位本身再推迟到下一帧，回底那次写入先发生、定位后发生。

import { useEffect, useRef } from 'react';
import { compileQuery } from '@/lib/agent/session-search';

/** 要定位的消息：会话树 entry id + 当时的搜索词（用于高亮）。 */
interface MessageFocus {
  entryId: string;
  query: string;
}

/** CSS Custom Highlight 的名字，样式见 assets/tailwind.css 的 `::highlight(cebian-search)`。 */
const HIGHLIGHT_NAME = 'cebian-search';
/** 消息顶端距视口顶部的距离（与提问导航 #89 一致）。 */
const FOCUS_OFFSET_PX = 12;
/** 等目标节点出现的时限。消息可能还没渲染出来，或者正在换成新快照（备份恢复后当前会话
 *  会重新订阅，到达前 DOM 还是恢复前的内容）；超时仍没有就是不在当前分支，普通打开即可。 */
const FIND_TIMEOUT_MS = 3_000;
/** 定位后布局可能还在变（Markdown / 代码高亮异步撑高上方内容），在这段时间里跟着纠正。 */
const SETTLE_MS = 800;
/** 单条消息里最多高亮几处命中。 */
const MAX_HIGHLIGHTS = 100;

type HighlightRegistry = Map<string, unknown>;
type HighlightCtor = new (...ranges: Range[]) => unknown;

function highlightRegistry(): HighlightRegistry | undefined {
  return (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
}

/** 清掉命中词高亮（离开会话、开始新的搜索、下一次定位前调用）。 */
function clearSearchHighlight(): void {
  highlightRegistry()?.delete(HIGHLIGHT_NAME);
}

/**
 * 在 `root` 的文本里找出所有命中，映射成 Range。把文本节点按文档顺序拼成一条串再匹配，
 * 这样被行内标签切开的命中（如 `**foo** bar`）也能找到。
 */
function findTextRanges(root: Element, pattern: RegExp): Range[] {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest('textarea, script, style') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    starts.push(text.length);
    text += (node as Text).data;
  }
  if (nodes.length === 0) return [];

  // 全局版本逐个找；下标落在拼接串上，再二分回到具体文本节点
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
  const locate = (index: number, preferPrev: boolean): [Text, number] => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] < index || (!preferPrev && starts[mid] === index)) lo = mid;
      else hi = mid - 1;
    }
    return [nodes[lo], index - starts[lo]];
  };
  const ranges: Range[] = [];
  for (const m of text.matchAll(re)) {
    if (m[0].length === 0 || m.index === undefined) continue;
    const [startNode, startOffset] = locate(m.index, false);
    // 结束位置恰在节点交界时归到前一个节点的末尾，Range 不会多包一个空节点
    const [endNode, endOffset] = locate(m.index + m[0].length, true);
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    ranges.push(range);
    if (ranges.length >= MAX_HIGHLIGHTS) break;
  }
  return ranges;
}

/**
 * 高亮消息里的命中词，返回第一处命中（供滚动对准）；没有命中返回 null。只在消息正文
 *（`[data-message-text]`）里找——与搜索索引的范围一致，不碰回复头、思考过程、工具卡片、
 * 引用块、附件等同在消息节点下的其它内容。
 */
function highlightMatches(el: Element, query: string): Range | null {
  const pattern = compileQuery(query);
  if (!pattern) return null;
  const ranges: Range[] = [];
  for (const body of el.querySelectorAll('[data-message-text]')) {
    ranges.push(...findTextRanges(body, pattern));
    if (ranges.length >= MAX_HIGHLIGHTS) break;
  }
  const registry = highlightRegistry();
  const Ctor = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (registry && Ctor && ranges.length > 0) registry.set(HIGHLIGHT_NAME, new Ctor(...ranges));
  return ranges[0] ?? null;
}

/**
 * 滚动用的偏移（scrollToElement 的 offset：元素顶端落在视口顶部下方多少 px）。默认把消息顶端
 * 放在视口顶部附近；长消息里命中词若因此落在视口下部之外，改为让命中词停在视口约 1/3 处——
 * offset 可以是负数（消息顶端滚出视口上方）。
 */
function focusOffset(el: HTMLElement, viewport: HTMLElement, match: Range | null): number {
  if (!match) return FOCUS_OFFSET_PX;
  const rect = match.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) return FOCUS_OFFSET_PX;
  const relTop = rect.top - el.getBoundingClientRect().top;
  if (FOCUS_OFFSET_PX + relTop + rect.height <= viewport.clientHeight * 0.75) return FOCUS_OFFSET_PX;
  return Math.round(viewport.clientHeight / 3) - relTop;
}

/** 闪一下框：主题色描边从实到透明。只用 Web Animations，不改元素的类名 / 样式。 */
function flash(el: HTMLElement): void {
  if (typeof el.animate !== 'function') return;
  const color = getComputedStyle(el).getPropertyValue('--primary').trim() || 'currentColor';
  el.animate(
    [
      { boxShadow: `0 0 0 2px ${color}`, borderRadius: '12px' },
      { boxShadow: `0 0 0 2px ${color}`, borderRadius: '12px', offset: 0.6 },
      { boxShadow: '0 0 0 2px transparent', borderRadius: '12px' },
    ],
    { duration: 1600, easing: 'ease-out' },
  );
}

interface MessageFocusOptions {
  /** 导航 state 里带来的定位目标；没有则什么都不做。 */
  focus: MessageFocus | null | undefined;
  /** 这次导航的唯一键（location.key）：同一目标只定位一次，重渲染不重复。 */
  focusKey: string;
  /** 当前会话的消息已到齐并渲染（会话加载完、消息非空）。 */
  ready: boolean;
  /** 当前会话 id：换会话时清掉上一处高亮。 */
  sessionId: string | null;
  scrollToElement: (el: HTMLElement, offset: number) => void;
  getViewport: () => HTMLElement | null;
}

function useMessageFocus({ focus, focusKey, ready, sessionId, scrollToElement, getViewport }: MessageFocusOptions): void {
  const handledKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!focus || !ready || handledKeyRef.current === focusKey) return;
    let cancelled = false;
    let frame = 0;
    const findDeadline = performance.now() + FIND_TIMEOUT_MS;

    // 定位后的纠正：用户没动过滚动、且目标离预期位置偏了，就再对齐一次
    const settle = (el: HTMLElement, viewport: HTMLElement, match: Range | null, deadline: number) => {
      let lastTop = viewport.scrollTop;
      const tick = () => {
        if (cancelled || performance.now() > deadline || !el.isConnected) return;
        if (Math.abs(viewport.scrollTop - lastTop) > 1) return; // 用户滚动了，交还控制
        const offset = focusOffset(el, viewport, match);
        const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        const elTop = el.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
        const target = Math.min(maxTop, Math.max(0, elTop - offset));
        if (Math.abs(target - viewport.scrollTop) > 2) {
          scrollToElement(el, offset);
          lastTop = viewport.scrollTop;
        }
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };

    const attempt = () => {
      if (cancelled) return;
      const viewport = getViewport();
      const el = viewport?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(focus.entryId)}"]`);
      if (!viewport || !el) {
        // 节点可能还没渲染出来 / 新快照还没到；过了时限仍没有，就是不在当前分支——普通打开即可
        if (performance.now() < findDeadline) frame = requestAnimationFrame(attempt);
        else handledKeyRef.current = focusKey;
        return;
      }
      handledKeyRef.current = focusKey;
      clearSearchHighlight();
      const match = highlightMatches(el, focus.query);
      scrollToElement(el, focusOffset(el, viewport, match));
      flash(el);
      settle(el, viewport, match, performance.now() + SETTLE_MS);
    };
    frame = requestAnimationFrame(attempt);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [focus, focusKey, ready, scrollToElement, getViewport]);

  // 换会话 / 离开聊天页：上一个会话里的高亮作废
  useEffect(() => () => clearSearchHighlight(), [sessionId]);
}

// ─── Public API ───

export { clearSearchHighlight, useMessageFocus };
export type { MessageFocus };
