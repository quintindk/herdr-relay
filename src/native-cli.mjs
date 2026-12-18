import { parseArgs } from 'node:util';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { injectEnv, withSpan, withSpanSync } from './telemetry.mjs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { workerConnection } from '../packages/opencode-relay/worker-context.mjs';
import { call } from './client.mjs';
import { nativeBackendClient } from './backend-client.mjs';
import { requireValue } from './protocol.mjs';
import { previewCron } from './cron-schedule.mjs';
import { enrolInteractive, attachInteractive, listEnrolments, activeAgentPages, launchInteractive, nativeConnection, configureInteractiveNode } from './native-enrol.mjs';
import { nativeAdmin, adminHelp } from './native-admin-cli.mjs';
import { boardContext } from './native-onboarding.mjs';
import { readPrivateJson } from './private-files.mjs';
import { maintenanceCli } from './upgrade-cli.mjs';
import { renameHerdrWorkspace } from '../packages/opencode-relay/herdr-session.mjs';
import { nativeWorkerApi } from './native-worker-api.mjs';
import { relocateInteractive } from './native-agent-relocation.mjs';
import { executionCliInvocation, readOnlyCliInvocation, nativeCliCollections } from './native-cli-surface.mjs';
import { attachTaskFile, listTaskAttachments, downloadTaskAttachment, detachTaskAttachment } from './task-attachments-cli.mjs';
import { withinRoots } from './interactive-contract.mjs';
import { memoryHelp, nativeMemoryCli } from './native-memory-cli.mjs';
import { nativeSecretCli, secretHelp } from './native-secret-cli.mjs';

function executionFileScope(context, contextPath) {
  const active = process.env.RELAY_CLI_WORKSPACE_DIR ? resolve(process.env.RELAY_CLI_WORKSPACE_DIR) : undefined;
  const enrolled = context.directory ? resolve(context.directory) : undefined;
  requireValue(active || enrolled, 'execution_workspace_required', 'Execution file operations require an authorised workspace root', 403);
  requireValue(!active || !enrolled || withinRoots(active, [enrolled]), 'execution_workspace_mismatch',
    'The active workspace must be within the enrolled workspace', 403);
  const defaults = [join(homedir(), '.config'), join(homedir(), '.local/state'), join(homedir(), '.local/share'),
    process.env.XDG_CONFIG_HOME, process.env.XDG_STATE_HOME, process.env.XDG_DATA_HOME].filter(Boolean);
  return { workspaceRoot: active || enrolled, enrolledRoot: enrolled, workspaceIdentity: context.directoryIdentity,
    excludedRoots: [dirname(resolve(context.socketPath)), dirname(resolve(contextPath)), dirname(realpathSync(contextPath)),
    ...[process.env.RELAY_CLI_STATE_DIR, process.env.RELAY_NATIVE_CONTEXT && dirname(resolve(process.env.RELAY_NATIVE_CONTEXT))].filter(Boolean).map(dir => resolve(dir)),
    ...defaults.flatMap(dir => ['herdr-relay', 'herdr-relay-native', 'herdr-relay-backend'].map(name => join(dir, name)))] };
}

