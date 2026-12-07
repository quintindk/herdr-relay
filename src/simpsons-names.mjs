export const SIMPSONS_POOL = Object.freeze([
  'bart', 'marge', 'moe', 'barney', 'lenny', 'flanders',
  'milhouse', 'ralph', 'nelson', 'krusty', 'wiggum', 'skinner', 'otto',
  'apu', 'burns', 'scorpio', 'troy', 'lionel', 'hibbert', 'nick', 'gil',
  'duffman', 'moleman', 'snake', 'kent', 'kang', 'kodos', 'chalmers', 'jasper',
  'abe', 'selma', 'patty', 'martin', 'lou', 'eddie', 'fattony', 'itchy',
  'scratchy', 'maggie', 'herb', 'mona',
]);

export function pickSimpsonsName(base, activeNames = [], { random = Math.random } = {}) {
  const prefix = String(base ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
  const taken = new Set([...activeNames].map(name => String(name ?? '').trim().toLowerCase()));
  const available = SIMPSONS_POOL.map(character => `${prefix}-${character}`).filter(candidate => !taken.has(candidate));
  if (available.length) {
    const index = Math.min(available.length - 1, Math.floor(random() * available.length));
    return available[index];
  }
  for (let suffix = 2; suffix < 10000; suffix++) {
    const candidates = SIMPSONS_POOL.map(character => `${prefix}-${character}-${suffix}`).filter(candidate => !taken.has(candidate));
    if (candidates.length) {
      const index = Math.min(candidates.length - 1, Math.floor(random() * candidates.length));
      return candidates[index];
    }
  }
  return `${prefix}-${Date.now()}`;
}
