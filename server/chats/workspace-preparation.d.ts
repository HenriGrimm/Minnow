import type { ChatRepository, ChatShell, ExecutionRecord, ExecutionFence } from './repository.js';
import type { ChatContext, ChatTargetContext } from './context.js';
import type { ChatCommand } from './contracts.js';

export interface CheckoutBinding {
  path: string; checkoutIdentity: string; commonIdentity: string; gitIdentity: string; branch: string; head: string;
}
export interface MirrorSource {
  path: string; checkoutIdentity: string; repos: Array<CheckoutBinding & { id: string }>;
}
export interface MirrorBinding extends MirrorSource { branch: string }
export interface InitialWorkspaceSource {
  path: string; checkoutIdentity: string; head: null;
  commonIdentity?: string; gitIdentity?: string; branch?: string;
}
export interface ChatWorkspaceIntent {
  version: 1; kind: 'automatic'; id: string; chatId: string; projectId: string;
  source: CheckoutBinding | MirrorSource | InitialWorkspaceSource; sourceWorkspaceId: string; slotPath: string; title: string;
  /** Copies of the workspace's other folders, beside the main folder's checkout at `slotPath`. */
  folderSet?: import('../worktree/folder-plan.js').FolderSetPlan;
  manual?: { branch: string; baseRef: string; checkoutExisting: boolean };
  external?: true;
}
export interface ChatWorkspaceState {
  intent: ChatWorkspaceIntent; status: 'pending' | 'preparing' | 'ready' | 'failed' | 'cancelled' | 'local';
  binding: CheckoutBinding | MirrorBinding | null; error?: string | null;
  /** Local retained a checkout whose dependency preparation completed. */
  retainedReady?: boolean;
  retained?: ChatWorkspaceState;
}
export type ChatWorkspaceChoice = { chatId: string; expectedIntentId: string | null; clientRequestId?: string } & (
  { action: 'retry' | 'local' | 'enable' } | { action: 'attach'; path: string } |
  ({ action: 'create' } & NonNullable<ChatWorkspaceIntent['manual']>)
);
export interface WorkspacePreparationInput {
  command: ChatCommand; execution: ExecutionRecord; fence: ExecutionFence; signal?: AbortSignal;
}
export function rebindChatWorkspacePolicy(policy: import('./policy.js').ChatPolicyInput,
  binding: { sourceWorkspaceId: string; workspaceId: string }): import('./policy.js').ChatPolicySnapshot;
export function createChatWorkspacePreparation(options: {
  repository: ChatRepository; context: Pick<ChatContext, 'project' | 'resolveTarget' | 'verifyMirroredSlot'>;
  enableWorktree?: (input: { chatId: string; title: string; signal?: AbortSignal; folderSet?: ChatWorkspaceIntent['folderSet'] | null;
    manual?: ChatWorkspaceIntent['manual']; onCheckout: (result: { path: string; branch: string }) => Promise<void> }) => Promise<{ ok: boolean; path?: string; branch?: string; error?: string }>;
  onChange?: (chatId: string) => unknown; id?: () => string;
}): {
  capture(target: ChatTargetContext, choice?: { kind: 'automatic' | 'local' }, options?: { newChat?: boolean }): Promise<ChatWorkspaceIntent | null>;
  /** Call inside the same repository.atomic transaction as admitCommand. */
  admit(chatId: string, intent: ChatWorkspaceIntent | null): void;
  prepare(input: WorkspacePreparationInput): Promise<{ execution: ExecutionRecord; target: ChatTargetContext }>;
  read(chatId: string): ChatWorkspaceState | null;
  /** Authenticated human-only action. Null expects no admitted setup. */
  chooseLocal(input: { chatId: string; expectedIntentId: string | null }): ChatShell;
  detachMissingWorktree(observed: ChatShell): boolean;
  /** Authenticated human Retry; prepares dependencies but never replays inference. */
  retry(input: { chatId: string; expectedIntentId: string; signal?: AbortSignal }): Promise<ChatShell>;
  stopRetry(chatId: string, executionId?: string): boolean;
  applyChoice(caller: import('./caller.js').ChatCaller, input: ChatWorkspaceChoice): Promise<{ chat: ChatShell }>;
};
