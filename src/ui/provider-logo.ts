import { providerLogoId } from '../providers/identity';
import { getCachedProviderList } from '../providers/store';
import { resolveModelProducer } from '../providers/model-producer';

/**
 * One logo rule for models and connections. A model shows its maker's logo; when
 * the maker is unknown it shows the logo of the provider that serves it. A
 * connection (a provider or a subscription) always shows the provider logo, the
 * same one the picker's provider rail uses.
 */

const CLI_PROVIDER = /^(codex|claude|claude-code|cursor|cursor-agent|antigravity)(-cli)?$/;

/** Logo id for a provider, from the cached registry when it is loaded. */
export function providerLogoForId(providerId: string, label = providerId): string | null {
  if (providerId === 'minnow-library') return 'minnow';
  const provider = getCachedProviderList()?.providers.find(candidate => candidate.id === providerId);
  return providerLogoId(provider ?? {
    id: providerId,
    label,
    baseUrl: '',
    apiKind: CLI_PROVIDER.test(providerId) ? 'agent-cli-v1' : 'openai-v1',
  });
}

export function providerLogoUrl(logo: string): string {
  return logo === 'minnow' ? '/logos/minnow-glyph.svg' : `/logos/providers/${logo}.svg`;
}

/** A single-colour provider glyph that follows `currentColor`. */
export function createProviderLogoGlyph(logo: string, className: string): HTMLSpanElement {
  const glyph = document.createElement('span');
  glyph.className = className;
  glyph.dataset.logo = logo;
  glyph.style.maskImage = `url("${providerLogoUrl(logo)}")`;
  return glyph;
}

/** Fill `target` with a model's logo by the rule above. Returns false when there is none. */
export function applyModelLogo(target: HTMLElement, modelId: string, providerId?: string, ownedBy?: string): boolean {
  const svg = modelId ? resolveModelProducer(modelId, ownedBy).logoSvg : null;
  if (svg) {
    target.innerHTML = svg;
    return true;
  }
  const logo = providerId ? providerLogoForId(providerId) : null;
  if (!logo) {
    target.replaceChildren();
    return false;
  }
  target.replaceChildren(createProviderLogoGlyph(logo, 'mn-provider-glyph'));
  return true;
}
