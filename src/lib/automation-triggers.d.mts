export type TriggerSourceId = 'commit' | 'pull_request' | 'issue' | 'checks' | 'minnow_issue';
export type TriggerFilter = 'branch' | 'paths' | 'author' | 'labels' | 'includeDrafts' | 'workflow';
export interface TriggerSource {
  id: TriggerSourceId;
  label: string;
  icon: string;
  github: boolean;
  summary: string;
  actions: { id: string; label: string }[];
  defaults: Partial<AutomationTrigger>;
  filters: TriggerFilter[];
}
export interface AutomationTrigger {
  source: TriggerSourceId;
  actions: string[];
  every: string;
  repository?: string;
  branch?: string;
  remote?: boolean;
  paths?: string[];
  labels?: string[];
  author?: string;
  workflow?: string;
  includeDrafts?: boolean;
}
export interface AutomationEvent {
  id: string;
  source: TriggerSourceId;
  action: string;
  title?: string;
  url?: string;
  number?: number;
  ref?: string;
  author?: string;
  details?: string;
  at?: string;
}
export const TRIGGER_POLL_INTERVALS: readonly string[];
export const DEFAULT_TRIGGER_POLL: string;
export const MAX_PENDING_EVENTS: number;
export const TRIGGER_SOURCES: readonly TriggerSource[];
export const EVENT_PLACEHOLDERS: readonly { key: string; label: string }[];
export function getTriggerSource(id: string | null | undefined): TriggerSource | null;
export function defaultTrigger(sourceId?: string): AutomationTrigger;
export function normalizeTrigger(value: unknown): AutomationTrigger;
export function describeTrigger(trigger: Partial<AutomationTrigger> | null | undefined): string;
export function renderEventPrompt(prompt: string, event: Partial<AutomationEvent> | null | undefined): string;
export function describeEventForPrompt(event: Partial<AutomationEvent>): string;
export function eventHeadline(event: Partial<AutomationEvent> | null | undefined): string;
