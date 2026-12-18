import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { Paperclip } from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ChatInput, type ChatInputHandle } from '@/components/chat/ChatInput';
import { WelcomeScreen } from '@/components/chat/WelcomeScreen';
import { ChatScrollControls } from '@/components/chat/ChatScrollControls';
import { ChatSelectionToolbar } from '@/components/chat/ChatSelectionToolbar';
import {
  UserMessageBubble,
  AgentMessage,
  AgentTextBlock,
  ThinkingBlock,
  CompactionDivider,
  CompactionPlaceholder,
  RestoreWaitPlaceholder,
  PermissionRequestBlock,
} from '@/components/chat/Message';
import { ToolCard } from '@/components/chat/ToolCard';
import { ToolCardWithUI } from '@/components/chat/ToolCardWithUI';
import { isMcpAppResult } from '@/lib/tools/mcp-tool';
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  getAssistantText,
  getThinkingBlocks,
  getToolCalls,
  findToolResult,
  extractUserText,
} from '@/lib/agent/message-helpers';
import { getToolLabel } from '@/lib/tools/labels';
import { uiToolRegistry } from '@/lib/tools/ui-registry';
import { isCompactionSummary } from '@/lib/agent/compaction-summary';
import { isPermissionRequest } from '@/lib/agent/tool-permissions';
import { useBackgroundAgent } from '@/hooks/useBackgroundAgent';
import { useStickToBottom } from '@/hooks/useStickToBottom';
import { useMessageFocus, type MessageFocus } from '@/hooks/useMessageFocus';
import { useFileDropZone, type FileDrop } from '@/hooks/useFileDropZone';
import { useStorageItem } from '@/hooks/useStorageItem';
import { lastSelectedModel, lastSelectedThinkingLevel as thinkingLevelStorage, providerCredentials, customProviders, builtinExtraModels, type FollowUpDelivery, type ModelIdentity, type ThinkingLevel } from '@/lib/persistence/storage';
import { hasUsableModel, isUsableModel } from '@/lib/providers/usable-models';
import type { Attachment, QuoteAttachment } from '@/lib/agent/attachments';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import type { SessionSnapshot } from '@/lib/ipc/protocol';
import { t } from '@/lib/i18n';
import { useIncomingQuotes } from '../../useSidePanelQuotes';
import { useIncomingQuickPrompts, type QuickPromptDelivery } from '../../useSidePanelQuickPrompts';
import { planQuickPromptDelivery } from '../../quickPromptDecision';
import { pauseQuickPrompt } from '@/lib/page-actions/channel';
import type { PendingQuickPrompt } from '@/lib/page-actions/types';

/**
 * 交互式工具（如 ask_user）被用户取消时，结果的 `details` 带 `cancelled: true`。
 * `details` 的类型是 `JsonValue`（pi 1.0 起），读字段前要先收窄成对象。
 */
function isCancelledToolResult(tr: ToolResultMessage): boolean {
  const details = tr.details as { cancelled?: unknown } | null | undefined;
  return typeof details === 'object' && details !== null && Boolean(details.cancelled);
}

/** 聊天路由的导航 state。`focus`：从历史搜索结果打开时要定位的消息（issue #101）。 */
export interface ChatLocationState {
  focus?: MessageFocus;
}

/** 「总结当前页」（#95）在没有可用模型时弹的提示：固定 id，发出去后据此收起。 */
const QUICK_PROMPT_MODEL_TOAST = 'quick-prompt-need-model';

// ─── ChatPage ───

