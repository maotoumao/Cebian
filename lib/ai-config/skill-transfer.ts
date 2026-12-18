/**
 * Skill package import/export — pack a Skill directory into a plain zip
 * and restore it back into the VFS.
 *
 * Format
 * ======
 *
 * The zip is a literal mirror of the Skill directory contents — no
 * manifest JSON, no wrapper folders. This means a user can unzip a
 * package, inspect/edit `SKILL.md`, re-zip it with any tool, and it still
 * imports correctly.
 *
 * Single-skill package (`<name>.cebian-skill.zip`):
 *
 *     SKILL.md            ← required, at zip root
 *     scripts/...
 *     references/...
 *
 * Full backup package (`cebian-skills-backup-YYYY-MM-DD.zip`):
 *
 *     <skill-a>/SKILL.md
 *     <skill-a>/scripts/...
 *     <skill-b>/SKILL.md
 *
 * Type detection: if `SKILL.md` is at the zip root → single-skill package;
 * otherwise the zip is treated as a backup (one subdirectory per skill,
 * each containing its own `SKILL.md`).
 *
 * Safety
 * ======
 *
 * `inspectSkillPackage` rejects packages that violate any size/path/permission
 * rule before we touch the VFS. Limits are intentionally small — Skills are
 * meant to be lightweight prompt+script bundles, not asset dumps.
 *
 * Conflict resolution
 * ===================
 *
 * Two strategies. `rename` appends `-1`, `-2`, ... until free (matches
 * `createSkillTemplate`'s scheme). `overwrite` deletes the existing directory
 * AND clears any "always allow" permission grant for that name — replacing a
 * skill with new code MUST require fresh user consent before the new scripts
 * can run with elevated permissions.
 */

import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { vfs, normalizePath, isJunkPath, isSafeRelPath } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR, SKILL_ENTRY_FILE } from '@/lib/persistence/vfs-paths';
import { parseFrontmatter } from '@/lib/content/frontmatter';
import { isPermissionAllowed } from '@/lib/tools/permissions';
import { revokeSkillGrants } from './skill-grants-channel';

// ─── Limits ───

/** Maximum unzipped total size of a package, in bytes. */
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
/** Maximum unzipped size of a single file inside a package, in bytes. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Maximum number of files inside a package. */
const MAX_FILES = 200;
/** Skill directory name pattern — same rules as builtin-skill-creator:
 *  1–64 chars, lowercase a–z / digits / hyphens, no leading or trailing
 *  hyphen, no `--`. */
const SKILL_NAME_RE = /^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/;
/** Reserved prefix for built-in skills shipped by Cebian. */
const RESERVED_PREFIX = 'builtin-';

// ─── Public types ───

export interface SkillImportPreviewItem {
  /** Directory name as found inside the zip. */
  sourceDirName: string;
  /** Final directory name after applying the conflict strategy. */
  targetDirName: string;
  /** True when the source name already exists in the VFS. */
  conflicts: boolean;
  /** Frontmatter `name` (may differ from directory name). */
  name: string;
  description: string;
  permissions: string[];
  hasScripts: boolean;
  fileCount: number;
  totalBytes: number;
}

export interface SkillImportPreview {
  packageType: 'cebian.skill' | 'cebian.skills.backup';
  items: SkillImportPreviewItem[];
  /** Non-fatal observations the UI should surface. */
  warnings: string[];
}

export type ConflictStrategy = 'rename' | 'overwrite';

export interface SkillImportOptions {
  conflictStrategy: ConflictStrategy;
}

export interface SkillImportResult {
  installed: Array<{ targetDirName: string; overwritten: boolean }>;
}

/** Localized error code emitted by inspect/import. UI maps these to i18n. */
export class SkillPackageError extends Error {
  constructor(
    /** i18n key suffix under `errors.skillPackage.*`. */
    readonly code:
      | 'invalid'
      | 'tooLarge'
      | 'tooManyFiles'
      | 'missingEntry'
      | 'unsafePath'
      | 'unsupportedPermission'
      | 'invalidName'
      | 'reservedName'
      | 'parseFrontmatter'
      // 写入前撤销同名技能授权失败（后台不可达等），未写入任何技能
      | 'grantRevokeFailed'
      // 技能已写入，但写入后的撤权失败；UI 只对 `skillNames` 重试撤权
      | 'grantCleanupFailed',
    /** Optional positional placeholder ($1) for the i18n string. */
    readonly arg?: string,
    /** `grantCleanupFailed` 时实际写入的目标技能名：重试只需对它们调用 `revokeSkillGrants`，
     *  不要重新导入（重命名导入时目标名与原名不同，重新导入会再生成一份）。 */
    readonly skillNames?: readonly string[],
  ) {
    super(`SkillPackageError(${code})${arg ? `: ${arg}` : ''}`);
    this.name = 'SkillPackageError';
  }
}

