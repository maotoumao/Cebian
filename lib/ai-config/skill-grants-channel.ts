// 技能授权撤销 —— 页面侧入口。
//
// 执行上下文：UX 侧（设置页 / 侧边栏里的导入、备份恢复）。授权的写入只在后台串行执行
// （见 skill-grants-manager），这里把撤权请求发给后台并等它写完。后台不可达或执行失败时
// 直接抛错——调用方据此让导入 / 恢复失败，绝不静默跳过撤权。

import {
  SKILL_GRANTS_REVOKE,
  type RevokeSkillGrantsRequest,
  type RevokeSkillGrantsResponse,
} from './skill-grants';

/** 请求后台撤销技能授权（`'all'` 或技能名列表），后台写入完成后才 resolve。 */
async function revokeSkillGrants(target: string[] | 'all'): Promise<void> {
  if (target !== 'all' && target.length === 0) return;
  const request: RevokeSkillGrantsRequest = { type: SKILL_GRANTS_REVOKE, target };
  let response: RevokeSkillGrantsResponse | undefined;
  try {
    response = await chrome.runtime.sendMessage(request);
  } catch (err) {
    throw new Error(`Failed to revoke skill grants: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response) throw new Error('Failed to revoke skill grants: background did not respond');
  if (!response.ok) throw new Error(`Failed to revoke skill grants: ${response.error}`);
}

export { revokeSkillGrants };
