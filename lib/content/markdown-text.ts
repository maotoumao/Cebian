/**
 * Markdown → 渲染后肉眼可见的纯文本。
 *
 * 历史搜索（issue #101）给 AI 回复建索引时用：索引必须和聊天区实际渲染出来的文字一致，
 * 否则会出现「搜到了却看不见」——典型是引用链接 `[1](https://…#:~:text=…)`，URL 只在
 * href 里，页面上只显示角标数字。
 *
 * 用与 MarkdownRenderer 相同的解析器（remark-parse + GFM + CJK 友好强调）取语法树，
 * 只收集会渲染成文字的节点：
 * - 链接只留链接文字（裸网址 / `<https://…>` 的链接文字就是网址本身，照常保留）；
 * - 强调 / 标题 / 引用 / 列表 / 代码围栏等标记都不进来，代码内容保留；
 * - 图片、链接定义不渲染成文字，跳过；脚注角标渲染成序号（按首次引用的顺序编号，不是源码
 *   里的 label），这里算不出来，也跳过；
 * - 原始 HTML 被 react-markdown 当成字面文本显示，照原样保留。
 * 块与块之间用换行隔开，免得相邻两段的词首尾粘连成一个误命中。
 *
 * 不含任何 Markdown 语法字符的纯文本直接原样返回，省掉解析（解析约 0.6s / 百万字符）。
 *
 * 已知差异（只影响跳转后的页内高亮，不会搜到看不见的内容）：公式（remark-math 只在内容含
 * 定界符时才加载）按源码 `$…$` 计入，与渲染出的 KaTeX 文本不同；表格单元格之间这里留了
 * 空格，渲染出的 DOM 里是紧挨着的；代码块在页面上多一个语言标签。
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';

/** 只用到语法树的这几个字段，结构化声明即可，不依赖 mdast 类型包。 */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);

/** 不产出可见文字的节点。 */
const INVISIBLE = new Set(['image', 'imageReference', 'definition', 'footnoteReference', 'yaml']);

/** 子节点直接拼接、不加换行的节点：行内内容的容器，以及表格行（单元格自带空格分隔）。
 * 其余带 children 的节点（root / blockquote / list / listItem / table / footnoteDefinition）
 * 装的是块，每个子块后都要换行隔开。 */
const INLINE_PARENTS = new Set([
  'paragraph',
  'heading',
  'tableRow',
  'tableCell',
  'emphasis',
  'strong',
  'delete',
  'link',
  'linkReference',
]);

/** 追加一个块分隔（已在行首则不重复加，免得空行堆叠）。 */
function breakLine(out: string[]): void {
  const last = out[out.length - 1];
  if (last !== undefined && !last.endsWith('\n')) out.push('\n');
}

function collect(node: MdNode, out: string[]): void {
  if (INVISIBLE.has(node.type)) return;
  if (node.type === 'break') {
    out.push('\n');
    return;
  }
  // text / inlineCode / code / html
  if (typeof node.value === 'string') {
    out.push(node.value);
    return;
  }
  if (!node.children) return;
  const inline = INLINE_PARENTS.has(node.type);
  for (const child of node.children) {
    collect(child, out);
    if (!inline) breakLine(out);
  }
  // 表格单元格之间留空格（与行尾的换行区分开）
  if (node.type === 'tableCell') out.push(' ');
}

/**
 * 可能改变可见文字的语法：转义 / 代码 / 强调 / 删除线 / 标题 / HTML 与自动链接 / 引用 /
 * 表格 / 链接与图片 / 字符实体，以及行首的列表、setext 标题与分隔线标记。都没有就是纯文本。
 */
const MARKDOWN_SYNTAX = /[\\`*_~#<>|[\]!&]|^[ \t]*(?:[-+=]|\d+[.)](?:[ \t]|$))/m;

/** 把 Markdown 源文本转成渲染后可见的纯文本（块间以换行分隔，首尾空白已去掉）。 */
function markdownToPlainText(markdown: string): string {
  if (!markdown) return '';
  if (!MARKDOWN_SYNTAX.test(markdown)) return markdown.trim();
  const out: string[] = [];
  collect(parser.parse(markdown) as unknown as MdNode, out);
  return out.join('').trim();
}

// ─── Public API ───

export { markdownToPlainText };
