// 网页原文引用（#109）的页内高亮：在页面里找到 Text Fragment 指令对应的原文，高亮并滚动过去。
//
// 本文件只放注入页面执行的函数（由 text-fragment.ts 的 openCitation 经 chrome.scripting 注入），
// 与扩展侧的 URL 解析 / 标签匹配分开：这里的代码运行在网页里，规则完全不同（必须自包含）。

/** 一条 text 指令：`text=[prefix-,]start[,end][,-suffix]`，各段已解码。 */
interface TextDirective {
  prefix?: string;
  start: string;
  end?: string;
  suffix?: string;
}

/** 页内高亮的结局：`highlighted` = CSS Highlight；`selected` = 不支持 Highlight API 时退回选区。 */
type HighlightOutcome = 'highlighted' | 'selected' | 'not-found';

// ─── 注入页面的函数（自包含，运行在内容脚本的隔离环境） ───
// 重要：必须完全自包含，不能闭包引用任何外部变量；参数只能经 executeScript 的 `args` 传入。

/**
 * 注入页面执行的高亮函数。**必须自包含**：`chrome.scripting.executeScript` 用 `toString()`
 * 序列化它，不能引用函数体外的任何变量（外部常量、import 在页内都不存在，所以高亮名称以字面量
 * 重复一份；类型注解编译后擦除，不受影响）。永不 throw（chrome.scripting 会吞掉页内异常），
 * 结局编码成字符串返回。
 *
 * 匹配到的整段范围不得跨越块级元素（与提示词「原文在同一段内」一致），也不得超过 5000 字符；
 * 自有匹配允许跨 <br>（同一段里的换行），window.find 兜底拿不到这层信息，遇到 <br> 也按跨段处理。
 *
 * 流程：TreeWalker 把正文文本节点拼成一条串（不同块级容器之间补一个虚拟空格，不对应任何节点，
 * 同时记下块边界位置）→
 * 大小写 / 空白归一化并保留「归一化下标 → 原串下标」映射 → 按 prefix / start / end / suffix 匹配
 *（重复文本先按 prefix / suffix 消歧，都不满足再退回第一个出现处）→ 映射回文本节点构造精确 Range →
 * CSS Custom Highlight API 高亮（先清掉上次的）并滚动到第一处（含页内滚动容器）。不支持 Highlight API
 * 时退回选区；自己的匹配一处都没找到时，最后用 window.find 试一次（带 end 的指令要求 end 也找到）。
 */
