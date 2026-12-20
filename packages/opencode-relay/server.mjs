import { RelayRuntime } from './rpc.mjs';
import { workerConnection } from './worker-context.mjs';
import { call } from '../../src/client.mjs';
import { randomUUID } from 'node:crypto';
import { HeadlessAccess, checkHeadlessAccess, inspectHeadlessConnections, nativeMcpTools } from './headless-access.mjs';
import { registerMcpTools } from './headless-mcp.mjs';
import { headlessToolScope, syncHeadlessPermissions } from './headless-scope.mjs';
import { headlessNoticeTools, headlessSecretTools } from '../../src/headless-permissions.mjs';
import { portableHeadlessHistory } from './headless-history.mjs';
import { registerHeadlessPermissionTools } from './headless-shell.mjs';
import { waitHeadlessSetup } from '../../src/headless-setup-wait.mjs';
import { digest, requireValue } from '../../src/protocol.mjs';
import { readAttachmentStatus } from './attachment-status.mjs';
import { registerCliBridge, interactiveCliSource } from './cli-bridge.mjs';
import { registerHeadlessGrantTools } from './headless-grant-tools.mjs';
import { headlessTaskOperationVariants } from '../../src/headless-task-schema.mjs';
import { runResultNotificationsSchema } from '../../src/run-result-notifications.mjs';
import { interactiveScopeSchema } from '../../src/interactive-scope-schema.mjs';
import { initTelemetry, normaliseNodeRoute, SPAN_KIND, telemetryEnabled, withSpan } from '../../src/telemetry.mjs';
import { withPluginOperation } from './operation-telemetry.mjs';
import { SECRET_REASON_CODES } from '../../src/secrets-audit.mjs';
import { secretFieldPattern, secretKeyPattern } from '../../src/secrets-policy.mjs';

const keyed = input => ({ ...input, key: input.key ?? randomUUID() });

const MEMORY_HABIT_INSTRUCTION = [
  'Operational memory: when Quintin establishes a durable preference, correction, architectural decision or cross-machine fact, store a concise atomic entry (<= 500 chars) with relay_memory_put (use a stable key to update facts in place).',
  'Check shared context with relay_memory_search or relay_memory_list before assuming or re-asking.',
  'Never store raw transcripts, long docs (link the file path instead) or secrets/tokens (store secret pointers only).',
].join('\n');

const isStaleBinding = error => error?.status === 409 && error.code === 'stale_binding';

async function injectOperationalMemory(connection, event) {
  let boot;
  // Enrolment is already confirmed, but the binding may have changed since that check.
  try { boot = await call(connection, 'POST', '/agent/memory-boot-context', {}); }
  catch (error) { if (isStaleBinding(error)) return; }
  event.system.push({ type: 'text', text: MEMORY_HABIT_INSTRUCTION });
  const memoryInject = boot?.memoryInject ?? boot?.effectiveMemoryInject;
  if (memoryInject === 'pinned' && typeof boot.block === 'string' && boot.block.length <= 2000 && boot.block.trim()) {
    event.system.push({ type: 'text', text: boot.block });
  }
}

function registerMemoryTools(editor, agent) {
  const string = { type: 'string' }, strings = { type: 'array', items: string };
  const kind = { enum: ['fact', 'preference', 'decision', 'person', 'thread'] };
  const flag = { type: 'boolean' }, limit = { type: 'integer', minimum: 1, maximum: 100 };
  const writeStatus = { enum: ['active', 'proposed'] }, readStatus = { enum: [...writeStatus.enum, 'all'] };
  for (const [operation, description, properties, required] of [
    ['put', 'Store or update an operational memory entry.', {
      scope: string, key: string, kind, content: { ...string, maxLength: 500 }, tags: { ...strings, maxItems: 16 },
      pinned: flag, expiresAt: string, status: writeStatus,
    }, ['scope', 'kind', 'content']],
    ['search', 'Search operational memory by keyword.', {
      query: string, scopes: strings, kinds: { type: 'array', items: kind }, tags: strings, status: readStatus, limit,
    }, ['query']],
    ['list', 'List operational memory entries by scope or filter.', {
      scope: string, scopes: strings, pinnedOnly: flag, status: readStatus, kind, limit, cursor: string,
    }, []],
  ]) editor.add({ name: `relay_memory_${operation}`, description, options: { codemode: false },
    input: { type: 'object', properties, required, additionalProperties: false },
    execute: (input, context) => agent(context, `memory-${operation}`, input) });

  const nonBlankString = { ...string, pattern: '\\S' };
  editor.add({ name: 'relay_memory_delete', description: 'Delete an operational memory entry by ID or by scope and key.',
    options: { codemode: false }, input: { type: 'object', properties: { id: nonBlankString, scope: nonBlankString, key: nonBlankString },
      oneOf: [
        { required: ['id'], not: { anyOf: [{ required: ['scope'] }, { required: ['key'] }] } },
        { required: ['scope', 'key'], not: { required: ['id'] } },
      ], additionalProperties: false },
    async execute(input, context) {
      const { id, scope, key } = input;
      const fields = Object.keys(input).length;
      const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
      requireValue(id !== undefined ? fields === 1 && nonBlank(id) : fields === 2 && nonBlank(scope) && nonBlank(key),
        'invalid_request', 'Choose memory ID or scope and key');
      return agent(context, 'memory-delete', input);
    } });
}

