import { storage } from '#imports';
// 合法档位由 pi 定义（运行时消费方），Cebian 只持久化其中一个值 → 直接复用其类型，
// 避免与 pi-agent-core 的定义漂移（compaction / agent state 早已用其 7 档 off~max）
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
// 划词动作配置与页面范围的形状归属其概念（lib/page-actions），这里只声明持久化位置。
import type { PageActionsConfig } from '@/lib/page-actions/types';
import { resolvePageScope, type PageScope } from '@/lib/page-actions/match';
import type { SearchEnginesConfig } from '@/lib/search/types';
import { DEFAULT_RECORDER_OPTIONS } from '@/lib/recorder/constants';
import type { RecorderOptions } from '@/lib/recorder/types';
import type { LanguagePreference } from '@/lib/i18n/locales';

// ─── Provider credential types ───

export interface ApiKeyCredential {
  authType: 'apiKey';
  apiKey: string;
  verified: boolean;
}

export interface OAuthCredential {
  authType: 'oauth';
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  verified: boolean;
  extra?: Record<string, unknown>;
}

export type ProviderCredential = ApiKeyCredential | OAuthCredential;

export type ProviderCredentials = Record<string, ProviderCredential>;

// ─── Model identity ───

/** 一个模型的轻量身份标识（provider key + modelId），可解析成 pi-ai 的运行时
 *  `Model`。既用于全局「新对话默认模型」存储项 `lastSelectedModel`，也用于会话行 /
 *  prompt 携带的「本次所用模型」。 */
export interface ModelIdentity {
  provider: string;
  modelId: string;
}

// ─── Custom providers (OpenAI-compatible) ───

/**
 * 自定义模型开关思考时的请求参数格式，取值与 pi-ai `OpenAICompletionsCompat.thinkingFormat`
 * 的同名项一致（这里只开放适合第三方 OpenAI 兼容端点的几种）：
 * - `openai`：`reasoning_effort`（Ollama、vLLM、LM Studio 等）
 * - `deepseek`：`thinking: { type: "enabled" | "disabled" }`
 * - `qwen`：`enable_thinking`（DashScope 等）
 * - `qwen-chat-template`：`chat_template_kwargs.enable_thinking`（vLLM / SGLang 部署的 Qwen）
 * - `openrouter`：`reasoning: { effort }`
 */
type ThinkingFormat = 'openai' | 'deepseek' | 'qwen' | 'qwen-chat-template' | 'openrouter';

export interface CustomModelDef {
  modelId: string;
  name: string;
  reasoning: boolean;
  /** 模型是否支持图片输入（多模态/VLM）。缺省视为 false（纯文本）。 */
  image?: boolean;
  /**
   * 模型是否支持工具调用（function calling）。缺省视为 true；只支持对话的模型设为 false，
   * 请求便不携带工具（#83）。关闭时才写入这个字段，打开时删掉，老数据与新拉取的模型都按支持处理。
   */
  toolCalling?: boolean;
  /**
   * 思考参数格式，只在 `reasoning` 打开时生效。缺省 = 按服务地址自动识别（pi-ai 的检测；
   * 未知地址落到 openai 格式）。第三方托管的 DeepSeek / Qwen、Ollama 等需要显式指定，
   * 「关闭思考」才会真正发到服务端（#66）。
   */
  thinkingFormat?: ThinkingFormat;
  /**
   * 仅 `openai` 格式：关闭思考时发送的 `reasoning_effort` 值（如 `none`）。
   * 缺省或空白 = 关闭时不发送该字段。
   */
  offReasoningEffort?: string;
  /**
   * 仅 `deepseek` / `qwen` 格式：开启思考时是否同时发送 `reasoning_effort`。
   * 设置页选 deepseek / qwen 格式时即写入显式布尔值（pi-ai 对 NVIDIA、Together 等地址自动检测为
   * 不发送，靠缺省表达「开」会显示与实际不符）；缺省只可能来自旧数据或手改，跟随 pi-ai 自动检测。
   */
  supportsReasoningEffort?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

/**
 * 内置 API Key 厂商（DeepSeek、智谱等）里、目录（pi-ai 内置模型表）还没收录的额外模型（#68）。
 * 协议配置（api / baseUrl / compat / headers / thinkingLevelMap 等）一律继承用户选定的
 * 参照模型；参照模型从目录下架时该额外模型不可用，需在设置里重选，绝不静默换别的模板。
 * 继承的 `thinkingFormat` 等 #66 字段不用于内置额外模型——思考参数格式由参照模型决定。
 */
interface BuiltinExtraModelDef extends CustomModelDef {
  /** 参照模型：同厂商目录里某个模型的 id。 */
  referenceModelId: string;
}

/** 各内置厂商的额外模型：provider key → 该厂商的额外模型列表。 */
type BuiltinExtraModels = Record<string, BuiltinExtraModelDef[]>;

export interface CustomProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  models: CustomModelDef[];
  /** 用户自定义请求头（可能含密钥，如 Authorization / api-key）；备份时整体视为密钥 */
  headers?: Record<string, string>;
}

