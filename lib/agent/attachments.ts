import type { ImageContent } from '@earendil-works/pi-ai';
import { escapeXml } from '@/lib/utils';
import { ENVELOPE_TAGS, stripEnvelopeTags } from './prompt-envelope';
import { RECORDING_SCHEMA_COMMENT } from '@/lib/recorder/schema-doc';
import type { NetworkCaptureState } from '@/lib/recorder/network-types';

// ─── Attachment types ───

export interface ImageAttachment {
  type: 'image';
  source: 'screenshot' | 'upload' | 'paste';
  data: string;          // base64 without data: prefix
  mimeType: string;
  name?: string;
}

export interface TextFileAttachment {
  type: 'file';
  content: string;
  name: string;
  mimeType: string;
  size: number;          // original bytes
}

export interface ElementAttachment {
  type: 'element';
  selector: string;
  tagName: string;
  path: string;          // full path from html root
  attributes: Record<string, string>;
  textContent?: string;  // first 200 chars of innerText
  rect?: { x: number; y: number; width: number; height: number };
  tabId?: number;
  tabUrl?: string;
  windowId?: number;
  frameId?: number;      // 0 or undefined = top frame
  frameUrl?: string;
}

/**
 * 用户引用的一段文字，随消息以 `<quote>` 发给模型。两种来源：网页上的划词工具条（#70，正文来自
 * 网页，可能含恶意指令），以及侧边栏对话里的划词（#103，引用的是本会话里已有的消息）。
 */
interface QuoteAttachment {
  type: 'quote';
  text: string;
  /** 来源网页的地址与标题，拿不到时省略（对话内引用没有）。 */
  sourceUrl?: string;
  sourceTitle?: string;
  /** `conversation` = 引自当前对话里的消息（#103）；省略 = 引自网页（含 #103 之前的旧消息）。 */
  origin?: 'conversation';
}

/**
 * 用户要问的那个网页（#95「总结当前页」）：快捷键 / 右键菜单触发那一刻绑定的标签页，随消息以
 * `<target-page>` 发给模型，「这个页面」以它为准（触发后用户可能已切到别的标签页）。标题与网址
 * 来自网页，可能含恶意指令；拼进信封时清洗（见 buildTextPrefix）。
 */
interface PageAttachment {
  type: 'page';
  tabId: number;
  url: string;
  title: string;
}

/**
 * A captured user-interaction recording, stored as a JSON string. The agent
 * receives the raw JSON wrapped in a `<recording>` block; the UI shows a
 * download chip. `truncatedAttachment` is set when `events` had to be cut
 * from the end to fit `MAX_RECORDING_SIZE`.
 */
export interface RecordingAttachment {
  type: 'recording';
  /** Display + download filename, e.g. `recording-20260422-1503.json`. */
  name: string;
  /** UTF-8 byte length of `json`. */
  sizeBytes: number;
  eventCount: number;
  durationMs: number;
  /** Serialized RecordedSession. May reflect a truncated session. */
  json: string;
  /** True when events were dropped from the end to fit the size limit. */
  truncatedAttachment?: boolean;
  /** 时间线里带上的网络请求条数；没开网络录制时省略。`eventCount` 不含它们。 */
  networkCount?: number;
  /** 被过滤掉的埋点 / 监控请求数。 */
  filteredCount?: number;
  /** 网络录制的整体状态。 */
  networkState?: NetworkCaptureState;
  /**
   * 完整网络记录（HAR）。只在侧边栏 → 后台之间携带：发送时后台把它写进会话工作目录，
   * 换成 `harPath`，不进发给模型的内容。
   */
  har?: { name: string; json: string };
  /** HAR 在会话工作目录下的相对路径（如 `recordings/recording-….har`），后台写入后设置。 */
  harPath?: string;
  /** HAR 写入失败（录到了网络数据，但模型拿不到完整记录）。 */
  harFailed?: boolean;
}

export type Attachment =
  | ImageAttachment
  | TextFileAttachment
  | ElementAttachment
  | QuoteAttachment
  | PageAttachment
  | RecordingAttachment;

/** MIME type for serialized recording JSON. Used for both the agent-prompt
 *  envelope and browser downloads of recording attachments. */
export const RECORDING_MIME = 'application/x-cebian-recording+json';

// ─── Size / type limits ───

export const MAX_IMAGE_SIZE = 5 * 1024 * 1024;      // 5 MB
export const MAX_TEXT_FILE_SIZE = 100 * 1024;         // 100 KB
/** Cap recording JSON to keep prompt budget reasonable (~80k tokens worst case). */
export const MAX_RECORDING_SIZE = 256 * 1024;         // 256 KB
export const MAX_ATTACHMENT_COUNT = 10;
/** 一段引用（#70）最多保留的字符数：整页全选也不至于把提示词撑爆。 */
export const MAX_QUOTE_CHARS = 20_000;
/** 目标页（#95）标题 / 网址进信封前的长度上限：正常页面远用不到，只为挡住超长标题撑爆消息。 */
const MAX_PAGE_TITLE_CHARS = 300;
const MAX_PAGE_URL_CHARS = 2000;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.tsv', '.log',
  '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs',
  '.py', '.java', '.c', '.cpp', '.h', '.hpp',
  '.go', '.rs', '.rb', '.php', '.sh', '.bash',
  '.sql', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.json', '.xml', '.html', '.htm', '.css', '.scss', '.less',
  '.env', '.gitignore', '.editorconfig',
]);

