// 快捷键 / 右键菜单「总结当前页」（#95）的待发提问队列。仅 background 使用（manager.ts 处理
// 侧边栏的读取 / 确认消息，entrypoints/background/page-summary.ts 暂存）。
//
// 队列存在 `chrome.storage.session` 而不是 SW 内存里：没有可用模型时提问会暂停，用户去设置里补
// 凭据的这段时间 SW 可能空闲被回收，内存队列会一起丢。session 存储随浏览器会话清空，不进备份。
// storage.session 默认只对受信任上下文开放，所以这个存储项不能放进 lib/persistence/storage.ts
// （内容脚本会打包那个模块，加载时就会报无权访问），只定义在这个 background 专用模块里。

import { storage } from '#imports';
import { browser } from 'wxt/browser';
import {
  QUICK_PROMPTS_PENDING_KIND,
  type PendingQuickPrompt,
  type QuickPromptListing,
  type QuickPromptsPendingMessage,
} from './types';

/** 每个窗口最多暂存几条待发提问：侧边栏迟迟不来取时不无限堆积，超出的旧提问先丢。 */
const MAX_PENDING_QUICK_PROMPTS = 5;

/** 待发提问的有效期：过了还没发出就丢掉，免得以后手动打开侧边栏时冒出一次早先的总结。 */
const QUICK_PROMPT_TTL_MS = 60_000;

/**
 * 被侧边栏实例读走（占用）过的提问，有效期至少放宽到从那一刻起这么久：用户已经在侧边栏里看到
 * 「请先选模型」之类的提示，可能要去设置里补凭据再回来，一分钟不够；但也不无限期保留。
 */
const CLAIMED_QUICK_PROMPT_TTL_MS = 5 * 60_000;

/**
 * 一个侧边栏实例读走提问后占用多久。同窗口开着两个实例（如侧边栏 + 当标签页打开的同一页面）时，
 * 别的实例在占用期内读不到它，不会两边各发一次。占用方每次重读都会续期（它的重试间隔远短于此），
 * 确认即删除；它被关掉后占用到期自动释放，别的实例按响应里的 `recheckInMs` 补查接手。
 */
const QUICK_PROMPT_CLAIM_MS = 10_000;

interface QueuedQuickPrompt {
  /** 含 `paused`：侧边栏因没有可用模型发不出时标记，见 markQuickPromptPaused。 */
  prompt: PendingQuickPrompt;
  expiresAt: number;
  claim?: { instanceId: string; until: number };
}

/** 按窗口分组的队列；键是 windowId 的字符串形式（存储里只能用字符串键）。 */
type QuickPromptQueue = Record<string, QueuedQuickPrompt[]>;

const pendingQuickPrompts = storage.defineItem<QuickPromptQueue>('session:pendingQuickPrompts', {
  fallback: {},
});

// 读改写串行化：同一个 SW 里的几次操作排队执行，免得两次并发的读改写互相覆盖。SW 重启后
// 内存里的这条链跟着重置，但那时也没有进行中的操作。
let tail: Promise<unknown> = Promise.resolve();

/**
 * 在锁内读出队列、交给 `fn` 算出新队列与返回值，再写回。`fn` 不要改动传入的对象（它可能就是
 * 存储项的 fallback），返回新对象。
 */
function updateQueue<T>(fn: (queue: QuickPromptQueue, now: number) => [QuickPromptQueue, T]): Promise<T> {
  const run = tail.then(async () => {
    const [next, result] = fn(await pendingQuickPrompts.getValue(), Date.now());
    await pendingQuickPrompts.setValue(next);
    return result;
  });
  tail = run.catch(() => {});
  return run;
}

/** 换掉某个窗口的列表；空列表就删掉这个键。 */
function withWindow(queue: QuickPromptQueue, windowId: number, list: QueuedQuickPrompt[]): QuickPromptQueue {
  const { [String(windowId)]: _, ...rest } = queue;
  return list.length > 0 ? { ...rest, [String(windowId)]: list } : rest;
}

/** 某窗口未过期的提问。 */
function liveFor(queue: QuickPromptQueue, windowId: number, now: number): QueuedQuickPrompt[] {
  return (queue[String(windowId)] ?? []).filter((q) => q.expiresAt > now);
}

