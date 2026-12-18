import { describe, expect, it } from 'vitest';
import { skillNameOfDataPath, skillNameOfPath } from '@/lib/ai-config/skill-paths';

describe('skillNameOfPath / skillNameOfDataPath', () => {
  it('技能目录及其子孙 → 技能名', () => {
    expect(skillNameOfPath('/home/user/.cebian/skills/demo')).toBe('demo');
    expect(skillNameOfPath('/home/user/.cebian/skills/demo/scripts/a.js')).toBe('demo');
    expect(skillNameOfPath('~/.cebian/skills/demo/SKILL.md')).toBe('demo');
  });

  it('根本身、兄弟目录、数据目录不算技能目录', () => {
    expect(skillNameOfPath('/home/user/.cebian/skills')).toBeNull();
    expect(skillNameOfPath('/home/user/.cebian/skills-data/demo')).toBeNull();
    expect(skillNameOfPath('/workspaces/x/demo')).toBeNull();
  });

  it('数据目录 → 技能名', () => {
    expect(skillNameOfDataPath('/home/user/.cebian/skills-data/demo/state.json')).toBe('demo');
    expect(skillNameOfDataPath('/home/user/.cebian/skills-data')).toBeNull();
    expect(skillNameOfDataPath('/home/user/.cebian/skills/demo')).toBeNull();
  });
});
