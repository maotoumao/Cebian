import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { RestoreError, restoreBackup, skillsReplacedByRestore } from '@/lib/backup/restore';
import { SKILLS_PROMPTS_ROOTS, MEMORIES_ROOTS, vfsPathToKey } from '@/lib/backup/payload-format';
import { packArchive } from '@/lib/backup/archive';
import { restoreVfs } from '@/lib/backup/sources/vfs';
import { BACKUP_FORMAT_VERSION, type BackupManifest } from '@/lib/backup/types';
import { getSkillGrant, getSkillRevocationStamp, type RevocationStamp } from '@/lib/ai-config/skill-grants';
import { setSkillGrant } from '@/lib/ai-config/skill-grants-manager';
import { revokeSkillGrants } from '@/lib/ai-config/skill-grants-channel';
import { vfs } from '@/lib/persistence/vfs';
import { prepareSessionsRestore, restoreSessions } from '@/lib/backup/sources/sessions';
import { restoreStorage } from '@/lib/backup/sources/storage';

// 页面侧撤权在真实环境里经 IPC 交给后台执行；测试里直接调用后台写入方。
vi.mock('@/lib/ai-config/skill-grants-channel', async () => {
  const { clearSkillGrants } = await import('@/lib/ai-config/skill-grants-manager');
  return { revokeSkillGrants: vi.fn((target: string[] | 'all') => clearSkillGrants(target)) };
});

// 探针：在文件写完、restoreVfs 返回之前执行，模拟「恢复期间」发生的授权操作。
const probe = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }));
vi.mock('@/lib/backup/sources/vfs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backup/sources/vfs')>();
  return {
    ...actual,
    restoreVfs: vi.fn(async (...args: Parameters<typeof actual.restoreVfs>) => {
      const result = await actual.restoreVfs(...args);
      await probe.during?.();
      return result;
    }),
  };
});

// 会话写回在真实环境里经 IPC 交给后台；这里只看页面侧编排的调用顺序。
const leaseFinish = vi.hoisted(() => vi.fn(() => {}));
vi.mock('@/lib/backup/sources/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backup/sources/sessions')>();
  return {
    ...actual,
    prepareSessionsRestore: vi.fn(async () => ({ nonce: 'nonce-1', assertActive: () => {}, finish: leaseFinish })),
    restoreSessions: vi.fn(async () => ({ written: 1, skipped: 0, cleared: false })),
  };
});
vi.mock('@/lib/backup/sources/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backup/sources/storage')>();
  return { ...actual, restoreStorage: vi.fn(actual.restoreStorage) };
});

const SKILLS = '/home/user/.cebian/skills';
const KEYS = [
  vfsPathToKey(`${SKILLS}/alpha/SKILL.md`),
  vfsPathToKey(`${SKILLS}/alpha/scripts/run.js`),
  vfsPathToKey(`${SKILLS}/beta/SKILL.md`),
  vfsPathToKey('/home/user/.cebian/skills-data/gamma/state.json'),
  vfsPathToKey('/home/user/.cebian/prompts/p.md'),
  'config.json',
];

