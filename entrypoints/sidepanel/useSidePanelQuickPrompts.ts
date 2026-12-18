import { useEffect, useRef } from 'react';
import {
  confirmQuickPrompts,
  listPendingQuickPrompts,
  subscribeQuickPromptsPending,
} from '@/lib/page-actions/channel';
import type { PendingQuickPrompt } from '@/lib/page-actions/types';
import { myInstanceId } from '@/lib/ipc/instance-id';
import { watchForThisWindow } from './watchForThisWindow';
import { shouldReturnToChatForQuickPrompts } from './quickPromptDecision';

// 快捷键 / 右键菜单「总结当前页」（#95）的侧边栏一侧：background 按窗口暂存待发提问并广播，
// 侧边栏据此回到聊天、在新对话里逐条发出。握手与划词引用（useSidePanelQuotes）同构。
// 仅侧边栏 entrypoint 使用。

/** 新对话还没就绪（正在切换 / 退订旧会话 / 载入模型种子）时隔多久再试一次。正常切换几次内
 *  就绪；连续失败超过 FAST_RETRIES 次（如与 background 的连接一直断着）后逐次翻倍，最长隔
 *  MAX_RETRY_MS，不再每 300ms 空转一次。 */
const RETRY_MS = 300;
const FAST_RETRIES = 10;
const MAX_RETRY_MS = 5_000;

/** 别的实例的占用到期后再多等这么久才补查，避开与到期时刻的边界竞争。 */
const RECHECK_MARGIN_MS = 250;

/**
 * 应用级：新触发的待发提问送达本窗口时，若停在设置页等非聊天页，直接去新对话（提问由聊天页取走）。
 * 已暂停的提问（没有可用模型，用户可能正在设置里补凭据）不触发跳转。
 * 订阅建好后先补查一次：拿 windowId 的空档里送到的提问，通知已经落空了。只看不占，但带上本实例
 * id，本实例聊天页自己的占用不算别人的；提问被别的实例占着时按 `recheckInMs` 到期再查（占用方被
 * 关掉不会有通知）。
 */
function useReturnToChatOnQuickPrompt(goToNewChat: () => void): void {
  useEffect(
    () =>
      watchForThisWindow((windowId) => {
        let live = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = () => {
          clearTimeout(timer);
          void listPendingQuickPrompts(windowId, myInstanceId, { peek: true }).then(({ prompts, recheckInMs }) => {
            if (!live) return;
            if (shouldReturnToChatForQuickPrompts(prompts)) goToNewChat();
            else if (recheckInMs !== undefined) timer = setTimeout(check, recheckInMs + RECHECK_MARGIN_MS);
          });
        };
        const unsubscribe = subscribeQuickPromptsPending(windowId, check);
        check();
        return () => {
          live = false;
          clearTimeout(timer);
          unsubscribe();
        };
      }),
    [goToNewChat],
  );
}

/**
 * 交付一条待发提问的结果：`sent` 确实发出去了（确认删除）；`retry` 新对话还没就绪 / 发送没成功，
 * 稍后自动重试；`blocked` 要等用户先处理（如还没选可用模型），不自动重试，接着看下一条，等
 * `wakeKey` 变化再试。后两者都不确认，提问留在 background（过期前）。
 */
type QuickPromptDelivery = 'sent' | 'retry' | 'blocked';

/**
 * 聊天页：挂载时、每次收到通知时、`wakeKey` 变化时，按顺序把待发提问一条条交给 `deliver`，
 * 按其结果确认 / 重试 / 跳过（见 QuickPromptDelivery）。被挡住（blocked）的一条不挡后面新触发的。
 * 同一时刻只跑一轮，发出过的 id 记下来，确认还没送到 background 时被再次读到也不重发。`deliver` 走 ref 取最新的一份：它随路由 / 模型
 * 种子变化，不该让订阅重建。
 */
function useIncomingQuickPrompts(
  deliver: (prompt: PendingQuickPrompt, windowId: number, resuming: boolean) => Promise<QuickPromptDelivery>,
  wakeKey: unknown,
): void {
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;
  // 当前窗口的一轮读取；还没拿到 windowId 时为空
  const takeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let active = true;
    const sent = new Set<string>();
    let running = false;
    // 一轮进行中又来了通知：这一轮收尾后再跑一轮，免得漏掉
    let rerun = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    // 正在接连发出一批：刚发出过一条，之后的切新对话 / 重试都算这一批（见 planQuickPromptDelivery）
    let resuming = false;

    const stop = watchForThisWindow((windowId) => {
      const take = async (): Promise<void> => {
        if (running) {
          rerun = true;
          return;
        }
        running = true;
        clearTimeout(retryTimer);
        try {
          outer: for (;;) {
            rerun = false;
            const { prompts, recheckInMs } = await listPendingQuickPrompts(windowId, myInstanceId);
            if (!active) break;
            for (const next of prompts.filter((p) => !sent.has(p.id))) {
              const result = await deliverRef.current(next, windowId, resuming).catch((err: unknown): QuickPromptDelivery => {
                console.warn('[quick-prompts] deliver failed:', err);
                return 'retry';
              });
              if (!active) break outer;
              if (result === 'blocked') continue;
              if (result === 'retry') {
                failures++;
                const delay = failures <= FAST_RETRIES
                  ? RETRY_MS
                  : Math.min(RETRY_MS * 2 ** (failures - FAST_RETRIES), MAX_RETRY_MS);
                retryTimer = setTimeout(() => void take(), delay);
                break outer;
              }
              failures = 0;
              resuming = true;
              sent.add(next.id);
              confirmQuickPrompts(windowId, [next.id]);
              // 发出一条后重新读：路由已切到新会话，后面的要重新判断
              continue outer;
            }
            // 能处理的都处理完了（或都被挡住）。还有提问被别的实例占着：占用到期时它若没发出
            // （如那个实例被关掉了），由这里接手
            failures = 0;
            resuming = false;
            if (recheckInMs !== undefined) retryTimer = setTimeout(() => void take(), recheckInMs + RECHECK_MARGIN_MS);
            break;
          }
        } finally {
          running = false;
        }
        if (rerun && active) void take();
      };
      takeRef.current = () => void take();
      void take();
      const unsubscribe = subscribeQuickPromptsPending(windowId, () => void take());
      return () => {
        takeRef.current = null;
        unsubscribe();
      };
    });
    return () => {
      active = false;
      clearTimeout(retryTimer);
      stop();
    };
  }, []);

  // 暂停中的提问（等用户选模型）在条件变化后再试一次；首次挂载时上面的 effect 已经读过，这里多跑
  // 一次也只是空读
  useEffect(() => {
    takeRef.current?.();
  }, [wakeKey]);
}

export { useIncomingQuickPrompts, useReturnToChatOnQuickPrompt };
export type { QuickPromptDelivery };
