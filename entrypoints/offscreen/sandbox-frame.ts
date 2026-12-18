// 一次性沙箱 iframe（offscreen 侧）：创建、等 ready、只收自己那个 iframe 的消息、销毁。
//
// 技能脚本与划词后处理脚本都用它：**每次执行一个独立 iframe**。sandbox.html 是 manifest
// 声明的沙箱页，每个实例都是独立的 opaque origin、独立的全局环境——一个脚本挂的 message
// 监听、改写的原型都碰不到另一次执行；跨 iframe 只能 postMessage，而 sandbox 侧只接受直接
// 宿主（offscreen）发来的协议消息。长期共享的单个 iframe 做不到这一点：先跑的脚本能截到
// 后续执行的 `sandbox:run` 信封并冒用其 run id 借权。

/** 沙箱与宿主之间的协议消息（形状由各调用方自行收窄）。 */
type SandboxMessage = { type: string; [key: string]: unknown };

interface SandboxFrame {
  /** 发给该沙箱实例；`sandbox:ready` 之前先排队，ready 后按序冲刷。销毁后静默丢弃。 */
  post(msg: SandboxMessage): void;
  /** 移除 iframe 与监听、丢弃排队消息。幂等。 */
  dispose(): void;
}

/**
 * 新建一个隐藏的沙箱 iframe。`onMessage` 只会收到**来自这个 iframe** 的协议消息
 * （`sandbox:ready` 由本模块消化，不转交；重复的 ready——脚本可以自己伪造——被忽略）。
 */
function createSandboxFrame(onMessage: (msg: SandboxMessage) => void): SandboxFrame {
  const frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL('/sandbox.html');
  frame.style.display = 'none';

  let ready = false;
  let disposed = false;
  const queue: SandboxMessage[] = [];

  const listener = (event: MessageEvent) => {
    if (disposed || event.source !== frame.contentWindow) return;
    const msg = event.data as SandboxMessage | null;
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'sandbox:ready') {
      if (ready) return;
      ready = true;
      for (const queued of queue) frame.contentWindow?.postMessage(queued, '*');
      queue.length = 0;
      return;
    }
    onMessage(msg);
  };

  window.addEventListener('message', listener);
  document.body.appendChild(frame);

  return {
    post(msg) {
      if (disposed) return;
      if (ready) frame.contentWindow?.postMessage(msg, '*');
      else queue.push(msg);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      queue.length = 0;
      window.removeEventListener('message', listener);
      frame.remove();
    },
  };
}

export type { SandboxMessage, SandboxFrame };
export { createSandboxFrame };
