// 快捷键 / 右键菜单「总结当前页」（#95）：打开触发窗口的侧边栏，把「提示词 + 目标页」暂存给
// 侧边栏，由它在新对话里像用户亲手发送那样发出去（复用模型 / 思考档 / 建会话 / 自动标题）。
// 不预抽正文：agent 照常用 read_page / pdf 工具去读。仅 background 导入。

import { browser, type Browser } from 'wxt/browser';
import { openSidePanel } from '@/lib/page-actions/manager';
import { enqueueQuickPrompt } from '@/lib/page-actions/quick-prompt-queue';
import { SUMMARIZE_PAGE_COMMAND, resolveSummaryPrompt } from '@/lib/page-actions/quick-prompt';
import { pageInteractionSettings, resolvePageInteractionSettings } from '@/lib/persistence/storage';
import { initI18n, onUiLanguageChange, t } from '@/lib/i18n';
import { isExtensionPageSender } from '@/lib/ipc/sender';

/** 页面右键菜单项 id。 */
const SUMMARIZE_MENU_ID = 'cebian-summarize-page';

/** 读出当前生效的提示词（自定义或界面语言的默认值）。 */
async function readSummaryPrompt(): Promise<string> {
  await initI18n();
  const settings = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
  return resolveSummaryPrompt(settings.summaryPrompt);
}

/**
 * 处理一次触发。快捷键与右键菜单都是用户手势，`openSidePanel` 必须是第一句、同步调用——
 * 任何 await 都会让 Chrome 以「需要用户手势」拒绝打开。拿不到触发页（如焦点在浏览器自身
 * 界面上）就什么都不做。面板确实打开了才暂存提问：没打开就不留，免得以后手动打开时冒出一次
 * 早先的总结。
 */
function summarizeTab(tab: Browser.tabs.Tab | undefined): void {
  if (!tab || typeof tab.id !== 'number' || typeof tab.windowId !== 'number' || tab.windowId < 0) return;
  const opened = openSidePanel(tab.windowId);
  const windowId = tab.windowId;
  const page = { tabId: tab.id, url: tab.url ?? '', title: tab.title ?? '' };
  void Promise.all([opened, readSummaryPrompt()])
    .then(([ok, text]) => {
      if (ok) return enqueueQuickPrompt(windowId, { text, ...page });
    })
    .catch((err) => console.warn('[page-summary] enqueue failed:', err));
}

/** 建（或在升级后重建）页面右键菜单项，标题随界面语言。 */
async function createMenu(): Promise<void> {
  await initI18n();
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: SUMMARIZE_MENU_ID,
    title: t('pageActions.summarizePage.menuTitle'),
    contexts: ['page'],
  });
}

/** 防重复注册的一次性守卫。 */
let pageSummarySetup = false;

/** 注册快捷键与右键菜单的监听。须在 background 启动的首个 tick 同步调用（MV3 事件唤醒）。 */
function setupPageSummary(): void {
  if (pageSummarySetup) return;
  pageSummarySetup = true;

  browser.commands.onCommand.addListener((command, tab) => {
    if (command === SUMMARIZE_PAGE_COMMAND) summarizeTab(tab);
  });
  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === SUMMARIZE_MENU_ID) summarizeTab(tab);
  });

  // 菜单项随扩展持久保存，只需在安装 / 升级时建一次。
  browser.runtime.onInstalled.addListener(() => {
    void createMenu().catch((err) => console.warn('[page-summary] create menu failed:', err));
  });
  // e2e 专用入口：Playwright 按不出浏览器级快捷键、点不到原生右键菜单，CDP 的 userGesture 对
  // service worker 也不生效。扩展页里的一次真实点击经 runtime 消息把用户手势带到这里，再走与
  // 快捷键完全相同的 summarizeTab（tab 由消息同步带来，不能先 await 查）。只在
  // `WXT_E2E_HOOKS=1` 的构建里存在；生产构建中条件是常量 false，整段被剔除。
  if (import.meta.env.WXT_E2E_HOOKS === '1') {
    browser.runtime.onMessage.addListener((msg: { kind?: unknown; tab?: Browser.tabs.Tab }, sender) => {
      if (msg?.kind === 'cebian_e2e_summarize_tab' && isExtensionPageSender(sender)) summarizeTab(msg.tab);
    });
  }

  // 用户在设置里切换界面语言后，菜单标题跟着换（菜单不存在时 update 失败，忽略即可）。
  onUiLanguageChange(() => {
    void browser.contextMenus
      .update(SUMMARIZE_MENU_ID, { title: t('pageActions.summarizePage.menuTitle') })
      .catch(() => {});
  });
}

export { setupPageSummary };
