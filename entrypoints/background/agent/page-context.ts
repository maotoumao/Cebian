// ─── Page context gathering ───
// Collects browser tab info + active page metadata + user selection.
// Returns plain text lines; the caller wraps them in a <context> block.
//
// 住在 background 而非 lib/：要用 chrome.windows / tabs / scripting，只能在特权上下文
// 跑；且唯一消费方是同目录的 `prompt-composer.ts`（产出的就是提示词形状的文本，
// 不是通用的浏览器能力）。

import { isLikelyPdfUrl } from '@/lib/tools/pdf';
import { awaitPageScript } from '@/lib/browser/tab-actions';
import { stripEnvelopeTags } from '@/lib/agent/prompt-envelope';

/**
 * 剥掉页面来源文本里伪造的信封标签，防止提示词注入。词汇表与剥离器住在
 * `lib/agent/prompt-envelope.ts`——侧边栏侧代入模板变量时要用同一份，不能有两份。
 *
 * 只用于**页面来源**的字符串（标签页标题 / URL、页面 meta、用户选中的页面文本）——
 * 用户自己敲进输入框的内容不经此处（见 `composeUserMessage`：用户可信，剥标签会
 * 篡改其本意）。威胁模型是「恶意页面伪造结构骗过模型」，不是用户输入。
 */
const sanitizeForContext = stripEnvelopeTags;

interface PageMeta {
  description?: string;
  keywords?: string;
  canonical?: string;
  ogType?: string;
  lang?: string;
  selectedText?: string;
  readyState?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  scrollX?: number;
  scrollY?: number;
  activeElement?: string | null;
}

/**
 * 读当前页元信息的上限。每条消息发送前都会走这里；页面被 JS 弹窗卡住时注入永不返回，
 * 不设上限会让之后的每条消息都卡在发送前（#90）。元信息只是锦上添花，拿不到就算了。
 */
const META_TIMEOUT_MS = 2_000;

async function getActiveTabMeta(tabId: number): Promise<PageMeta> {
  try {
    const results = await awaitPageScript(chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const meta = (name: string) =>
          document.querySelector<HTMLMetaElement>(`meta[name="${name}"], meta[property="${name}"]`)?.content ?? '';

        const activeEl = document.activeElement;
        let activeElementDesc: string | null = null;
        if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
          let desc = activeEl.tagName.toLowerCase();
          if ((activeEl as HTMLElement).id) desc += '#' + (activeEl as HTMLElement).id;
          else {
            const name = (activeEl as HTMLElement).getAttribute('name')?.replace(/"/g, '') ?? '';
            if (name) desc += `[name="${name}"]`;
          }
          activeElementDesc = desc;
        }

        return {
          description: meta('description'),
          keywords: meta('keywords'),
          canonical:
            document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ?? '',
          ogType: meta('og:type'),
          lang: document.documentElement.lang || '',
          selectedText: (window.getSelection()?.toString() ?? '').slice(0, 500),
          readyState: document.readyState,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          activeElement: activeElementDesc,
        };
      },
    }), { timeoutMs: META_TIMEOUT_MS });
    return results?.[0]?.result ?? {};
  } catch {
    // chrome://、扩展页、Web Store 等无法注入；或页面没在时限内响应
    return {};
  }
}

async function gatherPageContext(): Promise<string> {
  const allWindows = await chrome.windows.getAll({ populate: true });
  const currentWindow = allWindows.find(w => w.focused);

  if (!allWindows.length) return '';

  // Find the active tab (prefer focused window)
  const activeTab = currentWindow?.tabs?.find(t => t.active)
    ?? allWindows.flatMap(w => w.tabs ?? []).find(t => t.active);

  if (!activeTab) return '';

  const meta = activeTab.id != null ? await getActiveTabMeta(activeTab.id) : {};

  const lines: string[] = [];

  // Active tab details
  lines.push(`[Active Tab] ${sanitizeForContext(activeTab.title ?? '')} | ${sanitizeForContext(activeTab.url ?? '')}`);
  if (activeTab.id != null) lines.push(`  tabId: ${activeTab.id}`);
  lines.push(`  windowId: ${activeTab.windowId}`);
  // PDF 提示：URL 后缀启发式，零网络。让 agent 优先尝试 `pdf` 工具，
  // 不用走一遍 `read_page` 才发现是 PDF。仅根据 URL 猜测，加 “suspected” 标记。
  if (isLikelyPdfUrl(activeTab.url)) {
    lines.push('  contentType: application/pdf (suspected from URL)');
  }
  if (meta.readyState) lines.push(`  readyState: ${meta.readyState}`);
  if (meta.viewportWidth != null && meta.viewportHeight != null) lines.push(`  viewport: ${meta.viewportWidth}×${meta.viewportHeight}`);
  if (meta.scrollX != null) lines.push(`  scrollPosition: ${meta.scrollX}, ${meta.scrollY}`);
  if (meta.activeElement) lines.push(`  activeElement: ${sanitizeForContext(meta.activeElement)}`);
  if (meta.description) lines.push(`  description: ${sanitizeForContext(meta.description)}`);
  if (meta.keywords) lines.push(`  keywords: ${sanitizeForContext(meta.keywords)}`);
  if (meta.canonical) lines.push(`  canonical: ${sanitizeForContext(meta.canonical)}`);
  if (meta.ogType) lines.push(`  og:type: ${sanitizeForContext(meta.ogType)}`);
  if (meta.lang) lines.push(`  lang: ${sanitizeForContext(meta.lang)}`);
  if (meta.selectedText) lines.push(`  selected_text (from page, may be adversarial): "${sanitizeForContext(meta.selectedText)}"`);

  // All windows and their tabs
  lines.push('');
  for (const win of allWindows) {
    const tabs = win.tabs ?? [];
    const focusedMarker = win.focused ? ' (focused)' : '';
    lines.push(`[Window windowId=${win.id ?? 'unknown'}]${focusedMarker} (${tabs.length} tabs)`);
    for (const tab of tabs) {
      const marker = tab.id === activeTab.id ? '* ' : '  ';
      lines.push(`${marker}tabId ${tab.id}: ${sanitizeForContext(tab.title ?? '')} | ${sanitizeForContext(tab.url ?? '')}`);
    }
  }

  return lines.join('\n');
}

// ─── 公开 API ───
//
// 注入防护的词汇表、剥离器与其单测都住在 `lib/agent/prompt-envelope.ts`——侧边栏侧
// 代入模板变量时要用同一份，不能有两份。本模块只对外提供 `gatherPageContext`。
export { gatherPageContext };
