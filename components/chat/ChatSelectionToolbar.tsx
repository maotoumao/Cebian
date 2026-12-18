import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, MessageSquareQuote } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { placeSelectionToolbar } from '@/components/chat/selection-placement';
import { copyText } from '@/lib/ui/clipboard';
import { t } from '@/lib/i18n';

/** 当前选区：用户可见的文字（已去首尾空白）+ 首末行在视口中的矩形。 */
interface ChatSelection {
  text: string;
  first: DOMRect;
  last: DOMRect;
}

const EDITABLE_SELECTOR = 'input, textarea, [contenteditable]:not([contenteditable="false"])';
/** 点这些元素是为了操作而不是选字：按下松开期间选区没变时，不因这次点击重新弹出工具条。 */
const INTERACTIVE_SELECTOR = 'button, a[href], select, summary, [role="button"]:not(blockquote)';

function isInEditable(node: Node): boolean {
  const el = node instanceof Element ? node : node.parentElement;
  return !!el?.closest(EDITABLE_SELECTOR);
}

function inLandedMessage(node: Node, container: HTMLElement): boolean {
  const el = node instanceof Element ? node : node.parentElement;
  const entry = el?.closest('[data-entry-id]');
  return !!entry && container.contains(entry);
}

/**
 * 读出可以引用的选区：两端都在消息列表里已落树的消息内、不在输入框 / 可编辑区域里、去掉首尾
 * 空白后非空；否则返回 null。
 */
