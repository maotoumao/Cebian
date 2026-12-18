import { describe, it, expect } from 'vitest';
import type { Api, Model, ThinkingLevel } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/compat';
import { applyFetchedSelection, newModelDef, supportsToolCalling, toModel } from '@/lib/providers/custom-models';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import type { CustomModelDef, CustomProviderConfig } from '@/lib/persistence/storage';

const configured: CustomModelDef = {
  modelId: 'gpt-x',
  name: 'gpt-x',
  reasoning: true,
  image: true,
  contextWindow: 200000,
  maxTokens: 4096,
};

describe('applyFetchedSelection', () => {
  const fresh = (modelId: string): CustomModelDef => ({ modelId, name: modelId, reasoning: false, image: false });
  const manual: CustomModelDef = { modelId: 'manual-only', name: 'manual-only', reasoning: true, image: false };

  it('首次获取（列表为空）：只加入勾选的，以默认值补入，顺序跟随远端', () => {
    expect(applyFetchedSelection([], ['a', 'b', 'c'], new Set(['c', 'a']), newModelDef)).toEqual([fresh('a'), fresh('c')]);
  });

  it('首次获取一个都没勾 → 仍为空', () => {
    expect(applyFetchedSelection([], ['a', 'b'], new Set(), newModelDef)).toEqual([]);
  });

  it('勾选的既有模型保留原配置（含「不支持工具调用」）', () => {
    const chatOnly: CustomModelDef = { ...configured, toolCalling: false };
    expect(applyFetchedSelection([chatOnly], ['gpt-x'], new Set(['gpt-x']), newModelDef)).toEqual([chatOnly]);
  });

  it('远端有但没勾的既有模型被移除', () => {
    expect(applyFetchedSelection([configured, fresh('b')], ['gpt-x', 'b'], new Set(['b']), newModelDef)).toEqual([fresh('b')]);
  });

  it('不在远端列表里的手动模型原样保留，哪怕什么都没勾', () => {
    expect(applyFetchedSelection([manual, configured], ['gpt-x'], new Set(), newModelDef)).toEqual([manual]);
  });

  it('既有模型保持原顺序，新模型按远端顺序追加在后', () => {
    expect(
      applyFetchedSelection([fresh('z'), manual, configured], ['new2', 'gpt-x', 'z', 'new1'], new Set(['gpt-x', 'z', 'new1', 'new2']), newModelDef),
    ).toEqual([fresh('z'), manual, configured, fresh('new2'), fresh('new1')]);
  });

  it('新补入的模型由 create 生成（内置厂商额外模型借此带上参照模型）', () => {
    const create = (modelId: string) => ({ ...newModelDef(modelId), referenceModelId: 'ref' });
    expect(applyFetchedSelection([], ['a'], new Set(['a']), create)).toEqual([{ ...fresh('a'), referenceModelId: 'ref' }]);
  });

  it('远端重复 id 只补入一次', () => {
    expect(applyFetchedSelection([], ['a', 'a'], new Set(['a']), newModelDef)).toEqual([fresh('a')]);
  });

  it('勾选集里不在远端列表的 id 被忽略', () => {
    expect(applyFetchedSelection([], ['a'], new Set(['a', 'ghost']), newModelDef)).toEqual([fresh('a')]);
  });
});

describe('toModel', () => {
  const cfg: CustomProviderConfig = { id: 'p', name: 'P', baseUrl: 'https://x/v1', models: [] };
  const m: CustomModelDef = { modelId: 'm', name: 'm', reasoning: false };

  it('默认禁用 developer 角色并用 max_tokens 字段，避免第三方端点不兼容 (#46 #57 #54)', () => {
    const expected = { supportsDeveloperRole: false, maxTokensField: 'max_tokens' };
    expect(toModel(cfg, m).compat).toEqual(expected);
    expect(toModel(cfg, { ...m, reasoning: true }).compat).toEqual(expected);
  });

  it('provider 有 headers → 并入 model.headers', () => {
    expect(toModel({ ...cfg, headers: { 'X-A': '1' } }, m).headers).toEqual({ 'X-A': '1' });
  });

  it('无 headers / 空 headers → model 不带 headers', () => {
    expect(toModel(cfg, m).headers).toBeUndefined();
    expect(toModel({ ...cfg, headers: {} }, m).headers).toBeUndefined();
  });
});

