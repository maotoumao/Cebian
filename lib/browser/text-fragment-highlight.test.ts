import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { highlightTextDirective, type TextDirective } from './text-fragment-highlight';

// ─── highlightTextDirective：最小 DOM 替身 ───
//
// vitest 跑在 Node 里、没有 DOM。这里只造被测函数用到的那几样：TreeWalker（深度优先列出元素与文本）、
// Element.closest / checkVisibility / 滚动相关属性、getComputedStyle、Range（记录起止）、Selection、
// window.find / scrollBy、CSS.highlights 与 Highlight。

class FakeText {
  nodeType = 3;
  /** 模拟所在的树根：默认是 document；设成带 host 的对象表示在 shadow DOM 里。 */
  rootNode: unknown = null;
  constructor(public nodeValue: string, public parentElement: FakeElement) {}
  getRootNode() {
    return this.rootNode ?? document;
  }
}

class FakeElement {
  children: (FakeElement | FakeText)[] = [];
  parentElement: FakeElement | null = null;
  nodeType = 1;
  nodeValue = null;
  hidden = false;
  /** 模拟 overflow 滚动容器：overflowY 经 getComputedStyle 读出。 */
  overflowY = 'visible';
  /** 计算样式 display；空串表示取不到样式，被测函数退回标签白名单。 */
  display = '';
  scrollTop = 0;
  scrollHeight = 20;
  clientHeight = 20;
  top = 0;
  getBoundingClientRect = () => ({ top: this.top, height: this.clientHeight });
  constructor(public tagName: string) {}
  get childNodes() {
    return this.children;
  }
  closest(selector: string): FakeElement | null {
    const tags = selector.split(',').map((s) => s.trim().toUpperCase());
    for (let el: FakeElement | null = this; el; el = el.parentElement) if (tags.includes(el.tagName)) return el;
    return null;
  }
  checkVisibility(): boolean {
    for (let el: FakeElement | null = this; el; el = el.parentElement) if (el.hidden) return false;
    return true;
  }
}

type Child = FakeElement | string;

/** 造元素；tagName 统一大写（HTML 文档的行为），XHTML 的小写见 rawEl。 */
function el(tag: string, ...children: Child[]): FakeElement {
  return rawEl(tag.toUpperCase(), ...children);
}

/** 造元素且原样保留 tagName 大小写（模拟 XHTML 页面里的小写 tagName）。 */
function rawEl(tag: string, ...children: Child[]): FakeElement {
  const node = new FakeElement(tag);
  for (const c of children) {
    if (typeof c === 'string') node.children.push(new FakeText(c, node));
    else {
      c.parentElement = node;
      node.children.push(c);
    }
  }
  return node;
}

/** 深度优先列出全部后代节点（元素与文本），模拟 SHOW_TEXT | SHOW_ELEMENT 的 TreeWalker。 */
function allNodes(root: FakeElement): (FakeElement | FakeText)[] {
  const out: (FakeElement | FakeText)[] = [];
  for (const c of root.children) {
    out.push(c);
    if (c instanceof FakeElement) out.push(...allNodes(c));
  }
  return out;
}

function textNodes(root: FakeElement): FakeText[] {
  const out: FakeText[] = [];
  for (const c of root.children) {
    if (c instanceof FakeText) out.push(c);
    else out.push(...textNodes(c));
  }
  return out;
}

interface FakeRange {
  startContainer: FakeText;
  startOffset: number;
  endContainer: FakeText;
  endOffset: number;
  collapsed: boolean;
  commonAncestorContainer: FakeElement | FakeText;
  intersectsNode(node: FakeElement | FakeText): boolean;
  toString(): string;
}

function contains(ancestor: FakeElement, node: FakeElement | FakeText): boolean {
  for (let cur: FakeElement | null = node.parentElement; cur; cur = cur.parentElement) if (cur === ancestor) return true;
  return false;
}

class FakeHighlight {
  ranges: FakeRange[];
  constructor(...ranges: FakeRange[]) {
    this.ranges = ranges;
  }
}

