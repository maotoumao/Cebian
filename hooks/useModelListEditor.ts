import { useRef, useState } from 'react';
import type { CustomModelDef } from '@/lib/persistence/storage';
import { applyFetchedSelection } from '@/lib/providers/custom-models';
import { t } from '@/lib/i18n';

interface ModelListEditorOptions<M extends CustomModelDef> {
  /** 当前模型列表（受控：自定义提供商表单传草稿，内置厂商的额外模型传存储值）。 */
  models: M[];
  /**
   * 以「更新函数」提交改动，由调用方套在它手里最新的列表上：草稿直接交给 React setState；
   * 额外模型即改即存，调用方据此对存储里的最新值做读改写——`models` 只是渲染时的快照，另一个
   * 设置标签页可能已经写入了新配置，拿快照整表回写会把它冲掉（#68）。`key` 标出「改同一模型的
   * 同一组字段」的更新（如连续输入），调用方可把尚未写入的同键更新合并。
   */
  onModelsChange: (update: (models: M[]) => M[], key?: string) => void;
  /** 新加入列表的模型（手动添加 / 远端勾选）的初始配置。 */
  createModel: (modelId: string) => M;
}

/** 一次「自动获取」的结果：远端 id + 这次获取绑定的新模型构造方式。 */
interface FetchedModels<M> {
  remoteIds: string[];
  createModel: (modelId: string) => M;
}

/**
 * 模型列表（`ModelList`）的编辑逻辑：增删改、手动添加输入框、「自动获取」+ 勾选弹窗合并。
 * 自定义提供商表单与内置厂商的额外模型（#68）共用。列表本身受控，这里只持有输入框、
 * 拉取状态、勾选弹窗这些临时状态。
 */
function useModelListEditor<M extends CustomModelDef>({
  models,
  onModelsChange,
  createModel,
}: ModelListEditorOptions<M>) {
  const [manualModelId, setManualModelId] = useState('');
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [fetched, setFetched] = useState<FetchedModels<M> | null>(null);
  // 拉取代次：表单被重置 / 重新打开编辑、或端点参数变了，在途的拉取就作废——否则迟到的结果
  // 会在之后的表单里弹出上一个端点的模型勾选框（最长等 10 秒超时）。
  const fetchGenerationRef = useRef(0);

  const invalidateFetch = () => {
    fetchGenerationRef.current += 1;
    setFetching(false);
  };

  /**
   * 拉取远端模型 id，拿到后打开勾选弹窗；`fetchRemoteIds` 由调用方按各自的端点 / 鉴权实现。
   * `createFetched` 是这次获取勾选加入的模型的构造方式，在发起时绑定（额外模型借此固定
   * 发起时的参照模型，#68）；缺省用 `createModel`。
   */
  const fetchModels = async (
    fetchRemoteIds: () => Promise<string[]>,
    createFetched: (modelId: string) => M = createModel,
  ) => {
    const generation = ++fetchGenerationRef.current;
    setFetching(true);
    setFetchError('');
    try {
      const remoteIds = await fetchRemoteIds();
      if (generation !== fetchGenerationRef.current) return;
      // 不直接改列表：先让用户在弹窗里勾选（issue #86），确定时再按勾选合并
      setFetched({ remoteIds: [...new Set(remoteIds)], createModel: createFetched });
      setFetchError('');
    } catch {
      if (generation !== fetchGenerationRef.current) return;
      setFetchError(t('provider.form.fetchFailed'));
    } finally {
      if (generation === fetchGenerationRef.current) setFetching(false);
    }
  };

  /**
   * 确认勾选：只应用用户在弹窗里实际做出的增减（相对弹窗打开时的勾选），其余模型原样保留。
   * 弹窗开着时列表可能被外部改动（另一个设置标签页即时保存了额外模型），按「当前列表 vs
   * 远端全集」合并会把那些外部新加、但弹窗里没勾的模型删掉（#68）。
   */
  const confirmPicked = (selected: ReadonlySet<string>, initial: ReadonlySet<string>) => {
    const current = fetched;
    setFetched(null);
    if (!current) return;
    const changed = current.remoteIds.filter(id => selected.has(id) !== initial.has(id));
    // 没改动任何勾选：什么都不写
    if (changed.length === 0) return;
    // 按 modelId 合并：勾上的保留既有配置，没改动勾选的与不在远端结果里的（如手动添加的）不受影响
    onModelsChange(list => applyFetchedSelection(list, changed, selected, current.createModel));
  };

  const cancelPick = () => setFetched(null);

  /** 作废在途的拉取与尚未确认的勾选结果（端点、鉴权或绑定的参照变了）。 */
  const discardFetch = () => {
    invalidateFetch();
    setFetched(null);
    setFetchError('');
  };

  const addManualModel = () => {
    const id = manualModelId.trim();
    if (!id || models.some(m => m.modelId === id)) return;
    const model = createModel(id);
    onModelsChange(list => (list.some(m => m.modelId === id) ? list : [...list, model]));
    setManualModelId('');
  };

  const removeModels = (modelIds: string[]) => {
    const removed = new Set(modelIds);
    onModelsChange(list => list.filter(m => !removed.has(m.modelId)));
  };

  const changeModel = (modelId: string, patch: Partial<M>) =>
    onModelsChange(
      list => list.map(m => (m.modelId === modelId ? { ...m, ...patch } : m)),
      `field\n${modelId}\n${Object.keys(patch).sort().join(',')}`,
    );

  // 开关按渲染时看到的值算出目标值，提交「设为该值」：更新保持幂等，在存储回推与写入完成的
  // 先后不定时重复套用也不会来回翻转
  const toggleReasoning = (modelId: string) => {
    const model = models.find(m => m.modelId === modelId);
    if (model) changeModel(modelId, { reasoning: !model.reasoning } as Partial<M>);
  };

  const toggleImage = (modelId: string) => {
    const model = models.find(m => m.modelId === modelId);
    if (model) changeModel(modelId, { image: !model.image } as Partial<M>);
  };

  /** 清空输入框，并作废在途的拉取与勾选结果（不动列表本身）。 */
  const reset = () => {
    setManualModelId('');
    discardFetch();
  };

  return {
    manualModelId,
    setManualModelId,
    fetching,
    fetchError,
    pickerRemoteIds: fetched?.remoteIds ?? null,
    fetchModels,
    confirmPicked,
    cancelPick,
    discardFetch,
    addManualModel,
    removeModels,
    changeModel,
    toggleReasoning,
    toggleImage,
    invalidateFetch,
    reset,
  };
}

export { useModelListEditor };
