/**
 * Background-side RPC layer for communicating with the sandbox page.
 * Path: background → chrome.runtime.sendMessage → offscreen → postMessage → sandbox
 * Reverse: sandbox → postMessage → offscreen → chrome.runtime.sendMessage → background
 */

import { ensureOffscreen } from './offscreen';
import { executeViaDebugger, isDebuggerAvailable } from '@/lib/browser/debugger-session';
import { isChromeCallAllowed } from './chrome-api-whitelist';
import { vfs } from '@/lib/persistence/vfs';
import {
  assertSafeRealPath,
  assertUnlinkTargetIsFile,
  resolveVfsCall,
  sessionSkillRoot,
  skillDataRoot,
} from './vfs-whitelist';
import { decodeBinaryArgs, decodeBinary, encodeBinary } from '@/lib/ipc/sandbox-binary';
import type { MatchPattern } from './url-pattern';
import { parseBgFetchPatterns } from './url-pattern';
import { handleBgFetch } from './bg-fetch';
import { SKILL_RUN_TIMEOUT_MS } from './skill-run-timeout';
import { grantsChromeNamespace, grantsPageExec, grantsSkillData, grantsWorkspaceVfs } from './permissions';

// ─── Pending run requests ───

/** 每个 run 的状态。`vfsRoot` / `dataRoot` / `permissions` / `bgFetchPatterns` 只保存在
 *  可信的后台一侧，各 handler 按 `id` 反查，而不是信任沙箱发来的信封——恶意技能无法伪造
 *  自己的作用域，也无法冒领未被授予的权限或 pattern。 */
interface PendingRun {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
  /** 会话工作区作用域根（`vfs` 全局）；未声明 vfs.read / vfs.write 时为 null。 */
  vfsRoot: string | null;
  /** 技能持久数据作用域根（`skillData` 全局）；未声明 vfs.data 时为 null。 */
  dataRoot: string | null;
  permissions: string[];
  bgFetchPatterns: MatchPattern[] | null;
  /** AbortController for in-flight bgFetch calls; aborted when the run
   *  times out or otherwise tears down. */
  abortCtrl: AbortController;
  /** 权威 tabId：run_skill 启动时后台记录。executeInPage 只用它，不信任
   *  sandbox 消息自带的 tabId（可伪造） */
  tabId: number | undefined;
}

const pendingRuns = new Map<string, PendingRun>();

// ─── Handle messages from sandbox (via offscreen relay) ───

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type?.startsWith('sandbox:')) return false;

  switch (message.type) {
    case 'sandbox:run_result': {
      const pending = pendingRuns.get(message.id);
      if (pending) {
        clearTimeout(pending.timeoutId);
        pendingRuns.delete(message.id);
        // run 结束时一并 abort，中断 skill 中未 await 的 bgFetch。
        // 脚本已经返回，这些悬空 Promise 拿不到任何结果，强制拆除可以省下它们占用的网络和内存。
        pending.abortCtrl.abort();
        if (message.error) {
          pending.reject(new Error(message.error));
        } else {
          pending.resolve(message.result);
        }
      }
      return false;
    }

    case 'sandbox:chrome_call': {
      handleChromeCall(message).catch(err => console.error('[sandbox-rpc] chrome_call error:', err));
      return false;
    }

    case 'sandbox:page_exec': {
      handlePageExec(message).catch(err => console.error('[sandbox-rpc] page_exec error:', err));
      return false;
    }

    case 'sandbox:vfs_call': {
      handleVfsCall(message).catch(err => console.error('[sandbox-rpc] vfs_call error:', err));
      return false;
    }

    case 'sandbox:bg_fetch': {
      handleBgFetchCall(message).catch(err => console.error('[sandbox-rpc] bg_fetch error:', err));
      return false;
    }
  }

  return false;
});

