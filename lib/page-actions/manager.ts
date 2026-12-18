// 页面交互的 background 侧编排：接收内容脚本 / 侧边栏消息，处理悬浮球的
// open/close toggle。仅 background 导入。
//
// toggle 的关键约束：`chrome.sidePanel.open()` 必须在用户手势的同一 tick 内同步调用，
// 否则 Chrome 会以「需要用户手势」拒绝。因此 open/close 的判定不能先 await（如
// getContexts），而是读一份**同步维护**的开启态集合 `openPanelWindows`：
//   - 侧边栏挂载 / 卸载时经 sidepanel_present / sidepanel_gone 上报，实时增删
//   - SW 启动时用 getContexts 兜底重建一次（应对 SW 重启丢失内存态）
//   - 打开后再异步 getContexts 对账（关闭分支不对账，否则会把尚未真正关闭
//     的面板重新观测成「开着」而回填；关闭的最终纠正交给侧边栏关闭前上报的 sidepanel_gone）

import { browser, type Browser } from 'wxt/browser';
import {
  isPageActionMessage,
  isPageActionRequest,
  CLOSE_SIDEPANEL_KIND,
  PAGE_ACTION_PORT,
  QUOTES_PENDING_KIND,
  type PendingQuote,
  type QuotesPendingMessage,
  type PageActionId,
  type PageActionRequest,
  type PageActionStreamMessage,
  type PageActionOutcome,
} from './types';
import { MAX_ATTACHMENT_COUNT, type QuoteAttachment } from '@/lib/agent/attachments';
import { isExtensionPageSender } from '@/lib/ipc/sender';
import { listQuickPrompts, markQuickPromptPaused, removeConfirmedQuickPrompts } from './quick-prompt-queue';

/**
 * 执行一次划词动作的流式 LLM 调用。由 background 注入（它耦合 resolveProviderApiKey 等
 * background 专属逻辑，lib 不反向 import entrypoints）。成功时 resolve，失败时 throw。
 */
export type PageActionStreamRunner = (
  request: PageActionRequest,
  handlers: { onDelta: (delta: string) => void; signal: AbortSignal },
) => Promise<PageActionOutcome>;

/** setupPageActions 需要的 background 侧回调（均由 background 注入）。 */
export interface PageActionHandlers {
  runStream: PageActionStreamRunner;
  /** 把一次划词交互固化成会话并写 pending 交接标记（做法2）；windowId 用于定向对应窗口。 */
  materializeHandoff: (
    req: { actionId: PageActionId; text: string; result: string },
    windowId: number,
  ) => Promise<void>;
  /** 内容脚本挂载时回报当前抑制态（应对录制中途导航 / 晚挂载错过 on 广播）。 */
  onContentPresent: (tabId: number) => void;
}

/** 当前侧边栏处于打开状态的窗口 id 集合（同步维护，供 toggle 即时决策）。 */
const openPanelWindows = new Set<number>();

/** 用 getContexts 重建开启态集合。best-effort：失败仅告警不抛。 */
async function refreshOpenPanels(): Promise<void> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['SIDE_PANEL' as chrome.runtime.ContextType],
    });
    openPanelWindows.clear();
    for (const ctx of contexts) {
      if (typeof ctx.windowId === 'number' && ctx.windowId >= 0) {
        openPanelWindows.add(ctx.windowId);
      }
    }
  } catch (err) {
    console.warn('[page-actions] refreshOpenPanels failed:', err);
  }
}

/**
 * 打开指定窗口的侧边栏（已开着时是空操作）。必须在用户手势回调里**同步**调用、且排在任何
 * await 之前：开启态记账与 `chrome.sidePanel.open` 都在本函数内同步发生，晚一拍 Chrome 就会以
 * 「需要用户手势」拒绝。打开失败时回滚开启态；返回的 promise 只报告结果（true = 已打开），
 * 永不 reject，供「打开成功才暂存内容」的调用方使用。
 */
function openSidePanel(windowId: number): Promise<boolean> {
  openPanelWindows.add(windowId);
  const opened = chrome.sidePanel.open({ windowId }).then(
    () => true,
    (err) => {
      openPanelWindows.delete(windowId);
      console.warn('[page-actions] sidePanel.open failed:', err);
      return false;
    },
  );
  return opened;
}

/** toggle 指定窗口的侧边栏：开着→令其自关；没开→打开。判定与 sidePanel.open 全程
 *  同步，保住内容脚本点击传来的用户手势。 */
