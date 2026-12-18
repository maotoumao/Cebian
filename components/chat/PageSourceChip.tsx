import { Globe } from 'lucide-react';
import { browser } from 'wxt/browser';
import { Badge } from '@/components/ui/badge';
import { t } from '@/lib/i18n';
import { hostnameOf } from '@/lib/utils';

/** 只在打开新标签页兜底时放行的协议：别的（chrome:// 等）扩展页打不开或不该打开。 */
function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** 两个网址是不是同一个页面（只比 origin + pathname，忽略查询串和锚点的变化）。 */
function isSamePage(a: string | undefined, b: string): boolean {
  if (!a) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return a === b;
  }
}

/**
 * 切到那个标签页；它已关闭、已跳到别的页面，或 id 已被别的标签页占用（浏览器重启后 tabId 会
 * 重新分配）时，网页地址就在新标签页里重新打开。
 */
async function goToPage(tabId: number, url: string): Promise<void> {
  try {
    const tab = await browser.tabs.get(tabId);
    if (isSamePage(tab.url, url)) {
      await browser.tabs.update(tabId, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return;
    }
  } catch {
    // 标签页已不存在：走下面的兜底
  }
  if (!isWebUrl(url)) return;
  try {
    await browser.tabs.create({ url });
  } catch (err) {
    console.warn('[page-source-chip] open page failed:', err);
  }
}

interface PageSourceChipProps {
  tabId: number;
  url: string;
  title: string;
}

/**
 * 「总结当前页」（#95）消息上的来源标签：页面标题 + 域名，点击切到（或重新打开）那个页面。
 * 与文件 / 元素附件同一排、同一套 Badge 样式。
 */
export function PageSourceChip({ tabId, url, title }: PageSourceChipProps) {
  const host = hostnameOf(url);
  const label = title || host || url;
  return (
    <Badge
      asChild
      variant="outline"
      className="shrink-0 text-[0.65rem] gap-1 h-5 rounded pl-1 pr-1 text-sky-400 border-sky-400/20 bg-sky-400/5 hover:bg-sky-400/10"
    >
      <button
        type="button"
        className="cursor-pointer max-w-64"
        title={url}
        aria-label={t('chat.attachments.goToPage', [label])}
        onClick={() => void goToPage(tabId, url)}
      >
        <Globe className="size-2.5 shrink-0" />
        <span className="truncate">{label}</span>
        {title && host && <span className="shrink-0 opacity-70">· {host}</span>}
      </button>
    </Badge>
  );
}
