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
