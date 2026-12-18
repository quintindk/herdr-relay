import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { requireValue } from './protocol.mjs';

export const SIMPSONS_POOL = Object.freeze([
  'marge', 'moe', 'flanders',
  'milhouse', 'ralph', 'nelson', 'krusty', 'wiggum',
  'apu', 'burns', 'scorpio', 'troy', 'lionel', 'hibbert', 'nick', 'gil',
  'duffman', 'moleman', 'snake', 'kent', 'kang', 'kodos', 'chalmers', 'jasper',
  'abe', 'selma', 'patty', 'martin', 'lou', 'eddie', 'fattony', 'itchy',
  'scratchy', 'maggie', 'herb', 'mona',
]);

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_POOL_ENTRIES = 256;
const WARNING = 'invalid_name_pool_config';
const SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const normalise = value => String(value ?? '').trim().toLowerCase();
const check = (condition, message) => requireValue(condition, WARNING, message);

export function parseNamePoolConfig(raw) {
  check(raw && typeof raw === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(raw)) &&
    Object.keys(raw).every(key => key === 'pool' || key === 'exclude'), 'Expected a name pool object with only pool and exclude fields');

  const slugs = (key, minimum) => {
    const values = raw[key];
    check(Array.isArray(values) && values.length >= minimum && values.length <= MAX_POOL_ENTRIES,
      `${key} must have ${minimum} to ${MAX_POOL_ENTRIES} entries`);
    return Array.from(values, value => {
      check(typeof value === 'string' && SLUG.test(normalise(value)), `${key} entries must be slugs`);
      return normalise(value);
    });
  };
  const pool = Object.hasOwn(raw, 'pool') ? slugs('pool', 1) : null;
  check(pool === null || new Set(pool).size === pool.length, 'Pool entries must be unique');
  return { pool, exclude: Object.hasOwn(raw, 'exclude') ? slugs('exclude', 0) : [] };
}

export function loadNamePoolConfig(stateDirectory) {
  const configPath = stateDirectory ? join(stateDirectory, 'name-pool.json') : null;
  const defaults = { configured: false, configPath, pool: null, exclude: [], warning: null };
  if (!configPath) return defaults;

  try {
    const fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && stat.size <= MAX_CONFIG_BYTES, 'Expected a regular name pool file of at most 64 KiB');
      // Check the read length too, in case the file grows after fstat.
      const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      check(length <= MAX_CONFIG_BYTES, 'Name pool file exceeds 64 KiB');
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      return { ...defaults, configured: true, ...parseNamePoolConfig(JSON.parse(content)) };
    } finally { closeSync(fd); }
  } catch (error) {
    return error.code === 'ENOENT' ? defaults : { ...defaults, configured: true, warning: WARNING };
  }
}

export function reservedAgentCharacters(agents = []) {
  const reserved = new Set();
  for (const agent of agents) {
    if (agent.deletedAt || (agent.ephemeral && agent.pinned !== true)) continue;
    for (const value of [agent.name, agent.matrixUsername]) {
      const slug = normalise(value);
      if (SLUG.test(slug)) reserved.add(slug);
    }
  }
  return reserved;
}

export function resolveNamePool(store, stateDirectory) {
  const config = loadNamePoolConfig(stateDirectory);
  const excluded = new Set([...config.exclude, ...reservedAgentCharacters(store.all('agent'))]);
  const base = config.pool ?? SIMPSONS_POOL;
  const pool = base.filter(character => !excluded.has(character));
  return { pool, configured: config.configured, configPath: config.configPath, warning: config.warning, excludedCount: base.length - pool.length };
}

export function pickSimpsonsName(base, activeNames = [], { random = Math.random, pool = SIMPSONS_POOL, exclude = [] } = {}) {
  const prefix = String(base ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
  const excluded = new Set([...exclude].map(normalise));
  const characters = new Set(pool.map(normalise).filter(character => character && !excluded.has(character)));
  const names = [...characters].map(character => `${prefix}-${character}`);
  if (!names.length) return `${prefix}-${Date.now()}`;
  const taken = new Set([...activeNames].map(normalise));
  const available = names.filter(candidate => !taken.has(candidate));
  if (available.length) {
    const index = Math.min(available.length - 1, Math.floor(random() * available.length));
    return available[index];
  }
  for (let suffix = 2; suffix < 10000; suffix++) {
    const candidates = names.map(name => `${name}-${suffix}`).filter(candidate => !taken.has(candidate));
    if (candidates.length) {
      const index = Math.min(candidates.length - 1, Math.floor(random() * candidates.length));
      return candidates[index];
    }
  }
  return `${prefix}-${Date.now()}`;
}
