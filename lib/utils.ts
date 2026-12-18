import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** 把一个不可信的值当字符串取：是 string 就原样返回，否则回退到 `fallback`。用于规整
 *  来自 IPC / 备份 / 外部 JSON 等不受类型约束的输入。 */
export function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/** `crypto.randomUUID()` 输出形态（小写 UUID v4）。 */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 校验一个值是否是合法会话 id（`crypto.randomUUID()` 形态）。会话 id 会被插进路径
 *  （`/workspaces/<id>`）与备份文件名，畸形值经 `vfs.rm` 等操作可能逃逸目录，故所有
 *  消息 / 备份边界都先用它把关。单一事实源——持久层、备份、agent 工具、background
 *  共用此谓词，不各写一份正则。 */
export function isValidSessionId(id: unknown): boolean {
  return typeof id === 'string' && SESSION_ID_RE.test(id);
}

/** UI 里的紧凑计数（字符数、token 数等）：`999`、`1.2K`、`3.4M`；丢掉末尾 `.0`
 *  （`1000 → 1K` 而非 `1.0K`），负数夹到 0 */
export function formatCompactCount(n: number): string {
  const v = Math.max(0, Math.floor(n));
  if (v < 1000) return String(v);
  const fmt = (x: number) => x.toFixed(1).replace(/\.0$/, '');
  if (v < 1_000_000) return `${fmt(v / 1000)}K`;
  return `${fmt(v / 1_000_000)}M`;
}

/** Format a millisecond duration as `M:SS` (or `H:MM:SS` past one hour). */
export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
  return `${m}:${pad(s)}`;
}

/** 人类可读的字节大小：`512 B`、`2.3 KB`、`1.1 MB`（二进制单位，保留一位小数）；
 *  统一入口，各组件不要再各写一份 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Short random id for collision-tolerant uses (event ids, filename suffixes,
 *  cache-buster keys). NOT a UUID — don't use for security or anything that
 *  must be globally unique. Default base is 36 (alphanumeric). */
export function randomId(length = 8, base: 16 | 36 = 36): string {
  let out = '';
  while (out.length < length) {
    out += Math.random().toString(base).slice(2);
  }
  return out.slice(0, length);
}

/** Trigger a browser download of `content` as a file named `name` with the
 *  given `mimeType`. Works for strings (JSON, text), Blobs, and ArrayBuffers.
 *  The object URL is revoked after a short delay so the download can start. */
export function downloadFile(name: string, content: string | Blob | ArrayBuffer, mimeType: string): void {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Download bytes without constructing a large Blob on the UI thread.
 *  The worker receives the backing ArrayBuffer by transfer (detaching it),
 *  constructs the Blob off the page thread, and returns the immutable Blob
 *  without copying it back. A Response fallback keeps the helper usable when
 *  workers or extension runtime URLs are unavailable. */
export async function downloadBytes(name: string, content: Uint8Array, mimeType: string): Promise<void> {
  let blob: Blob;
  if (
    typeof Worker === 'function'
    && typeof browser !== 'undefined'
    && typeof browser.runtime?.getURL === 'function'
    && content.buffer instanceof ArrayBuffer
  ) {
    blob = await blobFromBytesWorker(content, mimeType);
  } else {
    blob = await new Response(content as unknown as BodyInit, { headers: { 'Content-Type': mimeType } }).blob();
  }
  downloadFile(name, blob, mimeType);
}

function blobFromBytesWorker(content: Uint8Array, mimeType: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(browser.runtime.getURL('/download-worker.js' as never));
    const finish = () => worker.terminate();
    worker.onmessage = (event: MessageEvent<{ blob?: Blob; error?: string }>) => {
      finish();
      if (event.data.blob) resolve(event.data.blob);
      else reject(new Error(event.data.error ?? 'Failed to create download Blob'));
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || 'Download worker failed'));
    };
    worker.postMessage(
      {
        buffer: content.buffer,
        byteOffset: content.byteOffset,
        byteLength: content.byteLength,
        mimeType,
      },
      [content.buffer],
    );
  });
}

/** Escape `&` and `<` (and `"` when `forAttribute: true`) for safe inclusion
 *  in XML. Use the default for element text content; pass `{forAttribute:true}`
 *  for attribute values.
 *
 *  `>` is intentionally left raw in most cases — XML only requires it
 *  escaped in character data when it forms the sequence `]]>`, which we
 *  handle explicitly below. Keeping raw `>` saves noticeable tokens on
 *  selector-heavy payloads like recording bodies.
 *
 *  Attribute mode assumes the caller wraps values in double quotes (we
 *  never emit single-quoted attributes); `'` is therefore not escaped.
 *
 *  Order matters: `&` must come first so we don't double-escape the
 *  entities we just produced. */
