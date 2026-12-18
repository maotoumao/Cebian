/**
 * 技能授权：用户在技能脚本首次申请权限时选择「始终允许」后保存的决定。
 *
 * 存在 `chrome.storage.local[GRANTS_KEY]`，key 与形状保持不变，兼容已有安装。
 *
 * 本文件是共享层：存储格式、只读查询、以及撤权 IPC 的 wire 契约，任何上下文都可导入。
 * **写入只在后台进行**（`skill-grants-manager.ts` 串行执行），页面侧撤权经
 * `skill-grants-channel.ts` 请求后台代办——授权表是整体读改写的，多个上下文各自写会
 * 互相覆盖（撤掉的授权复活、撤权计数回退）。
 */

import { permissionIntroducedIn } from '@/lib/tools/permissions';

const GRANTS_KEY = 'skillGrants';

/**
 * 撤权计数：标记「某个技能的身份可能变了」（被删除 / 移走 / 被导入或备份内容替换）。
 * - `skills[name]`：该技能每被撤权一次 +1；
 * - `all`：整体撤权（技能根被清空 / 替换）一次 +1。
 *
 * 授权卡片弹出时记下该技能的 `RevocationStamp`，用户点「始终允许」落盘前若已变化，说明
 * 卡片展示的技能可能已不是现在这个——放弃持久化。按技能计数，撤销别的技能不会让这次
 * 请求降级。存为独立 key，缺省按 0。
 */
const REVOCATIONS_KEY = 'skillGrantRevocations';

interface SkillPermissionGrant {
  granted: 'always';
  permissions: string[];
  grantedAt: number;
  /** 写入授权时的权限词汇版本（`PERMISSION_VOCABULARY_VERSION`）。版本化之前写入的
   *  旧授权没有此字段，按 0 处理。 */
  vocabularyVersion?: number;
}

type SkillGrants = Record<string, SkillPermissionGrant>;

interface RevocationCounters {
  all: number;
  skills: Record<string, number>;
}

/** 某个技能在某一时刻的撤权计数快照，两项都没变才算「期间没被撤权」。 */
interface RevocationStamp {
  all: number;
  skill: number;
}

interface GrantStore {
  grants: SkillGrants;
  revocations: RevocationCounters;
}

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

function readCounters(raw: unknown): RevocationCounters {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<RevocationCounters>;
  // 用无原型对象承接，技能名不会撞上 Object.prototype 上的属性。
  const skills: Record<string, number> = Object.create(null);
  if (value.skills && typeof value.skills === 'object') {
    for (const [name, count] of Object.entries(value.skills)) {
      if (typeof count === 'number') skills[name] = count;
    }
  }
  return { all: typeof value.all === 'number' ? value.all : 0, skills };
}

/** 读取完整存储（含失效授权）。授权判定请用 `getSkillGrant`。 */
async function readGrantStore(): Promise<GrantStore> {
  const result = await chrome.storage.local.get([GRANTS_KEY, REVOCATIONS_KEY]);
  return {
    grants: (result[GRANTS_KEY] as SkillGrants) ?? {},
    revocations: readCounters(result[REVOCATIONS_KEY]),
  };
}

/** 从计数里取某个技能的快照。 */
function stampOf(counters: RevocationCounters, skillName: string): RevocationStamp {
  return { all: counters.all, skill: hasOwn(counters.skills, skillName) ? counters.skills[skillName] : 0 };
}

/**
 * 授权里的每个 token 在写入时是否都已有含义。旧版本对未知 token 不报错，用户
 * 「始终允许」时会原样存下；之后该 token 成为真实能力（如 `vfs.data`），旧授权
 * 不得在用户没看过对应说明的情况下自动生效——作废，让用户重新确认。
 */
function isGrantCurrent(grant: SkillPermissionGrant): boolean {
  const version = typeof grant.vocabularyVersion === 'number' ? grant.vocabularyVersion : 0;
  return grant.permissions.every((p) => permissionIntroducedIn(p) <= version);
}

/** 读取某个技能当前生效的授权；未授权，或授权写入时还不认识其中某个 token（见
 *  `isGrantCurrent`）时返回 `undefined`。 */
async function getSkillGrant(skillName: string): Promise<SkillPermissionGrant | undefined> {
  const { grants } = await readGrantStore();
  if (!hasOwn(grants, skillName)) return undefined;
  const grant = grants[skillName];
  if (!grant || !Array.isArray(grant.permissions) || !isGrantCurrent(grant)) return undefined;
  return grant;
}

/** 某个技能当前的撤权计数快照。授权请求发起时记下，落盘时交给 `setSkillGrant` 比对。 */
async function getSkillRevocationStamp(skillName: string): Promise<RevocationStamp> {
  return stampOf((await readGrantStore()).revocations, skillName);
}

/**
 * Order-insensitive equality check for permission lists. Used to detect
 * when a skill's declared permissions have changed since the user last
 * granted, in which case the existing grant must NOT auto-apply.
 */
function permissionsMatch(stored: string[], current: string[]): boolean {
  if (stored.length !== current.length) return false;
  const sorted1 = [...stored].sort();
  const sorted2 = [...current].sort();
  return sorted1.every((v, i) => v === sorted2[i]);
}

// ─── 撤权 IPC 的 wire 契约（页面 → 后台） ───

/** 请求后台撤销技能授权并等待完成。 */
const SKILL_GRANTS_REVOKE = 'skillGrants:revoke';

interface RevokeSkillGrantsRequest {
  type: typeof SKILL_GRANTS_REVOKE;
  /** 要撤销的技能名，或 `'all'`（整体撤权）。 */
  target: string[] | 'all';
}

type RevokeSkillGrantsResponse = { ok: true } | { ok: false; error: string };

export type {
  SkillPermissionGrant,
  RevocationStamp,
  GrantStore,
  RevokeSkillGrantsRequest,
  RevokeSkillGrantsResponse,
};
export { getSkillGrant, getSkillRevocationStamp, permissionsMatch };
// 存储格式：仅供后台写入方（skill-grants-manager）使用。
export { GRANTS_KEY, REVOCATIONS_KEY, readGrantStore, stampOf };
// IPC 契约
export { SKILL_GRANTS_REVOKE };