describe('skillsReplacedByRestore — 备份恢复撤销技能授权', () => {
  it('replace 恢复技能根 → 全部撤销', () => {
    expect(skillsReplacedByRestore(KEYS, SKILLS_PROMPTS_ROOTS, 'replace')).toBe('all');
  });

  it('merge 撤销备份里出现的技能目录与技能数据目录对应的技能；提示词不触发', () => {
    expect(skillsReplacedByRestore(KEYS, SKILLS_PROMPTS_ROOTS, 'merge')).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('只带入某技能的数据（不含技能定义）也撤销该技能', () => {
    const dataOnly = [vfsPathToKey('/home/user/.cebian/skills-data/alpha/state.json')];
    expect(skillsReplacedByRestore(dataOnly, SKILLS_PROMPTS_ROOTS, 'merge')).toEqual(['alpha']);
  });

  it('旧备份没声明 skills-data 根 → 其中的数据 key 不恢复，也不触发撤权', () => {
    const legacyRoots = ['/home/user/.cebian/skills', '/home/user/.cebian/prompts'];
    expect(skillsReplacedByRestore(KEYS, legacyRoots, 'merge')).toEqual(['alpha', 'beta']);
  });

  it('本次恢复不含技能根与技能数据根 → 不撤', () => {
    expect(skillsReplacedByRestore(KEYS, MEMORIES_ROOTS, 'replace')).toEqual([]);
    expect(skillsReplacedByRestore(KEYS, ['/home/user/.cebian/prompts'], 'merge')).toEqual([]);
  });
});

describe('restoreBackup — 恢复前后各撤一次权', () => {
  const ALPHA_MD = `${SKILLS}/alpha/SKILL.md`;
  const enc = new TextEncoder();

  /** 只含 alpha/SKILL.md 的技能备份。`dropFromArchive`：manifest / 索引照常声明 2 个文件，
   *  但归档里少了 beta/SKILL.md（模拟截断的备份）；`fileCount` 可单独篡改声明数。 */
  async function backupWithAlpha({
    settingsIncluded = false,
    dropFromArchive = false,
    fileCount,
  }: { settingsIncluded?: boolean; dropFromArchive?: boolean; fileCount?: number } = {}): Promise<Uint8Array> {
    const betaKey = vfsPathToKey(`${SKILLS}/beta/SKILL.md`);
    const index: Record<string, number> = { [vfsPathToKey(ALPHA_MD)]: Date.now() + 60_000 };
    if (dropFromArchive) index[betaKey] = Date.now() + 60_000;
    const declaredCount = fileCount ?? Object.keys(index).length;
    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      app: 'cebian',
      appVersion: '1.8.4',
      createdAt: 1,
      name: 'probe',
      description: '',
      encrypted: false,
      categories: {
        sessions: { included: false },
        settings: { included: settingsIncluded },
        credentials: { included: false },
        skillsPrompts: { included: true, fileCount: declaredCount },
        memories: { included: false },
      },
      vfs: { skillsPrompts: { roots: SKILLS_PROMPTS_ROOTS, fileCount: declaredCount } },
    } as BackupManifest;
    return packArchive({
      manifest,
      files: {
        [vfsPathToKey(ALPHA_MD)]: enc.encode('---\nname: alpha\ndescription: from backup\n---\n'),
        'vfs-index.json': enc.encode(JSON.stringify(index)),
      },
    });
  }

  beforeEach(async () => {
    fakeBrowser.reset();
    probe.during = null;
    vi.mocked(revokeSkillGrants).mockClear();
    vi.mocked(restoreVfs).mockClear();
    await vfs.rm(`${SKILLS}/alpha`, { recursive: true, force: true });
    await vfs.mkdir(`${SKILLS}/alpha`, { recursive: true });
    await vfs.writeFile(ALPHA_MD, '---\nname: alpha\ndescription: local\n---\n');
    await setSkillGrant('alpha', ['vfs.data']);
  });

  it('恢复期间被点出的「始终允许」不会留下：已落盘的被写后撤权删掉，未回答的卡片之后也落不了盘', async () => {
    let pending: RevocationStamp | undefined;
    probe.during = async () => {
      // 恢复开始前的撤权已生效
      expect(await getSkillGrant('alpha')).toBeUndefined();
      // 恢复期间：一张卡片被点了「始终允许」并落盘；另一张卡片弹出后还没回答
      const stamp = await getSkillRevocationStamp('alpha');
      expect(await setSkillGrant('alpha', ['vfs.data'], { observed: stamp })).toBe(true);
      pending = await getSkillRevocationStamp('alpha');
    };

    await restoreBackup(await backupWithAlpha(), undefined, { strategy: 'merge', categories: ['skillsPrompts'] });

    expect(vi.mocked(revokeSkillGrants).mock.calls).toEqual([[['alpha']], [['alpha']]]);
    expect(await getSkillGrant('alpha')).toBeUndefined();
    expect(await setSkillGrant('alpha', ['vfs.data'], { observed: pending })).toBe(false);
    expect(await vfs.readFile(ALPHA_MD, 'utf8')).toContain('from backup');
  });

  it('写入前撤权失败（后台不可达）→ 恢复中止（grantRevokeFailed），本地文件不动', async () => {
    vi.mocked(revokeSkillGrants).mockRejectedValueOnce(new Error('Failed to revoke skill grants: unreachable'));
    const err = await restoreBackup(await backupWithAlpha(), undefined, { strategy: 'merge', categories: ['skillsPrompts'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect((err as RestoreError).code).toBe('grantRevokeFailed');
    expect(restoreVfs).not.toHaveBeenCalled();
    expect(await vfs.readFile(ALPHA_MD, 'utf8')).toContain('local');
  });

  it('数据写入成功、写后撤权失败 → grantCleanupFailed（不是「恢复失败」），文件已恢复', async () => {
    vi.mocked(revokeSkillGrants)
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('unreachable'));
    const err = await restoreBackup(await backupWithAlpha(), undefined, { strategy: 'merge', categories: ['skillsPrompts'] })
      .catch((e: unknown) => e);
    expect((err as RestoreError).code).toBe('grantCleanupFailed');
    // 重试只需对这些目标撤权，不必重新恢复
    expect((err as RestoreError).revokeTarget).toEqual(['alpha']);
    // 已完成的恢复结果随错误带出，UI 据此提示是否有跳过的内容
    expect((err as RestoreError).result?.vfs).toBeDefined();
    expect(await vfs.readFile(ALPHA_MD, 'utf8')).toContain('from backup');
  });

  it('写入失败且随后撤权也失败 → 报原始写入错误', async () => {
    vi.mocked(restoreVfs).mockRejectedValueOnce(new Error('disk full'));
    vi.mocked(revokeSkillGrants)
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('unreachable'));
    await expect(
      restoreBackup(await backupWithAlpha(), undefined, { strategy: 'merge', categories: ['skillsPrompts'] }),
    ).rejects.toThrow(/disk full/);
  });

  it.each([
    ['索引里有、归档里缺', { dropFromArchive: true }],
    ['声明的文件数与归档不符', { fileCount: 3 }],
  ] as const)('VFS 文件不完整（%s）→ corruptBackup：不撤权、不清空本地根', async (_label, opts) => {
    await vfs.mkdir(`${SKILLS}/local-only`, { recursive: true });
    await vfs.writeFile(`${SKILLS}/local-only/SKILL.md`, 'keep me');
    const err = await restoreBackup(await backupWithAlpha(opts), undefined, { strategy: 'replace', categories: ['skillsPrompts'] })
      .catch((e: unknown) => e);
    expect((err as RestoreError).code).toBe('corruptBackup');
    expect(revokeSkillGrants).not.toHaveBeenCalled();
    expect(restoreVfs).not.toHaveBeenCalled();
    expect(await vfs.readFile(`${SKILLS}/local-only/SKILL.md`, 'utf8')).toBe('keep me');
    expect(await getSkillGrant('alpha')).toBeDefined();
  });

  it('损坏的备份（缺 config.json）在撤权之前就被拒绝，授权不动', async () => {
    // manifest 声明包含 settings，却没有 config.json
    const broken = await backupWithAlpha({ settingsIncluded: true });
    const err2 = await restoreBackup(broken, undefined, { strategy: 'merge', categories: ['skillsPrompts', 'settings'] })
      .catch((e: unknown) => e);
    expect((err2 as RestoreError).code).toBe('corruptBackup');
    expect(revokeSkillGrants).not.toHaveBeenCalled();
    expect(await getSkillGrant('alpha')).toBeDefined();
  });

  it('文件恢复中途失败 → 仍会撤第二次权', async () => {
    vi.mocked(restoreVfs).mockRejectedValueOnce(new Error('disk full'));
    await expect(
      restoreBackup(await backupWithAlpha(), undefined, { strategy: 'merge', categories: ['skillsPrompts'] }),
    ).rejects.toThrow(/disk full/);
    expect(vi.mocked(revokeSkillGrants)).toHaveBeenCalledTimes(2);
  });
});

