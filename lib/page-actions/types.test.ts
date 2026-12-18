import { describe, it, expect } from 'vitest';
import {
  BUILTIN_PAGE_ACTION_IDS,
  isBuiltinPageActionId,
  isPageActionId,
  newCustomPageActionId,
  isPageActionMessage,
  isPageActionRequest,
  isPageActionStreamMessage,
  isQuickPromptListing,
  isPendingQuoteList,
  isQuickPromptsPendingMessage,
  isQuotesPendingMessage,
  PAGE_ACTION_KIND,
  QUICK_PROMPTS_PENDING_KIND,
  QUOTES_PENDING_KIND,
} from '@/lib/page-actions/types';

describe('isPageActionId — 内容脚本 → background 的 id 格式白名单', () => {
  it('内置 id 通过', () => {
    for (const id of BUILTIN_PAGE_ACTION_IDS) {
      expect(isPageActionId(id)).toBe(true);
    }
  });

  it('自身生成的自定义 id 通过（生成器与校验器同一约定）', () => {
    expect(isPageActionId(newCustomPageActionId())).toBe(true);
  });

  it('原型键不通过——否则会绕过注册表「查得到定义」那道防线', () => {
    expect(isPageActionId('__proto__')).toBe(false);
    expect(isPageActionId('constructor')).toBe(false);
    expect(isPageActionId('toString')).toBe(false);
    expect(isPageActionId('prototype')).toBe(false);
  });

  it('其它形态的未知 id 不通过', () => {
    expect(isPageActionId('')).toBe(false);
    expect(isPageActionId('explain evil')).toBe(false);
    expect(isPageActionId('custom-')).toBe(false);
    expect(isPageActionId('custom-XYZ')).toBe(false); // 只认小写 hex
    expect(isPageActionId('custom-abc')).toBe(false); // 太短
    expect(isPageActionId('../../etc/passwd')).toBe(false);
    expect(isPageActionId(42)).toBe(false);
    expect(isPageActionId(null)).toBe(false);
    expect(isPageActionId(undefined)).toBe(false);
  });
});

describe('isBuiltinPageActionId', () => {
  it('只认内置三个 id', () => {
    expect(isBuiltinPageActionId('explain')).toBe(true);
    expect(isBuiltinPageActionId('translate')).toBe(true);
    expect(isBuiltinPageActionId('summarize')).toBe(true);
    expect(isBuiltinPageActionId('custom-abcdef12')).toBe(false);
    expect(isBuiltinPageActionId('__proto__')).toBe(false);
    expect(isBuiltinPageActionId(null)).toBe(false);
  });
});

describe('newCustomPageActionId', () => {
  it('形如 custom-<hex>，且两次生成不同', () => {
    const a = newCustomPageActionId();
    const b = newCustomPageActionId();
    expect(a).toMatch(/^custom-[a-f0-9]{12}$/);
    expect(a).not.toBe(b);
  });
});

describe('isPageActionRequest', () => {
  it('合法请求通过', () => {
    expect(isPageActionRequest({ actionId: 'explain', text: 'hi', params: {} })).toBe(true);
  });

  it('id 非法 / 字段缺失 → 拒绝', () => {
    expect(isPageActionRequest({ actionId: '__proto__', text: 'hi', params: {} })).toBe(false);
    expect(isPageActionRequest({ actionId: 'explain', text: 'hi' })).toBe(false);
    expect(isPageActionRequest({ actionId: 'explain', params: {} })).toBe(false);
    expect(isPageActionRequest(null)).toBe(false);
  });
});

describe('isPageActionStreamMessage — done 的 transform 结局互斥', () => {
  it('三种合法结局都通过', () => {
    expect(isPageActionStreamMessage({ type: 'done' })).toBe(true);
    expect(isPageActionStreamMessage({ type: 'done', transformed: 'X' })).toBe(true);
    expect(isPageActionStreamMessage({ type: 'done', transformError: 'boom' })).toBe(true);
  });

  it('两个字段同时出现 → 拒绝（不把歧义放进展示层）', () => {
    expect(
      isPageActionStreamMessage({ type: 'done', transformed: 'X', transformError: 'boom' }),
    ).toBe(false);
  });

  it('字段类型不对 → 拒绝', () => {
    expect(isPageActionStreamMessage({ type: 'done', transformed: 1 })).toBe(false);
    expect(isPageActionStreamMessage({ type: 'chunk' })).toBe(false);
    expect(isPageActionStreamMessage({ type: 'nope' })).toBe(false);
  });
});