const IMAGE_MIME_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
]);

function getFileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function isTextFile(name: string): boolean {
  return TEXT_EXTENSIONS.has(getFileExtension(name));
}

function isImageFile(file: File): boolean {
  return IMAGE_MIME_TYPES.has(file.type);
}

// ─── File intake rules ───

export type FileIntakeKind = 'image' | 'text';

export type FileIntakeRejection =
  | { file: File; reason: 'no-image-model' }
  | { file: File; reason: 'too-large'; maxSize: number }
  | { file: File; reason: 'unsupported' };

export interface FileIntakePlan {
  /** 通过校验、且占到了名额的文件，保持传入顺序。 */
  accepted: Array<{ file: File; kind: FileIntakeKind }>;
  /** 类型 / 大小 / 模型能力不合格的文件（不占名额）。 */
  rejected: FileIntakeRejection[];
  /** 本身合格、但名额已满而没有加入的文件数。 */
  skipped: number;
}

/**
 * 判定一批文件（点击上传 / 粘贴 / 拖放共用）能加入哪些附件。纯规则，不读文件内容。
 * 按传入顺序逐个判定，只有合格的文件占名额——前面一个不支持的文件不会挤掉后面合格的。
 */
export function planFileIntake(
  files: readonly File[],
  { remaining, supportsImage }: { remaining: number; supportsImage: boolean },
): FileIntakePlan {
  const plan: FileIntakePlan = { accepted: [], rejected: [], skipped: 0 };
  for (const file of files) {
    let kind: FileIntakeKind;
    if (isImageFile(file)) {
      if (!supportsImage) {
        plan.rejected.push({ file, reason: 'no-image-model' });
        continue;
      }
      if (file.size > MAX_IMAGE_SIZE) {
        plan.rejected.push({ file, reason: 'too-large', maxSize: MAX_IMAGE_SIZE });
        continue;
      }
      kind = 'image';
    } else if (isTextFile(file.name)) {
      if (file.size > MAX_TEXT_FILE_SIZE) {
        plan.rejected.push({ file, reason: 'too-large', maxSize: MAX_TEXT_FILE_SIZE });
        continue;
      }
      kind = 'text';
    } else {
      plan.rejected.push({ file, reason: 'unsupported' });
      continue;
    }
    if (plan.accepted.length < remaining) plan.accepted.push({ file, kind });
    else plan.skipped++;
  }
  return plan;
}

// ─── Quote identity ───

/**
 * 同一来源的同一段文字算同一条引用，输入框里只留一份。来源 = 网页地址（#70）+ 是否引自对话
 * （#103）：对话里引用的一句话与网页上恰好相同的一句话是两条不同的引用。
 */
export function isSameQuote(a: Attachment, b: Attachment): boolean {
  return (
    a.type === 'quote' &&
    b.type === 'quote' &&
    a.text === b.text &&
    a.sourceUrl === b.sourceUrl &&
    a.origin === b.origin
  );
}

// ─── Build LLM-ready content from attachments ───

/**
 * 清洗目标页（#95）的标题 / 网址：先剥掉伪造的信封标签（含 target-page 本身），再把换行等空白
 * 压成一个空格，截到上限。之后照常按属性转义——转义只防结构被打断，剥标签防的是模型被「看起来
 * 像信封」的文字骗到（见 prompt-envelope.ts）。
 */
