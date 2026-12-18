/**
 * 对话内划词工具条（#103）的定位纯计算：给定选区首末行矩形、工具条尺寸与消息列表的可见范围，
 * 算出工具条左上角（视口坐标）。不碰 DOM，方便单测。
 */

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface Size {
  width: number;
  height: number;
}

/** 工具条与选区之间、与可见范围边缘之间留的空隙（px）。 */
const GAP = 8;

/**
 * 放在选区首行上方；上方放不下（离可见范围顶端太近、或首行已滚出顶端）时翻到末行下方；
 * 两侧都放不下（选区比可见范围还高）时夹进可见范围。水平方向对齐所贴的那一行居中，并夹进
 * 可见范围。选区在纵向或横向上整个移出可见范围时返回 null（隐藏工具条）。
 */
function placeSelectionToolbar(
  lines: { first: Box; last: Box },
  toolbar: Size,
  bounds: Box,
): { left: number; top: number } | null {
  const { first, last } = lines;
  if (last.bottom <= bounds.top || first.top >= bounds.bottom) return null;
  // 横向整个移出可见范围（如在可横向滚动的代码块里选中后把它滚走）同样隐藏
  if (Math.max(first.right, last.right) <= bounds.left || Math.min(first.left, last.left) >= bounds.right) return null;
  const { width: w, height: h } = toolbar;
  const above = first.top - h - GAP;
  const below = last.bottom + GAP;
  const fitsAbove = first.top >= bounds.top && above >= bounds.top + GAP;
  const fitsBelow = last.bottom <= bounds.bottom && below + h <= bounds.bottom - GAP;
  const anchor = fitsAbove || !fitsBelow ? first : last;
  const top = fitsAbove
    ? above
    : fitsBelow
      ? below
      : Math.max(bounds.top + GAP, Math.min(above, bounds.bottom - h - GAP));
  const center = (anchor.left + anchor.right) / 2;
  // 可见范围比工具条还窄时 max 胜出：贴左边缘，宁可右侧被裁也不让按钮跑出左边
  const left = Math.max(bounds.left + GAP, Math.min(center - w / 2, bounds.right - w - GAP));
  return { left, top };
}

export { placeSelectionToolbar };
