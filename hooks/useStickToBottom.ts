import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * useStickToBottom — keep a Radix ScrollArea pinned to the bottom while
 * content grows (e.g. streaming chat messages), but stop following as soon
 * as the user scrolls up. Resumes following when the user scrolls back near
 * the bottom.
 *
 * Design notes:
 * - Truth source is `stickRef` (boolean), updated by user-driven scroll
 *   events and by the explicit scroll calls below. A short time-window guard
 *   (`PROGRAMMATIC_GUARD_MS`) ignores the scroll events that our own
 *   `scrollTop = scrollHeight` writes trigger, so we never flip the state by
 *   accident.
 * - Auto-scroll is driven by a `ResizeObserver` on the viewport's content
 *   wrapper, which covers every height change source (streaming chunks,
 *   tool-card expansion, image load, markdown re-render) without relying
 *   on the chat's `messages` array identity.
 * - If the user is mid-drag on the scrollbar thumb, auto-scroll is skipped
 *   so the thumb does not get yanked away under their cursor.
 *
 * - `scrollToElement` 把某个子元素滚到视口顶部附近（#89 提问导航）：关掉跟随并直接写
 *   viewport 的 scrollTop，不用 `scrollIntoView`——它会连带滚动侧边栏外层容器（#91）。
 *   它的 scroll 事件按落点识别（见 `isScrollEcho`），不走上面的时间窗。
 *
 * Usage:
 *   const { scrollRef, isAtBottom, scrollToBottom, scrollToElement, getViewport } = useStickToBottom();
 *   <ScrollArea ref={scrollRef}>...</ScrollArea>
 *   // Force pin (e.g. on session change, on send, on jump-button click):
 *   scrollToBottom({ force: true });
 */

const BOTTOM_THRESHOLD_PX = 32;
const PROGRAMMATIC_GUARD_MS = 80;

function findViewport(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null;
  return root.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement | null;
}

function isAtBottomNow(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= BOTTOM_THRESHOLD_PX;
}

/** `scrollToElement` 写入后、等待其 scroll 事件「回声」的落点。 */
interface PendingScrollEcho {
  /** 写入后视口实际停在的 scrollTop */
  top: number;
  /** 写入时刻（Date.now()） */
  at: number;
}

/** 回声落点的有效期：防止很久以后用户恰好滚回同一位置也被当成回声。 */
const SCROLL_ECHO_TTL_MS = 1000;
/** 回声落点的容差（px），吸收亚像素取整。 */
const SCROLL_ECHO_TOLERANCE_PX = 1;

/**
 * 这次 scroll 事件是不是程序跳转自己写入引起的「回声」。按落点而不是按时间窗判断：
 * 晚到的回声（超过时间窗才派发）不会被当成用户滚动、按「接近底部」误恢复跟随；
 * 跳转后紧接着的真实手动滚动（位置已不同）也不会被吞掉。
 */
export function isScrollEcho(
  pending: PendingScrollEcho | null,
  scrollTop: number,
  now: number,
): boolean {
  if (!pending) return false;
  if (now - pending.at > SCROLL_ECHO_TTL_MS) return false;
  return Math.abs(scrollTop - pending.top) <= SCROLL_ECHO_TOLERANCE_PX;
}

