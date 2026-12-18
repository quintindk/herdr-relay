import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RelayError, requireValue } from '../../src/protocol.mjs';
import { nativeAdministrationGroups, nativeCliCollections, nativeCliInvocation, executionCliInvocation, readOnlyCliInvocation } from '../../src/native-cli-surface.mjs';
import { workerConnection, workerContextPath } from './worker-context.mjs';
import { supportingInput, humanInput, humanSource } from './native-input.mjs';
import { call } from '../../src/client.mjs';
import { injectEnv, SPAN_KIND, telemetryEnabled, withSpan } from '../../src/telemetry.mjs';
import { withPluginOperation } from './operation-telemetry.mjs';
import { isHeadlessWorker } from '../../src/agent-lifecycle.mjs';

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

const noticeCliGroups = new Set(['task', 'task-attachment', 'comment', 'agent', 'execution', 'work', 'schedule', 'occurrence']);
const noticeCommandActions = /^(?:task\.(?:create|update|attach|detach)|comment\.create|execution\.(?:request|delegate|cancel)|message\.send|owner_message\.send|reference\.attach)$/;
function noticeCliInvocation({ args, payload }) {
  if (args.length === 1 && ['--help', '--version'].includes(args[0])) return true;
  if (args[0] !== 'native') return false;
  if (readOnlyCliInvocation(args)) return true;
  if (noticeCliGroups.has(args[1])) return args[2] !== 'upgrade';
  // Inspect the exact inline envelope. Never let a notice substitute a file,
  // duplicate --file option, or second command after this check.
  if (args[1] !== 'command' || typeof payload?.action !== 'string' || !noticeCommandActions.test(payload.action)) return false;
  const options = args.slice(2), file = options.indexOf('--file');
  if (file < 0 || options[file + 1] !== '{payload}') return false;
  options.splice(file, 2);
  return options.length === 0 || options.length === 2 && options[0] === '--context' && !options[1].startsWith('-') ||
    options.length === 1 && options[0].startsWith('--context=');
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sensitive.test(key) ? '[redacted]' : redact(item)]));
  return value;
}