// ─── Path safety ───

/**
 * 校验包内的相对 POSIX 路径，对任何可能逃出容器的路径抛出 `unsafePath`
 * 的 SkillPackageError。真正的路径判定在 `lib/vfs.ts`（`isSafeRelPath`），
 * 这个包装只负责把「被拒绝」映射成 skill 包的 i18n 错误码。
 */
function assertSafeRelPath(p: string): void {
  if (!isSafeRelPath(p)) {
    throw new SkillPackageError('unsafePath', p || '<empty>');
  }
}

/** Throws if the directory name is not a portable Skill name. */
function assertSkillName(name: string): void {
  if (name.startsWith(RESERVED_PREFIX)) {
    throw new SkillPackageError('reservedName', name);
  }
  if (!SKILL_NAME_RE.test(name)) {
    throw new SkillPackageError('invalidName', name);
  }
}

/** Validate every declared permission against the runtime whitelist. */
function assertPermissionsAllowed(permissions: string[]): void {
  for (const p of permissions) {
    if (!isPermissionAllowed(p)) {
      throw new SkillPackageError('unsupportedPermission', p);
    }
  }
}

// ─── Frontmatter helpers ───

interface SkillFrontmatter {
  name: string;
  description: string;
  permissions: string[];
}

function readSkillFrontmatter(skillMd: string): SkillFrontmatter {
  let parsed;
  try {
    parsed = parseFrontmatter(skillMd);
  } catch {
    throw new SkillPackageError('parseFrontmatter');
  }
  const data = parsed.data;
  const name = typeof data.name === 'string' ? data.name : '';
  const description = typeof data.description === 'string' ? data.description : '';
  let permissions: string[] = [];
  if (data.metadata && typeof data.metadata === 'object') {
    const meta = data.metadata as Record<string, unknown>;
    if (Array.isArray(meta.permissions)) {
      permissions = meta.permissions.filter((p): p is string => typeof p === 'string');
    }
  }
  return { name, description, permissions };
}

// ─── Export ───

/**
 * Read all files of a Skill directory and pack them flat into a zip.
 * The zip mirrors the directory contents exactly: `SKILL.md` at the root,
 * and any subdirectories like `scripts/` / `references/` preserved as-is.
 *
 * `skillAbsDir` must be an absolute VFS path under `~/.cebian/skills/`.
 */
export async function exportSkillPackage(skillAbsDir: string): Promise<Blob> {
  const files = await vfs.walkFiles(skillAbsDir);
  if (!files.some((f) => f.relPath === SKILL_ENTRY_FILE)) {
    throw new SkillPackageError('missingEntry');
  }
  const zipMap: Record<string, Uint8Array> = {};
  for (const { relPath, absPath } of files) {
    const raw = await vfs.readFile(absPath);
    zipMap[relPath] = raw instanceof Uint8Array ? raw : strToU8(raw as string);
  }
  return new Blob([zipSync(zipMap) as BlobPart], { type: 'application/zip' });
}

/**
 * Export every Skill currently present under `~/.cebian/skills/` into a
 * single backup zip. Each skill becomes a top-level subdirectory inside
 * the zip — there is no extra wrapper folder. Skills with no SKILL.md
 * are silently skipped (they can't be re-imported without one anyway).
 *
 * Throws `missingEntry` when no exportable skills exist, so the UI can
 * surface a clear "nothing to back up" message instead of silently
 * downloading an empty (and unimportable) zip.
 */
