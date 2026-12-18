// 共享覆盖层接真实 WXT storage item（fakeBrowser 内存存储）。延迟、失败注入等时序场景在
// lib/optimistic-updates.test.ts 的纯逻辑层验证。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { storage } from '#imports';
import { getSharedOptimisticItem } from '@/hooks/useOptimisticStorageItem';

type Doc = { ctx?: number; reasoning?: boolean };
const normalize = (raw: unknown): Doc => (raw && typeof raw === 'object' ? { ...(raw as Doc) } : {});

// 共享实例按存储项缓存：每个用例定义自己的测试专用 key，互不串扰
let seq = 0;
const newItem = () => storage.defineItem<Doc>(`local:test-optimistic-${++seq}`, { fallback: {} });

beforeEach(() => {
  fakeBrowser.reset();
});

describe('getSharedOptimisticItem（真实存储）', () => {
  it('同一存储项在页面内只建一份：两次「挂载」拿到同一实例，读到已存的值', async () => {
    const item = newItem();
    await item.setValue({ ctx: 12 });
    const first = getSharedOptimisticItem(item, normalize);
    expect(getSharedOptimisticItem(item, normalize)).toBe(first);
    await vi.waitFor(() => expect(first.isLoaded()).toBe(true));
    expect(first.store.view()).toEqual({ ctx: 12 });
  });

  it('写入未完成就卸载再挂载：接上同一条写链与显示值，最终落盘完整', async () => {
    const item = newItem();
    await item.setValue({ ctx: 12 });
    const mountA = getSharedOptimisticItem(item, normalize);
    await vi.waitFor(() => expect(mountA.isLoaded()).toBe(true));
    // 挂载 A：连续输入 3、4 后立即切走（同步，写入尚未完成）
    mountA.store.apply((doc) => ({ ...doc, ctx: 123 }), 'ctx');
    mountA.store.apply((doc) => ({ ...doc, ctx: 1234 }), 'ctx');
    // 挂载 B：回到页面，显示值就是未写完的 1234，接着点开关
    const mountB = getSharedOptimisticItem(item, normalize);
    expect(mountB.store.view()).toEqual({ ctx: 1234 });
    mountB.store.apply((doc) => ({ ...doc, reasoning: true }));
    await vi.waitFor(async () => expect(await item.getValue()).toEqual({ ctx: 1234, reasoning: true }));
    await vi.waitFor(() => expect(mountB.store.view()).toEqual({ ctx: 1234, reasoning: true }));
  });

  it('另一窗口直接写入存储：经 watch 合并进显示值，本地后续修改以它为底', async () => {
    const item = newItem();
    const shared = getSharedOptimisticItem(item, normalize);
    await vi.waitFor(() => expect(shared.isLoaded()).toBe(true));
    await item.setValue({ reasoning: true });
    await vi.waitFor(() => expect(shared.store.view()).toEqual({ reasoning: true }));
    shared.store.apply((doc) => ({ ...doc, ctx: 5 }));
    await vi.waitFor(async () => expect(await item.getValue()).toEqual({ reasoning: true, ctx: 5 }));
  });
});