export function ChatPage({ onOpenSettings, onTitleChange }: { onOpenSettings?: () => void; onTitleChange?: (title: string) => void }) {
  const { sessionId: routeSessionId } = useParams<{ sessionId?: string }>();
  const isNewChat = !routeSessionId || routeSessionId === 'new';
  const navigate = useNavigate();
  const location = useLocation();

  // 本窗口 / 本对话「当前选中的模型 / 思考档」本地草稿。发送 / 重试时随消息带出作
  // turn；新对话从全局种子 seed、已有会话从会话行（onSessionLoaded）seed。不直连全局
  // storage，以免一个窗口切模型影响另一个。
  const [turnModel, setTurnModel] = useState<ModelIdentity | null>(null);
  const [turnThinking, setTurnThinking] = useState<ThinkingLevel>('medium');

  // 是否存在至少一个可选模型（= 用户至少配好一个 provider）。驱动欢迎页空状态文案：
  // 有 → 显示示例（引导去底部选模型）；无 → 引导去设置。响应式订阅 provider 凭据 /
  // 自定义 provider——用户刚在设置里配好就实时反映，这正是 watch 的正当用途。
  const [creds] = useStorageItem(providerCredentials, {});
  const [customs] = useStorageItem(customProviders, []);
  const [extraModels] = useStorageItem(builtinExtraModels, {});
  const canStartChat = useMemo(
    () => hasUsableModel(creds, customs, extraModels),
    [creds, customs, extraModels],
  );

  // 新对话：seed 自全局「新对话默认种子」（= 用户上次切到的）。全局种子只是持久化
  // 偏好、不驱动任何实时 UI（真正响应式的是上面的 turn 草稿），故这里直接异步读一次
  // 即可，不用 useStorageItem 订阅——避免 watch 回调的多余重渲染 + 自写触发的 seed
  // 空跑 + 双切闪烁竞态。代价：另一个窗口在新对话里切模型不会实时同步到本窗口的未
  // 动过新对话（WYSIWYG，反而更可预期），种子仍正确写入不丢。
  // `newChatSeeded`：本次进入新对话后种子已读完。「总结当前页」（#95）要等它，免得带着上一个
  // 会话的模型草稿去建新会话。
  const [newChatSeeded, setNewChatSeeded] = useState(false);
  useEffect(() => {
    if (!isNewChat) {
      setNewChatSeeded(false);
      return;
    }
    let mounted = true;
    Promise.all([lastSelectedModel.getValue(), thinkingLevelStorage.getValue()]).then(([m, l]) => {
      if (!mounted) return;
      setTurnModel(m);
      setTurnThinking(l ?? 'medium');
      setNewChatSeeded(true);
    });
    return () => { mounted = false; };
  }, [isNewChat]);

  // 把会话行存的选择 seed 进本地 turn 草稿。provider / model 为空（旧会话 / 旧备份）
  // 时置 null，让发送门禁拦下来提示用户重选。onSessionLoaded（首次加载）与
  // onSessionSettings（重订阅活 agent 走 session_state）共用同一逻辑。
  const seedTurnFromSession = useCallback((provider?: string, model?: string, thinkingLevel?: string) => {
    setTurnModel(provider && model ? { provider, modelId: model } : null);
    setTurnThinking((thinkingLevel as ThinkingLevel) || 'medium');
  }, []);

  // 切模型 / 思考档：更新本地草稿 + 回写全局种子（供下一个新对话用，fire-and-forget）。
  // 不在此落库到会话行——那是发送 / 重试时由 turn 随消息带给后台做的（carry-on-message）。
  const handleModelChange = useCallback((m: ModelIdentity) => {
    setTurnModel(m);
    void lastSelectedModel.setValue(m);
  }, []);
  const handleThinkingChange = useCallback((l: ThinkingLevel) => {
    setTurnThinking(l);
    void thinkingLevelStorage.setValue(l);
  }, []);

  // 句柄：欢迎页示例卡片通过它把 prompt 填入输入框；拖放区通过它交付放下的文件。
  const inputRef = useRef<ChatInputHandle>(null);

  // 整个聊天页（消息区 + 输入框）都是文件拖放区。发送进行中不接收：那一刻的附件马上要被清空。
  const [composerDispatching, setComposerDispatching] = useState(false);
  const handleFileDrop = useCallback(({ files, folders }: FileDrop) => {
    inputRef.current?.addFiles(files, folders);
  }, []);
  const fileDrop = useFileDropZone({ enabled: !composerDispatching, onDrop: handleFileDrop });

  // 划词「引用提问」（#70）送来的网页引用：交给输入框，用户在下面写问题。输入框处理过（哪怕
  // 全是重复）就算收下，让 background 删掉；正忙时不算，稍后再送
  const handleIncomingQuotes = useCallback((quotes: QuoteAttachment[]) => {
    return inputRef.current?.addQuotes(quotes).status === 'handled';
  }, []);
  useIncomingQuotes(handleIncomingQuotes);

  // 对话内划词「引用」（#103）：确实加进输入框才返回 true（工具条随后清掉选区）；正忙、重复、
  // 名额已满时保留选区，让用户稍后再点（重复 / 满额的提示由输入框给）
  const handleConversationQuote = useCallback((text: string) => {
    const result = inputRef.current?.addQuotes([{ type: 'quote', text, origin: 'conversation' }]);
    if (result?.status !== 'handled') {
      toast.info(t('chat.selection.quoteBusy'));
      return false;
    }
    return result.added > 0;
  }, []);

  // ─── Agent port (all agent/session logic via background) ───
  const {
    state,
    pendingTools,
    pendingPermissions,
    send,
    cancel,
    removeQueued,
    takeQueued,
    sendQueuedNow,
    retry,
    editMessage,
    switchBranch,
    compact,
    forkSession,
    subscribe: portSubscribe,
    unsubscribe: portUnsubscribe,
    resolveTool,
    resolvePermission,
  } = useBackgroundAgent({
    onSessionCreated: useCallback((sessionId: string, title: string) => {
      onTitleChange?.(title);
      navigate(`/chat/${sessionId}`, { replace: true });
    }, [navigate, onTitleChange]),
    onSessionLoaded: useCallback((session: SessionSnapshot | null) => {
      if (!session) {
        navigate('/chat/new', { replace: true });
        return;
      }
      // 已有会话：本地草稿 seed 自会话行自己存的选择（而非全局）。模型 / provider
      // 为空（旧会话 / 旧备份）时置 null，让发送门禄拦下来提示用户重选。
      seedTurnFromSession(session.provider, session.model, session.thinkingLevel);
    }, [navigate, seedTurnFromSession]),
    // 重新订阅一个仍有活 agent 的会话时，后台走 session_state（不带完整会话行），
    // 由它单独回传该会话的模型 / 思考档来 seed——与 onSessionLoaded 同样的逻辑。
    onSessionSettings: useCallback((provider: string, model: string, thinkingLevel: string) => {
      seedTurnFromSession(provider, model, thinkingLevel);
    }, [seedTurnFromSession]),
    // 分叉成功（issue #60）：提示来源后进入新会话。不用 replace——浏览器返回要能回到
    // 源会话。新 id 与 activeSessionIdRef 不同，订阅 effect 会对它发普通 subscribe。
    onSessionForked: useCallback((sessionId: string, title: string) => {
      toast.success(t('chat.session.forked', [title]));
      navigate(`/chat/${sessionId}`);
    }, [navigate]),
  });

  const { messages, branchInfo, isAgentRunning, isCompacting, waitingForRestore, sessionId: activeSessionId, sessionTitle, lastError, contextUsage, queue, queuePaused } = state;

  // Mirror activeSessionId into a ref so the subscribe-effect can read the
  // latest value WITHOUT re-running when activeSessionId changes. Putting
  // activeSessionId in the effect's deps would cause an extra run between
  // session_created (which sets state.sessionId) and navigate (which sets
  // routeSessionId) — at that point isNewChat is still true, so the effect
  // would hit portUnsubscribe() and wipe the optimistic user message.
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;

  // When an interactive tool (e.g. ask_user) OR a permission prompt is pending,
  // the agent is blocked waiting for user input — treat as "not running" so the
  // composer stays usable. For permissions this is deliberate: sending a message
  // while a prompt is pending is the implicit "dismiss" (non-grant) path, handled
  // by steer + bridge cancel in the background.
  const effectiveRunning = isAgentRunning && pendingTools.size === 0 && pendingPermissions.size === 0;

  // Subscribe to existing session or unsubscribe for new chat.
  //
  // Skip the subscribe IPC when the hook already considers this id active
  // (`activeSessionId === routeSessionId`). That's the case right after
  // sending the first message in a new chat: session_created set
  // state.sessionId to the new id, and the BG port's subscribedSession was
  // already pinned by the 'prompt' handler — we're implicitly subscribed.
  // A redundant 'subscribe' here would race with the in-flight
  // getOrCreateAgent: BG would fall through to a DB load of the just-written
  // empty row and reply with session_loaded{messages:[]}, clobbering the
  // optimistic user message and briefly flashing the welcome screen.
  useEffect(() => {
    if (isNewChat) {
      portUnsubscribe();
      return;
    }
    if (routeSessionId && routeSessionId !== activeSessionIdRef.current) {
      portSubscribe(routeSessionId);
    }
  }, [routeSessionId, isNewChat, portSubscribe, portUnsubscribe]);

  // Sync session title to parent
  useEffect(() => {
    onTitleChange?.(sessionTitle);
  }, [sessionTitle, onTitleChange]);

  // Auto-scroll: stick to bottom while content streams, but stop following
  // as soon as the user scrolls up. Resumes when the user scrolls back near
  // the bottom. Driven internally by ResizeObserver, so no `messages`-dep
  // effect needed here.
  const { scrollRef, isAtBottom, scrollToBottom, scrollToElement, getViewport } = useStickToBottom();

  // Force-pin to bottom when switching sessions or opening a fresh chat.
  useEffect(() => {
    scrollToBottom({ force: true });
  }, [activeSessionId, isNewChat, scrollToBottom]);

  // 从历史搜索结果打开（issue #101）：消息到齐后把命中的那条滚出来并高亮。必须声明在上面
  // 「强制回底部」之后——同一次提交里 effect 按声明顺序执行，定位要在回底之后。
  useMessageFocus({
    focus: (location.state as ChatLocationState | null)?.focus,
    focusKey: location.key,
    ready: !isNewChat && routeSessionId === activeSessionId && messages.length > 0,
    sessionId: activeSessionId,
    scrollToElement,
    getViewport,
  });

  // Force-pin when the user sends a new message — sending is an explicit
  // intent to see the latest output.
  const handleSend = useCallback(
    async (
      text: string,
      attachments: Attachment[] | undefined,
      expectedSessionId: string | null,
      slashPrompt: SlashPrompt | undefined,
      delivery: FollowUpDelivery | undefined,
    ) => {
      // 切换到已有会话但其会话行尚未加载完（sessionLoading）时拒绝派发：此刻
      // turnModel 还是上一个会话的本地草稿，若此时发送会把旧模型携带给新会话、
      // 污染新会话行。等 onSessionLoaded 把 turnModel 重新 seed 后再放行。
      if (!isNewChat && routeSessionId !== activeSessionId) {
        return { status: 'notDispatched', reason: 'unavailable' } as const;
      }
      const result = await send(text, attachments, expectedSessionId, {
        model: turnModel ?? undefined,
        thinkingLevel: turnThinking,
      }, slashPrompt, delivery);
      // 排队 / 插话的消息此刻还不在对话里，不必拉到底
      if (result.status === 'dispatched' && !delivery) {
        scrollToBottom({ force: true });
      }
      return result;
    },
    [scrollToBottom, send, turnModel, turnThinking, isNewChat, routeSessionId, activeSessionId],
  );

  // 快捷键 / 右键菜单「总结当前页」（#95）：每条提问都在一个全新的对话里发出，正文只有提示词，
  // 目标页作为 `page` 附件随消息走。不在新对话就先切过去；要等旧会话退订完（activeSessionId
  // 归空）、模型种子读完、输入框没在发送，才走与手动发送相同的 handleSend。显式传
  // expectedSessionId=null：上一条刚发出、会话还没建好时这一条会被挡下（稍后重试），不会被追加
  // 进上一条的会话。
  // 没有可用模型时不发、不确认、也不动输入框里的草稿：提示一次去选模型，并让 background 把这条
  // 标记为已暂停。已暂停的提问（含其他挂载 / 其他实例暂停的）不再触发跳转、不再提示，只在停在
  // 新对话且模型可用时发出（下面的 quickPromptWake 唤醒）。决策规则见 planQuickPromptDelivery。
  // `quickPromptNotified` 只是本次挂载内的兜底：暂停消息没送到 background 时也不重复提示。
  const quickPromptNotified = useRef(new Set<string>());
  const deliverQuickPrompt = useCallback(async (prompt: PendingQuickPrompt, windowId: number, resuming: boolean): Promise<QuickPromptDelivery> => {
    const paused = prompt.paused === true || quickPromptNotified.current.has(prompt.id);
    const ready = isNewChat && activeSessionId === null && newChatSeeded && !composerDispatching;
    // 与手动发送同一道门禁（ChatInput 的 isUsableModel）：没选模型、或选的已失效（下架 / 凭据被删）
    // 时发出去只会留下一条报错的会话。直接读存储而不用上面的订阅值——侧边栏刚被快捷键打开时
    // 订阅还停在空的缺省值上，会把可用的模型误判成不可用。
    let modelUsable = false;
    if (ready && turnModel) {
      const [credsNow, customsNow, extraNow] = await Promise.all([
        providerCredentials.getValue(),
        customProviders.getValue(),
        builtinExtraModels.getValue(),
      ]);
      modelUsable = isUsableModel(turnModel, credsNow, customsNow, extraNow);
    }
    switch (planQuickPromptDelivery({ paused, resuming, isNewChat, ready, modelUsable })) {
      case 'go-to-new-chat':
        navigate('/chat/new');
        return 'retry';
      case 'wait':
        return 'retry';
      case 'hold':
        return 'blocked';
      case 'pause': {
        quickPromptNotified.current.add(prompt.id);
        toast.error(turnModel ? t('errors.modelUnavailable') : t('chat.composer.needModel'), {
          id: QUICK_PROMPT_MODEL_TOAST,
          action: onOpenSettings ? { label: t('chat.composer.goToSettings'), onClick: onOpenSettings } : undefined,
        });
        await pauseQuickPrompt(windowId, prompt.id);
        return 'blocked';
      }
      case 'send': {
        const page: Attachment = { type: 'page', tabId: prompt.tabId, url: prompt.url, title: prompt.title };
        const result = await handleSend(prompt.text, [page], null, undefined, undefined);
        if (result.status !== 'dispatched') return 'retry';
        // 选好模型、暂停的提问发出去了，「请先选模型」的提示就过时了
        toast.dismiss(QUICK_PROMPT_MODEL_TOAST);
        return 'sent';
      }
    }
  }, [isNewChat, navigate, activeSessionId, newChatSeeded, composerDispatching, turnModel, handleSend, onOpenSettings]);
  // 暂停中的提问只在「停在新对话、且它的模型变得可用」时再试：选了模型、或在设置里补好了凭据。
  // 用户此时若点进了一个模型可用的旧会话，不能因此被拽回新对话去发早先的总结——等他回到新对话
  // （或下一次触发）再投递。
  const quickPromptWake = isNewChat && !!turnModel && isUsableModel(turnModel, creds, customs, extraModels);
  useIncomingQuickPrompts(deliverQuickPrompt, quickPromptWake);

  // 重试同样携带本轮选中的模型 / 思考档，支持「换个模型再重试」。`entryId` 指定
  // 要重试的那一轮的 user 消息（历史任意轮）；缺省 = 最后一轮。
  const handleRetry = useCallback((entryId?: string) => {
    retry({ model: turnModel ?? undefined, thinkingLevel: turnThinking }, entryId);
  }, [retry, turnModel, turnThinking]);

  // 分支切换：目标是分支点上的兄弟 entry（由消息操作区传入）。
  const handleSwitchBranch = useCallback((targetEntryId: string) => {
    switchBranch(targetEntryId);
  }, [switchBranch]);

  // 分叉（issue #60）：从某条已落树的 assistant 回复处另开一条独立会话。
  const handleFork = useCallback((entryId: string) => {
    forkSession(entryId);
  }, [forkSession]);

  // 编辑已发送的 user 消息（issue #44）：以新文案从该消息重新生成，同样携带本轮
  // 选中的模型 / 思考档。发送后强制回底，与 handleSend 一致。
  const handleEdit = useCallback((entryId: string, text: string) => {
    editMessage(entryId, text, { model: turnModel ?? undefined, thinkingLevel: turnThinking });
    scrollToBottom({ force: true });
  }, [editMessage, turnModel, turnThinking, scrollToBottom]);

  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  // 压缩期间隐藏思考占位符，改由专门的压缩状态条提示，避免两个动效重叠。
  // 等备份恢复时同理，改由等待提示占位（issue #101）。
  const showWaitingPlaceholder = effectiveRunning && !isCompacting && !waitingForRestore && lastMsg && lastMsg.role === 'user';

  // History of user-typed prompts in this session, oldest first; consumed by
  // ChatInput's ↑/↓ navigation. Strips the <user-request> wrapper added by
  // composeUserMessage so what comes back is exactly what the user typed.
  const userHistory = useMemo(
    () => messages
      .filter((m): m is UserMessage => m.role === 'user')
      .map(extractUserText)
      .filter((s) => s.length > 0),
    [messages],
  );

  // Session loading state: any route/state mismatch means the current
  // message array belongs to a different chat and must not be rendered.
  const sessionLoading = !isNewChat && routeSessionId !== activeSessionId;

  return (
    <div className="flex-1 min-h-0 relative flex flex-col" {...fileDrop.zoneProps}>
      <div className="flex-1 min-h-0 relative flex flex-col">
        <ScrollArea className="flex-1 min-h-0" ref={scrollRef}>
          <div className="flex flex-col gap-4 p-5">
            {sessionLoading && (
              <div className="text-center text-sm text-muted-foreground py-12">
                {t('chat.session.loading')}
            </div>
          )}

          {!sessionLoading && messages.map((msg, idx) => {
            if (isCompactionSummary(msg)) {
              return (
                <CompactionDivider key={`compact-${idx}`} dropped={msg.dropped} />
              );
            }

            if (isPermissionRequest(msg)) {
              // isLive = 后台有活 agent 正等这次授权（按 toolCallId 匹配）。
              // 查不到 → 失效态（如 SW 重启后），卡片置灰且按钮禁用。
              const isLive = pendingPermissions.has(msg.toolCallId);
              return (
                <PermissionRequestBlock
                  key={`perm-${msg.toolCallId}`}
                  title={msg.title}
                  permissions={msg.permissions}
                  decision={msg.decision}
                  isLive={isLive}
                  onResolve={isLive ? (decision) => resolvePermission(msg.toolCallId, decision) : undefined}
                />
              );
            }

            if (msg.role === 'user') {
              // 编辑入口：消息已落树（有 entryId）且 agent 空闲时才提供——
              // 未落树的乐观消息无处可回卷，运行中编辑会与在途轮冲突。
              const canEdit = msg.entryId !== undefined && !isAgentRunning;
              const entryId = msg.entryId;
              const branch = entryId ? branchInfo[entryId] : undefined;
              return (
                <UserMessageBubble
                  key={`user-${entryId ?? idx}`}
                  msg={msg}
                  entryId={entryId}
                  turnAnchor
                  sessionId={activeSessionId}
                  onEdit={canEdit && entryId ? (text) => handleEdit(entryId, text) : undefined}
                  branch={branch
                    ? {
                      index: branch.index,
                      count: branch.count,
                      disabled: isAgentRunning,
                      onPrev: branch.index > 0
                        ? () => handleSwitchBranch(branch.siblings[branch.index - 1])
                        : undefined,
                      onNext: branch.index < branch.count - 1
                        ? () => handleSwitchBranch(branch.siblings[branch.index + 1])
                        : undefined,
                    }
                    : undefined}
                />
              );
            }

            if (msg.role === 'assistant') {
              const assistantMsg = msg as AssistantMessage;
              const thinkingBlocks = getThinkingBlocks(assistantMsg);
              const text = getAssistantText(assistantMsg);
              const toolCalls = getToolCalls(assistantMsg);
              const isLast = idx === messages.length - 1;
              // 压缩期间 session_state 仍带 isRunning:true，但本轮还没真正开始流式输出，
              // 须插 !isCompacting 防止在已写完的上一条 assistant 末尾点亮流式光标。
              const isStreaming = isLast && effectiveRunning && !isCompacting;
              const isError = assistantMsg.stopReason === 'error';
              // Aborted: either user clicked stop while streaming (pi-agent-core
              // appends the marker naturally inside `handleRunFailure`), or
              // user clicked stop while a retry was preparing (the background's
              // `commitRetryCancel` appends the same shape manually). One
              // rendering rule covers both paths.
              const isAborted = assistantMsg.stopReason === 'aborted';

              // Show header only for the first assistant message in a consecutive group
              let showHeader = true;
              for (let i = idx - 1; i >= 0; i--) {
                const prev = messages[i];
                if (prev.role === 'toolResult') {
                  const tr = prev as ToolResultMessage;
                  const info = uiToolRegistry.get(tr.toolName);
                  if (info?.renderResultAsUserBubble && !isCancelledToolResult(tr)) break;
                  continue;
                }
                // 权限卡片是这一轮中间插入的授权环节，对头折叠「透明」：穿透它
                // 继续往前看，避免把本来连续的 assistant 块劈成两轮、长出重复的头。
                if (isPermissionRequest(prev)) continue;
                if (prev.role === 'assistant') showHeader = false;
                break;
              }

              // Meta row: show only on the assistant message that *closes*
              // the turn (stopReason !== 'toolUse'), so multi-tool-round
              // turns get one consolidated meta at the very end instead of
              // one per intermediate model call. The closing message is
              // also the only one whose timing represents the whole turn.
              const turnEnded = !isLast || !isAgentRunning;
              const isTurnClosing =
                turnEnded && assistantMsg.stopReason !== 'toolUse';
              const plainText = getAssistantText(assistantMsg).trim();
              const copyText = isTurnClosing && plainText.length > 0 ? plainText : undefined;

              // Aggregate usage across all assistant messages of this turn
              // (walk back to the most recent user message). Each tool round
              // is its own LLM call with its own usage; users want the sum.
              let meta: Parameters<typeof AgentMessage>[0]['meta'];
              if (isTurnClosing) {
                let inputTokens = 0;
                let outputTokens = 0;
                let cacheReadTokens = 0;
                let cacheWriteTokens = 0;
                for (let i = idx; i >= 0; i--) {
                  const m = messages[i];
                  if (m.role === 'user') break;
                  if (m.role === 'assistant') {
                    const am = m as AssistantMessage;
                    inputTokens += am.usage?.input ?? 0;
                    outputTokens += am.usage?.output ?? 0;
                    cacheReadTokens += am.usage?.cacheRead ?? 0;
                    cacheWriteTokens += am.usage?.cacheWrite ?? 0;
                  }
                }
                meta = {
                  modelLabel: assistantMsg.model,
                  inputTokens: inputTokens || undefined,
                  outputTokens: outputTokens || undefined,
                  cacheReadTokens: cacheReadTokens || undefined,
                  cacheWriteTokens: cacheWriteTokens || undefined,
                };
              }

              // Retry：任意已闭合的轮次都可重试（树化后旧回复保留为分支，不再
              // 破坏性截断）。最后一轮沿用旧语义（后台自寻最后一条 user）；历史
              // 轮次需要定位该轮起点的 user 消息 entryId——向前找最近的 user，
              // 找不到（该轮由交互式工具结果驱动等）则不提供入口。
              let turnUserEntryId: string | undefined;
              for (let i = idx - 1; i >= 0; i--) {
                const m = messages[i];
                if (m.role === 'user') {
                  turnUserEntryId = m.entryId;
                  break;
                }
                if (
                  m.role === 'toolResult' &&
                  uiToolRegistry.get((m as ToolResultMessage).toolName)?.renderResultAsUserBubble &&
                  !isCancelledToolResult(m as ToolResultMessage)
                ) {
                  // 该轮由交互式工具结果开启，无对应 user 消息（被取消的结果对轮
                  // 边界「透明」，与 showHeader 的扫描口径一致）
                  break;
                }
              }
              const canRetry =
                isTurnClosing && !isAgentRunning && (isLast || turnUserEntryId !== undefined);
              const onRetry = canRetry
                ? () => handleRetry(isLast ? undefined : turnUserEntryId)
                : undefined;
              // 分叉入口：只在收尾回复上、且消息已落树（有 entryId）时提供。不要求 agent
              // 空闲——fork 不动源树，正在生成的最后一轮本就不是 isTurnClosing。
              // 另外排除消息体里还带 toolCall 的回复（stopReason 为 length / error /
              // aborted 时可能出现）：fork 以该 entry 为叶、不复制其后的 toolResult，
              // 新会话里这些调用会显示成永远 running 的工具卡。
              const forkEntryId = msg.entryId;
              const onFork = isTurnClosing && toolCalls.length === 0 && forkEntryId !== undefined
                ? () => handleFork(forkEntryId)
                : undefined;
              const branch = msg.entryId ? branchInfo[msg.entryId] : undefined;

              return (
                <AgentMessage
                  key={`asst-${msg.entryId ?? idx}`}
                  entryId={msg.entryId}
                  isStreaming={isStreaming}
                  showHeader={showHeader}
                  meta={meta}
                  copyText={copyText}
                  onRetry={onRetry}
                  onFork={onFork}
                  branch={branch
                    ? {
                      index: branch.index,
                      count: branch.count,
                      disabled: isAgentRunning,
                      onPrev: branch.index > 0
                        ? () => handleSwitchBranch(branch.siblings[branch.index - 1])
                        : undefined,
                      onNext: branch.index < branch.count - 1
                        ? () => handleSwitchBranch(branch.siblings[branch.index + 1])
                        : undefined,
                    }
                    : undefined}
                >
                  {thinkingBlocks.map((block, i) => (
                    <ThinkingBlock key={`t-${idx}-${i}`} content={block.thinking} isLive={isStreaming} />
                  ))}
                  {text && <AgentTextBlock content={text} streaming={isStreaming} />}
                  {isError && (
                    <div className="text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-lg px-3 py-2 mt-2 whitespace-pre-wrap break-all">
                      {assistantMsg.errorMessage ?? t('chat.session.modelError')}
                    </div>
                  )}
                  {/* Generic tool rendering */}
                  {toolCalls.map((tc) => {
                    const uiInfo = uiToolRegistry.get(tc.name);

                    // Interactive tool — render via UI registry
                    if (uiInfo) {
                      const pending = pendingTools.get(tc.name);
                      const isPending = !!pending && pending.toolCallId === tc.id;
                      const toolResult = findToolResult(messages, tc.id);
                      return (
                        <uiInfo.Component
                          key={`tool-${tc.id}`}
                          toolCallId={tc.id}
                          args={tc.arguments}
                          isPending={isPending}
                          toolResult={toolResult}
                          onResolve={isPending ? (response: any) => resolveTool(tc.name, response) : undefined}
                        />
                      );
                    }

                    // Non-interactive tool — render as ToolCard
                    const toolResult = findToolResult(messages, tc.id);

                    // MCP App branch: if the tool result carries a UI
                    // resource reference (set by `createMCPAgentTool`
                    // when the original tool declared `_meta.ui.resourceUri`),
                    // swap to ToolCardWithUI for inline iframe render.
                    // While the result is still in-flight, fall through
                    // to ToolCard so the spinner shows — switching only
                    // once we have something to feed the iframe.
                    //
                    // Use a structural guard rather than a cast: `details`
                    // is only `JsonValue` (per `ToolResultMessage`), so a
                    // truthy check would let a corrupted IDB row or
                    // an off-spec server's bogus payload reach the iframe
                    // and produce a vague fetch failure downstream.
                    if (toolResult?.details && isMcpAppResult(toolResult.details)) {
                      // Synthesise the SDK's `CallToolResult` wire shape
                      // from the existing message fields — we deliberately
                      // don't persist a second copy on `details.mcpApp`,
                      // see JSDoc on `MCPAppDetails` for the storage
                      // motivation.
                      const synthesizedToolResult: CallToolResult = {
                        content: toolResult.content as CallToolResult['content'],
                        ...(toolResult.details.structured !== undefined
                          ? { structuredContent: toolResult.details.structured as Record<string, unknown> }
                          : {}),
                        isError: toolResult.isError,
                      };
                      return (
                        <ToolCardWithUI
                          key={`tool-${tc.id}`}
                          label={getToolLabel(tc.name, tc.arguments)}
                          // Real MCP tool name (e.g. `create_diagram`), not
                          // the agent-runtime slug `mcp__drawio__create_diagram`.
                          // The slug is sanitized for provider name limits;
                          // the View receives this via `ui/notifications/tool-*`
                          // and SEP-1865 expects the real name so apps that
                          // dispatch on `tool` recognise it.
                          toolName={toolResult.details.tool}
                          serverId={toolResult.details.server.id}
                          mcpApp={toolResult.details.mcpApp}
                          toolResult={synthesizedToolResult}
                        />
                      );
                    }

                    const status = toolResult
                      ? (toolResult.isError ? 'error' : 'done')
                      : (isAborted ? 'cancelled' : 'running');
                    const label = getToolLabel(tc.name, tc.arguments);
                    const argsStr = JSON.stringify(tc.arguments, null, 2);
                    const resultText = toolResult
                      ? toolResult.content
                          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                          .map(b => b.text)
                          .join('\n') || undefined
                      : undefined;
                    const resultImages = toolResult
                      ? toolResult.content
                          .filter((b): b is { type: 'image'; data: string; mimeType: string } => b.type === 'image')
                      : undefined;
                    return (
                      <ToolCard
                        key={`tool-${tc.id}`}
                        label={label}
                        status={status}
                        args={argsStr}
                        result={resultText}
                        images={resultImages}
                      />
                    );
                  })}
                  {/* Cancelled marker sits after the tool cards, matching the text -> tool card -> cancelled timeline */}
                  {isAborted && (
                    <div className="text-xs text-muted-foreground/80 italic mt-2">
                      {t('chat.session.cancelled')}
                    </div>
                  )}
                </AgentMessage>
              );
            }

            // Generic: render interactive tool results as user bubbles
            if (msg.role === 'toolResult') {
              const tr = msg as ToolResultMessage;
              const info = uiToolRegistry.get(tr.toolName);
              if (info?.renderResultAsUserBubble && !isCancelledToolResult(tr)) {
                const text = tr.content
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                  .map(b => b.text)
                  .join('');
                if (text) {
                  return (
                    <UserMessageBubble key={`tr-${idx}`} entryId={msg.entryId}>
                      {text}
                    </UserMessageBubble>
                  );
                }
              }
              return null;
            }

            return null;
          })}

          {/* Waiting placeholder */}
          {showWaitingPlaceholder && (
            <AgentMessage isStreaming />
          )}

          {/* Compaction in-progress placeholder: normal Cebian Agent shell + grey italic status */}
          {isCompacting && <CompactionPlaceholder />}

          {/* Waiting for a backup restore: the turn has not started yet, Stop cancels it */}
          {waitingForRestore && <RestoreWaitPlaceholder />}

          {/* Error display */}
          {lastError && !isAgentRunning && (
            <div className="text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-lg px-3 py-2">
              {lastError}
            </div>
          )}

          {!sessionLoading && messages.length === 0 && !isAgentRunning && (
            <WelcomeScreen
              hasModel={canStartChat}
              onPickExample={(prompt) => inputRef.current?.fill(prompt)}
              onOpenSettings={() => onOpenSettings?.()}
            />
          )}
        </div>
      </ScrollArea>

        <ChatScrollControls
          isAtBottom={isAtBottom}
          onScrollToBottom={() => scrollToBottom({ force: true })}
          getViewport={getViewport}
          scrollToElement={scrollToElement}
        />

        <ChatSelectionToolbar getContainer={getViewport} onQuote={handleConversationQuote} />
      </div>

      <ChatInput
        ref={inputRef}
        onSend={handleSend}
        onCancel={cancel}
        isAgentRunning={effectiveRunning}
        onOpenSettings={onOpenSettings}
        userHistory={userHistory}
        sessionId={isNewChat ? activeSessionId : routeSessionId ?? null}
        model={turnModel}
        thinkingLevel={turnThinking}
        onModelChange={handleModelChange}
        onThinkingChange={handleThinkingChange}
        contextUsage={contextUsage}
        agentBusy={isAgentRunning}
        onCompact={compact}
        onDispatchingChange={setComposerDispatching}
        queue={queue}
        queuePaused={queuePaused}
        onRemoveQueued={removeQueued}
        onTakeQueued={takeQueued}
        onSendQueuedNow={sendQueuedNow}
      />

      {fileDrop.isOver && (
        // 纯视觉提示：pointer-events-none 让拖放事件照常落到下面的区域上
        <div
          aria-hidden
          className="pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/60 bg-background/85 text-sm text-primary backdrop-blur-[1px]"
        >
          <Paperclip className="size-5" />
          {t('chat.composer.dropFiles')}
        </div>
      )}
    </div>
  );
}
