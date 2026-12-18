import { describe, it, expect } from 'vitest';
import * as storageModule from '@/lib/persistence/storage';
import * as sessionRestoreModule from '@/lib/persistence/session-restore';
import type { MCPServerConfig, CustomProviderConfig, BuiltinExtraModels, BuiltinExtraModelDef } from '@/lib/persistence/storage';
import type { CustomPageAction, PageActionsConfig } from '@/lib/page-actions/types';
import type { CustomSearchEngine, SearchEnginesConfig } from '@/lib/search/types';
import {
  BACKUP_REGISTRY,
  registeredStorageKeys,
  splitMcpTokens,
  restoreMcpSecrets,
  splitCustomProviderHeaders,
  restoreCustomProviderHeaders,
} from '@/lib/backup/registry';

/** 判断一个导出是否是 WXT storage item（有 `key` 字符串与 `getValue` 方法）。 */
function isStorageItem(v: unknown): v is { key: string } {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { key?: unknown }).key === 'string' &&
    typeof (v as { getValue?: unknown }).getValue === 'function'
  );
}

describe('BACKUP_REGISTRY 覆盖性', () => {
  it('lib/persistence/storage.ts 与 session-restore.ts 导出的每个 storage item 都已在注册表登记', () => {
    const registered = registeredStorageKeys();
    const missing: string[] = [];
    for (const value of [...Object.values(storageModule), ...Object.values(sessionRestoreModule)]) {
      if (isStorageItem(value) && !registered.has(value.key)) {
        missing.push(value.key);
      }
    }
    expect(missing).toEqual([]);
  });

  it('注册表里没有重复的 storage key', () => {
    const keys = BACKUP_REGISTRY.map((e) => e.item.key);
    expect(keys.length).toBe(new Set(keys).size);
  });

  it('混合 item 必须同时声明 splitSecret 与 restoreSecret', () => {
    for (const entry of BACKUP_REGISTRY) {
      const hasSplit = typeof entry.splitSecret === 'function';
      const hasRestoreSecret = typeof entry.restoreSecret === 'function';
      expect(hasSplit).toBe(hasRestoreSecret);
    }
  });

  it('每个 credentials-class item 必须声明 fillMissing（补缺语义不留静默默认）', () => {
    for (const entry of BACKUP_REGISTRY) {
      if (entry.storageClass === 'credentials') {
        expect(typeof entry.fillMissing).toBe('function');
      }
    }
  });
});

