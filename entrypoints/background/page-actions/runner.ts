// 划词动作（翻译 / 解释）的 background 侧流式执行器。
//
// 住在 entrypoints/background/page-actions/ 而非 lib/page-actions/：它要用
// resolveProviderApiKey（同级 providers/credentials.ts）解析凭证 + OAuth 刷新，且要经
// sessionStore 落库（background 是 Dexie 唯一写者），lib 不反向 import entrypoints。经
// setupPageActions 注入回 lib 的端口编排（DI，保持 lib/page-actions 概念内聚且无
// entrypoint 依赖）。
//
// 「短暂调用」：直接调 pi-ai 流式，不走 session-manager、不建 session、不落库。

import { stream, streamSimple } from '@earendil-works/pi-ai/compat';
import {
  clampThinkingLevel,
  type Api,
  type Context,
  type Model,
  type UserMessage,
  type AssistantMessage,
} from '@earendil-works/pi-ai';
import { pickUsableModel } from '@/lib/providers/usable-models';
import { languageName } from '@/lib/utils';
import { defaultSessionTitle } from '@/lib/agent/session-title';
import { getUiLanguage, initI18n } from '@/lib/i18n';
import {
  providerCredentials,
  customProviders,
  builtinExtraModels,
  lastSelectedModel,
  pageActionsConfig,
  pageInteractionSettings,
  pendingSidePanelHandoff,
  resolvePageActionsConfig,
  resolvePageInteractionSettings,
  type PageInteractionSettings,
  type ThinkingLevel,
} from '@/lib/persistence/storage';
import {
  findPageAction,
  stringParams,
  type ResolvedPageAction,
} from '@/lib/page-actions/actions';
import type {
  PageActionId,
  PageActionOutcome,
  PageActionRequest,
} from '@/lib/page-actions/types';
import { resolveProviderApiKey } from '../providers/credentials';
import { sessionStore } from '../chat/session-store';
import { sessionWriteGate } from '../chat/session-write-gate';
import { runTransform } from './transform';

/**
 * 环境变量：运行时能读到的事实。页面侧的 selected_text / context / page_url /
 * page_title 由内容脚本随请求带上，date / ui_language 在此补齐。
 *
 * `ui_language` 给的是**英文语言名**而非 BCP-47 代码——与内置动作给模型的说法一致，
 * 且 "Reply in Chinese" 比 "Reply in zh-CN" 对模型稳当。
 */
function envVars(request: PageActionRequest): Record<string, string> {
  const uiLanguage = getUiLanguage();
  return stringParams({
    ...request.params,
    selected_text: request.text,
    date: new Date().toLocaleDateString(uiLanguage),
    ui_language: languageName(uiLanguage),
  });
}

/** 取一个已解析动作；id 查不到定义就诚实报错（内容脚本可能带来陈旧 / 伪造的 id）。 */
async function loadAction(actionId: PageActionId): Promise<ResolvedPageAction> {
  const config = resolvePageActionsConfig(await pageActionsConfig.getValue());
  const action = findPageAction(config, actionId);
  if (!action) throw new Error(`Unknown page action: ${actionId}`);
  return action;
}

/** 读出解析模型所需的全部存储状态（凭据 / 自定义 provider / 额外模型 / 主模型）。 */
async function loadModelSources() {
  const [creds, customProvs, extras, globalModel] = await Promise.all([
    providerCredentials.getValue(),
    customProviders.getValue(),
    builtinExtraModels.getValue(),
    lastSelectedModel.getValue(),
  ]);
  return { creds, customProvs: customProvs ?? [], extraModels: extras ?? {}, globalModel };
}

/** 解析动作要用的模型 + 凭证：动作模型 → 工具条模型 → 对话主模型，取第一个可用的
 *  （#111）；都不可用则 throw。 */
async function resolveActionModel(
  action: ResolvedPageAction,
  settings: PageInteractionSettings,
): Promise<{ model: Model<Api>; apiKey: string | undefined }> {
  const { creds, customProvs, extraModels, globalModel } = await loadModelSources();
  const picked = pickUsableModel(
    [action.model, settings.toolbarModel, globalModel],
    creds,
    customProvs,
    extraModels,
  );
  if (!picked) {
    throw new Error('No usable model for page actions (configure a model in settings)');
  }
  const apiKey = await resolveProviderApiKey(picked.model.provider);
  return { model: picked.model, apiKey };
}

/**
 * 发起流式请求。档位 = 动作档位 ?? 工具条档位：
 * - 都没指定：走原来的 `stream`、不带任何思考参数，与引入档位设置前逐字节一致；
 * - 指定了：按实际模型夹到它支持的档位后走 `streamSimple`；off 不传 reasoning
 *   （与对话里 agent 的 off 语义一致，由 pi 按模型的思考参数格式决定是否显式关闭）。
 */