let body: FakeElement;
let highlights: Map<string, FakeHighlight>;
let selection: {
  ranges: FakeRange[];
  readonly rangeCount: number;
  getRangeAt(i: number): FakeRange;
  removeAllRanges: ReturnType<typeof vi.fn>;
  addRange: ReturnType<typeof vi.fn>;
};
let windowFind: ReturnType<typeof vi.fn>;
let scrollBy: ReturnType<typeof vi.fn>;
/** Range 的视口位置（测滚动用）。 */
let rangeTop = 1000;

/** 造一个记录起止的 Range 替身；collapsed / toString 按文本节点顺序计算。 */
function makeRange(): FakeRange {
  const range = {
    getBoundingClientRect: () => ({ top: rangeTop }),
    cloneRange: () => ({ ...range }),
    get collapsed() {
      const nodes = textNodes(body);
      const a = nodes.indexOf(range.startContainer);
      const b = nodes.indexOf(range.endContainer);
      return a > b || (a === b && range.startOffset >= range.endOffset);
    },
    toString: () => rangeText(range),
    get commonAncestorContainer() {
      if (range.startContainer === range.endContainer) return range.startContainer;
      for (let cur: FakeElement | null = range.startContainer.parentElement; cur; cur = cur.parentElement) {
        if (contains(cur, range.endContainer)) return cur;
      }
      return body;
    },
    // 元素与 Range 相交：在文档顺序上落在起止文本节点之间，或包含起点 / 终点
    intersectsNode(node: FakeElement | FakeText) {
      if (node instanceof FakeElement && (contains(node, range.startContainer) || contains(node, range.endContainer))) {
        return true;
      }
      const nodes = allNodes(body);
      const i = nodes.indexOf(node);
      return i > nodes.indexOf(range.startContainer) && i < nodes.indexOf(range.endContainer);
    },
    setStart(node: FakeText, offset: number) {
      range.startContainer = node;
      range.startOffset = offset;
    },
    setEnd(node: FakeText, offset: number) {
      range.endContainer = node;
      range.endOffset = offset;
    },
  } as unknown as FakeRange & { setStart(n: FakeText, o: number): void; setEnd(n: FakeText, o: number): void };
  return range;
}

/** 让 window.find 选中某个文本节点里的一段（模拟浏览器内建查找的结果）。 */
function selectText(node: FakeText, from: number, to: number) {
  const r = makeRange() as FakeRange & { setStart(n: FakeText, o: number): void; setEnd(n: FakeText, o: number): void };
  r.setStart(node, from);
  r.setEnd(node, to);
  selection.ranges = [r];
}

function mount(root: FakeElement) {
  body = root;
}

/** 把 Range 覆盖的原文按文本节点顺序拼出来。 */
function rangeText(range: FakeRange): string {
  const nodes = textNodes(body);
  const from = nodes.indexOf(range.startContainer);
  const to = nodes.indexOf(range.endContainer);
  if (from === to) return range.startContainer.nodeValue.slice(range.startOffset, range.endOffset);
  let out = range.startContainer.nodeValue.slice(range.startOffset);
  for (let i = from + 1; i < to; i++) out += nodes[i].nodeValue;
  return out + range.endContainer.nodeValue.slice(0, range.endOffset);
}

function highlighted(): FakeRange[] {
  return highlights.get('cebian-citation')?.ranges ?? [];
}

function run(...directives: TextDirective[]) {
  return highlightTextDirective(directives);
}

