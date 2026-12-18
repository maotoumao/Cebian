import type { Api, Model, OpenAICompletionsCompat, ThinkingLevelMap } from '@earendil-works/pi-ai';
import type { CustomProviderConfig, CustomModelDef, ThinkingFormat } from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';

/** Prefix used to distinguish custom providers from built-in ones */
export const CUSTOM_PREFIX = 'custom:';

/** Build a provider key for storage (e.g. "custom:deepseek") */
export function customProviderKey(id: string): string {
  return `${CUSTOM_PREFIX}${id}`;
}

/** Check if a provider key is a custom provider */
export function isCustomProvider(provider: string): boolean {
  return provider.startsWith(CUSTOM_PREFIX);
}

/** Extract the custom provider id from a provider key */
export function customProviderId(provider: string): string {
  return provider.slice(CUSTOM_PREFIX.length);
}

export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_TOKENS = 0;

const THINKING_FORMATS: readonly ThinkingFormat[] = ['openai', 'deepseek', 'qwen', 'qwen-chat-template', 'openrouter'];

function isThinkingFormat(value: unknown): value is ThinkingFormat {
  return typeof value === 'string' && (THINKING_FORMATS as readonly string[]).includes(value);
}

/**
 * 按用户选的思考参数格式，生成要并进 Model 的 compat 项与 thinkingLevelMap（#66）。
 * 未开推理或格式为「自动」时返回 undefined——Model 与改动前完全一致，交给 pi-ai 按地址探测。
 */
function thinkingConfig(
  model: CustomModelDef,
): { compat: OpenAICompletionsCompat; thinkingLevelMap?: ThinkingLevelMap } | undefined {
  // 字段可能来自手改 / 异常备份（恢复时不校验模型字段类型），运行时类型不对一律按缺省处理，
  // 避免一个坏字段让整张模型列表枚举抛错
  const format = isThinkingFormat(model.thinkingFormat) ? model.thinkingFormat : undefined;
  if (!model.reasoning || !format) return undefined;
  const compat: OpenAICompletionsCompat = { thinkingFormat: format };
  if (format === 'openai') {
    // 选 openai 格式就是要发 reasoning_effort，强制打开，不受地址探测影响
    compat.supportsReasoningEffort = true;
    // 关闭思考时 pi-ai 只在 thinkingLevelMap.off 为字符串时才发 reasoning_effort；
    // 只设 off 不影响其他档位（null 才表示「不支持关闭」，这里从不写 null）
    const off = typeof model.offReasoningEffort === 'string' ? model.offReasoningEffort.trim() : '';
    if (off) return { compat, thinkingLevelMap: { off } };
    return { compat };
  }
  if (format === 'deepseek' || format === 'qwen') {
    if (typeof model.supportsReasoningEffort === 'boolean') {
      compat.supportsReasoningEffort = model.supportsReasoningEffort;
    }
  }
  // DeepSeek 思考模式要求历史 assistant 消息回传 reasoning_content，官方地址的探测结果即为 true
  if (format === 'deepseek') compat.requiresReasoningContentOnAssistantMessages = true;
  return { compat };
}

