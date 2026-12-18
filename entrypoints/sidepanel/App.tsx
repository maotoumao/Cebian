import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, matchPath, useNavigate, useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { DialogOutlet } from '@/components/dialogs/outlet';
import { ConfirmOutlet } from '@/components/dialogs/confirm-outlet';
import { UpdateNoticeOutlet } from '@/components/dialogs/update-notice-outlet';
import { Header } from '@/components/layout/Header';
import { HistoryPanel } from '@/components/layout/HistoryPanel';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useChangelogOnUpdate } from '@/hooks/useChangelogOnUpdate';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { useFileDropGuard } from '@/hooks/useFileDropZone';
import type { MessageFocus } from '@/hooks/useMessageFocus';
import { themePreference } from '@/lib/persistence/storage';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { t } from '@/lib/i18n';
import { ChatPage, type ChatLocationState } from './pages/chat';
import { useSidePanelToggle } from './useSidePanelToggle';
import { useSidePanelHandoff } from './useSidePanelHandoff';
import { useReturnToChatOnQuote } from './useSidePanelQuotes';
import { useReturnToChatOnQuickPrompt } from './useSidePanelQuickPrompts';

// Lazy-load Settings: pulls in CodeMirror, react-arborist, lightning-fs,
// all provider/MCP forms, etc. — a large chunk that's only needed once
// the user opens /settings. Keeping it out of the sidepanel's initial
// bundle is the single biggest first-paint win.
const SettingsRoutes = lazy(() =>
  import('./pages/settings').then(m => ({ default: m.SettingsRoutes })),
);

