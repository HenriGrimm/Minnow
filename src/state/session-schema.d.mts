import type { GoalCheck, ActiveGoalState, Chat, ChatGroup, ChatLink } from '../types';

export const SESSION_SCHEMA_VERSION: number;
export function normalizePersistedModeId(value: unknown): import('../chat/modes/types').ModeId;
export function normalizeWorkspacePath(fsPath: unknown): string;
export function migrateChatRowV5ToV6(chat: unknown): unknown;
export function normalizeGroupRow(raw: unknown): ChatGroup;
export function normalizeChatRow(raw: unknown): Chat;
export const GOAL_REVIEW_LIMIT: number;
export function normalizeGoalChecks(value: unknown): GoalCheck[] | undefined;
export function ensureActiveGoal(raw: unknown): ActiveGoalState | undefined;
export function normalizeSessionScalars(raw: unknown, options?: object): unknown;
export function ensureChatLinks(raw: unknown): ChatLink[] | undefined;