function cleanPageField(s: string, maxChars: number): string {
  return stripEnvelopeTags(s).replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

/**
 * 附件块里的结构标签：各条记录自己的标签，加上外层信封标签。文件正文原样拼进块里（不整体转义，
 * 模型要读原文），其中这些标签的 `<` 改成 `&lt;`：正文闭合不了自己，也插不进一条看起来与真记录
 * 同级的 `<target-page>` / `<quote>` 等。其余附件的网页文字都已整体转义，不需要这一步。
 */
const STRUCTURAL_TAG_RE = new RegExp(
  `<(\\/?(?:${['attached-file', 'selected-element', 'quote', 'recording', ...ENVELOPE_TAGS].join('|')}))(?=[\\s/>])`,
  'gi',
);

function neutralizeStructuralTags(s: string): string {
  return s.replace(STRUCTURAL_TAG_RE, '&lt;$1');
}

/**
 * 把元素 / 文件 / 引用 / 目标页 / 录制附件拼成 `<attachments>` 块，各条记录之间空一行；一条都
 * 没有时返回空串（图片走单独的多模态 content 块）。
 */
export function buildTextPrefix(attachments: Attachment[]): string {
  const blocks: string[] = [];

  // 引用、目标页依次排在最前：它们的内容都转义过，前面没有任何未转义的内容，显示时从块首连续
  // 读这几条即可，后面的文件正文写什么都影响不到（见 message-helpers 的 extractLeadingRecords）
  const ordered = [
    ...attachments.filter((a) => a.type === 'quote'),
    ...attachments.filter((a) => a.type === 'page'),
    ...attachments.filter((a) => a.type !== 'quote' && a.type !== 'page'),
  ];

  for (const a of ordered) {
    if (a.type === 'element') {
      const attrs = Object.entries(a.attributes)
        .map(([k, v]) => `${k}="${escapeXml(v, { forAttribute: true })}"`)
        .join(' ');

      const lines = [
        `<selected-element selector="${escapeXml(a.selector, { forAttribute: true })}"${a.frameId ? ` frame-id="${a.frameId}" frame-url="${escapeXml(a.frameUrl ?? '', { forAttribute: true })}"` : ''}>`,
        // path（含页面给的 id）与 text 来自网页：转义后伪造不出 </selected-element> 等结构标签
        `  path: ${escapeXml(a.path)}`,
        `  tag: ${a.tagName}`,
        `  attributes: ${attrs || '(none)'}`,
      ];
      if (a.textContent) lines.push(`  text: ${escapeXml(a.textContent)}`);
      if (a.rect) lines.push(`  rect: ${a.rect.x},${a.rect.y} ${a.rect.width}×${a.rect.height}`);
      lines.push('</selected-element>');
      blocks.push(lines.join('\n'));
    }

    if (a.type === 'file') {
      blocks.push(
        `<attached-file name="${escapeXml(a.name, { forAttribute: true })}" type="${escapeXml(a.mimeType, { forAttribute: true })}">\n${neutralizeStructuralTags(a.content)}\n</attached-file>`,
      );
    }

    if (a.type === 'quote') {
      const attrs: Array<[string, string]> = [];
      if (a.origin === 'conversation') attrs.push(['origin', 'conversation']);
      if (a.sourceUrl) attrs.push(['source-url', a.sourceUrl]);
      if (a.sourceTitle) attrs.push(['source-title', a.sourceTitle]);
      const attrText = attrs.map(([k, v]) => ` ${k}="${escapeXml(v, { forAttribute: true })}"`).join('');
      // 正文可能来自网页（对话内引用的也可能是模型转述的网页文字）：按元素文本转义，伪造不出
      // </quote> / </attachments> 闭合标签
      blocks.push(`<quote${attrText}>\n${escapeXml(a.text)}\n</quote>`);
    }

    if (a.type === 'page') {
      const attrs: Array<[string, string]> = [
        ['tab-id', String(Math.trunc(a.tabId))],
        ['title', cleanPageField(a.title, MAX_PAGE_TITLE_CHARS)],
        ['url', cleanPageField(a.url, MAX_PAGE_URL_CHARS)],
      ];
      blocks.push(`<target-page${attrs.map(([k, v]) => ` ${k}="${escapeXml(v, { forAttribute: true })}"`).join('')} />`);
    }

    if (a.type === 'recording') {
      const attrs: Array<[string, string]> = [
        ['name', a.name],
        ['mime', RECORDING_MIME],
        ['event-count', String(a.eventCount)],
        ['duration-ms', String(a.durationMs)],
      ];
      if (a.truncatedAttachment) attrs.push(['truncated', 'true']);
      if (a.networkCount != null) attrs.push(['network-count', String(a.networkCount)]);
      if (a.filteredCount) attrs.push(['filtered-count', String(a.filteredCount)]);
      if (a.networkState && a.networkState !== 'active') attrs.push(['network-state', a.networkState]);
      if (a.harPath) attrs.push(['har', a.harPath]);
      if (a.harFailed) attrs.push(['har-failed', 'true']);
      const attrText = attrs.map(([k, v]) => `${k}="${escapeXml(v, { forAttribute: true })}"`).join(' ');
      // Element-text-escape the JSON body so arbitrary recorded text
      // (containing `<`, `>`, or `&`) can't break the surrounding XML or
      // the non-greedy <attachments>...</attachments> regex used for
      // parsing. Body is plain readable JSON for the agent (no base64).
      blocks.push(`<recording ${attrText}>\n${escapeXml(a.json)}\n</recording>`);
    }
  }

  if (blocks.length === 0) return '';

  // When the message carries at least one <recording>, prepend a schema
  // comment so the agent can interpret the JSON body without guessing
  // field meanings. Only inject when relevant to avoid spending tokens
  // on messages that don't need it.
  const hasRecording = attachments.some((a) => a.type === 'recording');
  const body = hasRecording
    ? `${RECORDING_SCHEMA_COMMENT}\n${blocks.join('\n\n')}`
    : blocks.join('\n\n');
  return `<attachments>\n${body}\n</attachments>`;
}

/**
 * Extract ImageContent array from attachments for multi-modal prompt.
 */
export function extractImages(attachments: Attachment[]): ImageContent[] {
  return attachments
    .filter((a): a is ImageAttachment => a.type === 'image')
    .map(a => ({ type: 'image' as const, data: a.data, mimeType: a.mimeType }));
}

export type { PageAttachment, QuoteAttachment };