export function escapeXml(s: string, opts?: { forAttribute?: boolean }): string {
  let out = s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/]]>/g, ']]&gt;');
  if (opts?.forAttribute) out = out.replace(/"/g, '&quot;');
  return out;
}

/** Reverse `escapeXml`. Still decodes `&gt;` so older payloads round-trip
 *  correctly, even though the current encoder no longer produces it. Order
 *  matters: `&amp;` must come last to avoid corrupting entity sequences that
 *  contain a literal `&` (e.g. text that originally said `&amp;lt;`). */
export function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 网址的主机名（来源标签 / 引用来源用）；解析不了或没有主机名时返回 undefined。 */
export function hostnameOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** Escape regex metacharacters in a string so it can be embedded inside a
 *  `RegExp` source as a literal match. Generic — no callers required to
 *  be source code-related. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把 Uint8Array 编码成 base64。逐块切片避免 `String.fromCharCode(...bytes)`
 * 在大数组（>~120 KB）触发 stack overflow。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  // 32 KB —— 远低于 V8 默认 arg 数上限，保证 fromCharCode.apply 不会爆栈。
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(binary);
}

/** 把 base64 解码回 Uint8Array。 */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * 穷尽检查哨兵：放在判别联合 `switch` 的 `default` 分支，确保每个 `kind`
 * 都被处理——漏掉一个分支时 `x` 不再收窄成 `never`，编译期即报错。
 * 运行期真走到这里（外部传入越界数据）则抛错，避免静默吞掉。
 */
export function assertNever(x: never): never {
  throw new Error(`Unexpected value: ${String(x)}`);
}

/**
 * 语言代码 → 英文语言名（如 `zh-CN` → `Chinese (China)`）；无法解析时回退代码本身。
 *
 * 给模型看的语言一律用英文名而不是 BCP-47 代码——"Reply in Chinese" 比
 * "Reply in zh-CN" 稳当。内置划词动作与用户模板的 `{{ui_language}}` 共用此函数，
 * 保证同一个变量在不同场景含义一致。
 */
export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * 把连续空白折叠成单个空格并去掉首尾——多行内容压成一行。
 *
 * 常与 {@link truncate} 组合：先压成一行再截断，否则换行会先把可见长度撑爆
 * （错误堆栈、页面正文预览都是这个场景）。
 */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 超过 max 个字符就截断，并以 `…` 结尾。
 *
 * 注意：经 `chrome.scripting.executeScript({ func })` 注入页面的代码**用不了**这个函数
 * ——那种函数会被序列化、丢掉所有 import，故 lib/tools/inspect.ts 与
 * lib/browser/element-picker.ts 里同样的截断是有意保留的内联副本，别「顺手」改成调用它。
 */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 是否 Apple 平台：快捷键提示据此显示 ⌘ 而不是 Ctrl。没有 navigator 的上下文返回 false。 */
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const { userAgentData } = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /mac|iphone|ipad/i.test(userAgentData?.platform || navigator.platform);
}

/** 值是否为需要深入遍历的普通对象（字面量 / Object.create(null)）。Date、Map 等非普通对象
 *  原样保留，由调用方决定如何处理 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** omitUndefinedDeep 的递归体。`active` 是当前路径上的对象集合，用于识别环 */
function omitUndefinedDeepWalk<T>(value: T, active: WeakSet<object>): T {
  if (Array.isArray(value)) {
    if (active.has(value)) return value;
    active.add(value);
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const fixed = omitUndefinedDeepWalk(value[i], active);
      if (fixed !== value[i] && out === null) out = value.slice(0, i);
      if (out !== null) out.push(fixed);
    }
    active.delete(value);
    return (out ?? value) as T;
  }
  if (!isPlainObject(value)) return value;
  if (active.has(value)) return value;
  active.add(value);
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(value)) {
    const original = value[key];
    if (original === undefined) {
      out ??= { ...value };
      delete out[key];
      continue;
    }
    const fixed = omitUndefinedDeepWalk(original, active);
    if (fixed !== original) {
      out ??= { ...value };
      out[key] = fixed;
    }
  }
  active.delete(value);
  return (out ?? value) as T;
}

/**
 * 递归移除普通对象里值为 undefined 的**字段**——这是 pi 的 durable payload 校验
 * （assertJsonSerializable）拒绝一份数据的最常见原因（issue #74）。只处理这一种形态，
 * **不保证结果一定合规**，未覆盖的形态由调用方兜底：
 *
 * - 数组元素里的 undefined 不动——删掉会挤位；
 * - NaN / Infinity、函数、symbol 键不动；
 * - 非普通对象（Date、Map 等）原样保留；
 * - 当前路径上重复出现的对象（环）原样返回，不抛错；
 * - copy-on-write：子树无改动时返回同一引用。纯函数、不改动入参
 */
export function omitUndefinedDeep<T>(value: T): T {
  return omitUndefinedDeepWalk(value, new WeakSet());
}
