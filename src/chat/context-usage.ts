import { getModelRowForSelectOrCanonicalId } from '../api/models';
import { getGlobalContextCompactionSync } from '../agents/sub-agent-config';
import { ROUTER_PROVIDER_ID, routerAssignedModel } from '../models/routers';
import {
  DEFAULT_CONTEXT_ENFORCEMENT_POLICY,
  resolveContextBudget,
} from './context-budget';
import { contextLengthFromModelRow } from '../lib/context-length';
import { formatModelLabel } from '../lib/format-model-label';
import { decodeModelSelectKey, encodeModelSelectKey, findFirstSelectKeyForCanonicalModelId } from '../lib/model-select-key';
import { modelCache } from '../app-state';
import type { Attachment } from '../attachments/types';
import { attachmentImageDataUrl } from '../attachments/attachment-image';
import type { Chat, LmModelRecord } from '../types';
import { resolveLastRequestMetrics } from '../usage/chat-turn-metrics';
import type { RoundContextUsage } from '../../server/runner/run-turn.js';
import { chatMutationVersion } from '../state/chat-mutation-version';
import { readChatStreamText } from './streaming-state';
import { resolveNativeContext } from './native-context';
import { resolveChatContextBudget } from './context/chat-context-budget';
import { resolveCompactionConfig } from '../../server/runner/compaction/index.js';
import {
  estimateImageUrlTokens,
  estimateTokensFromText,
  type OutboundPromptEstimate,
} from './prompts/token-estimate-core';

// ── Types ────────────────────────────────────────────────────────────────────

export type ContextUsageSectionKey =
  | 'system'
  | 'codeMap'
  | 'contextDocuments'
  | 'rules'
  | 'tools'
  | 'history'
  | 'compressed'
  | 'composer'
  | 'attachments';

export interface ContextUsageSection {
  key: ContextUsageSectionKey;
  label: string;
  tokens: number;
}

/** Breakdown rows that describe the last request (not pending extras). */
const CORE_USAGE_SECTION_KEYS = new Set<ContextUsageSectionKey>([
  'system',
  'codeMap',
  'contextDocuments',
  'rules',
  'tools',
  'history',
  'compressed',
]);

export interface ContextBudget {
  /** Cumulative provider usage across requests; separate from context capacity. */
  sessionUsage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    completionCount: number;
  };
  modelId: string;
  modelDisplayName: string;
  /** Model max context length when known. */
  limit: number | null;
  /**
   * Live round occupancy, falling back to the last request or a prompt estimate.
   * Pending input is added on top.
   */
  used: number;
  /** limit - used when limit is known. */
  remaining: number | null;
  /** 0–100 for the ring; capped at 100; null when limit unknown. */
  percent: number | null;
  /** Whole-prompt watermark, including the tool schema reserve. */
  compressAtTokens: number | null;
  /** The watermark was exceeded or the projected next send requires a trim. */
  willCompress: boolean;
  /** False when USED is grounded in provider context or last-turn usage. */
  isEstimate: boolean;
  /** Provider prompt_tokens from the latest individual request, if available. */
  lastTurnPromptTokens: number | null;
  /** Provider completion_tokens from the latest individual request, if available. */
  lastTurnCompletionTokens: number | null;
  /** Provider total_tokens for the latest individual request, if available. */
  lastTurnTotalTokens: number | null;
  breakdown: ContextUsageSection[];
}

export interface GetContextBudgetOptions {
  chat?: Chat;
  modelId?: string;
  /** Pending composer textarea (chars ÷ 4 estimate). */
  pendingComposerText?: string;
  /** Precomputed attachment token estimate. */
  pendingAttachmentTokens?: number;
  /** A closed meter needs only measured usage; defer transcript estimates until its panel opens. */
  includeBreakdown?: boolean;
}

// ── Breakdown ────────────────────────────────────────────────────────────────

