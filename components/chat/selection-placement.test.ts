import { describe, it, expect } from 'vitest';
import { placeSelectionToolbar } from '@/components/chat/selection-placement';

const box = (top: number, bottom: number, left = 100, right = 200) => ({ top, bottom, left, right });
const bounds = box(50, 650, 0, 400);
const size = { width: 120, height: 30 };

describe('placeSelectionToolbar', () => {
  it('空间足够：放在首行上方，水平居中于首行', () => {
    const pos = placeSelectionToolbar({ first: box(300, 320), last: box(340, 360, 20, 80) }, size, bounds);
    expect(pos).toEqual({ left: 150 - 60, top: 300 - 30 - 8 });
  });

  it('首行离可见范围顶端太近：翻到末行下方，居中于末行', () => {
    const pos = placeSelectionToolbar({ first: box(70, 90), last: box(110, 130, 20, 80) }, size, bounds);
    expect(pos).toEqual({ left: 8, top: 130 + 8 });
  });

  it('首行已滚出顶端、末行可见：放在末行下方', () => {
    const pos = placeSelectionToolbar({ first: box(-200, -180), last: box(200, 220) }, size, bounds);
    expect(pos?.top).toBe(228);
  });

  it('上下都放不下（选区比可见范围还高）：夹进可见范围顶端', () => {
    const pos = placeSelectionToolbar({ first: box(60, 80), last: box(640, 700) }, size, bounds);
    expect(pos?.top).toBe(58);
  });

  it('选区整个滚出可见范围：返回 null', () => {
    expect(placeSelectionToolbar({ first: box(-100, -80), last: box(-60, 50) }, size, bounds)).toBeNull();
    expect(placeSelectionToolbar({ first: box(650, 670), last: box(690, 710) }, size, bounds)).toBeNull();
  });

  it('选区横向整个移出可见范围：返回 null', () => {
    expect(placeSelectionToolbar({ first: box(300, 320, -80, -10), last: box(340, 360, -60, 0) }, size, bounds)).toBeNull();
    expect(placeSelectionToolbar({ first: box(300, 320, 400, 450), last: box(340, 360, 420, 480) }, size, bounds)).toBeNull();
  });

  it('选区横向部分可见：照常显示', () => {
    expect(placeSelectionToolbar({ first: box(300, 320, -50, 20), last: box(340, 360, -50, 20) }, size, bounds)).not.toBeNull();
  });

  it('水平方向夹进可见范围：贴右边缘 / 左边缘', () => {
    expect(placeSelectionToolbar({ first: box(300, 320, 380, 400), last: box(300, 320) }, size, bounds)?.left).toBe(400 - 120 - 8);
    expect(placeSelectionToolbar({ first: box(300, 320, 0, 10), last: box(300, 320) }, size, bounds)?.left).toBe(8);
  });

  it('可见范围比工具条还窄：贴左边缘', () => {
    expect(placeSelectionToolbar({ first: box(300, 320, 0, 50), last: box(300, 320) }, size, box(50, 650, 0, 100))?.left).toBe(8);
  });
});
