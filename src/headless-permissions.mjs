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

export const headlessNoticeTools = Object.freeze(['relay_status', 'relay_owner_message', 'relay_message_send', 'relay_messages', 'relay_message_inspect',
  'relay_agents', 'relay_task_list', 'relay_task_inspect', 'relay_task_comments', 'relay_task_relations', 'relay_task_resolve',
  'relay_interactive_spawn', 'relay_cli', 'relay_cli_help', ...memoryTools]);

export function withHeadlessWorkerTools(permissions) {
  const explicit = new Set(permissions.filter(rule => rule.resource === '*').map(rule => rule.action));
  return [...permissions, ...workerTools.filter(action => !explicit.has(action)).map(action => ({ action, resource: '*', effect: 'allow' }))];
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
  const permissions = [{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: `${grant.directory}/${grant.contract}`, effect: 'allow' },
    ...(grant.contractFiles ?? []).map(f => ({ action: 'read', resource: `${grant.directory}/${f.path}`, effect: 'allow' }))];
  const actions = ['relay_headless_permissions', 'relay_headless_scope', 'relay_mcp_tools', ...headlessSecretTools(grant, secretsPolicy),
    ...(grant.permissions.mcp ? ['relay_mcp_call', ...mcpTools.map(tool => tool.id).filter(id => !id.startsWith('relay_secret_'))] : []),
    ...(grant.permissions.shell === true ? ['relay_shell_call', 'shell'] : [])];
  if (grant.capabilities) actions.push('relay_headless_capabilities',
    ...(grant.capabilities.taskActions.length ? ['relay_headless_task', 'relay_headless_reference_lookup'] : []),
    ...(grant.capabilities.artifacts ? ['relay_headless_artifacts'] : []));
  return withHeadlessWorkerTools([...permissions, ...[...new Set(actions)].map(action => ({ action, resource: '*', effect: 'allow' }))]);
}
