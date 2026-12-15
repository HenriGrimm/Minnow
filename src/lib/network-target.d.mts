export type NetworkCategory = 'public' | 'private' | 'loopback' | 'link-local' | 'metadata';
export const NETWORK_CATEGORY_ORDER: readonly NetworkCategory[];
export function mostSensitiveCategory(categories: NetworkCategory[]): NetworkCategory;
export function categorizeIpAddress(address: string): NetworkCategory | null;
export function normalizeHostname(hostname: string): string;
export function categorizeHostname(hostname: string): NetworkCategory | null;
export function categorizeUrl(
  url: string,
  resolved?: Record<string, NetworkCategory>,
): { origin: string; hostname: string; category: NetworkCategory } | null;
