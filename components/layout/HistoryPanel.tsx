import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Archive, ArchiveRestore, ArrowLeft, MessageSquare, Pin, PinOff, Search, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { type SessionMeta } from '@/lib/ipc/protocol';
import type { SessionPlacement } from '@/lib/persistence/db';
import { useSessionList } from '@/hooks/useSessionList';
import { SEARCH_MAX_SESSIONS, useSessionSearch } from '@/hooks/useSessionSearch';
import { clearSearchHighlight, type MessageFocus } from '@/hooks/useMessageFocus';
import type { SearchHit } from '@/lib/agent/session-search';
import { COLLAPSED_BUCKETS, groupSessions } from '@/components/layout/history-grouping';
import { rangeBetween, visibleOrder } from '@/components/layout/history-selection';
import { HistorySessionRow } from '@/components/layout/HistorySessionRow';
import { flattenHits, hitOptionId, HistorySearchResults } from '@/components/layout/HistorySearchResults';
import { toast } from 'sonner';
import { showConfirm } from '@/lib/ui/dialog';
import { t } from '@/lib/i18n';

interface HistoryPanelProps {
  open: boolean;
  onClose: () => void;
  /** 打开会话；从搜索结果打开时带上要定位的消息（issue #101）。 */
  onSelectSession: (sessionId: string, focus?: MessageFocus) => void;
  onDeleteSession?: (sessionId: string) => void;
}

/** 把 `el` 滚进它所在 ScrollArea 视口的可见范围（只动这个视口，不用 scrollIntoView——
 *  它会连带滚动外层容器，#91）。 */
function scrollIntoViewport(el: HTMLElement): void {
  const viewport = el.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!viewport) return;
  const vr = viewport.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  if (er.top < vr.top) viewport.scrollTop -= vr.top - er.top;
  else if (er.bottom > vr.bottom) viewport.scrollTop += er.bottom - vr.bottom;
}

function formatRelativeTime(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return t('common.time.justNow');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('common.time.minutesAgo', [minutes]);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('common.time.hoursAgo', [hours]);
  const days = Math.floor(hours / 24);
  if (days < 30) return t('common.time.daysAgo', [days]);
  const months = Math.floor(days / 30);
  if (months < 12) return t('common.time.monthsAgo', [months]);
  return t('common.time.yearsAgo', [Math.floor(months / 12)]);
}