export const nativeHelp = `herdr-relay native (Tasks and Collaboration)
  headless provision|inspect --file MANIFEST_JSON [--config NODE_JSON] [--apply] [--schedule-output NEW_JSON]
  agent provision --file MANIFEST_JSON [--config NODE_JSON] [--apply] [--schedule-output NEW_JSON]  [native headless, plans by default]
  agent enrol --here|--session ID --reserved [--config PRIVATE_NODE_JSON] [--directory DIR] [--name NAME] [--transport tools|cli]
    [--remote [--matrix-username SLUG]] [--service-registration FILE] --context OWNER_JSON
  agent enrolments [--directory DIR] [--config PRIVATE_NODE_JSON] --context OWNER_JSON
  agent remote enable|disable AGENT [--username SLUG] [--revision N] [--key KEY] [--context OWNER_JSON]
  agent attach --here|--session ID --agent ID --generation N --key KEY [--config PRIVATE_NODE_JSON] [--directory DIR] --context OWNER_JSON
  agent launch [--agent ID] [--directory DIR] [--config PRIVATE_NODE_JSON] [--key KEY] [--json] --context OWNER_JSON
  agent relocate --agent ID --session ID --generation N --from-directory OLD --directory NEW --context OWNER_JSON
    [--config NODE_JSON] [--apply --key KEY --preview-hash HASH]  [same root chat; preview first, no replay]
  interactive grant|request|dispatch --file PAYLOAD_JSON --key KEY --context OWNER_JSON
  interactive repair-preview --file JSON --context CONTEXT
  interactive repair-request --file JSON --key KEY --context OWNER_JSON  [request a permission repair]
  interactive list|inspect [ID] --context OWNER_JSON
  interactive revoke|cancel ID --revision N --key KEY [--reason TEXT] --context OWNER_JSON
  node install|run --config PRIVATE_NODE_JSON
  node ensure --config PRIVATE_NODE_JSON --session ID  [reuse the running node, otherwise install/start it]
  node configure-interactive --config PRIVATE_NODE_JSON --file POLICY_JSON  [restart the node afterwards]
  inbox install --here|--session HUMAN_SESSION_ID --context OWNER_JSON [--config-dir DIR] [--evidence-file FILE]
  task|comment|agent|node|execution|schedule|occurrence list [--limit N] [--cursor TOKEN]
  task|comment|agent|node|execution|schedule|occurrence inspect ID
  task create|edit|comment --file PAYLOAD_JSON --key KEY
  task resolve VALUE [--scope ALIAS_SCOPE]  [returns resolved, ambiguous or not_found, never guesses]
  task resolve --reference REL-32  [explicit primary-reference lookup]
  task attach TASK --file PATH --key KEY [--name NAME] [--mime TYPE]
  task attachments TASK [--limit N] [--cursor TOKEN] [--status active|detached]
  task download TASK ATTACHMENT --output PATH [--force]
  task detach TASK ATTACHMENT --revision N --key KEY [--reason TEXT]
  task-reference grant|revoke --file PAYLOAD_JSON --key KEY --context OWNER_JSON  [backend-root namespace approval]
  task-reference list|inspect [ID] --context CONTEXT  [inspect namespace-grant revisions]
  task complete|cancel ID --revision N --key KEY  [changes task status]
  execution request --file PAYLOAD_JSON --key KEY
  execution cancel ID --revision N --reason TEXT --key KEY
  execution handback ID --revision N --reason TEXT --key KEY  [withdraw the assignment]
  node recover list|work|publication|attachment ...  [audited local recovery; node recover --help]
  schedule preview --cron EXPR [--timezone Africa/Johannesburg]
  schedule create --file PAYLOAD_JSON --key KEY  [payload: {id,definition}, enabled must be explicit]
  schedule pause|resume ID --revision N --key KEY
  schedule cancel ID --revision N --reason TEXT --key KEY
  schedule result-notifications ID --revision N --inbox true|false --requester true|false --key KEY
    Run results go to the Inbox and the online requester.
  work read|submit|ask|... --context WORKER_JSON --execution ID --run ID [--key KEY] [--file PAYLOAD_JSON]
${memoryHelp}
${secretHelp}
  board [--context OWNER_JSON] [--json]  [Tasks, Agents, Inbox, Grants, Schedules]
  command --file COMMAND_JSON  [advanced native {key,action,payload}]
Set --context or RELAY_NATIVE_CONTEXT for backend commands.
Board prefers the joined node's scoped operator.json, otherwise the local backend owner.json.
Grants manages security requests, standing permissions and revocation. Inbox manages work decisions.
Worker commands use scoped worker credentials, never an owner context.
Payload files contain the exact native backend fields documented by each command.
Task-independent messaging: work message-send|messages|message uses --context PRIVATE_WORKER_JSON,
with --key for sends and --file for message/query fields. No task/execution/run is required.
Plain owner Inbox: work owner-message --context PRIVATE_WORKER_JSON --key KEY --file MESSAGE_JSON
with {subject?,body}. Headless workers may supply --execution ID --run ID for run attribution.
Enrolment never starts/restarts OpenCode or grants permissions. Start the node separately.
Run-now for an existing native cron is not implemented. Use an explicit execution request.
Pause must be acknowledged by the owner node. Already admitted work is not interrupted.`;

