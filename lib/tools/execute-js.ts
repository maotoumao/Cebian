import { Type } from 'typebox';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { TOOL_EXECUTE_JS } from '@/lib/tools/names';
import { executeViaDebugger, isDebuggerAvailable } from '@/lib/browser/debugger-session';
import { awaitPageScript } from '@/lib/browser/tab-actions';
import { vfs } from '@/lib/persistence/vfs';

/** Sentinel value returned by the injected func when CSP blocks new Function(). */
const CSP_BLOCKED = '__cebian_csp_blocked__';

/**
 * 等用户脚本返回的上限。脚本里可能有 fetch / 轮询等合理的耗时操作，比普通 DOM 读写放宽；
 * 但页面被 JS 弹窗卡住时仍要能结束，不能让整轮对话一直挂着（#90）。
 */
const SCRIPT_TIMEOUT_MS = 60_000;

const ExecuteJsParameters = Type.Object({
  code: Type.String({
    description:
      'JavaScript code to execute in the target tab. ' +
      'The code is inserted as the body of `async () => { YOUR_CODE }` — use `return` directly to produce a result ' +
      '(e.g. `return document.title`). You can use `await` directly. ' +
      'NEVER wrap code in an IIFE like `(()=>{ return x })()` — the outer async function has no top-level `return`, so the result comes back as `(no return value)`. Use a bare top-level `return x` instead. ' +
      'The return value is JSON-serialized and returned to you in full — there is no hidden size limit, so do not pre-chunk results or probe for a maximum size. ' +
      'For results small enough to reason about inline, return them directly; for results large enough to bloat the conversation (full-page extracts, generated reports, structured data dumps), set `outputPath` to land them in VFS instead.',
  }),
  outputPath: Type.Optional(
    Type.String({
      description:
        'If set, the return value is written to this absolute VFS path (e.g. "/workspaces/abc/page.md") and only a short summary is returned to you. ' +
        'Use this whenever the natural result is large enough that returning it inline would bloat the conversation — the bytes go straight to disk and never enter your context. ' +
        'Strings are written verbatim; other values are written as pretty-printed JSON (2-space indent). ' +
        'Parent directories are created automatically. Existing files are overwritten. ' +
        'The script must `return` a non-empty value — returning null/undefined is an error.',
    }),
  ),
  frameId: Type.Optional(
    Type.Number({
      description:
        'Frame ID to execute in. Omit or 0 for the top frame. ' +
        'Use tab({ action: "list_frames" }) to discover frame IDs.',
    }),
  ),
  tabId: Type.Number({
    description:
      'Required. Tab ID to execute in. Read it from the `tabId:` line under `[Active Tab]` (or the windows list) in the context block. ' +
      'Never omit — the active tab may have changed since the last context snapshot.',
  }),
});