/** Rough token count for queued attachment payloads. */
export function estimateAttachmentTokens(attachments: Attachment[]): number {
  let total = 0;
  for (const attachment of attachments) {
    if (attachment.kind === 'error') continue;
    if (attachment.text) {
      total += estimateTokensFromText(attachment.text);
      continue;
    }
    const imageDataUrl = attachmentImageDataUrl(attachment);
    if (imageDataUrl) {
      total += estimateImageUrlTokens(imageDataUrl);
      continue;
    }
    if (attachment.dataUrl) {
      total += estimateTokensFromText(attachment.dataUrl);
      continue;
    }
    if (attachment.workspacePath) {
      total += estimateTokensFromText(attachment.workspacePath) + 256;
      continue;
    }
    total += estimateTokensFromText(attachment.name);
  }
  return total;
}

/** Section rows for the breakdown panel from estimate buckets + pending input. */
export function buildContextUsageBreakdown(
  estimate: OutboundPromptEstimate,
  composerTokens: number,
  attachmentTokens: number,
): ContextUsageSection[] {
  const historyLabel = estimate.historyCompacted || estimate.historyCompressed
    ? 'History (after compaction)'
    : 'History';
  const rows: ContextUsageSection[] = [
    {
      key: 'system',
      label: 'System',
      tokens: Math.max(
        0,
        estimate.composedSystem -
          (estimate.codeMapSystem ?? 0) -
          (estimate.contextDocumentsSystem ?? 0),
      ),
    },
  ];
  if (estimate.codeMapSystem != null && estimate.codeMapSystem > 0) {
    rows.push({
      key: 'codeMap',
      label: 'Code map',
      tokens: estimate.codeMapSystem,
    });
  } else if (estimate.codeMapInjectionEnabled) {
    rows.push({
      key: 'codeMap',
      label: 'Code map (loading)',
      tokens: 0,
    });
  }
  if (estimate.contextDocumentsSystem != null && estimate.contextDocumentsSystem > 0) {
    rows.push({
      key: 'contextDocuments',
      label: 'Context documents',
      tokens: estimate.contextDocumentsSystem,
    });
  } else if (estimate.contextDocumentsInjectionEnabled) {
    rows.push({
      key: 'contextDocuments',
      label: 'Context documents (loading)',
      tokens: 0,
    });
  }
  rows.push(
    { key: 'rules', label: 'Rules', tokens: estimate.userRules },
    { key: 'tools', label: 'Tools', tokens: estimate.tools },
    { key: 'history', label: historyLabel, tokens: estimate.history },
  );
  if (
    estimate.compressedContextEstimate != null &&
    estimate.compressedContextEstimate > 0
  ) {
    rows.push({
      key: 'compressed',
      label: 'Compaction summary',
      tokens: estimate.compressedContextEstimate,
    });
  }
  if (composerTokens > 0) {
    rows.push({ key: 'composer', label: 'Composer (pending)', tokens: composerTokens });
  }
  if (attachmentTokens > 0) {
    rows.push({ key: 'attachments', label: 'Attachments (pending)', tokens: attachmentTokens });
  }
  return rows;
}

function sumBreakdownTokens(sections: ContextUsageSection[]): number {
  let total = 0;
  for (const section of sections) {
    total += section.tokens;
  }
  return total;
}

function sumCoreBreakdownTokens(sections: ContextUsageSection[]): number {
  let total = 0;
  for (const section of sections) {
    if (CORE_USAGE_SECTION_KEYS.has(section.key)) total += section.tokens;
  }
  return total;
}

/**
 * Scale estimated sections to the current reading. Pending input stays separate.
 */
export function scaleCoreBreakdownToTarget(
  sections: ContextUsageSection[],
  target: number,
): ContextUsageSection[] {
  if (!Number.isFinite(target) || target < 0) return sections;
  const coreSum = sumCoreBreakdownTokens(sections);
  if (coreSum <= 0) return sections;

  const scaled = sections.map((section) => {
    if (!CORE_USAGE_SECTION_KEYS.has(section.key)) return section;
    return {
      ...section,
      tokens: Math.round((section.tokens * target) / coreSum),
    };
  });

  const drift = target - sumCoreBreakdownTokens(scaled);
  if (drift === 0) return scaled;

  let maxIndex = -1;
  let maxTokens = -1;
  for (let i = 0; i < scaled.length; i += 1) {
    const section = scaled[i];
    if (!CORE_USAGE_SECTION_KEYS.has(section.key)) continue;
    if (section.tokens >= maxTokens) {
      maxTokens = section.tokens;
      maxIndex = i;
    }
  }
  if (maxIndex < 0) return scaled;
  const adjusted = scaled[maxIndex];
  scaled[maxIndex] = {
    ...adjusted,
    tokens: Math.max(0, adjusted.tokens + drift),
  };
  return scaled;
}

