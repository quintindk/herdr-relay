import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireValue } from '../../src/protocol.mjs';
import { nativeAdministrationGroups, nativeCliCollections, nativeCliInvocation, executionCliInvocation, readOnlyCliInvocation } from '../../src/native-cli-surface.mjs';
import { humanSource } from './human-proposals.mjs';
import { workerConnection, workerContextPath } from './worker-context.mjs';
import { supportingInput, humanInput, agentSelectionInput, modelSelectionInput } from './native-input.mjs';
import { call } from '../../src/client.mjs';
import { injectEnv, SPAN_KIND, telemetryEnabled, withSpan } from '../../src/telemetry.mjs';
import { withPluginOperation } from './operation-telemetry.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const sensitive = /^(?:token|password|secret|clientSecret|apiKey|authorization|accessToken|refreshToken|operatorToken|nodeToken)$/i;
const placeholderOptions = Object.freeze({ '{operator}': '--context', '{worker}': '--context',
  '{node-config}': '--config', '{payload}': '--file', '{session}': '--session' });
// Telemetry labels only. The CLI remains the authority on accepted operations.
const cliRoots = new Set([...nativeAdministrationGroups, 'native', 'tui', 'upgrade', 'release', '--help', '--version']);
const cliActions = new Set([...nativeAdministrationGroups, ...Object.keys(nativeCliCollections), 'inbox', 'board', 'work', 'command',
  'status', 'install', 'run', 'init', 'backup', 'compact', 'inventory', 'bootstrap', 'join', 'ensure', 'recover',
  'configure-interactive', 'upgrade', 'shortcut', 'uninstall', 'plan', 'apply', 'rollback', '--help']);
const cliLabel = (known, value) => value == null ? 'unknown' : known.has(value) ? value : 'other';

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sensitive.test(key) ? '[redacted]' : redact(item)]));
  return value;
}