export const executeJsTool: AgentTool<typeof ExecuteJsParameters> = {
  name: TOOL_EXECUTE_JS,
  label: 'Execute JavaScript',
  description:
    'Execute JavaScript code in a browser tab and return the result. ' +
    'The code runs as an async function body — use `return` to produce a result (e.g. `return document.title`). ' +
    'Use for DOM operations, data extraction, page modifications, ' +
    'calling page APIs, or reading localStorage/sessionStorage. ' +
    'The code runs in the page context with full access to the DOM and page globals. ' +
    'The return value is JSON-serialized and returned in full — do not pre-chunk or probe for a size limit. ' +
    `The script must finish within ${SCRIPT_TIMEOUT_MS / 1000}s — avoid long waits or polling inside it.`,
  parameters: ExecuteJsParameters,

  async execute(_toolCallId, params, signal): Promise<AgentToolResult<{}>> {
    signal?.throwIfAborted();
    const tabId = params.tabId;

    const target = params.frameId != null
      ? { tabId, frameIds: [params.frameId] }
      : { tabId };

    // Try executing via chrome.scripting.executeScript (MAIN world).
    // If the page has a strict CSP that blocks eval/new Function, the injected
    // func catches the error and returns a sentinel so we can fall back to CDP.
    const wait = { signal, timeoutMs: SCRIPT_TIMEOUT_MS };
    const results = await awaitPageScript(chrome.scripting.executeScript({
      target,
      func: async (code: string, cspSentinel: string) => {
        try {
          return await new Function(`return (async () => { ${code} })()`)();
        } catch (e: any) {
          if (e.message && /unsafe-eval|Content Security Policy/i.test(e.message)) {
            return cspSentinel;
          }
          throw e;
        }
      },
      args: [params.code, CSP_BLOCKED],
      ...({ world: 'MAIN' } as any),
    }), wait);

    const result = results?.[0];

    // Compute a single display-formatted `text` for both execution paths and
    // both output sinks (inline return / outputPath write):
    //   - MAIN-world success: `result.result` is the raw return value. We
    //     format with "string verbatim, else JSON.stringify(_, null, 2)" —
    //     the same rule executeViaDebugger uses for the CSP fallback path.
    //     Aligning these means `return "foo"` produces `foo` (not `"foo"`)
    //     regardless of which execution path was taken.
    //   - CSP fallback: the helper already returns a display-formatted string;
    //     we use it as-is.
    // `canWrite` is true iff `text` represents a real payload — undefined /
    // null returns, serialization failures, and the helper's sentinel
    // strings all flip it false so the outputPath branch refuses to write.
    let text: string;
    let canWrite: boolean;
    if (result?.result === CSP_BLOCKED) {
      if (!isDebuggerAvailable()) {
        throw new Error('The page\'s Content Security Policy blocks in-page script execution, and this browser has no debugger fallback.');
      }
      // 等待结束（成功 / 超时 / 停止）即关闭闸门：还在等 debugger 连接的调用拿到连接后不再执行脚本。
      // 停止信号也直接并进去——拿到连接的续体可能先于下面的 finally 运行。
      // 已经发出的 evaluate 撤不回，会一直租着连接，直到页面恢复、evaluate 结束才释放
      const gate = new AbortController();
      const cancel = signal ? AbortSignal.any([signal, gate.signal]) : gate.signal;
      try {
        text = await awaitPageScript(executeViaDebugger(tabId, params.code, cancel), wait);
      } finally {
        gate.abort();
      }
      // CDP 走的 fallback 返回的是字符串（包含 sentinel）：
      //   "(no return value)" → 没有返回值
      //   "Error: <msg>"      → 页面里抛了异常
      //   其它                → 正常返回值（已经被显示格式化过）
      // 真异常必须 throw 出去，否则会被当作"成功返回了一段说错话的字符串"。
      if (text.startsWith('Error: ')) {
        throw new Error(text.slice('Error: '.length).trim());
      }
      canWrite = text !== '(no return value)';
    } else {
      const rawValue = result?.result;
      // null and undefined are treated identically: neither is a usable
      // payload, so both render as the same sentinel inline and are both
      // rejected by outputPath. Pre-refactor this only short-circuited on
      // undefined; `return null` used to leak through as the literal string
      // "null", which the model could mistake for the error info actually
      // being null instead of "the script returned nothing meaningful".
      if (rawValue === undefined || rawValue === null) {
        text = '(no return value)';
        canWrite = false;
      } else {
        canWrite = true;
        try {
          text = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue, null, 2);
        } catch {
          text = `(result could not be serialized — got ${typeof rawValue})`;
          canWrite = false;
        }
      }
    }

    // ── outputPath branch ──
    // Bytes land directly in VFS; the agent only sees path + size + preview.
    if (params.outputPath) {
      if (!canWrite) {
        throw new Error(`Nothing written to ${params.outputPath} — script produced no usable return value: ${text}. Use 'return <value>' with a serializable, non-empty payload.`);
      }
      await vfs.writeFile(params.outputPath, text, 'utf8');

      const byteLen = new TextEncoder().encode(text).length;
      const preview = text.length > 1024
        ? text.slice(0, 1024) + '\n…(preview truncated; full content is on disk)'
        : text;
      return {
        content: [{ type: 'text', text: `Wrote ${params.outputPath} (${byteLen} bytes)\nPreview:\n---\n${preview}\n---` }],
        details: {},
      };
    }

    // ── Inline-return branch ──
    return {
      content: [{ type: 'text', text }],
      details: {},
    };
  },
};