// ─── MCP servers ───

/**
 * Authentication strategy for an MCP server.
 * v1 only ships `none` and `bearer`. The discriminated union leaves room for
 * `oauth2` (using lib/providers/oauth/ + entrypoints/background/providers/oauth-refresh.ts) and
 * `custom` without breaking existing records.
 */
export type MCPAuthConfig =
  | { type: 'none' }
  | { type: 'bearer'; token: string };

/**
 * Transport descriptor. v1 supports Streamable HTTP and SSE only —
 * stdio is intentionally excluded (Chrome extension cannot spawn processes).
 *
 * Names match the MCP spec / SDK class names (`StreamableHTTPClientTransport`,
 * `SSEClientTransport`) so users / docs / code share one vocabulary.
 */
export interface MCPTransportConfig {
  type: 'streamable-http' | 'sse';
  url: string;
  /** Static request headers. Dynamic auth tokens belong in `auth`, not here. */
  headers?: Record<string, string>;
}

/**
 * Persistent user-facing configuration for one MCP server.
 *
 * Runtime state (active connection, tool-list cache, rate-limiter counters,
 * circuit-breaker state) lives in background SW memory, NOT in this record.
 * Sensitive runtime tokens (e.g. OAuth refresh) will live in a separate
 * `mcpServerRuntime` storage item when we add OAuth.
 */
export interface MCPServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: MCPTransportConfig;
  auth: MCPAuthConfig;
  /** Schema version for forward-compatible migrations. */
  schemaVersion: 1;
  createdAt: number;
  updatedAt: number;
}

export const mcpServers = storage.defineItem<MCPServerConfig[]>(
  'local:mcpServers',
  { fallback: [] },
);

// ─── Thinking level ───

export type { ThinkingLevel };

// Record<ThinkingLevel> 保证穷举：pi 新增档位时这里编译报错，守卫不会悄悄拒掉新值
const THINKING_LEVEL_SET: Record<ThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

/** 思考档位守卫：备份恢复 / 手改数据可能带进非法值，读配置时据此丢弃。 */
export function isThinkingLevel(v: unknown): v is ThinkingLevel {
  return typeof v === 'string' && Object.hasOwn(THINKING_LEVEL_SET, v);
}

/** 模型身份守卫：只认 provider / modelId 都是非空字符串的对象。 */
export function isModelIdentity(v: unknown): v is ModelIdentity {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.provider === 'string' && r.provider !== '' && typeof r.modelId === 'string' && r.modelId !== '';
}

// ─── Storage items (WXT defineItem) ───

export const providerCredentials = storage.defineItem<ProviderCredentials>(
  'local:providerCredentials',
  { fallback: {} },
);

export const lastSelectedModel = storage.defineItem<ModelIdentity | null>(
  'local:activeModel',
  { fallback: null },
);

/** 上下文压缩（摘要）专用模型。`null` = 跟随对话主模型（默认）。配置一个更小更省
 *  的模型，可让后台压缩调用不必动用昂贵的主模型；解析失败时后台静默回退主模型。 */
export const compactionModel = storage.defineItem<ModelIdentity | null>(
  'local:compactionModel',
  { fallback: null },
);

