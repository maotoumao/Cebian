import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { ThinkingLevelSelector } from '@/components/chat/ThinkingLevelSelector';
import { useStorageItem } from '@/hooks/useStorageItem';
import {
  providerCredentials,
  customProviders as customProvidersStorage,
  builtinExtraModels,
  type ModelIdentity,
  type ThinkingLevel,
} from '@/lib/persistence/storage';
import { pickUsableModel } from '@/lib/providers/usable-models';

interface ModelThinkingFieldsProps {
  /** 本层选的模型；null = 选中了模型的 inherit 项 */
  model: ModelIdentity | null;
  /** 本层选的思考档位；null = 选中了档位的 inherit 项 */
  thinkingLevel: ThinkingLevel | null;
  /** 本层未选 / 不可用时依次回落的模型（如工具条模型、对话主模型），用于算实际生效的模型 */
  fallbackModels: readonly (ModelIdentity | null | undefined)[];
  modelInheritLabel: string;
  thinkingInheritLabel: string;
  onModelChange: (model: ModelIdentity | null) => void;
  onThinkingLevelChange: (level: ThinkingLevel | null) => void;
}

/**
 * 划词工具条 / 单个动作的「模型 + 思考档位」两个选择器（#111）。
 *
 * 档位列表按**实际生效的模型**计算：本层模型可用就用它，否则沿 `fallbackModels` 回落，
 * 与 background runner 的回落顺序一致，所以这里能选的档位就是请求时真正会夹到的档位。
 * 存下的档位可能超出当前模型上限（换了弱模型）——只夹着显示，不改存储值。
 */
export function ModelThinkingFields({
  model,
  thinkingLevel,
  fallbackModels,
  modelInheritLabel,
  thinkingInheritLabel,
  onModelChange,
  onThinkingLevelChange,
}: ModelThinkingFieldsProps) {
  const [providers] = useStorageItem(providerCredentials, {});
  const [customProviderList] = useStorageItem(customProvidersStorage, []);
  const [extraModels] = useStorageItem(builtinExtraModels, {});

  // 不做 memo：fallbackModels 由父级每次渲染新建，候选最多三个，算一遍很便宜
  const effectiveModel =
    pickUsableModel([model, ...fallbackModels], providers, customProviderList, extraModels)?.model ?? null;
  const levels = effectiveModel ? getSupportedThinkingLevels(effectiveModel) : [];
  const displayLevel =
    thinkingLevel && effectiveModel ? clampThinkingLevel(effectiveModel, thinkingLevel) : thinkingLevel;
  // 按「是否推理模型」决定显示：只支持单一档位的推理模型（如仅 high）指定与不指定时请求
  // 不同，也要能选；非推理模型（或没有可用模型）只在已经选过档位时显示，让用户能改回 inherit 项。
  const showThinking = !!effectiveModel?.reasoning || thinkingLevel !== null;

  return (
    <div className="flex flex-wrap items-center gap-0.5">
      <ModelSelector
        activeModel={model}
        configuredProviders={providers}
        customProviders={customProviderList}
        extraModels={extraModels}
        onSelect={(provider, modelId) => onModelChange({ provider, modelId })}
        inheritOption={{ label: modelInheritLabel, onSelect: () => onModelChange(null) }}
      />
      {showThinking && (
        <ThinkingLevelSelector
          level={displayLevel}
          levels={levels}
          onSelect={onThinkingLevelChange}
          inheritOption={{ label: thinkingInheritLabel, onSelect: () => onThinkingLevelChange(null) }}
        />
      )}
    </div>
  );
}