describe('toModel · 思考参数格式 (#66)', () => {
  const cfg: CustomProviderConfig = { id: 'p', name: 'P', baseUrl: 'https://x/v1', models: [] };
  const m: CustomModelDef = { modelId: 'm', name: 'm', reasoning: true };
  const baseCompat = { supportsDeveloperRole: false, maxTokensField: 'max_tokens' };

  it('格式缺省 → 与改动前逐字段一致（无 thinkingLevelMap，compat 只有原两项）', () => {
    // 从属字段即使残留，格式缺省时也一律不生效
    for (const def of [m, { ...m, offReasoningEffort: 'none', supportsReasoningEffort: false }]) {
      const model = toModel(cfg, def);
      expect(model).toEqual({
        id: 'm',
        name: 'm',
        api: 'openai-completions',
        provider: 'custom:p',
        baseUrl: 'https://x/v1',
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 0,
        compat: baseCompat,
      });
      expect('thinkingLevelMap' in model).toBe(false);
    }
  });

  it('推理关闭 → 不注入任何思考配置', () => {
    const model = toModel(cfg, { ...m, reasoning: false, thinkingFormat: 'deepseek', offReasoningEffort: 'none' });
    expect(model.compat).toEqual(baseCompat);
    expect(model.thinkingLevelMap).toBeUndefined();
  });

  it('openai：强制 supportsReasoningEffort，关闭值写进 thinkingLevelMap.off（去首尾空白）', () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'openai', offReasoningEffort: ' none ' });
    expect(model.compat).toEqual({ ...baseCompat, thinkingFormat: 'openai', supportsReasoningEffort: true });
    expect(model.thinkingLevelMap).toEqual({ off: 'none' });
  });

  it('openai：关闭值为空 / 空白 → 不写 thinkingLevelMap', () => {
    for (const offReasoningEffort of [undefined, '', '   ']) {
      const model = toModel(cfg, { ...m, thinkingFormat: 'openai', offReasoningEffort });
      expect(model.compat).toEqual({ ...baseCompat, thinkingFormat: 'openai', supportsReasoningEffort: true });
      expect(model.thinkingLevelMap).toBeUndefined();
    }
  });

  it('deepseek：要求回传 reasoning_content；supportsReasoningEffort 缺省不写、有值照写', () => {
    expect(toModel(cfg, { ...m, thinkingFormat: 'deepseek' }).compat).toEqual({
      ...baseCompat,
      thinkingFormat: 'deepseek',
      requiresReasoningContentOnAssistantMessages: true,
    });
    expect(toModel(cfg, { ...m, thinkingFormat: 'deepseek', supportsReasoningEffort: false }).compat).toEqual({
      ...baseCompat,
      thinkingFormat: 'deepseek',
      requiresReasoningContentOnAssistantMessages: true,
      supportsReasoningEffort: false,
    });
  });

  it('qwen：supportsReasoningEffort 按字段；不写 reasoning_content 要求', () => {
    expect(toModel(cfg, { ...m, thinkingFormat: 'qwen' }).compat).toEqual({ ...baseCompat, thinkingFormat: 'qwen' });
    expect(toModel(cfg, { ...m, thinkingFormat: 'qwen', supportsReasoningEffort: false }).compat).toEqual({
      ...baseCompat,
      thinkingFormat: 'qwen',
      supportsReasoningEffort: false,
    });
  });

  it('字段运行时类型异常（手改 / 异常备份）→ 按缺省处理，不抛错', () => {
    const bad = (patch: Record<string, unknown>) => toModel(cfg, { ...m, ...patch } as CustomModelDef);
    expect(() => bad({ thinkingFormat: 'openai', offReasoningEffort: false })).not.toThrow();
    expect(bad({ thinkingFormat: 'openai', offReasoningEffort: false }).thinkingLevelMap).toBeUndefined();
    expect(bad({ thinkingFormat: 'bogus' }).compat).toEqual(baseCompat);
    expect(bad({ thinkingFormat: 42 }).compat).toEqual(baseCompat);
    expect(bad({ thinkingFormat: 'deepseek', supportsReasoningEffort: 'yes' }).compat).toEqual({
      ...baseCompat,
      thinkingFormat: 'deepseek',
      requiresReasoningContentOnAssistantMessages: true,
    });
  });

  it('qwen-chat-template / openrouter：只写格式，不受从属字段影响', () => {
    for (const thinkingFormat of ['qwen-chat-template', 'openrouter'] as const) {
      const model = toModel(cfg, { ...m, thinkingFormat, offReasoningEffort: 'none', supportsReasoningEffort: false });
      expect(model.compat).toEqual({ ...baseCompat, thinkingFormat });
      expect(model.thinkingLevelMap).toBeUndefined();
    }
  });
});

/**
 * 经 pi-ai 真实的 streamSimple 构造一次请求体：onPayload 抓请求体，fetch 抛错保持离线。
 * 「关闭」与 pi-agent-core 的 Agent 一致，传 reasoning: undefined。
 */