/**
 * 上下文压缩的触发设置。压缩「用哪个模型」是另一个存储项（`compactionModel`，见上）——
 * 两者没有合并，因为 `local:compactionModel` 已是既有的持久化 key，改名会静默丢掉用户配置。
 *
 * - `enabled`：压缩总开关。关掉后对话超长会直接撞 provider 的上下文上限。
 * - `thresholdPercent`：上下文估算占模型窗口的百分比，超过即触发压缩。此前写死为
 *   「窗口 − 16384 token」，换算成百分比会随窗口漂移（128k 窗口 87%、1M 窗口 98.4%），
 *   大窗口模型几乎压不到就已经撑爆；改成百分比后各档窗口的触发点一致。
 */
export interface CompactionSettings {
  enabled: boolean;
  /** 1–99 的整数，由 {@link resolveCompactionSettings} 保证。 */
  thresholdPercent: number;
}

const DEFAULT_COMPACTION: CompactionSettings = { enabled: true, thresholdPercent: 80 };
const MIN_THRESHOLD_PERCENT = 1;
const MAX_THRESHOLD_PERCENT = 99;

/**
 * 把任意来源的阈值收成 1–99 的整数；数字与「数字字符串」之外的一律退回默认。
 *
 * 不能直接 `Number(x)` 后判 `isFinite`：`Number(null)` / `Number('')` / `Number([])` 都是 0，
 * 会被当成合法输入夹到 1，于是「字段坏掉」静默变成「每轮都压缩」。
 */
function clampThresholdPercent(raw: unknown): number {
  const numeric =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_COMPACTION.thresholdPercent;
  return Math.min(MAX_THRESHOLD_PERCENT, Math.max(MIN_THRESHOLD_PERCENT, Math.round(numeric)));
}

/**
 * 取规范的压缩设置：旧值缺字段时补默认（WXT fallback 只在 key 整体缺失时生效，同
 * `resolveAutoTitleSettings` 的理由），并把阈值夹回 1–99 的整数。
 *
 * 这里必须真的校验值域而不只是补缺，因为这个存储项参与备份恢复：恢复流程会把备份文件
 * 里的 JSON 原样写回，一个手改出来的 `120` 会让触发点超过窗口、压缩永不触发，直接退回
 * issue #72 的症状；`0` 或负数则每轮都压。设置页的滑杆范围只是展示区间，不能当防线。
 * 所有读取压缩设置的地方都走这里。
 */
export function resolveCompactionSettings(
  s: Partial<CompactionSettings> | null | undefined,
): CompactionSettings {
  return {
    enabled: typeof s?.enabled === 'boolean' ? s.enabled : DEFAULT_COMPACTION.enabled,
    thresholdPercent: clampThresholdPercent(s?.thresholdPercent),
  };
}

export const compactionSettings = storage.defineItem<CompactionSettings>(
  'local:compactionSettings',
  { fallback: { ...DEFAULT_COMPACTION } },
);

/** 自动生成会话标题：首轮结束后用一次短补全把「首句截断」换成简短标题。
 *  `model: null` = 跟随对话主模型（默认）。 */
export interface AutoTitleSettings {
  /** 总开关。默认开。 */
  enabled: boolean;
  /** 生成用模型；null 跟随对话主模型。解析失败时后台静默回退主模型。 */
  model: ModelIdentity | null;
}

const DEFAULT_AUTO_TITLE: AutoTitleSettings = { enabled: true, model: null };

/** 取规范的自动标题设置：旧值缺字段时补默认（WXT fallback 只在 key 整体缺失时生效，
 *  同 `resolveOrganizeSettings` 的理由）。所有读取自动标题设置的地方都走这里。 */
export function resolveAutoTitleSettings(s: Partial<AutoTitleSettings> | null | undefined): AutoTitleSettings {
  return {
    enabled: s?.enabled ?? DEFAULT_AUTO_TITLE.enabled,
    model: s?.model ?? DEFAULT_AUTO_TITLE.model,
  };
}

export const autoTitleSettings = storage.defineItem<AutoTitleSettings>(
  'local:autoTitleSettings',
  { fallback: { ...DEFAULT_AUTO_TITLE } },
);

/** 对话区字体预设；`custom` 表示使用用户选择的本机字体。 */
export type ChatFontPreset = 'default' | 'serif' | 'mono' | 'custom';

