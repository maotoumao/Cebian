// 技能脚本运行的中继（offscreen 侧）：background ↔ 每次运行独占的沙箱 iframe。
//
// - background 发来 `sandbox:run` → 为这个 run id 新建一个沙箱实例（见 sandbox-frame）。
// - background 发往沙箱的回包（`*_result`）按消息里的 run id 只投递给该 run 的实例。
// - 沙箱发来的消息只认它自己那个 run id：实例 A 发出带 B 的 id 的消息一律丢弃，因此无法
//   借用别的 run 在 background 登记的权限。出站类型也走白名单。
// - 收到 `run_result` 或 background 的 `sandbox:dispose`（超时 / 中止 / 发送失败）即销毁实例。
// - 兜底：background SW 中途被回收（pendingRuns 丢失）或 dispose 丢失时不会再有人通知，
//   故每个实例另设存活上限，到时自动销毁，避免死循环脚本的 iframe 在 offscreen 里越积越多。
//
// 不碰 DOM：实例由注入的 `createFrame` 创建，便于单测路由与 id 校验。

import { SKILL_RUN_TIMEOUT_MS } from '@/lib/tools/skill-run-timeout';
import type { SandboxFrame, SandboxMessage } from './sandbox-frame';

/** background → 沙箱：调用回包，按 run id 路由到对应实例。 */
const RESULT_TYPES = new Set([
  'sandbox:chrome_result',
  'sandbox:page_exec_result',
  'sandbox:vfs_result',
  'sandbox:bg_fetch_result',
]);

/** 沙箱 → background：允许转发的请求 / 结果类型。 */
const OUTBOUND_TYPES = new Set([
  'sandbox:chrome_call',
  'sandbox:page_exec',
  'sandbox:vfs_call',
  'sandbox:bg_fetch',
  'sandbox:run_result',
]);

/** 实例存活上限：background 侧超时再留一点余量，正常情况下由 background 先 dispose。 */
const RUN_LIFETIME_LIMIT_MS = SKILL_RUN_TIMEOUT_MS + 30 * 1000;

/** 记住多少个已结束的 run id，用来拒绝「dispose 先到、run 后到」的迟到启动。 */
const ENDED_RUN_MEMORY = 256;

interface SkillRunRelayDeps {
  createFrame(onMessage: (msg: SandboxMessage) => void): SandboxFrame;
  sendToBackground(msg: SandboxMessage): void;
}

interface SkillRunRelay {
  /** 处理一条来自 background 的 `sandbox:*` 消息；不属于本中继的类型返回 false。 */
  handleFromBackground(msg: SandboxMessage): boolean;
}

function createSkillRunRelay(deps: SkillRunRelayDeps): SkillRunRelay {
  const runs = new Map<string, { frame: SandboxFrame; timer: ReturnType<typeof setTimeout> }>();
  // 已结束（含被 dispose 但尚未启动）的 run id；按插入顺序淘汰最旧的。
  const ended = new Set<string>();

  const dispose = (runId: string) => {
    const run = runs.get(runId);
    if (run) {
      clearTimeout(run.timer);
      run.frame.dispose();
      runs.delete(runId);
    }
    ended.add(runId);
    if (ended.size > ENDED_RUN_MEMORY) ended.delete(ended.values().next().value as string);
  };

  const fromSandbox = (runId: string, msg: SandboxMessage) => {
    // 实例只能代表自己的 run 说话；冒用别的 run id、或 run 已结束后的迟到消息一律丢弃。
    if (msg.id !== runId || !runs.has(runId)) return;
    if (!OUTBOUND_TYPES.has(msg.type)) return;
    deps.sendToBackground(msg);
    if (msg.type === 'sandbox:run_result') dispose(runId);
  };

  return {
    handleFromBackground(msg) {
      const runId = typeof msg.id === 'string' && msg.id ? msg.id : null;
      if (msg.type === 'sandbox:run') {
        // 同一 run id 只允许启动一次（重放、或已被 dispose 的 run 迟到启动都不新建实例）。
        if (!runId || runs.has(runId) || ended.has(runId)) return true;
        const frame = deps.createFrame((out) => fromSandbox(runId, out));
        const timer = setTimeout(() => dispose(runId), RUN_LIFETIME_LIMIT_MS);
        runs.set(runId, { frame, timer });
        frame.post(msg);
        return true;
      }
      if (RESULT_TYPES.has(msg.type)) {
        if (runId) runs.get(runId)?.frame.post(msg);
        return true;
      }
      if (msg.type === 'sandbox:dispose') {
        if (runId) dispose(runId);
        return true;
      }
      return false;
    },
  };
}

export { createSkillRunRelay };