describe('引用提问（#70）的消息守卫', () => {
  it('quote_to_sidepanel / list_quotes / confirm_quotes 只认合法字段', () => {
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'quote_to_sidepanel', text: 'x' })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'quote_to_sidepanel', text: 1 })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quotes', windowId: 3 })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quotes', windowId: '3' })).toBe(false);
    expect(isPageActionMessage({ kind: 'other', type: 'list_quotes', windowId: 3 })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'confirm_quotes', windowId: 3, ids: ['a'] })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'confirm_quotes', windowId: 3, ids: [1] })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'confirm_quotes', windowId: 3 })).toBe(false);
  });

  it('「有新引用」通知要带数字 windowId', () => {
    expect(isQuotesPendingMessage({ kind: QUOTES_PENDING_KIND, windowId: 1 })).toBe(true);
    expect(isQuotesPendingMessage({ kind: QUOTES_PENDING_KIND })).toBe(false);
    expect(isQuotesPendingMessage(null)).toBe(false);
  });

  it('list_quotes 响应：每项都得带 id 与引用形状，来源字段可缺省但不能是别的类型', () => {
    const q = (quote: unknown, id: unknown = 'id-1') => ({ id, quote });
    expect(isPendingQuoteList([])).toBe(true);
    expect(isPendingQuoteList([q({ type: 'quote', text: 'a' }), q({ type: 'quote', text: 'b', sourceUrl: 'u', sourceTitle: 't' }, 'id-2')])).toBe(true);
    expect(isPendingQuoteList([q({ type: 'quote', text: 'a' }, 7)])).toBe(false);
    expect(isPendingQuoteList([q({ type: 'file', text: 'a' })])).toBe(false);
    expect(isPendingQuoteList([q({ type: 'quote', text: 1 })])).toBe(false);
    expect(isPendingQuoteList([q({ type: 'quote', text: 'a', sourceUrl: 42 })])).toBe(false);
    expect(isPendingQuoteList([null])).toBe(false);
    expect(isPendingQuoteList(q({ type: 'quote', text: 'a' }))).toBe(false);
  });
});

describe('总结当前页（#95）的消息守卫', () => {
  it('list_quick_prompts / confirm_quick_prompts 只认合法字段', () => {
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 3 })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts' })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 3, instanceId: 'i' })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 3, instanceId: 1 })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 3, instanceId: 'i', peek: true })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'list_quick_prompts', windowId: 3, peek: 'yes' })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'pause_quick_prompt', windowId: 3, id: 'a' })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'pause_quick_prompt', windowId: 3 })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'confirm_quick_prompts', windowId: 3, ids: ['a'] })).toBe(true);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'confirm_quick_prompts', windowId: 3, ids: 'a' })).toBe(false);
    expect(isPageActionMessage({ kind: PAGE_ACTION_KIND, type: 'confirm_quick_prompts', windowId: '3', ids: [] })).toBe(false);
    expect(isPageActionMessage({ kind: 'other', type: 'list_quick_prompts', windowId: 3 })).toBe(false);
  });

  it('「有待发提问」通知要带数字 windowId，且不与引用通知混淆', () => {
    expect(isQuickPromptsPendingMessage({ kind: QUICK_PROMPTS_PENDING_KIND, windowId: 1 })).toBe(true);
    expect(isQuickPromptsPendingMessage({ kind: QUICK_PROMPTS_PENDING_KIND })).toBe(false);
    expect(isQuickPromptsPendingMessage({ kind: QUOTES_PENDING_KIND, windowId: 1 })).toBe(false);
    expect(isQuotesPendingMessage({ kind: QUICK_PROMPTS_PENDING_KIND, windowId: 1 })).toBe(false);
  });

  it('list_quick_prompts 响应：每项字段齐全且类型正确，补查间隔可选且为非负数', () => {
    const p = { id: 'a', text: 'Summarize', tabId: 7, url: 'https://x.test/', title: 'X' };
    const ok = (prompts: unknown[], extra: object = {}) => isQuickPromptListing({ prompts, ...extra });
    expect(ok([])).toBe(true);
    expect(ok([p, { ...p, id: 'b' }])).toBe(true);
    expect(ok([], { recheckInMs: 1500 })).toBe(true);
    expect(ok([], { recheckInMs: -1 })).toBe(false);
    expect(ok([], { recheckInMs: '1' })).toBe(false);
    expect(ok([{ ...p, tabId: '7' }])).toBe(false);
    expect(ok([{ ...p, title: undefined }])).toBe(false);
    expect(ok([{ ...p, id: 1 }])).toBe(false);
    expect(ok([{ ...p, paused: true }])).toBe(true);
    expect(ok([{ ...p, paused: 'yes' }])).toBe(false);
    expect(ok([null])).toBe(false);
    expect(isQuickPromptListing([p])).toBe(false);
    expect(isQuickPromptListing(null)).toBe(false);
  });
});
