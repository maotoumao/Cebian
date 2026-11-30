import { useState } from 'react';
import { X } from 'lucide-react';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** 来源网址的主机名，用作没有标题时的来源文字；解析不了就不显示。 */
function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

interface QuoteBlockProps {
  text: string;
  sourceUrl?: string;
  sourceTitle?: string;
  /** 传了才显示删除按钮：输入框里的引用能删，已发送消息里的不能。 */
  onRemove?: () => void;
  removeDisabled?: boolean;
  className?: string;
}

/**
 * 一段从网页引用的文字（#70）：左侧竖线 + 默认最多三行正文 + 来源。输入框与已发送的消息共用；
 * 点击（或聚焦后按 Enter / 空格）展开 / 收起全文。
 */
export function QuoteBlock({ text, sourceUrl, sourceTitle, onRemove, removeDisabled, className }: QuoteBlockProps) {
  const source = sourceTitle || hostOf(sourceUrl);
  const [expanded, setExpanded] = useState(false);
  const toggle = () => setExpanded((v) => !v);
  // 在引用里拖选文字（想复制）松手时也会触发 click，这时不切换
  const onClick = () => {
    if (window.getSelection()?.toString()) return;
    toggle();
  };
  return (
    <figure
      aria-label={t('chat.attachments.quote')}
      className={cn(
        'relative border-l-2 border-primary/40 bg-muted/40 rounded-r-md pl-2.5 py-1.5 text-xs text-muted-foreground',
        onRemove ? 'pr-6' : 'pr-2.5',
        className,
      )}
    >
      {/*
        * 删除按钮绝对定位在右上角；放在最前，让 figcaption 留在 figure 末尾
        */}
      {onRemove && (
        <button
          type="button"
          className="absolute top-1 right-1 opacity-60 hover:opacity-100 p-0.5 rounded-sm hover:bg-foreground/10 cursor-pointer disabled:cursor-not-allowed"
          aria-label={t('chat.attachments.removeQuote')}
          title={t('chat.attachments.removeQuote')}
          disabled={removeDisabled}
          onClick={onRemove}
        >
          <X className="size-3" />
        </button>
      )}
      <blockquote
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        className={cn(
          'whitespace-pre-wrap break-words cursor-pointer rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring',
          !expanded && 'line-clamp-3',
        )}
        onClick={onClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        }}
      >
        {text}
      </blockquote>
      {source && (
        <figcaption className="mt-0.5 truncate text-[0.65rem] opacity-70" title={sourceUrl}>
          {source}
        </figcaption>
      )}
    </figure>
  );
}