function lookupCachedModelRow(modelId: string): LmModelRecord | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  const direct = modelCache.get(trimmed);
  if (direct) return direct;
  const decoded = decodeModelSelectKey(trimmed);
  if (decoded) {
    return modelCache.get(encodeModelSelectKey(decoded.providerId, decoded.modelId));
  }
  for (const key of modelCache.keys()) {
    const entry = decodeModelSelectKey(key);
    if (entry?.modelId === trimmed) {
      return modelCache.get(key);
    }
  }
  const fallbackKey = findFirstSelectKeyForCanonicalModelId(modelCache.keys(), trimmed);
  return fallbackKey ? modelCache.get(fallbackKey) : undefined;
}

function resolveModelDisplayName(modelId: string): string {
  const cached = lookupCachedModelRow(modelId);
  if (cached) {
    return formatModelLabel({
      id: cached.id,
      quantization: cached.quantization,
      state: cached.state,
    }).primary;
  }
  return formatModelLabel({ id: modelId }).primary;
}

export function resolveContextLimit(modelId: string, chat: Chat): number | null {
  const decoded = decodeModelSelectKey(modelId);
  const key = decoded || !chat.providerId ? modelId : encodeModelSelectKey(chat.providerId, modelId);
  const cached = getModelRowForSelectOrCanonicalId(key);
  if (cached) {
    const fromRow = contextLengthFromModelRow(cached);
    if (fromRow != null) return fromRow;
  }

  const fromChat = chat.modelInfo?.context_length;
  if (typeof fromChat === 'number' && Number.isFinite(fromChat) && fromChat > 0) {
    return fromChat;
  }

  return contextLengthFromModelRow({ id: decoded?.modelId ?? modelId }) ?? null;
}

/**
 * The model whose window budgets a chat. An Auto pool has no window of its own;
 * once the task evaluator has picked a model for the chat, that model's window applies.
 */
export function budgetModelId(chat: Chat, modelId: string): string {
  if (chat.providerId !== ROUTER_PROVIDER_ID || !chat.modelId) return modelId;
  const routed = routerAssignedModel(chat.id, chat.modelId);
  return routed ? encodeModelSelectKey(routed.providerId, routed.modelId) : modelId;
}

/** The runner applies its watermark to messages after reserving tools. */
export function resolveCompressAtTokens(limit: number | null, trimAtShare = 1,
  workingContextTokens = getGlobalContextCompactionSync()?.workingContextTokens, reservedTokens = 0): number | null {
  const ceiling = resolveContextBudget({
    agentConfig: { enforcementPolicy: DEFAULT_CONTEXT_ENFORCEMENT_POLICY, workingContextTokens },
    modelLimit: limit,
    reservedTokens,
  }).effectiveLimit;
  if (ceiling == null) return null;
  // Compact fires at its high-water share of the ceiling, not at the ceiling itself.
  const share = Number.isFinite(trimAtShare) && trimAtShare > 0 && trimAtShare <= 1 ? trimAtShare : 1;
  return reservedTokens + Math.floor(ceiling * share);
}

/** Ring fill percent (0–100); null when limit unknown. */
export function computeContextUsagePercent(used: number, limit: number | null): number | null {
  if (limit == null || limit <= 0) return null;
  const raw = (used / limit) * 100;
  if (!Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, Math.round(raw)));
}

// ── Budget ───────────────────────────────────────────────────────────────────

