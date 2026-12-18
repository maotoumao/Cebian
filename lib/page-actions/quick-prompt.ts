// 快捷键 / 右键菜单「总结当前页」（#95）的共享取值：命令名，以及发出的提示词（自定义或界面
// 语言的默认值，经 `t` 取，故依赖 i18n 的语言状态）。background 触发时与设置页共用。

import { t } from '@/lib/i18n';

/** manifest `commands` 里「总结当前页」的命令名（wxt.config.ts 须一致）：background 监听、设置页显示绑定。 */
const SUMMARIZE_PAGE_COMMAND = 'summarize-page';

/**
 * 「总结当前页」实际发出的提示词：用户在设置里填了就用它（去掉首尾空白），留空 / 只有空白则
 * 回落当前界面语言的默认提示词。目标页不拼进提示词，而是作为 `page` 附件随消息发出。
 */
function resolveSummaryPrompt(custom: string | undefined): string {
  const trimmed = custom?.trim();
  return trimmed ? trimmed : t('pageActions.summarizePage.defaultPrompt');
}

export { SUMMARIZE_PAGE_COMMAND, resolveSummaryPrompt };
