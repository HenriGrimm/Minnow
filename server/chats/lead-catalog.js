// Role-local definitions, not global tools or a new shell grant. A saved
// profile can only gain a narrower operation backed by a capability it has.
const string = { type: 'string' };
const oid = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const base = { branch: string, head: oid };
function tool(name, description, properties, required = Object.keys(properties)) {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

export const answerDefinition = tool('chat_answer',
  'Resolve one pending_question from chat_read. Use answer only for established facts, citing the basis. For uncertainty or personal decisions use ask_user without answers: the original card appears here. Never approve actions.',
  { chat_id: string, execution_id: string, request_id: string, action: { type: 'string', enum: ['answer', 'ask_user'] },
    basis: string, answers: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { question_id: string, selected_ids: { type: 'array', items: string }, other_text: string },
      required: ['question_id'] } } }, ['chat_id', 'execution_id', 'request_id', 'action']);

export const leadDefinitions = [
  tool('lead_inspect', 'Inspect the bound checkout on human turns or chat updates: branch, HEAD, recent history, local branch tips and pending paths.', {}),
  tool('lead_commit', 'Commit only these exact tracked or staged paths at the inspected branch and HEAD. No directories or globs.',
    { ...base, paths: { type: 'array', items: string, minItems: 1, maxItems: 64 }, message: string }),
  tool('lead_merge', 'Merge a reviewed local branch into the clean current checkout. Pin both full SHAs from lead_inspect.',
    { ...base, source: string, source_head: oid }),
  tool('lead_pr', 'GitHub origin only. List open PRs or view by number. Close or squash-merge requires number, repository (owner/name), base and full head from view. Never deletes branches.',
    { action: { type: 'string', enum: ['list', 'view', 'close', 'merge'] }, number: { type: 'integer', minimum: 1 },
      repository: string, base: string, head: oid }, ['action']),
];
export const leadNames = new Set(leadDefinitions.map(tool => tool.function.name));

// Only the server can enqueue this provenance. Neither a peer message nor
// the text of a completion report can grant access to the checkout.
export function isLeadRepoUpdate(command) {
  const origin = command?.provenance;
  return origin?.actor === 'system' && origin.source === 'lead_watch' &&
    origin.kind === 'chat_update' && Boolean(origin.deliveryId);
}

export function withLeadAnswer(saved, live = saved) {
  if (Object.hasOwn(saved.toolPermissions, 'chat_answer') ||
      !['chat_send', 'chat_read', 'ask_question'].every(name => saved.toolPermissions[name] === 'full') ||
      live !== saved && live.toolPermissions.chat_answer !== 'full') return saved;
  return { ...saved, toolPermissions: { ...saved.toolPermissions, chat_answer: 'full' },
    toolEffects: { ...saved.toolEffects, chat_answer: 'external-write' } };
}

export function withLeadTools(saved, live = saved) {
  const base = withLeadAnswer(saved, live);
  const toolPermissions = { ...base.toolPermissions }, toolEffects = { ...base.toolEffects };
  for (const name of leadNames) {
    const write = name !== 'lead_inspect';
    if (Object.hasOwn(toolPermissions, name) || toolPermissions.git_status !== 'full'
        || write && toolPermissions.git_commit !== 'full'
        || name === 'lead_pr' && toolPermissions.execute_command !== 'full'
        || live !== saved && live.toolPermissions[name] !== 'full') continue;
    toolPermissions[name] = 'full';
    toolEffects[name] = write ? 'git-write' : 'read';
  }
  return { ...saved, toolPermissions, toolEffects };
}
