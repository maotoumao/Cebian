// 页面交互（悬浮球 + 划词工具条）跨上下文消息契约。
//
// 页面生效范围（PageScope）的形状与判定住在同目录的 match.ts——它同时服务悬浮球 /
// 工具条的设置与单个动作的配置，不专属于动作。
//
// 内容脚本 / 侧边栏 ↔ background 走独立于 AGENT_PORT 的一次性 runtime 消息通道。
// 这里只放「与执行上下文无关」的消息形状与守卫，供三边共享。

import type { PageScope } from './match';
import type { QuoteAttachment } from '@/lib/agent/attachments';
import type { ModelIdentity, ThinkingLevel } from '@/lib/persistence/storage';

/** 页面交互 runtime 消息的统一 kind 标记（区分于 recorder 等其它 runtime 消息）。 */
export const PAGE_ACTION_KIND = 'cebian_page_action';

/**
 * 内容脚本 / 侧边栏 → background 的消息：
 * - `toggle_sidepanel`：内容脚本点击悬浮球，请求 toggle 发起窗口的侧边栏（windowId
 *   由 background 从 `sender.tab` 读取）
 * - `sidepanel_present` / `sidepanel_gone`：侧边栏上报自身开启态，供 background 同步
 *   维护「哪些窗口的侧边栏开着」，让 toggle 能同步决策（保住打开侧边栏所需的用户手势）
 * - `quote_to_sidepanel`：内容脚本点「引用提问」，把选中文字送进发起窗口侧边栏的输入框
 *   （#70；来源网址 / 标题由 background 从 `sender.tab` 读取）
 * - `list_quotes`：侧边栏读取 background 为本窗口暂存的引用（只读不删，以 sendResponse 返回
 *   `PendingQuote[]`）
 * - `confirm_quotes`：侧边栏确认这几条已进了输入框，background 才把它们删掉——读与删分开，
 *   侧边栏取到一半卸载也不丢；重复投递由输入框按来源 + 正文去重兜住
 * - `list_quick_prompts` / `confirm_quick_prompts`：快捷键 / 右键菜单「总结当前页」（#95）
 *   暂存的待发提问，读删分开的握手与引用同构；侧边栏只在提问真正发出去之后才确认。带
 *   `instanceId` 的读取会把读到的提问短时占用给这个侧边栏实例（同窗口开着两个实例时不双发）；
 *   再带 `peek` 则只看不占（用 instanceId 区分哪些占用是自己的）；都不带就是匿名只看
 * - `pause_quick_prompt`：侧边栏没有可用模型、发不出某条提问时，让 background 把它标记为已暂停
 *   （并释放占用）。已暂停的提问不再触发跳转到新对话、不再重复提示，只在停在新对话且模型可用时发出
 */
export type PageActionMessage =
  | { kind: typeof PAGE_ACTION_KIND; type: 'toggle_sidepanel' }
  | { kind: typeof PAGE_ACTION_KIND; type: 'sidepanel_present'; windowId: number }
  | { kind: typeof PAGE_ACTION_KIND; type: 'sidepanel_gone'; windowId: number }
  | { kind: typeof PAGE_ACTION_KIND; type: 'present' }
  | {
      kind: typeof PAGE_ACTION_KIND;
      type: 'continue_in_sidepanel';
      actionId: PageActionId;
      text: string;
      result: string;
    }
  | { kind: typeof PAGE_ACTION_KIND; type: 'quote_to_sidepanel'; text: string }
  | { kind: typeof PAGE_ACTION_KIND; type: 'list_quotes'; windowId: number }
  | { kind: typeof PAGE_ACTION_KIND; type: 'confirm_quotes'; windowId: number; ids: string[] }
  | { kind: typeof PAGE_ACTION_KIND; type: 'list_quick_prompts'; windowId: number; instanceId?: string; peek?: boolean }
  | { kind: typeof PAGE_ACTION_KIND; type: 'pause_quick_prompt'; windowId: number; id: string }
  | { kind: typeof PAGE_ACTION_KIND; type: 'confirm_quick_prompts'; windowId: number; ids: string[] };