/**
 * 对话区外观：只作用于对话阅读区（用户消息、AI 回复、思考过程、输入框），不缩放工具卡片、
 * 顶栏等界面框架。
 * - `fontScalePercent`：相对各处原始字号的百分比。100 = 各处保持原始字号；每处文字按
 *   自己的基准同比缩放，而不是统一成一个字号。
 * - `fontPreset`：字体预设；`custom` 时使用 `customFontName`（本机已安装字体名，找不到时浏览器
 *   自动回退系统字体）。切回预设时保留 `customFontName`，再切回 custom 不用重选。
 */
export interface ChatAppearance {
  /** 80–150 且为 5 的倍数，由 {@link resolveChatAppearance} 保证。 */
  fontScalePercent: number;
  fontPreset: ChatFontPreset;
  /** 已去首尾空白、截断到 {@link MAX_CUSTOM_FONT_NAME_LENGTH}（截断后再去尾部空白）。CSS 转义在渲染边界做。 */
  customFontName: string;
}

const DEFAULT_CHAT_APPEARANCE: ChatAppearance = {
  fontScalePercent: 100,
  fontPreset: 'default',
  customFontName: '',
};
export const MIN_CHAT_FONT_SCALE_PERCENT = 80;
export const MAX_CHAT_FONT_SCALE_PERCENT = 150;
export const CHAT_FONT_SCALE_STEP = 5;
export const MAX_CUSTOM_FONT_NAME_LENGTH = 64;
const CHAT_FONT_PRESETS: readonly ChatFontPreset[] = ['default', 'serif', 'mono', 'custom'];

/**
 * 取规范的对话区外观：缺字段补默认（WXT fallback 只在 key 整体缺失时生效），并校验值域。
 * 该项参与备份恢复，恢复会把备份 JSON 原样写回，所以这里是防线，滑杆范围不是。
 * 所有读取对话区外观的地方都走这里。
 */
export function resolveChatAppearance(
  s: Partial<ChatAppearance> | null | undefined,
): ChatAppearance {
  // 只认有限数字：null / '' / 数组经 Number() 会变 0，被夹成最小值而不是退回默认
  const rawScale = s?.fontScalePercent;
  const fontScalePercent =
    typeof rawScale === 'number' && Number.isFinite(rawScale)
      ? Math.min(
          MAX_CHAT_FONT_SCALE_PERCENT,
          Math.max(
            MIN_CHAT_FONT_SCALE_PERCENT,
            Math.round(rawScale / CHAT_FONT_SCALE_STEP) * CHAT_FONT_SCALE_STEP,
          ),
        )
      : DEFAULT_CHAT_APPEARANCE.fontScalePercent;
  const fontPreset = CHAT_FONT_PRESETS.includes(s?.fontPreset as ChatFontPreset)
    ? (s!.fontPreset as ChatFontPreset)
    : DEFAULT_CHAT_APPEARANCE.fontPreset;
  const customFontName =
    typeof s?.customFontName === 'string'
      ? s.customFontName.trim().slice(0, MAX_CUSTOM_FONT_NAME_LENGTH).trimEnd()
      : DEFAULT_CHAT_APPEARANCE.customFontName;
  return { fontScalePercent, fontPreset, customFontName };
}

export const chatAppearance = storage.defineItem<ChatAppearance>(
  'local:chatAppearance',
  { fallback: { ...DEFAULT_CHAT_APPEARANCE } },
);

export const customProviders = storage.defineItem<CustomProviderConfig[]>(
  'local:customProviders',
  { fallback: [] },
);

const builtinExtraModels = storage.defineItem<BuiltinExtraModels>(
  'local:builtinExtraModels',
  { fallback: {} },
);

export const lastSelectedThinkingLevel = storage.defineItem<ThinkingLevel>(
  'local:thinkingLevel',
  { fallback: 'medium' },
);

/**
 * 任务运行中发送消息的交付方式（对齐 Codex 的 follow-up behavior）：
 * - `queue`：排队，等当前任务正常跑完再作为新一轮发送；
 * - `steer`：插话，在下一个工具边界插入当前任务。
 */
export type FollowUpDelivery = 'queue' | 'steer';

