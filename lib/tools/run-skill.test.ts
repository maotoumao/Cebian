import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { getSkillGrant } from '@/lib/ai-config/skill-grants';
import { clearSkillGrants } from '@/lib/ai-config/skill-grants-manager';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';
import { createSessionRunSkillTool, runSkillGate } from '@/lib/tools/run-skill';
import { runInSandbox } from '@/lib/tools/sandbox-rpc';
import { createPermissionGate } from '@/lib/agent/tool-permissions';

vi.mock('@/lib/i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('@/lib/tools/sandbox-rpc', () => ({
  runInSandbox: vi.fn(async () => ({ ok: true })),
}));

const SKILL = 'snapshot-test';
const SKILL_DIR = `${CEBIAN_SKILLS_DIR}/${SKILL}`;
const SCRIPT = 'scripts/run.js';

function skillMd(permission: string): string {
  return `---\nname: ${SKILL}\ndescription: test\nmetadata:\n  permissions:\n    - ${permission}\n---\nTest`;
}

async function writeSkill(permission: string, script: string): Promise<void> {
  await vfs.rm(SKILL_DIR, { recursive: true, force: true });
  await vfs.mkdir(`${SKILL_DIR}/scripts`, { recursive: true });
  await vfs.writeFile(`${SKILL_DIR}/SKILL.md`, skillMd(permission));
  await vfs.writeFile(`${SKILL_DIR}/${SCRIPT}`, script);
}

describe('runSkillGate 快照绑定', () => {
  beforeEach(async () => {
    fakeBrowser.reset();
    vi.mocked(runInSandbox).mockClear();
    await writeSkill('vfs.read', 'module.exports = "before";');
  });

  it('授权检查后脚本变化则执行失败关闭', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    const checked = await runSkillGate.check(args, 'call-script-changed');
    expect(checked.needsGrant).toBe(true);
    await vfs.writeFile(`${SKILL_DIR}/${SCRIPT}`, 'module.exports = "after";');

    const tool = createSessionRunSkillTool('session-1');
    await expect(tool.execute('call-script-changed', args)).rejects.toThrow(
      /changed while permission approval was pending/i,
    );
  });

  it('授权检查后权限声明变化，点「始终允许」不持久化任何授权', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await runSkillGate.check(args, 'call-always');
    await vfs.writeFile(`${SKILL_DIR}/SKILL.md`, skillMd('chrome.cookies'));

    await runSkillGate.persistGrant(args, 'call-always');

    expect(await getSkillGrant(SKILL)).toBeUndefined();
    runSkillGate.discard?.('call-always');
  });

  it('授权检查后权限变化则执行失败关闭', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await runSkillGate.check(args, 'call-permission-changed');
    await vfs.writeFile(`${SKILL_DIR}/SKILL.md`, skillMd('chrome.cookies'));

    const tool = createSessionRunSkillTool('session-1');
    await expect(tool.execute('call-permission-changed', args)).rejects.toThrow(
      /changed while permission approval was pending/i,
    );
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('授权检查后改用另一脚本则执行失败关闭', async () => {
    const checkedArgs = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await runSkillGate.check(checkedArgs, 'call-script-path-changed');
    await vfs.writeFile(`${SKILL_DIR}/scripts/other.js`, 'module.exports = "before";');

    const tool = createSessionRunSkillTool('session-1');
    await expect(tool.execute('call-script-path-changed', {
      ...checkedArgs,
      script: 'scripts/other.js',
    })).rejects.toThrow(/changed while permission approval was pending/i);
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('内容未变化时正常进入沙箱，并且快照不可重放', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: { value: 1 }, tabId: 1 };
    await runSkillGate.check(args, 'call-unchanged');
    const tool = createSessionRunSkillTool('session-1');

    const result = await tool.execute('call-unchanged', args);

    expect(result.content).toEqual([{ type: 'text', text: '{\n  "ok": true\n}' }]);
    expect(runInSandbox).toHaveBeenCalledTimes(1);
    await expect(tool.execute('call-unchanged', args)).rejects.toThrow(
      /no authorization snapshot/i,
    );
    expect(runInSandbox).toHaveBeenCalledTimes(1);
  });
});

