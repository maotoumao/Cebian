import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  importSkillPackage,
  inspectSkillPackage,
  planImportTargets,
  SkillPackageError,
} from '@/lib/ai-config/skill-transfer';
import { revokeSkillGrants } from '@/lib/ai-config/skill-grants-channel';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';

// 撤权在真实环境经 IPC 交给后台；这里换成可控的 mock。
vi.mock('@/lib/ai-config/skill-grants-channel', () => ({ revokeSkillGrants: vi.fn(async () => {}) }));

describe('planImportTargets — 预览与导入共用的目标名规划', () => {
  it('无冲突沿用原名', () => {
    expect(planImportTargets(['a', 'b'], new Set(['x']), 'rename')).toEqual([
      { sourceDirName: 'a', targetDirName: 'a', conflicts: false, overwrite: false },
      { sourceDirName: 'b', targetDirName: 'b', conflicts: false, overwrite: false },
    ]);
  });

  it('rename：冲突改名为 <名>-N，跳过本地已有的编号', () => {
    const plan = planImportTargets(['foo'], new Set(['foo', 'foo-1']), 'rename');
    expect(plan[0]).toEqual({ sourceDirName: 'foo', targetDirName: 'foo-2', conflicts: true, overwrite: false });
  });

  it('rename：改名不会撞上包里另一个技能的原名，也不会两个技能改成同一个名字', () => {
    const plan = planImportTargets(['foo', 'foo-1', 'bar', 'bar-x'], new Set(['foo', 'bar']), 'rename');
    const targets = plan.map((p) => p.targetDirName);
    expect(targets).toEqual(['foo-2', 'foo-1', 'bar-1', 'bar-x']);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it('overwrite：冲突沿用原名并标记覆盖', () => {
    expect(planImportTargets(['foo', 'new'], new Set(['foo']), 'overwrite')).toEqual([
      { sourceDirName: 'foo', targetDirName: 'foo', conflicts: true, overwrite: true },
      { sourceDirName: 'new', targetDirName: 'new', conflicts: false, overwrite: false },
    ]);
  });

  it('同一输入多次规划结果一致（预告名 = 实际名）', () => {
    const existing = new Set(['foo', 'foo-1']);
    expect(planImportTargets(['foo', 'foo-2'], existing, 'rename')).toEqual(
      planImportTargets(['foo', 'foo-2'], existing, 'rename'),
    );
  });
});

describe('importSkillPackage — 撤权失败的处理', () => {
  const ROOT = normalizePath(CEBIAN_SKILLS_DIR);
  const pkg = () =>
    new Blob([zipSync({ 'SKILL.md': strToU8('---\nname: foo\ndescription: imported\n---\n') })]);

  beforeEach(async () => {
    vi.mocked(revokeSkillGrants).mockReset().mockResolvedValue(undefined);
    await vfs.rm(ROOT, { recursive: true, force: true });
    await vfs.mkdir(`${ROOT}/foo`, { recursive: true });
    await vfs.writeFile(`${ROOT}/foo/SKILL.md`, 'local foo');
  });

  it('预览的目标名与实际导入的目标名一致', async () => {
    const preview = await inspectSkillPackage(pkg());
    const result = await importSkillPackage(pkg(), { conflictStrategy: 'rename' });
    expect(preview.items[0]).toMatchObject({ targetDirName: 'foo-1', conflicts: true });
    expect(result.installed[0].targetDirName).toBe(preview.items[0].targetDirName);
  });

  it('写入前撤权失败 → grantRevokeFailed，什么都没写', async () => {
    vi.mocked(revokeSkillGrants).mockRejectedValueOnce(new Error('unreachable'));
    const err = await importSkillPackage(pkg(), { conflictStrategy: 'rename' }).catch((e: unknown) => e);
    expect((err as SkillPackageError).code).toBe('grantRevokeFailed');
    expect(await vfs.exists(`${ROOT}/foo-1`)).toBe(false);
  });

  it('重命名导入写入成功、收尾撤权失败 → grantCleanupFailed 带实际目标名（不是原名）', async () => {
    vi.mocked(revokeSkillGrants)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('unreachable'));
    const err = await importSkillPackage(pkg(), { conflictStrategy: 'rename' }).catch((e: unknown) => e);
    expect((err as SkillPackageError).code).toBe('grantCleanupFailed');
    expect((err as SkillPackageError).skillNames).toEqual(['foo-1']);
    expect(await vfs.readFile(`${ROOT}/foo-1/SKILL.md`, 'utf8')).toContain('imported');
    expect(await vfs.readFile(`${ROOT}/foo/SKILL.md`, 'utf8')).toBe('local foo');
  });
});
