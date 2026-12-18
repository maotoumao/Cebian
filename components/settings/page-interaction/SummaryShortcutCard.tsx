import { useEffect, useId, useState } from 'react';
import { browser } from 'wxt/browser';
import { toast } from 'sonner';
import { Keyboard } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useOptimisticStorageItem } from '@/hooks/useOptimisticStorageItem';
import {
  pageInteractionSettings,
  resolvePageInteractionSettings,
  type PageInteractionSettings,
} from '@/lib/persistence/storage';
import { SUMMARIZE_PAGE_COMMAND, resolveSummaryPrompt } from '@/lib/page-actions/quick-prompt';
import { t } from '@/lib/i18n';

/** 提示词长度上限：与对话设置里的自定义指令同一量级，足够写清要求。 */
const MAX_PROMPT_CHARS = 2000;

/** Chrome 的扩展快捷键管理页。Firefox 没有可由扩展打开的等价页面，那边不显示按钮。 */
const SHORTCUTS_URL = 'chrome://extensions/shortcuts';

const normalizeSettings = (raw: unknown): PageInteractionSettings =>
  resolvePageInteractionSettings(raw as Partial<PageInteractionSettings> | undefined);

/**
 * 读「总结当前页」命令当前绑定的按键（空串 = 未绑定 / 被用户清除）。用户可能刚在快捷键页改过，
 * 所以页面重新可见时再读一次。
 */
function useSummarizeShortcut(): string | null {
  const [shortcut, setShortcut] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const read = () => {
      void browser.commands
        .getAll()
        .then((commands) => {
          if (!active) return;
          setShortcut(commands.find((c) => c.name === SUMMARIZE_PAGE_COMMAND)?.shortcut ?? '');
        })
        .catch(() => {
          if (active) setShortcut('');
        });
    };
    read();
    const onVisible = () => {
      if (document.visibilityState === 'visible') read();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', read);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', read);
    };
  }, []);
  return shortcut;
}

/**
 * 页面交互设置里的「总结页面快捷键」卡片（#95）：显示当前绑定、跳到浏览器的快捷键页改绑，
 * 以及编辑发出的提示词。提示词即改即存，经乐观覆盖层读写（输入不丢字、光标不跳，且只改
 * 这一个字段，不会把同一份设置里刚被别处改过的开关整表覆盖回去）。
 */
function SummaryShortcutCard() {
  const promptId = useId();
  const promptHintId = useId();
  const shortcut = useSummarizeShortcut();
  const [settings, updateSettings] = useOptimisticStorageItem(
    pageInteractionSettings,
    normalizeSettings,
    (err) => {
      console.warn('[page-summary] save prompt failed:', err);
      toast.error(t('errors.summaryPromptSaveFailed'));
    },
  );

  const setPrompt = (value: string) => {
    // 清空即回落默认提示词（undefined 写进 storage 时字段被省略）
    updateSettings((s) => ({ ...s, summaryPrompt: value || undefined }), 'summaryPrompt');
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label className="text-sm">{t('settings.pageInteraction.shortcut.title')}</Label>
        <p className="text-xs text-muted-foreground">{t('settings.pageInteraction.shortcut.hint')}</p>
      </div>

      <div className="flex items-center justify-between gap-3 pl-1">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="text-muted-foreground">{t('settings.pageInteraction.shortcut.binding')}</span>
          {shortcut === null ? null : shortcut ? (
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px]">
              {shortcut}
            </kbd>
          ) : (
            <span className="text-muted-foreground">{t('settings.pageInteraction.shortcut.unset')}</span>
          )}
        </div>
        {!import.meta.env.FIREFOX && (
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void browser.tabs.create({ url: SHORTCUTS_URL })}
          >
            <Keyboard className="size-3.5" />
            {t('settings.pageInteraction.shortcut.change')}
          </Button>
        )}
      </div>

      <div className="space-y-1.5 pl-1">
        <Label htmlFor={promptId} className="text-xs font-normal text-muted-foreground">
          {t('settings.pageInteraction.shortcut.prompt')}
        </Label>
        <Textarea
          id={promptId}
          aria-describedby={promptHintId}
          value={settings?.summaryPrompt ?? ''}
          onChange={(e) => setPrompt(e.target.value)}
          // 加载完成前不开放编辑：拿缺省值改会把整份设置回写成默认
          disabled={settings === undefined}
          placeholder={resolveSummaryPrompt(undefined)}
          rows={3}
          maxLength={MAX_PROMPT_CHARS}
          className="text-xs"
        />
        <p id={promptHintId} className="text-xs text-muted-foreground">
          {t('settings.pageInteraction.shortcut.promptHint')}
        </p>
      </div>
    </div>
  );
}

export { SummaryShortcutCard };