describe('runSkillGate 授权词汇版本', () => {
  beforeEach(async () => {
    fakeBrowser.reset();
  });

  async function seedLegacyGrant(permissions: string[]): Promise<void> {
    await chrome.storage.local.set({
      skillGrants: { [SKILL]: { granted: 'always', permissions, grantedAt: 1 } },
    });
  }

  it('无版本号且含 vfs.data 的旧 always 授权不再自动放行', async () => {
    await writeSkill('vfs.data', 'module.exports = 1;');
    await seedLegacyGrant(['vfs.data']);
    const checked = await runSkillGate.check({ skill: SKILL, script: SCRIPT, args: {}, tabId: 1 }, 'call-legacy-data');
    expect(checked.needsGrant).toBe(true);
    expect(checked.request?.permissions).toEqual(['vfs.data']);
    runSkillGate.discard?.('call-legacy-data');
  });

  it('无版本号、不含新 token 的旧 always 授权照旧放行', async () => {
    await writeSkill('vfs.write', 'module.exports = 1;');
    await seedLegacyGrant(['vfs.write']);
    const checked = await runSkillGate.check({ skill: SKILL, script: SCRIPT, args: {}, tabId: 1 }, 'call-legacy-write');
    expect(checked.needsGrant).toBe(false);
    runSkillGate.discard?.('call-legacy-write');
  });

  it('重新授权后（带版本号）含 vfs.data 的授权自动放行', async () => {
    await writeSkill('vfs.data', 'module.exports = 1;');
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await runSkillGate.check(args, 'call-grant');
    await runSkillGate.persistGrant(args, 'call-grant');
    runSkillGate.discard?.('call-grant');
    const checked = await runSkillGate.check(args, 'call-after-grant');
    expect(checked.needsGrant).toBe(false);
    runSkillGate.discard?.('call-after-grant');
  });
});

describe('runSkillGate 授权卡片与技能身份绑定', () => {
  beforeEach(async () => {
    fakeBrowser.reset();
    await writeSkill('vfs.data', 'module.exports = "old";');
  });

  const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };

  it('卡片弹出后技能被重装成不同内容，再点「始终允许」不会把授权写给新技能', async () => {
    await runSkillGate.check(args, 'call-reinstall');
    await writeSkill('vfs.data', 'module.exports = "new";');
    await runSkillGate.persistGrant(args, 'call-reinstall');
    expect(await getSkillGrant(SKILL)).toBeUndefined();
    runSkillGate.discard?.('call-reinstall');
  });

  it('卡片弹出后技能被删除（期间发生撤权），即使原样装回也不持久化', async () => {
    await runSkillGate.check(args, 'call-revoked');
    await clearSkillGrants([SKILL]);
    await runSkillGate.persistGrant(args, 'call-revoked');
    expect(await getSkillGrant(SKILL)).toBeUndefined();
    runSkillGate.discard?.('call-revoked');
  });

  it('卡片弹出后技能被删除，点「始终允许」不持久化', async () => {
    await runSkillGate.check(args, 'call-deleted');
    await vfs.rm(SKILL_DIR, { recursive: true, force: true });
    await runSkillGate.persistGrant(args, 'call-deleted');
    expect(await getSkillGrant(SKILL)).toBeUndefined();
    runSkillGate.discard?.('call-deleted');
  });

  it('期间撤销的是别的技能 → 不影响本技能持久化（按技能计数）', async () => {
    await runSkillGate.check(args, 'call-other-revoked');
    await clearSkillGrants(['some-other-skill']);
    await runSkillGate.persistGrant(args, 'call-other-revoked');
    expect((await getSkillGrant(SKILL))?.permissions).toEqual(['vfs.data']);
    runSkillGate.discard?.('call-other-revoked');
  });

  it('期间发生整体撤权 → 不持久化', async () => {
    await runSkillGate.check(args, 'call-all-revoked');
    await clearSkillGrants('all');
    await runSkillGate.persistGrant(args, 'call-all-revoked');
    expect(await getSkillGrant(SKILL)).toBeUndefined();
    runSkillGate.discard?.('call-all-revoked');
  });

  it('技能未变、期间无撤权 → 正常持久化', async () => {
    await runSkillGate.check(args, 'call-normal');
    await runSkillGate.persistGrant(args, 'call-normal');
    expect((await getSkillGrant(SKILL))?.permissions).toEqual(['vfs.data']);
    runSkillGate.discard?.('call-normal');
  });
});