/** background 暂存的一条待送引用：id 供侧边栏确认接收。 */
interface PendingQuote {
  id: string;
  quote: QuoteAttachment;
}

/** background → 侧边栏：本窗口有新引用待取（#70）。侧边栏据此回到聊天页并发 `list_quotes`。 */
const QUOTES_PENDING_KIND = 'cebian_quotes_pending';

interface QuotesPendingMessage {
  kind: typeof QUOTES_PENDING_KIND;
  windowId: number;
}

function isQuotesPendingMessage(m: unknown): m is QuotesPendingMessage {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { kind?: unknown }).kind === QUOTES_PENDING_KIND &&
    typeof (m as { windowId?: unknown }).windowId === 'number'
  );
}

function isQuote(q: unknown): q is QuoteAttachment {
  return (
    typeof q === 'object' &&
    q !== null &&
    (q as { type?: unknown }).type === 'quote' &&
    typeof (q as { text?: unknown }).text === 'string' &&
    ['sourceUrl', 'sourceTitle'].every((k) => {
      const f = (q as Record<string, unknown>)[k];
      return f === undefined || typeof f === 'string';
    })
  );
}

/** `list_quotes` 响应的守卫：跨上下文传来的数据不信任形状。 */
function isPendingQuoteList(v: unknown): v is PendingQuote[] {
  return (
    Array.isArray(v) &&
    v.every(
      (p) =>
        typeof p === 'object' &&
        p !== null &&
        typeof (p as { id?: unknown }).id === 'string' &&
        isQuote((p as { quote?: unknown }).quote),
    )
  );
}

// ─── 快捷键 / 右键菜单「总结当前页」（#95） ───

/**
 * background 暂存的一条待发提问：触发那一刻就绑定目标页（tab 之后可能已切走或导航）。
 * `text` 是提示词本身；标题 / URL 来自页面、不可信，随消息作为 `page` 附件发出，拼进信封时清洗（见 lib/agent/attachments.ts）。
 */
interface PendingQuickPrompt {
  id: string;
  text: string;
  tabId: number;
  url: string;
  title: string;
  /** 已因没有可用模型暂停过（提示已经弹过）：不再触发跳转与提示，只在新对话且模型可用时发出。 */
  paused?: boolean;
}

/** background → 侧边栏：本窗口有待发提问（#95）。侧边栏据此切到新对话并发 `list_quick_prompts`。 */
const QUICK_PROMPTS_PENDING_KIND = 'cebian_quick_prompts_pending';

interface QuickPromptsPendingMessage {
  kind: typeof QUICK_PROMPTS_PENDING_KIND;
  windowId: number;
}

function isQuickPromptsPendingMessage(m: unknown): m is QuickPromptsPendingMessage {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { kind?: unknown }).kind === QUICK_PROMPTS_PENDING_KIND &&
    typeof (m as { windowId?: unknown }).windowId === 'number'
  );
}

/**
 * `list_quick_prompts` 的响应：本次可取的提问，以及（若有提问正被别的侧边栏实例占用）多久后
 * 占用到期、值得再来查一次——占用方被关掉时没有人会通知，侧边栏据此自己补查，不依赖 SW 存活。
 */
interface QuickPromptListing {
  prompts: PendingQuickPrompt[];
  recheckInMs?: number;
}

function isPendingQuickPrompt(p: unknown): p is PendingQuickPrompt {
  if (typeof p !== 'object' || p === null) return false;
  const r = p as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.text === 'string' &&
    typeof r.tabId === 'number' &&
    typeof r.url === 'string' &&
    typeof r.title === 'string' &&
    (r.paused === undefined || typeof r.paused === 'boolean')
  );
}

/** `list_quick_prompts` 响应的守卫：跨上下文传来的数据不信任形状。 */
function isQuickPromptListing(v: unknown): v is QuickPromptListing {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    Array.isArray(r.prompts) &&
    r.prompts.every(isPendingQuickPrompt) &&
    (r.recheckInMs === undefined || (typeof r.recheckInMs === 'number' && Number.isFinite(r.recheckInMs) && r.recheckInMs >= 0))
  );
}