/** 任务运行中按 Enter 的默认交付方式；Shift+⌘/Ctrl+Enter 用另一种。 */
export const followUpDelivery = storage.defineItem<FollowUpDelivery>(
  'local:followUpDelivery',
  { fallback: 'queue' },
);

/**
 * 总结 / 引用网页时是否让模型在观点后附上可定位原文的引用链接（#109）。只控制系统提示词里
 * 带不带引用规则；聊天气泡里的 `#:~:text=` 链接不论开关都渲染成可点击定位的上标小圆标
 *（关闭后已有回复里的引用照常可用）。默认开。
 */
export const pageCitations = storage.defineItem<boolean>(
  'local:pageCitations',
  { fallback: true },
);

/** 录制选项（录操作 / 网络请求），记住上次的选择。 */
export const recorderOptions = storage.defineItem<RecorderOptions>(
  'local:recorderOptions',
  { fallback: { ...DEFAULT_RECORDER_OPTIONS } },
);

export type ThemePreference = 'dark' | 'light' | 'system';

export const themePreference = storage.defineItem<ThemePreference>(
  'local:theme',
  { fallback: 'system' },
);

/** 界面语言偏好：`system` = 跟随浏览器。语言清单归属 i18n 概念（lib/i18n/locales）。 */
export const languagePreference = storage.defineItem<LanguagePreference>(
  'local:language',
  { fallback: 'system' },
);

export const userInstructions = storage.defineItem<string>(
  'local:userInstructions',
  { fallback: '' },
);

/** Width of the file-tree panel inside FileWorkspace (Prompts / Skills sections). */
export const settingsFilePanelWidth = storage.defineItem<number>(
  'local:settingsFilePanelWidth',
  { fallback: 280 },
);

/**
 * Remembers the last-visited Settings section so reopening /settings lands where the user left off.
 * Stores a relative section path such as 'prompts' | 'providers' | 'skills' | ...
 */
export const lastSettingsSection = storage.defineItem<string>(
  'local:lastSettingsSection',
  { fallback: 'providers' },
);

// ─── Update notice (in-app "new version available" dialog) ───

/**
 * 控制「发现新版本」弹窗的提醒频率与版本跳过状态。
 * - `skippedVersion`：用户点「跳过此版本」后记录的版本号，等于最新版时不再弹窗。
 * - `lastPromptedAt`：上次弹窗的时间戳，用于 24h 节流（关闭/立即更新后写入）。
 */
export interface UpdateNoticeState {
  skippedVersion: string | null;
  lastPromptedAt: number;
}

export const updateNoticeState = storage.defineItem<UpdateNoticeState>(
  'local:updateNoticeState',
  { fallback: { skippedVersion: null, lastPromptedAt: 0 } },
);

/**
 * 扩展刚更新到的版本号，待侧边栏下次打开时消费：背景 SW 在
 * `chrome.runtime.onInstalled`（reason=update）时写入当前版本，侧边栏启动后读取
 * 并打开对应版本的更新日志页，随即清空。`null` 表示无待展示更新。
 * 之所以经持久标记而非更新时直接开标签，是为了保证只在用户主动打开侧边栏后才弹页。
 */
export const pendingChangelogVersion = storage.defineItem<string | null>(
  'local:pendingChangelogVersion',
  { fallback: null },
);

// ─── WebDAV 备份连接配置 ───

/**
 * WebDAV 远程备份的连接配置。归入备份的「密钥信息」分类（含明文密码），
 * 因此默认不备份、备份时单独警告并可加密。`null` 表示尚未配置。
 */
export interface WebDavConfig {
  /** WebDAV 服务端点 URL。 */
  url: string;
  username: string;
  password: string;
  /** 远程目录路径，如 '/cebian'。 */
  directory: string;
}

export const webdavConfig = storage.defineItem<WebDavConfig | null>(
  'local:webdavConfig',
  { fallback: null },
);

// ─── 跨对话记忆（cross-conversation memory） ───

/** 记忆整理（organize）的「用户配置」。运行结果（上次时间）分到 memoryOrganizeState，
 *  避免后台写结果时读改写覆盖用户在设置页改的配置。`auto/intervalDays/minNewMemories`
 *  驱动自动整理调度（旧装机缺这些字段时由 `resolveOrganizeSettings` 补默认）。 */
