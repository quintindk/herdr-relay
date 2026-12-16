import { workerConnection } from './worker-context.mjs';
import { call } from '../../src/client.mjs';
import { interactiveCliSource } from './cli-bridge.mjs';
import { runResultNotificationsSchema } from '../../src/run-result-notifications.mjs';
import { randomUUID } from 'node:crypto';

const text = { type: 'string', minLength: 1, maxLength: 256 };
export const headlessGrantInput = { type: 'object', properties: {
  id: text, name: text, requesterAgentId: text, nodeId: text, directory: { type: 'string', minLength: 1, maxLength: 4096 },
  model: { type: 'object', properties: { providerID: text, id: text, integrationID: text, connectionId: text },
    required: ['providerID', 'id'], additionalProperties: false },
  permissions: { type: 'object', properties: { mcp: { type: 'boolean' }, shell: { type: 'boolean' } }, required: ['mcp'], additionalProperties: false },
  contract: { type: 'string', minLength: 1, maxLength: 256 }, capabilities: { type: 'object', additionalProperties: true },
  schedule: { type: 'object', properties: { id: text, cron: text, timezone: text, reviewPolicy: { const: 'none' }, runResultNotifications: runResultNotificationsSchema },
    required: ['id', 'cron', 'timezone', 'reviewPolicy'], additionalProperties: false },
  expiresAt: { type: 'string', format: 'date-time' },
}, required: ['id', 'name', 'model', 'permissions', 'contract', 'schedule'], additionalProperties: false };

export function registerHeadlessGrantTools(editor, ctx, { connection = workerConnection, request = call } = {}) {
  for (const operation of ['grant', 'revoke']) editor.add({ name: operation === 'grant' ? 'relay_headless_grant' : 'relay_headless_revoke',
    description: operation === 'grant' ? 'Create a headless grant for this agent on its node and workspace.' :
      'Revoke a headless grant and pause its schedule.',
    options: { codemode: false }, input: { type: 'object', properties: { key: { type: 'string', minLength: 1, maxLength: 100 },
      payload: operation === 'grant' ? headlessGrantInput : { type: 'object', properties: { id: text, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['id', 'expectedRevision'], additionalProperties: false },
    }, required: ['payload'], additionalProperties: false },
    async execute(input, context) {
      const worker = connection(ctx.options, context.sessionID);
      await interactiveCliSource(ctx, context, () => worker, request, { requireHuman: true, allowSubagentWakeup: true });
      return { content: JSON.stringify(await request(worker, 'POST', `/agent/headless-${operation}`, { ...input, key: input.key ?? randomUUID() })) };
    } });
}