/** 暂存一条待发提问并通知该窗口的侧边栏来取（还没挂载时通知落空，挂载后会主动来取）。 */
async function enqueueQuickPrompt(windowId: number, prompt: Omit<PendingQuickPrompt, 'id'>): Promise<void> {
  await updateQueue((queue, now) => {
    const queued: QueuedQuickPrompt = {
      prompt: { id: crypto.randomUUID(), ...prompt },
      expiresAt: now + QUICK_PROMPT_TTL_MS,
    };
    const list = [...liveFor(queue, windowId, now), queued].slice(-MAX_PENDING_QUICK_PROMPTS);
    return [withWindow(queue, windowId, list), undefined];
  });
  void browser.runtime
    .sendMessage({ kind: QUICK_PROMPTS_PENDING_KIND, windowId } satisfies QuickPromptsPendingMessage)
    .catch(() => {});
}

/**
 * 侧边栏读取本窗口的待发提问：跳过别的实例占用中的。带 `instanceId` 时把读到的占用（或续期）给它；
 * `peek` 为 true 时只看不占，但仍按 `instanceId` 认出哪些占用是自己的（应用级的「要不要回到聊天」
 * 判断用，不把本实例聊天页的占用当成别人的）。还有提问被别人占着时，附上最早的占用多久后到期，
 * 让侧边栏到时补查。
 */
function listQuickPrompts(
  windowId: number,
  instanceId: string | undefined,
  { peek = false }: { peek?: boolean } = {},
): Promise<QuickPromptListing> {
  return updateQueue((queue, now) => {
    const ownedByOther = (q: QueuedQuickPrompt) =>
      !!q.claim && q.claim.until > now && q.claim.instanceId !== instanceId;
    const live = liveFor(queue, windowId, now);
    const next = live.map((q) => {
      if (!instanceId || peek || ownedByOther(q)) return q;
      return {
        ...q,
        claim: { instanceId, until: now + QUICK_PROMPT_CLAIM_MS },
        // 已暂停的有效期在暂停时就定死了，占用不再延长
        expiresAt: q.prompt.paused ? q.expiresAt : Math.max(q.expiresAt, now + CLAIMED_QUICK_PROMPT_TTL_MS),
      };
    });
    const blocked = live.filter(ownedByOther);
    const listing: QuickPromptListing = {
      prompts: live.filter((q) => !ownedByOther(q)).map((q) => ({ ...q.prompt })),
      ...(blocked.length > 0
        ? { recheckInMs: Math.min(...blocked.map((q) => q.claim!.until)) - now }
        : {}),
    };
    return [withWindow(queue, windowId, next), listing];
  });
}

/**
 * 标记某条提问已暂停（侧边栏没有可用模型、提示已经弹过）：释放占用，别的实例也能在条件满足时接手。
 * 有效期固定为「暂停时刻 + CLAIMED_QUICK_PROMPT_TTL_MS」，留给用户去补凭据；之后的读取 / 占用都不再
 * 延长它（聊天页每次重读都会占用，否则侧边栏开着就永不过期）。已暂停过的再标记一次不改有效期。
 */
async function markQuickPromptPaused(windowId: number, id: string): Promise<void> {
  await updateQueue((queue, now) => [
    withWindow(
      queue,
      windowId,
      liveFor(queue, windowId, now).map((q) =>
        q.prompt.id === id && !q.prompt.paused
          ? { prompt: { ...q.prompt, paused: true }, expiresAt: now + CLAIMED_QUICK_PROMPT_TTL_MS }
          : q,
      ),
    ),
    undefined,
  ]);
}

/** 删掉侧边栏确认已发出的那几条。 */
async function removeConfirmedQuickPrompts(windowId: number, ids: readonly string[]): Promise<void> {
  await updateQueue((queue, now) => [
    withWindow(queue, windowId, liveFor(queue, windowId, now).filter((q) => !ids.includes(q.prompt.id))),
    undefined,
  ]);
}

export { enqueueQuickPrompt, listQuickPrompts, markQuickPromptPaused, removeConfirmedQuickPrompts };