describe('mcpServers 密钥拆分 / 恢复', () => {
  const servers: MCPServerConfig[] = [
    {
      id: 'srv-none',
      name: 'No Auth',
      enabled: true,
      transport: { type: 'streamable-http', url: 'https://a.example/mcp' },
      auth: { type: 'none' },
      schemaVersion: 1,
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: 'srv-bearer',
      name: 'Bearer',
      enabled: true,
      transport: { type: 'sse', url: 'https://b.example/sse' },
      auth: { type: 'bearer', token: 'super-secret' },
      schemaVersion: 1,
      createdAt: 3,
      updatedAt: 4,
    },
    {
      id: 'srv-headers',
      name: 'Custom Headers',
      enabled: true,
      transport: {
        type: 'streamable-http',
        url: 'https://c.example/mcp',
        headers: { 'X-Api-Key': 'header-secret', Authorization: 'Bearer abc' },
      },
      auth: { type: 'none' },
      schemaVersion: 1,
      createdAt: 5,
      updatedAt: 6,
    },
  ];

  it('split 把 bearer token 抽到 secret，safe 中清空但保留 bearer 类型', () => {
    const { safe, secret } = splitMcpTokens(servers);

    expect(secret['srv-bearer']).toEqual({ token: 'super-secret' });

    const safeBearer = safe.find((s) => s.id === 'srv-bearer')!;
    expect(safeBearer.auth).toEqual({ type: 'bearer', token: '' });

    const safeNone = safe.find((s) => s.id === 'srv-none')!;
    expect(safeNone.auth).toEqual({ type: 'none' });
  });

  it('split 把自定义 transport.headers 整体抽到 secret，safe 中移除', () => {
    const { safe, secret } = splitMcpTokens(servers);

    expect(secret['srv-headers']).toEqual({
      headers: { 'X-Api-Key': 'header-secret', Authorization: 'Bearer abc' },
    });

    const safeHeaders = safe.find((s) => s.id === 'srv-headers')!;
    expect(safeHeaders.transport.headers).toBeUndefined();
  });

  it('safe 中不残留任何明文密钥（token 或 header）', () => {
    const { safe } = splitMcpTokens(servers);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('header-secret');
    expect(serialized).not.toContain('Bearer abc');
  });

  it('split 不修改入参、返回的对象不与入参共享引用', () => {
    const { safe } = splitMcpTokens(servers);
    // 入参未被修改。
    const bearer = servers.find((s) => s.id === 'srv-bearer')!;
    expect(bearer.auth).toEqual({ type: 'bearer', token: 'super-secret' });
    const headers = servers.find((s) => s.id === 'srv-headers')!;
    expect(headers.transport.headers).toEqual({
      'X-Api-Key': 'header-secret',
      Authorization: 'Bearer abc',
    });
    // 返回对象是新引用。
    expect(safe[0]).not.toBe(servers[0]);
  });

  it('split → restoreSecret(replace) 往返还原出原始配置', () => {
    const { safe, secret } = splitMcpTokens(servers);
    // restoreSecret 作用于本地完整值；这里用 safe（token 空 / 无 headers）模拟
    // 「先恢复 settings safe、再恢复密钥」的两步流程。
    const restored = restoreMcpSecrets(safe, secret, 'replace');
    expect(restored).toEqual(servers);
  });

  it('restoreSecret(merge) 仅补本地缺失的密钥，本地已有则保留', () => {
    const { secret } = splitMcpTokens(servers);
    // 本地 srv-bearer 已有一个有效 token，不应被备份覆盖。
    const local: MCPServerConfig[] = [
      { ...servers[1], auth: { type: 'bearer', token: 'local-live-token' } },
      // srv-headers 本地无 headers，应被补入。
      { ...servers[2], transport: { type: 'streamable-http', url: 'https://c.example/mcp' } },
    ];
    const restored = restoreMcpSecrets(local, secret, 'merge');
    const bearer = restored.find((s) => s.id === 'srv-bearer')!;
    expect(bearer.auth).toEqual({ type: 'bearer', token: 'local-live-token' });
    const headers = restored.find((s) => s.id === 'srv-headers')!;
    expect(headers.transport.headers).toEqual({
      'X-Api-Key': 'header-secret',
      Authorization: 'Bearer abc',
    });
  });

  it('restoreSecret(merge) 本地 headers 为空对象 {} 视为无，仍从备份补入', () => {
    const { secret } = splitMcpTokens(servers);
    const local: MCPServerConfig[] = [
      { ...servers[2], transport: { type: 'streamable-http', url: 'https://c.example/mcp', headers: {} } },
    ];
    const restored = restoreMcpSecrets(local, secret, 'merge');
    expect(restored.find((s) => s.id === 'srv-headers')!.transport.headers).toEqual({
      'X-Api-Key': 'header-secret',
      Authorization: 'Bearer abc',
    });
  });

  it('restoreSecret 不新增本地不存在的 server（secret 不携带完整配置）', () => {
    const { secret } = splitMcpTokens(servers);
    // 本地只有 srv-bearer；secret 里的 srv-headers 不应被凭空变出来。
    const local: MCPServerConfig[] = [
      { ...servers[1], auth: { type: 'bearer', token: '' } },
    ];
    const restored = restoreMcpSecrets(local, secret, 'replace');
    expect(restored).toHaveLength(1);
    expect(restored[0].id).toBe('srv-bearer');
  });

  it('restoreSecret 不修改入参', () => {
    const { safe, secret } = splitMcpTokens(servers);
    const snapshot = JSON.stringify(safe);
    restoreMcpSecrets(safe, secret, 'replace');
    expect(JSON.stringify(safe)).toBe(snapshot);
  });
});

