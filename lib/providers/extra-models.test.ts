import { describe, it, expect } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { BuiltinExtraModelDef, BuiltinExtraModels } from '@/lib/persistence/storage';
import {
  getCatalogModels,
  getProviderExtraModels,
  listProviderModels,
  normalizeExtraModels,
  suggestReferenceModel,
  toExtraModel,
} from '@/lib/providers/extra-models';
import { supportsToolCalling } from '@/lib/providers/custom-models';

/** 手写的最小目录，不依赖 pi-ai 目录随版本变动。 */
function catalogModel(id: string, patch: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id,
    name: id.toUpperCase(),
    api: 'openai-completions' as Api,
    provider: 'demo',
    baseUrl: 'https://api.demo.example',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    ...patch,
  };
}

const CATALOG: Model<Api>[] = [
  catalogModel('demo-flash', {
    compat: { thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true },
    thinkingLevelMap: { minimal: null, low: 'low', high: 'high' },
    headers: { 'X-Demo': '1' },
  }),
  catalogModel('demo-v4-pro', { api: 'anthropic-messages' as Api, baseUrl: 'https://api.demo.example/anthropic' }),
];

function extra(patch: Partial<BuiltinExtraModelDef> = {}): BuiltinExtraModelDef {
  return { modelId: 'demo-v9', name: 'Demo V9', reasoning: false, referenceModelId: 'demo-flash', ...patch };
}

describe('toExtraModel', () => {
  it('继承参照模型的协议配置，id / name / 能力取自配置，费用记 0', () => {
    const model = toExtraModel('demo', extra({ reasoning: true, image: false }), CATALOG)!;
    expect(model.id).toBe('demo-v9');
    expect(model.name).toBe('Demo V9');
    expect(model.provider).toBe('demo');
    expect(model.api).toBe('openai-completions');
    expect(model.baseUrl).toBe('https://api.demo.example');
    expect(model.compat).toEqual(CATALOG[0].compat);
    expect(model.thinkingLevelMap).toEqual(CATALOG[0].thinkingLevelMap);
    expect(model.headers).toEqual({ 'X-Demo': '1' });
    expect(model.reasoning).toBe(true);
    expect(model.input).toEqual(['text']);
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(supportsToolCalling(model)).toBe(true);
  });

  it('按 referenceModelId 选参照，不看 id 前缀', () => {
    const model = toExtraModel('demo', extra({ modelId: 'demo-flash-2', referenceModelId: 'demo-v4-pro' }), CATALOG)!;
    expect(model.api).toBe('anthropic-messages');
    expect(model.baseUrl).toBe('https://api.demo.example/anthropic');
  });

  it('上下文 / 输出上限：配置了用配置，缺省沿用参照模型', () => {
    expect(toExtraModel('demo', extra(), CATALOG)!.contextWindow).toBe(1_000_000);
    expect(toExtraModel('demo', extra(), CATALOG)!.maxTokens).toBe(64_000);
    const custom = toExtraModel('demo', extra({ contextWindow: 200_000, maxTokens: 8_000 }), CATALOG)!;
    expect(custom.contextWindow).toBe(200_000);
    expect(custom.maxTokens).toBe(8_000);
  });

  it('关掉工具调用时挂上 toolCalling 标记；多模态打开时输入含图片', () => {
    const model = toExtraModel('demo', extra({ toolCalling: false, image: true }), CATALOG)!;
    expect(supportsToolCalling(model)).toBe(false);
    expect(model.input).toEqual(['text', 'image']);
  });

  it('参照模型已下架 → undefined，不换别的模板', () => {
    expect(toExtraModel('demo', extra({ referenceModelId: 'demo-gone' }), CATALOG)).toBeUndefined();
  });
});

describe('suggestReferenceModel', () => {
  it('取公共前缀最长的目录模型', () => {
    expect(suggestReferenceModel('demo-v9', CATALOG)).toBe('demo-v4-pro');
    expect(suggestReferenceModel('demo-flash-2', CATALOG)).toBe('demo-flash');
  });

  it('不区分大小写、忽略首尾空白', () => {
    expect(suggestReferenceModel('  DEMO-V9 ', CATALOG)).toBe('demo-v4-pro');
  });

  it('平局（含空 id）取目录顺序靠前的；目录为空返回 undefined', () => {
    expect(suggestReferenceModel('', CATALOG)).toBe('demo-flash');
    expect(suggestReferenceModel('other', CATALOG)).toBe('demo-flash');
    expect(suggestReferenceModel('demo-v9', [])).toBeUndefined();
  });
});

