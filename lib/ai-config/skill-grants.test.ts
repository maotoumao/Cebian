import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { getSkillGrant, getSkillRevocationStamp } from '@/lib/ai-config/skill-grants';
import { setSkillGrant } from '@/lib/ai-config/skill-grants-manager';
import { PERMISSION_VOCABULARY_VERSION } from '@/lib/tools/permissions';

/** 原始授权表（含失效授权）。 */
async function rawGrants(): Promise<Record<string, unknown>> {
  return ((await chrome.storage.local.get('skillGrants')).skillGrants as Record<string, unknown>) ?? {};
}

/** 直接写入一条旧版本格式的授权（无 vocabularyVersion 字段）。 */
async function seedLegacyGrant(skill: string, permissions: string[]): Promise<void> {
  await chrome.storage.local.set({
    skillGrants: { [skill]: { granted: 'always', permissions, grantedAt: 1 } },
  });
}

describe('skill grants — 词汇版本校验', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('新写入的授权带当前词汇版本，并能读回', async () => {
    await setSkillGrant('demo', ['vfs.data', 'vfs.write']);
    const grant = await getSkillGrant('demo');
    expect(grant?.vocabularyVersion).toBe(PERMISSION_VOCABULARY_VERSION);
    expect(grant?.permissions).toEqual(['vfs.data', 'vfs.write']);
  });

  it('无版本号且含 vfs.data 的旧授权被拒（当时 vfs.data 还是未知 token）', async () => {
    await seedLegacyGrant('demo', ['vfs.data']);
    expect(await getSkillGrant('demo')).toBeUndefined();
    // 原始数据保留，只是不再生效
    expect((await rawGrants()).demo).toBeDefined();
  });

  it('无版本号但不含新 token 的旧授权照旧生效', async () => {
    await seedLegacyGrant('demo', ['vfs.write', 'chrome.tabs', 'totally.unknown']);
    expect((await getSkillGrant('demo'))?.permissions).toEqual(['vfs.write', 'chrome.tabs', 'totally.unknown']);
  });

  it('继承属性名不被当成授权', async () => {
    expect(await getSkillGrant('constructor')).toBeUndefined();
    expect(await getSkillGrant('__proto__')).toBeUndefined();
  });
});

describe('skill grants — 撤权计数快照', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('未写过计数时按 0 处理', async () => {
    expect(await getSkillRevocationStamp('demo')).toEqual({ all: 0, skill: 0 });
  });

  it('畸形的计数数据按 0 处理；继承属性名不被当成计数', async () => {
    await chrome.storage.local.set({ skillGrantRevocations: { all: 'x', skills: { demo: 'y', ok: 2 } } });
    expect(await getSkillRevocationStamp('demo')).toEqual({ all: 0, skill: 0 });
    expect(await getSkillRevocationStamp('ok')).toEqual({ all: 0, skill: 2 });
    expect(await getSkillRevocationStamp('constructor')).toEqual({ all: 0, skill: 0 });
  });
});
