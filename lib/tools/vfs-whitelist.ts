/**
 * Shared VFS proxy whitelist + scoped-path enforcement for skill scripts.
 *
 * 类比 `chrome-api-whitelist.ts`：单一事实来源，决定 skill 通过 sandbox 的
 * `vfs` / `skillData` 全局可以调哪些方法、对哪些路径生效。
 *
 * 两种作用域（`VfsScope`），权限互不相通：
 * - `workspace`（沙箱全局 `vfs`，权限 `vfs.read` / `vfs.write`）：**绑定当前 session
 *   的 workspace** `/workspaces/<sessionId>/<skill>/`。产物跟 agent 自己写入 workspace
 *   的文件共存，session 删除时 `background/index.ts` 已有的 `vfs.rm({recursive:true})`
 *   顺带清理，markdown 链接形如 `#/workspaces/<sessionId>/<skill>/cat.png` 也直接命中
 *   `MarkdownRenderer.resolveVfsHref` 的 Case 1，零额外渲染逻辑。
 * - `data`（沙箱全局 `skillData`，权限 `vfs.data`）：技能自己的持久数据目录
 *   `~/.cebian/skills-data/<skill>/`，跨会话保留，会话清理与删技能都不碰它。
 *   `vfs.data` 一个 token 同时授予读写——目录只属于该技能，细分读写没有保护价值。
 *
 * 作用域根由后台在 run 启动时算好并按 run id 保存，sandbox 消息只能「选」作用域，
 * 不能伪造根；所选作用域还必须有对应权限（见 `resolveVfsCall`）。
 */

import { isSafeRelPath, normalizePath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DATA_DIR, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { validateSkillName } from '@/lib/ai-config/skill-validator';
import { isValidSessionId } from '@/lib/utils';
import { grantsSkillData, parsePermission } from './permissions';

// ─── Scopes ───

/** skill 脚本可访问的 vfs 作用域：会话工作区 / 技能持久数据目录。 */
type VfsScope = 'workspace' | 'data';

/** 各作用域在沙箱里的全局名，用于错误信息（LLM 看到的是 skill 代码里的写法）。 */
const SCOPE_API_NAME: Record<VfsScope, string> = {
  workspace: 'vfs',
  data: 'skillData',
};

function isVfsScope(value: unknown): value is VfsScope {
  return value === 'workspace' || value === 'data';
}

// ─── Method groups (white-list) ───

/** Read-only VFS methods — `vfs.read` / `vfs.write`（workspace）或 `vfs.data`（data）授予。 */
const VFS_READ_METHODS = new Set([
  'readFile', 'readdir', 'stat', 'exists',
]);

/** Mutating VFS methods — `vfs.write`（workspace）或 `vfs.data`（data）授予。 */
const VFS_WRITE_METHODS = new Set([
  'writeFile', 'mkdir', 'unlink',
]);

/** 会新建路径的方法：新建的文件名必须能被备份打包（见 `resolveVfsCall`）。 */
const VFS_CREATE_METHODS = new Set(['writeFile', 'mkdir']);

// ─── Path security helpers ───

/** Prototype-pollution guard for method names and skill segments. */
const FORBIDDEN_PARTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validate a skill folder name for the purpose of **path construction**.
 *
 * 这条校验只是「构造 `/workspaces/<sessionId>/<skill>` 时不会被打穿」的安全底线，
 * **不是** agentskills 规范的形状校验。规范层面的命名（小写、连字符、长度上限等）由 scanner /
 * skill-creator 引导用户遵守。如果在这一层加入规范层校验，会导致 scanner 已加载、能跑
 * 其它权限的 skill 仅在声明 `vfs.*` 时炸掉 —— 同类的“silent cliff”。
 *
 * 拒绝项（全部是路径构造安全项）：
 * - 空串、非字符串
 * - `.` / `..` （会打穿路径作用域）
 * - 包含 `/` `\` 或控制字符（会裂变成多段路径）
 * - prototype-pollution 关键字
 *
 * 长度上限、大小写、前导点 .hidden 、unicode 名字 —— 都不是这一层的职责。
 */
function isValidSkillName(skill: string): boolean {
  if (!skill || typeof skill !== 'string') return false;
  if (FORBIDDEN_PARTS.has(skill)) return false;
  if (skill === '.' || skill === '..') return false;
  // 任何路径分隔符 / 控制字符都不允许 —— 一旦放行就会破坏 normalizePath 的不变量。
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\/\\]/.test(skill)) return false;
  return true;
}

/**
 * Compute the per-session, per-skill VFS root.
 *
 * 形如 `/workspaces/<sessionId>/<skill>`（无尾斜杠）。skill 脚本相对该路径
 * 写入文件，落地到 session 的 workspace 子目录下，跟 agent 自己产生的
 * 文件共存。
 */
function sessionSkillRoot(sessionId: string, skill: string): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid sessionId for vfs scope: ${sessionId}`);
  }
  if (!isValidSkillName(skill)) {
    throw new Error(`Invalid skill name for vfs scope: ${skill}`);
  }
  return normalizePath(`${workspaceRootForSession(sessionId)}/${skill}`);
}