/** Resolve 'system' to the actual theme based on OS preference (defaults to 'light'). */
function resolveTheme(pref: 'dark' | 'light' | 'system'): 'dark' | 'light' {
  if (pref !== 'system') return pref;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(resolved: 'dark' | 'light') {
  document.documentElement.setAttribute('data-theme', resolved);
}

/**
 * 最近访问过的聊天路由，退出设置时回到这里；缺省 /chat/new 兜底首次进设置的情况。
 * 放在模块级而非 useRef：在设置里切换界面语言会让 App 整体 remount（见 LocaleRoot），
 * ref 会被重置成 /chat/new，「返回」就丢了原会话。
 */
let lastChatPath = '/chat/new';

function App() {
  const [theme, setTheme] = useStorageItem(themePreference, 'system');
  const [themeReady, setThemeReady] = useState(false);
  // 对话区字号 / 字体：与主题一样先读出再渲染，避免首帧按默认字号画完再跳变
  const appearance = useChatAppearance();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [chatTitle, setChatTitle] = useState('');

  const navigate = useNavigate();
  const location = useLocation();

  // 参与悬浮球的 open/close toggle：上报开启态 + 订阅「自关」指令。
  useSidePanelToggle();

  // 「在侧边栏继续」交接：仅当 handoff 的 windowId 命中本窗口时跳转（多窗口不误跳）。
  const goToSession = useCallback(
    (sessionId: string) => navigate(`/chat/${sessionId}`),
    [navigate],
  );
  useSidePanelHandoff(goToSession);

  // 划词「引用提问」（#70）送达本窗口时，若停在设置页等非聊天页，先回到最近的聊天页
  //（引用由聊天页挂载时取走）。当前路径放进 ref，回调保持稳定，订阅不随路由切换重建。
  // MemoryRouter 下 navigate 也随路径变，同样经 ref 读最新的。
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const returnToChat = useCallback(() => {
    if (!pathnameRef.current.startsWith('/chat/')) navigateRef.current(lastChatPath, { replace: true });
  }, []);
  useReturnToChatOnQuote(returnToChat);
  // 快捷键 / 右键菜单「总结当前页」（#95）送达时，停在非聊天页就直接去新对话（提问由聊天页发出，
  // 已在聊天页时由它自己切到新对话）。
  const goToNewChatForQuickPrompt = useCallback(() => {
    if (!pathnameRef.current.startsWith('/chat/')) navigateRef.current('/chat/new', { replace: true });
  }, []);
  useReturnToChatOnQuickPrompt(goToNewChatForQuickPrompt);

  // 记住最近访问过的聊天路由（/chat/new 或 /chat/:sessionId），供退出设置时回到原处。
  useEffect(() => {
    if (location.pathname.startsWith('/chat/')) {
      lastChatPath = location.pathname;
    }
  }, [location.pathname]);

  // 侧边栏打开后，若后台在升级时留了「待展示更新日志」标记，则打开更新日志页。
  useChangelogOnUpdate();

  // 文件拖放兜底：拖放区以外松开文件不让浏览器打开它；同时给内部拖动打标记（见 hook）。
  useFileDropGuard();

  // Load theme from storage before first render
  useEffect(() => {
    themePreference.getValue().then((val) => {
      applyTheme(resolveTheme(val ?? 'system'));
      setThemeReady(true);
    });
  }, []);

  // Sync theme changes after initial load
  useEffect(() => {
    if (!themeReady) return;
    applyTheme(resolveTheme(theme));
  }, [theme, themeReady]);

  // Listen for OS theme changes when in 'system' mode
  useEffect(() => {
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => applyTheme(e.matches ? 'dark' : 'light');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [theme]);

  const toggleTheme = () => {
    const next = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
    setTheme(next);
  };

  const handleNewChat = useCallback(() => {
    // If already on /chat/new, do nothing
    if (location.pathname === '/chat/new') return;
    setChatTitle('');
    navigate('/chat/new');
  }, [location.pathname, navigate]);

  const handleSelectSession = useCallback((sessionId: string, focus?: MessageFocus) => {
    setHistoryOpen(false);
    // 从搜索结果打开（issue #101）：定位目标随导航 state 交给聊天页。
    const state: ChatLocationState | undefined = focus ? { focus } : undefined;
    // If we're already viewing this session, do nothing — clearing chatTitle
    // and navigate-to-same-path would wipe the header without triggering a
    // resubscribe/IPC roundtrip to repopulate it.
    // 例外：带定位目标时仍要导航（同一路径、新的 location.key），聊天页据此在当前会话里定位；
    // 用 replace，免得同一会话在历史栈里叠出一串重复条目。标题不动——会话没换。
    if (location.pathname === `/chat/${sessionId}`) {
      if (state) navigate(`/chat/${sessionId}`, { state, replace: true });
      return;
    }
    setChatTitle('');
    navigate(`/chat/${sessionId}`, { state });
  }, [location.pathname, navigate]);

  const handleDeleteSession = useCallback((deletedId: string) => {
    // If the deleted session is the one currently open, redirect to new chat
    if (location.pathname === `/chat/${deletedId}`) {
      navigate('/chat/new', { replace: true });
    }
  }, [location.pathname, navigate]);

  // 页头改名：当前路由上的会话 id（/chat/new 不可改名）。走 sessionListChannel 复用同一条
  // 端口。**不做乐观更新**：页头由后台成功后的 session_renamed 广播驱动（hook →
  // sessionTitle → onTitleChange）；失败时页头自然停在旧标题上，这就是回滚——历史面板
  // 关着时它的失败 toast 没人听，页头若乐观改了就再没机会纠正。
  const currentSessionId = matchPath('/chat/:sessionId', location.pathname)?.params.sessionId;
  const canRename = !!currentSessionId && currentSessionId !== 'new' && chatTitle !== '';
  const handleRenameTitle = useCallback((title: string) => {
    if (!currentSessionId || currentSessionId === 'new') return;
    if (!sessionListChannel.rename(currentSessionId, title)) {
      toast.error(t('chat.session.notConnected'));
    }
  }, [currentSessionId]);

  // 退出设置：回到进设置前的聊天路由（记不到则 /chat/new 兜底）。
  const handleExitSettings = useCallback(() => {
    navigate(lastChatPath, { replace: true });
  }, [navigate]);

  if (!themeReady || !appearance) return null;

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex flex-col h-screen overflow-hidden relative" style={chatAppearanceStyle(appearance)}>
        {!location.pathname.startsWith('/settings') && (
          <Header
            title={chatTitle}
            onRename={canRename ? handleRenameTitle : undefined}
            isNewChat={location.pathname === '/chat/new'}
            theme={theme}
            onToggleTheme={toggleTheme}
            onOpenSettings={() => navigate('/settings')}
            onNewChat={handleNewChat}
            onOpenHistory={() => setHistoryOpen(true)}
          />
        )}

        <Routes>
          <Route path="/chat/new" element={<ChatPage onOpenSettings={() => navigate('/settings')} onTitleChange={setChatTitle} />} />
          <Route path="/chat/:sessionId" element={<ChatPage onOpenSettings={() => navigate('/settings')} onTitleChange={setChatTitle} />} />
          <Route
            path="/settings/*"
            element={
              <Suspense fallback={null}>
                <SettingsRoutes basePath="/settings" showBackButton showOpenInTab onBack={handleExitSettings} />
              </Suspense>
            }
          />
          <Route path="*" element={<Navigate to="/chat/new" replace />} />
        </Routes>

        <HistoryPanel
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          onSelectSession={handleSelectSession}
          onDeleteSession={handleDeleteSession}
        />

        <Toaster theme={resolveTheme(theme)} />
        <DialogOutlet />
        <ConfirmOutlet />
        <UpdateNoticeOutlet />
      </div>
    </TooltipProvider>
  );
}

export default App;
