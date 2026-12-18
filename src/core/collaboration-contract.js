import { createHash } from 'node:crypto';

export class CollaborationError extends Error {}
export function requireFact(value, code) {
  if (!value) throw new CollaborationError(code);
}
export function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function key(value) {
  requireFact(typeof value === 'string' && /^[\w@][\w@.:-]{0,191}$/.test(value)
    && !Object.hasOwn(Object.prototype, value), 'collaboration_invalid_key');
  return value;
}

export function digest(value) {
  requireFact(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value), 'collaboration_invalid_digest');
  return value;
}

export function count(value, max = Number.MAX_SAFE_INTEGER, min = 0) {
  requireFact(Number.isSafeInteger(value) && value <= max && value >= min, 'collaboration_invalid_count');
  return value;
}

// JSON fields are ordered explicitly. Undefined values are omitted as they
// are on disk, so a restart does not itself invalidate a frozen target.
export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value, (_k, v) =>
    record(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex');
}
