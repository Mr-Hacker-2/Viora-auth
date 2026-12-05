import crypto from 'node:crypto';

export const CODE_COUNT = 10;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normalize = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Codes carry 80 random bits, so a SHA-256 digest cannot be brute-forced.
const digest = code => crypto.createHash('sha256').update(normalize(code)).digest('hex');

export function generateRecoveryCodes() {
  const codes = Array.from({ length: CODE_COUNT }, () =>
    Array.from({ length: 16 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('').match(/.{4}/g).join('-'));
  return { codes, hashes: codes.map(digest) };
}

/** Returns the hashes left after using `code`, or null when it does not match. */
export function consumeRecoveryCode(hashes, code) {
  const h = digest(code), list = Array.isArray(hashes) ? hashes : [];
  return list.includes(h) ? list.filter(x => x !== h) : null;
}

/* Serialises read-modify-write per account. In-memory: correct for ONE server instance only. */
const queues = new Map();
export function withAccountLock(key, fn) {
  const run = (queues.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {}).then(() => { if (queues.get(key) === tail) queues.delete(key); });
  queues.set(key, tail);
  return run;
}
