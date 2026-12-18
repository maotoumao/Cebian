/**
 * 技能授权的后台撤权入口：技能被删除 / 移走时撤销它的「始终允许」授权，并响应页面
 * （导入、备份恢复）发来的撤权请求。授权的写入只在后台串行执行（见 skill-grants-manager）。
 *
 * 授权以技能文件夹名为 key。若删掉技能后再装一个同名技能（导入、手建、agent 写入、
 * 从别处改名过来），旧授权会被新代码直接继承——新技能可能声明同样的权限却做完全
 * 不同的事，尤其能读到旧技能留在 `skills-data/<name>/` 里的数据。所以在技能消失的
 * 那一刻就撤权，之后同名重装必须重新确认。
 *
 * 删除可能来自任何上下文（设置页文件树、VFS 页、agent 的 fs 工具、备份恢复），
 * 全部经 `vfs.onChange` 的跨上下文广播汇到后台，只在后台订阅一次，避免每个打开的
 * 页面都各撤一遍。导入 / 备份恢复另经 skill-grants-channel 请求后台显式撤权。
 */

import { vfs, normalizePath, type VfsChangeEvent } from '@/lib/persistence/vfs';
import { SKILL_ENTRY_FILE } from '@/lib/persistence/vfs-paths';
import { clearSkillGrants } from '@/lib/ai-config/skill-grants-manager';
import {
  SKILL_GRANTS_REVOKE,
  type RevokeSkillGrantsRequest,
  type RevokeSkillGrantsResponse,
} from '@/lib/ai-config/skill-grants';
import { isExtensionPageSender } from '@/lib/ipc/sender';
import { SKILLS_ROOT, skillNameOfPath } from '@/lib/ai-config/skill-paths';

/** 某个路径「不再是原来那个东西」（被删 / 被移走 / 被别的东西移入顶替）时，受影响的技能。
 *  `'all'` = 技能根本身或其祖先受影响。 */
function skillsAffectedByPath(rawPath: string): string[] | 'all' {
  const path = normalizePath(rawPath);
  if (path === SKILLS_ROOT || path === '/' || SKILLS_ROOT.startsWith(path + '/')) return 'all';
  const skill = skillNameOfPath(path);
  if (!skill) return [];
  // 技能目录本身，或它的入口文件（SKILL.md 消失 = 技能消失；再写回即同名重装）。
  const dir = `${SKILLS_ROOT}/${skill}`;
  return path === dir || path === `${dir}/${SKILL_ENTRY_FILE}` ? [skill] : [];
}

/**
 * 一条 VFS 变更事件导致需要撤权的技能。`write` 不撤权（编辑技能内容沿用既有设计：
 * 权限声明变化时授权自动失配）；`delete` 看被删路径；`rename` 新旧两端都看——旧端
 * 技能被移走，新端被别的内容顶替。
 */
function skillsRemovedBy(event: VfsChangeEvent): string[] | 'all' {
  if (event.kind === 'write') return [];
  const paths = event.kind === 'rename' ? [event.oldPath, event.path] : [event.path];
  const names = new Set<string>();
  for (const p of paths) {
    const affected = skillsAffectedByPath(p);
    if (affected === 'all') return 'all';
    for (const name of affected) names.add(name);
  }
  return [...names];
}

/** 撤权请求的目标是否合法：`'all'` 或字符串数组。 */
function isRevokeTarget(target: unknown): target is RevokeSkillGrantsRequest['target'] {
  return target === 'all' || (Array.isArray(target) && target.every((name) => typeof name === 'string'));
}

/**
 * 处理一条 runtime 消息：是撤权请求则执行并回复，返回 true（异步响应）；否则返回 false
 * 交给其它监听器。只接受扩展自身页面发来的请求（撤权本身无害，但不让内容脚本触发写入）。
 */
function handleRevokeMessage(
  msg: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (resp: RevokeSkillGrantsResponse) => void,
): boolean {
  if ((msg as { type?: unknown } | null)?.type !== SKILL_GRANTS_REVOKE) return false;
  const { target } = msg as RevokeSkillGrantsRequest;
  if (!isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: 'skill grant revocation is only accepted from extension pages' });
    return true;
  }
  if (!isRevokeTarget(target)) {
    sendResponse({ ok: false, error: 'invalid revocation target' });
    return true;
  }
  clearSkillGrants(target).then(
    () => sendResponse({ ok: true }),
    (err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
  );
  return true;
}

/** 订阅 VFS 变更（技能被删除 / 移走时撤权）并注册页面撤权请求的响应器。在 background
 *  启动时同步调用一次。 */
function setupSkillGrantRevocation(): void {
  vfs.onChange((event) => {
    const removed = skillsRemovedBy(event);
    if (removed !== 'all' && removed.length === 0) return;
    clearSkillGrants(removed).catch((err) =>
      console.warn('[skill-grants] failed to revoke grants after skill removal:', err),
    );
  });
  chrome.runtime.onMessage.addListener(handleRevokeMessage);
}

export { skillsRemovedBy, handleRevokeMessage, setupSkillGrantRevocation };