describe('executeRunSkill 清理门禁登记', () => {
  beforeEach(async () => {
    fakeBrowser.reset();
    vi.mocked(runInSandbox).mockClear();
    await writeSkill('vfs.data', 'module.exports = 1;');
  });

  const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };

  it('授权后技能被删除：执行阶段解析失败，也会清掉这次调用的快照', async () => {
    await runSkillGate.check(args, 'call-deleted-before-run');
    await vfs.rm(SKILL_DIR, { recursive: true, force: true });
    const tool = createSessionRunSkillTool('session-1');
    await expect(tool.execute('call-deleted-before-run', args)).rejects.toThrow();

    // 装回原样后，同一 toolCallId 已没有快照：执行报无授权快照，「始终允许」也落不了盘。
    await writeSkill('vfs.data', 'module.exports = 1;');
    await expect(tool.execute('call-deleted-before-run', args)).rejects.toThrow(/no authorization snapshot/i);
    await runSkillGate.persistGrant(args, 'call-deleted-before-run');
    expect(await getSkillGrant(SKILL)).toBeUndefined();
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('门禁放行后该轮被中止（框架跳过 execute）：快照被门禁清掉', async () => {
    const gate = createPermissionGate([runSkillGate], vi.fn(async () => 'once' as const));
    const ctrl = new AbortController();
    const context = {
      toolCall: { type: 'toolCall', id: 'call-gate-aborted', name: 'run_skill', arguments: args },
      args,
    } as unknown as Parameters<typeof gate>[0];
    expect(await gate(context, ctrl.signal)).toBeUndefined();
    ctrl.abort();
    const tool = createSessionRunSkillTool('session-1');
    await expect(tool.execute('call-gate-aborted', args)).rejects.toThrow(/no authorization snapshot/i);

    // 对照：未中止时快照保留，execute 正常执行
    const control = { ...context, toolCall: { ...context.toolCall, id: 'call-gate-ok' } } as typeof context;
    expect(await gate(control, new AbortController().signal)).toBeUndefined();
    await expect(tool.execute('call-gate-ok', args)).resolves.toBeDefined();
  });

  it('执行正常结束时解绑门禁挂在 signal 上的 abort 监听', async () => {
    const gate = createPermissionGate([runSkillGate], vi.fn(async () => 'once' as const));
    const ctrl = new AbortController();
    const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');
    const context = {
      toolCall: { type: 'toolCall', id: 'call-release', name: 'run_skill', arguments: args },
      args,
    } as unknown as Parameters<typeof gate>[0];
    await gate(context, ctrl.signal);
    const tool = createSessionRunSkillTool('session-1');
    await tool.execute('call-release', args, ctrl.signal);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('执行等待期间被中止：优先报中止，而不是快照不符', async () => {
    await runSkillGate.check(args, 'call-abort-while-waiting');
    await vfs.writeFile(`${SKILL_DIR}/${SCRIPT}`, 'module.exports = "changed";');
    const ctrl = new AbortController();
    const tool = createSessionRunSkillTool('session-1');
    const pending = tool.execute('call-abort-while-waiting', args, ctrl.signal);
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('执行前已中止：同样清掉快照', async () => {
    await runSkillGate.check(args, 'call-aborted');
    const tool = createSessionRunSkillTool('session-1');
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(tool.execute('call-aborted', args, ctrl.signal)).rejects.toThrow();
    await expect(tool.execute('call-aborted', args)).rejects.toThrow(/no authorization snapshot/i);
  });
});
