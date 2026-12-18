// 会话写入读写门（#101）：共享互不排斥、独占登记后新共享等待、独占串行、离开幂等。
import { describe, expect, it } from 'vitest';
import { sessionWriteGate } from './session-write-gate';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('sessionWriteGate', () => {
  it('门开着时共享同步进入：调用后立即计数，多个共享互不排斥；离开幂等', async () => {
    const entering = [sessionWriteGate.enterShared(), sessionWriteGate.enterShared()];
    expect(sessionWriteGate.sharedCount).toBe(2);
    const [a, b] = await Promise.all(entering);
    a();
    a();
    expect(sessionWriteGate.sharedCount).toBe(1);
    b();
    expect(sessionWriteGate.sharedCount).toBe(0);
  });

  it('独占登记后新共享等待，独占离开后才进入；在途共享不受影响，由独占方等它归零', async () => {
    const inFlight = await sessionWriteGate.enterShared();
    const leaveExclusive = await sessionWriteGate.enterExclusive();
    expect(sessionWriteGate.closed).toBe(true);
    // 独占已登记但在途共享仍在：计数由恢复方轮询
    expect(sessionWriteGate.sharedCount).toBe(1);
    let entered = false;
    const later = sessionWriteGate.enterShared().then((leave) => { entered = true; return leave; });
    await tick();
    expect(entered).toBe(false);
    expect(sessionWriteGate.sharedCount).toBe(1);
    inFlight();
    expect(sessionWriteGate.sharedCount).toBe(0);
    await tick();
    expect(entered).toBe(false);
    leaveExclusive();
    expect(sessionWriteGate.closed).toBe(false);
    const leave = await later;
    expect(entered).toBe(true);
    expect(sessionWriteGate.sharedCount).toBe(1);
    leave();
  });

  it('连续的独占串行：第二个等第一个离开才拿到；期间新共享一直等到两个都离开', async () => {
    const first = await sessionWriteGate.enterExclusive();
    let secondIn = false;
    const second = sessionWriteGate.enterExclusive().then((leave) => { secondIn = true; return leave; });
    let sharedIn = false;
    const shared = sessionWriteGate.enterShared().then((leave) => { sharedIn = true; return leave; });
    await tick();
    expect(secondIn).toBe(false);
    first();
    first();
    const leaveSecond = await second;
    expect(secondIn).toBe(true);
    // 第一个离开时还有第二个登记着：共享继续等
    await tick();
    expect(sharedIn).toBe(false);
    expect(sessionWriteGate.closed).toBe(true);
    leaveSecond();
    (await shared)();
    expect(sharedIn).toBe(true);
    expect(sessionWriteGate.closed).toBe(false);
    expect(sessionWriteGate.sharedCount).toBe(0);
  });

  it('withShared：操作抛错也离开，结果与错误原样传出', async () => {
    await expect(sessionWriteGate.withShared(async () => {
      expect(sessionWriteGate.sharedCount).toBe(1);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(sessionWriteGate.sharedCount).toBe(0);
    await expect(sessionWriteGate.withShared(async () => 42)).resolves.toBe(42);
    expect(sessionWriteGate.sharedCount).toBe(0);
  });

  it('whenOpen：没有独占时立即完成，有独占时等它离开', async () => {
    await sessionWriteGate.whenOpen();
    const leave = await sessionWriteGate.enterExclusive();
    let open = false;
    const waiting = sessionWriteGate.whenOpen().then(() => { open = true; });
    await tick();
    expect(open).toBe(false);
    leave();
    await waiting;
    expect(open).toBe(true);
  });
});