async function handleChromeCall(msg: {
  id: string; callId: string; namespace: string; method: string; args: unknown[];
}): Promise<void> {
  let result: unknown;
  let error: string | undefined;

  try {
    // 反查权威 run —— sandbox envelope 不可信。run 结束 / 超时后 pendingRuns
    // 已删除，缺失即视为失效或重放，直接拒
    const pending = pendingRuns.get(msg.id);
    if (!pending) {
      throw new Error('chrome call has no matching pending run (timed out or replayed)');
    }
    // 该 run 必须显式声明了 chrome.<namespace>，不能只靠全局方法白名单
    if (!grantsChromeNamespace(pending.permissions, msg.namespace)) {
      throw new Error(`chrome.${msg.namespace} not allowed (skill did not declare this permission)`);
    }
    if (!isChromeCallAllowed(msg.namespace, msg.method)) {
      throw new Error(`Chrome API call not allowed: chrome.${msg.namespace}.${msg.method}`);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ns = (chrome as any)[msg.namespace];
    if (!ns) throw new Error(`Unknown chrome namespace: ${msg.namespace}`);

    if (typeof ns[msg.method] !== 'function') {
      throw new Error(`Not a function: chrome.${msg.namespace}.${msg.method}`);
    }

    result = await ns[msg.method](...msg.args);
  } catch (err) {
    error = (err as Error).message;
  }

  // Send result back to sandbox via offscreen
  await chrome.runtime.sendMessage({
    type: 'sandbox:chrome_result',
    id: msg.id,
    callId: msg.callId,
    result,
    error,
  }).catch(() => {});
}

async function handlePageExec(msg: {
  // wire 仍带 tabId，但后台只信任 pending.tabId（下方反查），不读 msg.tabId
  id: string; callId: string; code: string; tabId?: number;
}): Promise<void> {
  let resultText: string | undefined;
  let error: string | undefined;

  try {
    // 反查权威 run —— 缺失即失效 / 重放，直接拒
    const pending = pendingRuns.get(msg.id);
    if (!pending) {
      throw new Error('page exec has no matching pending run (timed out or replayed)');
    }
    if (!grantsPageExec(pending.permissions)) {
      throw new Error('executeInPage not allowed (requires page.executeJs permission)');
    }
    // 只用后台记录的权威 tabId；sandbox 消息自带的 msg.tabId 可伪造，忽略
    if (pending.tabId == null) {
      throw new Error('executeInPage requires a tabId. Re-invoke run_skill with an explicit tabId parameter (read it from the [Active Tab] block in the context).');
    }
    if (!isDebuggerAvailable()) {
      throw new Error('executeInPage needs the debugger API, which this browser does not provide.');
    }
    resultText = await executeViaDebugger(pending.tabId, msg.code);
  } catch (err) {
    error = (err as Error).message;
  }

  await chrome.runtime.sendMessage({
    type: 'sandbox:page_exec_result',
    id: msg.id,
    callId: msg.callId,
    result: resultText,
    error,
  }).catch(() => {});
}

// ─── VFS proxy handler ───
// 把 skill 脚本里 `vfs.<method>(rel, ...)` / `skillData.<method>(rel, ...)` 路由到
// 真正的 lib/vfs。消息里的 `scope` 只用来「选」作用域：根与权限都从 pendingRuns
// 反查（由 run-skill 启动时计算好），sandbox 自己无法影响作用域，也不能拿一个
// 作用域的权限去访问另一个作用域（见 vfs-whitelist 的 resolveVfsCall）。
// `stat` 的返回值带方法，结构化克隆会丢，需要 flatten 成纯对象。
async function handleVfsCall(msg: {
  id: string;
  callId: string;
  scope: unknown;
  method: string;
  args: unknown[];
}): Promise<void> {
  let result: unknown;
  let error: string | undefined;

  try {
    // 反查权威 scope / permissions —— sandbox 那侧的 message envelope 不可信。
    const pending = pendingRuns.get(msg.id);
    if (!pending) {
      throw new Error('vfs call has no matching pending run (timed out or replayed)');
    }
    // `chrome.runtime.sendMessage` 在 offscreen → background 这一跳走 JSON
    // 序列化，sandbox 一侧已经把 Uint8Array / ArrayBuffer 包成 base64 信封；
    // 这里逐项还原成原生 Uint8Array 再传给 vfs。
    const callArgs = Array.isArray(msg.args) ? decodeBinaryArgs(msg.args) : [];
    // 校验 scope / 权限 / 路径；缺路径参数时 rel 为 undefined，报「<api> path must be a string」。
    const { apiName, absPath } = resolveVfsCall(
      { scope: msg.scope, method: msg.method, rel: callArgs[0] },
      { permissions: pending.permissions, workspaceRoot: pending.vfsRoot, dataRoot: pending.dataRoot },
    );
    // 字符串 containment 之外，再按真实文件系统校验：路径上没有 symlink（VFS 会跟随链接）；
    // 新建文件 / 目录时已存在的祖先都是目录（不能把文件当目录往里写）。
    const creating = msg.method === 'writeFile' ? 'file' : msg.method === 'mkdir' ? 'directory' : undefined;
    await assertSafeRealPath(absPath, apiName, creating);

    switch (msg.method) {
      case 'readFile': {
        // encoding 参数原样透传给 vfs.readFile —— 支持 `'utf8'` / undefined /
        // `{ encoding: 'utf8' }` 三种形式（跟 Node `fs.promises` 一致）。不法的
        // encoding 由 lightning-fs / vfs 底层报 EINVAL，不在这一层扫语义。
        result = await vfs.readFile(absPath, callArgs[1] as 'utf8' | { encoding?: 'utf8' } | undefined);
        break;
      }
      case 'writeFile': {
        // skill 常见数据来源：`new TextEncoder().encode(...)` → Uint8Array，
        // `await response.arrayBuffer()` → ArrayBuffer。两种都接，前者已是
        // Uint8Array 直接走；后者包一层视图。string 直接透传。任何另外的
        // `opts` （第三个参）也透传给 vfs.writeFile，不在这里收藏。
        const data = callArgs[1];
        let normalized: string | Uint8Array;
        if (typeof data === 'string' || data instanceof Uint8Array) {
          normalized = data;
        } else if (data instanceof ArrayBuffer) {
          normalized = new Uint8Array(data);
        } else {
          throw new Error(`${apiName}.writeFile data must be a string, Uint8Array, or ArrayBuffer`);
        }
        await vfs.writeFile(absPath, normalized, callArgs[2] as 'utf8' | { encoding?: 'utf8'; mode?: number } | undefined);
        result = undefined;
        break;
      }
      case 'mkdir': {
        // Caller 传入的 opts 透传给 vfs.mkdir；未传时默认 `{ recursive: true }`
        // 跟项目其他 fs 工具（fs_mkdir / writeFile 自动建父目录）体验一致；
        // 显式传 `{ recursive: false }` 能被用来探测目录存在。
        const mkdirOpts = (callArgs[1] as { recursive?: boolean; mode?: number } | undefined) ?? { recursive: true };
        await vfs.mkdir(absPath, mkdirOpts);
        result = undefined;
        break;
      }
      case 'readdir': {
        result = await vfs.readdir(absPath);
        break;
      }
      case 'stat': {
        const st = await vfs.stat(absPath);
        // Flatten —— 方法属性结构化克隆会丢。
        result = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
        };
        break;
      }
      case 'exists': {
        result = await vfs.exists(absPath);
        break;
      }
      case 'unlink': {
        await assertUnlinkTargetIsFile(absPath, apiName, callArgs[0]);
        await vfs.unlink(absPath);
        result = undefined;
        break;
      }
      default:
        throw new Error(`Unknown ${apiName} method: ${msg.method}`);
    }
  } catch (err) {
    error = (err as Error).message;
  }

  await chrome.runtime.sendMessage({
    type: 'sandbox:vfs_result',
    id: msg.id,
    callId: msg.callId,
    // 反向同样要过 JSON 通道 —— readFile 在二进制模式下返回 Uint8Array，
    // 这里包成 base64 信封，sandbox 一侧用 decodeBinary 还原。
    result: encodeBinary(result),
    error,
  }).catch(() => {});
}

