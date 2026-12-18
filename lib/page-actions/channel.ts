// 页面交互的 UX 侧 IPC 入口：内容脚本与侧边栏都从这里向 background 发消息 /
// 订阅指令（background 侧编排在 manager.ts）。仅 UI 上下文导入。

import { browser } from 'wxt/browser';
import {
  PAGE_ACTION_KIND,
  PAGE_ACTION_PORT,
  isCloseSidePanelMessage,
  isPageActionStreamMessage,
  isQuickPromptListing,
  isPendingQuoteList,
  isQuickPromptsPendingMessage,
  isQuotesPendingMessage,
  isSuppressMessage,
  type PageActionId,
  type PageActionOutcome,
  type PageActionMessage,
  type PageActionRequest,
  type QuickPromptListing,
  type PendingQuote,
} from './types';
import { MAX_QUOTE_CHARS } from '@/lib/agent/attachments';

function post(msg: PageActionMessage): void {
  // 一次性 fire-and-forget；background 可能未就绪 / 无接收者时静默忽略。
  void browser.runtime.sendMessage(msg).catch(() => {});
}

/** 内容脚本：点击悬浮球，请求 toggle 当前窗口的侧边栏。 */
export function toggleSidePanel(): void {
  post({ kind: PAGE_ACTION_KIND, type: 'toggle_sidepanel' });
}

/** 侧边栏：上报「本窗口侧边栏已打开」。 */
export function reportSidePanelPresent(windowId: number): void {
  post({ kind: PAGE_ACTION_KIND, type: 'sidepanel_present', windowId });
}

/** 侧边栏：上报「本窗口侧边栏即将关闭」。 */
export function reportSidePanelGone(windowId: number): void {
  post({ kind: PAGE_ACTION_KIND, type: 'sidepanel_gone', windowId });
}

