import { createContext, type MouseEvent, type ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { describeTextFragment, type TextFragmentLink } from '@/lib/browser/text-fragment';
import { t } from '@/lib/i18n';

/**
 * 网页原文引用（#109）的点击处理。只有聊天消息渲染场景提供它（MarkdownRenderer 的
 * `onCitationClick`）；未提供时（如 VFS 预览）`#:~:text=` 链接按普通链接渲染、点击走浏览器默认行为。
 */
const CitationContext = createContext<((url: string) => void) | null>(null);

/** 带修饰键或非左键的点击保留浏览器默认行为（新标签页 / 新窗口打开等）。 */
function isPlainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
}

/** 链接文字拼成纯文本；含元素（加粗、图片等）时取不到，按非编号处理。 */
function plainText(node: ReactNode): string | null {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    let out = '';
    for (const child of node) {
      const text = plainText(child);
      if (text === null) return null;
      out += text;
    }
    return out;
  }
  return null;
}

/** 引用编号：`1` 或 `[1]` 这样的 1–3 位数字，返回数字本身；其余返回 null。 */
function citationNumber(children: ReactNode): string | null {
  return plainText(children)?.trim().match(/^\[?(\d{1,3})\]?$/)?.[1] ?? null;
}

/**
 * 网页原文引用链接。链接文字是编号（模型按规则写的 `[n](…)`）时渲染成上标小圆标；其它文字
 *（如把标题写成引用链接）保持普通链接样式。两种都用 Tooltip 显示目标网站与解码后的原文——
 * 引用链接出自模型、可能受网页内容的提示注入影响，显示域名让用户看清会跳到哪里。
 * href 保留原值，所以复制链接 / 修饰键点击仍是浏览器原生的 Text Fragment 跳转；普通左键点击交给 `onOpen`。
 */
function CitationLink({
  href,
  link,
  onOpen,
  children,
}: {
  href: string;
  link: TextFragmentLink;
  onOpen: (url: string) => void;
  children?: ReactNode;
}) {
  const quote = describeTextFragment(link);
  const number = citationNumber(children);
  const onClick = (e: MouseEvent) => {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    onOpen(href);
  };
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {number !== null ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            data-citation=""
            data-citation-badge=""
            aria-label={t('chat.message.citation', [quote, link.hostname])}
            onClick={onClick}
            className="relative -top-[0.45em] mx-0.5 inline-flex h-[1.35em] min-w-[1.35em] items-center justify-center rounded-full bg-muted px-[0.35em] align-baseline text-[0.7em] font-medium leading-none text-muted-foreground no-underline transition-colors hover:bg-primary hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {number}
          </a>
        ) : (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            data-citation=""
            onClick={onClick}
            className="text-info underline underline-offset-2 hover:text-info/80"
          >
            {children}
          </a>
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-72 text-left">
        <span className="block opacity-70">{link.hostname}</span>
        <span className="block whitespace-pre-line">{quote}</span>
      </TooltipContent>
    </Tooltip>
  );
}

export { CitationContext, CitationLink };
