/**
 * 聊天区「上一条 / 下一条提问」导航（#89）的纯计算：给定各轮用户气泡在滚动内容中的顶端位置，
 * 算出按方向应跳到哪一条。不碰 DOM，方便单测。
 */

/**
 * 判定「已在原位」的容差（px）：落点与当前位置相差不到一行字的锚点视为当前这条。
 * 一是吸收程序滚动后 scrollTop 的亚像素误差，避免「点上一条又跳回当前这条」；二是
 * 气泡已基本贴在顶部时（如列表最顶端第一条只差 padding 与 offset 的几像素）不白白
 * 消耗一次点击去挪那几像素。
 */
const TURN_EPSILON = 16;

export type TurnDirection = 'prev' | 'next';

/** 跳转后用户气泡顶端距视口顶部留出的空隙（px）。 */
export const TURN_SCROLL_OFFSET = 12;

/**
 * 按方向找目标锚点。
 *
 * 每个锚点的目标滚动位置 = 顶端 - offset，再夹紧到 [0, maxScrollTop]（靠近底部的几条
 * 会夹到同一个 maxScrollTop，靠近顶部的会夹到 0）。夹紧后位置相同的锚点视为同一个
 * 落点，只保留下标最小的那条。
 *
 * - `prev`：目标位置 < scrollTop - ε 中最大的；
 * - `next`：目标位置 > scrollTop + ε 中最小的。
 *
 * 返回目标锚点在 `tops` 中的下标；没有可跳的目标返回 null。
 *
 * @param tops 各锚点顶端在滚动内容坐标系中的位置（与 scrollTop 同一坐标系），按文档顺序
 * @param scrollTop 当前滚动位置
 * @param maxScrollTop 最大可滚动位置（scrollHeight - clientHeight）
 */
export function findTurnTarget(
  tops: readonly number[],
  scrollTop: number,
  maxScrollTop: number,
  dir: TurnDirection,
  offset: number = TURN_SCROLL_OFFSET,
): number | null {
  const max = Math.max(0, maxScrollTop);
  let best: { index: number; target: number } | null = null;
  for (let i = 0; i < tops.length; i++) {
    const target = Math.min(max, Math.max(0, tops[i] - offset));
    if (dir === 'prev') {
      if (target >= scrollTop - TURN_EPSILON) continue;
      // 严格大于：同一落点保留下标最小的那条（去重）
      if (!best || target > best.target) best = { index: i, target };
    } else {
      if (target <= scrollTop + TURN_EPSILON) continue;
      if (!best || target < best.target) best = { index: i, target };
    }
  }
  return best ? best.index : null;
}