/** Pure merge of estimate buckets + pending input into a budget snapshot. */
export function assembleContextBudget(params: {
  modelId: string;
  modelDisplayName: string;
  limit: number | null;
  estimate: OutboundPromptEstimate;
  composerTokens: number;
  attachmentTokens: number;
  lastTurnPromptTokens?: number | null;
  lastTurnCompletionTokens?: number | null;
  lastTurnTotalTokens?: number | null;
  nativeContext?: { used: number; limit?: number };
  roundContext?: RoundContextUsage;
  workingContextTokens?: number;
  /** History was compacted or the selected model changed after the last report. */
  ignoreLastRequest?: boolean;
  sessionUsage?: ContextBudget['sessionUsage'];
}): ContextBudget {
  const lastTurnPromptTokens = params.lastTurnPromptTokens ?? null;
  const lastTurnCompletionTokens = params.lastTurnCompletionTokens ?? null;
  const lastTurnTotalTokens = params.lastTurnTotalTokens ?? null;
  const apiCore = params.roundContext?.used ?? params.nativeContext?.used ??
    (params.ignoreLastRequest ? null : lastTurnTotalTokens ?? lastTurnPromptTokens);

  let breakdown = buildContextUsageBreakdown(
    params.estimate,
    params.composerTokens,
    params.attachmentTokens,
  );
  if (apiCore != null) {
    if (sumCoreBreakdownTokens(breakdown) > 0) {
      breakdown = scaleCoreBreakdownToTarget(breakdown, apiCore);
    } else {
      // Nothing to scale (empty first-turn estimate) — show the API total as history.
      breakdown = [
        { key: 'history', label: 'History', tokens: apiCore },
        ...breakdown.filter((section) => !CORE_USAGE_SECTION_KEYS.has(section.key)),
      ];
    }
  }

  const used = sumBreakdownTokens(breakdown);
  const limit = params.roundContext?.limit ?? params.nativeContext?.limit ?? params.limit;
  const remaining = limit != null ? Math.max(0, limit - used) : null;
  const percent = computeContextUsagePercent(used, limit);
  const compressAtTokens = params.roundContext?.compressAtTokens !== undefined
    ? params.roundContext.compressAtTokens
    : resolveCompressAtTokens(limit, params.estimate.trimAtShare, params.workingContextTokens, params.estimate.tools);
  const willCompress = (compressAtTokens != null && used > compressAtTokens) ||
    (!params.roundContext && params.estimate.historyCompressed === true);

  return {
    modelId: params.modelId,
    sessionUsage: params.sessionUsage,
    modelDisplayName: params.modelDisplayName,
    limit,
    used,
    remaining,
    percent,
    compressAtTokens,
    willCompress,
    isEstimate: params.roundContext?.isEstimate ?? (apiCore == null),
    lastTurnPromptTokens,
    lastTurnCompletionTokens,
    lastTurnTotalTokens,
    breakdown,
  };
}

/** Walk only the tail newer than the measurement. For API usage the assistant
 * row is the boundary. Execution and native snapshots record the history length. */
function hasNewerCheckpoint(chat: Chat, historyLengthAtReading?: number): boolean {
  if (historyLengthAtReading != null && historyLengthAtReading > chat.history.length) return true;
  for (let i = chat.history.length - 1; i >= (historyLengthAtReading ?? 0); i--) {
    const row = chat.history[i];
    if (row?.role === 'context' && row.compaction?.version === 1) return true;
    if (historyLengthAtReading == null && row?.role === 'assistant' && row.usage) {
      const usage = row.usage.last_request_usage === undefined ? row.usage : row.usage.last_request_usage;
      if (usage && [usage.total_tokens, usage.prompt_tokens].some(Number.isFinite)) return false;
    }
  }
  return false;
}

// Streaming frames leave the transcript unchanged. Reuse section estimates until
// the next metadata/history frame, even when the context popover stays open.
const liveBreakdowns = new WeakMap<Chat, { version: number; modelId: string; estimate: OutboundPromptEstimate }>();

