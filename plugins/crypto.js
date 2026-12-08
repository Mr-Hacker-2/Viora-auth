/* Credential vault: AES-256-GCM with a random IV per record. The additional-authenticated-data (user + plugin) is checked on
   decrypt, so a blob copied from one user's record into another's fails authentication instead of being read.
   Keys come only from the environment: PLUGIN_ENCRYPTION_KEY (current) and optionally PLUGIN_ENCRYPTION_KEY_PREVIOUS (rotation). */
import crypto from 'node:crypto';

export function parseKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const buf = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  return buf.length === 32 ? buf : null;
}
const keyId = key => crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);

export function createVault(env = process.env) {
  const current = parseKey(env.PLUGIN_ENCRYPTION_KEY);
  const previous = parseKey(env.PLUGIN_ENCRYPTION_KEY_PREVIOUS);
  const keys = new Map([current, previous].filter(Boolean).map(k => [keyId(k), k]));
  return {
    configured: !!current,
    encrypt(value, aad) {
      if (!current) throw new Error('PLUGIN_ENCRYPTION_KEY is not configured.');
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', current, iv);
      cipher.setAAD(Buffer.from(String(aad)));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return ['v1', keyId(current), iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
    },
    decrypt(blob, aad) {
      const [version, id, iv, tag, body] = String(blob || '').split('.');
      const key = keys.get(id);
      if (version !== 'v1' || !key || !iv || !tag || !body) throw new Error('The stored credential cannot be read.');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(String(aad)));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8'));
    },
    /** True when a record was written with a key that is no longer the current one (rewrite it on next use). */
    needsRotation: blob => !!current && String(blob || '').split('.')[1] !== keyId(current)
  };
}
