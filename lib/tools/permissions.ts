// 沙箱能力词汇（sandbox capability vocabulary）。
//
// 权限 token 的本质是「沙箱在执行时被授予的能力」——每个 token 对应沙箱里
// 一个实打实的能力开关（暴露 `vfs` / `skillData` / `bgFetch` / chrome 代理 / `executeInPage`）。
// 这层是**全代码库唯一**做权限字符串匹配的地方：所有 `=== 'vfs.read'` /
// `startsWith('chrome.')` / `startsWith('bgFetch:')` 都收敛到 `parsePermission`。
//
// 词汇与「谁触发」无关——今天唯一的生产者是 skill 的 `metadata.permissions`，
// 但未来给 `chrome_api` 等工具加执行前授权时可复用同一套 token，因此命名不带
// `skill`。能力的「派生」（构造沙箱 global / 计算 vfsRoot）是沙箱专属逻辑，留在
// `sandbox-rpc.ts` / `sandbox/main.ts`，不进本模块。
//
// 公共 API 见文件末尾。

import { CHROME_API_WHITELIST } from './chrome-api-whitelist';
import { assertNever } from '@/lib/utils';

// ─── 判别联合 ───

/**
 * 一条权限 token 解析后的结构化形态。`parsePermission` 是唯一构造点。
 * - `chrome` 的 `namespace` 保持 string：本层只判**形状**，「该 namespace
 *   是否在白名单」是 `isPermissionAllowed` / 运行时校验的职责，两者解耦。
 * - `bgFetch` 的 `pattern` 省略表示 bare `bgFetch`（任意 http(s) URL）。
 */
type Permission =
  | { kind: 'pageExecuteJs' }
  | { kind: 'vfsRead' }
  | { kind: 'vfsWrite' }
  | { kind: 'vfsData' }
  | { kind: 'bgFetch'; pattern?: string }
  | { kind: 'chrome'; namespace: string };

// chrome.<ns> token 的形状校验：ns 必须以字母起手、仅含字母数字。
const CHROME_TOKEN_RE = /^chrome\.([a-zA-Z][a-zA-Z0-9]*)$/;

/**
 * 把单个原始 token 解析成 `Permission`。形状不合法（未知 token、`bgFetch:`
 * 空 pattern 等 malformed 输入）返回 `null`，由调用方决定如何处理（描述层
 * 原样回显、校验层判为不允许）。
 *
 * 注意：本函数**不**校验 chrome namespace 是否在白名单内——`chrome.foo` 只要
 * 形状合法就解析成 `{ kind: 'chrome', namespace: 'foo' }`。有效性查 `isPermissionAllowed`。
 */
function parsePermission(raw: string): Permission | null {
  if (raw === 'page.executeJs') return { kind: 'pageExecuteJs' };
  if (raw === 'vfs.read') return { kind: 'vfsRead' };
  if (raw === 'vfs.write') return { kind: 'vfsWrite' };
  if (raw === 'vfs.data') return { kind: 'vfsData' };

  if (raw === 'bgFetch') return { kind: 'bgFetch' };
  if (raw.startsWith('bgFetch:')) {
    const pattern = raw.slice('bgFetch:'.length);
    // 空 pattern（`bgFetch:`）是 malformed —— 落到 null 而非伪装成 bare bgFetch。
    if (pattern) return { kind: 'bgFetch', pattern };
    return null;
  }

  const chromeMatch = CHROME_TOKEN_RE.exec(raw);
  if (chromeMatch) return { kind: 'chrome', namespace: chromeMatch[1] };

  return null;
}

// ─── 校验 ───

/**
 * 判断一条 token 是否为运行时允许的权限。固定 token（page.executeJs / vfs.* /
 * bgFetch[:pattern]）只要形状合法即允许；`chrome.<ns>` 还需 `<ns>` 落在
 * `CHROME_API_WHITELIST`（唯一真值源）。
 *
 * hasOwnProperty 守卫：避免把继承名（`chrome.constructor` / `chrome.toString`）
 * 误判为合法权限。
 */
function isPermissionAllowed(raw: string): boolean {
  const perm = parsePermission(raw);
  if (!perm) return false;
  if (perm.kind === 'chrome') {
    return Object.prototype.hasOwnProperty.call(CHROME_API_WHITELIST, perm.namespace);
  }
  return true;
}