export interface MemoryOrganizeSettings {
  /** 整理用模型；缺省回退当前活跃模型。 */
  model?: ModelIdentity;
  /** 自动整理开关。默认 false。 */
  auto: boolean;
  /** 自动整理最小间隔天数。默认 14。 */
  intervalDays: number;
  /** 距上次成功整理、新增/改动记忆达到此数才自动跑。默认 30。 */
  minNewMemories: number;
}

/** 记忆整理的「运行结果态」（派生、非用户配置）。只有 organize manager 写它，故读改写无竞态；
 *  备份无意义（exclude）。设置页响应式读取以展示「上次整理时间」。 */
export interface MemoryOrganizeState {
  /** 上次「成功」整理的时间（冲突/失败跳过不更新）。 */
  lastRunAt?: number;
  /** 上次「尝试」整理的时间（含冲突/失败跳过；退避调度用，避免反复烧 token）。 */
  lastAttemptAt?: number;
}

/**
 * 跨对话记忆系统的持久设置。`enabled` 是主开关；`organize` 是整理子结构。
 *
 * `organize` 故意可选：早期装机只存了 `{ enabled }`，WXT 的 fallback 仅在 key
 * 整体缺失时生效、不会给「已存在但缺字段」的旧值补子结构（实测 version 迁移在旧值
 * 无 version meta 时也不触发）。故读取整理设置一律走 `resolveOrganizeSettings`，由它
 * 补默认值——这是唯一可靠且可测的回填点。
 */
export interface MemorySettings {
  /** 记忆系统总开关。关闭时不注入记忆提示/索引、整理调度不运行；文件工具层不做硬拦截。默认 false（隐私优先）。 */
  enabled: boolean;
  /** 整理设置（旧装机可能缺；用 `resolveOrganizeSettings` 取规范值）。 */
  organize?: MemoryOrganizeSettings;
}

/** organize 子结构的默认值（新装机 fallback + 旧装机回填共用单一真理源）。默认偏保守：
 *  自动关、间隔 14 天、攒够 30 条新记忆才自动跑——基本不打扰、不意外烧 token。 */
const DEFAULT_ORGANIZE: MemoryOrganizeSettings = {
  auto: false,
  intervalDays: 14,
  minNewMemories: 30,
};

/** 取规范的整理设置：补齐旧装机缺失的 organize 子结构。所有整理逻辑读设置的唯一入口。 */
export function resolveOrganizeSettings(s: MemorySettings): MemoryOrganizeSettings {
  return { ...DEFAULT_ORGANIZE, ...s.organize };
}

export const memorySettings = storage.defineItem<MemorySettings>(
  'local:memorySettings',
  { fallback: { enabled: false, organize: { ...DEFAULT_ORGANIZE } } },
);

/** 整理运行结果态（派生）。只有 organize manager 写；fallback 空对象。 */
export const memoryOrganizeState = storage.defineItem<MemoryOrganizeState>(
  'local:memoryOrganizeState',
  { fallback: {} },
);

// ─── 页面交互（悬浮球 + 划词工具条） ───

/** 划词工具条相对选区的首选位置；该侧放不下时自动翻到另一侧。 */
export type ToolbarPlacement = 'above' | 'below';

/**
 * 注入页面的交互功能设置：贴边悬浮球（单击拉起侧边栏）与划词工具条（复制 / 解释 /
 * 翻译）。两块 UI 各有显示开关；工具条的 AI 单独配置，缺省回退对话主模型。
 *
 * `toolbarModel` 缺省（undefined）= 跟随主模型，语义同压缩模型的「跟随对话模型」。
 * `toolbarThinkingLevel` 缺省 = 不指定档位：请求不带思考参数，与引入该设置前逐字节一致（#111）。
 */
