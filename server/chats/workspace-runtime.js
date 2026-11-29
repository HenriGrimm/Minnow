import { ChatContractError } from './contracts.js';
import { createChatWorkspaceResolver } from './workspace.js';
import { createChatWorkspaceRepository } from './workspace-repository.js';

export async function resolveDelegationWorkspace(runtime, input) {
  const result = await runtime.workspaceResolver.resolve({ ...input, sourceTarget: input.target });
  // Refresh after allocation so a newly created checkout is visible too.
  const target = await runtime.context.resolveTarget(input.target.chat.id);
  return { ...result.chatPatch, scope: result.scope, registry: target.registry, binding: result.binding };
}

/** Bind protected allocations to the same project context used for all admissions. */
export function installChatWorkspaces(runtime, options = {}) {
  const assertActive = caller => {
    if (!runtime.isExecutionCallerActive(caller)) throw new ChatContractError('caller_not_active', 'The allocating execution is no longer active');
  };
  const resolver = createChatWorkspaceResolver({
    ...options,
    workspaceRepository: options.workspaceRepository ?? createChatWorkspaceRepository({ db: runtime.repository.getDatabase() }),
    refreshSourceTarget: async (caller, chatId) => {
      assertActive(caller);
      const target = await runtime.context.resolveTarget(chatId);
      assertActive(caller);
      return target;
    },
  });
  runtime.workspaceResolver = resolver;
  runtime.context.setWorkspaceEdgesLoader(project => resolver.listVerifiedEdges(project));
  return resolver;
}