/** 侧边栏：订阅 background 的「自关」指令（仅命中自身 windowId 时回调）。返回退订函数。 */
export function subscribeCloseSidePanel(selfWindowId: number, onClose: () => void): () => void {
  const listener = (m: unknown): void => {
    if (isCloseSidePanelMessage(m) && m.windowId === selfWindowId) onClose();
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}

/** 内容脚本：点「在侧边栏继续」——把本次划词交互（原文 + 已生成结果）交给 background
 *  固化成会话并开侧边栏。 */
export function continueInSidePanel(
  actionId: PageActionId,
  text: string,
  result: string,
): void {
  post({ kind: PAGE_ACTION_KIND, type: 'continue_in_sidepanel', actionId, text, result });
}

/** 内容脚本：点「引用提问」，把选中文字送进当前窗口侧边栏的输入框（#70）。 */
function quoteToSidePanel(text: string): void {
  // 整页全选这类超长选区先在这里截掉，末尾补一个「…」：它让长度仍超上限（输入框据此提示截断、
  // 按码点安全地截到上限），又不是空白，不会被后面的 trim 吃掉
  const trimmed = text.trim();
  const payload = trimmed.length > MAX_QUOTE_CHARS ? `${trimmed.slice(0, MAX_QUOTE_CHARS)}…` : trimmed;
  post({ kind: PAGE_ACTION_KIND, type: 'quote_to_sidepanel', text: payload });
}

/** 侧边栏：读取 background 为本窗口暂存的引用（只读不删）。background 不在 / 响应不合法时返回空列表。 */
async function listPendingQuotes(windowId: number): Promise<PendingQuote[]> {
  try {
    const res: unknown = await browser.runtime.sendMessage({
      kind: PAGE_ACTION_KIND,
      type: 'list_quotes',
      windowId,
    } satisfies PageActionMessage);
    return isPendingQuoteList(res) ? res : [];
  } catch {
    return [];
  }
}

/** 侧边栏：确认这几条引用已进了输入框，background 随即删掉它们。 */
function confirmQuotes(windowId: number, ids: string[]): void {
  post({ kind: PAGE_ACTION_KIND, type: 'confirm_quotes', windowId, ids });
}

/** 侧边栏：订阅「本窗口有新引用待取」（仅命中自身 windowId 时回调）。返回退订函数。 */
function subscribeQuotesPending(selfWindowId: number, onPending: () => void): () => void {
  const listener = (m: unknown): void => {
    if (isQuotesPendingMessage(m) && m.windowId === selfWindowId) onPending();
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}

/**
 * 侧边栏：读取 background 为本窗口暂存的待发提问（#95，不删）。`instanceId` 是本侧边栏实例的 id：
 * 默认把读到的提问短时占用给它（要发送的聊天页用）；`peek` 为 true 时只看不占，但仍据此认出自己的
 * 占用（应用级判断要不要回到聊天用）。
 * 实例 id 由调用方传入：本模块也被内容脚本导入，不能在这里引 instance-id（它在模块加载时调
 * `crypto.randomUUID`，http 页面上的内容脚本没有这个 API）。
 * 响应里的 `recheckInMs`：还有提问被别的实例占着，多久后占用到期、该再来查一次。
 * background 不在 / 响应不合法时返回空列表。
 */
async function listPendingQuickPrompts(
  windowId: number,
  instanceId: string,
  { peek = false }: { peek?: boolean } = {},
): Promise<QuickPromptListing> {
  try {
    const res: unknown = await browser.runtime.sendMessage({
      kind: PAGE_ACTION_KIND,
      type: 'list_quick_prompts',
      windowId,
      instanceId,
      ...(peek ? { peek: true } : {}),
    } satisfies PageActionMessage);
    return isQuickPromptListing(res) ? res : { prompts: [] };
  } catch {
    return { prompts: [] };
  }
}

/**
 * 侧边栏：没有可用模型、发不出这条提问时，让 background 把它标记为已暂停。等写入完成才 resolve，
 * 之后的读取一定带着暂停标记；失败（background 不在等）resolve false。
 */
async function pauseQuickPrompt(windowId: number, id: string): Promise<boolean> {
  try {
    return (
      (await browser.runtime.sendMessage({
        kind: PAGE_ACTION_KIND,
        type: 'pause_quick_prompt',
        windowId,
        id,
      } satisfies PageActionMessage)) === true
    );
  } catch {
    return false;
  }
}

/** 侧边栏：确认这几条提问已经发出，background 随即删掉它们。 */
function confirmQuickPrompts(windowId: number, ids: string[]): void {
  post({ kind: PAGE_ACTION_KIND, type: 'confirm_quick_prompts', windowId, ids });
}

/** 侧边栏：订阅「本窗口有待发提问」（仅命中自身 windowId 时回调）。返回退订函数。 */
function subscribeQuickPromptsPending(selfWindowId: number, onPending: () => void): () => void {
  const listener = (m: unknown): void => {
    if (isQuickPromptsPendingMessage(m) && m.windowId === selfWindowId) onPending();
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}

/** 内容脚本：订阅 background 的「抑制 UI」开关（录制进行中）。返回退订函数。 */
export function subscribeSuppress(cb: (on: boolean) => void): () => void {
  const listener = (m: unknown): void => {
    if (isSuppressMessage(m)) cb(m.on);
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}

/** 内容脚本：挂载时回报存在，让 background 把当前抑制态推回（应对录制中途导航 /
 *  晚挂载错过 on 广播）。 */
export function announcePresent(): void {
  post({ kind: PAGE_ACTION_KIND, type: 'present' });
}

/** {@link runPageAction} 的流式回调。 */
export interface PageActionStreamHandlers {
  onDelta: (delta: string) => void;
  /** 终态：`transformed` 存在则用它替换展示，`transformError` 表示后处理脚本失败。 */
  onDone: (outcome: PageActionOutcome) => void;
  onError: (message?: string) => void;
}

/**
 * 内容脚本：发起一次划词动作（翻译 / 解释）并接收流式结果。开一个专用端口把请求发给
 * background，chunk / done / error 经同端口回传。返回一个取消函数——断开端口即中止
 * （background 侧监听 onDisconnect 触发 AbortSignal）。回调至多触发一次终态
 * （onDone / onError）。
 */
export function runPageAction(
  request: PageActionRequest,
  handlers: PageActionStreamHandlers,
): () => void {
  const port = browser.runtime.connect({ name: PAGE_ACTION_PORT });
  let settled = false;
  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };

  port.onMessage.addListener((msg: unknown) => {
    if (!isPageActionStreamMessage(msg)) return;
    if (msg.type === 'chunk') handlers.onDelta(msg.delta);
    else if (msg.type === 'done') {
      // msg 已过守卫（两个字段互斥），直接把结局原样交给回调。
      const outcome: PageActionOutcome =
        msg.transformed !== undefined
          ? { transformed: msg.transformed }
          : msg.transformError !== undefined
            ? { transformError: msg.transformError }
            : {};
      settle(() => handlers.onDone(outcome));
    }
    else settle(() => handlers.onError(msg.message));
  });
  port.onDisconnect.addListener(() => {
    // background 收尾后会主动断开；若终态已到达则忽略，否则视为异常中断。
    settle(() => handlers.onError());
  });

  port.postMessage(request);

  return () => {
    try {
      port.disconnect();
    } catch {
      // 端口已断开，忽略
    }
  };
}

// 引用提问（#70）：内容脚本送引用、侧边栏读取 / 确认 / 订阅
export { confirmQuotes, listPendingQuotes, quoteToSidePanel, subscribeQuotesPending };

// 快捷键 / 右键菜单「总结当前页」（#95）：侧边栏读取 / 确认 / 订阅待发提问
export { confirmQuickPrompts, listPendingQuickPrompts, pauseQuickPrompt, subscribeQuickPromptsPending };
