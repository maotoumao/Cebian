import { describe, expect, it } from 'vitest';
import { planQuickPromptDelivery, shouldReturnToChatForQuickPrompts } from './quickPromptDecision';

const plan = (over: Partial<Parameters<typeof planQuickPromptDelivery>[0]>) =>
  planQuickPromptDelivery({ paused: false, resuming: false, isNewChat: true, ready: true, modelUsable: true, ...over });

describe('planQuickPromptDelivery（#95）', () => {
  it('新触发的提问：不在新对话就先切过去；没就绪等；没模型暂停；都满足就发', () => {
    expect(plan({ isNewChat: false })).toBe('go-to-new-chat');
    expect(plan({ ready: false })).toBe('wait');
    expect(plan({ modelUsable: false })).toBe('pause');
    expect(plan({})).toBe('send');
  });

  it('已暂停的提问在旧会话 / 设置页（不在新对话）时原地等，绝不触发跳转', () => {
    expect(plan({ paused: true, isNewChat: false })).toBe('hold');
    expect(plan({ paused: true, isNewChat: false, modelUsable: false })).toBe('hold');
  });

  it('已暂停的提问在新对话仍没模型时原地等，不再重复提示', () => {
    expect(plan({ paused: true, modelUsable: false })).toBe('hold');
  });

  it('接连发出时（刚在新对话发出一条、路由进了那个会话），剩下的已暂停提问切到新对话接着发', () => {
    expect(plan({ paused: true, resuming: true, isNewChat: false })).toBe('go-to-new-chat');
    expect(plan({ paused: true, resuming: true })).toBe('send');
  });

  it('已暂停的提问在新对话且模型可用时发出', () => {
    expect(plan({ paused: true, ready: false })).toBe('wait');
    expect(plan({ paused: true })).toBe('send');
  });
});

describe('shouldReturnToChatForQuickPrompts（#95）', () => {
  const p = { id: 'a', text: 't', tabId: 1, url: 'https://x.test/', title: 'X' };
  it('只有已暂停的提问时不回到聊天（用户可能正在设置里补凭据）', () => {
    expect(shouldReturnToChatForQuickPrompts([])).toBe(false);
    expect(shouldReturnToChatForQuickPrompts([{ ...p, paused: true }])).toBe(false);
  });
  it('有新触发的提问时回到聊天', () => {
    expect(shouldReturnToChatForQuickPrompts([{ ...p }])).toBe(true);
    expect(shouldReturnToChatForQuickPrompts([{ ...p, paused: true }, { ...p, id: 'b' }])).toBe(true);
  });
});
