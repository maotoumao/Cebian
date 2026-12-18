import type { PendingQuickPrompt } from '@/lib/page-actions/types';

// 「总结当前页」（#95）侧边栏一侧的纯决策：一条待发提问此刻该怎么处理、应用级要不要回到聊天。
// 从 hook / 聊天页里抽出来，便于单测「已暂停的提问永不触发跳转」这类规则。仅侧边栏使用。

/**
 * 一条提问此刻的处理方式：
 * - `go-to-new-chat`：新触发的提问，先切到新对话（稍后重试）
 * - `wait`：新对话还没就绪（旧会话没退订完 / 模型种子没读完 / 输入框在发送），稍后重试
 * - `pause`：新对话没有可用模型——提示一次并让 background 标记为已暂停
 * - `hold`：已暂停的提问条件还不满足（不在新对话 / 仍没有可用模型），原地等，不跳转、不再提示
 * - `send`：发出
 */
type QuickPromptStep = 'go-to-new-chat' | 'wait' | 'pause' | 'hold' | 'send';

interface QuickPromptSituation {
  /** 这条提问已因没有可用模型暂停过。 */
  paused: boolean;
  /**
   * 正在接连发出一批提问：本轮刚在新对话里发出过一条（用户选好了模型），路由随之进了那个新会话。
   * 此时剩下的已暂停提问照新触发的处理——切到新对话接着发，而不是停在刚建的会话里干等。
   */
  resuming: boolean;
  /** 当前停在新对话页。 */
  isNewChat: boolean;
  /** 新对话已就绪，可以发送。 */
  ready: boolean;
  /** 新对话选中的模型可用（不在新对话 / 未就绪时不看）。 */
  modelUsable: boolean;
}

function planQuickPromptDelivery({ paused, resuming, isNewChat, ready, modelUsable }: QuickPromptSituation): QuickPromptStep {
  // 已暂停的提问只在「已经停在新对话且模型可用」时发出，绝不把用户从旧会话 / 设置页拽走；
  // 唯一例外是接连发出时，用户此刻就停在我们刚建的会话里
  if (!isNewChat) return paused && !resuming ? 'hold' : 'go-to-new-chat';
  if (!ready) return 'wait';
  if (!modelUsable) return paused ? 'hold' : 'pause';
  return 'send';
}

/** 应用级：只有还没暂停过的（新触发的）提问才值得把用户从设置页等处带回新对话。 */
function shouldReturnToChatForQuickPrompts(prompts: readonly PendingQuickPrompt[]): boolean {
  return prompts.some((p) => !p.paused);
}

export { planQuickPromptDelivery, shouldReturnToChatForQuickPrompts };