export async function exportAllSkillsPackage(): Promise<{ blob: Blob; count: number }> {
  const skillsRoot = normalizePath(CEBIAN_SKILLS_DIR);
  let dirNames: string[];
  try {
    dirNames = await vfs.readdir(skillsRoot);
  } catch {
    dirNames = [];
  }

  const zipMap: Record<string, Uint8Array> = {};
  let count = 0;
  for (const dirName of dirNames) {
    const dirAbs = `${skillsRoot}/${dirName}`;
    let stat;
    try { stat = await vfs.stat(dirAbs); } catch { continue; }
    if (!stat.isDirectory()) continue;

    const files = await vfs.walkFiles(dirAbs);
    if (!files.some((f) => f.relPath === SKILL_ENTRY_FILE)) continue;

    for (const { relPath, absPath } of files) {
      const raw = await vfs.readFile(absPath);
      zipMap[`${dirName}/${relPath}`] = raw instanceof Uint8Array ? raw : strToU8(raw as string);
    }
    count++;
  }

  if (count === 0) throw new SkillPackageError('missingEntry');
  return { blob: new Blob([zipSync(zipMap) as BlobPart], { type: 'application/zip' }), count };
}

// ─── Import: shared parsing ───

interface ParsedPackage {
  packageType: 'cebian.skill' | 'cebian.skills.backup';
  /** Map of `<dirName>` → list of files keyed by their path RELATIVE to the
   *  skill root. For single-skill packages there is exactly one entry whose
   *  key is the empty string (the caller picks a name from frontmatter). */
  perSkill: Map<string, Map<string, Uint8Array>>;
  warnings: string[];
}

/**
 * Decode the zip, reject junk, enforce size/count limits, and split files
 * by destination skill. Permission/name validation happens later in
 * `inspectSkillPackage` so the caller gets a richer error report.
 *
 * Type detection rule: a file named exactly `SKILL.md` at the zip root
 * marks the package as a single-skill package; otherwise every file must
 * live under a `<skill-name>/...` subdirectory and the package is treated
 * as a backup.
 */
function parsePackage(blob: ArrayBuffer): ParsedPackage {
  let entries: ReturnType<typeof unzipSync>;
  try {
    entries = unzipSync(new Uint8Array(blob));
  } catch {
    throw new SkillPackageError('invalid');
  }

  // Pre-pass: drop junk, enforce limits, collect raw entries. Order matters:
  // path safety is validated before any size accounting so a malformed entry
  // doesn't first get counted against the totals it would never reach.
  const allFiles: Array<{ zipPath: string; bytes: Uint8Array }> = [];
  let totalBytes = 0;
  for (const [zipPath, bytes] of Object.entries(entries)) {
    if (zipPath.endsWith('/')) continue; // directory entries
    if (isJunkPath(zipPath)) continue;
    assertSafeRelPath(zipPath);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new SkillPackageError('tooLarge');
    if (allFiles.length >= MAX_FILES) throw new SkillPackageError('tooManyFiles');
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) throw new SkillPackageError('tooLarge');
    allFiles.push({ zipPath, bytes });
  }

  if (allFiles.length === 0) throw new SkillPackageError('invalid');

  const isSingle = allFiles.some((f) => f.zipPath === SKILL_ENTRY_FILE);
  const perSkill = new Map<string, Map<string, Uint8Array>>();

  if (isSingle) {
    // Single-skill package: pack every entry as-is under the implicit root
    // skill. Subdirectories like `scripts/` and `references/` are preserved
    // verbatim because the zip is meant to mirror the on-disk layout.
    const bucket = new Map<string, Uint8Array>();
    for (const f of allFiles) {
      bucket.set(f.zipPath, f.bytes);
    }
    perSkill.set('', bucket);
    return { packageType: 'cebian.skill', perSkill, warnings: [] };
  }

  // Backup package: every file must live under `<dirName>/<rest>` where
  // `<dirName>` has no leading dot and is itself a valid relative segment.
  // Reject any stray top-level file (it would have nowhere to belong).
  for (const f of allFiles) {
    const slash = f.zipPath.indexOf('/');
    if (slash <= 0) throw new SkillPackageError('invalid');
    const dirName = f.zipPath.slice(0, slash);
    const rel = f.zipPath.slice(slash + 1);
    if (!rel) throw new SkillPackageError('unsafePath', f.zipPath);
    let bucket = perSkill.get(dirName);
    if (!bucket) {
      bucket = new Map<string, Uint8Array>();
      perSkill.set(dirName, bucket);
    }
    bucket.set(rel, f.bytes);
  }
  // Invariant: empty zips are rejected above and any non-empty path in the
  // backup branch adds a bucket, so `perSkill.size > 0` here by construction.
  return { packageType: 'cebian.skills.backup', perSkill, warnings: [] };
}

/**
 * Parse + validate a package and report what would be imported, given the
 * current state of the VFS. Does NOT touch the VFS itself.
 *
 * Supports both single-skill packages and full backups — the UI uses
 * `packageType` and the items list to decide what to render.
 */
