import { useId, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { AccordionItem, AccordionContent, AccordionTrigger } from '@/components/ui/accordion';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { CustomModelDef, ThinkingFormat } from '@/lib/persistence/storage';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from '@/lib/providers/custom-models';
import { formatCompactCount } from '@/lib/utils';
import { t } from '@/lib/i18n';

/** 把用户输入清成正整数 token；空/0/非法 → undefined（走默认），并夹到安全整数上界 */
function parseTokenInput(raw: string): number | undefined {
  const digits = raw.replace(/\D/g, '');
  if (digits === '') return undefined;
  const n = Number.parseInt(digits, 10);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

/** 单个模型可在展开区调整的配置项补丁。 */
type ModelFieldPatch = Partial<Pick<
  CustomModelDef,
  'contextWindow' | 'maxTokens' | 'toolCalling' | 'thinkingFormat' | 'offReasoningEffort' | 'supportsReasoningEffort'
>>;

/** 下拉里「自动」的取值：Radix Select 不接受空字符串作为选项值，存储时转回 undefined */
const AUTO_THINKING_FORMAT = 'auto';

/** 思考参数格式下拉的选项（标签在渲染时取，跟随界面语言） */
const THINKING_FORMAT_OPTIONS: { value: ThinkingFormat | typeof AUTO_THINKING_FORMAT; getLabel: () => string }[] = [
  { value: AUTO_THINKING_FORMAT, getLabel: () => t('provider.form.thinkingFormatAuto') },
  { value: 'openai', getLabel: () => t('provider.form.thinkingFormatOpenai') },
  { value: 'deepseek', getLabel: () => t('provider.form.thinkingFormatDeepseek') },
  { value: 'qwen', getLabel: () => t('provider.form.thinkingFormatQwen') },
  { value: 'qwen-chat-template', getLabel: () => t('provider.form.thinkingFormatQwenChatTemplate') },
  { value: 'openrouter', getLabel: () => t('provider.form.thinkingFormatOpenrouter') },
];

/**
 * 切换格式时一并重置只属于某种格式的从属字段，避免旧格式的残值留在存储里：
 * 选 openai 预填 `none`（选它的目的就是让「关闭」发出 reasoning_effort）；选 deepseek / qwen
 * 显式写 `supportsReasoningEffort: true`——pi-ai 对部分地址（NVIDIA、Together 等）自动检测为
 * false，开关若靠「缺省」表达开启，显示为开却不发送；其余格式清空。
 */
function thinkingFormatPatch(value: string): ModelFieldPatch {
  const format = value === AUTO_THINKING_FORMAT ? undefined : (value as ThinkingFormat);
  return {
    thinkingFormat: format,
    offReasoningEffort: format === 'openai' ? 'none' : undefined,
    supportsReasoningEffort: format === 'deepseek' || format === 'qwen' ? true : undefined,
  };
}

/** 上下文窗口 / 最大输出留空时实际采用的值。 */
interface TokenDefaults {
  contextWindow: number;
  maxTokens: number;
}

interface ModelListItemProps {
  model: CustomModelDef;
  /** 是否提供「思考参数格式」配置。内置厂商的额外模型关掉——格式由参照模型决定（#68）。 */
  showThinkingFormat?: boolean;
  /** 摘要行下方的附加说明（如额外模型的参照模型选择）。 */
  note?: ReactNode;
  /**
   * 上下文窗口 / 最大输出留空时实际采用的值。缺省为自定义模型的默认值；内置厂商的额外模型
   * 传参照模型的值（#68），占位文字与「非默认」chip 都按它判断。
   */
  tokenDefaults?: TokenDefaults;
  onToggleReasoning: (modelId: string) => void;
  onToggleImage: (modelId: string) => void;
  onRemove: (modelId: string) => void;
  onFieldChange: (
    modelId: string,
    patch: ModelFieldPatch,
  ) => void;
}

/**
 * 模型列表里的单个模型行（自定义 provider 与内置厂商的额外模型共用）：摘要行（modelId + 非默认
 * chip + 推理/多模态开关 + 删除 + 展开箭头）+ 可选的附加说明 + 展开后的 context/maxTokens、
 * 工具调用与（推理模型的）思考参数格式配置。父级用 <Accordion> 包裹一组
 */
export function ModelListItem({
  model,
  showThinkingFormat = true,
  note,
  tokenDefaults,
  onToggleReasoning,
  onToggleImage,
  onRemove,
  onFieldChange,
}: ModelListItemProps) {
  const reasoningId = useId();
  const imageId = useId();
  const ctxId = useId();
  const maxId = useId();
  const toolsId = useId();
  const thinkingFormatId = useId();
  const offEffortId = useId();
  const sendEffortId = useId();

  const defaultContextWindow = tokenDefaults?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const defaultMaxTokens = tokenDefaults?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const ctxChip = model.contextWindow != null && model.contextWindow !== defaultContextWindow
    ? formatCompactCount(model.contextWindow)
    : null;
  const maxChip = model.maxTokens != null && model.maxTokens !== defaultMaxTokens
    ? `≤${formatCompactCount(model.maxTokens)}`
    : null;
  const toolsChip = model.toolCalling === false ? t('provider.form.noTools') : null;

  return (
    <AccordionItem value={model.modelId} className="border-0">
      <div className="flex items-center gap-2 text-xs py-1.5">
        <span className="flex-1 min-w-0 font-mono truncate">{model.modelId}</span>
        {(ctxChip || maxChip || toolsChip) && (
          <span className="shrink-0 text-[0.6rem] text-muted-foreground tabular-nums whitespace-nowrap">
            {[ctxChip, maxChip, toolsChip].filter(Boolean).join(' · ')}
          </span>
        )}
        <div className="flex items-center gap-1 shrink-0">
          <Label htmlFor={reasoningId} className="text-[0.6rem] text-muted-foreground">{t('provider.form.reasoning')}</Label>
          <Switch
            id={reasoningId}
            checked={model.reasoning}
            onCheckedChange={() => onToggleReasoning(model.modelId)}
            className="scale-75"
          />
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Label htmlFor={imageId} className="text-[0.6rem] text-muted-foreground">{t('provider.form.image')}</Label>
          <Switch
            id={imageId}
            checked={model.image ?? false}
            onCheckedChange={() => onToggleImage(model.modelId)}
            className="scale-75"
          />
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-destructive hover:text-destructive"
          onClick={() => onRemove(model.modelId)}
          aria-label={t('provider.form.removeModel', [model.modelId])}
        >
          <Trash2 className="size-3" />
        </Button>
        <AccordionTrigger
          aria-label={t('provider.form.modelSettingsFor', [model.modelId])}
          className="py-0 px-1 flex-none gap-0 hover:no-underline [&>svg]:size-3.5"
        />
      </div>
      {note}
      <AccordionContent className="pb-2">
        <div className="rounded-md bg-muted/30 p-2 space-y-1.5">
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor={ctxId} className="text-[0.65rem] text-muted-foreground">{t('provider.form.contextWindow')}</Label>
              <Input
                id={ctxId}
                inputMode="numeric"
                value={model.contextWindow ?? ''}
                onChange={e => onFieldChange(model.modelId, { contextWindow: parseTokenInput(e.target.value) })}
                placeholder={tokenDefaults
                  ? t('provider.form.tokenDefaultPlaceholder', [String(tokenDefaults.contextWindow)])
                  : t('provider.form.contextWindowPlaceholder')}
                className="h-7 text-xs tabular-nums bg-background"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={maxId} className="text-[0.65rem] text-muted-foreground">{t('provider.form.maxTokens')}</Label>
              <Input
                id={maxId}
                inputMode="numeric"
                value={model.maxTokens ?? ''}
                onChange={e => onFieldChange(model.modelId, { maxTokens: parseTokenInput(e.target.value) })}
                placeholder={tokenDefaults
                  ? t('provider.form.tokenDefaultPlaceholder', [String(tokenDefaults.maxTokens)])
                  : t('provider.form.maxTokensPlaceholder')}
                className="h-7 text-xs tabular-nums bg-background"
              />
            </div>
          </div>
          <p className="text-[0.6rem] text-muted-foreground">{t('provider.form.tokensHint')}</p>
          <div className="flex items-center justify-between gap-2 pt-1">
            <Label htmlFor={toolsId} className="text-[0.65rem] text-muted-foreground">{t('provider.form.toolCalling')}</Label>
            <Switch
              id={toolsId}
              checked={model.toolCalling ?? true}
              // 打开时删掉字段（undefined），保持「缺省即支持」
              onCheckedChange={checked => onFieldChange(model.modelId, { toolCalling: checked ? undefined : false })}
              className="scale-75"
            />
          </div>
          <p className="text-[0.6rem] text-muted-foreground">{t('provider.form.toolCallingHint')}</p>
          {showThinkingFormat && model.reasoning && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={thinkingFormatId} className="text-[0.65rem] text-muted-foreground">{t('provider.form.thinkingFormat')}</Label>
                <Select
                  value={model.thinkingFormat ?? AUTO_THINKING_FORMAT}
                  onValueChange={value => onFieldChange(model.modelId, thinkingFormatPatch(value))}
                >
                  <SelectTrigger id={thinkingFormatId} size="sm" className="h-7 min-w-0 max-w-[60%] text-xs bg-background">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {THINKING_FORMAT_OPTIONS.map(option => (
                      <SelectItem key={option.value} value={option.value} className="text-xs">
                        {option.getLabel()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {model.thinkingFormat === 'openai' && (
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={offEffortId} className="text-[0.65rem] text-muted-foreground">{t('provider.form.offReasoningEffort')}</Label>
                  <Input
                    id={offEffortId}
                    value={model.offReasoningEffort ?? ''}
                    // 空白存成 undefined：关闭思考时不发送 reasoning_effort
                    onChange={e => onFieldChange(model.modelId, { offReasoningEffort: e.target.value.trim() || undefined })}
                    placeholder={t('provider.form.offReasoningEffortPlaceholder')}
                    className="h-7 w-32 text-xs font-mono bg-background"
                  />
                </div>
              )}
              {(model.thinkingFormat === 'deepseek' || model.thinkingFormat === 'qwen') && (
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={sendEffortId} className="text-[0.65rem] text-muted-foreground">{t('provider.form.sendReasoningEffort')}</Label>
                  <Switch
                    id={sendEffortId}
                    // 选格式时已显式写入 true / false；缺省只可能来自手改或异常数据，按「开」显示，
                    // 一经切换即写入显式值，保证显示与实际请求一致
                    checked={model.supportsReasoningEffort ?? true}
                    onCheckedChange={checked => onFieldChange(model.modelId, { supportsReasoningEffort: checked })}
                    className="scale-75"
                  />
                </div>
              )}
              <p className="text-[0.6rem] text-muted-foreground">{t('provider.form.thinkingFormatHint')}</p>
            </div>
          )}
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

export type { ModelFieldPatch, TokenDefaults };