// ─── bgFetch handler ───
// 路由到 lib/tools/bg-fetch.ts；patterns / abort signal 都从 pendingRuns 反查，
// sandbox envelope 里的字段只是数据载体，不参与权限决策。

async function handleBgFetchCall(msg: {
  id: string;
  callId: string;
  url: unknown;
  init: unknown;
}): Promise<void> {
  let result: unknown;
  let error: string | undefined;

  try {
    const pending = pendingRuns.get(msg.id);
    if (!pending) {
      throw new Error('bgFetch call has no matching pending run (timed out or replayed)');
    }
    if (!pending.bgFetchPatterns) {
      // 不可达：sandbox 未声明 bgFetch 时根本不构造 bgFetch global。
      throw new Error('internal: bgFetch call received without patterns (sandbox-rpc / offscreen relay tampering)');
    }

    // init.body 可能是 binary envelope，先解包再交给 handler；这里解包整个 init
    // 顶层字段（headers / body 等），但只有 body 真的会带 binary。
    let normalizedInit: unknown = msg.init;
    if (msg.init && typeof msg.init === 'object') {
      const src = msg.init as Record<string, unknown>;
      if (src.body !== undefined) {
        normalizedInit = { ...src, body: decodeBinary(src.body) };
      }
    }

    const raw = await handleBgFetch(
      msg.url,
      normalizedInit,
      pending.bgFetchPatterns,
      pending.abortCtrl.signal,
    );

    // body 反向再走 binary envelope 才能过 chrome.runtime.sendMessage 这一跳。
    result = {
      status: raw.status,
      statusText: raw.statusText,
      redirected: raw.redirected,
      url: raw.url,
      headersFlat: raw.headersFlat,
      body: encodeBinary(raw.body),
    };
  } catch (err) {
    error = (err as Error).message;
  }

  await chrome.runtime.sendMessage({
    type: 'sandbox:bg_fetch_result',
    id: msg.id,
    callId: msg.callId,
    result,
    error,
  }).catch(() => {});
}