function toggleSidePanel(windowId: number): void {
  if (openPanelWindows.has(windowId)) {
    // 关闭：乐观置为关闭并令面板自关。不在此立即 getContexts 对账——此刻面板尚未
    // 真正关闭，getContexts 会把它重新观测为「开着」而回填，反而制造污染；最终纠正
    // 交给侧边栏关闭前上报的 sidepanel_gone。
    openPanelWindows.delete(windowId);
    void browser.runtime
      .sendMessage({ kind: CLOSE_SIDEPANEL_KIND, windowId })
      .catch(() => {});
  } else {
    void openSidePanel(windowId);
    // 只在 toggle 判定为「没开」时对账（同 1.8.x）：别的入口（引用 / 继续 / 总结）打开时面板常常
    // 已经开着，而 getContexts 给侧边栏的 windowId 可能是 -1，对账会把开着的窗口从集合里清掉，
    // 之后悬浮球就再也关不掉它（面板已挂载，不会再上报 present）。
    void refreshOpenPanels();
  }
}

/** 处理一条划词动作流式端口：收到请求后跑注入的 runner，chunk / done / error 经同端口
 *  回传；端口断开（用户关卡 / 换选区）即 abort。 */
function handlePageActionPort(
  port: Browser.runtime.Port,
  runStream: PageActionStreamRunner,
): void {
  const controller = new AbortController();
  let started = false;
  const post = (m: PageActionStreamMessage) => {
    try {
      port.postMessage(m);
    } catch {
      // 端口已断，忽略
    }
  };
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener((msg: unknown) => {
    // 每个端口只服务一次请求。
    if (started || !isPageActionRequest(msg)) return;
    started = true;
    runStream(msg, {
      signal: controller.signal,
      onDelta: (delta) => post({ type: 'chunk', delta }),
    })
      .then((outcome) => {
        // 显式分支而不是展开 outcome：done 的三种结局是互斥联合，展开会丢掉这个约束。
        if (outcome.transformed !== undefined) {
          post({ type: 'done', transformed: outcome.transformed });
        } else if (outcome.transformError !== undefined) {
          post({ type: 'done', transformError: outcome.transformError });
        } else {
          post({ type: 'done' });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.warn('[page-actions] stream failed:', err);
        post({ type: 'error', message: err?.message ?? String(err) });
      })
      .finally(() => {
        try {
          port.disconnect();
        } catch {
          // 已断开，忽略
        }
      });
  });
}

// ─── 引用提问（#70） ───

/**
 * 各窗口待送进侧边栏输入框的引用。background 是唯一写者：内容脚本送来就追加，侧边栏
 * `list_quotes` 只读、加进输入框后再 `confirm_quotes` 删——不放进 storage 由两边各自读改写，
 * 免得连续引用时互相覆盖；读删分开，侧边栏读到一半卸载也不丢。
 * 只在内存里：侧边栏收到通知、或刚打开挂载时立刻来取，等不到 SW 回收。
 */
const pendingQuotes = new Map<number, PendingQuote[]>();

/** 暂存一段引用并通知该窗口的侧边栏来取（侧边栏还没挂载时通知落空，挂载后会主动来取）。 */
function enqueueQuote(windowId: number, quote: QuoteAttachment): void {
  const list = pendingQuotes.get(windowId) ?? [];
  // 侧边栏迟迟不来取时不无限堆积：超出附件上限的旧引用先丢
  pendingQuotes.set(windowId, [...list, { id: crypto.randomUUID(), quote }].slice(-MAX_ATTACHMENT_COUNT));
  void browser.runtime
    .sendMessage({ kind: QUOTES_PENDING_KIND, windowId } satisfies QuotesPendingMessage)
    .catch(() => {});
}

/** 删掉侧边栏确认已接收的那几条。 */
function removeConfirmedQuotes(windowId: number, ids: readonly string[]): void {
  const left = (pendingQuotes.get(windowId) ?? []).filter((p) => !ids.includes(p.id));
  if (left.length > 0) pendingQuotes.set(windowId, left);
  else pendingQuotes.delete(windowId);
}

/** 防重复注册的一次性守卫（setupPageActions 应每个 background 上下文只调一次）。 */
let pageActionsSetup = false;

/** 注册页面交互的 runtime 消息处理器。在 background 启动时调用一次。
 *  `runStream` 由 background 注入（见 PageActionStreamRunner）。 */
export function setupPageActions(handlers: PageActionHandlers): void {
  if (pageActionsSetup) return;
  pageActionsSetup = true;
  void refreshOpenPanels();
  browser.runtime.onConnect.addListener((port) => {
    if (port.name === PAGE_ACTION_PORT) handlePageActionPort(port, handlers.runStream);
  });
  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!isPageActionMessage(msg)) return;
    switch (msg.type) {
      case 'toggle_sidepanel': {
        const windowId = sender.tab?.windowId;
        if (typeof windowId === 'number' && windowId >= 0) toggleSidePanel(windowId);
        break;
      }
      case 'sidepanel_present':
        openPanelWindows.add(msg.windowId);
        break;
      case 'sidepanel_gone':
        openPanelWindows.delete(msg.windowId);
        break;
      case 'continue_in_sidepanel': {
        const windowId = sender.tab?.windowId;
        if (typeof windowId === 'number' && windowId >= 0) {
          // 同步开面板保住用户手势；随后异步固化会话 + 写 pending（侧边栏监听到即跳转）。
          void openSidePanel(windowId);
          void handlers
            .materializeHandoff(
              { actionId: msg.actionId, text: msg.text, result: msg.result },
              windowId,
            )
            .catch((err) => console.warn('[page-actions] materialize handoff failed:', err));
        }
        break;
      }
      case 'quote_to_sidepanel': {
        const tab = sender.tab;
        const windowId = tab?.windowId;
        const text = msg.text.trim();
        if (typeof windowId === 'number' && windowId >= 0 && text) {
          // 同步开面板保住用户手势（已开着时是空操作；写法同 continue_in_sidepanel）。面板确实
          // 打开了才暂存引用——没打开就不留，免得以后手动打开时冒出一段早先的引用。侧边栏挂载时
          // 会主动来取，已开着的收到通知来取。
          const opened = openSidePanel(windowId);
          const quote: QuoteAttachment = {
            type: 'quote',
            text,
            ...(tab?.url ? { sourceUrl: tab.url } : {}),
            ...(tab?.title ? { sourceTitle: tab.title } : {}),
          };
          void opened
            .then((ok) => {
              if (ok) enqueueQuote(windowId, quote);
            })
            .catch((err) => console.warn('[page-actions] enqueue quote failed:', err));
        }
        break;
      }
      // 读与确认都只接受扩展自身页面（侧边栏）：内容脚本既读不到、也删不掉暂存的引用
      case 'list_quotes': {
        sendResponse(isExtensionPageSender(sender) ? [...(pendingQuotes.get(msg.windowId) ?? [])] : []);
        break;
      }
      case 'confirm_quotes': {
        if (isExtensionPageSender(sender)) removeConfirmedQuotes(msg.windowId, msg.ids);
        break;
      }
      // 待发提问同理：内容脚本既读不到页面标题 / URL，也删不掉别人的提问。队列在 session 存储里，
      // 读取要异步回复（返回 true 保持通道）
      case 'list_quick_prompts': {
        if (!isExtensionPageSender(sender)) {
          sendResponse({ prompts: [] });
          break;
        }
        listQuickPrompts(msg.windowId, msg.instanceId, { peek: msg.peek }).then(sendResponse, (err: unknown) => {
          console.warn('[page-actions] list quick prompts failed:', err);
          sendResponse({ prompts: [] });
        });
        return true;
      }
      case 'pause_quick_prompt': {
        if (!isExtensionPageSender(sender)) {
          sendResponse(false);
          break;
        }
        // 回复在写入之后：侧边栏等它回来再继续，下一次读取一定能看到暂停标记
        markQuickPromptPaused(msg.windowId, msg.id).then(
          () => sendResponse(true),
          (err: unknown) => {
            console.warn('[page-actions] pause quick prompt failed:', err);
            sendResponse(false);
          },
        );
        return true;
      }
      case 'confirm_quick_prompts': {
        if (isExtensionPageSender(sender)) {
          void removeConfirmedQuickPrompts(msg.windowId, msg.ids).catch((err: unknown) =>
            console.warn('[page-actions] confirm quick prompts failed:', err),
          );
        }
        break;
      }
      case 'present': {
        const tabId = sender.tab?.id;
        if (typeof tabId === 'number') handlers.onContentPresent(tabId);
        break;
      }
    }
    // 其余分支不发送异步响应（list_quotes 已在上面同步 sendResponse）
    return undefined;
  });
}

// 快捷键 / 右键菜单「总结当前页」（#95）的 background 入口
export { openSidePanel };
