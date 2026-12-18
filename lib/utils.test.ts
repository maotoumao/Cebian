import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  asString,
  isValidSessionId,
  assertNever,
  formatCompactCount,
  formatBytes,
  oneLine,
  truncate,
  omitUndefinedDeep,
  downloadBytes,
} from '@/lib/utils';

describe('asString', () => {
  it('是字符串 → 原样返回（含空串）', () => {
    expect(asString('hi', 'fb')).toBe('hi');
    expect(asString('', 'fb')).toBe('');
  });

  it('非字符串 → 回退到 fallback', () => {
    expect(asString(123, 'fb')).toBe('fb');
    expect(asString(null, 'fb')).toBe('fb');
    expect(asString(undefined, 'fb')).toBe('fb');
    expect(asString({}, 'fb')).toBe('fb');
    expect(asString(['a'], 'fb')).toBe('fb');
    expect(asString(true, 'fb')).toBe('fb');
  });
});

describe('isValidSessionId', () => {
  const UUID = '6f9619ff-8b86-d011-b42d-00cf4fc964ff';

  it('合法 UUID 形态 → true（大小写均可）', () => {
    expect(isValidSessionId(UUID)).toBe(true);
    expect(isValidSessionId(UUID.toUpperCase())).toBe(true);
  });

  it('非 UUID / 空 / 非字符串 → false', () => {
    expect(isValidSessionId('not-a-uuid')).toBe(false);
    expect(isValidSessionId('')).toBe(false);
    expect(isValidSessionId(`${UUID}/..`)).toBe(false);
    expect(isValidSessionId(null)).toBe(false);
    expect(isValidSessionId(123)).toBe(false);
  });
});

describe('assertNever', () => {
  it('运行期被调用 → 抛错并带上越界值', () => {
    // 绕过类型检查模拟外部传入的越界数据。
    expect(() => assertNever('oops' as never)).toThrow('Unexpected value: oops');
  });
});

describe('formatCompactCount', () => {
  it('< 1000 → 原样整数', () => {
    expect(formatCompactCount(0)).toBe('0');
    expect(formatCompactCount(999)).toBe('999');
  });

  it('K / M 分档，丢掉末尾 .0', () => {
    expect(formatCompactCount(1000)).toBe('1K');
    expect(formatCompactCount(1200)).toBe('1.2K');
    expect(formatCompactCount(200000)).toBe('200K');
    expect(formatCompactCount(1_000_000)).toBe('1M');
    expect(formatCompactCount(1_500_000)).toBe('1.5M');
  });

  it('负数夹到 0、小数先向下取整', () => {
    expect(formatCompactCount(-5)).toBe('0');
    expect(formatCompactCount(1499.9)).toBe('1.5K');
  });
});

describe('formatBytes', () => {
  it('按二进制单位分档，保留一位小数', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(30 * 1024 * 1024)).toBe('30.0 MB');
  });
});

describe('oneLine', () => {
  it('连续空白折叠成单个空格并去掉首尾', () => {
    expect(oneLine('  a\n\n  b\tc  ')).toBe('a b c');
  });

  it('全是空白 → 空串（调用方据此回落）', () => {
    expect(oneLine(' \n\t ')).toBe('');
  });
});

describe('truncate', () => {
  it('不超长原样返回', () => {
    expect(truncate('abc', 3)).toBe('abc');
  });

  it('超长则截断并以省略号结尾', () => {
    expect(truncate('abcdef', 3)).toBe('abc…');
  });

  it('不折叠空白——那是 oneLine 的事，组合使用', () => {
    expect(truncate('a  b', 4)).toBe('a  b');
    expect(truncate(oneLine('a  b'), 4)).toBe('a b');
  });
});