export interface PageInteractionSettings {
  /** 悬浮球显示开关。默认 true */
  showFloatingBall: boolean;
  /** 划词工具条显示开关。默认 true */
  showSelectionToolbar: boolean;
  /** 划词工具条放在选区上方还是下方。默认 'above' */
  toolbarPlacement: ToolbarPlacement;
  /** 工具条专用模型；缺省回退主模型 */
  toolbarModel?: ModelIdentity;
  /** 工具条思考档位；缺省 = 不指定（不发送思考参数）。动作可单独覆盖 */
  toolbarThinkingLevel?: ThinkingLevel;
  /** 悬浮球的页面生效范围（include 空 = 所有页面，exclude 优先扣除） */
  ballPages: PageScope;
  /** 划词工具条的页面生效范围。与悬浮球各存一份——两块 UI 的干扰场景不同 */
  toolbarPages: PageScope;
  /** 快捷键 / 右键菜单「总结当前页」的提示词（#95）；缺省 / 空白 = 当前界面语言的默认提示词 */
  summaryPrompt?: string;
}

/** 页面交互设置默认值（新装机 fallback + 旧装机字段回填共用单一真理源）。 */
const DEFAULT_PAGE_INTERACTION: PageInteractionSettings = {
  showFloatingBall: true,
  showSelectionToolbar: true,
  toolbarPlacement: 'above',
  ballPages: { include: [], exclude: [] },
  toolbarPages: { include: [], exclude: [] },
};

/**
 * 未发布的开发版本里，两块 UI 的范围各是一份「隐藏页面」列表。读取时按 exclude 映射
 * 过来，免得开发期配过的规则静默失效（发布用户没有这份数据）。
 *
 * 这层兼容只在**读**路径上：备份采集 / 恢复原样读写值，未编辑过的数据会一直是旧形状，
 * 故它得留着，除非哪天真写一次持久化迁移。
 */
interface LegacyHiddenPages {
  ballHiddenPages?: string[];
  toolbarHiddenPages?: string[];
}

/**
 * 取规范的页面交互设置：补齐旧装机 / 部分写入缺失的字段。读设置的唯一入口。
 *
 * 两点要紧：
 * 1. 版本判据是「存的值里**有没有**新字段」，而不是「新字段是否为空」。用户把范围清空
 *    也是一种明确选择，若按「空就回读旧列表」处理，旧规则会被一次次复活、永远删不掉。
 * 2. 返回值显式只含规范字段，把旧字段丢掉——主面板是整个对象写回 storage 的，带着旧
 *    字段就会把它一直存下去。
 */
export function resolvePageInteractionSettings(
  s: Partial<PageInteractionSettings> | undefined,
): PageInteractionSettings {
  const merged = { ...DEFAULT_PAGE_INTERACTION, ...s };
  const legacy = s as LegacyHiddenPages | undefined;
  const scopeOf = (
    key: 'ballPages' | 'toolbarPages',
    legacyHidden: string[] | undefined,
  ): PageScope =>
    s && Object.hasOwn(s, key)
      ? resolvePageScope(merged[key])
      : { include: [], exclude: [...(legacyHidden ?? [])] };

  return {
    showFloatingBall: merged.showFloatingBall,
    showSelectionToolbar: merged.showSelectionToolbar,
    // 备份恢复原样写回存储值，可能带进非法值；不认识的一律回退默认。
    toolbarPlacement: merged.toolbarPlacement === 'below' ? 'below' : 'above',
    // 形状不对的模型身份（备份脏数据）丢弃 = 跟随主模型，免得设置页的模型选择器读到坏值
    ...(isModelIdentity(merged.toolbarModel)
      ? { toolbarModel: { provider: merged.toolbarModel.provider, modelId: merged.toolbarModel.modelId } }
      : {}),
    ...(isThinkingLevel(merged.toolbarThinkingLevel)
      ? { toolbarThinkingLevel: merged.toolbarThinkingLevel }
      : {}),
    ballPages: scopeOf('ballPages', legacy?.ballHiddenPages),
    toolbarPages: scopeOf('toolbarPages', legacy?.toolbarHiddenPages),
    // 原样保留（含空白，设置页即改即存时不跟输入打架）；空白判定留给取用处。非字符串丢弃
    ...(typeof merged.summaryPrompt === 'string' && merged.summaryPrompt
      ? { summaryPrompt: merged.summaryPrompt }
      : {}),
  };
}

export const pageInteractionSettings = storage.defineItem<PageInteractionSettings>(
  'local:pageInteractionSettings',
  { fallback: { ...DEFAULT_PAGE_INTERACTION } },
);

