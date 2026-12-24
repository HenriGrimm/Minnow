import type { ChatCommand, ChatExecutionState, ModelSelection, AgentConversationsFeature, ChatTaskResult, ChatContractIssue } from './contracts.js';
import type { ChatCaller } from './caller.js';
import type { ChatContext, ChatTargetContext } from './context.js';
import type { ChatRepository, CommandRecord, ExecutionRecord, ExecutionFence, ProfileInput } from './repository.js';
import type { TranscriptMessage } from '../runner/transcript-store.js';
import type { TurnResult } from '../runner/run-turn.js';

export interface ChatCommandReceipt {
  commandId: string; chatId: string; state: CommandRecord['state']; disposition: string;
  mode?: 'auto' | 'queue' | 'steer';
  position: number; revision: number; executionId: string | null; runId: string | null;
  messageId: string | null; held: boolean; result: unknown; error: unknown; replayed: boolean; link: string;
  assistantFinal?: string;
}
export interface ChatSteerInput { messages: TranscriptMessage[]; rowIds: number[] }
export interface ChatHostExecutionInput {
  command: ChatCommand; execution: ExecutionRecord; fence: ExecutionFence; signal: AbortSignal;
  steerSignal(): AbortSignal;
  /** Already persisted under the same fence; return these rows at the runner boundary without appending them again. */
  takeSteers(): ChatSteerInput | null;
}
export interface ChatExecutionHost {
  id: string;
  kind: 'server' | 'renderer' | 'cli' | 'scheduler';
  supportsSteer?: boolean;
  capabilities?: readonly string[];
  canRun?(input: { command: ChatCommand; target: ChatTargetContext; execution: ExecutionRecord | null }): boolean | Promise<boolean>;
  execute(input: ChatHostExecutionInput): TurnResult | Promise<TurnResult>;
}
export interface ChatSendInput {
  chatId: string; message: string; mode?: 'auto' | 'queue' | 'steer'; clientRequestId?: string;
  /** Workspace Lead follow-ups only. Edits require an existing worktree. */
  requiresEdits?: boolean;
  executionId?: string;
  images?: Array<{ name: string; dataUrl: string }>;
  intent?: import('./contracts.js').ChatSendIntent;
  replyToCommandId?: string;
  /** Internal system ingress only; authenticated adapters cannot accept this from ordinary sends. */
  delivery?: { runId: string; deliveryId: string; causalRootId?: string; causalDepth?: number; cancellationEpoch?: number };
}
export interface ChatStopInput {
  chatId: string; executionId?: string; runId?: string; scope?: 'turn' | 'tree' | 'agents'; clientRequestId?: string;
  expectedLegacyOwnerId?: string;
}
export interface ChatQueueControlInput {
  chatId: string; targetCommandId: string; expectedRevision: number; clientRequestId?: string;
}
export interface ChatServiceEvent {
  type: 'command' | 'execution' | 'execution_error' | 'configuration'; chatId: string;
  commandId?: string; executionId?: string; status?: string;
}
export interface ReservedChatTask {
  chatId: string; commandId: string; runId: string; attemptId: string; executionId: string;
  /** Call only after the graph durably appended attempt.started. Repeated calls return the same promise. */
  activate(): Promise<TurnResult>;
  stop(): void;
  /** Resolves after canonical attempt settlement; graph task/command publication remains separate. */
  finished: Promise<TurnResult>;
}
export interface DeferredChatTask { deferred: true; reason: string }
export interface OrdinaryChatConsentProof { requestId: string; toolCallId: string; signal?: AbortSignal }
type OrdinaryChatWriteAuthorization = OrdinaryChatConsentProof | { signal: AbortSignal | undefined };
export interface OrdinaryChatCreateInput {
  name: string; message?: string; selection?: ModelSelection; reasoningEffort?: NonNullable<ModelSelection['options']>['reasoningEffort']; workspaceId?: string; enableWorktree?: boolean; reportBack?: boolean; clientRequestId: string;
}
export interface OrdinaryChatCreateReceipt {
  chatId: string; link: string; commandId?: string; modelSelection?: ModelSelection; disposition: 'created' | 'queued'; replayed: boolean;
}
type OrdinaryPeerAction = { chatId: string } & Record<string, unknown>;
type OrdinaryPeerOperation = 'send' | 'stop' | 'read';
export interface ChatCommandService {
  ordinaryEligibility(caller: ChatCaller, chatId: string): Promise<{ chatId: string; route: string; eligible: boolean; reason: string; revision: number }>;
  promote(caller: ChatCaller, input: { chatId: string; expectedRevision: number; clientRequestId: string }): Promise<{ chatId: string; disposition: string; revision: number; replayed: boolean }>;
  createOrdinary(caller: ChatCaller, input: OrdinaryChatCreateInput, options?: {
    confirm?(action: unknown, preview: Record<string, unknown>): Promise<OrdinaryChatConsentProof>;
    settleReceipt?(receipt: OrdinaryChatCreateReceipt): void;
    signal?: AbortSignal;
  }): Promise<OrdinaryChatCreateReceipt>;
  describeOrdinaryAction(caller: ChatCaller, operation: OrdinaryPeerOperation, input: OrdinaryPeerAction): Promise<{
    action: unknown; preview: Record<string, unknown>;
  } | null>;
  verifyOrdinaryAction(caller: ChatCaller, operation: OrdinaryPeerOperation, input: OrdinaryPeerAction, target: ChatTargetContext, proof?: OrdinaryChatConsentProof): void;
  ordinaryReport(caller: ChatCaller, target: ChatTargetContext): string | null;
  siblingAuthority?(caller: ChatCaller, source: ChatTargetContext, target: ChatTargetContext): Promise<{
    leadChatId: string; sourceCheckoutIdentity: string;
  } | null>;
  ordinaryAssignment(caller: ChatCaller, source: ChatTargetContext, target: ChatTargetContext, operation: 'read' | 'send' | 'stop' | 'retry'): { commandId: string } | null;
  retryAssignedWorktree(caller: ChatCaller, input: { chatId: string; expectedIntentId: string }, signal?: AbortSignal): Promise<{ chatId: string; commandId: string; status: 'ready' | 'failed' | 'cancelled' }>;
  replayAgentAction(caller: ChatCaller, operation: 'send' | 'stop', input: ChatSendInput | ChatStopInput): Promise<ChatCommandReceipt | null>;
  send(caller: ChatCaller, input: ChatSendInput, proof?: OrdinaryChatWriteAuthorization): Promise<ChatCommandReceipt>;
  chooseWorkspace(caller: ChatCaller, input: import('./workspace-preparation.js').ChatWorkspaceChoice): Promise<{ chat: import('./repository.js').ChatShell }>;
  recoverMissingWorktree(chatId: string, workspacePath: string): Promise<boolean>;
  fork(caller: ChatCaller, input: {
    chatId: string; messageId: string; expectedRevision: number; message?: string; selection?: ModelSelection; clientRequestId: string;
  }): Promise<{ chatId: string; sourceChatId: string; sourceMessageId: string; commandId: string; revision: number;
    disposition: string; link: string; replayed: boolean }>;
  /** Manual compaction of an idle chat ("Compact now"). */
  compactHistory(caller: ChatCaller, input: { chatId: string; clientRequestId: string }): Promise<{ chatId: string; rowId: number;
    messageId: string; revision: number; replayed: boolean; status: string }>;
  rewriteHistory(caller: ChatCaller, input: { chatId: string; index: number; expectedHistoryDigest: string; clientRequestId: string } & (
    { action: 'delete' } | { action: 'replay'; /** Follow a model switch made since the message was sent. */ currentModel?: true } |
    { action: 'edit'; message: string; text: string }
  )): Promise<{ chatId: string; action: 'delete' | 'replay' | 'edit'; index: number; clientRequestId: string;
    revision: number; commandId: string | null; replayed: boolean }>;
  configure(caller: ChatCaller, input: {
    chatId: string; action?: 'configure'; selection?: ModelSelection; modeId?: string;
    name?: string; expectedName?: string; pinned?: boolean; archived?: boolean; expectedProfileVersion?: number; clientRequestId: string;
  }): Promise<{ chatId: string; profileReference?: import('./contracts.js').AgentProfileReference; disposition: string; replayed?: boolean }>;
  /** Server-only bridge for verified terminal legacy journal runs. Never exposed as a transport action. */
  admitLegacyCompletion(caller: ChatCaller, input: Pick<ChatSendInput, 'chatId' | 'message' | 'clientRequestId'> & {
    delivery: NonNullable<ChatSendInput['delivery']>; retainOnly?: boolean;
  }, options?: { canAdmit?: () => boolean }): Promise<ChatCommandReceipt>;
  stop(caller: ChatCaller, input: ChatStopInput, proof?: OrdinaryChatWriteAuthorization): Promise<ChatCommandReceipt>;
  /** Trusted task-runtime cancellation, pinned to an already admitted execution. */
  stopExecution(executionId: string): boolean;
  waitExecution(executionId: string): Promise<unknown>;
  startAdmittedChildTask(input: { commandId: string; runId: string; attemptId: string; signal?: AbortSignal }): Promise<ReservedChatTask | DeferredChatTask>;
  /** Trusted graph adapter only, after its terminal journal fold has committed. */
  settleChildTask(input: { commandId: string; runId: string; result: ChatTaskResult; error?: ChatContractIssue }): ChatCommandReceipt;
  editQueued(caller: ChatCaller, input: ChatQueueControlInput & { message: string }): Promise<ChatCommandReceipt>;
  removeQueued(caller: ChatCaller, input: ChatQueueControlInput): Promise<ChatCommandReceipt>;
  pushQueued(caller: ChatCaller, input: ChatQueueControlInput): Promise<ChatCommandReceipt>;
  readCommand(caller: ChatCaller, commandId: string): Promise<ChatCommandReceipt & { command: ChatCommand; effectiveCommand: ChatCommand }>;
  status(caller: ChatCaller, chatId: string): Promise<{
    chat: Record<string, unknown>;
    execution: { executionId: string; commandId: string | null; runId: string | null; status: ChatExecutionState; createdAt: number; updatedAt: number; settledAt: number | null } | null;
    pending: Array<ChatCommandReceipt & { kind: ChatCommand['kind']; preview: string }>;
  }>;
  registerHost(host: ChatExecutionHost): () => void;
  kick(chatId: string): Promise<void>;
  consumeSteers(executionId: string, fence: ExecutionFence): ChatSteerInput | null;
  drainControls(chatId: string): Promise<boolean>;
  canResumeQuestionExecution(executionId: string): boolean;
  ownsExecution(executionId: string): boolean;
  idle(chatId?: string): Promise<void>;
  recoverExecutions(verifyQuiescence: (execution: ExecutionRecord, lease: ExecutionFence) =>
    Promise<{ verified: boolean; source: string; checkedAt: number } | null> |
    { verified: boolean; source: string; checkedAt: number } | null): Promise<ExecutionRecord[]>;
  notifyExecution(event: { chatId: string; executionId: string; status: ChatExecutionState }): void;
  dispose(): Promise<void>;
}
export function createChatCommandService(options: {
  repository?: ChatRepository;
  context: Pick<ChatContext, 'resolveTarget'> & Partial<Pick<ChatContext, 'project'>>;
  captureProfile?: (input: { target: ChatTargetContext; selection: ModelSelection; caller: ChatCaller; input: ChatSendInput | OrdinaryChatCreateInput | Parameters<ChatCommandService['configure']>[1] }) => Promise<ProfileInput> | ProfileInput;
  defaultOrdinaryModel?: () => ModelSelection | undefined | Promise<ModelSelection | undefined>;
  captureTurnIntent?: typeof import('./preparation.js').captureChatTurnIntent;
  captureNativeSelection?: (selection: ModelSelection) => Promise<Record<string, unknown>> | Record<string, unknown>;
  captureWorkspacePreparation?: (target: ChatTargetContext, options?: { newChat?: boolean }) => Promise<import('./workspace-preparation.js').ChatWorkspaceIntent | null>;
  admitWorkspacePreparation?: (chatId: string, intent: import('./workspace-preparation.js').ChatWorkspaceIntent) => void;
  retryWorkspacePreparation?: (input: { chatId: string; expectedIntentId: string; signal?: AbortSignal }) => Promise<unknown>;
  applyWorkspaceChoice?: (caller: ChatCaller, input: Parameters<ChatCommandService['chooseWorkspace']>[1]) => Promise<{ chat: import('./repository.js').ChatShell }>;
  detachMissingWorktree?: (observed: import('./repository.js').ChatShell) => boolean;
  admitCausality?: (input: { caller: ChatCaller; command: ChatCommand }) => { causalRootId: string; causalDepth: number; agentCoordination?: boolean };
  siblingAuthority?: ChatCommandService['siblingAuthority'];
  resolveModelSelection?: (input: { target: ChatTargetContext; caller: ChatCaller; input: ChatSendInput | Parameters<ChatCommandService['configure']>[1] | Parameters<ChatCommandService['fork']>[1]; selection: ModelSelection; resolveCliDefaults?: boolean }) =>
    Promise<ModelSelection | { selection: ModelSelection }> | ModelSelection | { selection: ModelSelection };
  feature?: () => AgentConversationsFeature;
  ordinaryFeature?: () => import('./contracts.js').OrdinaryChatExecutionFeature;
  canResumeQuestionExecution?: (executionId: string) => boolean;
  now?: () => number; id?: () => string; leaseMs?: number; maxPendingCommands?: number;
  hasExternalOwner?: (chatId: string) => boolean;
  /** Migration-only: exact branded legacy caller identity plus the still-live raw owner must be rechecked by the runtime. */
  isExternalExecutionActive?: (caller: ChatCaller) => boolean;
  getExternalOwner?: (chatId: string) => { ownerId: string; executionId?: string; runId?: string } | null;
  /** Stop only the captured owner. A replacement returns stopRequested:false; retries are idempotent by commandId. */
  stopExternalOwner?: (input: { chatId: string; commandId: string; requestedAt: number;
    owner: { ownerId: string; executionId?: string; runId?: string } }) =>
    Promise<{ stopRequested: boolean }> | { stopRequested: boolean };
  /** Must cancel only work admitted at/before this captured boundary; replay is idempotent by commandId. */
  cancelTree?: (input: { chatId: string; commandId: string; cancellationEpoch: number; throughPosition: number; record: CommandRecord }) => Promise<void> | void;
  /** Ensure/register the durable graph run only; startAdmittedChildTask is its separately licensed attempt path. */
  admitChildTask?: (input: { record: CommandRecord; target: ChatTargetContext }) =>
    Promise<{ ready?: boolean; runId?: string }> | { ready?: boolean; runId?: string };
  onEvent?: (event: ChatServiceEvent) => void | Promise<void>;
  onCommand?: (command: CommandRecord) => void | Promise<void>;
  onError?: (error: unknown) => void;
}): ChatCommandService;
