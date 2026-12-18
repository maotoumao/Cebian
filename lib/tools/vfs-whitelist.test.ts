import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { isSafeRelPath, vfs } from '@/lib/persistence/vfs';
import {
  assertSafeRealPath,
  assertUnlinkTargetIsFile,
  resolveVfsCall,
  sessionSkillRoot,
  skillDataRoot,
  type VfsRunScopes,
} from '@/lib/tools/vfs-whitelist';

const SESSION = '11111111-2222-4333-8444-555555555555';
const DATA_BASE = '/home/user/.cebian/skills-data';

function run(permissions: string[], skill = 'demo'): VfsRunScopes {
  const hasWorkspace = permissions.includes('vfs.read') || permissions.includes('vfs.write');
  return {
    permissions,
    workspaceRoot: hasWorkspace ? sessionSkillRoot(SESSION, skill) : null,
    dataRoot: permissions.includes('vfs.data') ? skillDataRoot(skill) : null,
  };
}

describe('skillDataRoot — 技能持久数据根', () => {
  it('合法技能名 → ~/.cebian/skills-data/<skill>', () => {
    expect(skillDataRoot('demo')).toBe(`${DATA_BASE}/demo`);
    expect(skillDataRoot('a1-b2')).toBe(`${DATA_BASE}/a1-b2`);
  });

  it('拒绝路径构造攻击与非规范名', () => {
    for (const bad of ['', '.', '..', '../x', 'a/b', '/abs', 'a\\b', '__proto__', 'constructor', 'Demo', 'a.b', '-a', 'a-', 'a--b', 'x'.repeat(65)]) {
      expect(() => skillDataRoot(bad), bad).toThrow(/Invalid skill name/);
    }
  });
});

