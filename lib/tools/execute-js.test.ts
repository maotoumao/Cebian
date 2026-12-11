import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

// 本测试不涉及 outputPath，避免为 vfs 拉起 IndexedDB
vi.mock('@/lib/persistence/vfs', () => ({ vfs: {} }));

const CSP_BLOCKED = '__cebian_csp_blocked__';

/** 让出 n 个微任务，用来把「停止」精确插到拿到 debugger 连接后的不同时刻。 */
async function flushMicrotasks(n: number) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

describe('execute_js 的 CSP 兜底（CDP）', () => {
  let sendCommand: ReturnType<typeof vi.fn>;
  let resolveAttach: () => void;

  beforeEach(() => {
    vi.resetModules();
    sendCommand = vi.fn(async (_target: unknown, method: string) =>
      method === 'Runtime.evaluate' ? { result: { value: 'ran' } } : {});
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      // MAIN world 注入被页面 CSP 拦住，转入 CDP 兜底
      scripting: { executeScript: vi.fn(async () => [{ result: CSP_BLOCKED }]) },
      debugger: {
        // attach 由用例手动放行，模拟「等 debugger 连接」的这段时间
        attach: vi.fn(() => new Promise<void>((resolve) => { resolveAttach = resolve; })),
        detach: vi.fn(async () => {}),
        sendCommand,
        onEvent: { addListener: () => {} },
        onDetach: { addListener: () => {} },
      },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 拿到连接与点停止几乎同时发生：无论停止落在拿到连接后的哪个微任务，脚本都不能再执行
  for (let delay = 0; delay <= 8; delay++) {
    it(`拿到连接后第 ${delay} 个微任务点停止：不发出 Runtime.evaluate`, async () => {
      const { executeJsTool } = await import('./execute-js');
      const controller = new AbortController();
      const running = executeJsTool.execute('call', { code: 'return 1', tabId: 1 }, controller.signal);
      const settled = running.then(() => 'resolved', () => 'rejected');

      await vi.waitFor(() => expect(chrome.debugger.attach).toHaveBeenCalled());
      resolveAttach();
      await flushMicrotasks(delay);
      controller.abort();

      // 已经发出的 evaluate 撤不回；只看停止之后有没有再发
      const sentBeforeStop = sendCommand.mock.calls.some(([, m]) => m === 'Runtime.evaluate');
      await settled;
      await flushMicrotasks(10);
      const sentAfterStop = sendCommand.mock.calls.some(([, m]) => m === 'Runtime.evaluate');
      expect(sentAfterStop).toBe(sentBeforeStop);
    });
  }
});
