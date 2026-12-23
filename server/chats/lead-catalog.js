// Role-local definitions, not global tools or a new shell grant. A saved
// profile can only gain a narrower operation backed by a capability it has.
const string = { type: 'string' };
const oid = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const base = { branch: string, head: oid };
function tool(name, description, properties, required = Object.keys(properties)) {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

export const leadDefinitions = [
  tool('lead_inspect', 'Inspect the bound checkout: branch, HEAD, recent history, local branch tips and pending paths.', {}),
  tool('lead_commit', 'Commit only these exact tracked or staged paths at the inspected branch and HEAD. No directories or globs.',
    { ...base, paths: { type: 'array', items: string, minItems: 1, maxItems: 64 }, message: string }),
  tool('lead_merge', 'Merge a reviewed local branch into the clean current checkout. Pin both full SHAs from lead_inspect.',
    { ...base, source: string, source_head: oid }),
  tool('lead_pr', 'GitHub origin only. List open PRs or view by number. Close or squash-merge requires number, repository (owner/name), base and full head from view. Never deletes branches.',
    { action: { type: 'string', enum: ['list', 'view', 'close', 'merge'] }, number: { type: 'integer', minimum: 1 },
      repository: string, base: string, head: oid }, ['action']),
];
export const leadNames = new Set(leadDefinitions.map(tool => tool.function.name));

export function withLeadTools(saved, live = saved) {
  const toolPermissions = { ...saved.toolPermissions }, toolEffects = { ...saved.toolEffects };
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