export async function getContextBudget(
  options?: GetContextBudgetOptions,
): Promise<ContextBudget> {
  const { getActiveChat, ensureChatHistoryLoaded } = await import('../state/sessions');
  const chat = options?.chat ?? getActiveChat();
  await ensureChatHistoryLoaded(chat.id);
  const modelId =
    options?.modelId?.trim() ||
    chat.modelId?.trim() ||
    '';

  const execution = chat.agentExecution;
  const binding = decodeModelSelectKey(modelId) ?? { providerId: chat.providerId, modelId };
  // Both the picker binding (library or pool) and the resolved runtime can name this request.
  const matches = (selection: NonNullable<Chat['agentExecution']>['modelSelection']) =>
    selection?.modelId === binding.modelId && (!binding.providerId || selection.providerId === binding.providerId);
  const changedModel = Boolean(execution && (execution.modelSelection || execution.resolvedModel) &&
    !matches(execution.modelSelection) && !matches(execution.resolvedModel));
  const stream = execution && ['running', 'loading_model'].includes(execution.status) ? readChatStreamText(chat.id) : null;
  const live = !changedModel && stream?.epoch === execution?.executionId ? stream?.contextUsage : undefined;
  const lastNative = resolveNativeContext(chat, modelId);
  const nativeContext = lastNative && !hasNewerCheckpoint(chat, lastNative.historyLength) ? lastNative : undefined;
  const lastTurn = resolveLastRequestMetrics(chat);
  const saved = execution?.contextUsage;
  const stale = saved && hasNewerCheckpoint(chat, saved.historyLength);
  const roundContext = changedModel ? undefined : live ?? (stale ? undefined : saved);
  const ignoreLastRequest = changedModel || (!roundContext && !nativeContext && hasNewerCheckpoint(chat)) ||
    (lastTurn?.prompt_tokens == null && lastTurn?.completion_tokens != null && lastTurn.total_tokens === lastTurn.completion_tokens);
  const limit = roundContext?.limit ?? lastNative?.limit ?? (modelId ? resolveContextLimit(budgetModelId(chat, modelId), chat) : null);
  const measured = roundContext?.used ?? nativeContext?.used ??
    (ignoreLastRequest ? null : lastTurn?.total_tokens ?? lastTurn?.prompt_tokens ?? null);
  const config = resolveChatContextBudget(chat);
  let estimate: OutboundPromptEstimate;
  if (measured != null && options?.includeBreakdown === false) {
    // Predicting a compaction over the entire transcript on every appended row
    // blocks the main thread (≈7 ms per MB of history) without changing the meter.
    estimate = {
      total: measured, history: measured,
      composedSystem: 0, userRules: 0, tools: 0,
      trimAtShare: config.enforcementPolicy === 'compact'
        ? resolveCompactionConfig(config, limit ?? resolveContextLimit(modelId, chat)).highWater : 1,
    };
  } else {
    const version = chatMutationVersion(chat);
    const cached = live && liveBreakdowns.get(chat);
    if (cached?.version === version && cached.modelId === modelId) {
      estimate = cached.estimate;
    } else {
      const { resolveOutboundPromptEstimate } = await import('./prompts/token-estimate');
      estimate = await resolveOutboundPromptEstimate({ chat, modelId });
      if (live) liveBreakdowns.set(chat, { version, modelId, estimate });
    }
  }
  const composerTokens = estimateTokensFromText(options?.pendingComposerText?.trim() ?? '');
  const attachmentTokens = options?.pendingAttachmentTokens ?? 0;

  return assembleContextBudget({
    modelId,
    modelDisplayName: modelId ? resolveModelDisplayName(modelId) : 'No model',
    limit,
    estimate,
    composerTokens,
    attachmentTokens,
    lastTurnPromptTokens: lastTurn?.prompt_tokens ?? null,
    lastTurnCompletionTokens: lastTurn?.completion_tokens ?? null,
    lastTurnTotalTokens: lastTurn?.total_tokens ?? null,
    nativeContext,
    roundContext,
    workingContextTokens: config.workingContextTokens,
    ignoreLastRequest,
    sessionUsage: chat.tokenLedger?.totals ?? chat.tokenLedgerTotals,
  });
}