describe('customProviders 密钥拆分 / 恢复', () => {
  const providers: CustomProviderConfig[] = [
    { id: 'p-plain', name: 'Plain', baseUrl: 'https://a.example/v1', models: [] },
    {
      id: 'p-headers',
      name: 'With Headers',
      baseUrl: 'https://b.example/v1',
      models: [],
      headers: { 'X-Api-Key': 'header-secret', Authorization: 'Bearer abc' },
    },
  ];

  it('split 把自定义 headers 整体抽到 secret，safe 中移除', () => {
    const { safe, secret } = splitCustomProviderHeaders(providers);
    expect(secret['p-headers']).toEqual({
      headers: { 'X-Api-Key': 'header-secret', Authorization: 'Bearer abc' },
    });
    expect(safe.find((p) => p.id === 'p-headers')!.headers).toBeUndefined();
    expect(secret['p-plain']).toBeUndefined();
  });

  it('safe 中不残留任何明文 header 密钥', () => {
    const { safe } = splitCustomProviderHeaders(providers);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain('header-secret');
    expect(serialized).not.toContain('Bearer abc');
  });

  it('split 不修改入参、返回新引用', () => {
    const { safe } = splitCustomProviderHeaders(providers);
    expect(providers.find((p) => p.id === 'p-headers')!.headers).toEqual({
      'X-Api-Key': 'header-secret',
      Authorization: 'Bearer abc',
    });
    expect(safe[0]).not.toBe(providers[0]);
  });

  it('split → restoreSecret(replace) 往返还原', () => {
    const { safe, secret } = splitCustomProviderHeaders(providers);
    const restored = restoreCustomProviderHeaders(safe, secret, 'replace');
    expect(restored).toEqual(providers);
  });

  it('restoreSecret(merge) 仅补本地缺失的 headers，本地已有则保留', () => {
    const { secret } = splitCustomProviderHeaders(providers);
    const local: CustomProviderConfig[] = [
      { ...providers[1], headers: { 'X-Local': 'keep' } },
    ];
    const restored = restoreCustomProviderHeaders(local, secret, 'merge');
    expect(restored.find((p) => p.id === 'p-headers')!.headers).toEqual({ 'X-Local': 'keep' });
  });

  it('restoreSecret 不新增本地不存在的 provider', () => {
    const { secret } = splitCustomProviderHeaders(providers);
    const local: CustomProviderConfig[] = [{ ...providers[0] }];
    const restored = restoreCustomProviderHeaders(local, secret, 'replace');
    expect(restored).toHaveLength(1);
    expect(restored[0].id).toBe('p-plain');
  });
});