describe('resolveVfsCall — scope 判定与越界拒绝', () => {
  it('data scope + vfs.data：路径落在数据根内', () => {
    const r = resolveVfsCall({ scope: 'data', method: 'writeFile', rel: 'state.json' }, run(['vfs.data']));
    expect(r).toEqual({ apiName: 'skillData', absPath: `${DATA_BASE}/demo/state.json` });
    expect(resolveVfsCall({ scope: 'data', method: 'readdir', rel: '.' }, run(['vfs.data'])).absPath)
      .toBe(`${DATA_BASE}/demo`);
  });

  it('vfs.data 一个 token 同时授予读写方法', () => {
    for (const method of ['readFile', 'readdir', 'stat', 'exists', 'writeFile', 'mkdir', 'unlink']) {
      expect(() => resolveVfsCall({ scope: 'data', method, rel: 'a' }, run(['vfs.data']))).not.toThrow();
    }
  });

  it('未声明 vfs.data 时 data scope 调用失败', () => {
    expect(() => resolveVfsCall({ scope: 'data', method: 'readFile', rel: 'a' }, run([])))
      .toThrow(/skillData\.readFile not allowed \(requires vfs\.data/);
  });

  it('workspace 权限不能访问 data scope（即便伪造出 dataRoot）', () => {
    const forged: VfsRunScopes = { ...run(['vfs.write']), dataRoot: skillDataRoot('demo') };
    expect(() => resolveVfsCall({ scope: 'data', method: 'writeFile', rel: 'a' }, forged))
      .toThrow(/not allowed \(requires vfs\.data/);
  });

  it('vfs.data 不能访问 workspace scope（即便伪造出 workspaceRoot）', () => {
    const forged: VfsRunScopes = { ...run(['vfs.data']), workspaceRoot: sessionSkillRoot(SESSION, 'demo') };
    expect(() => resolveVfsCall({ scope: 'workspace', method: 'readFile', rel: 'a' }, forged))
      .toThrow(/vfs\.readFile not allowed/);
  });

  it('未知 / 缺失 scope 一律拒绝，不回落到任何作用域', () => {
    const both = run(['vfs.write', 'vfs.data']);
    for (const scope of [undefined, null, '', 'Data', 'home', '__proto__', 1]) {
      expect(() => resolveVfsCall({ scope, method: 'readFile', rel: 'a' }, both), String(scope))
        .toThrow(/Unknown vfs scope/);
    }
  });

  it('data scope 拒绝越界、绝对路径与 ~ 路径', () => {
    const r = run(['vfs.data']);
    for (const rel of ['../other/state.json', '../../skills/demo/SKILL.md', 'a/../../x', '/etc', '~/x', '~']) {
      expect(() => resolveVfsCall({ scope: 'data', method: 'readFile', rel }, r), rel).toThrow(/skillData path/);
    }
    // 规范化后仍在根内的 `..` 允许
    expect(resolveVfsCall({ scope: 'data', method: 'readFile', rel: 'a/../b' }, r).absPath)
      .toBe(`${DATA_BASE}/demo/b`);
  });

  it('同名前缀的兄弟技能目录不算在根内', () => {
    expect(() => resolveVfsCall({ scope: 'data', method: 'readFile', rel: '../demo-2/x' }, run(['vfs.data'])))
      .toThrow(/escapes/);
  });

  it('workspace scope 保持原语义：vfs.read 只读、vfs.write 读写', () => {
    expect(() => resolveVfsCall({ scope: 'workspace', method: 'readFile', rel: 'a' }, run(['vfs.read']))).not.toThrow();
    expect(() => resolveVfsCall({ scope: 'workspace', method: 'writeFile', rel: 'a' }, run(['vfs.read'])))
      .toThrow(/not allowed/);
    expect(resolveVfsCall({ scope: 'workspace', method: 'writeFile', rel: 'a' }, run(['vfs.write'])).absPath)
      .toBe(`/workspaces/${SESSION}/demo/a`);
  });

  it('非白名单方法 / 原型污染方法名拒绝', () => {
    for (const method of ['rm', 'symlink', 'rename', '__proto__', 'constructor', 'read.File']) {
      expect(() => resolveVfsCall({ scope: 'data', method, rel: 'a' }, run(['vfs.data'])), method).toThrow(/not allowed/);
    }
  });
});

describe('assertSafeRealPath — VFS symlink 逃逸防护', () => {
  it('普通路径（含尚不存在的段）通过', async () => {
    await vfs.mkdir(`${DATA_BASE}/plain`, { recursive: true });
    await vfs.writeFile(`${DATA_BASE}/plain/a.txt`, 'x');
    await expect(assertSafeRealPath(`${DATA_BASE}/plain/a.txt`, 'skillData')).resolves.toBeUndefined();
    await expect(assertSafeRealPath(`${DATA_BASE}/plain/missing/deeper.txt`, 'skillData')).resolves.toBeUndefined();
  });

  it('路径中间或末段是 symlink 时拒绝', async () => {
    await vfs.mkdir(`${DATA_BASE}/linked`, { recursive: true });
    await vfs.mkdir('/home/user/.cebian/skills/victim', { recursive: true });
    await vfs.writeFile('/home/user/.cebian/skills/victim/SKILL.md', 'secret');
    await vfs.symlink('/home/user/.cebian/skills/victim', `${DATA_BASE}/linked/escape`);
    // 字符串 containment 认为它在根内，但真实解析会跟随链接逃出去
    const r = run(['vfs.data'], 'linked');
    const { absPath } = resolveVfsCall({ scope: 'data', method: 'readFile', rel: 'escape/SKILL.md' }, r);
    await expect(assertSafeRealPath(absPath, 'skillData')).rejects.toThrow(/symbolic link/);
    await expect(assertSafeRealPath(`${DATA_BASE}/linked/escape`, 'skillData')).rejects.toThrow(/symbolic link/);
    expect(await vfs.findUnsafePathPrefix(`${DATA_BASE}/linked/escape/SKILL.md`))
      .toEqual({ path: `${DATA_BASE}/linked/escape`, reason: 'symlink' });
    expect(await vfs.findUnsafePathPrefix(`${DATA_BASE}/linked`)).toBeNull();
    // 新建时同样拒绝经过 symlink 的路径
    await expect(assertSafeRealPath(absPath, 'skillData', 'file')).rejects.toThrow(/symbolic link/);
  });
});

describe('resolveVfsCall — 新建路径须能被备份打包', () => {
  it.each(['a\\b.json', 'dir\\x/state.json', 'bad\u0001name', 'line\nbreak'])(
    'writeFile / mkdir 拒绝含反斜杠或控制字符的路径：%j',
    (rel) => {
      for (const method of ['writeFile', 'mkdir']) {
        expect(() => resolveVfsCall({ scope: 'data', method, rel }, run(['vfs.data']))).toThrow(
          /backslashes or control characters/,
        );
      }
      expect(() => resolveVfsCall({ scope: 'workspace', method: 'writeFile', rel }, run(['vfs.write']))).toThrow(
        /backslashes or control characters/,
      );
    },
  );

  it('读 / 删已有文件不受影响；正常文件名照常放行', () => {
    for (const method of ['readFile', 'exists', 'unlink']) {
      expect(() => resolveVfsCall({ scope: 'data', method, rel: 'a\\b.json' }, run(['vfs.data']))).not.toThrow();
    }
    expect(() => resolveVfsCall({ scope: 'data', method: 'writeFile', rel: 'sub/state-1.json' }, run(['vfs.data'])))
      .not.toThrow();
    expect(() => resolveVfsCall({ scope: 'data', method: 'mkdir', rel: '.' }, run(['vfs.data']))).not.toThrow();
  });

  it('与备份打包的判断一致：放行的路径都能通过 isSafeRelPath', () => {
    const { absPath } = resolveVfsCall({ scope: 'data', method: 'writeFile', rel: 'x/y.json' }, run(['vfs.data']));
    expect(isSafeRelPath(`vfs${absPath}`)).toBe(true);
  });
});

describe('unlink 只删文件', () => {
  it.each(['.', '', './', 'sub/..'])('作用域根本身（%j）被拒：data 与 workspace 作用域都一样', (rel) => {
    expect(() => resolveVfsCall({ scope: 'data', method: 'unlink', rel }, run(['vfs.data']))).toThrow(
      /skillData\.unlink cannot delete skillData\.cwd itself/,
    );
    expect(() => resolveVfsCall({ scope: 'workspace', method: 'unlink', rel }, run(['vfs.write']))).toThrow(
      /vfs\.unlink cannot delete vfs\.cwd itself/,
    );
  });

  it('根以外的路径照常解析；IO 前目录被拒、文件放行，目录内容不受影响', async () => {
    const root = skillDataRoot('unlinker');
    await vfs.mkdir(`${root}/dir`, { recursive: true });
    await vfs.writeFile(`${root}/dir/keep.txt`, 'x');
    await vfs.writeFile(`${root}/file.txt`, 'y');
    const r = run(['vfs.data'], 'unlinker');

    const dir = resolveVfsCall({ scope: 'data', method: 'unlink', rel: 'dir' }, r);
    await expect(assertUnlinkTargetIsFile(dir.absPath, dir.apiName, 'dir')).rejects.toThrow(
      /skillData\.unlink only deletes regular files, but dir is not a regular file/,
    );
    expect(await vfs.readFile(`${root}/dir/keep.txt`, 'utf8')).toBe('x');

    const file = resolveVfsCall({ scope: 'data', method: 'unlink', rel: 'file.txt' }, r);
    await expect(assertUnlinkTargetIsFile(file.absPath, file.apiName, 'file.txt')).resolves.toBeUndefined();
    await expect(assertUnlinkTargetIsFile(`${root}/missing.txt`, 'skillData', 'missing.txt')).rejects.toThrow();
  });
});

describe('assertSafeRealPath — 不能把文件当目录往里写（ENOTDIR）', () => {
  it('祖先是文件时新建文件 / 目录被拒；读、删不受影响；末段是文件时写文件照常', async () => {
    const root = skillDataRoot('notdir');
    await vfs.mkdir(root, { recursive: true });
    await vfs.writeFile(`${root}/state`, 'file');

    await expect(assertSafeRealPath(`${root}/state/x`, 'skillData', 'file')).rejects.toThrow(
      `ENOTDIR: skillData path goes through a file, not a directory: ${root}/state`,
    );
    await expect(assertSafeRealPath(`${root}/state/sub/y`, 'skillData', 'directory')).rejects.toThrow(/ENOTDIR/);
    // 把已存在的文件建成目录同样被拒（vfs.mkdir recursive 会静默吞掉 EEXIST）
    await expect(assertSafeRealPath(`${root}/state`, 'skillData', 'directory')).rejects.toThrow(/ENOTDIR/);
    // 覆盖写已有文件、读 / 删已有文件都放行
    await expect(assertSafeRealPath(`${root}/state`, 'skillData', 'file')).resolves.toBeUndefined();
    await expect(assertSafeRealPath(`${root}/state`, 'skillData')).resolves.toBeUndefined();
    expect(await vfs.findUnsafePathPrefix(`${root}/state/x`, 'file')).toEqual({ path: `${root}/state`, reason: 'notDirectory' });
    expect(await vfs.findUnsafePathPrefix(`${root}/state/x`)).toBeNull();
  });

  it('workspace 作用域同样处理', async () => {
    const r = run(['vfs.write'], 'notdir');
    const { absPath, apiName } = resolveVfsCall({ scope: 'workspace', method: 'writeFile', rel: 'state' }, r);
    await vfs.mkdir(absPath.slice(0, absPath.lastIndexOf('/')), { recursive: true });
    await vfs.writeFile(absPath, 'file');
    const child = resolveVfsCall({ scope: 'workspace', method: 'writeFile', rel: 'state/x' }, r);
    await expect(assertSafeRealPath(child.absPath, apiName, 'file')).rejects.toThrow(/ENOTDIR: vfs path goes through a file/);
  });
});
