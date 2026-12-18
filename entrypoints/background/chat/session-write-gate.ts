/**
 * 会话写入的读写门（issue #101）：备份恢复与平常的会话写入互斥。
 *
 * - 共享：平常的会话写入（发送 / 重试 / 编辑的准备与派发、压缩、切分支、删除、改名、分叉、
 *   置顶归档、自动标题、划词「在侧边栏继续」建会话……）。互相不排斥；有恢复待进入或进行中
 *   时**等待**它结束再继续，不报错——页面不必为「被拒绝」做回滚。
 * - 独占：备份恢复。登记后新的共享一律等待；多个恢复串行。
 *
 * 共享计数只包住短操作（一次写入、一次派发前的准备）。已经派发出去、正在跑的回复**不**
 * 持有共享计数，否则恢复要等整轮回复结束；它们由恢复的「停止并等待」处理
 * （见 sessionManager.beginRestore）。共享操作之间不能嵌套：外层持有计数时内层等待独占，
 * 而独占又在等外层归零，会互相卡死。
 *
 * 等待在途共享归零由恢复方轮询 `sharedCount`（与停止会话的等待共用一个期限），本模块
 * 不提供带超时的等待。
 */

/** 离开函数，幂等。 */
type Leave = () => void;

class SessionWriteGate {
  private shared = 0;
  /** 已登记的独占（等待中 + 持有中）。大于 0 时新的共享等待。 */
  private exclusive = 0;
  /** 独占之间的串行链。 */
  private exclusiveTail: Promise<void> = Promise.resolve();
  private openWaiters: (() => void)[] = [];

  /**
   * 进入共享，返回离开函数。门开着时**同步**计数（async 函数在第一个 await 之前同步执行）：
   * 调用方在同一同步段里先查 `closed` 再进入，两者之间不会被独占插进来。
   */
  async enterShared(): Promise<Leave> {
    while (this.exclusive > 0) await this.whenOpen();
    this.shared++;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.shared--;
    };
  }

  /** 在共享计数内执行 `op`，结束（含抛错）时离开。 */
  async withShared<T>(op: () => Promise<T>): Promise<T> {
    const leave = await this.enterShared();
    try {
      return await op();
    } finally {
      leave();
    }
  }

  /** 等到没有独占登记。醒来后调用方仍要同步复查 `closed`：期间可能又登记了新的独占。 */
  whenOpen(): Promise<void> {
    if (this.exclusive === 0) return Promise.resolve();
    return new Promise((resolve) => this.openWaiters.push(resolve));
  }

  /**
   * 登记独占（立即生效：之后的共享都等待），串行等前一个独占离开后返回离开函数。在途的
   * 共享由调用方等 `sharedCount` 归零。
   */
  async enterExclusive(): Promise<Leave> {
    this.exclusive++;
    const previous = this.exclusiveTail;
    let release!: () => void;
    this.exclusiveTail = new Promise((resolve) => { release = resolve; });
    await previous;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.exclusive--;
      release();
      if (this.exclusive === 0) {
        const waiters = this.openWaiters.splice(0);
        for (const wake of waiters) wake();
      }
    };
  }

  /** 有独占登记（待进入或持有）。 */
  get closed(): boolean {
    return this.exclusive > 0;
  }

  /** 在途共享操作数。 */
  get sharedCount(): number {
    return this.shared;
  }
}

// ─── Public API ───

export const sessionWriteGate = new SessionWriteGate();
