import { useEffect } from 'react';
import { browser } from 'wxt/browser';
import { confirmQuotes, listPendingQuotes, subscribeQuotesPending } from '@/lib/page-actions/channel';
import type { QuoteAttachment } from '@/lib/agent/attachments';

// 划词「引用提问」（#70）的侧边栏一侧：background 按窗口暂存引用并广播「有新引用」，
// 侧边栏据此回到聊天页、由聊天页取走引用交给输入框。仅侧边栏 entrypoint 使用。

/** 输入框暂时收不下时（发送中等）隔多久再送一次。 */
const RETRY_MS = 300;

/** 拿到本窗口 id 后订阅「有新引用」；返回清理函数。拿不到 id（极少见）就什么都不做。 */
function watchQuotesForThisWindow(onWindow: (windowId: number) => () => void): () => void {
  let cancelled = false;
  let cleanup = () => {};
  void browser.windows.getCurrent().then((win) => {
    if (cancelled || typeof win.id !== 'number') return;
    cleanup = onWindow(win.id);
  });
  return () => {
    cancelled = true;
    cleanup();
  };
}

/**
 * 应用级：引用送达本窗口时回到聊天页（如当时停在设置页）。引用本身由聊天页的
 * {@link useIncomingQuotes} 取走——聊天页挂载时会主动取一次。订阅建好后先补查一次：
 * 拿 windowId 的空档里送到的引用，通知已经落空了。
 */
function useReturnToChatOnQuote(returnToChat: () => void): void {
  useEffect(
    () =>
      watchQuotesForThisWindow((windowId) => {
        let live = true;
        const unsubscribe = subscribeQuotesPending(windowId, returnToChat);
        void listPendingQuotes(windowId).then((pending) => {
          if (live && pending.length > 0) returnToChat();
        });
        return () => {
          live = false;
          unsubscribe();
        };
      }),
    [returnToChat],
  );
}

/**
 * 聊天页：挂载时、以及每次收到「有新引用」时，读出 background 为本窗口暂存的引用交给
 * `onQuotes`；它返回 true（输入框确实收下了）才确认接收，让 background 删掉。没收下（输入框
 * 正忙于发送 / 取回排队消息，或这一刻已卸载）就不确认，稍后重试，引用一直留在 background。
 * 侧边栏刚被「引用提问」打开时通知会落空，靠挂载时这一次读到。同一批被读到两次时由
 * `delivered` 按 id 滤掉，输入框按来源 + 正文去重兜底。
 */
function useIncomingQuotes(onQuotes: (quotes: QuoteAttachment[]) => boolean): void {
  useEffect(() => {
    let active = true;
    // 已交给输入框的 id：两次读取挨得太近时（上一次的确认还没到 background），同一批会被读到
    // 两次，滤掉免得输入框误报「已经引用过了」
    const delivered = new Set<string>();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = watchQuotesForThisWindow((windowId) => {
      const take = async () => {
        const pending = (await listPendingQuotes(windowId)).filter((p) => !delivered.has(p.id));
        if (!active || pending.length === 0) return;
        if (!onQuotes(pending.map((p) => p.quote))) {
          // 只留一条重试：每次读取都拿全部待取引用，并起多条循环没有意义
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void take(), RETRY_MS);
          return;
        }
        for (const p of pending) delivered.add(p.id);
        confirmQuotes(windowId, pending.map((p) => p.id));
      };
      void take();
      return subscribeQuotesPending(windowId, () => void take());
    });
    return () => {
      active = false;
      clearTimeout(retryTimer);
      stop();
    };
  }, [onQuotes]);
}

export { useIncomingQuotes, useReturnToChatOnQuote };