export function cliBridgeOutput(text) {
  try { return JSON.stringify(redact(JSON.parse(text))); }
  catch { return text.replace(/(["']?(?:token|password|secret|clientSecret|apiKey|accessToken|refreshToken|operatorToken|nodeToken)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,}]+)/gi, '$1"[redacted]"'); }
}

// Invoke the installed CLI itself. It still validates the command and performs
// the mutation after the bridge checks the turn's scope.
export async function runRelayCli(input, dependencies) {
  if (!telemetryEnabled()) return runCli(input, dependencies);
  const args = Array.isArray(input?.args) ? input.args : [];
  return withPluginOperation('relay.cli_bridge', { kind: SPAN_KIND.CLIENT, attributes: {
    'cli.command': cliLabel(cliRoots, args[0]), 'cli.action': cliLabel(cliActions, args[1]),
  } }, fail => runCli(input, dependencies, fail));
}

// These commands need the terminal operator, not a chat-borrowed operator credential.
function forbidSecretCli(args) {
  requireValue(!(args[0] === 'secrets' || args[0] === 'native' && args[1] === 'secret'),
    'secret_cli_forbidden', 'Run secrets commands directly in an owner terminal', 403);
}

const commandLimit = 128 * 1024;
const invalidEnvelope = () => new RelayError('invalid_request', 'Native command requires one readable JSON command object', 400);

function readCommandFile(path) {
  // Use one bounded read of a regular file. Do not block on a FIFO or let the
  // CLI open a different file after this one has been inspected.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw invalidEnvelope();
    const bytes = Buffer.alloc(commandLimit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > commandLimit) throw invalidEnvelope();
    return bytes.toString('utf8', 0, length);
  } finally { closeSync(fd); }
}

function inspectCommand(args, payload, directory) {
  if (args[0] !== 'native') return null;
  let parsed;
  try {
    // These are the only options that can reach the native command dispatcher.
    // Parse positionals as the terminal CLI does, including a `--` terminator.
    parsed = parseArgs({ args: args.slice(1), allowPositionals: true, tokens: true,
      options: { context: { type: 'string' }, file: { type: 'string' }, help: { type: 'boolean' } } });
  } catch {
    if (args[1] === 'command') throw invalidEnvelope();
    return null;
  }
  if (parsed.positionals[0] !== 'command') return null;
  const files = parsed.tokens.filter(token => token.kind === 'option' && token.name === 'file');
  // Without a file there is no envelope to inspect and no command can be sent.
  if (!files.length && parsed.positionals.length === 1 && payload === undefined) return null;
  const inspect = text => {
    let envelope;
    try {
      if (typeof text !== 'string' || Buffer.byteLength(text) > commandLimit) throw invalidEnvelope();
      envelope = JSON.parse(text);
    } catch { throw invalidEnvelope(); }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw invalidEnvelope();
    requireValue(!(envelope.action === 'agent.lifecycle' && envelope.payload && typeof envelope.payload === 'object' &&
      Object.hasOwn(envelope.payload, 'secretsPolicy')), 'secret_cli_forbidden', 'Secret policy administration is terminal-only', 403);
    return text;
  };
  let inline;
  if (payload !== undefined) {
    try { inline = JSON.stringify(payload); } catch { throw invalidEnvelope(); }
    inspect(inline);
  }
  if (files.length !== 1 || parsed.positionals.length !== 1 || !files[0].value) throw invalidEnvelope();
  const file = files[0];
  let text;
  if (file.value === '{payload}') {
    if (inline === undefined) throw invalidEnvelope();
    text = inline;
  } else {
    if (inline !== undefined) throw invalidEnvelope();
    try { text = readCommandFile(resolve(directory ?? process.cwd(), file.value)); }
    catch { throw invalidEnvelope(); }
    inspect(text);
  }
  return { text, index: file.index + (file.inlineValue ? 1 : 2), inlineOption: file.inlineValue };
}

async function runCli({ args, directory, sessionId, operatorContextFile, workerContextFile, nodeConfigFile, stateDirectory, executionSource, agentReadSource, payload, timeout = 120000, signal }, { run = execute } = {}, fail) {
  requireValue(Array.isArray(args) && args.length > 0 && args.every(arg => typeof arg === 'string' && !arg.includes('\0')),
    'invalid_request', 'CLI arguments must be an array of strings, not a shell command');
  forbidSecretCli(args);
  requireValue(nativeCliInvocation(args),
    'legacy_cli_not_supported', 'Use the native CLI: task and execution commands start with native');
  const terminator = args.indexOf('--'), optionEnd = terminator < 0 ? args.length : terminator;
  args.forEach((arg, index) => {
    if (Object.hasOwn(placeholderOptions, arg)) requireValue(index < optionEnd && args[index - 1] === placeholderOptions[arg], 'cli_context_mismatch',
      `${arg} is only available as the value of ${placeholderOptions[arg]}`);
  });
  requireValue(!executionSource || executionCliInvocation(args), 'execution_cli_scope',
    'Assigned CLI work supports reads and updates to its task', 403);
  requireValue(!agentReadSource || readOnlyCliInvocation(args), 'agent_cli_read_only', 'This turn has read-only CLI access', 403);
  const command = inspectCommand(args, payload, directory);
  const scoped = Boolean(executionSource || agentReadSource);
  let scratch;
  const substitutions = { '{operator}': scoped ? undefined : operatorContextFile, '{worker}': workerContextFile,
    '{node-config}': scoped ? undefined : nodeConfigFile, '{payload}': undefined, '{session}': sessionId };
  let argv;
  try {
    if (command || payload !== undefined) {
      requireValue(command || args.includes('{payload}'), 'invalid_request', 'Use {payload} as the argument for --file');
      scratch = mkdtempSync('/tmp/opencode/relay-cli-');
      substitutions['{payload}'] = join(scratch, 'payload.json');
      writeFileSync(substitutions['{payload}'], command?.text ?? JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
    }
    argv = args.map((arg, index) => {
      if (command?.index === index) return command.inlineOption ? `--file=${substitutions['{payload}']}` : substitutions['{payload}'];
      if (!Object.hasOwn(substitutions, arg)) return arg;
      requireValue(substitutions[arg], 'cli_context_unavailable', agentReadSource && arg === '{operator}'
        ? 'Omit --context or use {worker} for this read'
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

export async function interactiveCliSource(ctx, context, connection = workerConnection, request = call, { readOnly = false, requireHuman = false, allowSubagentWakeup = false } = {}) {
  return withSpan('relay.cli_source', {}, () => resolveInteractiveCliSource(ctx, context, connection, request, readOnly, requireHuman, allowSubagentWakeup));
}

const backgroundResult = /^\s*<background-result\b/;
function blocksWakeupContinuation(message) {
  const metadata = message.metadata ?? {};
  if (Object.hasOwn(metadata, 'herdrRelayNotice')) return true;
  if (message.type === 'synthetic') return !(metadata.instruction || metadata.source === 'subagent' ||
    metadata.source === 'shell' || backgroundResult.test(message.text ?? ''));
  if (message.type !== 'user') return false;
  const text = message.text ?? (message.content ?? message.parts ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  return !supportingInput(message) || !backgroundResult.test(text);
}

function assertCurrentHumanTurn(messages, triggerIndex, callIndex, allowSubagentWakeup = false) {
  const trigger = messages[triggerIndex];
  const end = allowSubagentWakeup && callIndex < 0 ? messages.length : callIndex;
  // Instruction loads are passive. Wakeups and completed turns cannot reuse a
  // human source for the CLI. The dedicated grant tools accept continuations.
  requireValue(humanInput(trigger) && !Object.hasOwn(trigger.metadata ?? {}, 'herdrRelayNotice') &&
    end > triggerIndex && !messages.slice(triggerIndex + 1, end).some(allowSubagentWakeup ? blocksWakeupContinuation : message =>
      message.type === 'user' || message.type === 'idle' || message.type === 'synthetic' && !message.metadata?.instruction ||
      message.type === 'assistant' && (message.finish === 'stop' || message.finish !== 'tool-calls' &&
        (message.finish != null || message.time?.completed != null) && !message.content?.some(part => part.type === 'tool'))),
    'human_source_required', 'Use a current human request for grant administration and other operator commands', 403);
}

async function resolveInteractiveCliSource(ctx, context, connection, request, readOnly, requireHuman, allowSubagentWakeup = false) {
  const worker = connection(ctx.options, context.sessionID);
  const headless = isHeadlessWorker(worker);
  const session = await ctx.session.get({ sessionID: context.sessionID });
  requireValue((!session.metadata?.relayHeadlessSetup || headless && session.metadata.relayHeadlessSetup === worker.headlessSetupId) &&
    session.location?.directory === ctx.location.directory && worker.sessionId === context.sessionID,
    'cli_context_mismatch', 'CLI bridge belongs to this worker chat and location');
  const readSource = () => ({ id: context.messageID, authority: 'agent_read', agentId: worker.agentId, sessionId: context.sessionID });
  if (headless && readOnly && !requireHuman) return readSource();
  const messages = await ctx.session.context({ sessionID: context.sessionID });
  const callIndex = messages.findIndex(message => message.id === context.messageID);
  const triggerIndex = messages.findLastIndex(message =>
    ['user', 'shell', 'location-switched'].includes(message.type) && !supportingInput(message));
  const trigger = messages[triggerIndex];
  if (requireHuman) assertCurrentHumanTurn(messages, triggerIndex, callIndex, allowSubagentWakeup);
  const standingRead = readOnly && worker.bindingId && Number.isSafeInteger(worker.bindingRevision) && worker.bindingRevision > 0;
  let source;
  if (trigger?.type === 'user' && (trigger.metadata?.herdrRelayInvocation || trigger.metadata?.herdrRelayNotice)) {
    const runResult = trigger.metadata?.herdrRelayRunResult;
    if (['permission', 'question', 'message'].includes(trigger.metadata?.herdrRelayNotice)) {
      requireValue(standingRead, 'execution_source_required', 'Relay notices have read-only CLI access', 403);
      source = readSource();
    } else if (!headless && typeof runResult === 'string' && runResult.length > 0 && runResult.length <= 256 && runResult.trim() === runResult && !/[\x00-\x1f\s]/.test(runResult)) {
      source = { id: trigger.id, text: trigger.text, createdAt: trigger.time?.created, runResultNotice: runResult };
    } else {
      const current = await request(worker, 'POST', '/work/current', { sessionId: context.sessionID });
      requireValue(current && !current.blocked && current.execution?.state === 'accepted' && !current.execution.cancellationRequested &&
        (!headless || current.execution.taskId) && current.sourceMessageId === trigger.id,
        'execution_source_required', 'No matching active execution', 403);
      source = { id: trigger.id, text: trigger.text, createdAt: trigger.time?.created, authority: 'execution', executionId: current.execution.id, runId: current.execution.runId,
        ...(current.inputRevision ? { inputRevision: current.inputRevision } : {}) };
    }
  } else {
    requireValue(!headless, 'execution_source_required', 'Headless CLI writes require an active assigned task', 403);
    if (humanInput(trigger)) source = humanSource(trigger);
    else if (standingRead) source = readSource();
    else throw new Error('Current human input required');
  }
  // The host can run tools before the assistant message is visible in context.
  requireValue(callIndex < 0 || triggerIndex <= callIndex,
    'human_source_changed', 'A newer input arrived');
  requireValue(!headless || source.authority === 'execution', 'execution_source_required', 'Headless CLI writes require an active assigned task', 403);
  return source;
}

export function registerCliBridge(editor, ctx, dependencies = {}) {
  const run = dependencies.runCli ?? runRelayCli;
  editor.add({ name: 'relay_cli_help', description: 'Read the native Relay CLI command reference.', options: { codemode: false },
    input: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const sections = await Promise.all([['native', '--help'], ['upgrade', '--help'], ['headless', '--help']].map(args => run({ args, directory: ctx.location.directory })));
      return { content: JSON.stringify({ sections, transport: 'installed_cli_argv', terminalCommands: 'Use JSON or dry-run modes where available.' }) };
    } });
  editor.add({ name: 'relay_cli', description: 'Run the native Relay CLI with an argv array. Task verbs start with native. Placeholders {operator}, {worker}, {node-config}, {payload}, and {session} resolve automatically.', options: { codemode: false },
    input: { type: 'object', properties: { args: { type: 'array', minItems: 1, items: { type: 'string' } }, payload: { type: 'object', additionalProperties: true }, timeout: { type: 'integer', minimum: 0 } }, required: ['args'], additionalProperties: false },
    async execute(input, context) {
      forbidSecretCli(input.args);
      const readOnly = readOnlyCliInvocation(input.args);
      const connection = dependencies.connection ?? workerConnection;
      if (isHeadlessWorker(connection(ctx.options, context.sessionID))) requireValue(readOnly ||
        input.args[0] === 'native' && input.args[1] === 'task' && ['edit', 'comment', 'attach', 'download'].includes(input.args[2]),
      'execution_cli_scope', 'Headless CLI supports reads and assigned-task edits, comments and attachments', 403);
      const sourceOptions = { readOnly, requireHuman: !noticeCliInvocation(input) };
      const source = await interactiveCliSource(ctx, context, dependencies.connection, dependencies.request, sourceOptions);
      await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: 'relay_cli', resources: [input.args.join(' ')],
        source: { type: 'tool', messageID: context.messageID, id: context.id } });
      const current = await interactiveCliSource(ctx, context, dependencies.connection, dependencies.request, sourceOptions);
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
