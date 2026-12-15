import { listProviders } from '../../providers/store';
import { pickPatchedFields, putMetaPatch, showSettingsSaveFailed } from '../../config/meta-block-save';
import type { ProviderPublic } from '../../providers/types';
import {
  isLibraryModelBinding,
  resolveUpstreamProviderId,
} from '../../models/model-select-library';
import type { Chat } from '../../types';
import type { WorkAgentBinding } from '../work-agent-types';
import { WorkAgentConfigError } from '../work-agent-types';
import {
  normalizeUiDesignerConfig,
  resolveUiDesignerModel,
  type UiDesignerConfig,
  type UiDesignerConfigMeta,
} from './model-resolution';

export type { UiDesignerConfig, UiDesignerConfigMeta };
export { normalizeUiDesignerConfig, resolveUiDesignerModel };

let cachedUiDesigner: UiDesignerConfig | null = null;

export async function loadUiDesignerConfig(): Promise<UiDesignerConfig> {
  if (cachedUiDesigner) return cachedUiDesigner;
  try {
    const res = await fetch('/api/config/meta', { cache: 'no-store' });
    // Defaults after a failed read are shown, never cached: a save built on
    // them would overwrite the real settings.
    if (!res.ok) return normalizeUiDesignerConfig(null);
    const body = (await res.json()) as UiDesignerConfigMeta;
    cachedUiDesigner = normalizeUiDesignerConfig(body.uiDesigner);
    return cachedUiDesigner;
  } catch {
    return normalizeUiDesignerConfig(null);
  }
}

export function resetUiDesignerConfigCache(): void {
  cachedUiDesigner = null;
}

export async function saveUiDesignerConfig(patch: Partial<UiDesignerConfig>): Promise<void> {
  const current = await loadUiDesignerConfig();
  const next = normalizeUiDesignerConfig({ ...current, ...patch });
  const previous = cachedUiDesigner;
  cachedUiDesigner = next;
  try {
    await putMetaPatch({ uiDesigner: pickPatchedFields(next, patch) });
  } catch {
    if (cachedUiDesigner === next) cachedUiDesigner = previous;
    showSettingsSaveFailed('UI designer settings');
  }
}

export interface ResolveUiDesignerBindingOptions {
  providers?: ProviderPublic[];
}

export async function resolveUiDesignerBinding(
  chat: Chat,
  defaults: { providerId: string; modelId: string },
  options?: ResolveUiDesignerBindingOptions,
): Promise<WorkAgentBinding> {
  const uiCfg = await loadUiDesignerConfig();
  const resolved = resolveUiDesignerModel({
    uiDesigner: uiCfg,
    chatProviderId: chat.providerId ?? defaults.providerId,
    chatModelId: chat.modelId || defaults.modelId,
  });

  if ('error' in resolved) {
    throw new WorkAgentConfigError(resolved.error);
  }

  if (isLibraryModelBinding(resolved.providerId, resolved.modelId)) {
    return {
      agentId: 'ui-designer',
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      baseUrl: '',
      headers: {},
    };
  }

  const providers =
    options?.providers ?? (await listProviders()).providers;
  const registryProviderId = resolveUpstreamProviderId(
    resolved.providerId,
    resolved.modelId,
  );
  const provider = providers.find(
    (p) => p.id === registryProviderId && p.enabled !== false,
  );

  if (!provider) {
    throw new WorkAgentConfigError(`Unknown provider id: ${resolved.providerId}`);
  }

  const baseUrl = '';

  return {
    agentId: 'ui-designer',
    providerId: resolved.providerId,
    modelId: resolved.modelId,
    baseUrl,
    headers: {},
  };
}
