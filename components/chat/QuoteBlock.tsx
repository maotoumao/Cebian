import { useState } from 'react';
import { X } from 'lucide-react';
import { t } from '@/lib/i18n';
import { cn, hostnameOf } from '@/lib/utils';
import type { QuoteAttachment } from '@/lib/agent/attachments';

interface QuoteBlockProps {
  text: string;
  sourceUrl?: string;
  sourceTitle?: string;
  /** `conversation` = 引自当前对话（#103），说明行显示「来自对话」；省略 = 引自网页。 */
  origin?: QuoteAttachment['origin'];
  /** 传了才显示删除按钮：输入框里的引用能删，已发送消息里的不能。 */
  onRemove?: () => void;
  removeDisabled?: boolean;
  className?: string;
}

/**
 * 一段引用的文字（网页 #70 / 对话内 #103）：左侧竖线 + 默认最多三行正文 + 来源说明行。输入框与
 * 已发送的消息共用；点击（或聚焦后按 Enter / 空格）展开 / 收起全文。
 */
export function QuoteBlock({ text, sourceUrl, sourceTitle, origin, onRemove, removeDisabled, className }: QuoteBlockProps) {
  const source = origin === 'conversation' ? t('chat.attachments.fromConversation') : sourceTitle || hostnameOf(sourceUrl);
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
