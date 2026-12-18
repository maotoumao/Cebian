import { describe, expect, it } from 'vitest';
import { isScrollEcho } from '@/hooks/useStickToBottom';

describe('isScrollEcho', () => {
  const pending = { top: 500, at: 10_000 };

  it('没有待确认的落点：不是回声', () => {
    expect(isScrollEcho(null, 500, 10_010)).toBe(false);
  });

  it('位置与落点一致（±1px）：是回声', () => {
    expect(isScrollEcho(pending, 500, 10_010)).toBe(true);
    expect(isScrollEcho(pending, 500.6, 10_010)).toBe(true);
    expect(isScrollEcho(pending, 499, 10_010)).toBe(true);
  });

  it('晚到（超过旧的 80ms 时间窗）但仍在有效期内的回声照样识别', () => {
    expect(isScrollEcho(pending, 500, 10_300)).toBe(true);
    expect(isScrollEcho(pending, 500, 11_000)).toBe(true);
  });

  it('位置已变：是真实滚动，即使紧跟在写入之后', () => {
    expect(isScrollEcho(pending, 520, 10_005)).toBe(false);
    expect(isScrollEcho(pending, 498, 10_005)).toBe(false);
  });

  it('过了有效期：不再当成回声', () => {
    expect(isScrollEcho(pending, 500, 11_001)).toBe(false);
  });
});