// ─── Public API ───


/**
 * 在沙箱页中执行一个技能脚本，负责完整生命周期：确保 offscreen 存在 → 发给沙箱 → 等待结果。
 *
 * `skill` + `sessionId` 由 run-skill.ts 注入。如果 permissions 含 vfs.read / vfs.write，
 * 这里一次性算出该 run 的 `vfsRoot`；含 vfs.data 则算出 `dataRoot`（并确保目录存在）；
 * 含 bgFetch 任一档则解析 patterns。全部存进 pendingRuns 给对应 handler 反查 ——
 * sandbox 自己不持有/不能伪造作用域。
 *
 * Pattern 解析失败时**立即抛错**（不等 skill 第一次调用 bgFetch），让权限声明
 * 的 typo 在 run_skill 启动时就暴露。
 *
 * 每个 run 在 offscreen 里独占一个沙箱 iframe（见 entrypoints/offscreen/skill-run-relay）。
 * `signal` 中止（用户点停止）、超时或发送失败时，这里发 `sandbox:dispose` 让 offscreen
 * 销毁该 iframe。
 */
export async function runInSandbox(
  code: string,
  args: Record<string, unknown>,
  permissions: string[],
  skill: string,
  sessionId: string,
  tabId?: number,
  signal?: AbortSignal,
): Promise<unknown> {
  await ensureOffscreen();

  const id = crypto.randomUUID();

  // 计算 vfsRoot / dataRoot —— 只有在显式声明了对应权限时才有意义。
  // 校验失败（无效 sessionId / 无效 skill）直接抛，否则错误会延迟到 skill 调用
  // vfs.* / skillData.* 时才暴露，调试更难。
  const vfsRoot = grantsWorkspaceVfs(permissions) ? sessionSkillRoot(sessionId, skill) : null;
  const dataRoot = grantsSkillData(permissions) ? skillDataRoot(skill) : null;
  // 数据目录预先建好：首次运行时 `skillData.readdir('.')` / `exists` 等应看到空目录，
  // 而不是 ENOENT。
  if (dataRoot) {
    await assertSafeRealPath(dataRoot, 'skillData', 'directory');
    await vfs.mkdir(dataRoot, { recursive: true });
  }

  // 同理：解析 bgFetch patterns；malformed pattern 立即抛。
  const bgFetchPatterns = parseBgFetchPatterns(permissions);

  signal?.throwIfAborted();

  const abortCtrl = new AbortController();
  /** 提前结束该 run（超时 / 中止 / 发送失败）：删登记、拆 bgFetch，并通知 offscreen 销毁
   *  该 run 独占的沙箱 iframe——掐断仍在跑的脚本及其定时器。 */
  const teardown = (reason: Error): PendingRun | undefined => {
    const pending = pendingRuns.get(id);
    if (!pending) return undefined;
    clearTimeout(pending.timeoutId);
    pendingRuns.delete(id);
    signal?.removeEventListener('abort', onAbort);
    abortCtrl.abort(reason);
    chrome.runtime.sendMessage({ type: 'sandbox:dispose', id }).catch(() => {});
    return pending;
  };
  const onAbort = () => {
    const reason = signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
    teardown(reason)?.reject(reason);
  };

  const resultPromise = new Promise<unknown>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      const reason = new Error('Sandbox execution timed out (5 min)');
      teardown(reason)?.reject(reason);
    }, SKILL_RUN_TIMEOUT_MS);

    pendingRuns.set(id, {
      resolve: (result) => { signal?.removeEventListener('abort', onAbort); resolve(result); },
      reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
      timeoutId,
      vfsRoot, dataRoot, permissions, bgFetchPatterns, abortCtrl,
      tabId,
    });
  });
  // 超时 / 中止可能发生在下面 await 发送期间，那时还没人订阅 resultPromise；先挂一个空处理，
  // 避免 SW 控制台出现 unhandled rejection。原 promise 照常返回给调用方。
  resultPromise.catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });

  // 发给 offscreen，由它转给为这次运行新建的沙箱 iframe
  try {
    await chrome.runtime.sendMessage({
      type: 'sandbox:run',
      id,
      code,
      args,
      permissions,
      // sandbox 只用 vfsRoot / dataRoot 来暴露 `vfs.cwd` / `skillData.cwd`；
      // 真正的作用域校验在 background。
      vfsRoot,
      dataRoot,
      tabId,
    });
  } catch (err) {
    teardown(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }

  return resultPromise;
}