async function capturePayload(model: Model<Api>, level: ThinkingLevel | 'off'): Promise<Record<string, unknown>> {
  const payloads: unknown[] = [];
  const stream = streamSimple(
    model,
    { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
    {
      apiKey: 'test-key',
      reasoning: level === 'off' ? undefined : level,
      onPayload: (payload) => {
        payloads.push(payload);
        return undefined;
      },
      fetch: async () => {
        throw new Error('offline');
      },
    },
  );
  await stream.result();
  expect(payloads).toHaveLength(1);
  return payloads[0] as Record<string, unknown>;
}

describe('toModel · 思考参数格式经 pi-ai 生成的真实请求体 (#66)', () => {
  // 未知 host：自动识别会落到 openai 格式，关闭时什么都不发——这正是 #66 的现象
  const cfg: CustomProviderConfig = { id: 'p', name: 'P', baseUrl: 'https://llm.example.invalid/v1', models: [] };
  const m: CustomModelDef = { modelId: 'm', name: 'm', reasoning: true };
  const thinkingKeys = ['reasoning_effort', 'thinking', 'enable_thinking', 'chat_template_kwargs', 'reasoning'];
  const pickThinking = (payload: Record<string, unknown>) =>
    Object.fromEntries(thinkingKeys.filter((k) => k in payload).map((k) => [k, payload[k]]));

  it('自动：关闭时不含任何思考字段，开启时发 reasoning_effort（与改动前一致）', async () => {
    expect(pickThinking(await capturePayload(toModel(cfg, m), 'off'))).toEqual({});
    expect(pickThinking(await capturePayload(toModel(cfg, m), 'high'))).toEqual({ reasoning_effort: 'high' });
  });

  it('openai + none：关闭发 reasoning_effort:"none"，高档发 "high"', async () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'openai', offReasoningEffort: 'none' });
    expect(pickThinking(await capturePayload(model, 'off'))).toEqual({ reasoning_effort: 'none' });
    expect(pickThinking(await capturePayload(model, 'high'))).toEqual({ reasoning_effort: 'high' });
  });

  it('openai 未填关闭值：关闭时不发', async () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'openai' });
    expect(pickThinking(await capturePayload(model, 'off'))).toEqual({});
  });

  it('deepseek：关闭发 thinking.disabled；开启发 enabled + reasoning_effort，可关掉 reasoning_effort', async () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'deepseek' });
    expect(pickThinking(await capturePayload(model, 'off'))).toEqual({ thinking: { type: 'disabled' } });
    expect(pickThinking(await capturePayload(model, 'high'))).toEqual({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    });
    const noEffort = toModel(cfg, { ...m, thinkingFormat: 'deepseek', supportsReasoningEffort: false });
    expect(pickThinking(await capturePayload(noEffort, 'high'))).toEqual({ thinking: { type: 'enabled' } });
  });

  it('qwen：关闭发 enable_thinking:false；开启发 true + reasoning_effort', async () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'qwen' });
    expect(pickThinking(await capturePayload(model, 'off'))).toEqual({ enable_thinking: false });
    expect(pickThinking(await capturePayload(model, 'high'))).toEqual({ enable_thinking: true, reasoning_effort: 'high' });
    const noEffort = toModel(cfg, { ...m, thinkingFormat: 'qwen', supportsReasoningEffort: false });
    expect(pickThinking(await capturePayload(noEffort, 'high'))).toEqual({ enable_thinking: true });
  });

  it('qwen-chat-template：关闭 / 开启切换 chat_template_kwargs.enable_thinking', async () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'qwen-chat-template' });
    expect(pickThinking(await capturePayload(model, 'off'))).toEqual({
      chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
    });
    expect(pickThinking(await capturePayload(model, 'high'))).toEqual({
      chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
    });
  });

  it('自动检测不发 reasoning_effort 的地址（NVIDIA）：显式 true 能强制发送，缺省 / false 不发', async () => {
    const nvidia: CustomProviderConfig = { ...cfg, baseUrl: 'https://integrate.api.nvidia.com/v1' };
    const pick = async (supportsReasoningEffort?: boolean) =>
      pickThinking(await capturePayload(toModel(nvidia, { ...m, thinkingFormat: 'deepseek', supportsReasoningEffort }), 'high'));
    expect(await pick(true)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
    expect(await pick(undefined)).toEqual({ thinking: { type: 'enabled' } });
    expect(await pick(false)).toEqual({ thinking: { type: 'enabled' } });
  });

  it('openrouter：关闭发 reasoning.effort:"none"，高档发 "high"', async () => {
    const model = toModel(cfg, { ...m, thinkingFormat: 'openrouter' });
    expect(pickThinking(await capturePayload(model, 'off'))).toEqual({ reasoning: { effort: 'none' } });
    expect(pickThinking(await capturePayload(model, 'high'))).toEqual({ reasoning: { effort: 'high' } });
  });
});

describe('supportsToolCalling', () => {
  const cfg: CustomProviderConfig = { id: 'p', name: 'P', baseUrl: 'https://x/v1', models: [] };
  const m: CustomModelDef = { modelId: 'm', name: 'm', reasoning: false };

  it('自定义模型缺省 / 显式开启都支持工具调用', () => {
    expect(supportsToolCalling(toModel(cfg, m))).toBe(true);
    expect(supportsToolCalling(toModel(cfg, { ...m, toolCalling: true }))).toBe(true);
  });

  it('关闭后不支持，且标记在展开复制后仍保留', () => {
    const model = toModel(cfg, { ...m, toolCalling: false });
    expect(supportsToolCalling(model)).toBe(false);
    expect(supportsToolCalling({ ...model })).toBe(false);
  });

  it('内置模型一律支持', () => {
    const builtin = getBuiltinModels('anthropic');
    expect(builtin.length).toBeGreaterThan(0);
    expect(builtin.every(supportsToolCalling)).toBe(true);
  });
});
