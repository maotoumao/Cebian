import { describe, expect, it } from 'vitest';
import { findTurnTarget } from '@/components/chat/turn-nav';

// 三条提问，顶端分别在 20 / 600 / 1400；落点 = 顶端 - 12 → 8 / 588 / 1388
const TOPS = [20, 600, 1400];
const MAX = 3000;

describe('findTurnTarget', () => {
  it('空数组：两个方向都没有目标', () => {
    expect(findTurnTarget([], 0, MAX, 'prev')).toBeNull();
    expect(findTurnTarget([], 0, MAX, 'next')).toBeNull();
  });

  it('下一条取当前位置之后最近的一条', () => {
    expect(findTurnTarget(TOPS, 100, MAX, 'next')).toBe(1);
    expect(findTurnTarget(TOPS, 588, MAX, 'next')).toBe(2);
  });

  it('上一条取当前位置之前最近的一条', () => {
    expect(findTurnTarget(TOPS, 1000, MAX, 'prev')).toBe(1);
    expect(findTurnTarget(TOPS, 1388, MAX, 'prev')).toBe(1);
  });

  it('已对齐在某条上时不跳回原位', () => {
    // 恰好停在第二条的落点上：上一条应去第一条，下一条应去第三条
    expect(findTurnTarget(TOPS, 588, MAX, 'prev')).toBe(0);
    expect(findTurnTarget(TOPS, 588, MAX, 'next')).toBe(2);
  });

  it('ε 内的亚像素 / 几像素偏差视为原位', () => {
    expect(findTurnTarget(TOPS, 588.4, MAX, 'prev')).toBe(0);
    expect(findTurnTarget(TOPS, 587.6, MAX, 'next')).toBe(2);
    expect(findTurnTarget(TOPS, 600, MAX, 'prev')).toBe(0);
    // 超出 ε 才算「在它之后」
    expect(findTurnTarget(TOPS, 620, MAX, 'prev')).toBe(1);
  });

  it('首条：在顶端时没有上一条，下一条跳过只差几像素的第一条', () => {
    expect(findTurnTarget(TOPS, 0, MAX, 'prev')).toBeNull();
    expect(findTurnTarget(TOPS, 0, MAX, 'next')).toBe(1);
    expect(findTurnTarget(TOPS, 8, MAX, 'prev')).toBeNull();
  });

  it('末条：停在最后一条上时没有下一条', () => {
    expect(findTurnTarget(TOPS, 1388, MAX, 'next')).toBeNull();
  });

  it('落点按 maxScrollTop 夹紧，夹到同一处的多条只算一个落点', () => {
    // 内容只能滚到 1000：第三条（1388）与第四条（1700）都夹到 1000
    const tops = [20, 600, 1400, 1712];
    expect(findTurnTarget(tops, 600, 1000, 'next')).toBe(2);
    // 已在底部：后面几条都夹到了当前位置，没有下一条
    expect(findTurnTarget(tops, 1000, 1000, 'next')).toBeNull();
    // 在底部往上：夹到底部的那几条不算目标，回到第二条
    expect(findTurnTarget(tops, 1000, 1000, 'prev')).toBe(1);
  });

  it('落点不低于 0', () => {
    expect(findTurnTarget([4, 500], 300, MAX, 'prev')).toBe(0);
  });

  it('maxScrollTop 为负（不可滚动）时按 0 处理', () => {
    expect(findTurnTarget([20, 60], 0, -10, 'next')).toBeNull();
    expect(findTurnTarget([20, 60], 0, -10, 'prev')).toBeNull();
  });

  it('自定义 offset', () => {
    // offset 0：落点即顶端
    expect(findTurnTarget([0, 100, 200], 100, MAX, 'next', 0)).toBe(2);
    expect(findTurnTarget([0, 100, 200], 100, MAX, 'prev', 0)).toBe(0);
  });
});
