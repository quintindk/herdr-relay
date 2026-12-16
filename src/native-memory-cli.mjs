import { parseArgs } from 'node:util';
import { nativeBackendClient } from './backend-client.mjs';
import { readPrivateJson } from './private-files.mjs';
import { RelayError, requireValue } from './protocol.mjs';

export const memoryHelp = `  memory list [--scope SCOPE] [--status active|proposed|all] [--pinned] [--kind KIND] [--limit N] [--cursor TOKEN]
  memory search QUERY [--scope SCOPE ...] [--kind KIND ...] [--tag TAG ...] [--status STATUS] [--limit N]
  memory put --scope SCOPE --kind KIND --content TEXT [--key SLUG] [--tag TAG ...] [--pinned] [--status STATUS] [--expires-at ISO]
  memory approve ID | memory pin ID [--unpin] | memory delete (ID | --scope SCOPE --key KEY)
    All memory commands accept --context OWNER_JSON.`;

const flags = {
  list: ['scope', 'status', 'pinned', 'kind', 'limit', 'cursor'],
  search: ['scope', 'kind', 'tag', 'status', 'limit'],
  put: ['scope', 'kind', 'content', 'key', 'tag', 'pinned', 'status', 'expires-at'],
  approve: [], pin: ['unpin'], delete: ['scope', 'key'],
};

export async function nativeMemoryCli([action, ...args]) {
  if (!action || action === '--help' || args.includes('--help')) { console.log(memoryHelp); return; }
  requireValue(Object.hasOwn(flags, action), 'invalid_request', 'Use memory list, search, put, approve, pin, or delete');
  const options = Object.fromEntries([...flags[action], 'context'].map(key => [key, {
    type: ['pinned', 'unpin'].includes(key) ? 'boolean' : 'string',
    ...(key === 'tag' || action === 'search' && ['scope', 'kind'].includes(key) ? { multiple: true } : {}),
  }]));
  let parsed;
  try { parsed = parseArgs({ args, options, allowPositionals: true }); }
  catch { throw new RelayError('invalid_request', 'Invalid memory command arguments. See native memory --help', 400); }
  const { values, positionals } = parsed;
  const [id] = positionals;
  requireValue(['search', 'approve', 'pin'].includes(action) ? positionals.length === 1 && id.trim() :
    action === 'delete' ? positionals.length <= 1 : positionals.length === 0, 'invalid_request', 'Unexpected or missing memory command argument');
  const path = values.context ?? process.env.RELAY_NATIVE_CONTEXT;
  requireValue(path, 'invalid_request', 'Explicit --context or RELAY_NATIVE_CONTEXT is required');
  const context = readPrivateJson(path);
  requireValue(!context.socketPath, 'forbidden', 'Memory CLI requires an owner or node operator context', 403);
  const api = nativeBackendClient({ ...context, url: context.url ?? 'http://127.0.0.1:3210' });
  const base = '/v1/memories';
  const query = fields => new URLSearchParams(Object.entries(fields).filter(([, value]) => value !== undefined)).toString();
  const byId = () => {
    requireValue(id && !['.', '..'].includes(id), 'invalid_request', 'Exact memory ID required');
    return `${base}/${encodeURIComponent(id)}`;
  };
  let result;
  if (action === 'list') {
    result = await api('GET', `${base}?${query({ scope: values.scope, kind: values.kind, status: values.status,
      pinnedOnly: values.pinned, limit: values.limit, cursor: values.cursor })}`);
  } else if (action === 'search') {
    result = await api('GET', `${base}/search?${query({ q: id, scopes: values.scope?.join(','), kinds: values.kind?.join(','),
      tags: values.tag?.join(','), status: values.status, limit: values.limit })}`);
  } else if (action === 'put') {
    requireValue(values.scope && values.kind && values.content !== undefined, 'invalid_request', 'Memory put requires --scope, --kind and --content');
    result = await api('POST', base, { scope: values.scope, kind: values.kind, content: values.content, key: values.key, tags: values.tag,
      pinned: values.pinned, status: values.status, expiresAt: values['expires-at'] });
  } else if (action === 'approve') {
    result = await api('PATCH', byId(), { status: 'active' });
  } else if (action === 'pin') {
    result = await api('PATCH', byId(), { pinned: !values.unpin });
  } else {
    requireValue(id ? values.scope === undefined && values.key === undefined : values.scope && values.key,
      'invalid_request', 'Choose memory ID or --scope and --key');
    result = await api('DELETE', id ? byId() : `${base}?${query({ scope: values.scope, key: values.key })}`);
  }
  console.log(JSON.stringify(result, null, 2));
}
