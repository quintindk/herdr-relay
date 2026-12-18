const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
export const sast = value => value && Number.isFinite(Date.parse(value)) ? `${date.format(new Date(value))} SAST` : '—';
export const ref = task => task.reference || task.id;
export const parentTaskOptions = tasks => [['', '(None)'], ...tasks.filter(task => task.status !== 'cancelled')
  .map(task => [task.id, `${ref(task)} (${task.id}) — ${task.title}`])];
export const agentName = agent => agent.displayName || agent.rawName || agent.name;
export const closed = task => ['done', 'cancelled'].includes(task.status);
export const statuses = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'];
export const canMessage = agent => !agent.deletedAt && (agent.mode === 'headless' || agent.headlessSetupId ? Boolean(agent.conversationId) :
  agent.mode === 'interactive' && Boolean(agent.standingGrant && agent.bindingId));
export const matrixStatus = (agent, gateway) => gateway || agent.remote ? agent.remote && agent.matrixUsername ? `@${agent.matrixUsername}` : 'off' : null;
export const canToggleMatrix = (agent, gateway) => (gateway || agent.remote) && agent.mode === 'interactive' && !agent.deletedAt;
export const canonicalMarkdown = ({ task, comments }) => [
  `# ${ref(task)} — ${task.title}`, '', `Task ID: ${task.id}`, `Status: ${task.status}`,
  `Assignee: ${task.assigneeAgentName || task.responsibleName || task.assignee || 'You'}`, '',
  '## Description', '', task.description ?? '', '', '## Comments', '',
  ...comments.flatMap(comment => [`### ${comment.sender?.name ?? 'Unknown'} · ${sast(comment.createdAt)}`, '', comment.body, '']),
].join('\n');
export const auditModes = ['read', 'inject_exec', 'inject_fill', 'put', 'delete', 'list', 'policy'];
export const auditDecisions = [['allowed', 'Allowed'], ['denied', 'Denied'], ['error', 'Error']];
export const secretsUnavailable = 'Secrets broker is not enabled. Configure secrets.json on the backend to enable it.';
export const secretValuesNotice = 'Secret values are never served to the Web Console.';
export const secretsPolicyFields = [['projects', 'Projects'], ['inject', 'Inject patterns'], ['read', 'Read patterns'], ['deny', 'Deny patterns']];
export const secretsPolicyInputs = policy => secretsPolicyFields.map(([name, label]) => {
  const textarea = name === 'projects';
  return { name, label: `${label} (${textarea ? 'one per line' : 'comma-separated'})`, textarea,
    value: policy?.[name]?.join(textarea ? '\n' : ', ') ?? '' };
});
export const parseSecretsPolicyInputs = values => Object.fromEntries(secretsPolicyFields.flatMap(([name]) => {
  const text = values[name] ?? '';
  const entries = name === 'projects' ? text.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.trim().length > 0) :
    text.split(',').map(entry => entry.trim()).filter(Boolean);
  return entries.length ? [[name, entries]] : [];
}));
