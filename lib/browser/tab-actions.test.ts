import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { awaitPageScript, PAGE_SCRIPT_TIMEOUT_MS } from '@/lib/browser/tab-actions';

/** 永不结束的 promise：模拟被 JS 弹窗卡住的页面脚本调用。 */
const never = () => new Promise<never>(() => {});

describe('awaitPageScript', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('页面按时返回时透传结果并清掉计时器', async () => {
    await expect(awaitPageScript(Promise.resolve('ok'))).resolves.toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('页面脚本自己失败时透传原错误', async () => {
    const error = new Error('Cannot access contents of the page');
    await expect(awaitPageScript(Promise.reject(error))).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('页面一直不返回时按默认上限超时，并给出可操作的提示', async () => {
    let error: unknown;
    let settled = false;
    awaitPageScript(never()).catch((e) => { error = e; }).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(PAGE_SCRIPT_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((error as Error).message).toMatch(/did not respond within 15s.*dialog.*may already have taken effect/s);
  });

  it('超时前不会提前拒绝', async () => {
    let settled = false;
    awaitPageScript(never(), { timeoutMs: 1000 }).catch(() => {}).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });

  it('取消时立即以 signal.reason 拒绝，不等超时', async () => {
    const controller = new AbortController();
    const result = awaitPageScript(never(), { signal: controller.signal });
    const reason = new DOMException('stopped', 'AbortError');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('信号已取消时直接拒绝', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(awaitPageScript(never(), { signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('正常结束后移除注册过的同一个 abort 监听', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(awaitPageScript(Promise.resolve(1), { signal: controller.signal })).resolves.toBe(1);
    const registered = add.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(registered).toBeTypeOf('function');
    expect(remove).toHaveBeenCalledWith('abort', registered);
  });

  it('超时后原调用迟到的失败被静默接住', async () => {
    let rejectLate!: (e: Error) => void;
    const pending = new Promise<never>((_, reject) => { rejectLate = reject; });
    const result = awaitPageScript(pending, { timeoutMs: 10 });
    const assertion = expect(result).rejects.toThrow(/did not respond/);
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    rejectLate(new Error('late'));
    // 若迟到的 rejection 没被接住，vitest 会报 unhandled rejection 让本用例失败
    await vi.advanceTimersByTimeAsync(0);
  });
});