/** Convert a CustomProviderConfig + CustomModelDef into a pi-ai Model object */
export function toModel(config: CustomProviderConfig, model: CustomModelDef): Model<Api> {
  const base: Model<Api> = {
    id: model.modelId,
    name: model.name,
    api: 'openai-completions' as Api,
    provider: customProviderKey(config.id),
    baseUrl: config.baseUrl,
    reasoning: model.reasoning,
    input: (model.image ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
    // 自定义端点面向第三方 OpenAI 兼容 API，pi-ai 对未知 host 的默认值按 OpenAI 本家倾斜，
    // 这里逐项纠偏；getCompat 按字段覆盖，未列出的项不影响自动探测：
    // - supportsDeveloperRole: developer 角色只有 OpenAI 及其严格镜像认识（OpenAI 收到
    //   system 会自动为推理模型转换），第三方普遍直接 400，一律用 system (#46 #57)。
    //   pi-ai 1.6.0 起默认也只对 api.openai.com 发 developer，这里仍显式写死，指向
    //   OpenAI 官方地址的自定义端点同样走 system
    // - maxTokensField: 第三方普遍只认原始的 max_tokens，发 max_completion_tokens 会被
    //   静默忽略，导致「最大输出」设置不生效、被服务端默认上限截断 (#54)
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
  };
  const thinking = thinkingConfig(model);
  if (thinking) {
    base.compat = { ...base.compat, ...thinking.compat };
    if (thinking.thinkingLevelMap) base.thinkingLevelMap = thinking.thinkingLevelMap;
  }
  // 用户自定义请求头并进 model.headers（pi-ai 会合并进请求头）；仅非空时附加
  if (config.headers && Object.keys(config.headers).length > 0) {
    base.headers = config.headers;
  }
  // pi 的 Model 没有「是否支持工具」的字段，这里挂一个 Cebian 自己的标记，由
  // supportsToolCalling 读取。Model 对象只在内存里按引用传递，不持久化也不广播。
  if (model.toolCalling === false) Object.assign(base, { toolCalling: false });
  return base;
}

/** 模型能否调用工具。只有自定义模型可能关掉；内置模型一律支持。 */
export function supportsToolCalling(model: Model<Api>): boolean {
  return (model as { toolCalling?: boolean }).toolCalling !== false;
}

/** Get all Model objects for a custom provider */
export function getCustomModels(config: CustomProviderConfig): Model<Api>[] {
  return config.models.map(m => toModel(config, m));
}

/** 新加入列表的模型（手动添加 / 远端勾选）的默认配置。 */
function newModelDef(modelId: string): CustomModelDef {
  return { modelId, name: modelId, reasoning: false, image: false };
}

/**
 * 「自动获取」后按用户在弹窗里的勾选更新模型列表：
 * - 远端列表里的模型以勾选为准——勾上的原样保留既有配置（reasoning/image/toolCalling/
 *   thinkingFormat/contextWindow/maxTokens 等全部字段），没有的由 `create` 生成默认配置补入；
 *   没勾的移除；
 * - 不在远端列表里的既有模型（手动添加的，很多服务商的 `/models` 列不全）原样保留；
 * - 既有模型保持原顺序，新补入的按远端顺序追加；远端重复 id 只取首个。
 *
 * `selectedIds` 里不在远端列表中的 id 会被忽略：只能从远端列表里勾选。
 */
export function applyFetchedSelection<M extends CustomModelDef>(
  existing: M[],
  remoteIds: string[],
  selectedIds: ReadonlySet<string>,
  create: (modelId: string) => M,
): M[] {
  const remote = new Set(remoteIds);
  const kept = existing.filter(m => !remote.has(m.modelId) || selectedIds.has(m.modelId));
  const present = new Set(kept.map(m => m.modelId));
  const added: M[] = [];
  for (const id of remote) {
    if (!selectedIds.has(id) || present.has(id)) continue;
    present.add(id);
    added.push(create(id));
  }
  return [...kept, ...added];
}

/** Find a custom provider config by provider key (e.g. "custom:deepseek") */
export function findCustomProvider(
  providers: CustomProviderConfig[],
  providerKey: string,
): CustomProviderConfig | undefined {
  if (!isCustomProvider(providerKey)) return undefined;
  const id = customProviderId(providerKey);
  return providers.find(p => p.id === id);
}

/** Find a specific model from custom providers */
export function findCustomModel(
  providers: CustomProviderConfig[],
  providerKey: string,
  modelId: string,
): Model<Api> | undefined {
  const config = findCustomProvider(providers, providerKey);
  if (!config) return undefined;
  const md = config.models.find(m => m.modelId === modelId);
  return md ? toModel(config, md) : undefined;
}

/** Fetch available models from an OpenAI-compatible /v1/models endpoint */
export async function fetchRemoteModels(
  baseUrl: string,
  apiKey: string,
  headers?: Record<string, string>,
): Promise<{ id: string; owned_by?: string }[]> {
  // Validate URL format
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(t('errors.network.invalidUrl'));
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(t('errors.network.unsupportedScheme'));
  }

  const url = `${parsed.toString().replace(/\/+$/, '')}/models`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    // 与运行时一致（apiKey 优先）：先铺自定义 header，apiKey 非空时再用它覆盖 authorization。
    // key 统一小写（headerRowsToRecord 输出即小写），避免 Authorization/authorization 大小写重复
    const requestHeaders: Record<string, string> = { ...(headers ?? {}) };
    if (apiKey) requestHeaders['authorization'] = `Bearer ${apiKey}`;
    const res = await fetch(url, {
      headers: requestHeaders,
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(t('errors.network.requestFailed', [res.status]));
    }

    const data = await res.json();
    return data?.data ?? [];
  } finally {
    clearTimeout(timeoutId);
  }
}

export { newModelDef };
