import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const readFixtureToken = 'synthetic-read-token-do-not-echo';
export const writeFixtureToken = 'synthetic-write-token-do-not-echo';
export const seed = 'JBSWY3DPEHPK3PXP';
export const fixtureValue = 'synthetic-value:private';
const projects = [{ id: 'proj-personal', name: 'personal' }, { id: 'proj-work', name: 'work' }];

export function fakeBws(root, { rows = [], now = Date.now, defaultProject = 'personal' } = {}) {
  const tokenFile = join(root, 'read-token'), writeTokenFile = join(root, 'write-token');
  writeFileSync(tokenFile, `export BWS_ACCESS_TOKEN="${readFixtureToken}"\n`, { mode: 0o600 });
  writeFileSync(writeTokenFile, `${writeFixtureToken}\n`, { mode: 0o600 });
  const secrets = new Map(rows.map(row => [row.id, { ...row }]));
  const calls = [];
  let nextId = 0;
  let failure;
  const runBws = async (args, { token, signal }) => {
    calls.push({ args, token, signal });
    const error = typeof failure === 'function' ? failure(args, { token, signal }) : failure;
    if (error) throw error;
    const [noun, verb, ...rest] = args;
    let result;
    if (noun === 'project' && verb === 'list') result = projects;
    else if (verb === 'list') result = [...secrets.values()].filter(item => !rest.length || item.projectId === rest[0]);
    else if (verb === 'get') result = secrets.get(rest[0]);
    else if (verb === 'create') {
      const [key, value, projectId] = rest.includes('--') ? rest.slice(rest.indexOf('--') + 1) : rest;
      const note = rest.includes('--note') ? rest[rest.indexOf('--note') + 1] : rest.find(item => item.startsWith('--note='))?.slice(7);
      result = { id: `stub-${++nextId}`, key, value, projectId, note };
      secrets.set(result.id, result);
    } else if (verb === 'edit') {
      result = secrets.get(rest.at(-1));
      if (!result) throw new Error('Fake secret not found');
      result.value = rest[rest.indexOf('--value') + 1];
      if (rest.includes('--note')) result.note = rest[rest.indexOf('--note') + 1];
      const inline = rest.find(item => item.startsWith('--note='));
      if (inline) result.note = inline.slice(7);
    } else if (verb === 'delete') result = secrets.delete(rest[0]);
    else throw new Error('Unexpected fake bws command');
    return { stdout: JSON.stringify(result) };
  };
  return { config: { enabled: true, tokenFile, writeTokenFile, defaultProject, metadataTtlMs: 1000 },
    options: { now, runBws }, secrets, calls, fail: error => { failure = error; } };
}
