import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { getSkillGrant, getSkillRevocationStamp } from '@/lib/ai-config/skill-grants';
import { clearSkillGrants, setSkillGrant } from '@/lib/ai-config/skill-grants-manager';

/** 原始授权表（含失效授权）。 */
async function rawGrants(): Promise<Record<string, unknown>> {
  return ((await chrome.storage.local.get('skillGrants')).skillGrants as Record<string, unknown>) ?? {};
}

describe('skill grants manager — 撤权', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('只撤销指定技能', async () => {
    await setSkillGrant('a', ['vfs.data']);
    await setSkillGrant('b', ['vfs.data']);
    await setSkillGrant('c', ['vfs.data']);
    await clearSkillGrants(['a', 'c', 'missing']);
    expect(Object.keys(await rawGrants())).toEqual(['b']);
  });

  it('并发的授权与撤权按调用顺序串行，撤权不会被写回', async () => {
    await setSkillGrant('a', ['vfs.data']);
    await Promise.all([clearSkillGrants(['a']), setSkillGrant('b', ['vfs.data'])]);
    expect(Object.keys(await rawGrants())).toEqual(['b']);
  });

  it("'all' 清空全部", async () => {
    await setSkillGrant('a', ['vfs.data']);
    await clearSkillGrants('all');
    expect(await rawGrants()).toEqual({});
  });
});

describe('skill grants manager — 按技能的撤权计数', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('撤销某技能（即使没有授权）只让它自己的计数 +1；整体撤权让 all +1', async () => {
    await clearSkillGrants(['a']);
    await clearSkillGrants(['a', 'b']);
    expect(await getSkillRevocationStamp('a')).toEqual({ all: 0, skill: 2 });
    expect(await getSkillRevocationStamp('b')).toEqual({ all: 0, skill: 1 });
    expect(await getSkillRevocationStamp('c')).toEqual({ all: 0, skill: 0 });
    await clearSkillGrants('all');
    expect(await getSkillRevocationStamp('c')).toEqual({ all: 1, skill: 0 });
  });

  it('不合法的技能名只删授权、不计数；与原型属性同名的合法技能名按自有属性计数', async () => {
    await clearSkillGrants(['__proto__', 'Bad Name', 'constructor']);
    const raw = (await chrome.storage.local.get('skillGrantRevocations')).skillGrantRevocations as {
      skills: Record<string, number>;
    };
    expect(Object.keys(raw.skills)).toEqual(['constructor']);
    expect(await getSkillRevocationStamp('constructor')).toEqual({ all: 0, skill: 1 });
    expect(await getSkillRevocationStamp('toString')).toEqual({ all: 0, skill: 0 });
  });

  it('请求发起后该技能被撤过权 → setSkillGrant 不写入并返回 false', async () => {
    const observed = await getSkillRevocationStamp('demo');
    await clearSkillGrants(['demo']);
    expect(await setSkillGrant('demo', ['vfs.data'], { observed })).toBe(false);
    expect(await getSkillGrant('demo')).toBeUndefined();
  });

  it('请求发起后发生整体撤权 → 不写入', async () => {
    const observed = await getSkillRevocationStamp('demo');
    await clearSkillGrants('all');
    expect(await setSkillGrant('demo', ['vfs.data'], { observed })).toBe(false);
  });

  it('期间撤销的是别的技能 → 正常写入', async () => {
    const observed = await getSkillRevocationStamp('demo');
    await clearSkillGrants(['other']);
    expect(await setSkillGrant('demo', ['vfs.data'], { observed })).toBe(true);
    expect(await getSkillGrant('demo')).toBeDefined();
  });
});
