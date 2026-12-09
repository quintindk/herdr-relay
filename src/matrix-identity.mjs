import { requireValue } from './protocol.mjs';

const reserved = new Set(['quintin', 'inbox', 'relay-gateway']);

export function validateMatrixUsername(username) {
  // Keep localparts inside the appservice's namespace, not just Matrix's wider alphabet.
  requireValue(typeof username === 'string' && /^[a-z0-9._-]{1,64}$/.test(username) && !reserved.has(username),
    'invalid_matrix_username', 'Matrix username must be 1–64 lowercase letters, digits, dots, underscores or hyphens and must not be reserved');
  return username;
}

export function slugifyAgentUsername(name) {
  return validateMatrixUsername(name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64).replace(/-$/, ''));
}
