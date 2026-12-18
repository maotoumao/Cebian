import { describe, expect, it } from 'vitest';
import { markdownToPlainText } from '@/lib/content/markdown-text';

describe('markdownToPlainText', () => {
  it('链接只留链接文字，URL 不进来', () => {
    const text = markdownToPlainText(
      '据报道[1](https://example.com/news#:~:text=secretword)，详见[官方说明](https://docs.example.com/hiddenpath)。',
    );
    expect(text).toBe('据报道1，详见官方说明。');
    expect(text).not.toContain('secretword');
    expect(text).not.toContain('hiddenpath');
  });

  it('裸网址与尖括号自动链接本身就是可见文字，保留', () => {
    expect(markdownToPlainText('see https://example.com/a and <https://example.org/b>')).toBe(
      'see https://example.com/a and https://example.org/b',
    );
  });

  it('去掉强调 / 删除线 / 标题 / 引用 / 列表标记', () => {
    const text = markdownToPlainText('# 标题\n\n**粗体** 和 *斜体* 与 ~~删除~~\n\n> 引用一句\n\n- 甲\n- 乙\n\n1. 一\n2. 二');
    expect(text).toBe('标题\n粗体 和 斜体 与 删除\n引用一句\n甲\n乙\n一\n二');
  });

  it('CJK 紧邻的强调也能识别（与渲染一致）', () => {
    expect(markdownToPlainText('这是**重点内容**。')).toBe('这是重点内容。');
  });

  it('代码围栏与行内代码：去掉标记、保留代码内容', () => {
    const text = markdownToPlainText('用 `snake_case` 命名：\n\n```ts\nconst a_b = 1;\n```\n\n完');
    expect(text).toBe('用 snake_case 命名：\nconst a_b = 1;\n完');
  });

  it('词内下划线不被当成强调', () => {
    expect(markdownToPlainText('call my_func_name now')).toBe('call my_func_name now');
  });

  it('图片、链接定义、脚注角标不产出文字；脚注正文保留', () => {
    const text = markdownToPlainText(
      '图 ![alt文字](https://img.example.com/x.png) 与引用[文档][doc]和脚注[^1]\n\n[doc]: https://ref.example.com/def\n\n[^1]: 脚注正文',
    );
    expect(text).not.toContain('alt文字');
    expect(text).not.toContain('ref.example.com');
    expect(text).toContain('引用文档和脚注');
    expect(text).toContain('脚注正文');
  });

  it('表格单元格之间留空格，行之间换行', () => {
    const text = markdownToPlainText('| 名称 | 值 |\n| --- | --- |\n| foo | 1 |');
    expect(text.split('\n').map((l) => l.trim())).toEqual(['名称 值', 'foo 1']);
  });

  it('原始 HTML 按字面保留（react-markdown 把它当文本显示）', () => {
    expect(markdownToPlainText('a <b>x</b> c')).toBe('a <b>x</b> c');
  });

  it('相邻段落不粘连', () => {
    expect(markdownToPlainText('**foo**\n\nbar')).toBe('foo\nbar');
  });

  it('纯文本（不含语法字符）原样返回', () => {
    expect(markdownToPlainText('  Plain answer, no syntax.\n\nSecond paragraph: 3.5 items.  ')).toBe(
      'Plain answer, no syntax.\n\nSecond paragraph: 3.5 items.',
    );
  });

  it('只有行首列表 / 分隔线标记时仍走解析', () => {
    expect(markdownToPlainText('- 甲\n- 乙')).toBe('甲\n乙');
    expect(markdownToPlainText('1. 一\n2. 二')).toBe('一\n二');
    expect(markdownToPlainText('上\n\n---\n\n下')).toBe('上\n下');
    expect(markdownToPlainText('标题\n===')).toBe('标题');
  });

  it('只有字符实体或转义时仍走解析', () => {
    expect(markdownToPlainText('A &amp; B')).toBe('A & B');
    expect(markdownToPlainText('not \\*bold\\*')).toBe('not *bold*');
  });

  it('空串', () => {
    expect(markdownToPlainText('')).toBe('');
  });
});
