import { describe, expect, it, vi } from 'vitest';
import { resolveSummaryPrompt } from '@/lib/page-actions/quick-prompt';

// 默认提示词走 `t`，而 fakeBrowser 不实现 chrome.i18n.getMessage：回显 key 即可。
vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

describe('resolveSummaryPrompt', () => {
  it('留空 / 只有空白 → 界面语言的默认提示词', () => {
    const fallback = 'pageActions.summarizePage.defaultPrompt';
    expect(resolveSummaryPrompt(undefined)).toBe(fallback);
    expect(resolveSummaryPrompt('')).toBe(fallback);
    expect(resolveSummaryPrompt('  \n ')).toBe(fallback);
  });

  it('自定义提示词去掉首尾空白后原样使用', () => {
    expect(resolveSummaryPrompt('  List three takeaways.\nBe brief. ')).toBe('List three takeaways.\nBe brief.');
  });
});
