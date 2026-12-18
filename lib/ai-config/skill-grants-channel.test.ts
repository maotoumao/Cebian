import { afterEach, describe, expect, it, vi } from 'vitest';
import { SKILL_GRANTS_REVOKE } from '@/lib/ai-config/skill-grants';
import { revokeSkillGrants } from '@/lib/ai-config/skill-grants-channel';

describe('revokeSkillGrants — 页面侧撤权入口', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('把撤权请求发给后台，后台回复 ok 才 resolve', async () => {
    const send = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true } as never);
    await revokeSkillGrants(['a', 'b']);
    expect(send).toHaveBeenCalledWith({ type: SKILL_GRANTS_REVOKE, target: ['a', 'b'] });
  });

  it('空列表不发消息', async () => {
    const send = vi.spyOn(chrome.runtime, 'sendMessage');
    await revokeSkillGrants([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('后台不可达 / 无回复 / 回复失败 → 抛错，绝不静默跳过', async () => {
    vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('Receiving end does not exist.'));
    await expect(revokeSkillGrants('all')).rejects.toThrow(/Receiving end does not exist/);
    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce(undefined as never);
    await expect(revokeSkillGrants('all')).rejects.toThrow(/did not respond/);
    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({ ok: false, error: 'boom' } as never);
    await expect(revokeSkillGrants(['a'])).rejects.toThrow(/boom/);
  });
});