function registerSecretTools(editor, agent) {
  const project = { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' };
  const field = { type: 'string', pattern: secretFieldPattern.source };
  const key = { type: 'string', pattern: secretKeyPattern.source, not: { enum: ['.', '..'] } };
  const reason = { type: 'string', enum: SECRET_REASON_CODES.filter(code => code !== 'unauthorised_actor') };
  const flag = { type: 'boolean' };
  const text = maxLength => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
  const secret = { key, project, fields: { type: 'array', minItems: 1, maxItems: 64, items: field }, totp: flag };
  for (const [operation, route, description, properties, required] of [
    ['list', 'list', 'List secret metadata available to this agent.', { project }, []],
    ['exec', 'exec', 'Run a command with secret fields in its environment and redact its output.', {
      secrets: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', properties: secret, required: ['key'], additionalProperties: false } },
      command: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', minLength: 1, pattern: '^[^\\u0000]+$' } },
      workdir: text(4096), timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 }, reason,
    }, ['secrets', 'command']],
    ['browser_fill', 'browser-fill', 'Fill a secret field in an allowed HTTPS tab using local browser debugging.', {
      key, project, field, selector: text(512), cdpUrl: text(2048), tabUrlContains: text(2048), clear: flag, submit: flag, totp: flag, reason,
    }, ['key', 'field', 'selector']],
    ['get', 'get', 'Read approved secret values into this conversation. Prefer blind exec or browser fill.', { ...secret, reason }, ['key', 'reason']],
  ]) editor.add({ name: `relay_secret_${operation}`, description, options: { codemode: false },
    input: { type: 'object', properties, required, additionalProperties: false },
    execute: (input, context) => agent(context, `secret-${route}`, input, { timeoutMs: 300_000, signal: context?.signal }) });
}

const rpcSpan = (service, method) => ({ kind: SPAN_KIND.SERVER, attributes: { 'rpc.service': service, 'rpc.method': method } });
const runtimeRpc = (name, method, handler) => {
  const options = rpcSpan('herdr.relay.runtime', method);
  return input => withPluginOperation(name, options, () => handler(input));
};
const agentActionLabel = action => {
  const route = `/agent/${action}`;
  return normaliseNodeRoute('POST', route) === route ? action : 'other';
};

