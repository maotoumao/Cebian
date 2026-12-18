import { describe, it, expect } from 'vitest';
import { getBuiltinModels, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import type { Api, Model } from '@earendil-works/pi-ai';
import { listUsableModelGroups, hasUsableModel, isUsableModel, pickUsableModel } from '@/lib/providers/usable-models';
import { customProviderKey } from '@/lib/providers/custom-models';
import { resolveModel } from '@/lib/providers/resolve-model';
import type {
  ProviderCredentials,
  CustomProviderConfig,
  BuiltinExtraModels,
} from '@/lib/persistence/storage';

const NO_CREDS: ProviderCredentials = {};
const NO_CUSTOM: CustomProviderConfig[] = [];
const NO_EXTRAS: BuiltinExtraModels = {};

/** pi-ai 目录里有模型的内置 provider；目录为空则返回 undefined，让相关用例跳过断言。 */
function builtinWithModels(provider: BuiltinProvider): boolean {
  try {
    return (getBuiltinModels(provider) as Model<Api>[]).length > 0;
  } catch {
    return false;
  }
}

const customConfig: CustomProviderConfig = {
  id: 'acme',
  name: 'Acme',
  baseUrl: 'https://acme.example/v1',
  models: [{ modelId: 'acme-fast', name: 'Acme Fast', reasoning: false }],
};

describe('listUsableModelGroups / hasUsableModel', () => {
  it('无凭据无自定义 → 空 / false', () => {
    expect(listUsableModelGroups(NO_CREDS, NO_CUSTOM, NO_EXTRAS)).toEqual([]);
    expect(hasUsableModel(NO_CREDS, NO_CUSTOM, NO_EXTRAS)).toBe(false);
  });

  it('自定义 provider 恒可见（即便没 API key 凭据）', () => {
    const groups = listUsableModelGroups(NO_CREDS, [customConfig], NO_EXTRAS);
    expect(groups).toHaveLength(1);
    expect(groups[0].provider).toBe(customProviderKey('acme'));
    expect(groups[0].models.map((m) => m.id)).toContain('acme-fast');
    expect(hasUsableModel(NO_CREDS, [customConfig], NO_EXTRAS)).toBe(true);
  });

  it('内置 apiKey provider：填了 key 就可选，无视 verified', () => {
    if (!builtinWithModels('openai')) return;
    const creds: ProviderCredentials = {
      openai: { authType: 'apiKey', apiKey: 'sk-x', verified: false },
    };
    expect(hasUsableModel(creds, NO_CUSTOM, NO_EXTRAS)).toBe(true);
  });

  it('内置 apiKey provider：空 key → 不可选', () => {
    const creds: ProviderCredentials = {
      openai: { authType: 'apiKey', apiKey: '', verified: true },
    };
    expect(hasUsableModel(creds, NO_CUSTOM, NO_EXTRAS)).toBe(false);
  });

  it('内置 oauth provider：未 verified → 不可选；verified → 可选', () => {
    if (!builtinWithModels('github-copilot')) return;
    const unverified: ProviderCredentials = {
      'github-copilot': { authType: 'oauth', accessToken: 't', verified: false },
    };
    expect(hasUsableModel(unverified, NO_CUSTOM, NO_EXTRAS)).toBe(false);

    const verified: ProviderCredentials = {
      'github-copilot': { authType: 'oauth', accessToken: 't', verified: true },
    };
    expect(hasUsableModel(verified, NO_CUSTOM, NO_EXTRAS)).toBe(true);
  });
});

describe('isUsableModel', () => {
  const customKey = customProviderKey('acme');

  it('自定义 provider 里存在的模型 → true；不在列表里的 modelId → false', () => {
    expect(isUsableModel({ provider: customKey, modelId: 'acme-fast' }, NO_CREDS, [customConfig], NO_EXTRAS)).toBe(true);
    expect(isUsableModel({ provider: customKey, modelId: 'acme-gone' }, NO_CREDS, [customConfig], NO_EXTRAS)).toBe(false);
  });

  it('自定义 provider 整个被删 → false', () => {
    expect(isUsableModel({ provider: customKey, modelId: 'acme-fast' }, NO_CREDS, NO_CUSTOM, NO_EXTRAS)).toBe(false);
  });

  it('内置 provider：模型仍在目录里且有凭据 → true；modelId 已下架 → false', () => {
    if (!builtinWithModels('openai')) return;
    const creds: ProviderCredentials = {
      openai: { authType: 'apiKey', apiKey: 'sk-x', verified: true },
    };
    const existing = (getBuiltinModels('openai') as Model<Api>[])[0].id;
    expect(isUsableModel({ provider: 'openai', modelId: existing }, creds, NO_CUSTOM, NO_EXTRAS)).toBe(true);
    expect(isUsableModel({ provider: 'openai', modelId: 'gpt-does-not-exist' }, creds, NO_CUSTOM, NO_EXTRAS)).toBe(false);
  });

  // 这条是本判据存在的理由：凭据被删后 resolveModel 依然解析得出，若拿它当门禁就会
  // 放行一个必然失败的请求（issue #62）。
  it('凭据被移除后：resolveModel 仍解析得出，isUsableModel 判 false', () => {
    if (!builtinWithModels('openai')) return;
    const existing = (getBuiltinModels('openai') as Model<Api>[])[0].id;
    const identity = { provider: 'openai', modelId: existing };
    expect(resolveModel(identity, NO_CREDS, NO_CUSTOM, NO_EXTRAS)).not.toBeNull();
    expect(isUsableModel(identity, NO_CREDS, NO_CUSTOM, NO_EXTRAS)).toBe(false);
  });

  it('未知 provider → false', () => {
    expect(isUsableModel({ provider: 'nope', modelId: 'x' }, NO_CREDS, NO_CUSTOM, NO_EXTRAS)).toBe(false);
  });
});

describe('额外模型（#68）', () => {
  const extras = (referenceModelId: string): BuiltinExtraModels => ({
    openai: [{ modelId: 'gpt-extra', name: 'GPT Extra', reasoning: false, referenceModelId }],
  });
  const creds: ProviderCredentials = {
    openai: { authType: 'apiKey', apiKey: 'sk-x', verified: false },
  };

  it('有凭据 + 参照可用 → 出现在该厂商分组末尾，isUsableModel 为 true', () => {
    if (!builtinWithModels('openai')) return;
    const ref = (getBuiltinModels('openai') as Model<Api>[])[0].id;
    const group = listUsableModelGroups(creds, NO_CUSTOM, extras(ref)).find((g) => g.provider === 'openai');
    expect(group!.models.at(-1)!.id).toBe('gpt-extra');
    expect(isUsableModel({ provider: 'openai', modelId: 'gpt-extra' }, creds, NO_CUSTOM, extras(ref))).toBe(true);
  });

  it('参照模型已下架 → 不可选', () => {
    if (!builtinWithModels('openai')) return;
    expect(isUsableModel({ provider: 'openai', modelId: 'gpt-extra' }, creds, NO_CUSTOM, extras('__gone__'))).toBe(false);
  });

  it('厂商没有凭据 → 额外模型同样不可选，也不让 hasUsableModel 变 true', () => {
    if (!builtinWithModels('openai')) return;
    const ref = (getBuiltinModels('openai') as Model<Api>[])[0].id;
    expect(isUsableModel({ provider: 'openai', modelId: 'gpt-extra' }, NO_CREDS, NO_CUSTOM, extras(ref))).toBe(false);
    expect(hasUsableModel(NO_CREDS, NO_CUSTOM, extras(ref))).toBe(false);
  });
});

describe('pickUsableModel（#111 多层回落）', () => {
  const customKey = customProviderKey('acme');
  const config: CustomProviderConfig = {
    ...customConfig,
    models: [
      { modelId: 'acme-fast', name: 'Acme Fast', reasoning: false },
      { modelId: 'acme-think', name: 'Acme Think', reasoning: true },
    ],
  };
  const fast = { provider: customKey, modelId: 'acme-fast' };
  const think = { provider: customKey, modelId: 'acme-think' };
  const gone = { provider: customKey, modelId: 'acme-gone' };

  it('取第一个可用候选，并解析出对应的运行时 Model', () => {
    const picked = pickUsableModel([think, fast], NO_CREDS, [config], NO_EXTRAS);
    expect(picked?.identity).toBe(think);
    expect(picked?.model.id).toBe('acme-think');
    expect(picked?.model.reasoning).toBe(true);
  });

  it('跳过空位与不可用的候选（模型已删 / 凭据被移除）', () => {
    expect(pickUsableModel([undefined, gone, null, fast], NO_CREDS, [config], NO_EXTRAS)?.identity).toBe(fast);
    // 内置 provider 无凭据：resolveModel 解析得出，但不可用 → 也要跳过
    expect(builtinWithModels('openai')).toBe(true);
    const openaiModel = (getBuiltinModels('openai') as Model<Api>[])[0];
    const builtin = { provider: 'openai', modelId: openaiModel.id };
    expect(resolveModel(builtin, NO_CREDS, NO_CUSTOM, NO_EXTRAS)).not.toBeNull();
    expect(pickUsableModel([builtin, fast], NO_CREDS, [config], NO_EXTRAS)?.identity).toBe(fast);
  });

  it('全部不可用 / 没有候选 → null', () => {
    expect(pickUsableModel([gone, undefined], NO_CREDS, [config], NO_EXTRAS)).toBeNull();
    expect(pickUsableModel([], NO_CREDS, [config], NO_EXTRAS)).toBeNull();
  });
});
