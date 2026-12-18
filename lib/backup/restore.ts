// 顶层恢复编排：把一个备份 zip 拆开，按用户计划分发给三个源的恢复。
//
// 本文件只做版本校验 + 跨源分发，不碰后端细节。先 unpackArchive（含解密），再据
// RestorePlan 的策略与已选分类，调各 sources/*.ts 的 restore。

import { unpackArchive, readManifest, type BackupBundle } from './archive';
import { restoreStorage, type StorageRestoreResult } from './sources/storage';
import { prepareSessionsRestore, restoreSessions, type ApplySessionsResult } from './sources/sessions';
import { restoreVfs, type VfsRestoreResult } from './sources/vfs';
import {
  PAYLOAD_FILES,
  sessionIdFromFileKey,
  SKILLS_PROMPTS_ROOTS,
  MEMORIES_ROOTS,
  restorableRoots,
  declaredRoots,
  isVfsKey,
  vfsKeyToPath,
  isUnderAnyRoot,
} from './payload-format';
import { WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';
import { revokeSkillGrants } from '@/lib/ai-config/skill-grants-channel';
import {
  SKILLS_ROOT,
  SKILLS_DATA_ROOT,
  skillNameOfPath,
  skillNameOfDataPath,
} from '@/lib/ai-config/skill-paths';
import {
  BACKUP_FORMAT_VERSION,
  type BackupManifest,
  type RestorePlan,
  type VfsRootGroup,
} from './types';
import { isValidSessionLike, type SessionBackupRecord } from '@/lib/persistence/db';

const decoder = new TextDecoder();

/** 逐源恢复结果（仅恢复了的源有值），供 UI 反馈。 */
export interface RestoreResult {
  storage?: StorageRestoreResult;
  sessions?: ApplySessionsResult;
  vfs?: VfsRestoreResult;
}

/** 恢复失败的本地化错误码。
 *  - `grantRevokeFailed`：写入前撤销技能授权失败（后台不可达等），本地数据未改动；
 *  - `grantCleanupFailed`：数据已写入，但写入后的撤权失败，需要用户重试。 */
export type RestoreErrorCode = 'incompatibleVersion' | 'corruptBackup' | 'grantRevokeFailed' | 'grantCleanupFailed';

export class RestoreError extends Error {
  constructor(
    readonly code: RestoreErrorCode,
    message?: string,
    /** `grantCleanupFailed` 时要重试撤权的目标（技能名列表或 `'all'`）。重试只需对它调用
     *  `revokeSkillGrants`，不要重新恢复。 */
    readonly revokeTarget?: string[] | 'all',
    /** `grantCleanupFailed` 时已完成的恢复结果（数据已写入），UI 据此展示跳过了哪些内容。 */
    readonly result?: RestoreResult,
  ) {
    super(message ?? `RestoreError(${code})`);
    this.name = 'RestoreError';
  }
}

/** 解析一段 JSON 字节；失败统一翻成 `corruptBackup`，避免原始 SyntaxError 冒到 UI。
 *  `name` 仅用于错误信息定位，不展示给用户。 */
function parseJsonBytes<T>(bytes: Uint8Array, name: string): T {
  try {
    return JSON.parse(decoder.decode(bytes)) as T;
  } catch {
    throw new RestoreError('corruptBackup', `Backup file ${name} is not valid JSON`);
  }
}

/** 解析 payload 里的一个 JSON 文件；不存在则返回 undefined，损坏则抛 corruptBackup。 */
function parseJson<T>(bundle: BackupBundle, name: string): T | undefined {
  const bytes = bundle.files[name];
  if (!bytes) return undefined;
  return parseJsonBytes<T>(bytes, name);
}

/** 读取 manifest 声明「包含」的分类必有的 payload 文件；缺失视为损坏包并抛错，避免
 *  在替换模式下把「缺失」误当成「空」而破坏性清空本地数据。 */
function requirePayload(bundle: BackupBundle, name: string): Uint8Array {
  const bytes = bundle.files[name];
  if (!bytes) {
    throw new RestoreError('corruptBackup', `Backup marks data present but ${name} is missing`);
  }
  return bytes;
}

/** 校验备份格式版本是否可读。比当前更高的 formatVersion 是未来格式，拒绝。 */
function assertCompatible(manifest: BackupManifest): void {
  if (manifest.formatVersion > BACKUP_FORMAT_VERSION) {
    throw new RestoreError(
      'incompatibleVersion',
      `Backup format v${manifest.formatVersion} is newer than supported v${BACKUP_FORMAT_VERSION}`,
    );
  }
}

/** 读出并校验备份里的全部会话记录（不写库）。会话拆成 payload/sessions/{id}.json 多个
 *  文件；文件名 id 必须是合法 UUID 且与内容 record.id 一致，挡住畸形 id 写进 Dexie。 */
function readSessionRecords(bundle: BackupBundle): SessionBackupRecord[] {
  const records: SessionBackupRecord[] = [];
  for (const key of Object.keys(bundle.files)) {
    const fileId = sessionIdFromFileKey(key);
    if (fileId === null) continue;
    // 线格式可能带可选的 mutations 日志（分支），原样透传给 restoreSessions；
    // 深校验在 background 写库层
    const rec = parseJsonBytes<SessionBackupRecord>(bundle.files[key], key);
    if (rec.id !== fileId) {
      throw new RestoreError('corruptBackup', `Session file ${key} id mismatch`);
    }
    // 关键字段校验放在 page 侧、写库之前：畸形记录归为 corruptBackup 并本地化展示，
    // 不必等到 background IPC 拒绝时才抛出未翻译的技术错误（background 仍保留同一守卫
    // 作纵深防御）。
    if (!isValidSessionLike(rec)) {
      throw new RestoreError('corruptBackup', `Session file ${key} has invalid fields`);
    }
    records.push(rec);
  }
  // manifest 声明的会话数与实际文件数不符（截断 / 损坏）→ 报错，避免替换模式下
  // 清空本地后只还原出部分会话。
  const declared = bundle.manifest.categories.sessions.count;
  if (declared !== undefined && records.length !== declared) {
    throw new RestoreError(
      'corruptBackup',
      `Backup declares ${declared} sessions but contains ${records.length}`,
    );
  }
  return records;
}

/** 一个要恢复的 VFS 分类：manifest 里的声明、恢复预览用的分类摘要文件数，以及据此算出、
 *  本次实际处理的根。 */
interface VfsRestoreGroup {
  declared: VfsRootGroup | undefined;
  /** `manifest.categories.<分类>.fileCount`（恢复预览展示的数字）；没有该摘要的分类为 undefined。 */
  summaryFileCount: unknown;
  roots: string[];
}

/**
 * 核对归档里的 VFS 文件是否完整（在撤权与任何写入之前调用）：
 * - vfs-index 记录过的、落在要恢复的根下的文件，归档里都必须有；
 * - manifest 里该分类的两处文件数（`vfs.<分类>.fileCount` 与预览用的
 *   `categories.<分类>.fileCount`）：缺省的跳过，存在的必须是非负安全整数，都存在时必须一致；
 * - 归档里落在该分类**全部声明根**下的文件数必须等于声明的文件数。按全部声明根统计而不是
 *   只按本版本认识的根：将来的版本给分类新增根时，本版本不会因为少数了那个根而误报损坏。
 * 不一致说明归档被截断或损坏 → `corruptBackup`。否则 replace 会先清空根、再只写回残缺的
 * 一部分，造成数据丢失。
 */
function assertVfsPayloadComplete(
  files: Record<string, Uint8Array>,
  index: Record<string, number>,
  groups: VfsRestoreGroup[],
): void {
  const vfsKeys = Object.keys(files).filter(isVfsKey);
  const corrupt = (why: string): never => {
    throw new RestoreError('corruptBackup', why);
  };
  for (const { declared, summaryFileCount, roots } of groups) {
    if (roots.length === 0) continue;
    const under = (key: string) => isVfsKey(key) && isUnderAnyRoot(vfsKeyToPath(key), roots);
    const missing = Object.keys(index).filter((key) => under(key) && !Object.prototype.hasOwnProperty.call(files, key));
    if (missing.length > 0) {
      corrupt(`Backup index lists ${missing.length} file(s) missing from the archive, e.g. ${missing[0]}`);
    }

    // 计数字段缺省 → 不核对该处；存在就必须是非负安全整数，否则视为损坏（不能把 "1" / -1 /
    // null 之类当成缺省放过去，否则 replace 会清空本地根）。
    const counts: number[] = [];
    for (const [label, n] of [['vfs', declared?.fileCount], ['categories', summaryFileCount]] as const) {
      if (n === undefined) continue;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
        corrupt(`Backup manifest has an invalid ${label} file count: ${JSON.stringify(n)}`);
      }
      counts.push(n as number);
    }
    if (counts.length === 0) continue;
    if (counts.some((n) => n !== counts[0])) {
      corrupt(`Backup manifest declares conflicting file counts (${counts.join(' vs ')}) under ${roots.join(', ')}`);
    }
    const countRoots = declaredRoots(declared);
    const present = vfsKeys.filter((key) => isUnderAnyRoot(vfsKeyToPath(key), countRoots)).length;
    if (present !== counts[0]) {
      corrupt(`Backup declares ${counts[0]} files under ${countRoots.join(', ')} but contains ${present}`);
    }
  }
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * 只读取并校验 manifest，供恢复前预览（不解密、不需要口令）。
 */
export function inspectBackup(zipBytes: Uint8Array): BackupManifest {
  const manifest = readManifest(zipBytes);
  assertCompatible(manifest);
  return manifest;
}

/**
 * 按计划恢复一个备份。`password` 仅加密包需要。`plan.categories` 是用户选择恢复的
 * 分类（应已与备份实际含有的分类取交集）。
 *
 * 工作区文件的恢复绑定到 `sessions` 分类——当用户恢复会话且备份含工作区时一并还原
 * （路径里带 sessionId，天然跟随对应会话）。
 */
export async function restoreBackup(
  zipBytes: Uint8Array,
  password: string | undefined,
  plan: RestorePlan,
): Promise<RestoreResult> {
  const bundle = await unpackArchive(zipBytes, password);
  assertCompatible(bundle.manifest);

  // 只恢复「用户勾选」且「备份确实包含」的分类——交集。挡掉「备份没有该分类、但
  // plan 仍点了它」时被破坏性清空本地数据（替换模式）的风险。
  const summaries = bundle.manifest.categories;
  const cats = new Set(
    plan.categories.filter((c) => summaries[c]?.included),
  );
  const result: RestoreResult = {};

  // ─ 先解析、校验所有 payload（不写任何东西）─
  // 损坏的备份在这一步就被拒绝：既不动本地数据，也不撤销任何技能授权。
  // settings 包含则 config.json 必在（collect 总会写）；缺失视为损坏。credentials
  // 可能为空而合法缺省，故用可选解析。
  const restoreStorageData = cats.has('settings') || cats.has('credentials');
  const config = cats.has('settings')
    ? parseJsonBytes<Record<string, unknown>>(requirePayload(bundle, PAYLOAD_FILES.config), PAYLOAD_FILES.config)
    : undefined;
  const credentials = restoreStorageData
    ? parseJson<Record<string, unknown>>(bundle, PAYLOAD_FILES.credentials)
    : undefined;
  const sessionRecords = cats.has('sessions') ? readSessionRecords(bundle) : undefined;

  // VFS 要恢复的根：每个分类只处理「manifest 声明过 ∩ 本地白名单」的根，旧备份没声明的
  // 新根（技能持久数据目录）在 replace 下也不会被清空。
  const vfsDeclared = bundle.manifest.vfs;
  const vfsGroups: VfsRestoreGroup[] = [];
  const addGroup = (declared: VfsRootGroup | undefined, summaryFileCount: unknown, allowed: string[]) =>
    vfsGroups.push({ declared, summaryFileCount, roots: restorableRoots(declared, allowed) });
  if (cats.has('skillsPrompts')) addGroup(vfsDeclared?.skillsPrompts, summaries.skillsPrompts.fileCount, SKILLS_PROMPTS_ROOTS);
  if (cats.has('memories')) addGroup(vfsDeclared?.memories, summaries.memories.fileCount, MEMORIES_ROOTS);
  if (cats.has('sessions') && summaries.sessions.workspaces) addGroup(vfsDeclared?.workspaces, undefined, [WORKSPACES_ROOT]);
  const roots = vfsGroups.flatMap((g) => g.roots);
  const vfsIndex = roots.length > 0 ? (parseJson<Record<string, number>>(bundle, PAYLOAD_FILES.vfsIndex) ?? {}) : {};
  // 归档里缺了文件就不能恢复：replace 会先清空这些根，缺的文件就此丢失。
  assertVfsPayloadComplete(bundle.files, vfsIndex, vfsGroups);

  // 技能目录 / 技能数据会被备份内容替换或覆盖 → 撤销相关技能的「始终允许」授权，防止备份
  // 里的同名技能继承本地旧授权，或本地技能沿用授权读到带入的数据。撤权由后台执行，失败
  // 即中止恢复：放在任何写入之前，后台不可达时本地数据原样不动。
  const replacedSkills = skillsReplacedByRestore(Object.keys(bundle.files), roots, plan.strategy);

  // 会话：在写入任何东西（撤权、设置、凭据……）之前，先让 background 停下相关会话并拿到会话
  // 写入的独占（issue #101）。停不下来就在这里失败，本地什么都还没动。独占持有到全部数据源
  // （含工作区文件）写完：期间发出的消息与附件不会被随后的工作区写入清掉。每个数据源写入之前
  // 确认独占还在（background 重启或端口异常断开就停下，不再写后面的数据源）。合并一个空的会话集
  // 什么都不会改，不进入独占、也不发提交。
  const restoreSessionsData = !!sessionRecords && !(plan.strategy === 'merge' && sessionRecords.length === 0);
  const sessionsLease = restoreSessionsData ? await prepareSessionsRestore(sessionRecords!, plan.strategy) : undefined;
  try {
    try {
      await revokeSkillGrants(replacedSkills);
    } catch (err) {
      throw new RestoreError('grantRevokeFailed', errorMessage(err));
    }

    // ─ storage ─
    if (restoreStorageData) {
      sessionsLease?.assertActive();
      result.storage = await restoreStorage(
        { config, credentials },
        { strategy: plan.strategy, settings: cats.has('settings'), credentials: cats.has('credentials') },
      );
    }

    // ─ sessions ─
    if (sessionRecords) {
      sessionsLease?.assertActive();
      result.sessions = sessionsLease
        ? await restoreSessions(sessionRecords, plan.strategy, sessionsLease.nonce)
        : { written: 0, skipped: 0, cleared: false };
    }

    // ─ vfs ─
    if (roots.length > 0) {
      result.vfs = await restoreVfs(bundle.files, vfsIndex, roots, plan.strategy, sessionsLease?.assertActive).catch(async (err: unknown) => {
        // 写入中途失败（部分文件已被改写）也要再撤一次权；撤权失败只记日志，报原始写入错误。
        await revokeSkillGrants(replacedSkills).catch((revokeErr: unknown) =>
          console.warn('[backup] failed to revoke skill grants after a failed restore:', revokeErr),
        );
        throw err;
      });
      // 写文件期间旧技能仍可能被运行、被点「始终允许」：写完再撤一次，删掉这段时间落盘的
      // 授权，并让这段时间弹出、尚未回答的授权卡片因撤权计数变化而不再持久化。数据已经写入，
      // 这一步失败单独报出，不当作「恢复失败」。
      try {
        await revokeSkillGrants(replacedSkills);
      } catch (err) {
        throw new RestoreError('grantCleanupFailed', errorMessage(err), replacedSkills, result);
      }
    }
  } finally {
    // 成功或失败都结束这次恢复，放开会话写入
    sessionsLease?.finish();
  }

  return result;
}

/**
 * 恢复会改写技能目录或技能数据目录时，哪些技能的授权要撤销（纯函数）。语义保守：技能的
 * 代码或数据出现来源不明的变动，就要求用户重新确认。
 * - 本次恢复的 roots 不含技能根 / 技能数据根 → 不撤
 * - replace 会清空这些根 → `'all'`
 * - merge 只可能覆盖备份里出现过的技能 → 备份中技能目录或数据目录出现过的技能名（被
 *   LWW 跳过的也一并撤销，代价只是下次运行再确认一次）
 */
export function skillsReplacedByRestore(
  fileKeys: string[],
  roots: string[],
  strategy: RestorePlan['strategy'],
): string[] | 'all' {
  if (!roots.includes(SKILLS_ROOT) && !roots.includes(SKILLS_DATA_ROOT)) return [];
  if (strategy === 'replace') return 'all';
  const names = new Set<string>();
  for (const key of fileKeys) {
    if (!isVfsKey(key)) continue;
    const absPath = vfsKeyToPath(key);
    const name =
      (isUnderAnyRoot(absPath, roots) && (skillNameOfPath(absPath) ?? skillNameOfDataPath(absPath))) || null;
    if (name) names.add(name);
  }
  return [...names];
}