/**
 * 计算某个技能的持久数据根：`~/.cebian/skills-data/<skill>`（规范化后的绝对路径，
 * 无尾斜杠）。
 *
 * 与 `sessionSkillRoot` 不同，这里**复用规范层技能名校验**（`^[a-z0-9-]+$` 等，
 * 见 skill-validator）：数据目录跨会话持久、按技能名共享，名字必须与 grants / 扫描
 * 用的身份完全一致，不能让别名（大小写、点号）指向同一目录或拆成多个目录。run_skill
 * 在授权前已用同一校验拒掉非规范名，这里是纵深防御；之后再做一次 containment 兜底。
 */
function skillDataRoot(skill: string): string {
  if (typeof skill !== 'string' || !isValidSkillName(skill) || !validateSkillName(skill).valid) {
    throw new Error(`Invalid skill name for skillData scope: ${String(skill)}`);
  }
  const base = normalizePath(CEBIAN_SKILLS_DATA_DIR);
  const root = normalizePath(`${base}/${skill}`);
  if (!root.startsWith(base + '/') || root.slice(base.length + 1).includes('/')) {
    throw new Error(`Invalid skill name for skillData scope: ${skill}`);
  }
  return root;
}

/**
 * 判断某个作用域下、给定权限集合能否调用这个 vfs 方法。挡住原型污染式的方法名
 * （`__proto__`、`constructor` 等），并要求方法名是扁平的（不含点号）。
 *
 * 权限语义（两个作用域互不相通）：
 * - `workspace`：
 *   - `vfs.read` 单独存在：仅允许读类方法（readFile / readdir / stat / exists）
 *   - `vfs.write` 存在：允许全部方法，**自动包含读类**。
 *     理由：skill 已经能在自己的子目录里任意写文件，再禁止它读自己刚写的东西没有
 *     意义，只会逼用户两条权限都写一遍。作用域本身已经是隐私边界。
 * - `data`：只认 `vfs.data`，授予全部方法。`vfs.read` / `vfs.write` 不能访问数据
 *   目录，`vfs.data` 也不能访问会话工作区。
 */
function isVfsCallAllowed(method: string, permissions: string[], scope: VfsScope): boolean {
  if (typeof method !== 'string') return false;
  if (FORBIDDEN_PARTS.has(method)) return false;
  if (method.includes('.')) return false;
  if (!VFS_READ_METHODS.has(method) && !VFS_WRITE_METHODS.has(method)) return false;
  // 认 token 统一走沙箱能力词汇（lib/tools/permissions），不在这里重复比字符串。
  if (scope === 'data') return grantsSkillData(permissions);
  const hasWrite = permissions.some((p) => parsePermission(p)?.kind === 'vfsWrite');
  const hasRead = hasWrite || permissions.some((p) => parsePermission(p)?.kind === 'vfsRead');
  if (VFS_READ_METHODS.has(method)) return hasRead;
  return hasWrite;
}

/**
 * Resolve a skill-supplied relative path to an absolute VFS path, asserting
 * it stays under the given `root`. Throws on:
 *   - non-string input
 *   - absolute paths (`/...`) or `~`-prefixed paths
 *   - paths that, after normalization (`..` resolution), escape the root
 *
 * **允许** `''` / `'.'` / `'./'` 这种归一到 root 本身的输入 —— 对 `readdir`
 * / `stat` 这种目录方法来说，根目录是天然的合法目标；`readFile('.')` /
 * `writeFile('')` 等明显不合理的用法交给底层 VFS 报 EISDIR 之类的明确错误，
 * 不在这一层包办。这一层只负责**安全**（防越界）。
 *
 * skill 调用方写 `'cat.png'` 或 `'subdir/cat.png'`，落地路径会是
 * `<root>/cat.png` 或 `<root>/subdir/cat.png`。
 */
function resolveScopedPath(rel: unknown, root: string, apiName: string): string {
  if (typeof rel !== 'string') {
    throw new Error(`${apiName} path must be a string`);
  }
  // 拒绝绝对路径 / ~ 起手 —— skill 只能传相对路径。
  if (rel.startsWith('/') || rel === '~' || rel.startsWith('~/') || rel.startsWith('~\\')) {
    throw new Error(`${apiName} path must be relative to ${apiName}.cwd, got: ${rel}`);
  }
  const candidate = normalizePath(`${root}/${rel}`);
  // candidate === root 是合法情况（如 readdir('.')）；只拦实际越界。
  if (candidate !== root && !candidate.startsWith(root + '/')) {
    throw new Error(`${apiName} path escapes ${apiName}.cwd: ${rel}`);
  }
  return candidate;
}

// ─── Per-call authorization (background sandbox RPC handler 用) ───

/** 一个 run 在后台记录的权威作用域：权限 + 两个作用域的根（未授予则为 null）。 */
interface VfsRunScopes {
  permissions: string[];
  workspaceRoot: string | null;
  dataRoot: string | null;
}