function highlightTextDirective(directives: TextDirective[]): HighlightOutcome {
  const name = 'cebian-citation';
  try {
    const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
    const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
    highlights?.delete(name);

    // ① 拼正文文本
    const skipped = 'script,style,noscript,template,textarea';
    // 块级判断（自有匹配与 window.find 兜底共用）：优先看计算样式 display——inline / inline-block /
    // inline-flex 等、contents、ruby 系列都算行内，display:none 不占版面也不算块（不构成段边界），
    // 其余算块级；取不到样式时退回行内标签白名单
    //（tagName 先转大写，兼容 XHTML 的小写；含 `-` 的自定义元素如 GitHub 的 <g-emoji> 一律按行内）。
    // 结果按元素缓存：每个元素最多读一次样式，页面样式此时早已算好，读取开销很小。
    const inlineTags = new Set([
      'A', 'ABBR', 'ACRONYM', 'B', 'BDI', 'BDO', 'BIG', 'CITE', 'CODE', 'DATA', 'DEL', 'DFN', 'EM', 'FONT',
      'I', 'IMG', 'INS', 'KBD', 'LABEL', 'MARK', 'MATH', 'NOBR', 'OUTPUT', 'Q', 'RP', 'RT', 'RUBY', 'S', 'SAMP',
      'SMALL', 'SPAN', 'STRIKE', 'STRONG', 'SUB', 'SUP', 'SVG', 'TEXT', 'TSPAN', 'TIME', 'TT', 'U', 'VAR', 'WBR',
    ]);
    const blockCache = new Map<Element, boolean>();
    const isBlock = (el: Element): boolean => {
      let block = blockCache.get(el);
      if (block === undefined) {
        let display = '';
        try {
          display = getComputedStyle(el).display || '';
        } catch {
          // 取不到样式（如节点已脱离文档）时走下面的白名单
        }
        if (display) {
          block = !(
            display.startsWith('inline') || display === 'contents' || display.startsWith('ruby') || display === 'none'
          );
        } else {
          const tag = el.tagName.toUpperCase();
          block = !(inlineTags.has(tag) || tag.includes('-'));
        }
        blockCache.set(el, block);
      }
      return block;
    };
    const isBr = (el: Element): boolean => el.tagName.toUpperCase() === 'BR';
    const blockOf = (el: Element | null): Element | null => {
      let cur = el;
      while (cur && !isBlock(cur)) cur = cur.parentElement;
      return cur;
    };
    const visibility = new Map<Element, boolean>();
    const isVisible = (el: Element): boolean => {
      let v = visibility.get(el);
      if (v === undefined) {
        const check = (el as Element & { checkVisibility?: () => boolean }).checkVisibility;
        v = typeof check === 'function' ? check.call(el) : true;
        visibility.set(el, v);
      }
      return v;
    };
    const root = document.body;
    if (!root) return 'not-found';
    const segments: { node: Text; start: number }[] = [];
    // 块边界：块级容器之间那个虚拟空格在 flat 里的下标（升序）
    const boundaries: number[] = [];
    let flat = '';
    let lastBlock: Element | null = null;
    // 上一段文字之后进入过可见块级元素（含 <hr>、空 <div> 这类没有文字的块）：下一段文字前要记段边界。
    // 离开块级元素回到外层时，下一段文字的块级祖先会变，由 block !== lastBlock 记边界
    let enteredBlock = false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 1) {
        const el = n as Element;
        // <br> 两侧在 read_page 输出里是换行：补一个虚拟空格，别把两侧文字拼成一个词
        if (isBr(el)) {
          if (segments.length > 0) flat += ' ';
        } else if (segments.length > 0 && isBlock(el) && isVisible(el)) {
          enteredBlock = true;
        }
        continue;
      }
      const value = n.nodeValue ?? '';
      const parent = n.parentElement;
      if (!value || !parent || parent.closest(skipped) || !isVisible(parent)) continue;
      const block = blockOf(parent);
      if (segments.length > 0 && (block !== lastBlock || enteredBlock)) {
        boundaries.push(flat.length);
        flat += ' ';
      }
      enteredBlock = false;
      lastBlock = block;
      segments.push({ node: n as Text, start: flat.length });
      flat += value;
    }

    // ② 归一化：小写、空白串合并成一个空格；map[i] = 归一化串第 i 个字符在原串里的下标。
    // 按 charCode 判断空白（与 /\s/ 同一集合）、ASCII 走快路径，长页面上逐字符开销要小。
    const isSpace = (c: number): boolean =>
      c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
      c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
    const normalize = (s: string): { text: string; map: number[] } => {
      const chars: string[] = [];
      const map: number[] = [];
      let inSpace = false;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (isSpace(c)) {
          if (!inSpace) {
            chars.push(' ');
            map.push(i);
            inSpace = true;
          }
          continue;
        }
        inSpace = false;
        if (c < 128) {
          chars.push(String.fromCharCode(c >= 65 && c <= 90 ? c + 32 : c));
          map.push(i);
          continue;
        }
        const lower = s[i].toLowerCase();
        for (let k = 0; k < lower.length; k++) {
          chars.push(lower[k]);
          map.push(i);
        }
      }
      return { text: chars.join(''), map };
    };
    const hay = normalize(flat);
    const needle = (s: string | undefined): string => (s ? normalize(s).text.trim() : '');
    // 整段范围（start 起点到 end 终点）的最大长度：原文要求在同一段内，过长说明 end 配到了别处
    const maxSpan = 5000;
    // 归一化串里的 [from, to) 是否跨越块边界：换算回 flat 下标（首尾都是真实字符），二分找其间的边界
    const crossesBlock = (from: number, to: number): boolean => {
      const flatFrom = hay.map[from];
      const flatLast = hay.map[to - 1];
      let lo = 0;
      let hi = boundaries.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (boundaries[mid] <= flatFrom) lo = mid + 1;
        else hi = mid;
      }
      return lo < boundaries.length && boundaries[lo] < flatLast;
    };
    const rangeOk = (from: number, to: number): boolean => to - from <= maxSpan && !crossesBlock(from, to);

    // ③ 匹配：返回归一化串里的 [from, to)
    const findMatch = (d: TextDirective): { from: number; to: number } | null => {
      const start = needle(d.start);
      if (!start) return null;
      const end = needle(d.end);
      const prefix = needle(d.prefix);
      const suffix = needle(d.suffix);
      const text = hay.text;
      const prefixOk = (from: number) =>
        !prefix || text.slice(Math.max(0, from - prefix.length - 1), from).trimEnd().endsWith(prefix);
      const suffixOk = (to: number) =>
        !suffix || text.slice(to, to + suffix.length + 1).trimStart().startsWith(suffix);
      const search = (strict: boolean): { from: number; to: number } | null => {
        // start 单调后移，它之后最近的 end 也单调后移：缓存上一次找到的 end，仍在本次 start 之后就直接复用，
        // 大量重复 start + suffix 对不上时整体仍是线性的
        let endAt = -1;
        for (let i = text.indexOf(start); i >= 0; i = text.indexOf(start, i + 1)) {
          if (strict && !prefixOk(i)) continue;
          const afterStart = i + start.length;
          if (!end) {
            if (rangeOk(i, afterStart) && (!strict || suffixOk(afterStart))) return { from: i, to: afterStart };
            continue;
          }
          // 每个 start 只配它之后最近的 end（范围最短；若它已跨段，这个 start 所在段里就没有 end）；
          // 跨段 / 超长 / suffix 对不上就换下一个 start
          if (endAt < afterStart) endAt = text.indexOf(end, afterStart);
          // 这个 start 之后已经没有 end，更靠后的 start 也不会有
          if (endAt < 0) return null;
          const to = endAt + end.length;
          if (rangeOk(i, to) && (!strict || suffixOk(to))) return { from: i, to };
        }
        return null;
      };
      return search(true) ?? (prefix || suffix ? search(false) : null);
    };

    // ④ 原串下标 → (文本节点, 节点内偏移)：二分找最后一个 start <= offset 的片段
    const locate = (offset: number): { node: Text; offset: number } => {
      let lo = 0;
      let hi = segments.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segments[mid].start <= offset) lo = mid;
        else hi = mid - 1;
      }
      const seg = segments[lo];
      return { node: seg.node, offset: Math.min(offset - seg.start, seg.node.nodeValue?.length ?? 0) };
    };

    const ranges: Range[] = [];
    for (const d of directives) {
      const m = findMatch(d);
      if (!m) continue;
      // 匹配串首尾都不是空格（needle 已 trim），所以首尾字符必定落在真实文本节点里，不会落在虚拟空格上
      const startPos = locate(hay.map[m.from]);
      const lastChar = locate(hay.map[m.to - 1]);
      const range = document.createRange();
      range.setStart(startPos.node, startPos.offset);
      range.setEnd(lastChar.node, lastChar.offset + 1);
      ranges.push(range);
    }

    const selection = window.getSelection();
    if (ranges.length === 0) {
      // 自己的匹配没找到（如原文在 shadow DOM 里）：用浏览器内建查找最后试一次。带 end 的指令
      // 要在 start 之后也找到 end（原文末尾已变，如 "12%" 变成 "1%"，就不算找到）；得到的整段范围再按
      // 与自有匹配相同的规则校验：不超过 5000 字符、不跨块级元素（也不跨 <br>），否则清掉选区判找不到
      const find = (window as Window & { find?: (s: string, ...flags: boolean[]) => boolean }).find;
      const first = directives[0];
      if (!first || typeof find !== 'function' || !selection) return 'not-found';
      const fail = (): HighlightOutcome => {
        selection.removeAllRanges();
        return 'not-found';
      };
      // 整段范围是否在同一段内：Range 覆盖到的任何可见块级元素或 <br> 都意味着跨了段落边界。
      // 公共祖先之下与 Range 相交的元素才会被遍历到；包住整段的祖先不在其中
      const withinBlock = (range: Range): boolean => {
        const common = range.commonAncestorContainer;
        // 只有公共祖先是文本节点（整段在一个文本节点里）才直接放行；元素、ShadowRoot（两段直接挂在
        // shadowRoot 下时就是它）、Document 都要遍历校验
        if (common.nodeType === 3) return true;
        const walker = document.createTreeWalker(common, NodeFilter.SHOW_ELEMENT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (n.nodeType !== 1 || !range.intersectsNode(n)) continue;
          const el = n as Element;
          if ((isBr(el) || isBlock(el)) && isVisible(el)) return false;
        }
        return true;
      };
      // 页面里全部 open shadowRoot（含嵌套），供 getComposedRanges 穿透
      const openShadowRoots = (): ShadowRoot[] => {
        const out: ShadowRoot[] = [];
        const visit = (from: Node) => {
          const w = document.createTreeWalker(from, NodeFilter.SHOW_ELEMENT);
          for (let n = w.nextNode(); n; n = w.nextNode()) {
            const shadow = (n as Element).shadowRoot;
            if (shadow) {
              out.push(shadow);
              visit(shadow);
            }
          }
        };
        visit(document.body);
        return out;
      };
      // window.find 命中 <input> / <textarea> 里的文字时，选区折叠在文本控件所在位置、焦点移进控件。
      // 自有匹配有意跳过文本控件，这里同样不算找到
      const isTextControl = (node: Node | null | undefined): boolean =>
        !!node && node.nodeType === 1 && /^(INPUT|TEXTAREA)$/i.test((node as Element).tagName);
      const pointsAtTextControl = (container: Node, offset: number): boolean =>
        isTextControl(container) || isTextControl(container.childNodes?.[offset]);
      // 读 window.find 刚选中的范围。原文在 shadow DOM 里时 getRangeAt 只给出折叠在宿主处的 Range，
      // 这时用 getComposedRanges 取 shadow 内的真实位置，重建成可校验的 Range；
      // 浏览器不支持（或取回的仍不在 shadow 里）时返回 'unverifiable'：选中了原文，但无法校验。
      // focusBefore = 查找前的焦点元素，用来分辨焦点是不是被这次查找移进了文本控件
      const foundRange = (focusBefore: Element | null): Range | 'unverifiable' | null => {
        if (!selection.rangeCount) return null;
        const range = selection.getRangeAt(0);
        if (!range.collapsed) return range.cloneRange();
        const focus = document.activeElement;
        if (pointsAtTextControl(range.startContainer, range.startOffset) || (focus !== focusBefore && isTextControl(focus))) {
          return null;
        }
        const composed = (
          selection as Selection & { getComposedRanges?: (o: { shadowRoots: ShadowRoot[] }) => StaticRange[] }
        ).getComposedRanges;
        if (typeof composed !== 'function') return 'unverifiable';
        try {
          const [real] = composed.call(selection, { shadowRoots: openShadowRoots() });
          const root = real?.startContainer.getRootNode();
          if (!real || real.collapsed || !root || root === document || !('host' in root)) return 'unverifiable';
          if (pointsAtTextControl(real.startContainer, real.startOffset)) return null;
          const rebuilt = document.createRange();
          rebuilt.setStart(real.startContainer, real.startOffset);
          rebuilt.setEnd(real.endContainer, real.endOffset);
          return rebuilt;
        } catch {
          return 'unverifiable';
        }
      };
      const accept = (range: Range): HighlightOutcome => {
        const text = range.toString();
        // 空白范围（如只框住一个控件）不算找到原文
        if (range.collapsed || !text.trim() || text.length > maxSpan || !withinBlock(range)) return fail();
        selection.removeAllRanges();
        selection.addRange(range);
        return 'selected';
      };
      selection.removeAllRanges();
      let focusBefore = document.activeElement;
      if (!find.call(window, first.start, false, false, true)) return fail();
      const startRange = foundRange(focusBefore);
      if (!startRange) return fail();
      if (startRange === 'unverifiable') {
        // 只有 start：浏览器已选中原文（查找词本身不会跨段、也不会超长），保留选区；
        // 带 end：整段无法校验，保守判找不到
        return first.end ? fail() : 'selected';
      }
      if (!first.end) return accept(startRange);
      // 不回绕：end 只能出现在 start 之后
      focusBefore = document.activeElement;
      if (!find.call(window, first.end, false, false, false)) return fail();
      const endRange = foundRange(focusBefore);
      if (!endRange || endRange === 'unverifiable') return fail();
      const whole = document.createRange();
      whole.setStart(startRange.startContainer, startRange.startOffset);
      // end 落在 start 之前（或与 start 不在同一棵树里，如一个在 shadow 内一个在外）时 setEnd 会把
      // Range 折叠成空，accept 判为找不到
      whole.setEnd(endRange.endContainer, endRange.endOffset);
      return accept(whole);
    }

    let outcome: HighlightOutcome = 'selected';
    if (highlights && typeof HighlightCtor === 'function') {
      try {
        highlights.set(name, new HighlightCtor(...ranges));
        outcome = 'highlighted';
      } catch {
        // 注册高亮失败（如受包装的对象不接受 Range）时退回下面的选区，别把已找到的匹配当成找不到
      }
    }
    if (outcome === 'selected') {
      selection?.removeAllRanges();
      selection?.addRange(ranges[0]);
    }

    // ⑤ 滚动：原文可能在页内 overflow 滚动容器里——由内向外把每层可滚动祖先滚到让原文居中
    //（即时滚动，保证外层量到的位置是内层滚完后的），最后按 Range 自身位置平滑滚动窗口。
    // 按 Range 而不是宿主元素滚动：宿主比视口还高（纯文本页的整篇 <pre>、长代码块）时元素居中看不到原文
    const target = ranges[0];
    for (let el = target.startContainer.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      const overflowY = getComputedStyle(el).overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && el.scrollHeight > el.clientHeight) {
        const offset = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop += offset - el.clientHeight / 2;
      }
    }
    window.scrollBy({ top: target.getBoundingClientRect().top - window.innerHeight / 2, behavior: 'smooth' });
    return outcome;
  } catch {
    return 'not-found';
  }
}

export type { TextDirective, HighlightOutcome };
export { highlightTextDirective };