// ─── 分类 ───

/**
 * 权限的安全属性：能运行代码或读取用户状态的归 `sensitive`（UI 据此渲染
 * destructive badge，与沙箱运行时的对待方式对齐）。`page.executeJs` 与任意
 * `chrome.<ns>` 都属敏感；vfs.* / bgFetch 作用域受限，归 `normal`。
 *
 * 未知 token（parse 为 null）保守归 `normal`——它本就不会被授予能力。
 * switch 用穷尽检查（assertNever）：将来新增一种 kind 必须在此显式决定
 * 敏感与否，漏掉则编译失败，不会静默落到 `normal`。
 */
function classifyPermission(raw: string): 'sensitive' | 'normal' {
  const perm = parsePermission(raw);
  if (!perm) return 'normal';
  switch (perm.kind) {
    case 'pageExecuteJs':
    case 'chrome':
      return 'sensitive';
    case 'vfsRead':
    case 'vfsWrite':
    case 'vfsData':
    case 'bgFetch':
      return 'normal';
    default:
      return assertNever(perm);
  }
}

// ─── 词汇版本（持久化授权的有效性判定） ───

/**
 * 权限词汇版本号。每当一个原本未知的 token 获得含义（新增一种能力），就把它 +1，
 * 并在 `permissionIntroducedIn` 里登记该 token 从哪个版本起有含义。
 *
 * 为什么需要：旧版本对未知 token 不报错，用户「始终允许」时会把它原样存进授权。
 * 升级后同名 token 变成真实能力，那条旧授权就会在用户从未看过对应说明的情况下
 * 自动生效。持久化授权记下写入时的版本，读取时据此作废这类授权（见
 * lib/ai-config/skill-grants）。
 */
const PERMISSION_VOCABULARY_VERSION = 1;

/**
 * 该 token 从哪个词汇版本起有含义。0 = 版本化之前就已存在（或至今未知——未知 token
 * 本就不授予任何能力）。switch 穷尽：新增 kind 时必须显式登记。
 */
function permissionIntroducedIn(raw: string): number {
  const perm = parsePermission(raw);
  if (!perm) return 0;
  switch (perm.kind) {
    case 'vfsData':
      return 1;
    case 'pageExecuteJs':
    case 'vfsRead':
    case 'vfsWrite':
    case 'bgFetch':
    case 'chrome':
      return 0;
    default:
      return assertNever(perm);
  }
}

// ─── Per-run 能力反查（后台 sandbox RPC handler 用） ───

/**
 * 该 run 的权限是否授予 `chrome.<namespace>`——声明 `chrome.<ns>` 即授予该
 * namespace 下所有白名单方法（方法级白名单由 `isChromeCallAllowed` 另行把关）。
 * handler 用它按权威 permissions 反查，不信任 sandbox 消息自称的能力
 */
function grantsChromeNamespace(permissions: string[], namespace: string): boolean {
  return permissions.some((p) => {
    const perm = parsePermission(p);
    return perm?.kind === 'chrome' && perm.namespace === namespace;
  });
}

/** 该 run 的权限是否授予 page.executeJs（executeInPage 能力开关） */
function grantsPageExec(permissions: string[]): boolean {
  return permissions.some((p) => parsePermission(p)?.kind === 'pageExecuteJs');
}

/** 该 run 的权限是否授予会话工作区 vfs（`vfs.read` / `vfs.write` 任一） */
function grantsWorkspaceVfs(permissions: string[]): boolean {
  return permissions.some((p) => {
    const kind = parsePermission(p)?.kind;
    return kind === 'vfsRead' || kind === 'vfsWrite';
  });
}

/** 该 run 的权限是否授予技能持久数据目录（`vfs.data`，skillData 能力开关） */
function grantsSkillData(permissions: string[]): boolean {
  return permissions.some((p) => parsePermission(p)?.kind === 'vfsData');
}

// ─── Public API ───

export type { Permission };
export {
  parsePermission,
  isPermissionAllowed,
  classifyPermission,
  PERMISSION_VOCABULARY_VERSION,
  permissionIntroducedIn,
  grantsChromeNamespace,
  grantsPageExec,
  grantsWorkspaceVfs,
  grantsSkillData,
};
