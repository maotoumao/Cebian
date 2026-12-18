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

describe('restoreBackup — VFS 完整性校验（两处文件数 / 声明根）', () => {
  const enc = new TextEncoder();
  const DATA = '/home/user/.cebian/skills-data';
  const PROMPTS = '/home/user/.cebian/prompts';
  const LOCAL_MD = `${SKILLS}/local-only/SKILL.md`;
  const LOCAL_DATA = `${DATA}/local-only/state.json`;

  /** 构造只含「技能与提示词」分类的备份；`summaryCount` / `vfsCount` 分别是预览用的
   *  categories 计数和 manifest.vfs 计数（传 undefined 表示缺省该字段）。 */
  async function buildBackup({
    files,
    roots = SKILLS_PROMPTS_ROOTS,
    summaryCount,
    vfsCount,
  }: {
    files: Record<string, string>;
    roots?: string[];
    summaryCount?: number;
    vfsCount?: number;
  }): Promise<Uint8Array> {
    const index = Object.fromEntries(Object.keys(files).map((k) => [vfsPathToKey(k), Date.now() + 60_000]));
    const manifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      app: 'cebian',
      appVersion: '1.8.4',
      createdAt: 1,
      name: 'integrity',
      description: '',
      encrypted: false,
      categories: {
        sessions: { included: false },
        settings: { included: false },
        credentials: { included: false },
        skillsPrompts: { included: true, ...(summaryCount === undefined ? {} : { fileCount: summaryCount }) },
        memories: { included: false },
      },
      vfs: { skillsPrompts: { roots, ...(vfsCount === undefined ? {} : { fileCount: vfsCount }) } },
    } as unknown as BackupManifest;
    const payload: Record<string, Uint8Array> = { 'vfs-index.json': enc.encode(JSON.stringify(index)) };
    for (const [path, content] of Object.entries(files)) payload[vfsPathToKey(path)] = enc.encode(content);
    return packArchive({ manifest, files: payload });
  }

  const restore = (zip: Uint8Array, strategy: 'merge' | 'replace') =>
    restoreBackup(zip, undefined, { strategy, categories: ['skillsPrompts'] }).catch((e: unknown) => e);

  beforeEach(async () => {
    fakeBrowser.reset();
    vi.mocked(revokeSkillGrants).mockClear();
    vi.mocked(restoreVfs).mockClear();
    for (const root of [SKILLS, DATA, PROMPTS]) await vfs.rm(root, { recursive: true, force: true });
    await vfs.mkdir(`${SKILLS}/local-only`, { recursive: true });
    await vfs.writeFile(LOCAL_MD, 'keep me');
    await vfs.mkdir(`${DATA}/local-only`, { recursive: true });
    await vfs.writeFile(LOCAL_DATA, 'keep data');
  });

  async function expectRejectedUntouched(err: unknown) {
    expect(err).toBeInstanceOf(RestoreError);
    expect((err as RestoreError).code).toBe('corruptBackup');
    expect(revokeSkillGrants).not.toHaveBeenCalled();
    expect(restoreVfs).not.toHaveBeenCalled();
    expect(await vfs.readFile(LOCAL_MD, 'utf8')).toBe('keep me');
    expect(await vfs.readFile(LOCAL_DATA, 'utf8')).toBe('keep data');
  }

  it('预览声明 1 个文件、vfs 声明 0、归档为空 → replace 被拒，不清空三个根', async () => {
    await expectRejectedUntouched(await restore(await buildBackup({ files: {}, summaryCount: 1, vfsCount: 0 }), 'replace'));
  });

  it('只有预览计数（vfs 缺 fileCount）且与归档不符 → 被拒', async () => {
    await expectRejectedUntouched(await restore(await buildBackup({ files: {}, summaryCount: 1 }), 'replace'));
  });

  it.each([
    ['字符串', '1'],
    ['负数', -1],
    ['NaN（JSON 序列化后为 null）', Number.NaN],
    ['小数', 0.5],
  ] as const)('预览计数不是非负安全整数（%s）、vfs 计数 0、归档为空 → replace 被拒', async (_label, bad) => {
    const zip = await buildBackup({ files: {}, summaryCount: bad as unknown as number, vfsCount: 0 });
    await expectRejectedUntouched(await restore(zip, 'replace'));
  });

  it('vfs 计数非法（字符串）同样被拒', async () => {
    const zip = await buildBackup({ files: {}, summaryCount: 0, vfsCount: '0' as unknown as number });
    await expectRejectedUntouched(await restore(zip, 'replace'));
  });

  it('merge 下残缺的包同样被拒', async () => {
    const zip = await buildBackup({ files: { [`${SKILLS}/alpha/SKILL.md`]: 'a' }, summaryCount: 2, vfsCount: 2 });
    await expectRejectedUntouched(await restore(zip, 'merge'));
  });

  it('旧备份（声明里没有 skills-data）通过校验，replace 不动本地 skills-data', async () => {
    const zip = await buildBackup({
      files: { [`${SKILLS}/alpha/SKILL.md`]: 'a', [`${PROMPTS}/p.md`]: 'p' },
      roots: [SKILLS, PROMPTS],
      summaryCount: 2,
      vfsCount: 2,
    });
    expect(await restore(zip, 'replace')).toEqual(expect.objectContaining({ vfs: expect.anything() }));
    expect(await vfs.readFile(`${SKILLS}/alpha/SKILL.md`, 'utf8')).toBe('a');
    expect(await vfs.exists(LOCAL_MD)).toBe(false);
    expect(await vfs.readFile(LOCAL_DATA, 'utf8')).toBe('keep data');
  });

  it('前向兼容：备份声明了本版本不认识的根，其下文件计入文件数但不写入', async () => {
    const FUTURE = '/home/user/.cebian/skills-future';
    const zip = await buildBackup({
      files: { [`${SKILLS}/alpha/SKILL.md`]: 'a', [`${FUTURE}/x.json`]: 'x' },
      roots: [...SKILLS_PROMPTS_ROOTS, FUTURE],
      summaryCount: 2,
      vfsCount: 2,
    });
    expect(await restore(zip, 'merge')).toEqual(expect.objectContaining({ vfs: expect.anything() }));
    expect(await vfs.readFile(`${SKILLS}/alpha/SKILL.md`, 'utf8')).toBe('a');
    expect(await vfs.exists(`${FUTURE}/x.json`)).toBe(false);
  });
});