/**
 * 划词工具条上的动作配置：内置动作的覆盖层（启停 / 改名 / 限定页面 / 后处理脚本）
 * 与用户自定义动作。与 `pageInteractionSettings` 分开存——前者是「功能开关」，
 * 这里是随用户编辑频繁增删的内容集合，混在一起会让每次改动都重写整份开关。
 */
export const DEFAULT_PAGE_ACTIONS_CONFIG: PageActionsConfig = {
  builtin: {},
  custom: [],
};

/** 取规范的划词动作配置：补齐缺失字段并复制集合，读配置的唯一入口。 */
export function resolvePageActionsConfig(
  c: Partial<PageActionsConfig> | undefined,
): PageActionsConfig {
  return {
    builtin: { ...(c?.builtin ?? {}) },
    custom: [...(c?.custom ?? [])],
    ...(c?.order ? { order: [...c.order] } : {}),
  };
}

export const pageActionsConfig = storage.defineItem<PageActionsConfig>(
  'local:pageActionsConfig',
  { fallback: { ...DEFAULT_PAGE_ACTIONS_CONFIG } },
);

/**
 * 联网搜索引擎配置：内置引擎的覆盖层（启停 / 改地址 / 改抽取脚本 / 改适用场景）、
 * 用户自定义引擎与回退顺序。形状归属其概念（lib/search），这里只声明持久化位置。
 */
export const DEFAULT_SEARCH_ENGINES_CONFIG: SearchEnginesConfig = {
  builtin: {},
  custom: [],
};

/** 取规范的搜索引擎配置：补齐缺失字段并复制集合，读配置的唯一入口。 */
export function resolveSearchEnginesConfig(
  c: Partial<SearchEnginesConfig> | undefined,
): SearchEnginesConfig {
  return {
    builtin: { ...(c?.builtin ?? {}) },
    custom: [...(c?.custom ?? [])],
    ...(c?.order ? { order: [...c.order] } : {}),
  };
}

export const searchEnginesConfig = storage.defineItem<SearchEnginesConfig>(
  'local:searchEnginesConfig',
  { fallback: { ...DEFAULT_SEARCH_ENGINES_CONFIG } },
);

/**
 * 悬浮球的位置（拖拽后记住）：贴哪侧边 + 垂直位置比例（0-1，相对视口高，跨
 * 分辨率 / 缩放稳定）。设备本地 UI 状态，备份无意义（exclude）。
 */
export interface FloatingBallPosition {
  side: 'left' | 'right';
  topRatio: number;
}

/** 悬浮球默认位置（存储 fallback 与组件初值共用单一真理源）。 */
export const DEFAULT_FLOATING_BALL_POSITION: FloatingBallPosition = {
  side: 'right',
  topRatio: 0.62,
};

export const floatingBallPosition = storage.defineItem<FloatingBallPosition>(
  'local:floatingBallPosition',
  { fallback: { ...DEFAULT_FLOATING_BALL_POSITION } },
);

/**
 * 开着手机模拟的标签页 id。后台持有调试连接并负责写，侧边栏只读来点亮按钮。
 * 会话级存储与调试连接同寿命：浏览器重启 / 扩展重载后两者一起清空。
 */
export const mobileEmulatedTabs = storage.defineItem<number[]>(
  'session:mobileEmulatedTabs',
  { fallback: [] },
);

/**
 * 「在侧边栏继续」的交接标记：内容脚本点「继续」后，background 固化一条会话并把
 * sessionId + 目标 windowId 写在此处；对应窗口的侧边栏（可能刚被打开）监听到且
 * windowId 匹配时才跳转并清空——避免多窗口时其它面板误跳。派生一次性信号，
 * 备份无意义（exclude）。`null` 表示无待跳转。
 */
export interface SidePanelHandoff {
  sessionId: string;
  windowId: number;
}

export const pendingSidePanelHandoff = storage.defineItem<SidePanelHandoff | null>(
  'local:pendingSidePanelHandoff',
  { fallback: null },
);

export { builtinExtraModels };
export type { ThinkingFormat, BuiltinExtraModelDef, BuiltinExtraModels };