/** 确认消息里的 id 列表（引用与待发提问共用）。 */
function isIdList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((id) => typeof id === 'string');
}

/** background → 侧边栏的「自关」指令。Chrome 无 sidePanel.close API，只能让目标窗口的
 *  侧边栏自己 `window.close()`；windowId 用于多窗口时精确命中。 */
export const CLOSE_SIDEPANEL_KIND = 'cebian_close_sidepanel';

export interface CloseSidePanelMessage {
  kind: typeof CLOSE_SIDEPANEL_KIND;
  windowId: number;
}

export function isCloseSidePanelMessage(m: unknown): m is CloseSidePanelMessage {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { kind?: unknown }).kind === CLOSE_SIDEPANEL_KIND &&
    typeof (m as { windowId?: unknown }).windowId === 'number'
  );
}

export function isPageActionMessage(m: unknown): m is PageActionMessage {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  if (r.kind !== PAGE_ACTION_KIND) return false;
  if (r.type === 'toggle_sidepanel' || r.type === 'present') return true;
  if (r.type === 'sidepanel_present' || r.type === 'sidepanel_gone') {
    return typeof r.windowId === 'number';
  }
  if (r.type === 'quote_to_sidepanel') return typeof r.text === 'string';
  if (r.type === 'list_quotes') return typeof r.windowId === 'number';
  if (r.type === 'list_quick_prompts') {
    return (
      typeof r.windowId === 'number' &&
      (r.instanceId === undefined || typeof r.instanceId === 'string') &&
      (r.peek === undefined || typeof r.peek === 'boolean')
    );
  }
  if (r.type === 'pause_quick_prompt') return typeof r.windowId === 'number' && typeof r.id === 'string';
  if (r.type === 'confirm_quotes' || r.type === 'confirm_quick_prompts') {
    return typeof r.windowId === 'number' && isIdList(r.ids);
  }
  if (r.type === 'continue_in_sidepanel') {
    return (
      isPageActionId(r.actionId) &&
      typeof r.text === 'string' &&
      typeof r.result === 'string'
    );
  }
  return false;
}

/** background → 内容脚本的「抑制页面 UI」指令（录制进行中）。发往被观察的录制 tab，
 *  让悬浮球 / 工具条隐藏，避免误点击与噪声。（取词 picker 由内容脚本自行观察 DOM。） */
export const SUPPRESS_KIND = 'cebian_page_action_suppress';

export interface SuppressMessage {
  kind: typeof SUPPRESS_KIND;
  on: boolean;
}

export function isSuppressMessage(m: unknown): m is SuppressMessage {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { kind?: unknown }).kind === SUPPRESS_KIND &&
    typeof (m as { on?: unknown }).on === 'boolean'
  );
}

// ─── 划词动作（翻译 / 解释）流式契约 ───

/**
 * 内置动作 id 的单一真理源：类型由数组推导，守卫复用同一数组，注册表用
 * `satisfies Record<BuiltinPageActionId, …>` 保持穷尽——三处不会各自漂移。
 * 数组顺序即工具条上内置动作的缺省顺序。
 *
 * 内置动作的缺省提示词定义在 i18n 文案里（见 lib/page-actions/actions.ts），用户可通过
 * overlay 覆盖；未覆盖时随界面语言使用本地化默认值。
 */
export const BUILTIN_PAGE_ACTION_IDS = ['explain', 'translate', 'summarize'] as const;

export type BuiltinPageActionId = (typeof BUILTIN_PAGE_ACTION_IDS)[number];

export function isBuiltinPageActionId(v: unknown): v is BuiltinPageActionId {
  return typeof v === 'string' && (BUILTIN_PAGE_ACTION_IDS as readonly string[]).includes(v);
}

