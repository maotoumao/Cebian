// 「旧授权清理失败」的提示与重试（页面侧）。
//
// 导入技能 / 恢复备份时，数据已写入但写入后的撤权失败：提示用户，并提供「重试清理」——
// 只对实际写入的目标重试撤权，不重复导入或恢复（重命名导入时目标名与原名不同，重新导入
// 会再生成一份）。重试仍失败就再次弹出同样的提示。

import { toast } from 'sonner';
import { t } from '@/lib/i18n';
import { revokeSkillGrants } from '@/lib/ai-config/skill-grants-channel';

/** 弹出清理失败提示（不自动消失），带「重试清理」按钮。 */
function showGrantCleanupRetry(message: string, target: readonly string[] | 'all'): void {
  toast.error(message, {
    duration: Infinity,
    action: {
      label: t('settings.grantCleanup.retry'),
      onClick: () => {
        revokeSkillGrants(target === 'all' ? 'all' : [...target]).then(
          () => toast.success(t('settings.grantCleanup.done')),
          () => showGrantCleanupRetry(message, target),
        );
      },
    },
  });
}

export { showGrantCleanupRetry };