export function useStickToBottom() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const isDraggingRef = useRef(false);
  const releaseDragRef = useRef<(() => void) | null>(null);
  const lastProgrammaticAtRef = useRef(0);
  const pendingEchoRef = useRef<PendingScrollEcho | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const scrollToBottom = useCallback((opts?: { force?: boolean }) => {
    const viewport = findViewport(scrollRef.current);
    if (!viewport) return;
    if (opts?.force) {
      if (!stickRef.current) {
        stickRef.current = true;
        setIsAtBottom(true);
      }
    } else if (!stickRef.current) {
      return;
    }
    pendingEchoRef.current = null;
    lastProgrammaticAtRef.current = Date.now();
    viewport.scrollTop = viewport.scrollHeight;
  }, []);

  /**
   * 把 `el` 的顶端滚到视口顶部下方 `offset` 处（超出可滚动范围时夹紧）。
   * 跳转后关闭跟随：否则流式输出撑高内容时 ResizeObserver 会把视口拽回底部。落点恰好是
   * 真正的底部（被夹到 maxScrollTop）时才保持跟随——只是「接近底部」不算，免得下一帧
   * 内容一变就把刚跳到的气泡顶走。
   */
  const scrollToElement = useCallback((el: HTMLElement, offset: number) => {
    const viewport = findViewport(scrollRef.current);
    if (!viewport || !viewport.contains(el)) return;
    const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const elTop =
      el.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    const target = Math.min(maxTop, Math.max(0, elTop - offset));
    viewport.scrollTo({ top: target, behavior: 'instant' });
    // 记下实际落点：这次写入派发的 scroll 事件（无论何时到达）在 onScroll 里按落点识别并忽略
    pendingEchoRef.current = { top: viewport.scrollTop, at: Date.now() };
    // 清掉此前跟随写入留下的时间窗：本次写入已按落点识别回声，跳转后紧接着的手动滚动应照常判断
    lastProgrammaticAtRef.current = 0;
    // 以上全是同步代码，RO 回调与 scroll 事件插不进来；此后它们读到的就是这里的最终值
    const atEnd = maxTop - viewport.scrollTop <= 1;
    stickRef.current = atEnd;
    setIsAtBottom(atEnd);
  }, []);

  /** 消息列表的滚动视口（Radix ScrollArea 的 viewport）；未挂载时为 null。 */
  const getViewport = useCallback(() => findViewport(scrollRef.current), []);

  useEffect(() => {
    const root = scrollRef.current;
    const viewport = findViewport(root);
    if (!root || !viewport) return;

    // The viewport's first child is the inner content wrapper Radix renders.
    const contentEl = viewport.firstElementChild as HTMLElement | null;

    const onScroll = () => {
      const pending = pendingEchoRef.current;
      if (pending) {
        if (isScrollEcho(pending, viewport.scrollTop, Date.now())) return;
        // 位置已变（用户接着滚了）或已过期：不再视为回声，照常判断
        pendingEchoRef.current = null;
      }
      // Ignore scroll events caused by our own programmatic writes.
      if (Date.now() - lastProgrammaticAtRef.current < PROGRAMMATIC_GUARD_MS) return;
      const atBottom = isAtBottomNow(viewport);
      if (stickRef.current !== atBottom) {
        stickRef.current = atBottom;
        setIsAtBottom(atBottom);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        !target.closest(
          '[data-slot="scroll-area-scrollbar"], [data-slot="scroll-area-thumb"]',
        )
      ) {
        return;
      }
      // Clear any prior drag tracking (defensive — should not normally happen).
      releaseDragRef.current?.();
      isDraggingRef.current = true;
      const release = () => {
        isDraggingRef.current = false;
        window.removeEventListener('pointerup', release);
        window.removeEventListener('pointercancel', release);
        if (releaseDragRef.current === release) releaseDragRef.current = null;
      };
      releaseDragRef.current = release;
      window.addEventListener('pointerup', release);
      window.addEventListener('pointercancel', release);
    };

    let ro: ResizeObserver | null = null;
    if (contentEl) {
      ro = new ResizeObserver(() => {
        if (!stickRef.current) return;
        if (isDraggingRef.current) return;
        lastProgrammaticAtRef.current = Date.now();
        viewport.scrollTop = viewport.scrollHeight;
      });
      ro.observe(contentEl);
    }

    viewport.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('pointerdown', onPointerDown, true);

    // Correct the initial state in case content already overflows on mount.
    const initiallyAtBottom = isAtBottomNow(viewport);
    if (!initiallyAtBottom) {
      stickRef.current = false;
      setIsAtBottom(false);
    }

    return () => {
      viewport.removeEventListener('scroll', onScroll);
      root.removeEventListener('pointerdown', onPointerDown, true);
      ro?.disconnect();
      releaseDragRef.current?.();
    };
  }, []);

  return { scrollRef, isAtBottom, scrollToBottom, scrollToElement, getViewport };
}
