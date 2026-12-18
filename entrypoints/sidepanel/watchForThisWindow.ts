import { browser } from 'wxt/browser';

/**
 * 拿到侧边栏所在窗口的 id 后交给 `onWindow` 订阅（划词引用、待发提问等按窗口投递的握手共用）；
 * 返回清理函数。拿不到 id（极少见）就什么都不做。仅侧边栏 entrypoint 使用。
 */
function watchForThisWindow(onWindow: (windowId: number) => () => void): () => void {
  let cancelled = false;
  let cleanup = () => {};
  void browser.windows.getCurrent().then((win) => {
    if (cancelled || typeof win.id !== 'number') return;
    cleanup = onWindow(win.id);
  });
  return () => {
    cancelled = true;
    cleanup();
  };
}

export { watchForThisWindow };
