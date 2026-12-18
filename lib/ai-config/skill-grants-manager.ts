// 技能授权的写入方（后台专用）。
//
// 授权表与撤权计数都是整体读改写的。所有写入集中在后台这一个上下文，并串成一条链，
// 避免「撤权读 → 授权读 → 撤权写 → 授权写」把刚撤掉的授权写回、或把撤权计数写回旧值。
// 页面侧需要撤权时经 `skill-grants-channel.ts` 发消息，由后台响应器调用这里的函数。

import { PERMISSION_VOCABULARY_VERSION } from '@/lib/tools/permissions';
import { validateSkillName } from './skill-validator';
import {
  GRANTS_KEY,
  REVOCATIONS_KEY,
  readGrantStore,
  stampOf,
  type GrantStore,
  type RevocationStamp,
} from './skill-grants';

let writeChain: Promise<unknown> = Promise.resolve();

/** 串行执行一次读改写。`mutate` 原地修改 store，返回 true 才写回。 */
function mutateGrantStore(mutate: (store: GrantStore) => boolean): Promise<void> {
  const run = writeChain.then(async () => {
    const store = await readGrantStore();
    if (mutate(store)) {
      await chrome.storage.local.set({ [GRANTS_KEY]: store.grants, [REVOCATIONS_KEY]: store.revocations });
    }
  });
  writeChain = run.catch(() => {});
  return run;
}

/**
 * 持久化某个技能的「始终允许」授权。
 *
 * 传入 `observed`（授权请求发起时的 `getSkillRevocationStamp(skillName)`）时，若这个技能
 * 期间被撤过权（或发生过整体撤权）则不写入并返回 false——那次请求展示的技能可能已被删除
 * 或替换。
 */
async function setSkillGrant(
  skillName: string,
  permissions: string[],
  options: { observed?: RevocationStamp } = {},
): Promise<boolean> {
  let persisted = false;
  await mutateGrantStore((store) => {
    const { observed } = options;
    if (observed) {
      const now = stampOf(store.revocations, skillName);
      if (now.all !== observed.all || now.skill !== observed.skill) return false;
    }
    store.grants[skillName] = {
      granted: 'always',
      permissions,
      grantedAt: Date.now(),
      vocabularyVersion: PERMISSION_VOCABULARY_VERSION,
    };
    persisted = true;
    return true;
  });
  return persisted;
}

/** 撤销多个技能的授权（技能被删除 / 移走 / 被导入或备份内容替换），并给这些技能的撤权
 *  计数 +1。没有对应授权的名字照样计数；不合法的技能名只删授权、不计数（它们不可能被
 *  run_skill 运行）。 */
async function clearNamedGrants(skillNames: Iterable<string>): Promise<void> {
  const names = [...skillNames];
  if (names.length === 0) return;
  await mutateGrantStore((store) => {
    const { grants, revocations } = store;
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(grants, name)) delete grants[name];
      if (!validateSkillName(name).valid) continue;
      revocations.skills[name] = (revocations.skills[name] ?? 0) + 1;
    }
    return true;
  });
}

/** 撤销全部技能授权（整个技能目录被清空 / 替换时），整体撤权计数 +1。 */
async function clearAllGrants(): Promise<void> {
  await mutateGrantStore((store) => {
    store.grants = {};
    store.revocations.all += 1;
    return true;
  });
}

/** 撤权入口（后台）：`'all'` 整体撤权，否则撤销列出的技能。后台删技能监听与页面经
 *  `skill-grants-channel` 发来的撤权请求都走这里。 */
async function clearSkillGrants(target: string[] | 'all'): Promise<void> {
  if (target === 'all') await clearAllGrants();
  else await clearNamedGrants(target);
}

export { setSkillGrant, clearSkillGrants };
