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
import { resolveNativeContext } from './native-context';
import { resolveChatContextBudget } from './context/chat-context-budget';
import { resolveCompactionConfig } from '../../server/runner/compaction/index.js';
import {
  estimateInFlightOverlayTokens,
  type ContextInFlightOverlay,
} from './context-in-flight';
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
  | 'inFlight'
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
   * Tokens counted toward the window: current native occupancy or last-request
   * usage, otherwise the prompt estimate. Pending input is added on top.
   */
  used: number;
  /** limit - used when limit is known. */
  remaining: number | null;
  /** 0–100 for the ring; capped at 100; null when limit unknown. */
  percent: number | null;
  /**
   * Where the context enforcement policy starts trimming, in whole-prompt
   * tokens. Same ceiling the runner applies before every send, so the ring can
   * never promise room the next request will not get.
   */
  compressAtTokens: number | null;
  /** True when the next send crosses that ceiling and history gets compressed. */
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
  /** Streaming / not-yet-persisted turn content (BUG-019). */
  inFlight?: Omit<ContextInFlightOverlay, 'chatId'>;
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
  inFlightTokens = 0,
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
  if (inFlightTokens > 0) {
    rows.push({
      key: 'inFlight',
      label: 'In progress (estimate)',
      tokens: inFlightTokens,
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
 * Scale system/tools/history rows so they sum to the last-turn API total.
 * Composer / attachments / in-flight stay unscaled extras on top.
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

/**
 * The trim ceiling for a model window, in whole-prompt tokens.
 *
 * Derived from the enforcement module itself so the ring and the runner cannot
 * drift apart. `reservedTokens` is 0 on purpose: the runner subtracts the tool
 * schemas because it measures messages only, whereas `used` here is a whole
 * prompt — provider `prompt_tokens` counts tool schemas, and so does the
 * estimate breakdown's `tools` row.
 */
export function resolveCompressAtTokens(limit: number | null, trimAtShare = 1, workingContextTokens = getGlobalContextCompactionSync()?.workingContextTokens): number | null {
  if (limit == null || limit <= 0) return null;
  const ceiling = resolveContextBudget({
    agentConfig: { enforcementPolicy: DEFAULT_CONTEXT_ENFORCEMENT_POLICY, workingContextTokens },
    modelLimit: limit,
    reservedTokens: 0,
  }).effectiveLimit;
  if (ceiling == null) return null;
  // Compact fires at its high-water share of the ceiling, not at the ceiling itself.
  const share = Number.isFinite(trimAtShare) && trimAtShare > 0 && trimAtShare <= 1 ? trimAtShare : 1;
  return Math.floor(ceiling * share);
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
  inFlightTokens?: number;
  lastTurnPromptTokens?: number | null;
  lastTurnCompletionTokens?: number | null;
  lastTurnTotalTokens?: number | null;
  nativeContext?: { used: number; limit?: number };
  /** A manual checkpoint changed the prompt after the last reported usage. */
  requestPredatesCompaction?: boolean;
  sessionUsage?: ContextBudget['sessionUsage'];
}): ContextBudget {
  const lastTurnPromptTokens = params.lastTurnPromptTokens ?? null;
  const lastTurnCompletionTokens = params.lastTurnCompletionTokens ?? null;
  const lastTurnTotalTokens = params.lastTurnTotalTokens ?? null;
  const apiCore = params.nativeContext?.used ??
    (params.requestPredatesCompaction ? null : lastTurnTotalTokens ?? lastTurnPromptTokens);

  let breakdown = buildContextUsageBreakdown(
    params.estimate,
    params.composerTokens,
    params.attachmentTokens,
    params.inFlightTokens ?? 0,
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
  const limit = params.nativeContext?.limit ?? params.limit;
  const remaining = limit != null ? Math.max(0, limit - used) : null;
  const percent = computeContextUsagePercent(used, limit);
  const compressAtTokens = resolveCompressAtTokens(limit, params.estimate.trimAtShare);
  // Either signal means the next send is trimmed: the measured prompt already
  // crosses the ceiling, or the outbound estimate says the policy would fire.
  const willCompress =
    (compressAtTokens != null && used >= compressAtTokens) ||
    params.estimate.historyCompressed === true;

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
    isEstimate: apiCore == null,
    lastTurnPromptTokens,
    lastTurnCompletionTokens,
    lastTurnTotalTokens,
    breakdown,
  };
}

/** Walk only the tail newer than the measurement. For API usage the assistant
 * row is the boundary; for native usage it is the recorded history length. */
function hasNewerManualCheckpoint(chat: Chat, nativeHistoryLength?: number): boolean {
  for (let i = chat.history.length - 1; i >= (nativeHistoryLength ?? 0); i--) {
    const row = chat.history[i];
    if (row?.role === 'context' && row.compaction?.version === 1 && row.compaction.trigger === 'manual') return true;
    if (nativeHistoryLength == null && row?.role === 'assistant' && row.usage) {
      const usage = row.usage.last_request_usage === undefined ? row.usage : row.usage.last_request_usage;
      if (usage && [usage.total_tokens, usage.prompt_tokens].some(Number.isFinite)) return false;
    }
  }
  return false;
}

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

  const lastNative = resolveNativeContext(chat, modelId);
  const nativeContext = lastNative && !hasNewerManualCheckpoint(chat, lastNative.historyLength)
    ? lastNative : undefined;
  let estimate: OutboundPromptEstimate;
  if (nativeContext && options?.includeBreakdown === false) {
    // Native CLI context is authoritative. Predicting a compaction over the entire
    // transcript every stream tick blocks input without changing the meter's value.
    const config = resolveChatContextBudget(chat);
    estimate = {
      total: nativeContext.used, history: nativeContext.used,
      composedSystem: 0, userRules: 0, tools: 0,
      trimAtShare: config.enforcementPolicy === 'compact'
        ? resolveCompactionConfig(config, nativeContext.limit ?? resolveContextLimit(modelId, chat)).highWater : 1,
    };
  } else {
    const { resolveOutboundPromptEstimate } = await import('./prompts/token-estimate');
    estimate = await resolveOutboundPromptEstimate({ chat, modelId });
  }
  const composerTokens = estimateTokensFromText(options?.pendingComposerText?.trim() ?? '');
  const attachmentTokens = options?.pendingAttachmentTokens ?? 0;
  const inFlightTokens = estimateInFlightOverlayTokens(options?.inFlight);

  const lastTurn = resolveLastRequestMetrics(chat);

  return assembleContextBudget({
    modelId,
    modelDisplayName: modelId ? resolveModelDisplayName(modelId) : 'No model',
    limit: lastNative?.limit ?? (modelId ? resolveContextLimit(budgetModelId(chat, modelId), chat) : null),
    estimate,
    composerTokens,
    attachmentTokens,
    inFlightTokens,
    lastTurnPromptTokens: lastTurn?.prompt_tokens ?? null,
    lastTurnCompletionTokens: lastTurn?.completion_tokens ?? null,
    lastTurnTotalTokens: lastTurn?.total_tokens ?? null,
    nativeContext,
    requestPredatesCompaction: !nativeContext && hasNewerManualCheckpoint(chat),
    sessionUsage: chat.tokenLedger?.totals ?? chat.tokenLedgerTotals,
  });
}