function readChatSelection(container: HTMLElement): ChatSelection | null {
  // 输入框内的选区在 Chrome 里也会反映到文档选区上（端点落在输入框的父元素上），按焦点排除
  const active = document.activeElement;
  if (
    active &&
    container.contains(active) &&
    (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || (active as HTMLElement).isContentEditable)
  ) {
    return null;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const { startContainer, endContainer } = range;
  if (!container.contains(startContainer) || !container.contains(endContainer)) return null;
  // 两端都要落在已落树的消息里（带 data-entry-id）：欢迎页、错误提示等不是对话内容；乐观 /
  // 流式中的消息还不属于任何已建出的会话（建会话失败时会一直留在界面上），落树后才能引用
  if (!inLandedMessage(startContainer, container) || !inLandedMessage(endContainer, container)) return null;
  if (isInEditable(startContainer) || isInEditable(endContainer)) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  // 首末行取第一个 / 最后一个非零尺寸的矩形：三击选段时末尾常带一个落在下一行行首的零宽矩形
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  if (rects.length > 0) return { text, first: rects[0], last: rects[rects.length - 1] };
  const rect = range.getBoundingClientRect();
  return { text, first: rect, last: rect };
}

interface ChatSelectionToolbarProps {
  /** 消息列表的滚动视口：只认两端都在它里面的选区，工具条也只在它的可见范围内显示。 */
  getContainer: () => HTMLElement | null;
  /** 点「引用」：返回 true 表示确已加进输入框（随后清掉选区）；false 时保留选区，提示由调用方给。 */
  onQuote: (text: string) => boolean;
}

/**
 * 对话内划词工具条（#103）：在消息列表里选中文字、松开鼠标后浮在选区首行上方（放不下时翻到
 * 末行下方），提供「复制」与「引用」。滚动时跟着选区走，选区滚出可见范围时隐藏；按 Esc、点别处、
 * 选区变了都会关掉。按下工具条不会清掉选区（onMouseDown preventDefault）。
 */
export function ChatSelectionToolbar({ getContainer, onQuote }: ChatSelectionToolbarProps) {
  const [selection, setSelection] = useState<ChatSelection | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  // 事件监听里读最新值，免得每次选区变化都重新挂一遍监听
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const getContainerRef = useRef(getContainer);
  getContainerRef.current = getContainer;
  // 重新定位（滚动 / 尺寸变化 / 内容高度变化）：同一帧里的多次触发合并成一次读选区
  const reflowFrameRef = useRef(0);
  const scheduleReflow = useCallback(() => {
    if (!selectionRef.current || reflowFrameRef.current) return;
    reflowFrameRef.current = requestAnimationFrame(() => {
      reflowFrameRef.current = 0;
      if (!selectionRef.current) return;
      // 选区还在就按新矩形重新定位，不在了就关掉
      const container = getContainerRef.current();
      setSelection(container ? readChatSelection(container) : null);
    });
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 拖选进行中：selectionchange 连续触发，此时只隐藏、不显示，等 mouseup 再结算
    let pointerDown = false;
    // 这次按下是否落在按钮 / 链接等控件上、按下期间选区是否变过：点控件（如消息上的操作按钮、
    // 提问导航胶囊）在 Chrome 里不一定折叠选区，松手后不能让刚关掉的工具条又弹出来
    let pressOnControl = false;
    let changedDuringPress = false;
    const read = () => {
      const container = getContainerRef.current();
      return container ? readChatSelection(container) : null;
    };
    const inBar = (target: EventTarget | null) => target instanceof Node && !!barRef.current?.contains(target);

    const onMouseDown = (e: MouseEvent) => {
      if (inBar(e.target)) return;
      pointerDown = true;
      pressOnControl = e.target instanceof Element && !!e.target.closest(INTERACTIVE_SELECTOR);
      changedDuringPress = false;
      setSelection(null);
    };
    const onMouseUp = (e: MouseEvent) => {
      const wasDown = pointerDown;
      pointerDown = false;
      if (inBar(e.target)) return;
      if (wasDown && pressOnControl && !changedDuringPress) return;
      // 等这次点击对选区的默认处理（点在选区内会把它折叠）落定后再读
      clearTimeout(timer);
      timer = setTimeout(() => setSelection(read()), 0);
    };
    const onSelectionChange = () => {
      if (pointerDown) changedDuringPress = true;
      const current = selectionRef.current;
      if (!current || pointerDown) return;
      // 选区被折叠或换了内容（如键盘改动、程序清空）→ 关掉；内容没变只是位置变了由 scroll 处理
      const next = read();
      if (!next || next.text !== current.text) setSelection(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectionRef.current) setSelection(null);
    };
    // 鼠标在窗口外松开时兜底复位
    const onBlur = () => {
      pointerDown = false;
    };

    // 捕获相：消息里的元素 stopPropagation 也拦不住
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', scheduleReflow, true);
    window.addEventListener('resize', scheduleReflow);
    window.addEventListener('blur', onBlur);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(reflowFrameRef.current);
      reflowFrameRef.current = 0;
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('mouseup', onMouseUp, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', scheduleReflow, true);
      window.removeEventListener('resize', scheduleReflow);
      window.removeEventListener('blur', onBlur);
    };
  }, [scheduleReflow]);

  // 工具条显示期间，消息内容高度变化但视口没滚动（如上方的卡片展开 / 收起）也要重新定位
  const visible = selection !== null;
  useEffect(() => {
    const container = getContainerRef.current();
    if (!visible || !container) return;
    const observer = new ResizeObserver(scheduleReflow);
    observer.observe(container);
    if (container.firstElementChild) observer.observe(container.firstElementChild);
    return () => observer.disconnect();
  }, [visible, scheduleReflow]);

  useLayoutEffect(() => {
    const el = barRef.current;
    const container = getContainerRef.current();
    if (!selection || !el || !container) {
      setPos(null);
      return;
    }
    setPos(
      placeSelectionToolbar(
        selection,
        { width: el.offsetWidth, height: el.offsetHeight },
        container.getBoundingClientRect(),
      ),
    );
  }, [selection]);

  if (!selection) return null;

  const handleCopy = () => {
    void copyText(selection.text);
    setSelection(null);
  };
  const handleQuote = () => {
    if (!onQuote(selection.text)) return;
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('chat.selection.toolbar')}
      data-chat-selection-toolbar=""
      className="fixed z-50 flex items-stretch gap-0.5 rounded-[10px] border border-border bg-popover p-[3px] text-popover-foreground shadow-lg select-none"
      // 首帧还没量出位置、或选区滚出可见范围时隐藏（仍保留节点以便测量）
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
      // 按下工具条不清掉选区
      onMouseDown={(e) => e.preventDefault()}
    >
      <Button type="button" variant="ghost" size="sm" className="h-7 rounded-[7px] px-2 font-normal" onClick={handleCopy}>
        <Copy />
        {t('common.copy')}
      </Button>
      <Button type="button" variant="ghost" size="sm" className="h-7 rounded-[7px] px-2 font-normal" onClick={handleQuote}>
        <MessageSquareQuote />
        {t('chat.selection.quote')}
      </Button>
    </div>,
    document.body,
  );
}
