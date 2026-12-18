import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { StorageItem } from '@/hooks/useStorageItem';
import { connectOptimisticUpdates, type ConnectedOptimisticUpdates } from '@/lib/optimistic-updates';

// 按存储项在页面内共享、常驻：组件卸载后排队中的写入仍在进行，重新挂载必须接上同一条写链与
// 显示值——各自建队列会让新队列拿旧读值去覆盖旧队列还没写完的修改。
const sharedItems = new WeakMap<object, ConnectedOptimisticUpdates<unknown>>();

/**
 * 取（必要时创建）存储项在本页面共享的覆盖层。`normalize` 以首次创建时传入的为准。
 * 仅为同目录单测导出；组件经 `useOptimisticStorageItem` 使用。
 */
function getSharedOptimisticItem<T>(
  item: StorageItem<T>,
  normalize: (raw: unknown) => T,
): ConnectedOptimisticUpdates<T> {
  const existing = sharedItems.get(item) as ConnectedOptimisticUpdates<T> | undefined;
  if (existing) return existing;
  const shared = connectOptimisticUpdates<T>(
    {
      get: () => item.getValue(),
      set: (value) => item.setValue(value),
      watch: (callback) => {
        item.watch(callback);
      },
    },
    normalize,
  );
  sharedItems.set(item, shared as ConnectedOptimisticUpdates<unknown>);
  return shared;
}

/**
 * 即改即存的存储项：返回「存储值 + 尚未写完的本地更新」的显示值与提交函数（见
 * `lib/optimistic-updates`）。提交同步生效，写入串行地对存储最新值做读改写，watch 回推的
 * 其它窗口修改会叠加上仍在排队的本地更新。同一页面内的所有使用方（包括重新挂载）共享同一份。
 *
 * 显示值在首次读到存储之前为 undefined：调用方据此在加载完成前禁止编辑，免得拿缺省值整表回写。
 * 存储里的原始值经 `normalize` 规整后才参与显示与读改写。写入失败交给挂载中的 `onError`。
 */
function useOptimisticStorageItem<T>(
  item: StorageItem<T>,
  normalize: (raw: unknown) => T,
  onError: (err: unknown) => void,
): [T | undefined, (update: (value: T) => T, key?: string) => void] {
  const shared = getSharedOptimisticItem(item, normalize);
  // 回调走 ref：调用方每次渲染传入的新函数不该让登记重建
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => shared.addErrorHandler((err) => onErrorRef.current(err)), [shared]);

  const view = useSyncExternalStore(shared.store.subscribe, () =>
    shared.isLoaded() ? shared.store.view() : undefined,
  );
  const apply = useCallback(
    (update: (value: T) => T, key?: string) => shared.store.apply(update, key),
    [shared],
  );
  return [view, apply];
}

export { getSharedOptimisticItem, useOptimisticStorageItem };