export async function inspectSkillPackage(blob: Blob): Promise<SkillImportPreview> {
  const parsed = parsePackage(await blob.arrayBuffer());
  const items: SkillImportPreviewItem[] = [];

  for (const [zipDirName, fileMap] of parsed.perSkill) {
    const skillMdBytes = fileMap.get(SKILL_ENTRY_FILE);
    if (!skillMdBytes) throw new SkillPackageError('missingEntry');

    const fm = readSkillFrontmatter(strFromU8(skillMdBytes));
    assertPermissionsAllowed(fm.permissions);

    // For single-skill packages the zip does not carry a directory name,
    // so we fall back to the frontmatter `name` (and finally a generic
    // placeholder). For backups, the zip directory is the source of truth.
    const sourceDirName = zipDirName || fm.name || 'imported-skill';
    assertSkillName(sourceDirName);

    const fileEntries = Array.from(fileMap.entries());
    items.push({
      sourceDirName,
      // 目标名与冲突标记在循环后统一规划（与实际导入共用 planImportTargets）
      targetDirName: sourceDirName,
      conflicts: false,
      name: fm.name || sourceDirName,
      description: fm.description,
      permissions: fm.permissions,
      hasScripts: fileEntries.some(([rel]) => rel.startsWith('scripts/')),
      fileCount: fileEntries.length,
      totalBytes: fileEntries.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0),
    });
  }

  // 预览展示「重命名」策略下的目标名；与 importSkillPackage 用同一份规划，预告名 = 实际名。
  const plan = planImportTargets(items.map((it) => it.sourceDirName), await listSkillDirNames(), 'rename');
  plan.forEach((target, i) => {
    items[i].targetDirName = target.targetDirName;
    items[i].conflicts = target.conflicts;
  });

  return { packageType: parsed.packageType, items, warnings: parsed.warnings };
}

/**
 * Apply an import. Re-parses + re-validates the blob (so the same package
 * the user reviewed in the preview is the same one written to disk — we
 * never trust a stale `SkillImportPreview` object), then writes files.
 *
 * 所有目标名下的「始终允许」授权都会被撤销（覆盖导入时现存的技能，以及此前装过、已删除的
 * 同名技能），新装的脚本要用户重新确认后才能以申请的权限运行。撤权由后台执行：写入前
 * 批量撤一次，失败即整体中止、本地不动（`grantRevokeFailed`）；全部写完后再撤一次，作废
 * 写入期间旧技能被点出的授权，这一步失败单独报 `grantCleanupFailed`。
 */
export async function importSkillPackage(
  blob: Blob,
  options: SkillImportOptions,
): Promise<SkillImportResult> {
  const parsed = parsePackage(await blob.arrayBuffer());
  const skillsRoot = normalizePath(CEBIAN_SKILLS_DIR);
  const installed: SkillImportResult['installed'] = [];

  // Pre-pass: validate every skill in the package BEFORE writing any of
  // them. Without this, a backup `[A, B]` where B has an unsupported
  // permission would still write A to disk (and on `overwrite` would have
  // already cleared A's permission grant). Atomic-ish behavior matters
  // most for backups; for a single-skill package this is just a cheap
  // re-check of what `inspectSkillPackage` already did.
  const validated: Array<{
    zipDirName: string;
    fileMap: Map<string, Uint8Array>;
    sourceDirName: string;
  }> = [];
  for (const [zipDirName, fileMap] of parsed.perSkill) {
    const skillMdBytes = fileMap.get(SKILL_ENTRY_FILE);
    if (!skillMdBytes) throw new SkillPackageError('missingEntry');
    const fm = readSkillFrontmatter(strFromU8(skillMdBytes));
    assertPermissionsAllowed(fm.permissions);
    const sourceDirName = zipDirName || fm.name || 'imported-skill';
    assertSkillName(sourceDirName);
    validated.push({ zipDirName, fileMap, sourceDirName });
  }

  // 先定下全部目标名（与预览共用 planImportTargets），再统一撤权、写入。
  const plan = planImportTargets(validated.map((v) => v.sourceDirName), await listSkillDirNames(), options.conflictStrategy);
  const planned = plan.map((target, i) => ({ ...target, fileMap: validated[i].fileMap }));
  const targets = planned.map((p) => p.targetDirName);

  try {
    await revokeSkillGrants(targets);
  } catch (err) {
    throw new SkillPackageError('grantRevokeFailed', err instanceof Error ? err.message : String(err));
  }

  try {
    for (const { fileMap, sourceDirName, targetDirName, overwrite } of planned) {
      if (overwrite) await vfs.rm(`${skillsRoot}/${sourceDirName}`, { recursive: true, force: true });
      const targetAbs = `${skillsRoot}/${targetDirName}`;
      await vfs.mkdir(targetAbs, { recursive: true });
      for (const [rel, bytes] of fileMap) {
        await vfs.writeFile(`${targetAbs}/${rel}`, bytes);
      }
      installed.push({ targetDirName, overwritten: overwrite });
    }
  } catch (err) {
    // 写入中途失败（部分技能已写入）也要再撤一次；撤权失败只记日志，报原始写入错误。
    await revokeSkillGrants(targets).catch((revokeErr: unknown) =>
      console.warn('[skill-transfer] failed to revoke skill grants after a failed import:', revokeErr),
    );
    throw err;
  }
  try {
    await revokeSkillGrants(targets);
  } catch (err) {
    throw new SkillPackageError('grantCleanupFailed', err instanceof Error ? err.message : String(err), targets);
  }

  return { installed };
}

