import { useCallback, useLayoutEffect, useState, type ReactNode } from 'react';
import { ArrowDown, ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/lib/i18n';
import { findTurnTarget, TURN_SCROLL_OFFSET, type TurnDirection } from '@/components/chat/turn-nav';

/**
 * 聊天区右下角的滚动控件：「上一条 / 下一条提问」胶囊（#89）+「跳至最新」按钮。
 *
 * 锚点是消息列表里带 `data-chat-turn` 的元素（只有真实的用户提问气泡带，交互式工具结果
 * 复用的气泡不带）。胶囊只在内容可滚动且至少有一个锚点时出现；某方向没有目标时置灰。
 * 「跳至最新」占固定槽位，胶囊在它上方，不随它显隐而上下跳动。
 */

interface TurnNavState {
  visible: boolean;
  canPrev: boolean;
  canNext: boolean;
}

const HIDDEN: TurnNavState = { visible: false, canPrev: false, canNext: false };

/** 读当前所有锚点及其顶端在滚动内容坐标系中的位置。 */
function measureTurns(viewport: HTMLElement) {
  const anchors = Array.from(viewport.querySelectorAll<HTMLElement>('[data-chat-turn]'));
  const base = viewport.getBoundingClientRect().top - viewport.scrollTop;
  const tops = anchors.map((el) => el.getBoundingClientRect().top - base);
  const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  return { anchors, tops, maxScrollTop };
}

function computeState(viewport: HTMLElement): TurnNavState {
  const { anchors, tops, maxScrollTop } = measureTurns(viewport);
  // 1px 容差：缩放下 scrollHeight 与 clientHeight 可能差出亚像素
  if (anchors.length === 0 || maxScrollTop <= 1) return HIDDEN;
  const { scrollTop } = viewport;
  return {
    visible: true,
    canPrev: findTurnTarget(tops, scrollTop, maxScrollTop, 'prev') !== null,
    canNext: findTurnTarget(tops, scrollTop, maxScrollTop, 'next') !== null,
  };
}

function sameState(a: TurnNavState, b: TurnNavState): boolean {
  return a.visible === b.visible && a.canPrev === b.canPrev && a.canNext === b.canNext;
}

const FLOATING_BUTTON =
  'shadow-md border border-border/60 bg-background/90 backdrop-blur hover:bg-background';

function TurnButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  // 用 aria-disabled 而不是原生 disabled：原生 disabled 的按钮失焦，键盘连按「下一条」到末条时
  // 焦点会掉回 body，还得重新 Tab 回来；aria-disabled 让焦点留在原按钮上，读屏仍播报「不可用」，
  // 点击 / 回车在这里直接忽略。
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-disabled={disabled || undefined}
          onClick={disabled ? undefined : onClick}
          className="size-8 rounded-none aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-inherit dark:aria-disabled:hover:bg-transparent"
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="left">{label}</TooltipContent>
    </Tooltip>
  );
}

export function ChatScrollControls({
  isAtBottom,
  onScrollToBottom,
  getViewport,
  scrollToElement,
}: {
  isAtBottom: boolean;
  onScrollToBottom: () => void;
  getViewport: () => HTMLElement | null;
  scrollToElement: (el: HTMLElement, offset: number) => void;
}) {
  const [nav, setNav] = useState<TurnNavState>(HIDDEN);

  const refresh = useCallback(() => {
    const viewport = getViewport();
    const next = viewport ? computeState(viewport) : HIDDEN;
    setNav((prev) => (sameState(prev, next) ? prev : next));
  }, [getViewport]);

  // 滚动、视口尺寸变化（侧边栏拉宽拉窄）、内容高度变化（流式输出、切会话、新消息）、锚点
  // 增删（如切到等高的另一分支，高度与 scrollTop 都不变）都要重算；用 rAF 合并到每帧最多一次。
  // 用 layout effect：首次挂载在绘制前就算好显隐，不会先闪一帧空状态。
  useLayoutEffect(() => {
    const viewport = getViewport();
    if (!viewport) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        refresh();
      });
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(viewport);
    const content = viewport.firstElementChild;
    if (content) ro.observe(content);
    const mo = new MutationObserver(schedule);
    mo.observe(viewport, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-chat-turn'],
    });
    viewport.addEventListener('scroll', schedule, { passive: true });
    refresh();
    return () => {
      viewport.removeEventListener('scroll', schedule);
      ro.disconnect();
      mo.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [getViewport, refresh]);

  const jump = (dir: TurnDirection) => {
    const viewport = getViewport();
    if (!viewport) return;
    const { anchors, tops, maxScrollTop } = measureTurns(viewport);
    const index = findTurnTarget(tops, viewport.scrollTop, maxScrollTop, dir);
    if (index === null) return;
    scrollToElement(anchors[index], TURN_SCROLL_OFFSET);
    refresh();
  };

  if (!nav.visible && isAtBottom) return null;

  return (
    // 外层不吃指针事件：按钮之间的空隙不挡住下面消息的点击 / 选中
    <div className="pointer-events-none absolute bottom-3 right-3 flex flex-col items-center gap-2">
      {nav.visible && (
        <div
          className={`pointer-events-auto flex flex-col overflow-hidden rounded-full ${FLOATING_BUTTON}`}
        >
          <TurnButton
            label={t('chat.session.prevTurn')}
            disabled={!nav.canPrev}
            onClick={() => jump('prev')}
          >
            <ChevronUp className="size-4" />
          </TurnButton>
          <TurnButton
            label={t('chat.session.nextTurn')}
            disabled={!nav.canNext}
            onClick={() => jump('next')}
          >
            <ChevronDown className="size-4" />
          </TurnButton>
        </div>
      )}
      {isAtBottom ? (
        // 固定槽位：「跳至最新」隐藏时占位，胶囊位置不变
        <div aria-hidden className="size-8" />
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="secondary"
              size="icon"
              aria-label={t('chat.session.scrollToBottom')}
              onClick={onScrollToBottom}
              className={`pointer-events-auto size-8 rounded-full ${FLOATING_BUTTON}`}
            >
              <ArrowDown className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left">{t('chat.session.scrollToBottom')}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
