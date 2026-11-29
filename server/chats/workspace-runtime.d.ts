import type { ChatDelegationOptions } from './delegation';
import type { ChatWorkspaceResolver, createChatWorkspaceResolver } from './workspace';
type ResolveWorkspace = NonNullable<ChatDelegationOptions['resolveWorkspace']>;
export function resolveDelegationWorkspace(runtime: any, input: Parameters<ResolveWorkspace>[0]): ReturnType<ResolveWorkspace>;
export function installChatWorkspaces(runtime: any, options?: Parameters<typeof createChatWorkspaceResolver>[0]): ChatWorkspaceResolver;
