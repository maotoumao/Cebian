import { zipSync } from 'fflate';
import { vfs } from '@/lib/persistence/vfs';
import ZipWorker from './zip.worker?worker';
import type { ZipRequest, ZipResponse } from './zip.worker';

/** worker 打包的超时：基础 60s，再按原始字节数每 MB 加 2s。只用来兜住 worker 被浏览器
 *  静默回收（不触发 error 事件）导致的永久「打包中」，正常打包远低于这个量级。 */
const ZIP_TIMEOUT_BASE_MS = 60_000;
const ZIP_TIMEOUT_PER_MB_MS = 2_000;

/** 把条目交给打包 worker 压成 zip。各条目的底层 ArrayBuffer 会被 transfer 走，调用后
 *  不要再读 `entries`。worker 报错、消息无法反序列化或超时都 reject，并且在任何结局下
 *  都 terminate worker。 */
async function zipEntries(entries: Record<string, Uint8Array>): Promise<Uint8Array> {
  // 同一个 ArrayBuffer 在 transfer 列表里出现两次会抛 DataCloneError，先去重。
  // 在创建 worker 之前收集：条目异常（如读到 undefined）时直接抛错，不会留下没 terminate 的 worker。
  const buffers = new Set<ArrayBuffer>();
  let totalBytes = 0;
  for (const data of Object.values(entries)) {
    buffers.add(data.buffer as ArrayBuffer);
    totalBytes += data.byteLength;
  }
  const timeoutMs = ZIP_TIMEOUT_BASE_MS + Math.ceil(totalBytes / (1024 * 1024)) * ZIP_TIMEOUT_PER_MB_MS;

  let worker: Worker;
  try {
    worker = new ZipWorker();
  } catch (err) {
    // 兜底：worker 无法创建（如 `wxt dev` 下 worker 脚本来自 dev server，跨源构造同步抛
    // SecurityError）时在主线程同步打包。会占一段长任务，但不依赖 fflate 内部的 blob: worker。
    console.warn('[vfs.download] zip worker unavailable, zipping on main thread', err);
    return zipSync(entries);
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error(`zip worker timed out after ${timeoutMs}ms`)), timeoutMs);

    function settle(err: Error | null, data?: Uint8Array) {
      clearTimeout(timer);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      if (err) reject(err);
      else resolve(data!);
    }

    worker.onmessage = (event: MessageEvent<ZipResponse>) => {
      const res = event.data;
      if (res.ok) settle(null, res.data);
      else settle(new Error(`zip worker failed: ${res.message}`));
    };
    // 脚本加载 / 解析失败或 worker 内未捕获异常。
    worker.onerror = (event) => {
      event.preventDefault();
      settle(new Error(`zip worker error: ${event.message || 'failed to load'}`));
    };
    worker.onmessageerror = () => settle(new Error('zip worker response could not be deserialized'));

    try {
      const request: ZipRequest = { entries };
      worker.postMessage(request, [...buffers]);
    } catch (err) {
      settle(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** 递归遍历 VFS 中的 `rootPath`，把每个常规文件打进一个 zip 归档。归档内的
 *  路径相对 `rootPath` 扁平保留——下载 `/prompts` 得到的 `prompts.zip` 根条目
 *  就是 `foo.md`、`sub/bar.md`……（没有额外包一层文件夹），让归档镜像用户看到
 *  的 VFS 子树。
 *
 *  文件发现（含 symlink 跟随 / 循环防护、坏条目静默跳过）委托给 `vfs.walkFiles`。
 *  读文件留在主线程（IndexedDB 异步读取，不占长任务），压缩交给 worker。 */
export async function zipDirectory(rootPath: string): Promise<Uint8Array> {
  const files = await vfs.walkFiles(rootPath);
  const entries: Record<string, Uint8Array> = {};
  for (const { relPath, absPath } of files) {
    entries[relPath] = (await vfs.readFile(absPath)) as unknown as Uint8Array;
  }
  return zipEntries(entries);
}

/** Returns the filename to use when downloading `path` as a zip. Strips
 *  the trailing slash and uses the basename; root `/` falls back to a
 *  branded name so users don't end up with a nameless `.zip`. */
export function zipNameFor(path: string): string {
  if (path === '/') return 'cebian-vfs.zip';
  const base = path.split('/').filter(Boolean).pop() ?? 'cebian-vfs';
  return `${base}.zip`;
}