/**
 * 动作 id：内置固定字面量，或用户自定义动作的 `custom-<hex>`。类型放宽成 string
 * （用户数据里的 id 搬不进字面量联合），但**格式**仍是收紧的白名单——见
 * `isPageActionId`。「这个 id 有没有对应定义」另由 background 查表时诚实报错。
 */
export type PageActionId = string;

/** 自定义动作 id 的形态；与 `newCustomPageActionId` 是同一约定的两面，必须同步改。 */
const CUSTOM_PAGE_ACTION_ID_RE = /^custom-[a-z0-9]{8,}$/;

/** 生成一个自定义动作 id。创建时调用一次，之后永不变（order / overlay 按它索引）。 */
export function newCustomPageActionId(): string {
  return `custom-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * id 格式校验。只认内置 id 与 `custom-<hex>`，故 `__proto__` / `constructor` 这类
 * 原型键不可能通过——它们曾能绕过「查得到定义」那道防线（注册表按 id 索引普通对象），
 * 在这里就地挡住比依赖每个查表点自己防御更可靠。
 */
export function isPageActionId(v: unknown): v is PageActionId {
  if (typeof v !== 'string') return false;
  return isBuiltinPageActionId(v) || CUSTOM_PAGE_ACTION_ID_RE.test(v);
}

// ─── 划词动作配置（用户可配置层） ───

/**
 * 用户自定义划词动作。`systemPrompt` 是模板，支持 `{{变量}}`（见
 * lib/ai-config/template.ts 的环境变量表）；user turn 固定为选中文本，与内置动作
 * 保持同一架构，「在侧边栏继续」固化的历史才读起来自然。
 */
export interface CustomPageAction {
  /** `custom-<随机串>`，创建时生成后永不改（order / overlay 都按它索引）。 */
  id: string;
  /** 按钮文本。用户原样输入，不走 i18n。 */
  label: string;
  /** 是否显示在工具条上。缺省 = true（与内置动作的 overlay 同语义，设置里共用一列开关）。 */
  enabled?: boolean;
  /** system 提示词模板。 */
  systemPrompt: string;
  /** 页面生效范围；缺省 = 不限制（所有页面）。 */
  pages?: PageScope;
  /** 输出后处理脚本：定义一个完整的 `transform(text, vars)` 函数；缺省 = 不做后处理。 */
  transform?: string;
  /** 动作专用模型；缺省 = 跟随工具条设置。不可用时同样回落工具条 → 对话主模型。 */
  model?: ModelIdentity;
  /** 动作专用思考档位；缺省 = 跟随工具条设置。 */
  thinkingLevel?: ThinkingLevel;
}

/** 内置动作的用户覆盖层。字段缺省即「用默认」，不写就是没改过。 */
export interface BuiltinActionOverlay {
  /** 是否显示在工具条上。缺省 = true。 */
  enabled?: boolean;
  /** 旧版本的按钮文本覆盖，仅兼容读取，运行时忽略。 */
  label?: string;
  /** 覆盖 system 提示词模板；缺省 / 空串 = 回落 i18n 默认提示词。 */
  systemPrompt?: string;
  /** 页面生效范围；缺省 = 不限制（所有页面）。 */
  pages?: PageScope;
  /** 输出后处理脚本；缺省 = 不做后处理。 */
  transform?: string;
  /** 动作专用模型；缺省 = 跟随工具条设置。 */
  model?: ModelIdentity;
  /** 动作专用思考档位；缺省 = 跟随工具条设置。 */
  thinkingLevel?: ThinkingLevel;
}

/**
 * 编辑中的动作（设置页表单的形状）。内置与自定义共用一份表单，`kind` 只决定写回配置时
 * 落到 overlay 还是 custom 数组。内置的空 prompt 即「使用本地化默认值」，页面范围两个
 * 列表都空即「不限制」，写回时都会被省略。
 */
export interface PageActionDraft {
  id: string;
  kind: 'builtin' | 'custom';
  label: string;
  systemPrompt: string;
  /** 内置动作是否显式覆盖 system prompt；缺省时按内容与默认值比较 */
  systemPromptOverridden?: boolean;
  pages: PageScope;
  transform: string;
  /** 动作专用模型；null = 跟随工具条设置（写回时省略）。 */
  model: ModelIdentity | null;
  /** 动作专用思考档位；null = 跟随工具条设置（写回时省略）。 */
  thinkingLevel: ThinkingLevel | null;
}

/** 划词动作的全量配置。 */
export interface PageActionsConfig {
  /** 内置动作覆盖层，按内置 id 索引。 */
  builtin: Partial<Record<BuiltinPageActionId, BuiltinActionOverlay>>;
  /** 用户自定义动作。 */
  custom: CustomPageAction[];
  /** 工具条按钮顺序（内置 + 自定义 id 混排）；缺省 / 未列出的按内置在前、自定义按数组序补在后。 */
  order?: string[];
}

/** 划词动作的流式端口名（独立于 AGENT_PORT）。 */
export const PAGE_ACTION_PORT = 'cebian-page-action';

/**
 * 内容脚本 → background 的动作请求（经 PAGE_ACTION_PORT 端口发送）。只带原始素材，
 * 由 background 侧按 actionId 查定义，并把 params 与运行时环境变量合并后渲染提示词。
 * `params` 泛化预留给将来的自定义动作参数。
 */
export interface PageActionRequest {
  actionId: PageActionId;
  text: string;
  params: Record<string, unknown>;
}

/**
 * background → 内容脚本的流式回传（同一端口）。
 *
 * `done` 上的 transform 结果只能在全文生成完后才有，且三种结局互斥（建模成联合，
 * 避免「两个字段同时出现时该信谁」这种协议歧义）：
 * - 都不带：动作没配 transform，展示原始输出
 * - `transformed`：用它替换展示与复制内容（原始输出仍用于「在侧边栏继续」的固化）
 * - `transformError`：脚本执行失败，展示降级为原文 + 提示
 */
/**
 * 一次动作跑完后的收尾结局：输出后处理（transform）的三种互斥结果。`done` 消息、
 * background 侧 runner 的返回值、内容脚本的 onDone 回调共用这一个类型，避免同一
 * 概念在三处各写一份、其中一处又把互斥约束放宽。
 */
export type PageActionOutcome =
  | { transformed?: undefined; transformError?: undefined }
  | { transformed: string; transformError?: undefined }
  | { transformed?: undefined; transformError: string };

export type PageActionStreamMessage =
  | { type: 'chunk'; delta: string }
  | { type: 'done'; transformed?: undefined; transformError?: undefined }
  | { type: 'done'; transformed: string; transformError?: undefined }
  | { type: 'done'; transformed?: undefined; transformError: string }
  | { type: 'error'; message?: string };

export function isPageActionRequest(m: unknown): m is PageActionRequest {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  return (
    isPageActionId(r.actionId) &&
    typeof r.text === 'string' &&
    typeof r.params === 'object' &&
    r.params !== null
  );
}

export function isPageActionStreamMessage(m: unknown): m is PageActionStreamMessage {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  if (r.type === 'chunk') return typeof r.delta === 'string';
  if (r.type === 'done') {
    // 两个字段互斥：同时出现视为非法消息，不让歧义流进展示层。
    if (r.transformed !== undefined && r.transformError !== undefined) return false;
    return (
      (r.transformed === undefined || typeof r.transformed === 'string') &&
      (r.transformError === undefined || typeof r.transformError === 'string')
    );
  }
  if (r.type === 'error') return r.message === undefined || typeof r.message === 'string';
  return false;
}

// 引用提问（#70）的消息契约
export { QUOTES_PENDING_KIND, isPendingQuoteList, isQuotesPendingMessage };
export type { PendingQuote, QuotesPendingMessage };

// 快捷键 / 右键菜单「总结当前页」（#95）的消息契约
export { QUICK_PROMPTS_PENDING_KIND, isQuickPromptListing, isQuickPromptsPendingMessage };
export type { PendingQuickPrompt, QuickPromptListing, QuickPromptsPendingMessage };
