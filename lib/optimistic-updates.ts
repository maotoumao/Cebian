// 即改即存数据的乐观覆盖层：界面显示「已知的存储值 + 依次套上尚未写完的更新」，用户操作同步
// 生效（输入框不丢字、光标不跳）；写入按顺序串行，每次都读存储里的最新值再套用该更新，另一个
// 窗口的修改会被合并进来而不是被整表覆盖。纯逻辑，不绑定具体存储，读写函数由调用方传入。
//
// 已知限制：队列只活在当前页面里。关闭页面时，排在在途写入之后、还没开始写的更新会随页面
// 销毁丢失（窗口为毫秒级，与直接 setValue 的即改即存同性质）。读改写之间也没有跨页面事务，
// 两个页面恰在同一刻写入时后写的覆盖先写的。

type Update<T> = (value: T) => T;

interface PendingUpdate<T> {
  update: Update<T>;
  /** 合并键：与队尾尚未开始写入的同键更新合并（同一字段的连续输入只写最后一次）。 */
  key?: string;
  started: boolean;
}

interface OptimisticUpdatesOptions<T> {
  /** 读存储里的最新值（调用方负责规整）。 */
  read: () => Promise<T>;
  write: (value: T) => Promise<void>;
  /** 某次写入失败：该更新已从队列移除，显示值回退到存储值叠加剩余更新。 */
  onError?: (err: unknown) => void;
}

interface OptimisticUpdates<T> {
  /** 当前显示值：已知存储值依次套上待写更新。 */
  view: () => T;
  /** 提交一次更新：立即反映到显示值，并排进串行写链。 */
  apply: (update: Update<T>, key?: string) => void;
  /** 存储值变了（watch 回推、首次读取）：以它为底重新叠加待写更新。 */
  setBase: (value: T) => void;
  subscribe: (listener: () => void) => () => void;
}

function createOptimisticUpdates<T>(initial: T, { read, write, onError }: OptimisticUpdatesOptions<T>): OptimisticUpdates<T> {
  let base = initial;
  let view = initial;
  const pending: PendingUpdate<T>[] = [];
  const listeners = new Set<() => void>();
  let chain: Promise<void> = Promise.resolve();

  const refresh = () => {
    view = pending.reduce((value, entry) => entry.update(value), base);
    for (const listener of listeners) listener();
  };

  const run = async (entry: PendingUpdate<T>) => {
    entry.started = true;
    try {
      // 读取放在开始写的这一刻：之前合并进来的更新、其它窗口的写入都以此为准
      const next = entry.update(await read());
      await write(next);
      base = next;
    } catch (err) {
      // 错误回调自己抛错也不能让写链卡死
      try {
        onError?.(err);
      } catch (handlerErr) {
        console.warn('[optimistic-updates] onError threw:', handlerErr);
      }
    } finally {
      pending.splice(pending.indexOf(entry), 1);
      refresh();
    }
  };

  const apply = (update: Update<T>, key?: string) => {
    const last = pending.at(-1);
    if (key !== undefined && last && !last.started && last.key === key) {
      last.update = update;
    } else {
      const entry: PendingUpdate<T> = { update, key, started: false };
      pending.push(entry);
      // run 自身不抛；末尾兜底 catch，保证后续更新永远能排上
      chain = chain.then(() => run(entry)).catch((err) => console.warn('[optimistic-updates] write chain error:', err));
    }
    refresh();
  };

  const setBase = (value: T) => {
    base = value;
    refresh();
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return { view: () => view, apply, setBase, subscribe };
}

/** 接入一个存储源所需的读、写、监听（原始值，规整由 `normalize` 负责）。 */
interface OptimisticSource<T> {
  get: () => Promise<unknown>;
  set: (value: T) => Promise<void>;
  watch: (callback: (raw: unknown) => void) => void;
}

interface ConnectedOptimisticUpdates<T> {
  store: OptimisticUpdates<T>;
  /** 是否已读到过存储（首次读取或 watch 回推）。 */
  isLoaded: () => boolean;
  /** 登记写入 / 首次读取失败的处理，返回注销函数。登记前发生、无人接收的错误会补发给首个登记者。 */
  addErrorHandler: (handle: (err: unknown) => void) => () => void;
}

/**
 * 把覆盖层接到一个存储源上：立即订阅 watch、发起首次读取（晚于 watch 回推时以回推为准），
 * 读写失败分发给已登记的错误处理。
 */
function connectOptimisticUpdates<T>(
  source: OptimisticSource<T>,
  normalize: (raw: unknown) => T,
): ConnectedOptimisticUpdates<T> {
  const handlers = new Set<(err: unknown) => void>();
  // 没有登记者时发生的错误（如首次读取失败时界面还没挂上）：留给首个登记者补发
  let undelivered: unknown[] = [];
  const deliver = (handle: (err: unknown) => void, err: unknown) => {
    try {
      handle(err);
    } catch (handlerErr) {
      console.warn('[optimistic-updates] error handler threw:', handlerErr);
    }
  };
  const reportError = (err: unknown) => {
    if (handlers.size === 0) {
      console.warn('[optimistic-updates] update failed:', err);
      undelivered.push(err);
      return;
    }
    for (const handle of handlers) deliver(handle, err);
  };

  const store = createOptimisticUpdates<T>(normalize(undefined), {
    read: async () => normalize(await source.get()),
    write: source.set,
    onError: reportError,
  });
  let loaded = false;
  let watched = false;
  const receive = (raw: unknown) => {
    loaded = true;
    store.setBase(normalize(raw));
  };
  source.watch((raw) => {
    watched = true;
    receive(raw);
  });
  source.get().then((raw) => {
    if (!watched) receive(raw);
  }, reportError);

  const addErrorHandler = (handle: (err: unknown) => void) => {
    handlers.add(handle);
    const pending = undelivered;
    undelivered = [];
    for (const err of pending) deliver(handle, err);
    return () => {
      handlers.delete(handle);
    };
  };

  return { store, isLoaded: () => loaded, addErrorHandler };
}

export { createOptimisticUpdates, connectOptimisticUpdates };
export type { ConnectedOptimisticUpdates };
