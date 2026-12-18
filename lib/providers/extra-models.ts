import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinModels, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import type { BuiltinExtraModelDef, BuiltinExtraModels } from '@/lib/persistence/storage';
import { APIKEY_PROVIDERS } from '@/lib/providers/registry';

// 内置 API Key 厂商的「额外模型」（#68）：目录（pi-ai 内置模型表）还没收录、但厂商已经
// 上线的模型。纯函数，不读存储，额外模型配置由调用方传入。
//
// 存储里的配置可能来自手改或异常备份（恢复时不校验字段），所以读取一律先经 `normalize*`
// 规整：结构不对的丢弃，字段类型不对的按缺省处理，保证一条坏数据不会让模型枚举或设置页抛错。

const ZERO_COST: Model<Api>['cost'] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** 支持额外模型的厂商：设置页里的 API Key 厂商。OAuth 厂商（Copilot、Codex）不支持。 */
const SUPPORTED_PROVIDERS: ReadonlySet<string> = new Set(APIKEY_PROVIDERS.map((p) => p.provider));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 规整单条额外模型：没有有效 modelId 的返回 undefined；其余字段类型不对按缺省处理。
 *  只保留额外模型用得到的字段（#66 的思考格式等字段不适用，丢弃）。 */
function normalizeExtraModel(value: unknown): BuiltinExtraModelDef | undefined {
  if (!isPlainObject(value)) return undefined;
  const modelId = typeof value.modelId === 'string' ? value.modelId.trim() : '';
  if (!modelId) return undefined;
  const def: BuiltinExtraModelDef = {
    modelId,
    name: typeof value.name === 'string' && value.name.trim() ? value.name : modelId,
    reasoning: value.reasoning === true,
    // 参照缺失也保留条目：设置页显示为「需重选」，让用户修复而不是悄悄丢掉
    referenceModelId: typeof value.referenceModelId === 'string' ? value.referenceModelId : '',
  };
  if (typeof value.image === 'boolean') def.image = value.image;
  if (value.toolCalling === false) def.toolCalling = false;
  const contextWindow = positiveInteger(value.contextWindow);
  if (contextWindow !== undefined) def.contextWindow = contextWindow;
  const maxTokens = positiveInteger(value.maxTokens);
  if (maxTokens !== undefined) def.maxTokens = maxTokens;
  return def;
}

/** 规整一个厂商的额外模型列表：非数组视为空，坏条目丢弃，重名只留首个。 */
function normalizeExtraModelList(value: unknown): BuiltinExtraModelDef[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: BuiltinExtraModelDef[] = [];
  for (const item of value) {
    const def = normalizeExtraModel(item);
    if (!def || seen.has(def.modelId)) continue;
    seen.add(def.modelId);
    out.push(def);
  }
  return out;
}

/**
 * 规整整份额外模型配置：顶层不是对象视为空；列表规整后为空的厂商不保留键。
 * 返回无原型字典：备份里的 `__proto__` / `constructor` / `toString` 等键只会是普通的自有
 * 键，既不会改写原型，也不会让调用方按键取值时取到继承来的函数。
 */
function normalizeExtraModels(value: unknown): BuiltinExtraModels {
  const out: BuiltinExtraModels = Object.create(null);
  if (!isPlainObject(value)) return out;
  for (const [provider, list] of Object.entries(value)) {
    const models = normalizeExtraModelList(list);
    if (models.length > 0) out[provider] = models;
  }
  return out;
}

/** 某厂商生效的额外模型配置（已规整）；不支持额外模型的厂商（OAuth 等）恒为空。 */
function getProviderExtraModels(
  extraModels: BuiltinExtraModels | null | undefined,
  provider: string,
): BuiltinExtraModelDef[] {
  if (!SUPPORTED_PROVIDERS.has(provider) || !isPlainObject(extraModels)) return [];
  // 只认自有键，不取继承属性
  return Object.hasOwn(extraModels, provider) ? normalizeExtraModelList(extraModels[provider]) : [];
}

/** 内置厂商的目录模型；未知 provider 返回空列表。 */
function getCatalogModels(provider: string): Model<Api>[] {
  try {
    return getBuiltinModels(provider as BuiltinProvider) as Model<Api>[];
  } catch {
    return [];
  }
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i++;
  return i;
}

/**
 * 把一条（已规整的）额外模型配置转成 pi-ai 运行时 `Model`：按 `referenceModelId` 在目录里
 * 找参照模型，继承它的协议配置（api / baseUrl / compat / headers / thinkingLevelMap /
 * inputLimits 等），id / name / 推理 / 多模态 / 上下文与输出上限取自配置（上限缺省时沿用
 * 参照模型），费用记 0。
 *
 * 参照模型找不到（已从目录下架）返回 undefined：该额外模型不可用，由设置页提示用户重选，
 * 绝不静默换别的模板——换了协议可能把请求发成另一种格式。
 *
 * 仅为同目录单测导出；生产侧经 `listProviderModels` 使用。
 */
function toExtraModel(
  provider: string,
  def: BuiltinExtraModelDef,
  catalog: Model<Api>[],
): Model<Api> | undefined {
  const reference = catalog.find((m) => m.id === def.referenceModelId);
  if (!reference) return undefined;
  const model: Model<Api> = {
    ...reference,
    id: def.modelId,
    name: def.name,
    provider,
    reasoning: def.reasoning,
    input: def.image === true ? ['text', 'image'] : ['text'],
    cost: { ...ZERO_COST },
    contextWindow: def.contextWindow ?? reference.contextWindow,
    maxTokens: def.maxTokens ?? reference.maxTokens,
  };
  // 与自定义模型同一约定：关掉工具调用时挂 Cebian 自己的标记，由 supportsToolCalling 读取
  if (def.toolCalling === false) Object.assign(model, { toolCalling: false });
  return model;
}

/**
 * 给新额外模型推荐参照模型：目录里与 `modelId` 公共前缀（不区分大小写）最长的模型，
 * 平局取目录顺序靠前的；目录为空返回 undefined。只是默认值，用户可以改。
 */
function suggestReferenceModel(modelId: string, catalog: Model<Api>[]): string | undefined {
  const target = modelId.trim().toLowerCase();
  let best: Model<Api> | undefined;
  let bestLength = -1;
  for (const model of catalog) {
    const length = commonPrefixLength(target, model.id.toLowerCase());
    if (length > bestLength) {
      best = model;
      bestLength = length;
    }
  }
  return best?.id;
}

/**
 * 内置厂商当前可选的全部模型：目录模型 + 可用的额外模型。与目录重名的额外模型忽略（目录
 * 优先——目录收录后以它为准），参照模型已下架的额外模型不出现；不支持额外模型的厂商
 * （OAuth 等）只有目录。
 */
function listProviderModels(
  provider: string,
  extraModels: BuiltinExtraModels | null | undefined,
): Model<Api>[] {
  const catalog = getCatalogModels(provider);
  const extras = getProviderExtraModels(extraModels, provider);
  if (extras.length === 0) return catalog;
  const seen = new Set(catalog.map((m) => m.id));
  const models = [...catalog];
  for (const def of extras) {
    const model = toExtraModel(provider, def, catalog);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

export {
  normalizeExtraModels,
  getProviderExtraModels,
  getCatalogModels,
  toExtraModel,
  suggestReferenceModel,
  listProviderModels,
};