describe('restoreBackup — 会话恢复先进入独占（#101）', () => {
  const SESSION_ID = '11111111-1111-4111-8111-111111111111';
  const enc = new TextEncoder();

  /** 含一个会话 + 普通设置 + 技能文件的备份 */
  async function backupWithSession({ withSession = true }: { withSession?: boolean } = {}): Promise<Uint8Array> {
    const alpha = vfsPathToKey(`${SKILLS}/alpha/SKILL.md`);
    const manifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      app: 'cebian',
      appVersion: '1.8.4',
      createdAt: 1,
      name: 'probe',
      description: '',
      encrypted: false,
      categories: {
        sessions: { included: true, count: withSession ? 1 : 0 },
        settings: { included: true },
        credentials: { included: false },
        skillsPrompts: { included: true, fileCount: 1 },
        memories: { included: false },
      },
      vfs: { skillsPrompts: { roots: SKILLS_PROMPTS_ROOTS, fileCount: 1 } },
    } as BackupManifest;
    return packArchive({
      manifest,
      files: {
        ...(withSession
          ? { [`sessions/${SESSION_ID}.json`]: enc.encode(JSON.stringify({ id: SESSION_ID, createdAt: 1, updatedAt: 2, messages: [] })) }
          : {}),
        'config.json': enc.encode('{}'),
        [alpha]: enc.encode('---\nname: alpha\ndescription: from backup\n---\n'),
        'vfs-index.json': enc.encode(JSON.stringify({ [alpha]: Date.now() + 60_000 })),
      },
    });
  }

  const plan = { strategy: 'merge' as const, categories: ['sessions', 'settings', 'skillsPrompts'] as const };

  beforeEach(async () => {
    fakeBrowser.reset();
    vi.mocked(revokeSkillGrants).mockClear();
    vi.mocked(restoreVfs).mockClear();
    vi.mocked(restoreStorage).mockClear();
    vi.mocked(prepareSessionsRestore).mockClear();
    vi.mocked(restoreSessions).mockClear();
    leaseFinish.mockClear();
    await vfs.rm(`${SKILLS}/alpha`, { recursive: true, force: true });
    await vfs.mkdir(`${SKILLS}/alpha`, { recursive: true });
    await vfs.writeFile(`${SKILLS}/alpha/SKILL.md`, '---\nname: alpha\ndescription: local\n---\n');
    await setSkillGrant('alpha', ['vfs.data']);
  });

  const lease = (order: string[]) => ({ nonce: 'nonce-1', assertActive: () => {}, finish: vi.fn(() => { order.push('finish'); }) });

  it('先进入会话独占，再撤权、写设置、提交会话（同一个 nonce）、写文件，全部写完才结束独占', async () => {
    const order: string[] = [];
    vi.mocked(prepareSessionsRestore).mockImplementationOnce(async () => { order.push('prepare'); return lease(order); });
    vi.mocked(revokeSkillGrants)
      .mockImplementationOnce(async () => { order.push('revoke'); })
      .mockImplementationOnce(async () => { order.push('revoke'); });
    vi.mocked(restoreStorage).mockImplementationOnce(async () => { order.push('storage'); return { settingsWritten: 0, credentialsWritten: 0 } as never; });
    vi.mocked(restoreSessions).mockImplementationOnce(async () => { order.push('sessions'); return { written: 1, skipped: 0, cleared: false }; });
    vi.mocked(restoreVfs).mockImplementationOnce(async () => { order.push('vfs'); return { written: 1, skipped: 0 } as never; });
    await restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] });
    expect(order).toEqual(['prepare', 'revoke', 'storage', 'sessions', 'vfs', 'revoke', 'finish']);
    expect(vi.mocked(prepareSessionsRestore).mock.calls[0][0].map((r) => r.id)).toEqual([SESSION_ID]);
    expect(vi.mocked(restoreSessions).mock.calls[0][2]).toBe('nonce-1');
  });

  it('会话停不下来（超时）：什么都不写——不撤权、不动设置 / 凭据、不提交会话、不写文件', async () => {
    vi.mocked(prepareSessionsRestore).mockRejectedValueOnce(new Error('restore cancelled, nothing changed'));
    await expect(
      restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] }),
    ).rejects.toThrow('restore cancelled, nothing changed');
    expect(vi.mocked(revokeSkillGrants)).not.toHaveBeenCalled();
    expect(vi.mocked(restoreStorage)).not.toHaveBeenCalled();
    expect(vi.mocked(restoreSessions)).not.toHaveBeenCalled();
    expect(vi.mocked(restoreVfs)).not.toHaveBeenCalled();
    expect(await getSkillGrant('alpha')).toBeDefined();
    expect(await vfs.readFile(`${SKILLS}/alpha/SKILL.md`, 'utf8')).toContain('local');
  });

  it('任一步失败（撤权 / 写设置 / 提交会话 / 写文件）都结束独占', async () => {
    vi.mocked(revokeSkillGrants).mockRejectedValueOnce(new Error('unreachable'));
    await expect(
      restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] }),
    ).rejects.toMatchObject({ code: 'grantRevokeFailed' });
    expect(leaseFinish).toHaveBeenCalledTimes(1);

    vi.mocked(restoreStorage).mockRejectedValueOnce(new Error('quota'));
    await expect(
      restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] }),
    ).rejects.toThrow('quota');
    expect(leaseFinish).toHaveBeenCalledTimes(2);
    expect(vi.mocked(restoreSessions)).not.toHaveBeenCalled();

    vi.mocked(restoreSessions).mockRejectedValueOnce(new Error('commit failed'));
    await expect(
      restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] }),
    ).rejects.toThrow('commit failed');
    expect(leaseFinish).toHaveBeenCalledTimes(3);
    expect(vi.mocked(restoreVfs)).not.toHaveBeenCalled();

    vi.mocked(restoreVfs).mockRejectedValueOnce(new Error('disk full'));
    await expect(
      restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] }),
    ).rejects.toThrow('disk full');
    expect(leaseFinish).toHaveBeenCalledTimes(4);
  });

  it('独占中途丢了（background 重启 / 端口断开）：停下，不再写后面的数据源', async () => {
    const order: string[] = [];
    let active = true;
    vi.mocked(prepareSessionsRestore).mockImplementationOnce(async () => ({
      nonce: 'nonce-1',
      assertActive: () => {
        if (!active) throw new Error('restore expired');
      },
      finish: () => { order.push('finish'); },
    }));
    vi.mocked(restoreSessions).mockImplementationOnce(async () => {
      order.push('sessions');
      active = false;
      return { written: 1, skipped: 0, cleared: false };
    });
    await expect(
      restoreBackup(await backupWithSession(), undefined, { ...plan, categories: [...plan.categories] }),
    ).rejects.toThrow('restore expired');
    // 工作区文件一个都没写
    expect(await vfs.readFile(`${SKILLS}/alpha/SKILL.md`, 'utf8')).toContain('local');
    expect(order).toEqual(['sessions', 'finish']);
  });

  it('不恢复会话、或合并一个空的会话集时不进入独占', async () => {
    await restoreBackup(await backupWithSession(), undefined, { strategy: 'merge', categories: ['settings'] });
    expect(vi.mocked(prepareSessionsRestore)).not.toHaveBeenCalled();

    const emptySessions = await backupWithSession({ withSession: false });
    const result = await restoreBackup(emptySessions, undefined, { strategy: 'merge', categories: ['sessions'] });
    expect(vi.mocked(prepareSessionsRestore)).not.toHaveBeenCalled();
    expect(vi.mocked(restoreSessions)).not.toHaveBeenCalled();
    expect(result.sessions).toEqual({ written: 0, skipped: 0, cleared: false });

    // 替换一个空集会清空本地，仍要进入独占
    await restoreBackup(emptySessions, undefined, { strategy: 'replace', categories: ['sessions'] });
    expect(vi.mocked(prepareSessionsRestore)).toHaveBeenCalledOnce();
  });
});