describe('normalizeExtraModels / getProviderExtraModels', () => {
  it('顶层不是对象 → 空', () => {
    for (const bad of [null, undefined, 'x', 42, [], [extra()]]) {
      expect(normalizeExtraModels(bad)).toEqual({});
    }
  });

  it('厂商值不是数组 / 坏元素 / 缺 modelId 的条目丢弃；规整后为空的厂商不留键', () => {
    const value = {
      deepseek: [null, 'str', 42, { name: 'no id' }, { modelId: '  ' }, extra({ modelId: 'ok' })],
      zai: {},
      moonshotai: [null],
    };
    expect(normalizeExtraModels(value)).toEqual({ deepseek: [extra({ modelId: 'ok' })] });
  });

  it('字段类型不对按缺省处理；只保留额外模型用得到的字段', () => {
    const [def] = normalizeExtraModels({
      deepseek: [{
        modelId: ' v9 ',
        name: 7,
        reasoning: 'yes',
        image: 'no',
        toolCalling: true,
        contextWindow: 'broken',
        maxTokens: {},
        referenceModelId: 3,
        thinkingFormat: 'deepseek',
      }],
    }).deepseek;
    expect(def).toEqual({ modelId: 'v9', name: 'v9', reasoning: false, referenceModelId: '' });
  });

  it('合法的上限与开关原样保留；非正整数的上限丢弃', () => {
    const [ok, bad] = normalizeExtraModels({
      deepseek: [
        extra({ modelId: 'a', image: false, toolCalling: false, contextWindow: 200_000, maxTokens: 8_000 }),
        extra({ modelId: 'b', contextWindow: -1, maxTokens: 1.5 }),
      ],
    }).deepseek;
    expect(ok).toEqual(extra({ modelId: 'a', image: false, toolCalling: false, contextWindow: 200_000, maxTokens: 8_000 }));
    expect(bad).toEqual(extra({ modelId: 'b' }));
  });

  it('原型同名键只作普通自有键：不改原型、按键取值不落到继承属性', () => {
    const value = JSON.parse('{"__proto__":[{"modelId":"p","referenceModelId":"r"}],"constructor":"broken"}');
    const out = normalizeExtraModels(value);
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect(out.constructor).toBeUndefined();
    expect(getProviderExtraModels({} as BuiltinExtraModels, 'deepseek')).toEqual([]);
    // 普通对象上的继承属性（toString 等）不会被当成厂商列表
    expect(listProviderModels('deepseek', {})).toEqual(getCatalogModels('deepseek'));
  });

  it('同一厂商内重名只留首个', () => {
    const list = normalizeExtraModels({ deepseek: [extra({ name: 'First' }), extra({ name: 'Second' })] }).deepseek;
    expect(list.map((m) => m.name)).toEqual(['First']);
  });

  it('getProviderExtraModels：OAuth 厂商与未知厂商恒为空，API Key 厂商返回规整后的列表', () => {
    const value = {
      'github-copilot': [extra()],
      'openai-codex': [extra()],
      unknown: [extra()],
      deepseek: [null, extra()],
    } as unknown as BuiltinExtraModels;
    expect(getProviderExtraModels(value, 'github-copilot')).toEqual([]);
    expect(getProviderExtraModels(value, 'openai-codex')).toEqual([]);
    expect(getProviderExtraModels(value, 'unknown')).toEqual([]);
    expect(getProviderExtraModels(value, 'deepseek')).toEqual([extra()]);
    expect(getProviderExtraModels(null, 'deepseek')).toEqual([]);
  });
});

describe('listProviderModels', () => {
  // 用 pi-ai 真实目录：deepseek 若被移出目录，相关断言跳过
  const catalog = getCatalogModels('deepseek');
  const ref = catalog[0]?.id;

  it('没有额外模型时就是目录本身', () => {
    expect(listProviderModels('deepseek', undefined)).toEqual(catalog);
    expect(listProviderModels('deepseek', {})).toEqual(catalog);
  });

  it('目录在前、可用的额外模型追加在后；参照已下架的不出现', () => {
    if (!ref) return;
    const models = listProviderModels('deepseek', {
      deepseek: [
        extra({ modelId: 'deepseek-v9', referenceModelId: ref }),
        extra({ modelId: 'deepseek-gone', referenceModelId: '__gone__' }),
      ],
    });
    expect(models.map((m) => m.id)).toEqual([...catalog.map((m) => m.id), 'deepseek-v9']);
  });

  it('与目录重名的额外模型忽略（目录优先）；额外模型之间重名只取首个', () => {
    if (!ref) return;
    const models = listProviderModels('deepseek', {
      deepseek: [
        extra({ modelId: ref, name: 'Shadow', referenceModelId: ref }),
        extra({ modelId: 'deepseek-v9', name: 'First', referenceModelId: ref }),
        extra({ modelId: 'deepseek-v9', name: 'Second', referenceModelId: ref }),
      ],
    });
    expect(models.filter((m) => m.id === ref)).toEqual([catalog[0]]);
    expect(models.filter((m) => m.id === 'deepseek-v9').map((m) => m.name)).toEqual(['First']);
  });

  it('异常数据（非数组 / 坏元素 / 非法上限）不抛错，非法上限退回参照模型的值', () => {
    if (!ref) return;
    expect(listProviderModels('deepseek', { deepseek: {} } as unknown as BuiltinExtraModels)).toEqual(catalog);
    const models = listProviderModels('deepseek', {
      deepseek: [null, { modelId: 'deepseek-v9', referenceModelId: ref, contextWindow: 'broken', maxTokens: {} }],
    } as unknown as BuiltinExtraModels);
    const v9 = models.find((m) => m.id === 'deepseek-v9')!;
    expect(v9.contextWindow).toBe(catalog[0].contextWindow);
    expect(v9.maxTokens).toBe(catalog[0].maxTokens);
  });

  it('OAuth 厂商只有目录，忽略恢复数据里的额外模型', () => {
    const copilot = getCatalogModels('github-copilot');
    if (copilot.length === 0) return;
    const models = listProviderModels('github-copilot', {
      'github-copilot': [extra({ modelId: 'copilot-extra', referenceModelId: copilot[0].id })],
    });
    expect(models).toEqual(copilot);
  });

  it('未知 provider：目录为空 → 空列表', () => {
    expect(listProviderModels('definitely-not-a-provider', { 'definitely-not-a-provider': [extra()] })).toEqual([]);
  });
});