export async function main(args) {
  if (args[0] === 'secret') return nativeSecretCli(args.slice(1));
  requireValue(process.env.RELAY_CLI_READ_ONLY !== '1' || readOnlyCliInvocation(['native', ...args]),
    'agent_cli_read_only', 'Enrolled read-only CLI scope cannot perform mutations or lifecycle administration', 403);
  requireValue(!process.env.RELAY_CLI_EXECUTION_ID || executionCliInvocation(['native', ...args]),
    'execution_cli_scope', 'Execution-scoped CLI cannot perform local lifecycle or operator administration', 403);
  if (args[0] === 'headless' || args[0] === 'agent' && args[1] === 'provision') {
    const { headlessCli } = await import('./native-headless.mjs');
    return headlessCli(args[0] === 'agent' ? ['headless', ...args.slice(1)] : args);
  }
  if (args[0] === 'node' && args[1] === 'recover') {
    const { nodeRecoveryCli } = await import('./node-recovery-cli.mjs'); return nodeRecoveryCli(args);
  }
  if (args[1] === 'upgrade' || args[0] === 'upgrade') { if (await maintenanceCli(args)) return; }
  if (args[0] === 'work') {
    const { main: worker } = await import('./node-worker-cli.mjs');
    return worker(args.slice(1));
  }
  if (args[0] === 'memory') return nativeMemoryCli(args.slice(1));
  if (await nativeAdmin(args)) return;
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...Object.fromEntries(['context', 'file', 'key', 'revision', 'reason', 'cron', 'timezone', 'limit', 'cursor', 'config', 'directory', 'session', 'transport', 'service-registration', 'config-dir', 'evidence-file', 'name', 'agent', 'generation', 'reference', 'scope', 'inbox', 'requester', 'from-directory', 'preview-hash', 'output', 'mime', 'status', 'matrix-username', 'username'].map(k => [k, { type: 'string' }])),
    help: { type: 'boolean' }, here: { type: 'boolean' }, reserved: { type: 'boolean' }, json: { type: 'boolean' }, apply: { type: 'boolean' }, force: { type: 'boolean' }, remote: { type: 'boolean' },
  } });
  const [group, action, id, secondaryId] = positionals;
  if (values.help || !group) { console.log(`${nativeHelp}\n\n${adminHelp}`); return; }
  const output = value => console.log(JSON.stringify(value, null, 2));
  const presentAttachment = async result => {
    let workspaceRename;
    try { workspaceRename = await renameHerdrWorkspace(null, result); }
    catch { workspaceRename = { state: 'unconfirmed' }; }
    output({ ...result, workspaceRename });
  };
  const agentRemote = group === 'agent' && action === 'remote';
  requireValue(positionals.length <= (agentRemote || group === 'task' && ['download', 'detach'].includes(action) ? 4 : 3), 'invalid_request', 'Unexpected positional arguments');
  const allowed = group === 'node' && ['install', 'run'].includes(action) ? ['config']
    : group === 'node' && action === 'configure-interactive' ? ['config', 'file']
    : group === 'node' && action === 'ensure' ? ['config', 'session']
    : group === 'inbox' && action === 'install' ? ['context', 'here', 'session', 'config-dir', 'evidence-file']
    : group === 'agent' && action === 'enrol' ? ['context', 'here', 'session', 'config', 'reserved', 'directory', 'transport', 'service-registration', 'name', 'key', 'remote', 'matrix-username']
    : agentRemote ? ['context', 'key', 'username', 'revision']
    : group === 'agent' && action === 'attach' ? ['context', 'here', 'session', 'config', 'directory', 'service-registration', 'agent', 'generation', 'key']
    : group === 'agent' && action === 'enrolments' ? ['context', 'config', 'directory']
    : group === 'agent' && action === 'relocate' ? ['context', 'session', 'agent', 'generation', 'from-directory', 'directory', 'config', 'service-registration', 'apply', 'key', 'preview-hash']
    : group === 'agent' && action === 'launch' ? ['context', 'config', 'directory', 'agent', 'key', 'json', 'service-registration']
    : group === 'schedule' && action === 'preview' ? ['cron', 'timezone']
    : group === 'schedule' && action === 'result-notifications' ? ['context', 'revision', 'key', 'inbox', 'requester']
    : group === 'board' ? ['context', 'json']
    : group === 'task' && action === 'resolve' ? ['context', 'reference', 'scope']
    : group === 'task' && action === 'attach' ? ['context', 'file', 'key', 'name', 'mime']
    : group === 'task' && action === 'attachments' ? ['context', 'limit', 'cursor', 'status']
    : group === 'task' && action === 'download' ? ['context', 'output', 'force']
    : group === 'task' && action === 'detach' ? ['context', 'revision', 'key', 'reason']
    : group === 'interactive' && action === 'repair-preview' ? ['context', 'file']
    : group === 'interactive' && ['grant', 'request', 'dispatch', 'repair-request'].includes(action) ? ['context', 'file', 'key']
    : action === 'list' ? ['context', 'limit', 'cursor'] : action === 'inspect' ? ['context']
    : group === 'command' ? ['context', 'file']
    : ['create', 'edit', 'comment', 'request'].includes(action) || group === 'task-reference' && ['grant', 'revoke'].includes(action) ? ['context', 'file', 'key']
    : ['context', 'revision', 'key', ...(group !== 'task' && ['cancel', 'handback'].includes(action) ? ['reason'] : [])];
  for (const option of Object.keys(values)) requireValue(allowed.includes(option), 'invalid_request', `--${option} is not supported for this native command`);
  if (group === 'board' || group === 'command') requireValue(positionals.length === 1, 'invalid_request', 'Unexpected positional arguments');
  if (group === 'node' && ['install', 'run'].includes(action)) {
    requireValue(values.config && !id, 'invalid_request', 'Node operation requires --config');
    const script = new URL(action === 'install' ? '../scripts/install-native-node.mjs' : './node-cli.mjs', import.meta.url);
    execFileSync(process.execPath, [fileURLToPath(script), '--config', resolve(values.config)], { stdio: 'inherit', env: injectEnv() }); return;
  }
  if (group === 'node' && action === 'configure-interactive') {
    requireValue(!id && values.file, 'invalid_request', 'Explicit policy file required');
    output(configureInteractiveNode({ configFile: values.config, policy: JSON.parse(readFileSync(values.file, 'utf8')) })); return;
  }
  if (group === 'node' && action === 'ensure') {
    return withSpan('cli.node_ensure', {}, async () => {
      requireValue(values.config && values.session && !id, 'invalid_request', 'Node readiness requires --config and --session');
      const config = JSON.parse(readFileSync(resolve(values.config), 'utf8'));
      requireValue(config.identityVersion === 2, 'configuration_conflict', 'Stable-node config required');
      const ready = async (name, milliseconds) => withSpan(name, {}, async span => {
        const deadline = Date.now() + milliseconds;
        let attempts = 0;
        try {
          do {
            attempts++;
            try {
              const connection = workerConnection({ workerDirectory: config.stateDirectory }, values.session);
              const status = await call(connection, 'POST', '/agent/status', {}, { signal: AbortSignal.timeout(1000) });
              if (status.receivingHere) return status;
            } catch {}
            await delay(200);
          } while (Date.now() < deadline);
        } finally { span.setAttribute('relay.retry_count', Math.max(0, attempts - 1)); }
      });
      let status = await ready('cli.node_ensure_probe', 3000);
      if (!status) {
        withSpanSync('cli.node_ensure_install', {}, () => execFileSync(process.execPath,
          [fileURLToPath(new URL('../scripts/install-native-node.mjs', import.meta.url)), '--config', resolve(values.config)],
          { stdio: ['ignore', 'pipe', 'inherit'], env: injectEnv() }));
        status = await ready('cli.node_ensure_ready_wait', 10000);
      }
      requireValue(status, 'node_not_ready', 'Attachment is saved, but the Relay node has not applied it. Reconcile before dispatching');
      output({ state: 'running', nodeId: config.nodeId, agentId: status.agentId, sessionId: values.session });
    });
  }
  if (group === 'schedule' && action === 'preview') { requireValue(!id, 'invalid_request', 'Unexpected schedule ID'); output(previewCron(values.cron, values.timezone)); return; }
  if (group === 'inbox' && action === 'install') {
    requireValue(!id && Boolean(values.here) !== Boolean(values.session), 'invalid_request', 'Choose --here or --session ID');
    const { installNativeInbox } = await import('./native-inbox-install.mjs');
    output(installNativeInbox({ contextFile: values.context ?? process.env.RELAY_NATIVE_CONTEXT,
      sessionId: values.here ? process.env.OPENCODE_SESSION_ID : values.session,
      configDirectory: values['config-dir'], evidenceFile: values['evidence-file'] })); return;
  }
  const path = values.context ?? process.env.RELAY_NATIVE_CONTEXT ?? (group === 'board'
    ? boardContext() : undefined);
  requireValue(path, 'invalid_request', 'Explicit --context or RELAY_NATIVE_CONTEXT is required');
  const context = readPrivateJson(path);
  requireValue(!(process.env.RELAY_CLI_EXECUTION_ID || process.env.RELAY_CLI_READ_ONLY === '1') || context.socketPath,
    'cli_context_mismatch', 'Scoped CLI requests require an exact worker socket context', 403);
  const backend = { url: context.url ?? 'http://127.0.0.1:3210', ...(context.cloudflareAccess ? { cloudflareAccess: context.cloudflareAccess } : {}),
    ...(context.trustedHttpProxyOrigin ? { trustedHttpProxyOrigin: context.trustedHttpProxyOrigin } : {}) };
  const api = context.socketPath ? nativeWorkerApi(context, { inputRevision: process.env.RELAY_CLI_INPUT_REVISION, readOnly: process.env.RELAY_CLI_READ_ONLY === '1', executionId: process.env.RELAY_CLI_EXECUTION_ID,
    runId: process.env.RELAY_CLI_RUN_ID, sourceMessageId: process.env.RELAY_CLI_SOURCE_ID }) : nativeBackendClient({ ...backend, token: context.token });
  const payload = () => {
    requireValue(values.file, 'invalid_request', '--file is required');
    const data = JSON.parse(readFileSync(values.file, 'utf8'));
    requireValue(data && typeof data === 'object' && !Array.isArray(data), 'invalid_request', 'JSON object required');
    return data;
  };
  if (group === 'agent' && action === 'enrol') {
    requireValue(!id && Boolean(values.here) !== Boolean(values.session), 'invalid_request', 'Choose --here or --session ID');
    await presentAttachment(await enrolInteractive({ configFile: values.config, sessionId: values.here ? process.env.OPENCODE_SESSION_ID : values.session,
      directory: values.directory ?? process.cwd(), reserved: values.reserved === true, transport: values.transport,
      remote: values.remote === true, matrixUsername: values['matrix-username'],
      serviceRegistration: values['service-registration'], name: values.name, key: values.key, backend, api })); return;
  }
  if (agentRemote) {
    const enabled = id === 'enable', requestedUsername = values.username;
    requireValue((enabled || id === 'disable') && secondaryId?.trim() && (enabled || requestedUsername === undefined),
      'invalid_request', 'Use agent remote enable|disable AGENT, with --username only when enabling');
    const expectedRevision = values.revision === undefined ? undefined : Number(values.revision);
    requireValue(expectedRevision === undefined || /^\d+$/.test(values.revision) && Number.isSafeInteger(expectedRevision) && expectedRevision >= 1,
      'invalid_request', '--revision must be an integer of at least 1');
    requireValue(!context.socketPath, 'forbidden', 'Agent remote access requires a local operator context', 403);
    let agent;
    if (secondaryId === '.' || secondaryId === '..') {
      // URL normalisation consumes dot segments before they reach the backend.
      for await (const page of activeAgentPages(api, { includeArchived: true })) {
        agent = page.find(entry => entry.id === secondaryId);
        if (agent) break;
      }
    } else {
      try { agent = await api('GET', `/v1/agents/${encodeURIComponent(secondaryId)}`); }
      catch (error) { if (error.code !== 'not_found') throw error; }
    }
    if (!agent) for await (const page of activeAgentPages(api)) {
      for (const entry of page) if (entry.name === secondaryId) {
        requireValue(!agent, 'ambiguous_agent', 'More than one active agent has this name. Use the exact ID', 409);
        agent = entry;
      }
    }
    requireValue(agent, 'not_found', 'No active agent with that ID or name', 404);
    requireValue(!agent.deletedAt, 'agent_deleted', 'Deleted agents cannot change remote access', 410);
    const key = values.key ?? randomUUID();
    const receipt = await api('POST', '/v1/commands', { key, action: 'agent.remote',
      payload: { id: agent.id, enabled, ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(requestedUsername !== undefined ? { username: requestedUsername } : {}) } });
    output(receipt); return;
  }
  if (group === 'agent' && action === 'enrolments') {
    requireValue(!id, 'invalid_request', 'Enrolments takes no ID');
    output(await listEnrolments({ configFile: values.config, directory: values.directory, api })); return;
  }
  if (group === 'agent' && action === 'attach') {
    requireValue(!id && Boolean(values.here) !== Boolean(values.session) && /^\d+$/.test(values.generation ?? ''),
      'invalid_request', 'Choose --here or --session and supply the inspected --generation');
    await presentAttachment(await attachInteractive({ configFile: values.config, sessionId: values.here ? process.env.OPENCODE_SESSION_ID : values.session,
      directory: values.directory ?? process.cwd(), agentId: values.agent, expectedGeneration: Number(values.generation),
      key: values.key, serviceRegistration: values['service-registration'], backend, api })); return;
  }
  if (group === 'agent' && action === 'relocate') {
    requireValue(!id && /^\d+$/.test(values.generation ?? ''), 'invalid_request', 'Supply the inspected receiver generation');
    const result = await relocateInteractive({ configFile: values.config, sessionId: values.session, directory: values.directory,
      previousDirectory: values['from-directory'], agentId: values.agent, expectedGeneration: Number(values.generation), key: values.key,
      previewHash: values['preview-hash'], apply: values.apply === true, serviceRegistration: values['service-registration'], backend, api });
    if (values.apply) await presentAttachment(result); else output(result);
    return;
  }
  if (group === 'agent' && action === 'launch') {
    requireValue(!id, 'invalid_request', 'Launch takes no positional ID');
    const result = await launchInteractive({ configFile: values.config, directory: values.directory ?? process.cwd(),
      agentId: values.agent, key: values.key ?? randomUUID(), serviceRegistration: values['service-registration'], backend, api });
    if (values.json) output(result);
    else {
      execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/install-native-node.mjs', import.meta.url)), '--config', result.configFile],
        { stdio: 'inherit', env: injectEnv() });
      const endpoint = await nativeConnection({ serviceRegistration: values['service-registration'] });
      requireValue(endpoint.url === result.nativeUrl, 'native_identity_mismatch', 'Native endpoint changed before opening the receiving chat');
      execFileSync('opencode', [values.directory ?? process.cwd(), '--server', endpoint.url, '--session', result.sessionId],
        { stdio: 'inherit', env: injectEnv({ ...process.env, OPENCODE_PASSWORD: endpoint.password }) });
    }
    return;
  }
  if (group === 'board') {
    const { nativeBoard, boardLocalIdentity } = await import('./native-board.mjs');
    const { NativeDecisionJournal } = await import('./native-decision-journal.mjs');
    const journal = new NativeDecisionJournal(join(dirname(resolve(path)), 'native-board-decisions.sqlite'));
    const board = nativeBoard(api, { decisionJournal: journal, ...boardLocalIdentity(context) });
    try {
      if (values.json) output(await board.read());
      else {
        requireValue(process.stdin.isTTY && process.stdout.isTTY, 'terminal_required', 'Interactive board requires a TTY, or use --json');
        const { watchTaskBoardInk } = await import('./task-board-ink.mjs');
        await watchTaskBoardInk(board.read, { inspectTask: board.inspectTask, detailTask: board.detailTask, detailRoutine: board.detailRoutine,
          listMemories: board.listMemories, searchMemories: board.searchMemories, approveMemory: board.approveMemory, pinMemory: board.pinMemory, deleteMemory: board.deleteMemory,
          listSecrets: board.listSecrets, listSecretAudit: board.listSecretAudit,
          detailAgent: board.detailAgent, statusTask: board.statusTask, reviewTask: board.reviewTask, detailInbox: board.detailInbox,
           decideInbox: board.decideInbox, markInboxRead: board.markInboxRead, pendingDecisions: board.pendingDecisions, dispatchTask: board.dispatchTask,
           prepareHandback: board.prepareHandback, handbackTask: board.handbackTask,
           detailGrant: board.detailGrant, decideGrant: board.decideGrant, createGrant: board.createGrant, pendingGrantDecisions: board.pendingGrantDecisions,
           prepareInteractiveRepair: board.prepareInteractiveRepair, requestInteractiveRepair: board.requestInteractiveRepair,
           updateRunResultNotifications: board.updateRunResultNotifications, prepareAgentRename: board.prepareAgentRename, renameAgent: board.renameAgent, setAgentRemote: board.setAgentRemote,
           prepareAgentDelete: board.prepareAgentDelete, deleteAgent: board.deleteAgent, prepareScheduleCreation: board.prepareScheduleCreation,
           prepareScheduleCreate: board.prepareScheduleCreate, createSchedule: board.createSchedule,
           prepareScheduleChange: board.prepareScheduleChange, changeSchedule: board.changeSchedule });
      }
    } finally { journal.close(); }
    return;
  }
  const collections = nativeCliCollections;
  if (group === 'task' && action === 'resolve') {
    requireValue(Boolean(id) !== Boolean(values.reference), 'invalid_request', 'Choose VALUE or --reference REF');
    const query = new URLSearchParams({ ...(id ? { value: id } : { reference: values.reference }), ...(values.scope ? { scope: values.scope } : {}) });
    output(await api('GET', `/v1/task-identity?${query}`)); return;
  }
  if (group === 'task' && ['attach', 'attachments', 'download', 'detach'].includes(action)) {
    requireValue(id, 'invalid_request', 'Exact task ID or reference is required');
    const fileScope = context.socketPath && ['attach', 'download'].includes(action) ? executionFileScope(context, path) : {};
    if (action === 'attach') output(await attachTaskFile(api, { taskRef: id, filePath: values.file, key: values.key, name: values.name, mimeType: values.mime, ...fileScope }));
    else if (action === 'attachments') output(await listTaskAttachments(api, { taskRef: id, limit: values.limit, cursor: values.cursor, status: values.status }));
    else if (action === 'download') output(await downloadTaskAttachment(api, { taskRef: id, attachmentId: secondaryId, outputPath: values.output, force: values.force, ...fileScope }));
    else {
      requireValue(/^[1-9]\d*$/.test(values.revision ?? ''), 'invalid_request', 'Exact --revision positive integer is required');
      output(await detachTaskAttachment(api, { taskRef: id, attachmentId: secondaryId, revision: Number(values.revision), key: values.key, reason: values.reason }));
    }
    return;
  }
  if (collections[group] && ['list', 'inspect'].includes(action)) {
    requireValue(action === 'list' ? !id : Boolean(id), 'invalid_request', 'Inspect requires an ID. List takes no ID');
    const query = new URLSearchParams();
    if (values.limit !== undefined) {
      requireValue(/^\d+$/.test(values.limit) && Number(values.limit) > 0 && Number(values.limit) <= 500, 'invalid_query', 'Limit must be 1..500');
      query.set('limit', values.limit);
    }
    if (values.cursor) query.set('cursor', values.cursor);
    requireValue(action === 'list' || !query.size, 'invalid_query', 'Pagination applies only to list');
    output(await api('GET', `/v1/${collections[group]}${id ? `/${encodeURIComponent(id)}` : query.size ? `?${query}` : ''}`)); return;
  }
  if (group === 'command') { output(await api('POST', '/v1/commands', payload())); return; }
  if (group === 'interactive' && action === 'repair-preview') {
    requireValue(!id, 'invalid_request', 'The payload supplies the preparation ID');
    output(await api('POST', '/v1/interactive-repair-preview', payload())); return;
  }
  const fileActions = { 'task:create': 'task.create', 'task:edit': 'task.update', 'task:comment': 'comment.create',
    'task-reference:grant': 'task.reference_namespace.grant', 'task-reference:revoke': 'task.reference_namespace.revoke',
    'execution:request': 'execution.request', 'schedule:create': 'schedule.install', 'interactive:grant': 'interactive.grant',
    'interactive:request': 'interactive.request', 'interactive:dispatch': 'interactive.dispatch', 'interactive:repair-request': 'interactive.repair_request' };
  let nativeAction = fileActions[`${group}:${action}`], data;
  if (nativeAction) { requireValue(!id, 'invalid_request', 'The payload file supplies the entity ID'); data = payload(); }
  else if (group === 'schedule' && action === 'result-notifications') {
    requireValue(id && /^[1-9]\d*$/.test(values.revision ?? '') && Number.isSafeInteger(Number(values.revision)) &&
      ['true', 'false'].includes(values.inbox) && ['true', 'false'].includes(values.requester), 'invalid_request', 'Exact schedule revision and both explicit boolean settings required');
    nativeAction = 'schedule.result_notifications'; data = { id, expectedRevision: Number(values.revision),
      runResultNotifications: { inbox: values.inbox === 'true', requester: values.requester === 'true' } };
  }
  else if ((group === 'task' && ['complete', 'cancel'].includes(action)) || (group === 'schedule' && ['pause', 'resume', 'cancel'].includes(action)) ||
    (group === 'execution' && ['cancel', 'handback'].includes(action)) || (group === 'interactive' && ['revoke', 'cancel'].includes(action))) {
    requireValue(id && values.revision && /^[1-9]\d*$/.test(values.revision) && Number.isSafeInteger(Number(values.revision)), 'invalid_request', 'Exact ID and --revision positive integer are required');
    data = { id, expectedRevision: Number(values.revision) };
    nativeAction = group === 'task' ? 'task.update' : `${group}.${action}`;
    if (group === 'task') data.changes = { status: action === 'complete' ? 'done' : 'cancelled' };
    else if (['cancel', 'handback'].includes(action)) { requireValue(values.reason?.trim(), 'invalid_request', 'Cancellation/handback requires --reason'); data.reason = values.reason; }
  }
  requireValue(nativeAction && values.key?.trim(), 'invalid_request', 'Known mutation and explicit --key required. Use native --help');
  if (nativeAction === 'execution.handback') requireValue((await api('GET', '/v1/info')).features?.administrativeHandback,
    'backend_upgrade_required', 'Backend must support audited administrative handback; do not edit execution rows manually');
  if (nativeAction === 'schedule.result_notifications' || data?.definition?.runResultNotifications !== undefined) requireValue((await api('GET', '/v1/info')).features?.runResultNotifications,
    'backend_upgrade_required', 'Backend must support run result notifications');
  output(await api('POST', '/v1/commands', { key: values.key, action: nativeAction, payload: data }));
}
