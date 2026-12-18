import { describe, it, expect } from 'vitest';
import {
  sessionFileKey,
  sessionIdFromFileKey,
  SESSIONS_DIR,
  SKILLS_PROMPTS_ROOTS,
  MEMORIES_ROOTS,
  restorableRoots,
  vfsPathToKey,
} from '@/lib/backup/payload-format';
import { planVfsWrites } from '@/lib/backup/sources/vfs';

const UUID = '6f9619ff-8b86-d011-b42d-00cf4fc964ff';

describe('备份 payload-format — 会话文件 key', () => {
  it('sessionFileKey 生成 sessions/{id}.json', () => {
    expect(sessionFileKey(UUID)).toBe(`sessions/${UUID}.json`);
    expect(sessionFileKey(UUID).startsWith(SESSIONS_DIR)).toBe(true);
  });

  it('sessionIdFromFileKey 从合法会话文件提取 UUID', () => {
    expect(sessionIdFromFileKey(`sessions/${UUID}.json`)).toBe(UUID);
    expect(sessionIdFromFileKey(sessionFileKey(UUID))).toBe(UUID);
  });

  it('sessionIdFromFileKey 拒绝非会话 / 畸形 key', () => {
    expect(sessionIdFromFileKey('config.json')).toBeNull();
    expect(sessionIdFromFileKey('vfs/workspaces/s1/sessions/x.json')).toBeNull();
    expect(sessionIdFromFileKey('sessions/readme.txt')).toBeNull();
    expect(sessionIdFromFileKey('sessions/')).toBeNull();
    // 非 UUID 的 stem（即便在 sessions/ 下）被拒绝。
    expect(sessionIdFromFileKey('sessions/not-a-uuid.json')).toBeNull();
    // 嵌套段被拒绝。
    expect(sessionIdFromFileKey(`sessions/sub/${UUID}.json`)).toBeNull();
    expect(sessionIdFromFileKey('sessions/index.json')).toBeNull();
  });
});


describe('备份 payload-format — 恢复只处理 manifest 声明的根', () => {
  const SKILLS = '/home/user/.cebian/skills';
  const SKILLS_DATA = '/home/user/.cebian/skills-data';
  const PROMPTS = '/home/user/.cebian/prompts';

  it('技能与提示词分类包含技能持久数据目录', () => {
    expect(SKILLS_PROMPTS_ROOTS).toEqual([SKILLS, SKILLS_DATA, PROMPTS]);
  });

  it('新备份声明了 skills-data → 一并恢复', () => {
    expect(restorableRoots({ roots: [SKILLS, SKILLS_DATA, PROMPTS], fileCount: 3 }, SKILLS_PROMPTS_ROOTS))
      .toEqual([SKILLS, SKILLS_DATA, PROMPTS]);
  });

  it('旧备份没声明 skills-data → 不处理该根（replace 不会清空本地技能数据）', () => {
    const roots = restorableRoots({ roots: [SKILLS, PROMPTS], fileCount: 2 }, SKILLS_PROMPTS_ROOTS);
    expect(roots).toEqual([SKILLS, PROMPTS]);
    const localData = vfsPathToKey(`${SKILLS_DATA}/demo/state.json`);
    const plan = planVfsWrites([vfsPathToKey(`${SKILLS}/demo/SKILL.md`)], {}, { [localData]: 1 }, new Set(), roots, 'replace');
    expect(plan.clearRoots).toEqual([SKILLS, PROMPTS]);
    expect(plan.clearRoots).not.toContain(SKILLS_DATA);
  });

  it('manifest 声明白名单外的根被忽略（明文 manifest 可被篡改）', () => {
    expect(restorableRoots({ roots: ['/', '/workspaces', `${SKILLS}/../memories`, SKILLS_DATA], fileCount: 0 }, SKILLS_PROMPTS_ROOTS))
      .toEqual([SKILLS_DATA]);
    // 跨分类：skills-data 不能借 memories 分类被恢复 / 清空
    expect(restorableRoots({ roots: [SKILLS_DATA], fileCount: 0 }, MEMORIES_ROOTS)).toEqual([]);
  });

  it('分类缺失声明 / 畸形声明 → 不处理任何根', () => {
    expect(restorableRoots(undefined, SKILLS_PROMPTS_ROOTS)).toEqual([]);
    expect(restorableRoots({ roots: 'nope' as unknown as string[], fileCount: 0 }, SKILLS_PROMPTS_ROOTS)).toEqual([]);
  });

  it('声明里的未规范化写法按规范化比对', () => {
    expect(restorableRoots({ roots: ['~/.cebian/skills-data/', '/home/user/.cebian//prompts'], fileCount: 0 }, SKILLS_PROMPTS_ROOTS))
      .toEqual([SKILLS_DATA, PROMPTS]);
  });
});