export function HistoryPanel({ open, onClose, onSelectSession, onDeleteSession }: HistoryPanelProps) {
  // 列表 + 删除 + 置顶/归档都走 useSessionList 持有的那一条长连接端口。列表带着后台才
  // 知道的 `isRunning`（DB 不知道哪些 agent 正在流式），所以不能直接读库。
  const { sessions, loading, remove, setPlacement, rename } = useSessionList(open);

  // 跨会话关键词搜索（issue #101）：有查询词时结果替换整个列表。面板关上再打开时保留查询词，
  // 方便从同一批结果里接着点下一处。
  const [query, setQuery] = useState('');
  const searching = query.trim() !== '';
  const search = useSessionSearch(sessions, query);
  const flatHits = useMemo(() => flattenHits(search.results), [search.results]);
  const [activeHit, setActiveHit] = useState(0);
  const resultsId = useId();
  // 换了查询词：回到第一条，并清掉聊天区里上一次跳转留下的命中高亮
  useEffect(() => {
    setActiveHit(0);
    if (search.query) clearSearchHighlight();
  }, [search.query]);
  // 结果变少时夹紧
  useEffect(() => {
    setActiveHit((i) => Math.min(i, Math.max(0, flatHits.length - 1)));
  }, [flatHits.length]);
  useEffect(() => {
    if (!searching) return;
    const el = document.getElementById(hitOptionId(resultsId, activeHit));
    if (el) scrollIntoViewport(el);
  }, [activeHit, resultsId, searching]);

  const openHit = (sessionId: string, hit: SearchHit) => {
    onSelectSession(sessionId, hit.entryId ? { entryId: hit.entryId, query: search.query } : undefined);
  };

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // IME 组词中的方向键 / Enter 属于输入法
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      if (!query) return;
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
      return;
    }
    if (!searching || flatHits.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveHit((i) => Math.min(i + 1, flatHits.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveHit((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // 防抖窗口里显示的还是上一个查询词的结果，不能拿它当这次输入的答案
      if (query.trim() !== search.query) return;
      const target = flatHits[activeHit] ?? flatHits[0];
      openHit(target.sessionId, target.hit);
    }
  };

  // 分组边界只随列表变化重算（`Date.now()` 不进依赖）；每行的相对时间则在每次渲染时
  // 现算，免得面板长时间开着而时间文案冻在最后一次列表更新的时刻。
  const groups = useMemo(() => groupSessions(sessions, Date.now()), [sessions]);

  // Accordion 必须是受控的：本面板从不卸载（App 里始终挂着，只靠 translate 滑进滑出），
  // 非受控的 defaultValue 只在首次挂载时读一次，此后新冒出来的分组（第一次置顶、某个
  // 时间段重新有会话）会渲染成折叠态，与「默认展开」的意图相反。
  //
  // 规则：只对「第一次出现」的分组做默认展开，此后交给用户——已展开 / 已折叠的分组不会
  // 因为列表刷新被强行改回去。分组整个消失时连同它的记忆一起丢掉：它再出现时是一个全新
  // 的分组，重新走默认规则（否则用户曾展开过「已归档」，清空再归档一条新的，它会自动
  // 展开，而归档的本意恰恰是「从眼前拿走」）。
  const [openBuckets, setOpenBuckets] = useState<string[]>([]);
  const seenBucketsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const present = groups.map((g) => g.bucket);
    const presentSet = new Set<string>(present);
    const fresh = present.filter((b) => !seenBucketsRef.current.has(b));
    seenBucketsRef.current = presentSet;
    setOpenBuckets((prev) => {
      const kept = prev.filter((b) => presentSet.has(b));
      // 已归档默认折叠——「拿走不碍事」的东西，展开它该是一次主动动作。
      const opened = fresh.filter((b) => !COLLAPSED_BUCKETS.includes(b) && !kept.includes(b));
      if (opened.length === 0 && kept.length === prev.length) return prev;
      return [...kept, ...opened];
    });
  }, [groups]);

  // 选择模式：`null` = 不在选择模式。用一个可空集合而不是「布尔 + 集合」，省掉两者可能
  // 互相矛盾的状态（在选择模式却没有集合 / 有集合却不在选择模式）。
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const selectionMode = selectedIds !== null;
  // shift 区间选择的锚点：上一次「不带 shift」点过的那条。
  const anchorRef = useRef<string | null>(null);
  const exitButtonRef = useRef<HTMLButtonElement>(null);

  // 进入选择模式会把行内操作区整个卸掉，而「选择」正是从那里的下拉菜单点进来的——
  // Radix 收尾时想把焦点还给已经不存在的触发按钮，键盘用户的焦点就掉到 body 上了。
  // 等它还完（下一帧）再把焦点放到退出按钮上，既接住焦点也顺带告诉用户怎么退出。
  useEffect(() => {
    if (!selectionMode) return;
    const frame = requestAnimationFrame(() => exitButtonRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [selectionMode]);

  const exitSelection = () => {
    setSelectedIds(null);
    anchorRef.current = null;
  };

  // 关闭面板时退出选择模式，下次打开是干净状态（面板不卸载，状态不会自己没掉）。
  useEffect(() => {
    if (!open) {
      setSelectedIds(null);
      anchorRef.current = null;
    }
  }, [open]);

  // 列表变了（别的窗口删了会话）时，把已选集合里失效的 id 摘掉，免得批量操作发出一批
  // 根本不存在的 id。
  useEffect(() => {
    setSelectedIds((prev) => {
      if (!prev) return prev;
      const alive = new Set(sessions.map((s) => s.id));
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [sessions]);

  const selectedSessions = useMemo(
    () => (selectedIds ? sessions.filter((s) => selectedIds.has(s.id)) : []),
    [sessions, selectedIds],
  );

  // 分叉会话的来源标题查表（issue #60）：源会话已删时查不到，行上退化为通用提示。
  const titleById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s.title] as const)),
    [sessions],
  );

  const enterSelection = (sessionId: string) => {
    setSelectedIds(new Set([sessionId]));
    anchorRef.current = sessionId;
  };

  const toggleSelect = (sessionId: string, shiftKey: boolean) => {
    const anchor = anchorRef.current;
    // 区间一律「加选」而非逐个切换：shift 的语义是把这一段拉进来，不该把段内已选的抠掉。
    // range 为 null = 没有有效区间（锚点已失效）：退化成单选，并把锚点换成本次点击的
    // 这条，否则失效锚点会一直卡住后续每一次 shift 点击。
    const range = shiftKey && anchor
      ? rangeBetween(visibleOrder(groups, openBuckets), anchor, sessionId)
      : null;
    if (!range) anchorRef.current = sessionId;
    setSelectedIds((prev) => {
      const next = new Set(prev ?? []);
      if (range) {
        for (const id of range) next.add(id);
        return next;
      }
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const deleteSessions = async (ids: string[]) => {
    if (ids.length === 0) return;
    // 单条删除沿用带标题的旧文案（更具体）；批量用带数量的那套。
    const single = ids.length === 1 ? sessions.find((s) => s.id === ids[0]) : undefined;
    const ok = await showConfirm({
      title: single
        ? t('common.session.deleteConfirmTitle')
        : t('common.session.deleteManyConfirmTitle', ids.length),
      description: single
        ? t('common.session.deleteConfirmDescription', [single.title])
        : t('common.session.deleteManyConfirmDescription', ids.length),
      destructive: true,
      confirmText: t('common.delete'),
    });
    if (!ok) return;
    // 请求没发出去（端口断了）时会话还在，就不能把用户从这些会话上跳走。
    if (!remove(ids)) return;
    for (const id of ids) onDeleteSession?.(id);
    if (selectionMode) exitSelection();
  };

  /** 行内改名提交。请求没发出去（端口断了）要出声，否则输入框一收、什么都没发生。 */
  const renameSession = (id: string, title: string) => {
    if (!rename(id, title)) toast.error(t('chat.session.notConnected'));
  };

  /** 置顶 / 归档的切换：整批都已经是该状态就取消（回到普通），否则设成它。 */
  const togglePlacement = (targets: SessionMeta[], placement: Exclude<SessionPlacement, null>) => {
    if (targets.length === 0) return;
    const field = placement === 'pinned' ? 'pinnedAt' : 'archivedAt';
    const allSet = targets.every((s) => s[field] != null);
    setPlacement(targets.map((s) => s.id), allSet ? null : placement);
  };

  const hasSelection = selectedSessions.length > 0;
  const allSelectedPinned = hasSelection && selectedSessions.every((s) => s.pinnedAt != null);
  const allSelectedArchived = hasSelection && selectedSessions.every((s) => s.archivedAt != null);

  return (
    // 关闭时只是被 translate 到视口外，必须用 inert 摘出焦点链：否则 Tab 会聚焦到面板里的
    // 按钮，浏览器为把它滚进视野去改外层 overflow-hidden 容器的 scrollLeft，页面卡在半截
    // 且 historyOpen 状态不变、无法复位（#91）。
    <div
      inert={!open}
      className={`absolute inset-0 bg-background z-50 flex flex-col transition-transform duration-300 ease-out ${
        open ? 'translate-x-0' : 'translate-x-full'
      }`}
    >
      {/* Header — doubles as the batch action bar while selecting, rather than a floating
          bottom bar that would permanently cover part of an already narrow list. */}
      <div className="flex items-center gap-2 px-5 py-4 border-b border-border">
        {selectionMode ? (
          <>
            <Button
              ref={exitButtonRef}
              variant="ghost"
              size="icon-xs"
              aria-label={t('common.cancel')}
              onClick={exitSelection}
            >
              <X className="size-5" />
            </Button>
            <span className="font-semibold text-sm truncate min-w-0">
              {t('common.selectedCount', selectedSessions.length)}
            </span>
            <div className="flex items-center gap-0.5 ml-auto shrink-0">
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!hasSelection}
                aria-label={allSelectedPinned ? t('common.session.unpin') : t('common.session.pin')}
                title={allSelectedPinned ? t('common.session.unpin') : t('common.session.pin')}
                onClick={() => togglePlacement(selectedSessions, 'pinned')}
              >
                {allSelectedPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!hasSelection}
                aria-label={allSelectedArchived ? t('common.session.unarchive') : t('common.session.archive')}
                title={allSelectedArchived ? t('common.session.unarchive') : t('common.session.archive')}
                onClick={() => togglePlacement(selectedSessions, 'archived')}
              >
                {allSelectedArchived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive"
                disabled={!hasSelection}
                aria-label={t('common.delete')}
                title={t('common.delete')}
                onClick={() => deleteSessions(selectedSessions.map((s) => s.id))}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          </>
        ) : (
          <>
            <Button variant="ghost" size="icon-xs" aria-label={t('common.back')} onClick={onClose}>
              <ArrowLeft className="size-5" />
            </Button>
            <span className="font-semibold">{t('common.history')}</span>
          </>
        )}
      </div>

      {!selectionMode && (
        <div className="px-5 pt-3">
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              role="combobox"
              aria-expanded={searching}
              aria-controls={resultsId}
              aria-autocomplete="list"
              aria-activedescendant={searching && flatHits.length > 0 ? hitOptionId(resultsId, activeHit) : undefined}
              aria-label={t('common.historySearch.placeholder')}
              placeholder={t('common.historySearch.placeholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onFocus={search.warm}
              onKeyDown={onSearchKeyDown}
              className="h-8 pl-8 pr-8 [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <Button
                variant="ghost"
                size="icon-xs"
                className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
                aria-label={t('common.historySearch.clear')}
                title={t('common.historySearch.clear')}
                onClick={() => setQuery('')}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Body */}
      <ScrollArea className="flex-1 min-h-0">
        <div className="px-5 py-3">
          {searching && (
            <HistorySearchResults
              listId={resultsId}
              status={search.status}
              query={search.query}
              results={search.results}
              limited={search.limited}
              maxSessions={SEARCH_MAX_SESSIONS}
              activeIndex={activeHit}
              formatTime={formatRelativeTime}
              onOpenHit={openHit}
              onActiveIndexChange={setActiveHit}
            />
          )}

          {!searching && loading && (
            <div className="text-center text-sm text-muted-foreground py-12">
              {t('common.loading')}
            </div>
          )}

          {!searching && !loading && sessions.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-16 text-center">
              <MessageSquare className="size-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('common.empty.history')}</p>
            </div>
          )}

          {!searching && !loading && groups.length > 0 && (
            <Accordion type="multiple" value={openBuckets} onValueChange={setOpenBuckets}>
              {groups.map((group) => (
                <AccordionItem key={group.bucket} value={group.bucket} className="border-b-0">
                  <AccordionTrigger className="py-2 text-xs text-muted-foreground hover:no-underline">
                    {t(`common.historyGroup.${group.bucket}`)}
                  </AccordionTrigger>
                  <AccordionContent className="pb-1">
                    <div className="flex flex-col gap-1">
                      {group.sessions.map((session) => (
                        <HistorySessionRow
                          key={session.id}
                          session={session}
                          relativeTime={formatRelativeTime(session.updatedAt)}
                          forkSourceTitle={
                            session.parentSessionId ? titleById.get(session.parentSessionId) : undefined
                          }
                          selectionMode={selectionMode}
                          selected={selectedIds?.has(session.id) ?? false}
                          onOpen={onSelectSession}
                          onToggleSelect={toggleSelect}
                          onEnterSelection={enterSelection}
                          onTogglePin={(s) => togglePlacement([s], 'pinned')}
                          onToggleArchive={(s) => togglePlacement([s], 'archived')}
                          onDelete={(id) => deleteSessions([id])}
                          onRename={renameSession}
                        />
                      ))}
                    </div>
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
