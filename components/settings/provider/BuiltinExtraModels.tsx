import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { Api, Model } from '@earendil-works/pi-ai';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ModelList } from '@/components/settings/provider/ModelList';
import { useModelListEditor } from '@/hooks/useModelListEditor';
import type { BuiltinExtraModelDef } from '@/lib/persistence/storage';
import { fetchRemoteModels } from '@/lib/providers/custom-models';
import { suggestReferenceModel } from '@/lib/providers/extra-models';
import { cn } from '@/lib/utils';
import { t } from '@/lib/i18n';

/** 「从远端获取」走 OpenAI 兼容的 `GET {baseUrl}/models`，只有这两种协议的参照模型能用。 */
const FETCHABLE_APIS: ReadonlySet<string> = new Set(['openai-completions', 'openai-responses']);

/** 以某个参照模型新建一条额外模型；推理 / 多模态的初始值取自参照模型，用户可再改。 */
function newExtraModel(modelId: string, reference: Model<Api>): BuiltinExtraModelDef {
  return {
    modelId,
    name: modelId,
    reasoning: reference.reasoning,
    image: reference.input.includes('image'),
    referenceModelId: reference.id,
  };
}

/**
 * 参照模型下拉（新模型的默认参照与每行的参照共用）。目录可能很大（OpenRouter 四百多个），
 * 每行一份完整选项会成倍放大渲染量，所以只在展开时构造全部选项，收起时只放当前值供显示。
 */