function startStream(
  model: Model<Api>,
  context: Context,
  level: ThinkingLevel | undefined,
  options: { apiKey: string | undefined; signal: AbortSignal; sessionId: string },
) {
  if (!level) return stream(model, context, options);
  const clamped = clampThinkingLevel(model, level);
  return streamSimple(model, context, {
    ...options,
    reasoning: clamped === 'off' ? undefined : clamped,
  });
}

/**
 * 执行一次划词动作的流式调用，逐 delta 回调；成功 resolve 出收尾信息，失败 throw。
 *
 * 配了后处理脚本的动作在全文生成完后再跑脚本（脚本要看完整输出，天然不能流式），
 * 结果随 done 回传给内容脚本替换展示。脚本失败只降级成提示——它是锦上添花，不该
 * 把一次已经成功的生成变成失败。
 */
export async function runPageActionStream(
  request: PageActionRequest,
  handlers: { onDelta: (delta: string) => void; signal: AbortSignal },
): Promise<PageActionOutcome> {
  // SW 冷启动时先等界面语言字典就位：内置动作的提示词 / 标签都来自 t()
  await initI18n();
  const action = await loadAction(request.actionId);
  const settings = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
  // 环境变量一次动作只取一份快照：提示词渲染与后处理脚本共用它，免得两处各算一次
  // （`date` 在跨午夜那一刻会不一致）。
  const vars = envVars(request);
  const { model, apiKey } = await resolveActionModel(action, settings);

  const events = startStream(
    model,
    {
      systemPrompt: action.renderSystemPrompt(vars),
      messages: [
        {
          role: 'user',
          content: request.text,
          timestamp: Date.now(),
        },
      ],
    },
    action.thinkingLevel ?? settings.toolbarThinkingLevel,
    // 每次动作一个随机会话标识：OpenCode Go 缺 x-opencode-session 直接 400（#105）
    { apiKey, signal: handlers.signal, sessionId: crypto.randomUUID() },
  );

  let output = '';
  for await (const ev of events) {
    if (ev.type === 'text_delta') {
      output += ev.delta;
      handlers.onDelta(ev.delta);
    } else if (ev.type === 'error') {
      // aborted 是我们主动取消（换选区 / 关卡片），不当错误上报。
      if (ev.reason === 'aborted') return {};
      throw new Error(ev.error.errorMessage || 'Stream error');
    }
  }

  if (!action.transform) return {};
  // 取消后不必再跑脚本（卡片已经关了）。
  if (handlers.signal.aborted) return {};
  try {
    // 提示词与脚本共用同一份环境变量快照。
    return { transformed: await runTransform(action.transform, output, vars) };
  } catch (err) {
    console.warn('[page-actions] transform failed:', err);
    return { transformError: (err as Error).message };
  }
}


// 空 usage（固化的历史 assistant 消息无真实计量；字段仅元数据）。
const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * 「在侧边栏继续」（做法2）：把一次划词交互固化成一条真实会话（user 干净意图 +
 * assistant 已生成结果两条历史），写 pending 交接标记供侧边栏跳转。续聊用主模型
 * （主模型不可用依次回退工具条模型、动作模型）。background 是 Dexie 唯一写者，故在此 create。
 * 纯内联划词不落库；只有显式点「继续」才走这条固化路径。
 */
export async function materializeHandoff(
  req: {
    actionId: PageActionId;
    text: string;
    result: string;
  },
  windowId: number,
): Promise<void> {
  // 同上：落库的会话标题 / 提示词要用用户所选语言
  await initI18n();
  const action = await loadAction(req.actionId);
  const settings = resolvePageInteractionSettings(await pageInteractionSettings.getValue());

  const { creds, customProvs, extraModels, globalModel } = await loadModelSources();
  // 续聊优先主模型；主模型不可用回退工具条模型，再回退动作模型——只配了动作模型的
  // 用户也能继续（#111）。
  const picked = pickUsableModel(
    [globalModel, settings.toolbarModel, action.model],
    creds,
    customProvs,
    extraModels,
  );
  if (!picked) throw new Error('No usable model to continue in sidebar');
  const { identity, model } = picked;

  const now = Date.now();
  const userMsg: UserMessage = {
    role: 'user',
    // 原文存成字符串 content：界面只从数组形式的信封里读引用，页面文字伪装不出引用（#70）
    content: req.text,
    timestamp: now,
  };
  const assistantMsg: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: req.result }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: 'stop',
    timestamp: now,
  };
  const sessionId = crypto.randomUUID();
  // 建会话走会话写入的共享计数（issue #101）：备份恢复进行中就等它结束再写，替换恢复不会
  // 把刚建好的会话清掉
  await sessionWriteGate.withShared(() =>
    sessionStore.createWithMessages(
      {
        id: sessionId,
        title: defaultSessionTitle(req.text),
        model: identity.modelId,
        provider: identity.provider,
        userInstructions: '',
        thinkingLevel: 'medium',
      },
      [userMsg, assistantMsg],
    ),
  );
  await pendingSidePanelHandoff.setValue({ sessionId, windowId });
}