// Plugin.define is an identity/type helper, not a runtime requirement. Keep
// its SDK contract for development without shipping its provider/tooling tree.
/** @type {import('@opencode/plugin').Plugin.Plugin} */
const plugin = {
  id: 'herdr.relay.server',
  async setup(ctx) {
    if (telemetryEnabled()) {
      const { releaseVersion } = await import('../../src/release-info.mjs');
      await initTelemetry({ serviceName: 'herdr-relay-server-plugin', serviceVersion: releaseVersion });
    }
    const generation = randomUUID();
    let transform, briefingHook, compactionHook, connectorHook, headlessAccess;
    try {
    transform = await ctx.tool.transform(editor => {
      editor.add({
        name: 'relay_status',
        description: 'Read Relay runtime status.',
        options: { codemode: false },
        input: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_input, context) {
          return { content: JSON.stringify({ version: ctx.app.version, sessionId: context.sessionID, statusOnly: true }) };
        },
      });
      if (ctx.options.workerContextFile || ctx.options.workerDirectory) {
        registerCliBridge(editor, ctx);
        registerHeadlessGrantTools(editor, ctx);
        registerMcpTools(editor, ctx);
        registerHeadlessPermissionTools(editor, ctx);
        const worker = (context, action, input) => withSpan('relay.tool.worker', {
          attributes: { 'relay.operation.name': action },
        }, async span => {
          const connection = workerConnection(ctx.options, context.sessionID);
          if (connection.sessionId !== context.sessionID) throw new Error('Worker tool belongs to another exact conversation');
          if (span.isRecording()) span.setAttribute('session.id', connection.sessionId);
          const current = await call(connection, 'POST', '/work/current', { sessionId: context.sessionID });
          if (current.interaction && action !== 'read') {
            const messages = await ctx.session.context({ sessionID: context.sessionID });
            const caller = messages.findIndex(message => message.id === context.messageID);
            const anchor = messages.findIndex(message => message.id === current.interaction.anchorId);
            if (caller < 0 || anchor < 0 || anchor > caller) throw new Error('stale_input_revision: New human input arrived after this tool invocation');
          }
          if (action !== 'read' && current.blocked) throw new Error(`Execution blocked: ${current.observation?.reason ?? current.localState}. Inspect relay_work_read; no mutation was attempted`);
          const payload = action === 'ask' ? { prompt: input.prompt, humanRequired: input.humanRequired ?? false } :
            action === 'submit' ? { candidate: input.candidate, summary: input.summary } : input.payload;
          const result = action === 'read' ? current : await call(connection, 'POST', `/work/${action}`, {
            executionId: current.execution.id, runId: current.execution.runId,
            ...(current.inputRevision ? { inputRevision: current.inputRevision } : {}),
            ...(input.key !== undefined ? { key: input.key } : {}), ...(payload ? { payload } : {}),
          });
          return { content: JSON.stringify(result) };
        });
        editor.add({ name: 'relay_work_read', description: 'Read the active execution, current input, and cancellation state.',
          options: { codemode: false }, input: { type: 'object', properties: {}, additionalProperties: false },
          execute: (input, context) => worker(context, 'read', input) });
        editor.add({ name: 'relay_children', description: 'Inspect direct child execution results and revisions.',
          options: { codemode: false }, input: { type: 'object', properties: {}, additionalProperties: false },
          execute: (input, context) => worker(context, 'children', input) });
        editor.add({ name: 'relay_work_ask', description: 'Ask an asynchronous question and end this turn.',
          options: { codemode: false }, input: { type: 'object', properties: {
            key: { type: 'string', minLength: 1 }, prompt: { type: 'string', minLength: 1, maxLength: 4000 }, humanRequired: { type: 'boolean' },
          }, required: ['prompt'], additionalProperties: false }, execute: (input, context) => worker(context, 'ask', keyed(input)) });
        editor.add({ name: 'relay_work_submit', description: 'Submit the execution candidate and summary, then end this turn.',
          options: { codemode: false }, input: { type: 'object', properties: {
            key: { type: 'string', minLength: 1 }, candidate: { type: 'string', minLength: 1, maxLength: 512 }, summary: { type: 'string', minLength: 1, maxLength: 16000 },
           }, required: ['candidate', 'summary'], additionalProperties: false }, execute: (input, context) => worker(context, 'submit', keyed(input)) });
        const sourceSchema = { type: 'object', properties: { namespace: { type: 'string', minLength: 1, maxLength: 128 }, externalId: { type: 'string', minLength: 1, maxLength: 512 }, url: { type: 'string', maxLength: 4096 } }, required: ['namespace', 'externalId'], additionalProperties: false };
        editor.add({ name: 'relay_headless_scope', description: 'Inspect active headless permissions, task actions, source namespaces, and artifact paths.', options: { codemode: false },
          input: { type: 'object', properties: {}, additionalProperties: false }, execute: (input, context) => worker(context, 'headless-scope', { payload: input }) });
        editor.add({ name: 'relay_headless_task', description: 'Create, update, comment on, or attach references to a task under the headless grant.', options: { codemode: false },
          input: { type: 'object', properties: { key: { type: 'string', minLength: 1, maxLength: 128 }, operation: { enum: ['task.create', 'task.update', 'comment.create', 'reference.attach'] }, source: sourceSchema, payload: { type: 'object' } }, oneOf: headlessTaskOperationVariants, required: ['operation', 'source', 'payload'], additionalProperties: false },
          execute: (input, context) => {
            const payload = keyed(input);
            return worker(context, 'headless-task', { key: payload.key, payload });
          } });
        editor.add({ name: 'relay_headless_reference_lookup', description: 'Look up native task source identities and imported aliases.', options: { codemode: false },
          input: { type: 'object', properties: { reference: sourceSchema, aliases: { type: 'array', maxItems: 16, items: sourceSchema } }, required: ['reference'], additionalProperties: false },
          execute: (input, context) => worker(context, 'headless-reference', { payload: input }) });
        editor.add({ name: 'relay_headless_artifacts', description: 'Read or write job receipts, history, run records, and checkpoints.', options: { codemode: false },
          input: { type: 'object', properties: {
            operation: { enum: ['inventory', 'read', 'state', 'receipt', 'checkpoint', 'run'] }, key: { type: 'string', minLength: 1, maxLength: 128 },
            id: { type: 'string' }, legacyFile: { type: 'string', maxLength: 192 }, revision: { type: 'integer', minimum: 1 }, source: sourceSchema, action: { type: 'string', maxLength: 80 }, expectedRevision: { type: 'integer', minimum: 0 },
            status: { enum: ['pending', 'uncertain', 'blocked', 'failed', 'applied', 'no_change', 'complete', 'partial'] }, data: { type: 'object', additionalProperties: true }, details: { type: 'object', additionalProperties: true },
            summary: { type: 'string', maxLength: 4000 }, observationIds: { type: 'array', maxItems: 1000, items: { type: 'string' } },
            receiptIds: { type: 'array', maxItems: 10000, items: { type: 'string' } }, legacyRefs: { type: 'array', maxItems: 32, items: { type: 'object', additionalProperties: true } },
          }, required: ['operation'], additionalProperties: false }, execute: (input, context) => worker(context, 'headless-artifacts', { payload: ['inventory', 'read', 'state'].includes(input.operation) ? input : keyed(input) }) });
        editor.add({ name: 'relay_headless_capabilities', description: 'Run readiness canaries for approved headless task actions and artifact paths.', options: { codemode: false },
          input: { type: 'object', properties: {}, additionalProperties: false }, async execute(input, context) {
            const result = await worker(context, 'headless-capabilities', { payload: input });
            return { ...result, metadata: { headlessCapabilitiesDigest: JSON.parse(result.content).digest } };
          } });
        for (const [name, action, properties, required, description] of [
          ['relay_delegate', 'delegate', { id: { type: 'string' }, taskId: { type: 'string' }, title: { type: 'string' },
            instructions: { type: 'string' }, targetAgentId: { type: 'string' }, reviewPolicy: { enum: ['none', 'human', 'agent'] }, reviewGrantId: { type: 'string' } },
          ['id', 'taskId', 'title', 'instructions', 'targetAgentId'], 'Delegate work to a peer agent. For collaborative jobs, finish this turn after delegating; Relay handles waiting and resumption.'],
          ['relay_wait_children', 'wait-children', { childExecutionIds: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: { type: 'string' } } },
          ['childExecutionIds'], 'Wait for delegated child executions and end this turn.'],
          ['relay_delay', 'delay', { until: { type: 'string', format: 'date-time' }, reason: { type: 'string' } },
          ['until', 'reason'], 'Delay continuation until a target time and end this turn.'],
          ['relay_review_child', 'review-child', { id: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 }, candidate: { type: 'string' },
            decision: { enum: ['accept', 'reject'] }, reason: { type: 'string', minLength: 1 } },
          ['id', 'expectedRevision', 'candidate', 'decision', 'reason'], 'Accept or reject a child execution candidate.'],
        ]) editor.add({ name, description, options: { codemode: false }, input: { type: 'object', properties: {
          key: { type: 'string', minLength: 1 }, payload: { type: 'object', properties, required, additionalProperties: false },
        }, required: ['payload'], additionalProperties: false }, execute: (input, context) => worker(context, action, keyed(input)) });
        const agent = (context, action, input, options) => withSpan('relay.tool.agent', {
          attributes: { 'relay.operation.name': telemetryEnabled() ? agentActionLabel(action) : undefined },
        }, async span => {
          const connection = workerConnection(ctx.options, context.sessionID);
          if (connection.sessionId !== context.sessionID) throw new Error('Agent tool belongs to another exact conversation');
          if (span.isRecording()) span.setAttribute('session.id', connection.sessionId);
          return { content: JSON.stringify(await call(connection, 'POST', `/agent/${action}`, input, options)) };
        });
        registerMemoryTools(editor, agent);
        registerSecretTools(editor, agent);
        const mediaText = (maxLength, properties = {}) => ({ type: 'string', maxLength,
          not: { pattern: '\\u0000' }, ...properties });
        editor.add({ name: 'relay_matrix_send_media', description: 'Send an image, video, or file from your workspace or /tmp/opencode to your Matrix chat.',
          options: { codemode: false }, input: { type: 'object', additionalProperties: false, required: ['path'], properties: {
            path: mediaText(4096, { minLength: 1 }), caption: mediaText(4000), filename: mediaText(256),
            roomId: mediaText(256, { pattern: '^!' }), threadRootId: mediaText(256, { pattern: '^\\$' }),
            durationMs: { type: 'integer', minimum: 1, maximum: 86_400_000 },
          } }, execute: (input, context) => agent(context, 'matrix-send-media', { ...input,
            assistantMessageId: typeof context?.messageID === 'string' && context.messageID ? context.messageID : undefined,
          }, { timeoutMs: 120_000, signal: context?.signal }) });
        editor.add({ name: 'relay_interactive_reconcile', description: 'Preview or apply interactive-input recovery for an execution.',
          options: { codemode: false }, input: { type: 'object', properties: { operation: { enum: ['preview', 'apply'] }, executionId: { type: 'string' },
            key: { type: 'string', maxLength: 100 }, previewHash: { type: 'string' } }, required: ['operation', 'executionId'], additionalProperties: false },
          async execute({ operation, ...input }, context) {
            const source = await interactiveCliSource(ctx, context, undefined, undefined, { readOnly: operation === 'preview' });
            if (operation === 'apply') {
              if (source.authority || source.runResultNotice) throw new Error('human_source_required: Recovery application needs a current human request, not a Relay turn');
              await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: 'relay_interactive_reconcile', resources: [input.executionId], source: { type: 'tool', messageID: context.messageID, id: context.id } });
              const current = await interactiveCliSource(ctx, context);
              if (JSON.stringify(current) !== JSON.stringify(source)) throw new Error('human_source_changed');
            }
            return agent(context, `interactive-reconcile-${operation}`, { ...input, ...(operation === 'apply' ? { key: input.key ?? randomUUID(), sourceMessageId: source.id } : {}) });
          } });
        editor.add({ name: 'relay_task_resolve', description: 'Resolve a task ID, primary reference (e.g. REL-32), or imported alias.', options: { codemode: false },
          input: { type: 'object', properties: { value: { type: 'string', minLength: 1, maxLength: 512 }, reference: { type: 'string', minLength: 1, maxLength: 64 }, scope: { type: 'string', minLength: 1, maxLength: 512 } }, additionalProperties: false },
          execute: (input, context) => agent(context, 'task-identity', input) });
        for (const [name, action, description] of [
          ['relay_headless_connections', 'headless-connections', 'List available model connections and connected MCP servers.'],
          ['relay_headless_grants', 'headless-grants', 'List headless grants.'],
          ['relay_interactive_grants', 'interactive-grants', 'List interactive provisioning grants.'],
          ['relay_interactive_context', 'interactive-context', 'Read the discussion topic for this provisioned chat.'],
          ['relay_attachment_status', 'status', 'Check whether this chat receives work and list active obligations.'],
          ['relay_schedules', 'schedules', 'List persistent schedules for this agent.'],
        ]) editor.add({ name, description, options: { codemode: false },
          input: { type: 'object', properties: {}, additionalProperties: false }, execute: (input, context) => agent(context, action, input) });
        editor.add({ name: 'relay_headless_setup', description: 'Set up a headless worker and schedule under a headless grant.',
          options: { codemode: false }, input: { type: 'object', properties: { key: { type: 'string', minLength: 1, maxLength: 100 }, grantId: { type: 'string', minLength: 1 }, retry: { type: 'boolean' }, runResultNotifications: runResultNotificationsSchema },
            required: ['grantId'], additionalProperties: false }, async execute(input, context) {
              const connection = workerConnection(ctx.options, context.sessionID);
              const receipt = await call(connection, 'POST', '/agent/headless-setup', keyed(input), { signal: context.signal });
              return { content: JSON.stringify(await waitHeadlessSetup(connection, receipt, { signal: context.signal })) };
            } });
        editor.add({ name: 'relay_headless_status', description: 'Read headless setup status, identities, schedule revision, and next run.',
          options: { codemode: false }, input: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false },
          execute: (input, context) => agent(context, 'headless-status', input) });
        editor.add({ name: 'relay_headless_contract', description: 'Preview or request an instruction update for a headless setup.',
          options: { codemode: false }, input: { type: 'object', properties: {
            operation: { enum: ['preview', 'request'] }, setupId: { type: 'string', minLength: 1 }, key: { type: 'string', minLength: 1, maxLength: 100 }, previewHash: { type: 'string' },
            files: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
          }, required: ['operation', 'setupId', 'files'], additionalProperties: false },
          execute: ({ operation, ...input }, context) => agent(context, `headless-contract-${operation}`, operation === 'preview' ? input : keyed(input)) });
        editor.add({ name: 'relay_interactive_status', description: 'Inspect an interactive preparation request.',
          options: { codemode: false }, input: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 96 } }, required: ['id'], additionalProperties: false },
          execute: (input, context) => agent(context, 'interactive-status', input) });
        editor.add({ name: 'relay_interactive_repair', description: 'Preview or request a permission repair for a blocked preparation.',
          options: { codemode: false }, input: { type: 'object', properties: {
            operation: { enum: ['preview', 'request'] }, id: { type: 'string', minLength: 1, maxLength: 96 }, scope: interactiveScopeSchema,
            key: { type: 'string', minLength: 1, maxLength: 100 }, preparationId: { type: 'string', minLength: 1, maxLength: 96 },
            expectedRevision: { type: 'integer', minimum: 1 }, previewHash: { type: 'string', minLength: 64, maxLength: 64 },
            reason: { type: 'string', maxLength: 2000 },
          }, required: ['operation', 'id'], oneOf: [
            { properties: { operation: { const: 'preview' } }, not: { anyOf: ['key', 'preparationId', 'expectedRevision', 'previewHash', 'reason'].map(field => ({ required: [field] })) } },
            { properties: { operation: { const: 'request' } }, required: ['preparationId', 'expectedRevision', 'previewHash', 'scope'] },
          ], additionalProperties: false },
          execute: ({ operation, key, ...input }, context) => agent(context, `interactive-repair-${operation}`,
            operation === 'preview' ? input : { key: key ?? randomUUID(), payload: input }) });
        editor.add({ name: 'relay_owner_message',
          description: 'Send a persistent message to the owner Inbox.',
          options: { codemode: false }, input: { type: 'object', properties: {
            key: { type: 'string', minLength: 1, maxLength: 100 }, subject: { type: 'string', minLength: 1, maxLength: 256 },
            body: { type: 'string', minLength: 1, maxLength: 16000 },
          }, required: ['body'], additionalProperties: false }, execute: (input, context) => agent(context, 'owner-message', keyed(input)) });
        editor.add({ name: 'relay_message_send',
          description: 'Send a message or status update to a peer agent.',
          options: { codemode: false }, input: { type: 'object', properties: {
            key: { type: 'string', minLength: 1, maxLength: 100 }, recipientAgentId: { type: 'string', minLength: 1, maxLength: 256 },
             kind: { enum: ['message', 'status'] }, subject: { type: 'string', minLength: 1, maxLength: 256 }, body: { type: 'string', minLength: 1, maxLength: 8000 },
             replyPolicy: { enum: ['none', 'once', 'open'] }, replyToMessageId: { type: 'string', minLength: 1, maxLength: 256 },
          }, required: ['recipientAgentId', 'body'], additionalProperties: false }, execute: (input, context) => agent(context, 'message-send', keyed(input)) });
        editor.add({ name: 'relay_messages', description: 'Read inbox or sent peer messages.',
          options: { codemode: false }, input: { type: 'object', properties: {
            direction: { enum: ['inbox', 'sent'] }, cursor: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 },
          }, additionalProperties: false }, execute: (input, context) => agent(context, 'messages', input) });
        editor.add({ name: 'relay_message_inspect', description: 'Inspect one peer message and its delivery status.',
          options: { codemode: false }, input: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false },
          execute: (input, context) => agent(context, 'message', input) });
        editor.add({ name: 'relay_interactive_spawn', options: { codemode: false },
          description: 'Spawn an interactive Herdr agent and optionally assign its initial task in one call. IDs, keys, and ephemeral Simpsons names are generated automatically if omitted.',
          input: { type: 'object', properties: {
            nodeId: { type: 'string', minLength: 1, maxLength: 256 },
            directory: { type: 'string', minLength: 1, maxLength: 4096 },
            agentId: { type: 'string', minLength: 1, maxLength: 256 },
            name: { type: 'string', minLength: 1, maxLength: 256 },
            createDirectory: { type: 'boolean' },
            instance: { enum: ['ensure', 'replace'] },
            profile: { type: 'string', minLength: 1, maxLength: 64 },
            topic: { type: 'string', maxLength: 4000 },
            ephemeral: { type: 'boolean' },
            pinned: { type: 'boolean' },
            worktree: { type: 'boolean' },
            instructions: { type: 'string', minLength: 1, maxLength: 16000 },
            title: { type: 'string', minLength: 1, maxLength: 512 },
            taskId: { type: 'string', minLength: 1, maxLength: 256 },
            taskRevision: { type: 'integer', minimum: 0 },
            executionId: { type: 'string', minLength: 1, maxLength: 256 },
            id: { type: 'string', minLength: 1, maxLength: 96 },
            key: { type: 'string', minLength: 1, maxLength: 100 },
          }, additionalProperties: false },
          execute: (input, context) => agent(context, 'interactive-spawn', keyed(input)) });
        for (const operation of ['prepare', 'dispatch', 'cancel']) {
          const string = { type: 'string', minLength: 1, maxLength: 256 };
          const properties = operation === 'prepare' ? { id: { ...string, maxLength: 96 }, grantId: string, nodeId: string, directory: { ...string, maxLength: 4096 },
            agentId: string, name: string, createDirectory: { type: 'boolean' }, instance: { enum: ['ensure', 'replace'] }, profile: string, topic: { type: 'string', maxLength: 4000 }, permissionScope: interactiveScopeSchema } :
            operation === 'dispatch' ? { id: string, taskId: string, taskRevision: { type: 'integer', minimum: 0 }, executionId: string, title: string, instructions: { ...string, maxLength: 16000 } } :
              { id: string, expectedRevision: { type: 'integer', minimum: 1 }, reason: { ...string, maxLength: 2000 } };
          editor.add({ name: `relay_interactive_${operation}`, options: { codemode: false },
            description: operation === 'prepare' ? 'Prepare an interactive Herdr agent workspace and chat. Omit maxAgents to inherit the node ceiling.' :
              operation === 'dispatch' ? 'Assign a task to a ready interactive preparation.' :
                'Cancel an outstanding interactive preparation.',
            input: { type: 'object', properties: { key: { type: 'string', minLength: 1, maxLength: 100 }, payload: { type: 'object', properties,
              required: operation === 'prepare' ? ['id', 'nodeId'] : operation === 'dispatch' ? ['id', 'taskId', 'executionId', 'instructions'] : ['id', 'expectedRevision', 'reason'],
              additionalProperties: false } }, required: ['payload'], additionalProperties: false }, execute: (input, context) => agent(context, `interactive-${operation}`, keyed(input)) });
        }
        for (const operation of ['install', 'pause', 'resume', 'cancel', 'result-notifications']) editor.add({
          name: operation === 'install' ? 'relay_schedule_create' : `relay_schedule_${operation.replaceAll('-', '_')}`,
          description: `Manage this agent's schedule (${operation}).`,
          options: { codemode: false }, input: { type: 'object', properties: {
            key: { type: 'string', minLength: 1 }, payload: { type: 'object', properties: {
              id: { type: 'string', minLength: 1 }, expectedRevision: { type: 'integer', minimum: 1 },
              ...(operation === 'install' ? { definition: { type: 'object', properties: {
                instructions: { type: 'string', minLength: 1 }, cron: { type: 'string' }, at: { type: 'string' },
                timezone: { type: 'string' }, enabled: { type: 'boolean' }, reviewPolicy: { enum: ['none', 'human'] }, expiresAt: { type: 'string' },
                runResultNotifications: runResultNotificationsSchema,
              }, required: ['instructions', 'enabled'], additionalProperties: false } } : {}),
              ...(operation === 'cancel' ? { reason: { type: 'string', minLength: 1 } } : {}),
              ...(operation === 'result-notifications' ? { runResultNotifications: runResultNotificationsSchema } : {}),
            }, required: operation === 'install' ? ['id', 'definition'] : ['id', 'expectedRevision', ...(operation === 'cancel' ? ['reason'] : operation === 'result-notifications' ? ['runResultNotifications'] : [])],
            additionalProperties: false },
          }, required: ['payload'], additionalProperties: false },
          execute: (input, context) => agent(context, `schedule-${operation}`, keyed(input)),
        });
        for (const [name, action, description] of [
          ['relay_task_list', 'tasks', 'List tasks.'],
          ['relay_agents', 'agents', 'List agents across nodes.'],
        ]) editor.add({ name, description, options: { codemode: false }, input: { type: 'object', properties: {
          cursor: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 },
          ...(action === 'agents' ? { includeArchived: { type: 'boolean' } } : {}),
        }, additionalProperties: false }, execute: (input, context) => agent(context, action, input) });
        for (const [name, action, description] of [
          ['relay_task_inspect', 'task', 'Inspect a task.'],
          ['relay_task_comments', 'comments', 'Read task comments.'],
          ['relay_task_relations', 'relations', 'Read task relationships.'],
        ]) editor.add({ name, description, options: { codemode: false }, input: { type: 'object', properties: {
          taskId: { type: 'string', minLength: 1 }, ...(action === 'comments' ? {
            cursor: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
          } : {}),
        }, required: ['taskId'], additionalProperties: false }, execute: (input, context) => agent(context, action, input) });
        editor.add({ name: 'relay_questions', description: 'List pending questions addressed to this agent.', options: { codemode: false },
          input: { type: 'object', properties: {}, additionalProperties: false }, execute: (input, context) => agent(context, 'questions', input) });
        for (const action of ['answer', 'forward']) editor.add({ name: `relay_agent_${action}`,
          description: action === 'answer' ? 'Answer an agent-addressed question.' : 'Forward an unresolved question to the owner.',
          options: { codemode: false }, input: { type: 'object', properties: { id: { type: 'string' }, key: { type: 'string' },
            expectedRevision: { type: 'integer', minimum: 1 }, [action === 'answer' ? 'body' : 'reason']: { type: 'string', minLength: 1, maxLength: 4000 },
          }, required: ['id', 'expectedRevision', action === 'answer' ? 'body' : 'reason'], additionalProperties: false },
          execute: (input, context) => agent(context, action, keyed(input)) });
      }
    });
    const briefContext = async event => {
      let connection;
      try { connection = workerConnection(ctx.options, event.sessionID); }
      catch { if ((await ctx.session.get({ sessionID: event.sessionID })).metadata?.relayHeadlessSetup) throw new Error('headless_worker_context_unavailable'); }
      if (connection?.headlessSetupId) {
        const { scope, sourceMessageId } = await headlessToolScope(ctx, { sessionID: event.sessionID }, { allowNotice: true });
        if (event.model.providerID !== scope.model.providerID || event.model.id !== scope.model.id) throw new Error('headless_model_changed');
        event.messages.splice(0, event.messages.length, ...portableHeadlessHistory(event.messages, sourceMessageId));
        const catalog = scope.permissions.mcp ? await nativeMcpTools(ctx) : { tools: [] };
        await syncHeadlessPermissions(ctx, { sessionID: event.sessionID }, scope, catalog);
        if (scope.noticeOnly) {
          for (const id of Object.keys(event.tools)) if (!headlessNoticeTools.includes(id)) delete event.tools[id];
        } else {
          const refs = await call(connection, 'POST', '/agent/headless-access', {});
          if (refs.contractInstructions) event.system.push({ type: 'text', text: `Current job instructions:\n${refs.contractInstructions}` });
          // Connector effects must go through the scoped bridge.
          for (const tool of catalog.tools) delete event.tools[tool.id];
          delete event.tools.shell;
          const visibleSecrets = headlessSecretTools(scope);
          for (const id of Object.keys(event.tools)) if (id.startsWith('relay_secret_') && !visibleSecrets.includes(id)) delete event.tools[id];
        }
        if (!scope.readiness) await injectOperationalMemory(connection, event);
        return;
      }
      if (connection?.bindingId) {
        const provision = await call(connection, 'POST', '/agent/interactive-context', {}).catch(() => null);
        if (!provision) return;
        if (provision.requestId) event.system.push({ type: 'text', text: 'Call relay_interactive_context to read the discussion topic.' });
        await injectOperationalMemory(connection, event);
      }
    };
    if ((ctx.options.workerDirectory || ctx.options.workerContextFile) && ctx.session?.hook) briefingHook = await ctx.session.hook('context', event =>
      withSpan('relay.hook.context', {}, () => briefContext(event)));
    if ((ctx.options.workerDirectory || ctx.options.workerContextFile) && ctx.session?.hook) compactionHook = await ctx.session.hook('compaction', event => {
      let connection;
      try { connection = workerConnection(ctx.options, event.sessionID); }
      catch { return; }
      // The summary request does not need provider-side state from any run.
      if (connection.headlessSetupId) event.messages.splice(0, event.messages.length, ...portableHeadlessHistory(event.messages));
    });
    const guardConnector = async event => {
      if (event.tool !== 'shell' && !(await ctx.tool.list()).find(tool => tool.id === event.tool)?.options?.namespace) return;
      let connection;
      try { connection = workerConnection(ctx.options, event.sessionID); }
      catch { if ((await ctx.session.get({ sessionID: event.sessionID })).metadata?.relayHeadlessSetup) throw new Error('headless_worker_context_unavailable'); return; }
      if (!connection.headlessSetupId) return;
      throw new Error(event.tool === 'shell' ? 'use_relay_shell_call' : 'use_relay_mcp_call');
    };
    if ((ctx.options.workerDirectory || ctx.options.workerContextFile) && ctx.tool?.hook) connectorHook = await ctx.tool.hook('execute.before', event =>
      withSpan('relay.hook.tool_before', {}, () => guardConnector(event)));
    } catch (error) {
      await connectorHook?.dispose();
      await compactionHook?.dispose();
      await briefingHook?.dispose();
      throw error;
    }
    let rpc;
    try {
      headlessAccess = await ctx.rpc.register(HeadlessAccess, {
        check: refs => withSpan('relay.rpc.headless_check', rpcSpan('herdr.relay.headless.access', 'check'), () => checkHeadlessAccess(ctx, refs)),
        inspect: () => withSpan('relay.rpc.headless_inspect', rpcSpan('herdr.relay.headless.access', 'inspect'), () => inspectHeadlessConnections(ctx)),
      });
      rpc = await ctx.rpc.register(RelayRuntime, {
        interactiveDriver: runtimeRpc('relay.rpc.interactive_driver', 'interactiveDriver', async input => {
          const worker = workerConnection(ctx.options, input.sessionId);
          return call(worker, 'POST', '/agent/interactive-driver', { herdrSocketPath: input.herdrSocketPath });
        }),
        attachment: runtimeRpc('relay.rpc.attachment', 'attachment', input => readAttachmentStatus(ctx, input)),
        inspect: runtimeRpc('relay.rpc.inspect', 'inspect', async () => ({
          version: ctx.app.version, directory: ctx.location.directory, generation,
          tools: (await ctx.tool.list()).map(tool => tool.name),
        })),
        notify: runtimeRpc('relay.rpc.notify', 'notify', async input => {
          await ctx.session.get({ sessionID: input.sessionId });
          await rpc.events.emit('notification', input);
          return { emitted: true };
        }),
      });
    } catch (error) {
      await headlessAccess?.dispose();
      await connectorHook?.dispose();
      await compactionHook?.dispose();
      await briefingHook?.dispose();
      await transform.dispose();
      throw error;
    }
    let closed = false;
    return async () => {
      if (closed) return;
      closed = true;
      await headlessAccess?.dispose();
      await connectorHook?.dispose();
      await compactionHook?.dispose();
      await briefingHook?.dispose();
      try { await rpc.dispose(); } finally { await transform.dispose(); }
    };
  },
};

export default plugin;
