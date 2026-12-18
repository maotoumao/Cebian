import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxFrame, SandboxMessage } from './sandbox-frame';
import { createSkillRunRelay } from './skill-run-relay';

/** 假沙箱实例：记录收到的消息，并能模拟「沙箱向宿主发消息」。 */
interface FakeFrame extends SandboxFrame {
  received: SandboxMessage[];
  disposed: boolean;
  emit(msg: SandboxMessage): void;
}

function setup() {
  const frames: FakeFrame[] = [];
  const toBackground: SandboxMessage[] = [];
  const relay = createSkillRunRelay({
    createFrame(onMessage) {
      const frame: FakeFrame = {
        received: [],
        disposed: false,
        post(msg) { if (!this.disposed) this.received.push(msg); },
        dispose() { this.disposed = true; },
        emit(msg) { if (!this.disposed) onMessage(msg); },
      };
      frames.push(frame);
      return frame;
    },
    sendToBackground: (msg) => toBackground.push(msg),
  });
  return { relay, frames, toBackground };
}

const run = (id: string): SandboxMessage => ({ type: 'sandbox:run', id, code: '', args: {}, permissions: [] });

describe('createSkillRunRelay — 每次运行独立实例', () => {
  it('每个 sandbox:run 新建一个实例，并只把 run 信封投给它', () => {
    const { relay, frames } = setup();
    relay.handleFromBackground(run('a'));
    relay.handleFromBackground(run('b'));
    expect(frames).toHaveLength(2);
    expect(frames[0].received.map((m) => m.id)).toEqual(['a']);
    expect(frames[1].received.map((m) => m.id)).toEqual(['b']);
  });

  it('同一 run id 重放不新建实例', () => {
    const { relay, frames } = setup();
    relay.handleFromBackground(run('a'));
    relay.handleFromBackground(run('a'));
    expect(frames).toHaveLength(1);
    expect(frames[0].received).toHaveLength(1);
  });

  it('background 回包按 run id 只投递给对应实例；未知 id 丢弃', () => {
    const { relay, frames } = setup();
    relay.handleFromBackground(run('a'));
    relay.handleFromBackground(run('b'));
    relay.handleFromBackground({ type: 'sandbox:vfs_result', id: 'b', callId: 'c1' });
    relay.handleFromBackground({ type: 'sandbox:chrome_result', id: 'zzz', callId: 'c2' });
    expect(frames[0].received.map((m) => m.type)).toEqual(['sandbox:run']);
    expect(frames[1].received.map((m) => m.type)).toEqual(['sandbox:run', 'sandbox:vfs_result']);
  });

  it('实例冒用别的 run id 的消息被丢弃，不转发给 background', () => {
    const { relay, frames, toBackground } = setup();
    relay.handleFromBackground(run('a'));
    relay.handleFromBackground(run('b'));
    frames[0].emit({ type: 'sandbox:vfs_call', id: 'b', callId: 'x', scope: 'data', method: 'readFile', args: ['s'] });
    frames[0].emit({ type: 'sandbox:run_result', id: 'b', result: 'forged' });
    expect(toBackground).toEqual([]);
    // b 不受影响，仍存活
    expect(frames[1].disposed).toBe(false);
    frames[1].emit({ type: 'sandbox:vfs_call', id: 'b', callId: 'y', scope: 'data', method: 'readFile', args: ['s'] });
    expect(toBackground.map((m) => m.callId)).toEqual(['y']);
  });

  it('出站类型走白名单', () => {
    const { relay, frames, toBackground } = setup();
    relay.handleFromBackground(run('a'));
    frames[0].emit({ type: 'sandbox:run', id: 'a' });
    frames[0].emit({ type: 'sandbox:dispose', id: 'a' });
    frames[0].emit({ type: 'cebian:vfs:change', id: 'a' });
    expect(toBackground).toEqual([]);
  });

  it('run_result 转发后销毁实例，之后的迟到消息丢弃', () => {
    const { relay, frames, toBackground } = setup();
    relay.handleFromBackground(run('a'));
    frames[0].emit({ type: 'sandbox:run_result', id: 'a', result: 1 });
    expect(toBackground.map((m) => m.type)).toEqual(['sandbox:run_result']);
    expect(frames[0].disposed).toBe(true);
    relay.handleFromBackground({ type: 'sandbox:vfs_result', id: 'a', callId: 'late' });
    expect(frames[0].received).toHaveLength(1);
    // 已结束的 run id 不能再次启动
    relay.handleFromBackground(run('a'));
    expect(frames).toHaveLength(1);
  });

  it('background 发 sandbox:dispose（超时 / 中止）即销毁对应实例', () => {
    const { relay, frames } = setup();
    relay.handleFromBackground(run('a'));
    relay.handleFromBackground(run('b'));
    expect(relay.handleFromBackground({ type: 'sandbox:dispose', id: 'a' })).toBe(true);
    expect(frames[0].disposed).toBe(true);
    expect(frames[1].disposed).toBe(false);
  });

  it('dispose 先于 run 到达时，迟到的 run 不再建实例', () => {
    const { relay, frames } = setup();
    relay.handleFromBackground({ type: 'sandbox:dispose', id: 'a' });
    relay.handleFromBackground(run('a'));
    expect(frames).toHaveLength(0);
  });

  describe('存活上限', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('background 一直不通知时，实例到达存活上限后自动销毁', () => {
      vi.useFakeTimers();
      const { relay, frames, toBackground } = setup();
      relay.handleFromBackground(run('a'));
      vi.advanceTimersByTime(5 * 60 * 1000);
      expect(frames[0].disposed).toBe(false);
      vi.advanceTimersByTime(31 * 1000);
      expect(frames[0].disposed).toBe(true);
      frames[0].emit({ type: 'sandbox:run_result', id: 'a', result: 1 });
      expect(toBackground).toEqual([]);
    });

    it('正常结束会清掉兜底定时器', () => {
      vi.useFakeTimers();
      const { relay, frames } = setup();
      relay.handleFromBackground(run('a'));
      frames[0].emit({ type: 'sandbox:run_result', id: 'a', result: 1 });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('非本中继的消息类型返回 false；缺 id 的 run 不建实例', () => {
    const { relay, frames } = setup();
    expect(relay.handleFromBackground({ type: 'sandbox:ready' })).toBe(false);
    expect(relay.handleFromBackground({ type: 'sandbox:run' })).toBe(true);
    expect(frames).toHaveLength(0);
  });
});
