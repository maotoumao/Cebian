// 技能相关 VFS 路径的归属判定：一个绝对路径属于哪个技能。
//
// 技能以文件夹名为身份（grants / 扫描 / 数据目录都用它），技能目录与持久数据目录都是
// 「根 / <技能名> / ...」的扁平布局。撤权（删技能、备份恢复）需要从变更路径反推技能名，
// 集中在这里，避免各处手切路径漂移。函数本身是纯的，但依赖 `@/lib/persistence/vfs`
// （会连带加载 lightning-fs），sandbox / 内容脚本不要导入。

import { normalizePath } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR, CEBIAN_SKILLS_DATA_DIR } from '@/lib/persistence/vfs-paths';

const SKILLS_ROOT = normalizePath(CEBIAN_SKILLS_DIR);
const SKILLS_DATA_ROOT = normalizePath(CEBIAN_SKILLS_DATA_DIR);

/** `absPath` 落在 `root/<name>`（含其子孙）时返回 name，否则 null。 */
function firstSegmentUnder(root: string, absPath: string): string | null {
  const path = normalizePath(absPath);
  if (!path.startsWith(root + '/')) return null;
  return path.slice(root.length + 1).split('/')[0] || null;
}

/** 路径所属的技能（技能目录 `~/.cebian/skills/<name>/...`），不在其下返回 null。 */
function skillNameOfPath(absPath: string): string | null {
  return firstSegmentUnder(SKILLS_ROOT, absPath);
}

/** 路径所属技能的持久数据目录（`~/.cebian/skills-data/<name>/...`），不在其下返回 null。 */
function skillNameOfDataPath(absPath: string): string | null {
  return firstSegmentUnder(SKILLS_DATA_ROOT, absPath);
}

export { SKILLS_ROOT, SKILLS_DATA_ROOT, skillNameOfPath, skillNameOfDataPath };