describe('omitUndefinedDeep', () => {
  const toolResult = {
    role: 'toolResult',
    toolCallId: 't',
    toolName: 'mcp__edgeone__deploy-html',
    content: [{ type: 'text', text: 'deployed', annotations: undefined }],
    details: {
      server: { id: 'srv', name: 'edgeone' },
      tool: 'deploy-html',
      structured: undefined,
      nested: [{ keep: 1, drop: undefined }],
    },
    isError: false,
    timestamp: 1,
  };

  it('递归移除 details / content 里的 undefined 字段（issue #74），不改动入参', () => {
    const out = omitUndefinedDeep(toolResult);
    expect(Object.hasOwn(out.details, 'structured')).toBe(false);
    expect(Object.hasOwn(out.details.nested[0], 'drop')).toBe(false);
    expect(out.details.nested[0].keep).toBe(1);
    expect(Object.hasOwn(out.content[0], 'annotations')).toBe(false);
    expect(Object.hasOwn(toolResult.details, 'structured')).toBe(true);
    expect(Object.hasOwn(toolResult.content[0], 'annotations')).toBe(true);
  });

  it('对所有角色生效：compactionSummary 的 retainedTail 里的 toolResult 同样被处理', () => {
    const summary = { role: 'compactionSummary', summary: 's', tokensBefore: 1, timestamp: 1, retainedTail: [toolResult] };
    const out = omitUndefinedDeep(summary);
    expect(Object.hasOwn(out.retainedTail[0].details, 'structured')).toBe(false);
  });

  it('无需矫正的子树返回同一引用；共享（非环）子树不被误判', () => {
    const shared = { a: 1 };
    const value = { x: shared, y: shared, z: [shared] };
    expect(omitUndefinedDeep(value)).toBe(value);
    const mixed = { x: shared, bad: { drop: undefined } };
    const out = omitUndefinedDeep(mixed);
    expect(out).not.toBe(mixed);
    expect(out.x).toBe(shared);
  });

  it('数组元素里的 undefined 不删（避免挤位），交给写入方的 JSON 兜底', () => {
    const value = { list: [1, undefined, 3] };
    expect(omitUndefinedDeep(value)).toBe(value);
  });

  it('循环引用原样返回而不栈溢出', () => {
    const cyclic: Record<string, unknown> = { drop: undefined };
    cyclic.self = cyclic;
    const out = omitUndefinedDeep(cyclic);
    expect(Object.hasOwn(out, 'drop')).toBe(false);
    expect(out.self).toBe(cyclic);
  });
});

describe('downloadBytes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubDownloadDom() {
    const clicked: Array<{ href: string; download: string }> = [];
    const anchor = {
      href: '',
      download: '',
      click() {
        clicked.push({ href: this.href, download: this.download });
      },
    };
    vi.stubGlobal('document', {
      createElement: () => anchor,
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    });
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return 'blob:test-url';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    return { clicked, blobs };
  }

  it('Worker 可用时通过 Worker 构造 Blob 并透传切片偏移与长度，完成后终止 Worker', async () => {
    const { clicked, blobs } = stubDownloadDom();
    const terminated = vi.fn();
    let capturedTransfer: Transferable[] | undefined;

    class MockWorker {
      onmessage: ((event: MessageEvent<{ blob?: Blob; error?: string }>) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor(public url: string) {}
      postMessage(data: { buffer: ArrayBuffer; byteOffset: number; byteLength: number; mimeType: string }, transfer: Transferable[]) {
        capturedTransfer = transfer;
        const slice = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const blob = new Blob([slice], { type: data.mimeType });
        this.onmessage?.({ data: { blob } } as MessageEvent<{ blob?: Blob; error?: string }>);
      }
      terminate() {
        terminated();
      }
    }

    vi.stubGlobal('Worker', MockWorker);
    vi.stubGlobal('browser', { runtime: { getURL: (p: string) => `chrome-extension://id${p}` } });

    const backing = new Uint8Array([0, 65, 66, 67, 0]);
    const view = backing.subarray(1, 4); // "ABC"
    await downloadBytes('sample.txt', view, 'application/octet-stream');

    expect(terminated).toHaveBeenCalledTimes(1);
    expect(capturedTransfer).toEqual([backing.buffer]);
    expect(clicked).toEqual([{ href: 'blob:test-url', download: 'sample.txt' }]);
    expect(blobs).toHaveLength(1);
    expect(await blobs[0].text()).toBe('ABC');
    expect(blobs[0].type).toBe('application/octet-stream');
  });

  it('Worker 不可用时回退到 Response.blob()', async () => {
    const { clicked, blobs } = stubDownloadDom();
    vi.stubGlobal('Worker', undefined);

    const bytes = new TextEncoder().encode('hello');
    await downloadBytes('fallback.bin', bytes, 'application/octet-stream');

    expect(clicked).toEqual([{ href: 'blob:test-url', download: 'fallback.bin' }]);
    expect(blobs).toHaveLength(1);
    expect(await blobs[0].text()).toBe('hello');
    expect(blobs[0].type).toBe('application/octet-stream');
  });
});