// ─── Naming ───

/**
 * Find a free `<base>` / `<base>-1` / ... name. Mirrors the
 * scheme used by `createSkillTemplate` so import collisions and "new
 * skill" collisions look the same to the user.
 *
 * `base` is truncated (and any resulting trailing hyphen trimmed) to leave
 * room for a `-NNN` suffix without overflowing the 64-char skill-name cap.
 *
 * `isTaken` 判断一个名字是否已被占用（本地已有，或本次导入已规划给别的技能）。
 */
function uniqueSkillName(base: string, isTaken: (name: string) => boolean): string {
  if (!isTaken(base)) return base;
  // Reserve up to 4 chars for `-N` ... `-999`; trim trailing hyphen so the
  // result still satisfies SKILL_NAME_RE.
  const MAX_BASE_LEN = 60;
  let safeBase = base.length > MAX_BASE_LEN ? base.slice(0, MAX_BASE_LEN) : base;
  while (safeBase.endsWith('-')) safeBase = safeBase.slice(0, -1);
  if (!safeBase) safeBase = 'imported-skill';
  for (let n = 1; n < 1000; n++) {
    const candidate = `${safeBase}-${n}`;
    if (!isTaken(candidate)) return candidate;
  }
  // 1000 collisions on the same base name is a runaway script, not a real
  // user. Fall back to a UUID-suffixed name rather than spinning forever.
  return `${safeBase}-${crypto.randomUUID().slice(0, 8)}`;
}

/** 一个待导入技能的落地规划。 */
interface ImportTarget {
  sourceDirName: string;
  targetDirName: string;
  /** 本地已有同名技能。 */
  conflicts: boolean;
  /** 覆盖本地同名技能（`overwrite` 策略且有冲突）。 */
  overwrite: boolean;
}

/**
 * 规划一批技能的目标文件夹名（纯函数）。预览与实际导入共用，保证预告的名字就是最终写入
 * 的名字。冲突时 `rename` 策略改名为 `<名>-N`，`overwrite` 策略沿用原名并覆盖。包内各技能
 * 的原名先全部占位，改名生成的 `foo-1` 不会撞上包里另一个叫 `foo-1` 的技能。
 */
function planImportTargets(
  sourceDirNames: string[],
  existing: ReadonlySet<string>,
  strategy: ConflictStrategy,
): ImportTarget[] {
  const taken = new Set([...existing, ...sourceDirNames]);
  return sourceDirNames.map((sourceDirName) => {
    const conflicts = existing.has(sourceDirName);
    const overwrite = conflicts && strategy === 'overwrite';
    const targetDirName = conflicts && !overwrite ? uniqueSkillName(sourceDirName, (n) => taken.has(n)) : sourceDirName;
    taken.add(targetDirName);
    return { sourceDirName, targetDirName, conflicts, overwrite };
  });
}

/** 技能根目录下现有的条目名（目录或文件都算占用）；根目录不存在时为空。 */
async function listSkillDirNames(): Promise<Set<string>> {
  const skillsRoot = normalizePath(CEBIAN_SKILLS_DIR);
  if (!(await vfs.exists(skillsRoot))) return new Set();
  return new Set(await vfs.readdir(skillsRoot));
}

export { planImportTargets };