/** sandbox 发来的一次 vfs 调用里参与授权的字段（全部不可信）。 */
interface VfsCallRequest {
  scope: unknown;
  method: unknown;
  rel: unknown;
}

/**
 * 校验一次 vfs 调用并解析出绝对路径。所有判断都基于后台记录的 `run`，
 * sandbox 消息只提供「选哪个作用域 / 调哪个方法 / 相对路径」：
 * - 未知 scope → 拒（不回落到任一作用域）
 * - 所选作用域没有对应权限 / 未算出根 → 拒（两个作用域的权限互不相通）
 * - 路径规范化后必须落在该作用域根内
 * - 新建路径（writeFile / mkdir）含备份无法打包的字符（反斜杠、控制字符）→ 拒
 * - unlink 指向作用域根本身 → 拒
 *
 * 返回的 `absPath` 仍需调用方在 IO 前按真实文件系统校验（`assertSafeRealPath`）。
 */
function resolveVfsCall(
  call: VfsCallRequest,
  run: VfsRunScopes,
): { apiName: string; absPath: string } {
  if (!isVfsScope(call.scope)) {
    throw new Error(`Unknown vfs scope: ${String(call.scope)}`);
  }
  const scope = call.scope;
  const apiName = SCOPE_API_NAME[scope];
  const method = typeof call.method === 'string' ? call.method : String(call.method);
  const root = scope === 'data' ? run.dataRoot : run.workspaceRoot;
  const required = scope === 'data' ? 'vfs.data' : 'vfs.read or vfs.write';
  if (!root || !isVfsCallAllowed(method, run.permissions, scope)) {
    throw new Error(`${apiName}.${method} not allowed (requires ${required} permission)`);
  }
  const absPath = resolveScopedPath(call.rel, root, apiName);
  // unlink 只删文件：作用域根本身永远不是合法目标（`unlink('.')` 会删掉整个数据目录）。
  // 其它目录由调用方在 IO 前按真实文件类型拦下。
  if (method === 'unlink' && absPath === root) {
    throw new Error(`${apiName}.unlink cannot delete ${apiName}.cwd itself; pass the path of a file inside it`);
  }
  // 备份打包会拒绝含反斜杠 / 控制字符的路径（zip-slip 防护，`isSafeRelPath`），一个这样的
  // 文件会让整个分类备份失败。所以新建路径时用同一个判断先拦下，读 / 删已有文件不受影响。
  if (VFS_CREATE_METHODS.has(method) && absPath !== root && !isSafeRelPath(absPath.slice(1))) {
    throw new Error(
      `${apiName}.${method}: file names may not contain backslashes or control characters, got: ${String(call.rel)}`,
    );
  }
  return { apiName, absPath };
}

/**
 * 在 IO 前按真实文件系统校验 `absPath`（`vfs.findUnsafePathPrefix`，一次逐级遍历），
 * 不通过就抛出给 LLM 看的错误：
 * - 路径经过 symlink → 拒。lightning-fs 会跟随路径上的链接——作用域内只要出现一个指向
 *   外部的链接，纯字符串 containment 就会被绕过。sandbox 代理不暴露建链接的方法，但链接
 *   仍可能经别的写入路径出现。
 * - `creating` 为 `'file'` / `'directory'` 时，已存在的祖先（建目录时含末段自身）必须是
 *   目录（ENOTDIR）。否则会在文件 `state` 「下面」写出 `state/x`：备份收不进去，删掉
 *   `state` 还会连带删掉它。
 */
async function assertSafeRealPath(
  absPath: string,
  apiName: string,
  creating?: 'file' | 'directory',
): Promise<void> {
  const unsafe = await vfs.findUnsafePathPrefix(absPath, creating);
  if (unsafe?.reason === 'symlink') {
    throw new Error(`${apiName} path resolves through a symbolic link, which is not allowed: ${unsafe.path}`);
  }
  if (unsafe?.reason === 'notDirectory') {
    throw new Error(`ENOTDIR: ${apiName} path goes through a file, not a directory: ${unsafe.path}`);
  }
}

/**
 * 确认 unlink 的目标是普通文件。底层 `vfs.unlink` 对目录会连同整棵子树一起删掉，而技能侧
 * `unlink` 的约定是「只删文件」，所以在 IO 前按真实类型拦下目录（目标不存在时 lstat 抛
 * ENOENT，与直接 unlink 的报错一致）。`rel` 只用于报错文案。
 */
async function assertUnlinkTargetIsFile(absPath: string, apiName: string, rel: unknown): Promise<void> {
  const st = await vfs.lstat(absPath);
  if (!st.isFile()) {
    throw new Error(`${apiName}.unlink only deletes regular files, but ${String(rel)} is not a regular file`);
  }
}

// ─── Public API ───

export type { VfsScope, VfsRunScopes };
export { sessionSkillRoot, skillDataRoot, resolveVfsCall, assertSafeRealPath, assertUnlinkTargetIsFile };
