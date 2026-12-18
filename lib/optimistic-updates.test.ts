import { describe, expect, it, vi } from 'vitest';
import { connectOptimisticUpdates, createOptimisticUpdates } from '@/lib/optimistic-updates';

type Doc = { ctx?: number; max?: number };

/** 可控的假存储：写入要手动放行，模拟「存储回推 / 写入很慢」。 */
function fakeStore(initial: Doc) {
  let stored = initial;
  const gates: (() => void)[] = [];
  const writes: Doc[] = [];
  return {
    get stored() { return stored; },
    writes,
    /** 另一个窗口直接改存储 */
    external(next: Doc) { stored = next; },
    read: vi.fn(async () => stored),
    write: vi.fn((value: Doc) => new Promise<void>((resolve, reject) => {
      gates.push(() => {
        if ('fail' in value) return reject(new Error('quota'));
        stored = value;
        writes.push(value);
        resolve();
      });
    })),
    /** 放行最早一笔待写，并等链往下走 */
    async release() {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const setCtx = (raw: string) => (doc: Doc): Doc => ({ ...doc, ctx: Number(raw) || undefined });

describe('createOptimisticUpdates', () => {
  it('连续输入：每次提交同步反映到显示值，同键合并后最终存成最后一次的值', async () => {
    const store = fakeStore({ ctx: 12 });
    const ou = createOptimisticUpdates<Doc>({ ctx: 12 }, store);
    ou.apply(setCtx('1'), 'ctx');
    // 等第一笔开始写（卡在写入上）：已开始的不再合并
    await vi.waitFor(() => expect(store.write).toHaveBeenCalledOnce());
    for (const raw of ['12', '123', '1234', '12345']) {
      ou.apply(setCtx(raw), 'ctx');
      expect(ou.view().ctx).toBe(Number(raw));
    }
    await store.release();
    // 在途期间的同键更新合并成一笔
    await store.release();
    expect(store.stored).toEqual({ ctx: 12345 });
    expect(store.writes).toHaveLength(2);
    expect(ou.view()).toEqual({ ctx: 12345 });
  });

  it('写入未回推时失焦再聚焦继续输入：显示值与最终存储都是完整输入（Codex 场景）', async () => {
    const store = fakeStore({ ctx: 12 });
    const ou = createOptimisticUpdates<Doc>({ ctx: 12 }, store);
    ou.apply(setCtx('123'), 'ctx');
    await vi.waitFor(() => expect(store.write).toHaveBeenCalledOnce());
    // 失焦 / 再聚焦不涉及任何本地草稿：显示值仍是 123，在它后面接着输入
    expect(ou.view().ctx).toBe(123);
    ou.apply(setCtx(`${ou.view().ctx}4`), 'ctx');
    expect(ou.view().ctx).toBe(1234);
    await store.release();
    await store.release();
    expect(store.stored.ctx).toBe(1234);
  });

  it('另一窗口改了另一个字段：回推后与本地未写完的修改合并，写入不覆盖它', async () => {
    const store = fakeStore({ ctx: 1, max: 1 });
    const ou = createOptimisticUpdates<Doc>({ ctx: 1, max: 1 }, store);
    ou.apply(setCtx('5'), 'ctx');
    store.external({ ctx: 1, max: 99 });
    ou.setBase({ ctx: 1, max: 99 });
    expect(ou.view()).toEqual({ ctx: 5, max: 99 });
    await store.release();
    expect(store.stored).toEqual({ ctx: 5, max: 99 });
  });

  it('另一窗口在写入开始前改了存储：读改写以存储最新值为底', async () => {
    const store = fakeStore({ ctx: 1 });
    const ou = createOptimisticUpdates<Doc>({ ctx: 1 }, store);
    store.external({ ctx: 1, max: 7 });
    ou.apply(setCtx('2'));
    await store.release();
    expect(store.stored).toEqual({ ctx: 2, max: 7 });
  });

  it('写入失败：移除该更新，显示值回退到存储值叠加剩余更新，并回调 onError', async () => {
    const store = fakeStore({ ctx: 1 });
    const onError = vi.fn();
    const ou = createOptimisticUpdates<Doc>({ ctx: 1 }, { ...store, onError });
    ou.apply((doc) => ({ ...doc, fail: true } as Doc));
    ou.apply((doc) => ({ ...doc, max: 3 }));
    expect(ou.view()).toMatchObject({ ctx: 1, max: 3, fail: true });
    await store.release();
    expect(onError).toHaveBeenCalledOnce();
    expect(ou.view()).toEqual({ ctx: 1, max: 3 });
    await store.release();
    expect(store.stored).toEqual({ ctx: 1, max: 3 });
    expect(ou.view()).toEqual({ ctx: 1, max: 3 });
  });

  it('不同键 / 无键的更新不合并；订阅者在每次变化时收到通知', async () => {
    const store = fakeStore({});
    const ou = createOptimisticUpdates<Doc>({}, store);
    const listener = vi.fn();
    const unsubscribe = ou.subscribe(listener);
    ou.apply(setCtx('1'), 'ctx');
    ou.apply((doc) => ({ ...doc, max: 2 }), 'max');
    ou.apply(setCtx('3'), 'ctx');
    expect(listener).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) await store.release();
    expect(store.writes).toEqual([{ ctx: 1 }, { ctx: 1, max: 2 }, { ctx: 3, max: 2 }]);
    unsubscribe();
    ou.setBase({});
    expect(listener).toHaveBeenCalledTimes(6);
  });

  it('onError 自己抛错也不会卡死写链', async () => {
    const store = fakeStore({});
    const ou = createOptimisticUpdates<Doc>({}, { ...store, onError: () => { throw new Error('boom'); } });
    ou.apply((doc) => ({ ...doc, fail: true } as Doc));
    ou.apply((doc) => ({ ...doc, ctx: 9 }));
    await store.release();
    await store.release();
    expect(store.stored).toEqual({ ctx: 9 });
    expect(ou.view()).toEqual({ ctx: 9 });
  });
});

/** 注入式存储源：首次读取结果、写入结果都可控，watch 回调由用例手动触发。 */
function fakeSource(initial: Doc) {
  let stored: unknown = initial;
  let watcher: ((raw: unknown) => void) | undefined;
  return {
    get stored() { return stored; },
    get: vi.fn(async () => stored),
    set: vi.fn(async (value: Doc) => {
      if ('fail' in value) throw new Error('quota');
      stored = value;
      watcher?.(value);
    }),
    watch: vi.fn((cb: (raw: unknown) => void) => { watcher = cb; }),
    /** 另一个窗口写入并回推 */
    push(value: Doc) { stored = value; watcher?.(value); },
  };
}

const normalizeDoc = (raw: unknown): Doc => (raw && typeof raw === 'object' ? { ...(raw as Doc) } : {});
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('connectOptimisticUpdates', () => {
  it('首次读取完成前未加载；读到后以存储值为底', async () => {
    const source = fakeSource({ ctx: 12 });
    const connected = connectOptimisticUpdates(source, normalizeDoc);
    expect(connected.isLoaded()).toBe(false);
    await tick();
    expect(connected.isLoaded()).toBe(true);
    expect(connected.store.view()).toEqual({ ctx: 12 });
  });

  it('watch 回推早于首次读取：以回推为准，迟到的读取结果被忽略', async () => {
    let resolveGet!: (raw: unknown) => void;
    const source = fakeSource({});
    source.get.mockImplementationOnce(() => new Promise((r) => { resolveGet = r; }));
    const connected = connectOptimisticUpdates(source, normalizeDoc);
    source.push({ ctx: 2 });
    resolveGet({ ctx: 1 });
    await tick();
    expect(connected.store.view()).toEqual({ ctx: 2 });
  });

  it('首次读取失败且尚无登记者：记下错误，补发给首个登记者（只补一次）；之后 watch 仍完成加载', async () => {
    const source = fakeSource({});
    source.get.mockRejectedValueOnce(new Error('read failed'));
    const connected = connectOptimisticUpdates(source, normalizeDoc);
    await tick();
    expect(connected.isLoaded()).toBe(false);
    const first = vi.fn();
    const second = vi.fn();
    connected.addErrorHandler(first);
    connected.addErrorHandler(second);
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ message: 'read failed' }));
    expect(second).not.toHaveBeenCalled();
    source.push({ ctx: 5 });
    expect(connected.isLoaded()).toBe(true);
    expect(connected.store.view()).toEqual({ ctx: 5 });
  });

  it('写入失败分发给所有登记者；某个处理抛错不影响其它处理与后续写入；注销后不再收到', async () => {
    const source = fakeSource({});
    const connected = connectOptimisticUpdates(source, normalizeDoc);
    await tick();
    const after = vi.fn();
    const removed = vi.fn();
    connected.addErrorHandler(() => { throw new Error('handler boom'); });
    connected.addErrorHandler(after);
    connected.addErrorHandler(removed)();
    connected.store.apply((doc) => ({ ...doc, fail: true } as Doc));
    connected.store.apply((doc) => ({ ...doc, ctx: 2 }));
    await vi.waitFor(() => expect(source.stored).toEqual({ ctx: 2 }));
    expect(after).toHaveBeenCalledOnce();
    expect(removed).not.toHaveBeenCalled();
    expect(connected.store.view()).toEqual({ ctx: 2 });
  });

  it('另一窗口回推与排队中的本地更新叠加', async () => {
    const source = fakeSource({ ctx: 1 });
    const connected = connectOptimisticUpdates(source, normalizeDoc);
    await tick();
    let release!: () => void;
    source.set.mockImplementationOnce((value: Doc) => new Promise<void>((resolve) => {
      release = () => { source.push(value); resolve(); };
    }));
    connected.store.apply((doc) => ({ ...doc, ctx: 9 }), 'ctx');
    source.push({ ctx: 1, max: 7 });
    expect(connected.store.view()).toEqual({ ctx: 9, max: 7 });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await tick();
    expect(source.stored).toEqual({ ctx: 9, max: 7 });
    expect(connected.store.view()).toEqual({ ctx: 9, max: 7 });
  });
});