function ReferenceSelect({
  catalog,
  value,
  onChange,
  invalid,
  label,
  className,
}: {
  catalog: Model<Api>[];
  /** 当前参照的 id；不在目录里时传空串显示占位。 */
  value: string;
  onChange: (modelId: string) => void;
  invalid?: boolean;
  label: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const options = open ? catalog.map(m => m.id) : value ? [value] : [];
  return (
    <Select value={value} onValueChange={onChange} open={open} onOpenChange={setOpen}>
      <SelectTrigger
        size="sm"
        aria-label={label}
        aria-invalid={invalid || undefined}
        className={cn('min-w-0 max-w-[60%] bg-background font-mono', className)}
      >
        <SelectValue placeholder={t('provider.extraModels.chooseReference')} />
      </SelectTrigger>
      <SelectContent>
        {options.map(id => (
          <SelectItem key={id} value={id} className="font-mono text-xs">
            {id}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

interface BuiltinExtraModelsProps {
  /** 该厂商的目录模型（参照模型只能从这里选）。 */
  catalog: Model<Api>[];
  /** 该厂商已保存的 API Key；「从远端获取」用它鉴权。 */
  apiKey: string | undefined;
  /** 已规整的额外模型列表。 */
  models: BuiltinExtraModelDef[];
  /** 以更新函数提交改动，由调用方套在存储里的最新列表上（见 `useModelListEditor`）。 */
  onChange: (update: (models: BuiltinExtraModelDef[]) => BuiltinExtraModelDef[], key?: string) => void;
}

/**
 * 内置 API Key 厂商的「额外模型」（#68）：目录里还没有的模型，手动填 id 或从厂商的
 * `/models` 勾选加入，请求格式沿用所选的参照模型。即改即存（列表直接写存储）。
 */
export function BuiltinExtraModels({ catalog, apiKey, models, onChange }: BuiltinExtraModelsProps) {
  const catalogIds = useMemo(() => new Set(catalog.map(m => m.id)), [catalog]);
  // 新模型的参照：用户在下拉里选过就用选的，否则按手动输入的 id 给推荐（输入为空时是目录第一个）
  const [chosenReferenceId, setChosenReferenceId] = useState<string | null>(null);

  const editor = useModelListEditor<BuiltinExtraModelDef>({
    models,
    onModelsChange: onChange,
    // 手动添加时（事件里）调用，此时的参照就是界面上显示的那个
    createModel: (modelId: string): BuiltinExtraModelDef => newExtraModel(modelId, currentReference()),
  });

  const referenceId: string =
    (chosenReferenceId && catalogIds.has(chosenReferenceId) ? chosenReferenceId : undefined) ??
    suggestReferenceModel(editor.manualModelId, catalog) ??
    '';
  const reference: Model<Api> | undefined = catalog.find(m => m.id === referenceId);
  const showFetch = !!reference && FETCHABLE_APIS.has(reference.api);
  function currentReference(): Model<Api> {
    return reference ?? catalog[0];
  }

  // 一次远端获取绑定发起时的参照与 Key：两者任一变了（含输入 id 让推荐参照变了），在途的
  // 获取与尚未确认的勾选结果一并作废，免得把 A 接口的模型按 B 协议保存
  const fetchBinding = `${reference?.id ?? ''}\n${apiKey ?? ''}`;
  // editor 每次渲染都是新对象，只按绑定内容触发
  useEffect(() => {
    editor.discardFetch();
  }, [fetchBinding]);

  // 目录里已有的 id 不必再加（加了也会被目录覆盖）
  const handleAddManualModel = () => {
    const id = editor.manualModelId.trim();
    if (catalogIds.has(id)) {
      toast.info(t('provider.extraModels.alreadyIncluded', [id]));
      return;
    }
    editor.addManualModel();
  };

  const handleFetchModels = () => {
    if (!reference || !apiKey || !showFetch) return;
    const boundReference = reference;
    void editor.fetchModels(
      async () => {
        const remote = await fetchRemoteModels(boundReference.baseUrl, apiKey, boundReference.headers);
        return remote.map(r => r.id);
      },
      modelId => newExtraModel(modelId, boundReference),
    );
  };

  // 留空时沿用参照模型的上下文窗口 / 最大输出（参照已下架时退回自定义模型的默认值显示）
  const tokenDefaultsOf = (model: BuiltinExtraModelDef) => {
    const ref = catalog.find(m => m.id === model.referenceModelId);
    return ref ? { contextWindow: ref.contextWindow, maxTokens: ref.maxTokens } : undefined;
  };

  const renderNote = (model: BuiltinExtraModelDef) => {
    const referenceOk = catalogIds.has(model.referenceModelId);
    return (
      <div className="space-y-1 pb-1.5">
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-[0.6rem] text-muted-foreground">{t('provider.extraModels.referenceShort')}</span>
          <ReferenceSelect
            catalog={catalog}
            value={referenceOk ? model.referenceModelId : ''}
            onChange={referenceModelId => editor.changeModel(model.modelId, { referenceModelId })}
            invalid={!referenceOk}
            label={t('provider.extraModels.referenceFor', [model.modelId])}
            className="data-[size=sm]:h-6 px-2 text-[0.65rem]"
          />
        </div>
        {!referenceOk && (
          <p className="text-[0.6rem] text-destructive">
            {t('provider.extraModels.referenceMissing', [model.referenceModelId])}
          </p>
        )}
        {catalogIds.has(model.modelId) && (
          <p className="text-[0.6rem] text-amber-500">{t('provider.extraModels.shadowed')}</p>
        )}
      </div>
    );
  };

  return (
    <Accordion type="single" collapsible>
      <AccordionItem value="extra-models" className="border-0">
        <AccordionTrigger className="py-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:no-underline">
          {t('provider.extraModels.title', [String(models.length)])}
        </AccordionTrigger>
        <AccordionContent className="pb-1">
          <div className="space-y-2 rounded-md border border-border p-2.5">
            <p className="text-[0.65rem] text-muted-foreground">{t('provider.extraModels.hint')}</p>
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs">{t('provider.extraModels.reference')}</Label>
              <ReferenceSelect
                catalog={catalog}
                value={referenceId}
                onChange={setChosenReferenceId}
                label={t('provider.extraModels.reference')}
                className="data-[size=sm]:h-7 text-xs"
              />
            </div>
            <p className="text-[0.6rem] text-muted-foreground">
              {showFetch && !apiKey ? t('provider.extraModels.fetchNeedsKey') : t('provider.extraModels.referenceHint')}
            </p>
            <ModelList
              models={models}
              showFetch={showFetch}
              canFetch={!!apiKey}
              fetching={editor.fetching}
              fetchError={editor.fetchError}
              pickerRemoteIds={editor.pickerRemoteIds}
              pickerIncludedIds={catalogIds}
              showThinkingFormat={false}
              renderNote={renderNote}
              tokenDefaultsOf={tokenDefaultsOf}
              manualModelId={editor.manualModelId}
              onManualModelIdChange={editor.setManualModelId}
              onFetchModels={handleFetchModels}
              onConfirmPicked={editor.confirmPicked}
              onCancelPick={editor.cancelPick}
              onAddManualModel={handleAddManualModel}
              onRemoveModels={editor.removeModels}
              onToggleReasoning={editor.toggleReasoning}
              onToggleImage={editor.toggleImage}
              onModelFieldChange={editor.changeModel}
            />
          </div>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
