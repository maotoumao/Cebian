/**
 * VFS 文件夹打包 worker：在后台线程把已读出的文件字节压成 zip，避免主线程长任务。
 *
 * 由 `download.ts` 以 Vite 的 `?worker` 方式引入，构建时产出扩展包内的同源脚本，
 * 不依赖 blob: URL，扩展页默认 CSP（`script-src 'self'`）下可直接加载。
 *
 * 只处理纯字节：读文件（IndexedDB / lightning-fs）仍在主线程做，这里不导入 VFS，
 * 保持 worker 产物只含 fflate。
 */
import { zipSync } from 'fflate';

/** 主线程 → worker：相对路径 → 文件字节。各条目的底层 ArrayBuffer 随消息 transfer 过来。 */
interface ZipRequest {
  entries: Record<string, Uint8Array>;
}

/** worker → 主线程：成功时 `data` 的底层 ArrayBuffer 随消息 transfer 回去。 */
type ZipResponse = { ok: true; data: Uint8Array } | { ok: false; message: string };

function reply(res: ZipResponse): void {
  // DOM lib 下 `self` 被类型化为 Window；`{ transfer }` 形式两边签名都接受，运行时即
  // DedicatedWorkerGlobalScope.postMessage(message, options)。
  if (res.ok) self.postMessage(res, { transfer: [res.data.buffer as ArrayBuffer] });
  else self.postMessage(res);
}

self.onmessage = (event: MessageEvent<ZipRequest>) => {
  try {
    reply({ ok: true, data: zipSync(event.data.entries) });
  } catch (err) {
    reply({ ok: false, message: err instanceof Error ? err.message : String(err) });
  }
};

export type { ZipRequest, ZipResponse };