export function cliBridgeOutput(text) {
  try { return JSON.stringify(redact(JSON.parse(text))); }
  catch { return text.replace(/(["']?(?:token|password|secret|clientSecret|apiKey|accessToken|refreshToken|operatorToken|nodeToken)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,}]+)/gi, '$1"[redacted]"'); }
}

// Invoke the installed CLI itself. There is deliberately no second command or
// mutation implementation, and no per-operation bridge allowlist to drift.
export async function runRelayCli(input, dependencies) {
  if (!telemetryEnabled()) return runCli(input, dependencies);
  const args = Array.isArray(input?.args) ? input.args : [];
  return withPluginOperation('relay.cli_bridge', { kind: SPAN_KIND.CLIENT, attributes: {
    'cli.command': cliLabel(cliRoots, args[0]), 'cli.action': cliLabel(cliActions, args[1]),
  } }, fail => runCli(input, dependencies, fail));
}

async function runCli({ args, directory, sessionId, operatorContextFile, workerContextFile, nodeConfigFile, stateDirectory, executionSource, agentReadSource, payload, timeout = 120000, signal }, { run = execute } = {}, fail) {
  requireValue(Array.isArray(args) && args.length > 0 && args.every(arg => typeof arg === 'string' && !arg.includes('\0')),
    'invalid_request', 'CLI arguments must be an array of strings, not a shell command');
  requireValue(nativeCliInvocation(args),
    'legacy_cli_not_supported', 'Use the native CLI: task and execution commands start with native');
  const terminator = args.indexOf('--'), optionEnd = terminator < 0 ? args.length : terminator;
  args.forEach((arg, index) => {
    if (Object.hasOwn(placeholderOptions, arg)) requireValue(index < optionEnd && args[index - 1] === placeholderOptions[arg], 'cli_context_mismatch',
      `${arg} is only available as the value of ${placeholderOptions[arg]}`);
  });
  requireValue(!executionSource || executionCliInvocation(args), 'execution_cli_scope',
    'Assigned work has execution scope, not human operator authority. Use ordinary reads or comment/edit on the assigned task; lifecycle, new task creation and dispatch need separate authority', 403);
  requireValue(!agentReadSource || readOnlyCliInvocation(args), 'agent_cli_read_only', 'Enrolled read-only scope cannot create tasks, dispatch work or administer services', 403);
  const scoped = Boolean(executionSource || agentReadSource);
  let scratch;
  const substitutions = { '{operator}': scoped ? undefined : operatorContextFile, '{worker}': workerContextFile,
    '{node-config}': scoped ? undefined : nodeConfigFile, '{payload}': undefined, '{session}': sessionId };
  if (payload !== undefined) {
    requireValue(args.includes('{payload}'), 'invalid_request', 'Use {payload} as the argument for --file');
    scratch = mkdtempSync('/tmp/opencode/relay-cli-');
    substitutions['{payload}'] = join(scratch, 'payload.json');
    writeFileSync(substitutions['{payload}'], JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
  }
  let argv;
  try {
    argv = args.map(arg => {
      if (!Object.hasOwn(substitutions, arg)) return arg;
      requireValue(substitutions[arg], 'cli_context_unavailable', agentReadSource && arg === '{operator}'
        ? 'This turn uses enrolled read-only scope, not operator authority. Omit --context or use {worker} for this read'
        : `Configured ${arg} is unavailable`);
      return substitutions[arg];
    });
    // The bridge uses the configured local operator, not a model-selected owner
    // credential. Commands needing backend-root authority still fail in the CLI.
    for (let i = 0; i < optionEnd; i++) if (argv[i] === '--context' || argv[i].startsWith('--context=')) {
      const selected = argv[i] === '--context' ? (++i < optionEnd ? argv[i] : undefined) : argv[i].slice('--context='.length);
      requireValue(selected && [scoped ? undefined : operatorContextFile, workerContextFile].filter(Boolean).some(path => resolve(directory, selected) === resolve(path)),
        'cli_context_mismatch', 'CLI context must be the configured local operator or exact-session worker');
    }
  } catch (error) {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  let result;
  const contextIndex = argv.findIndex((arg, index) => index < optionEnd && (arg === '--context' || arg.startsWith('--context=')));
  const selectedContext = contextIndex < 0 ? executionSource || agentReadSource ? workerContextFile : operatorContextFile :
    argv[contextIndex] === '--context' ? argv[contextIndex + 1] : argv[contextIndex].slice('--context='.length);
  const workerReadOnly = Boolean(agentReadSource || !executionSource && selectedContext === workerContextFile && readOnlyCliInvocation(args));
  const readScope = { authority: workerReadOnly ? 'enrolled_read_only' : executionSource ? 'execution' : operatorContextFile ? 'human_operator' : 'unscoped',
    context: selectedContext && selectedContext === workerContextFile ? 'worker' : selectedContext && selectedContext === operatorContextFile ? 'operator' : 'none',
    operatorContextUsed: Boolean(selectedContext && selectedContext === operatorContextFile) };
  try {
    // Inside the packaged OpenCode host, process.execPath is opencode.exe, not
    // node. Match the Relay executable's /usr/bin/env node interpreter instead.
    const env = { ...process.env, RELAY_CONTEXT: '', RELAY_NATIVE_CONTEXT: executionSource || agentReadSource ? workerContextFile : operatorContextFile ?? '', OPENCODE_SESSION_ID: sessionId ?? '',
        RELAY_CLI_READ_ONLY: workerReadOnly ? '1' : '',
        RELAY_CLI_EXECUTION_ID: executionSource?.executionId ?? '', RELAY_CLI_RUN_ID: executionSource?.runId ?? '', RELAY_CLI_SOURCE_ID: executionSource?.id ?? '',
        RELAY_CLI_INPUT_REVISION: executionSource?.inputRevision ?? '', RELAY_CLI_WORKSPACE_DIR: executionSource ? resolve(directory) : '',
        RELAY_CLI_STATE_DIR: executionSource && stateDirectory ? resolve(stateDirectory) : '' };
    result = await run('node', [cli, ...argv], { cwd: directory, timeout, signal, maxBuffer: 4 * 1024 * 1024,
      env: telemetryEnabled() ? injectEnv(env) : env });
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    return { exitCode: 0, stdout: cliBridgeOutput(result.stdout ?? ''), stderr: cliBridgeOutput(result.stderr ?? ''), effectsUncertain: false, ...readScope };
  } catch (error) {
    fail?.();
    // A failed/timed-out CLI may have committed effects. Keep its payload for
    // exact-key reconciliation. Never retry or pretend the operation did nothing.
    return { exitCode: typeof error.code === 'number' ? error.code : null, transportError: typeof error.code === 'string' ? error.code : null, signal: error.signal ?? null,
      stdout: cliBridgeOutput(error.stdout ?? ''), stderr: cliBridgeOutput(error.stderr ?? ''), effectsUncertain: !readOnlyCliInvocation(args),
      ...readScope,
      ...(scratch ? { retainedPayloadFile: substitutions['{payload}'] } : {}) };
  }
}

export async function interactiveCliSource(ctx, context, connection = workerConnection, request = call, { readOnly = false } = {}) {
  return withSpan('relay.cli_source', {}, () => resolveInteractiveCliSource(ctx, context, connection, request, readOnly));
}

async function resolveInteractiveCliSource(ctx, context, connection, request, readOnly) {
  const worker = connection(ctx.options, context.sessionID);
  requireValue(!worker.headlessSetupId, 'interactive_cli_required', 'Headless jobs retain their own granted tools');
  const session = await ctx.session.get({ sessionID: context.sessionID });
  requireValue(!session.metadata?.relayHeadlessSetup && session.location?.directory === ctx.location.directory,
    'interactive_cli_required', 'CLI bridge belongs to this interactive location');
  const messages = await ctx.session.context({ sessionID: context.sessionID });
  const callIndex = messages.findIndex(message => message.id === context.messageID);
  requireValue(callIndex >= 0, 'human_source_required', 'Native tool message must belong to this chat');
  let sourceIndex = -1, ownershipStart = -1;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!['user', 'synthetic', 'shell', 'location-switched', 'agent-switched', 'model-switched'].includes(message.type)) continue;
    if (supportingInput(message, messages.slice(ownershipStart + 1, index))) continue;
    if (agentSelectionInput(message)) continue;
    // Human follow-ups supersede authority, not the ownership of already started
    // background tools. Native model control preserves correlation but is never
    // itself a human source. Other boundaries start a separate ownership segment.
    if (ownershipStart < 0 || !humanInput(message) && !modelSelectionInput(message)) ownershipStart = index;
    sourceIndex = index;
  }
  const trigger = messages[sourceIndex];
  const standingRead = readOnly && worker.bindingId && Number.isSafeInteger(worker.bindingRevision) && worker.bindingRevision > 0;
  const readSource = () => ({ id: context.messageID, authority: 'agent_read', agentId: worker.agentId, sessionId: context.sessionID });
  let source;
  if (trigger?.type === 'user' && trigger.metadata?.herdrRelayInvocation === trigger.id) {
    if (['permission', 'question', 'message'].includes(trigger.metadata?.herdrRelayNotice)) {
      requireValue(standingRead, 'execution_source_required', 'This Relay notice cannot execute mutations or acquire operator authority', 403);
      source = readSource();
    } else {
      const current = await request(worker, 'POST', '/work/current', { sessionId: context.sessionID });
      requireValue(current && !current.blocked && current.execution?.state === 'accepted' && !current.execution.cancellationRequested && current.sourceMessageId === trigger.id,
        'execution_source_required', 'This Relay input has no matching active execution. Peer notices cannot acquire operator authority', 403);
      source = { id: trigger.id, text: trigger.text, createdAt: trigger.time?.created, authority: 'execution', executionId: current.execution.id, runId: current.execution.runId,
        ...(current.inputRevision ? { inputRevision: current.inputRevision } : {}) };
    }
  } else {
    try { source = humanSource(trigger); }
    catch (error) { if (!standingRead) throw error; source = readSource(); }
  }
  requireValue(messages.findIndex(message => message.id === source.id) <= callIndex,
    'human_source_changed', 'A newer input arrived after this tool invocation');
  return source;
}

export function registerCliBridge(editor, ctx, dependencies = {}) {
  const run = dependencies.runCli ?? runRelayCli;
  editor.add({ name: 'relay_cli_help', description: 'Read the installed native Relay CLI command reference, including tasks, execution hand-off, node administration, skills, upgrades and headless commands. A CLI method is not a new permission grant.', options: { codemode: false },
    input: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const sections = await Promise.all([['native', '--help'], ['upgrade', '--help'], ['headless', '--help']].map(args => run({ args, directory: ctx.location.directory })));
      return { content: JSON.stringify({ sections, transport: 'installed_cli_argv', terminalCommands: 'TTY-only commands retain their CLI terminal requirement. Use documented JSON/dry-run modes for tool calls.' }) };
    } });
  editor.add({ name: 'relay_cli', description: 'Run the same native Relay CLI, supplying argv rather than shell text. Enrolled interactive agents can reconcile ordinary read-only task/execution/preparation queries without an active execution or a fresh human message, including on approval-notice turns. Such reads use the default worker context, never {operator}. A current human request can use the configured operator. Accepted executions use exact worker scope for their assigned task comments/updates, not operator authority. Task verbs start with native. {payload} supplies optional private JSON. {operator}, {worker}, {node-config} and {session} resolve only where authorised. Creation, dispatch and lifecycle administration require separate authority. Headless jobs retain their granted tools. Reconcile original keys after uncertain effects.', options: { codemode: false },
    input: { type: 'object', properties: { args: { type: 'array', minItems: 1, items: { type: 'string' } }, payload: { type: 'object', additionalProperties: true }, timeout: { type: 'integer', minimum: 0 } }, required: ['args'], additionalProperties: false },
    async execute(input, context) {
      const readOnly = readOnlyCliInvocation(input.args);
      const source = await interactiveCliSource(ctx, context, dependencies.connection, dependencies.request, { readOnly });
      await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: 'relay_cli', resources: [input.args.join(' ')],
        source: { type: 'tool', messageID: context.messageID, id: context.id } });
      const current = await interactiveCliSource(ctx, context, dependencies.connection, dependencies.request, { readOnly });
      requireValue(JSON.stringify(current) === JSON.stringify(source), 'human_source_changed', 'Human input changed during permission evaluation');
      const directory = ctx.options.workerDirectory ? resolve(ctx.options.workerDirectory) : ctx.options.workerContextFile ? dirname(resolve(ctx.options.workerContextFile)) : undefined;
      requireValue(directory, 'cli_context_unavailable', 'Joined node directory is required');
      const result = await run({ ...input, signal: context.signal, directory: ctx.location.directory, sessionId: context.sessionID,
        operatorContextFile: ['execution', 'agent_read'].includes(source.authority) ? undefined : join(directory, 'operator.json'),
        agentReadSource: source.authority === 'agent_read' ? source : undefined,
        executionSource: source.authority === 'execution' ? source : undefined,
        nodeConfigFile: ['execution', 'agent_read'].includes(source.authority) ? undefined : join(directory, 'node.json'),
        stateDirectory: ['execution', 'agent_read'].includes(source.authority) ? directory : undefined,
        workerContextFile: dependencies.workerContextPath?.(ctx.options, context.sessionID) ?? workerContextPath(ctx.options, context.sessionID) });
      return { content: JSON.stringify({ ...result, authority: result.authority ?? (source.authority === 'agent_read' ? 'enrolled_read_only' : source.authority ?? 'human_operator'), sourceMessageId: source.id,
        ...(source.executionId ? { executionId: source.executionId } : {}) }) };
    } });
}
