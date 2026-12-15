export interface LocalProviderTarget {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly apiKind: 'lm-studio-v0' | 'openai-v1';
  readonly modelsPath: string;
}

export const LOCAL_PROVIDER_TARGETS: readonly LocalProviderTarget[];