describe('highlightTextDirective', () => {
  beforeEach(() => {
    highlights = new Map();
    rangeTop = 1000;
    selection = {
      ranges: [],
      get rangeCount() {
        return this.ranges.length;
      },
      getRangeAt(i: number) {
        return this.ranges[i];
      },
      removeAllRanges: vi.fn(() => {
        selection.ranges = [];
      }),
      addRange: vi.fn((r: FakeRange) => {
        selection.ranges.push(r);
      }),
    };
    windowFind = vi.fn(() => false);
    scrollBy = vi.fn();
    vi.stubGlobal('getComputedStyle', (e: FakeElement) => ({ overflowY: e.overflowY, display: e.display }));
    vi.stubGlobal('NodeFilter', { SHOW_ELEMENT: 1, SHOW_TEXT: 4 });
    vi.stubGlobal('CSS', { highlights });
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('window', { getSelection: () => selection, find: windowFind, innerHeight: 800, scrollBy });
    vi.stubGlobal('document', {
      get body() {
        return body;
      },
      createTreeWalker: (root: FakeElement) => {
        const nodes = allNodes(root);
        let i = 0;
        return { nextNode: () => nodes[i++] ?? null };
      },
      createRange: makeRange,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('大小写 / 空白不同也能命中，Range 精确落在原串上并滚动过去', () => {
    const p = el('p', 'Intro.  The Quick\n   brown fox jumps.');
    mount(el('body', p));
    expect(run({ start: 'the quick brown fox' })).toBe('highlighted');
    const [range] = highlighted();
    expect(rangeText(range)).toBe('The Quick\n   brown fox');
    expect(scrollBy).toHaveBeenCalledWith({ top: 600, behavior: 'smooth' });
  });

  it('自定义元素（如 GitHub 的 <g-emoji>）与 TT / STRIKE 等按行内处理，段落里的原文能匹配', () => {
    mount(el('body', el('p', 'Ship it ', el('g-emoji', '🚀'), ' today with ', el('tt', 'tt'), el('strike', ' old'), ' confidence')));
    expect(run({ start: 'ship it 🚀 today', end: 'tt old confidence' })).toBe('highlighted');
    expect(highlighted()).toHaveLength(1);
  });

  it('没有文字的块级元素（<hr>、空 <div>）夹在中间也是段边界（Codex 例）', () => {
    mount(el('body', el('div', '营收增长1%', el('hr'), '成本增长12%')));
    expect(run({ start: '营收增长', end: '12%' })).toBe('not-found');
    expect(run({ start: '营收增长1%' })).toBe('highlighted');
    mount(el('body', el('div', 'alpha beta', el('div'), 'gamma delta')));
    expect(run({ start: 'beta gamma' })).toBe('not-found');
    expect(run({ start: 'alpha', end: 'delta' })).toBe('not-found');
    expect(run({ start: 'gamma delta' })).toBe('highlighted');
  });

  it('display:none 的元素不是段边界', () => {
    const hidden = el('div', 'secret');
    hidden.display = 'none';
    mount(el('body', el('p', 'alpha ', hidden, ' gamma')));
    expect(run({ start: 'alpha secret gamma' })).toBe('highlighted');
    hidden.hidden = true;
    expect(run({ start: 'alpha gamma' })).toBe('highlighted');
  });

  it('小写 tagName（XHTML 页面）照样识别行内与块级', () => {
    mount(rawEl('body', rawEl('p', 'alpha ', rawEl('b', 'beta'), ' gamma'), rawEl('p', 'delta')));
    expect(run({ start: 'alpha beta gamma' })).toBe('highlighted');
    expect(run({ start: 'gamma delta' })).toBe('not-found');
  });

  it('能取到计算样式时按 display 判断：display:block 的 span 是段落边界，display:inline 的 div 不是', () => {
    const blockSpan = el('span', 'beta');
    blockSpan.display = 'block';
    const inlineDiv = el('div', 'delta');
    inlineDiv.display = 'inline';
    const p = el('p', 'alpha ', blockSpan, ' gamma ', inlineDiv, ' epsilon');
    p.display = 'block';
    mount(el('body', p));
    expect(run({ start: 'alpha beta' })).toBe('not-found');
    expect(run({ start: 'gamma delta epsilon' })).toBe('highlighted');
  });

  it('跨行内元素拼接（无额外空格）；跨块级元素的原文不算同一段，找不到', () => {
    mount(el('body', el('p', 'alpha ', el('b', 'be'), 'ta gamma'), el('p', 'delta epsilon')));
    expect(run({ start: 'beta gamma' })).toBe('highlighted');
    expect(rangeText(highlighted()[0])).toBe('beta gamma');
    expect(run({ start: 'gamma delta' })).toBe('not-found');
  });

  it('prefix / suffix 可以在相邻段落里（只有高亮范围本身要在同一段内）', () => {
    mount(el('body', el('h2', 'Pricing'), el('p', 'the price rises in winter')));
    run({ prefix: 'pricing', start: 'the price rises' });
    expect(rangeText(highlighted()[0])).toBe('the price rises');
  });

  it('start,end 跨段 → 找不到（Codex 例：第一段 1%，下一段才有 12%）', () => {
    mount(el('body', el('p', 'Revenue grew by 1% this year.'), el('p', 'Meanwhile expenses grew 12% overall.')));
    expect(run({ start: 'Revenue grew', end: '12%' })).toBe('not-found');
  });

  it('start,end 跨段时，后面同一段里的 start 仍能配上', () => {
    mount(el('body', el('p', 'Revenue grew by 1%.'), el('p', 'Revenue grew by 12% again.')));
    run({ start: 'Revenue grew', end: '12%' });
    expect(rangeText(highlighted()[0])).toBe('Revenue grew by 12%');
  });

  it('整段范围长度按 start 起点到 end 终点计算：恰好 5000 可以，5001 不行', () => {
    // 'aaa ' + x… + ' zzz'：归一化后整段长度 = 4 + n + 4
    const make = (total: number) => `aaa ${'x'.repeat(total - 8)} zzz`;
    mount(el('body', el('p', make(5000))));
    expect(run({ start: 'aaa', end: 'zzz' })).toBe('highlighted');
    mount(el('body', el('p', make(5001))));
    expect(run({ start: 'aaa', end: 'zzz' })).toBe('not-found');
  });

  it('<br> 两侧补虚拟空格：照抄成带空格的原文也能命中', () => {
    mount(el('body', el('p', 'first line', el('br'), 'second line')));
    expect(run({ start: 'line second' })).toBe('highlighted');
    expect(rangeText(highlighted()[0])).toBe('linesecond');
  });

  it('原文在页内 overflow 滚动容器里 → 先把容器滚到原文居中，再滚窗口', () => {
    const box = el('div', el('p', 'deep inside the box target text'));
    box.overflowY = 'auto';
    box.scrollHeight = 3000;
    box.clientHeight = 400;
    box.top = 100;
    mount(el('body', box));
    rangeTop = 1500;
    run({ start: 'target text' });
    // 原文距容器顶 1400，让它停在容器中间：1400 - 200
    expect(box.scrollTop).toBe(1200);
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('不可滚动的祖先（overflow visible / 内容没超出）不动', () => {
    const box = el('div', el('p', 'plain target'));
    box.overflowY = 'auto';
    mount(el('body', box));
    run({ start: 'target' });
    expect(box.scrollTop).toBe(0);
  });

  it('注册高亮抛错 → 退回选区，不当成找不到', () => {
    vi.stubGlobal('Highlight', class {
      constructor() {
        throw new Error('boom');
      }
    });
    mount(el('body', el('p', 'fallback works')));
    expect(run({ start: 'works' })).toBe('selected');
    expect(selection.addRange).toHaveBeenCalledTimes(1);
  });

  it('start,end 长句：从 start 起到其后第一个 end 止', () => {
    mount(el('body', el('p', 'One two three four five six seven eight.')));
    run({ start: 'two three', end: 'six seven' });
    expect(rangeText(highlighted()[0])).toBe('two three four five six seven');
  });

  it('重复文本按 prefix 消歧', () => {
    mount(el('body', el('li', 'apple: price rises'), el('li', 'banana: price rises')));
    run({ prefix: 'banana:', start: 'price rises' });
    const [range] = highlighted();
    expect(range.startContainer.nodeValue).toBe('banana: price rises');
    expect(rangeText(range)).toBe('price rises');
  });

  it('重复文本按 suffix 消歧（含 start,end）', () => {
    mount(el('body', el('p', 'see the docs here. see the docs there.')));
    run({ start: 'see', end: 'docs', suffix: 'there' });
    expect(rangeText(highlighted()[0])).toBe('see the docs');
    expect(highlighted()[0].startOffset).toBe(19);
  });

  it('prefix / suffix 都对不上 → 退回第一个出现处；没有上下文 → 取第一个', () => {
    mount(el('body', el('p', 'x foo y foo z')));
    run({ prefix: 'nope', start: 'foo' });
    expect(highlighted()[0].startOffset).toBe(2);
    highlights.clear();
    run({ start: 'foo' });
    expect(highlighted()[0].startOffset).toBe(2);
  });

  it('跳过 script / style / 不可见元素里的文本', () => {
    const hidden = el('div', 'secret target');
    hidden.hidden = true;
    mount(el('body', el('script', 'target here'), hidden, el('p', 'visible target')));
    run({ start: 'target' });
    expect(highlighted()[0].startContainer.nodeValue).toBe('visible target');
  });

  it('多条指令全部高亮；再次调用先清掉旧高亮', () => {
    mount(el('body', el('p', 'first point'), el('p', 'second point')));
    run({ start: 'first' }, { start: 'second' });
    expect(highlighted().map(rangeText)).toEqual(['first', 'second']);
    run({ start: 'second' });
    expect(highlighted().map(rangeText)).toEqual(['second']);
  });

  it('找不到 → 清掉旧高亮，用 window.find 按 start 再试；也没有就 not-found', () => {
    mount(el('body', el('p', 'something')));
    highlights.set('cebian-citation', new FakeHighlight());
    expect(run({ start: 'missing text' })).toBe('not-found');
    expect(highlights.has('cebian-citation')).toBe(false);
    expect(windowFind).toHaveBeenCalledWith('missing text', false, false, true);
    const node = textNodes(body)[0];
    windowFind.mockImplementationOnce(() => (selectText(node, 0, 4), true));
    expect(run({ start: 'in shadow dom' })).toBe('selected');
  });

  it('window.find 兜底：同一容器内 start,end 之间隔着标题 → 不算找到（Codex 例）', () => {
    // <div>营收增长 1%<h2>成本</h2>成本增长 12%</div>：首尾块级祖先都是同一个 div，但中间跨了 h2
    mount(el('body', el('div', '营收增长 1%', el('h2', '成本'), '成本增长 12%')));
    const [first, , last] = textNodes(body);
    windowFind.mockImplementation((s: string) => {
      if (s === '营收*') return (selectText(first, 0, 2), true);
      if (s === '12%*') return (selectText(last, 5, 8), true);
      return false;
    });
    expect(run({ start: '营收*', end: '12%*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：中间只有行内元素 → 照常选中；跨 <br> → 不算找到', () => {
    mount(el('body', el('p', 'alpha ', el('b', 'beta'), ' gamma')));
    let [first, , last] = textNodes(body);
    windowFind.mockImplementation((s: string) => {
      if (s === 'A*') return (selectText(first, 0, 5), true);
      if (s === 'G*') return (selectText(last, 1, 6), true);
      return false;
    });
    expect(run({ start: 'A*', end: 'G*' })).toBe('selected');
    expect(selection.getRangeAt(0).toString()).toBe('alpha beta gamma');

    mount(el('body', el('p', 'alpha ', el('br'), ' gamma')));
    [first, last] = textNodes(body);
    expect(run({ start: 'A*', end: 'G*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：可见范围在 shadow DOM 里（Range 折叠在宿主处）且不支持 getComposedRanges → 只有 start 保留选区，带 end 判找不到', () => {
    mount(el('body', el('p', 'host')));
    const node = textNodes(body)[0];
    // 折叠的 Range：模拟 getRangeAt 只给出宿主位置
    windowFind.mockImplementation(() => (selectText(node, 1, 1), true));
    expect(run({ start: 'SHADOW*' })).toBe('selected');
    expect(selection.rangeCount).toBe(1);
    expect(run({ start: 'SHADOW*', end: 'END*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：shadow DOM 里的原文经 getComposedRanges 取真实位置，照常做长度 / 块边界校验', () => {
    // 文本挂在 body 下方便替身计算，getRootNode 返回带 host 的对象表示它在 shadow 里
    mount(el('body', el('div', 'alpha shadow beta', el('h2', 'head'), 'gamma end words'), el('p', 'host')));
    const [a, , c, host] = textNodes(body);
    a.rootNode = { host: {} };
    c.rootNode = { host: {} };
    let real: { startContainer: FakeText; startOffset: number; endContainer: FakeText; endOffset: number; collapsed: boolean } | null = null;
    (selection as unknown as { getComposedRanges: unknown }).getComposedRanges = vi.fn(() => [real]);
    windowFind.mockImplementation((s: string) => {
      selectText(host, 0, 0);
      if (s === 'ALPHA*') real = { startContainer: a, startOffset: 0, endContainer: a, endOffset: 12, collapsed: false };
      else if (s === 'END*') real = { startContainer: c, startOffset: 6, endContainer: c, endOffset: 15, collapsed: false };
      else if (s === 'BETA*') real = { startContainer: a, startOffset: 13, endContainer: a, endOffset: 17, collapsed: false };
      return true;
    });
    expect(run({ start: 'ALPHA*' })).toBe('selected');
    expect(selection.getRangeAt(0).toString()).toBe('alpha shadow');
    expect(run({ start: 'ALPHA*', end: 'BETA*' })).toBe('selected');
    expect(selection.getRangeAt(0).toString()).toBe('alpha shadow beta');
    // start 与 end 之间隔着 <h2> → 跨段
    expect(run({ start: 'ALPHA*', end: 'END*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：两段直接挂在 shadowRoot 下（公共祖先是 ShadowRoot）跨段 → 找不到', () => {
    const shadow = el('x-root', el('p', 'alpha beta'), el('p', 'gamma delta'));
    shadow.nodeType = 11; // 模拟 ShadowRoot（DocumentFragment）
    mount(el('body', shadow, el('p', 'host')));
    const [a, b, host] = textNodes(body);
    a.rootNode = { host: {} };
    b.rootNode = { host: {} };
    let real: { startContainer: FakeText; startOffset: number; endContainer: FakeText; endOffset: number; collapsed: boolean } | null = null;
    (selection as unknown as { getComposedRanges: unknown }).getComposedRanges = vi.fn(() => [real]);
    windowFind.mockImplementation((s: string) => {
      selectText(host, 0, 0);
      if (s === 'A*') real = { startContainer: a, startOffset: 0, endContainer: a, endOffset: 5, collapsed: false };
      else if (s === 'B*') real = { startContainer: a, startOffset: 6, endContainer: a, endOffset: 10, collapsed: false };
      else real = { startContainer: b, startOffset: 6, endContainer: b, endOffset: 11, collapsed: false };
      return true;
    });
    expect(run({ start: 'A*', end: 'B*' })).toBe('selected');
    expect(run({ start: 'A*', end: 'D*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：命中 <input> / <textarea> 里的文字 → 找不到（与自有匹配跳过文本控件一致）', () => {
    const input = el('input');
    const textarea = el('textarea');
    const div = el('div', input, textarea);
    mount(el('body', el('p', 'host'), div));
    const host = textNodes(body)[0];
    const doc = document as unknown as { activeElement: unknown };
    // ① 折叠点的下一个子节点是文本控件
    windowFind.mockImplementation(() => {
      const r = makeRange() as unknown as { setStart(n: unknown, o: number): void; setEnd(n: unknown, o: number): void };
      r.setStart(div, 0);
      r.setEnd(div, 0);
      selection.ranges = [r as unknown as FakeRange];
      Object.defineProperty(r, 'collapsed', { value: true });
      return true;
    });
    expect(run({ start: 'IN INPUT*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
    // ② 查找把焦点移进了 textarea
    doc.activeElement = null;
    windowFind.mockImplementation(() => {
      selectText(host, 1, 1);
      doc.activeElement = textarea;
      return true;
    });
    expect(run({ start: 'IN TEXTAREA*' })).toBe('not-found');
    // ③ 焦点本来就在 textarea（不是这次查找移进去的）、折叠点也不指向控件 → 仍按 shadow 情况处理
    windowFind.mockImplementation(() => (selectText(host, 1, 1), true));
    expect(run({ start: 'SHADOW*' })).toBe('selected');
  });

  it('window.find 兜底：Range 里夹着 display:none 的块级元素不算跨段', () => {
    const hidden = el('div', 'x');
    hidden.display = 'none';
    hidden.hidden = true;
    mount(el('body', el('p', 'alpha ', hidden, ' gamma')));
    const [first, , last] = textNodes(body);
    windowFind.mockImplementation((s: string) => {
      if (s === 'A*') return (selectText(first, 0, 5), true);
      if (s === 'G*') return (selectText(last, 1, 6), true);
      return false;
    });
    expect(run({ start: 'A*', end: 'G*' })).toBe('selected');
  });

  it('window.find 兜底：只有 start 时同样受 5000 字符上限约束', () => {
    const long = 'x'.repeat(5001);
    mount(el('body', el('p', long)));
    const node = textNodes(body)[0];
    windowFind.mockImplementation(() => (selectText(node, 0, 5001), true));
    expect(run({ start: 'LONG*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
    windowFind.mockImplementation(() => (selectText(node, 0, 5000), true));
    expect(run({ start: 'LONG*' })).toBe('selected');
  });

  it('start,end 的末尾已变 → window.find 只找到开头也算找不到，并清掉选区', () => {
    const p = el('p', 'Revenue grew by 1% last year.');
    mount(el('body', p));
    const node = textNodes(body)[0];
    // 内建查找能找到开头，但找不到已变的末尾 "12%"
    windowFind.mockImplementation((s: string) => {
      if (s === 'Revenue grew') {
        selectText(node, 0, 12);
        return true;
      }
      return false;
    });
    expect(run({ start: 'Revenue grew', end: '12% last year' })).toBe('not-found');
    expect(windowFind).toHaveBeenCalledWith('12% last year', false, false, false);
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：start 与其后的 end 都找到 → 选中从 start 到 end 的整段', () => {
    mount(el('body', el('p', 'alpha beta gamma delta')));
    const node = textNodes(body)[0];
    // 让自己的匹配失败（带 * 的伪造文本不在拼出的正文里），只靠 window.find 替身给出位置
    windowFind.mockImplementation((s: string) => {
      if (s === 'ALPHA*') return (selectText(node, 0, 5), true);
      if (s === 'GAMMA*') return (selectText(node, 11, 16), true);
      return false;
    });
    expect(run({ start: 'ALPHA*', end: 'GAMMA*' })).toBe('selected');
    expect(selection.rangeCount).toBe(1);
    expect(selection.getRangeAt(0).toString()).toBe('alpha beta gamma');
  });

  it('window.find 兜底：start 与 end 不在同一块级元素里 → 不算找到', () => {
    mount(el('body', el('p', 'alpha beta'), el('p', 'gamma delta')));
    const [first, second] = textNodes(body);
    windowFind.mockImplementation((s: string) => {
      if (s === 'A*') return (selectText(first, 0, 5), true);
      if (s === 'G*') return (selectText(second, 0, 5), true);
      return false;
    });
    expect(run({ start: 'A*', end: 'G*' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('window.find 兜底：end 在 start 之前 → 不算找到', () => {
    mount(el('body', el('p', 'alpha beta gamma delta')));
    const node = textNodes(body)[0];
    windowFind.mockImplementation((s: string) => {
      if (s === 'X1') return (selectText(node, 11, 16), true);
      if (s === 'X2') return (selectText(node, 0, 5), true);
      return false;
    });
    expect(run({ start: 'X1', end: 'X2' })).toBe('not-found');
    expect(selection.rangeCount).toBe(0);
  });

  it('end 离 start 过远（超出同段的合理跨度）→ 不配对', () => {
    mount(el('body', el('p', `start here ${'filler '.repeat(1000)} end here`)));
    expect(run({ start: 'start here', end: 'end here' })).toBe('not-found');
  });

  it('长页面：大量重复 start + 唯一 end + suffix 不匹配，50 万字符内很快返回', () => {
    const big = 'ab '.repeat(170_000) + 'zz end';
    mount(el('body', el('p', big)));
    const t0 = performance.now();
    // 严格轮（要求 suffix）逐个 start 都对不上；宽松轮退回最近能配上 end 的那一处
    expect(run({ start: 'ab', end: 'zz', suffix: 'nomatch' })).toBe('highlighted');
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1500);
    expect(rangeText(highlighted()[0]).endsWith('zz')).toBe(true);
  });

  it('长页面归一化：50 万字符正常命中末尾原文', () => {
    const big = 'Lorem Ipsum Dolor '.repeat(28_000) + 'Final Words Here';
    mount(el('body', el('p', big)));
    const t0 = performance.now();
    expect(run({ start: 'final words here' })).toBe('highlighted');
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(rangeText(highlighted()[0])).toBe('Final Words Here');
  });

  it('不支持 CSS Highlight API → 退回选区', () => {
    vi.stubGlobal('CSS', {});
    mount(el('body', el('p', 'pick me please')));
    expect(run({ start: 'me please' })).toBe('selected');
    expect(selection.addRange).toHaveBeenCalledTimes(1);
    expect(rangeText(selection.addRange.mock.calls[0][0])).toBe('me please');
  });

  it('大小写展开（İ → i̇）不打乱偏移映射', () => {
    mount(el('body', el('p', 'İstanbul is big')));
    run({ start: 'is big' });
    expect(rangeText(highlighted()[0])).toBe('is big');
  });
});
