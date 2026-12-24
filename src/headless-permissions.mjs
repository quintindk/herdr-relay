import { requireValue } from './protocol.mjs';

export function validateHeadlessPermissions(permissions) {
  requireValue(permissions && typeof permissions === 'object' && !Array.isArray(permissions) &&
    Object.keys(permissions).every(key => ['mcp', 'shell'].includes(key)) && typeof permissions.mcp === 'boolean' &&
    (permissions.shell === undefined || typeof permissions.shell === 'boolean'), 'invalid_headless_permissions',
  'Explicit MCP boolean required. Shell must be an explicit boolean when supplied');
  return { mcp: permissions.mcp, shell: permissions.shell ?? false };
}

const memoryTools = ['relay_memory_put', 'relay_memory_search', 'relay_memory_list', 'relay_memory_delete'];

const workerTools = ['relay_work_read', 'relay_work_submit', 'relay_work_ask', 'relay_owner_message',
  'relay_delegate', 'relay_children', 'relay_review_child', 'relay_wait_children', 'relay_delay', 'relay_message_send', 'relay_messages',
  'relay_message_inspect', 'relay_agents', 'relay_task_list', 'relay_task_inspect', 'relay_task_comments', 'relay_task_relations',
  'relay_interactive_spawn', 'relay_cli', 'relay_cli_help', 'relay_matrix_send_media', ...memoryTools];

const headlessReadActions = ['read', 'glob', 'grep', 'skill', 'external_directory'];
const headlessWriteActions = ['write', 'edit'];
const envRulesFor = actions => actions.flatMap(action => [
  { action, resource: '*.env', effect: 'deny' },
  { action, resource: '*.env.*', effect: 'deny' },
  { action, resource: '*.env.example', effect: 'allow' },
]);

export const headlessNoticeTools = Object.freeze(['relay_status', 'relay_owner_message', 'relay_message_send', 'relay_messages', 'relay_message_inspect',
  'relay_agents', 'relay_task_list', 'relay_task_inspect', 'relay_task_comments', 'relay_task_relations', 'relay_task_resolve',
  'relay_interactive_spawn', 'relay_cli', 'relay_cli_help', ...memoryTools]);

export function withHeadlessWorkerTools(permissions) {
  const result = [...permissions];
  const lastWildcard = action => result.findLastIndex(r => r.resource === '*' && (r.action === action || r.action === '*'));
  const writeActions = result[lastWildcard('shell')]?.effect === 'allow' ? headlessWriteActions : [];
  for (const action of [...workerTools, ...headlessReadActions, ...writeActions]) {
    if (result[lastWildcard(action)]?.effect === 'allow') continue;
    result.push({ action, resource: '*', effect: 'allow' });
  }
  // OpenCode uses the last matching rule. The example exception must also
  // come after the overlapping *.env.* deny, even in a partially upgraded list.
  const envDenies = new Map();
  for (const rule of envRulesFor(['read', ...writeActions])) {
    const { action, resource, effect } = rule;
    const index = result.findLastIndex(r => r.action === action && r.resource === resource);
    const after = effect === 'allow' ? envDenies.get(action) : lastWildcard(action);
    const current = index > after && result[index].effect === effect ? index : result.push(rule) - 1;
    if (resource === '*.env.*') envDenies.set(action, current);
  }
  return result;
}

export function headlessSecretTools(grant, secretsPolicy = grant.secretsPolicy ?? null) {
  if (grant.noticeOnly || grant.readiness) return [];
  const hasInject = Boolean(secretsPolicy?.inject?.length), hasRead = Boolean(secretsPolicy?.read?.length);
  return [...(hasInject || hasRead ? ['relay_secret_list'] : []), ...(hasRead ? ['relay_secret_get'] : []),
    ...(hasInject ? ['relay_secret_browser_fill', ...(grant.permissions.shell === true ? ['relay_secret_exec'] : [])] : [])];
}

export function headlessSessionPermissions(grant, mcpTools = [], { secretsPolicy = grant.secretsPolicy ?? null } = {}) {
  if (grant.noticeOnly) return [{ action: '*', resource: '*', effect: 'deny' },
    ...headlessNoticeTools.map(action => ({ action, resource: '*', effect: 'allow' }))];
  const actions = ['relay_headless_permissions', 'relay_headless_scope', 'relay_mcp_tools', ...headlessSecretTools(grant, secretsPolicy),
    ...(grant.permissions.mcp ? ['relay_mcp_call', ...mcpTools.map(tool => tool.id).filter(id => !id.startsWith('relay_secret_'))] : []),
    ...(grant.permissions.shell === true && !grant.readiness ? ['relay_shell_call', 'shell'] : [])];
  if (grant.capabilities) actions.push('relay_headless_capabilities',
    ...(grant.capabilities.taskActions.length ? ['relay_headless_task', 'relay_headless_reference_lookup'] : []),
    ...(grant.capabilities.artifacts ? ['relay_headless_artifacts'] : []));
  return withHeadlessWorkerTools([{ action: '*', resource: '*', effect: 'deny' },
    ...[...new Set(actions)].map(action => ({ action, resource: '*', effect: 'allow' }))]);
}
