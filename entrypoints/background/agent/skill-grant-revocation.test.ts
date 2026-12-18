import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { getSkillGrant, getSkillRevocationStamp, SKILL_GRANTS_REVOKE } from '@/lib/ai-config/skill-grants';
import { setSkillGrant } from '@/lib/ai-config/skill-grants-manager';
import { handleRevokeMessage, skillsRemovedBy } from './skill-grant-revocation';

const ROOT = '/home/user/.cebian/skills';

describe('skillsRemovedBy — 技能删除 / 移走时撤权的判定', () => {
  it('删除技能目录或其 SKILL.md → 撤销该技能', () => {
    expect(skillsRemovedBy({ kind: 'delete', path: `${ROOT}/demo` })).toEqual(['demo']);
    expect(skillsRemovedBy({ kind: 'delete', path: `${ROOT}/demo/SKILL.md` })).toEqual(['demo']);
  });

  it('删除技能内的其它文件 / 写入任何文件 → 不撤权', () => {
    expect(skillsRemovedBy({ kind: 'delete', path: `${ROOT}/demo/scripts/a.js` })).toEqual([]);
    expect(skillsRemovedBy({ kind: 'write', path: `${ROOT}/demo/SKILL.md` })).toEqual([]);
    expect(skillsRemovedBy({ kind: 'delete', path: '/workspaces/x' })).toEqual([]);
    expect(skillsRemovedBy({ kind: 'delete', path: '/home/user/.cebian/skills-data/demo' })).toEqual([]);
  });

  it('删除技能根或其祖先 → 全部撤销', () => {
    expect(skillsRemovedBy({ kind: 'delete', path: ROOT })).toBe('all');
    expect(skillsRemovedBy({ kind: 'delete', path: '/home/user/.cebian' })).toBe('all');
    expect(skillsRemovedBy({ kind: 'delete', path: '/' })).toBe('all');
  });

  it('同名前缀的兄弟目录不算技能根', () => {
    expect(skillsRemovedBy({ kind: 'delete', path: '/home/user/.cebian/skills-old' })).toEqual([]);
  });

  it('改名：旧端被移走、新端被顶替，两边都撤销', () => {
    expect(skillsRemovedBy({ kind: 'rename', oldPath: `${ROOT}/a`, path: `${ROOT}/b` })).toEqual(['a', 'b']);
    expect(skillsRemovedBy({ kind: 'rename', oldPath: '/tmp/x', path: `${ROOT}/b` })).toEqual(['b']);
    expect(skillsRemovedBy({ kind: 'rename', oldPath: `${ROOT}`, path: '/tmp/s' })).toBe('all');
  });
});

describe('handleRevokeMessage — 页面撤权请求的后台响应器', () => {
  beforeEach(async () => {
    fakeBrowser.reset();
    await setSkillGrant('a', ['vfs.data']);
    await setSkillGrant('b', ['vfs.data']);
  });

  const pageSender = (): chrome.runtime.MessageSender => ({
    id: chrome.runtime.id,
    url: chrome.runtime.getURL('/options.html'),
  });

  function send(msg: unknown, sender: chrome.runtime.MessageSender) {
    return new Promise<{ handled: boolean; response: unknown }>((resolve) => {
      let handled = false;
      handled = handleRevokeMessage(msg, sender, (response) => resolve({ handled, response }));
      if (!handled) resolve({ handled, response: undefined });
    });
  }

  it('扩展页面发来的撤权请求：后台写入完成后才回复 ok', async () => {
    const { handled, response } = await send({ type: SKILL_GRANTS_REVOKE, target: ['a'] }, pageSender());
    expect(handled).toBe(true);
    expect(response).toEqual({ ok: true });
    expect(await getSkillGrant('a')).toBeUndefined();
    expect(await getSkillGrant('b')).toBeDefined();
    expect(await getSkillRevocationStamp('a')).toEqual({ all: 0, skill: 1 });
  });

  it("'all' 整体撤权", async () => {
    const { response } = await send({ type: SKILL_GRANTS_REVOKE, target: 'all' }, pageSender());
    expect(response).toEqual({ ok: true });
    expect(await getSkillGrant('b')).toBeUndefined();
  });

  it('拒绝内容脚本发来的请求', async () => {
    const { response } = await send(
      { type: SKILL_GRANTS_REVOKE, target: ['a'] },
      { id: chrome.runtime.id, url: 'https://example.com/' },
    );
    expect(response).toMatchObject({ ok: false });
    expect(await getSkillGrant('a')).toBeDefined();
  });

  it('拒绝畸形目标', async () => {
    const { response } = await send({ type: SKILL_GRANTS_REVOKE, target: [1] }, pageSender());
    expect(response).toMatchObject({ ok: false });
  });

  it('其它消息交给别的监听器', async () => {
    const { handled } = await send({ type: 'sandbox:run' }, pageSender());
    expect(handled).toBe(false);
  });
});