describe('builtinExtraModels 合并补缺', () => {
  const fillMissing = BACKUP_REGISTRY.find(
    (e) => e.item.key === 'local:builtinExtraModels',
  )!.fillMissing! as (local: BuiltinExtraModels, backup: BuiltinExtraModels) => BuiltinExtraModels;

  const model = (modelId: string, referenceModelId = 'ref'): BuiltinExtraModelDef => ({
    modelId,
    name: modelId,
    reasoning: false,
    referenceModelId,
  });

  it('登记为 settings 类', () => {
    const entry = BACKUP_REGISTRY.find((e) => e.item.key === 'local:builtinExtraModels')!;
    expect(entry.storageClass).toBe('settings');
  });

  it('同一厂商逐 modelId 补缺：本地保留本地配置，备份里本地没有的模型补入', () => {
    const merged = fillMissing(
      { deepseek: [model('deepseek-v9', 'local-ref')] },
      { deepseek: [model('deepseek-v9', 'backup-ref'), model('deepseek-v10')] },
    );
    expect(merged.deepseek.map((m) => m.modelId)).toEqual(['deepseek-v9', 'deepseek-v10']);
    expect(merged.deepseek[0].referenceModelId).toBe('local-ref');
  });

  it('不同厂商互不影响：本地没有的厂商整组补入，本地独有的厂商保留', () => {
    const merged = fillMissing(
      { zai: [model('glm-9')] },
      { deepseek: [model('deepseek-v9')] },
    );
    expect(Object.keys(merged).sort()).toEqual(['deepseek', 'zai']);
    expect(merged.zai.map((m) => m.modelId)).toEqual(['glm-9']);
    expect(merged.deepseek.map((m) => m.modelId)).toEqual(['deepseek-v9']);
  });

  it('备份内重复 id 只取首个；备份里的非数组值忽略；不改入参', () => {
    const local: BuiltinExtraModels = { deepseek: [model('a')] };
    const merged = fillMissing(local, {
      deepseek: [model('b'), model('b', 'dup')],
      zai: 'broken' as unknown as BuiltinExtraModelDef[],
    });
    expect(merged.deepseek.map((m) => m.referenceModelId)).toEqual(['ref', 'ref']);
    // 规整后为空的厂商不写键
    expect('zai' in merged).toBe(false);
    expect(local.deepseek).toHaveLength(1);
  });

  it('异常数据不让合并中断：备份为 null / 非对象、元素为 null、本地已是非数组', () => {
    const local: BuiltinExtraModels = { deepseek: [model('a')] };
    expect(fillMissing(local, null as unknown as BuiltinExtraModels)).toEqual(local);
    expect(fillMissing(local, 'broken' as unknown as BuiltinExtraModels)).toEqual(local);
    expect(fillMissing(local, { deepseek: [null, model('b')] } as unknown as BuiltinExtraModels).deepseek.map((m) => m.modelId))
      .toEqual(['a', 'b']);
    const brokenLocal = { deepseek: 'oops', zai: [null] } as unknown as BuiltinExtraModels;
    const merged = fillMissing(brokenLocal, { deepseek: [model('b')] });
    expect(merged).toEqual({ deepseek: [model('b')] });
    expect(fillMissing(null as unknown as BuiltinExtraModels, { deepseek: [model('b')] })).toEqual({ deepseek: [model('b')] });
  });

  it('原型同名键（constructor / __proto__ / toString）按普通键合并，不取继承属性、不改原型', () => {
    const backup = JSON.parse(
      '{"constructor":[{"modelId":"x","referenceModelId":"r"}],"__proto__":[{"modelId":"y","referenceModelId":"r"}],"toString":[{"modelId":"z","referenceModelId":"r"}]}',
    ) as BuiltinExtraModels;
    const ids = (value: BuiltinExtraModels, key: string) => value[key].map((m) => m.modelId);
    const merged = fillMissing({}, backup);
    expect(Object.keys(merged).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(ids(merged, 'constructor')).toEqual(['x']);
    expect(ids(merged, '__proto__')).toEqual(['y']);
    expect(ids(merged, 'toString')).toEqual(['z']);
    expect(({} as Record<string, unknown>).y).toBeUndefined();
    // 本地也带同名键：按 modelId 补缺
    const again = fillMissing(merged, JSON.parse('{"constructor":[{"modelId":"x2","referenceModelId":"r"}]}'));
    expect(ids(again, 'constructor')).toEqual(['x', 'x2']);
  });

  it('两侧都为空 → 空对象，不写任何厂商键', () => {
    expect(fillMissing({}, { deepseek: [] })).toEqual({});
  });
});

describe('pageActionsConfig 合并补缺', () => {
  /** 从注册表里取该 item 的 fillMissing（合并恢复的语义就写在注册表上）。 */
  const fillMissing = BACKUP_REGISTRY.find(
    (e) => e.item.key === 'local:pageActionsConfig',
  )!.fillMissing! as (local: PageActionsConfig, backup: PageActionsConfig) => PageActionsConfig;

  const custom = (id: string, label: string): CustomPageAction => ({
    id,
    label,
    systemPrompt: 'p',
  });

  it('自定义动作按 id 只增不减：本地保留，备份里本地没有的补入', () => {
    const merged = fillMissing(
      { builtin: {}, custom: [custom('custom-aaaaaaaa', 'local')] },
      {
        builtin: {},
        custom: [custom('custom-aaaaaaaa', 'backup'), custom('custom-bbbbbbbb', 'added')],
      },
    );
    expect(merged.custom.map((a) => a.id)).toEqual(['custom-aaaaaaaa', 'custom-bbbbbbbb']);
    // 同 id 保留本地版本，不被备份覆盖。
    expect(merged.custom[0].label).toBe('local');
  });

  it('内置覆盖层逐 id 补缺：本地改过的保留，本地没碰过的从备份补入', () => {
    const merged = fillMissing(
      { builtin: { explain: { enabled: false } }, custom: [] },
      { builtin: { explain: { enabled: true }, translate: { label: 'T' } }, custom: [] },
    );
    expect(merged.builtin.explain).toEqual({ enabled: false });
    expect(merged.builtin.translate).toEqual({ label: 'T' });
  });

  it('本地没排过序 → 采用备份的 order（不丢顺序）', () => {
    const merged = fillMissing(
      { builtin: {}, custom: [] },
      { builtin: {}, custom: [], order: ['translate', 'explain'] },
    );
    expect(merged.order).toEqual(['translate', 'explain']);
  });

  it('本地已排过序 → 保留本地 order', () => {
    const merged = fillMissing(
      { builtin: {}, custom: [], order: ['summarize'] },
      { builtin: {}, custom: [], order: ['translate', 'explain'] },
    );
    expect(merged.order).toEqual(['summarize']);
  });

  it('两侧都没有 order → 结果不带 order 字段（由生效列表按缺省规则兜底）', () => {
    const merged = fillMissing({ builtin: {}, custom: [] }, { builtin: {}, custom: [] });
    expect(merged.order).toBeUndefined();
  });

  it('order 数组是复制的，改动结果不影响入参', () => {
    const backup: PageActionsConfig = { builtin: {}, custom: [], order: ['explain'] };
    const merged = fillMissing({ builtin: {}, custom: [] }, backup);
    merged.order!.push('translate');
    expect(backup.order).toEqual(['explain']);
  });
});

describe('searchEnginesConfig 合并补缺', () => {
  const fillMissing = BACKUP_REGISTRY.find(
    (e) => e.item.key === 'local:searchEnginesConfig',
  )!.fillMissing! as (local: SearchEnginesConfig, backup: SearchEnginesConfig) => SearchEnginesConfig;

  const custom = (id: string, name: string): CustomSearchEngine => ({
    id,
    name,
    urlTemplate: 'https://example.com/?q={query}',
    extract: 'function extract() { return { status: "ok", results: [] }; }',
  });

  it('自定义引擎按 id 只增不减：本地保留，备份里本地没有的补入', () => {
    const merged = fillMissing(
      { builtin: {}, custom: [custom('custom-aaaaaaaa', 'local')] },
      { builtin: {}, custom: [custom('custom-aaaaaaaa', 'backup'), custom('custom-bbbbbbbb', 'added')] },
    );
    expect(merged.custom.map((e) => e.id)).toEqual(['custom-aaaaaaaa', 'custom-bbbbbbbb']);
    expect(merged.custom[0].name).toBe('local');
  });

  it('内置覆盖层逐 id 补缺：本地改过的保留，本地没碰过的从备份补入', () => {
    const merged = fillMissing(
      { builtin: { bing: { enabled: false } }, custom: [] },
      { builtin: { bing: { enabled: true }, google: { when: 'x' } }, custom: [] },
    );
    expect(merged.builtin.bing).toEqual({ enabled: false });
    expect(merged.builtin.google).toEqual({ when: 'x' });
  });

  it('order 本地优先，本地没排过才采用备份的', () => {
    expect(
      fillMissing({ builtin: {}, custom: [] }, { builtin: {}, custom: [], order: ['google', 'bing'] }).order,
    ).toEqual(['google', 'bing']);
    expect(
      fillMissing({ builtin: {}, custom: [], order: ['baidu'] }, { builtin: {}, custom: [], order: ['google'] }).order,
    ).toEqual(['baidu']);
    expect(fillMissing({ builtin: {}, custom: [] }, { builtin: {}, custom: [] }).order).toBeUndefined();
  });
});
