// 历史面板的搜索结果（issue #101）：有查询词时替换会话列表。按会话分组，每组是会话标题 +
// 最后活动时间，下面最多 3 条命中片段，命中词用 <mark> 包起来（纯文本节点拼接，不用
// innerHTML）。键盘操作由 HistoryPanel 的搜索框驱动（combobox + listbox 模式）：焦点留在
// 输入框，`activeIndex` 指向当前选中的那条命中。

import type { ReactNode } from 'react';
import { Bot, SearchX, User } from 'lucide-react';
import type { SearchHit } from '@/lib/agent/session-search';
import type { SessionSearchResult, SessionSearchStatus } from '@/hooks/useSessionSearch';
import { t } from '@/lib/i18n';

/** 搜索结果里的一条命中，按渲染顺序拍平（键盘上下选择用）。 */
interface FlatHit {
  sessionId: string;
  hit: SearchHit;
}

/** 把分组结果拍平成命中序列，下标即键盘选择用的 activeIndex。 */
function flattenHits(results: readonly SessionSearchResult[]): FlatHit[] {
  return results.flatMap((r) => r.hits.map((hit) => ({ sessionId: r.session.id, hit })));
}

/** 第 index 条命中的 DOM id（供 aria-activedescendant 引用）。 */
function hitOptionId(listId: string, index: number): string {
  return `${listId}-hit-${index}`;
}

interface HistorySearchResultsProps {
  /** listbox 的 DOM id（搜索框的 aria-controls 指向它）。 */
  listId: string;
  status: SessionSearchStatus;
  /** 这批结果对应的查询词（空结果提示里回显）。 */
  query: string;
  results: SessionSearchResult[];
  limited: boolean;
  maxSessions: number;
  activeIndex: number;
  formatTime: (timestamp: number) => string;
  onOpenHit: (sessionId: string, hit: SearchHit) => void;
  onActiveIndexChange: (index: number) => void;
}

function HistorySearchResults({
  listId,
  status,
  query,
  results,
  limited,
  maxSessions,
  activeIndex,
  formatTime,
  onOpenHit,
  onActiveIndexChange,
}: HistorySearchResultsProps) {
  // listbox 在有查询词时始终存在（搜索框的 aria-controls 指向它），里面只放 group / option；
  // 搜索中 / 出错 / 空结果 / 数量上限这些说明都放在 listbox 外的状态区
  let index = 0;
  const listbox = (
    <div id={listId} role="listbox" aria-label={t('common.historySearch.results')} className="flex flex-col gap-3">
      {results.map(({ session, hits, total }) => {
        const moreId = `${listId}-more-${session.id}`;
        const more = total > hits.length;
        return (
          <div
            key={session.id}
            role="group"
            aria-label={session.title}
            aria-describedby={more ? moreId : undefined}
            className="flex flex-col gap-0.5"
          >
            <div
              // 组名已由 aria-label 提供，标题行只给视觉用
              aria-hidden
              className="flex items-baseline gap-2 px-3 min-w-0"
            >
              <span className="text-sm font-medium truncate min-w-0">{session.title}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatTime(session.updatedAt)}</span>
            </div>
            {hits.map((hit) => {
              const i = index++;
              const active = i === activeIndex;
              const roleLabel = hit.role === 'user'
                ? t('common.historySearch.userMessage')
                : t('common.historySearch.assistantMessage');
              const RoleIcon = hit.role === 'user' ? User : Bot;
              return (
                <div
                  key={hit.entryId ?? i}
                  id={hitOptionId(listId, i)}
                  role="option"
                  aria-selected={active}
                  className={`flex items-start gap-2 rounded-lg px-3 py-1.5 text-xs leading-relaxed cursor-pointer transition-colors ${
                    active ? 'bg-muted' : 'hover:bg-muted/50'
                  }`}
                  onMouseMove={() => { if (!active) onActiveIndexChange(i); }}
                  // 不抢输入框焦点：键盘用户的焦点始终留在搜索框里
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onOpenHit(session.id, hit)}
                >
                  <RoleIcon role="img" aria-label={roleLabel} className="size-3.5 mt-0.5 shrink-0 text-muted-foreground">
                    <title>{roleLabel}</title>
                  </RoleIcon>
                  <span className="min-w-0 break-words text-muted-foreground">
                    {hit.snippet.before}
                    <mark className="rounded-sm bg-yellow-200 px-0.5 text-foreground dark:bg-yellow-500/40">
                      {hit.snippet.match}
                    </mark>
                    {hit.snippet.after}
                  </span>
                </div>
              );
            })}
            {more && (
              // 经组的 aria-describedby 读出；listbox 的子树里不放非 option 的可读内容
              <div id={moreId} aria-hidden className="pr-3 pl-8.5 text-xs text-muted-foreground">
                {t('common.historySearch.moreMatches', total - hits.length)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  let notice: ReactNode = null;
  if (status === 'error') {
    notice = (
      <div role="alert" className="text-center text-sm text-destructive py-12">
        {t('common.historySearch.failed')}
      </div>
    );
  } else if (results.length === 0 && status === 'done') {
    notice = (
      <div role="status" className="flex flex-col items-center gap-2 py-16 text-center">
        <SearchX aria-hidden className="size-8 text-muted-foreground" />
        <p className="text-sm text-muted-foreground break-all">{t('common.historySearch.noResults', [query])}</p>
      </div>
    );
  } else if (status !== 'done') {
    notice = (
      <div role="status" className={`text-center text-muted-foreground ${results.length === 0 ? 'text-sm py-12' : 'text-xs py-2'}`}>
        {t('common.historySearch.searching')}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {listbox}
      {notice}
      {limited && status !== 'error' && (
        <div className="text-center text-xs text-muted-foreground py-2">
          {t('common.historySearch.limited', [maxSessions])}
        </div>
      )}
    </div>
  );
}

// ─── Public API ───

export { flattenHits, hitOptionId, HistorySearchResults };
