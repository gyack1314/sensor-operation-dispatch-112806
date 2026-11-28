import { createHash } from 'node:crypto';

/**
 * Deterministic JSON serialisation: object keys sorted, arrays kept in order.
 * Reject values that cannot be represented exactly so that two payloads that
 * hash the same really are the same document.
 */
export function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('规范化 JSON 不接受非有限数值');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalize(item === undefined ? null : item)).join(',') + ']';
  }
  if (typeof value === 'object') {
    if (typeof value.toJSON === 'function') return canonicalize(value.toJSON());
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalize(value[key])).join(',') + '}';
  }
  throw new TypeError(`规范化 JSON 不接受 ${typeof value}`);
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function digestOf(value) {
  return sha256Text(canonicalize(value));
}

/** Deep equality via canonical form. */
export function sameDocument(a, b) {
  return canonicalize(a) === canonicalize(b);
}

/**
 * Attach an integrity digest over every field except `integrity` itself.
 * Returns a new object; the input is not mutated.
 */
export function seal(document) {
  const { integrity: _ignored, ...rest } = document;
  return { ...rest, integrity: { algorithm: 'sha256', digest: digestOf(rest) } };
}

export function verifySeal(document, label = '工件') {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new TypeError(`${label}应为对象`);
  }
  const { integrity, ...rest } = document;
  if (!integrity || integrity.algorithm !== 'sha256' || typeof integrity.digest !== 'string') {
    return { ok: false, reason: `${label}缺少 sha256 完整性摘要` };
  }
  const actual = digestOf(rest);
  if (actual !== integrity.digest) {
    return { ok: false, reason: `${label}完整性摘要不符：记录 ${integrity.digest}，实际 ${actual}` };
  }
  return { ok: true, digest: actual };
}
