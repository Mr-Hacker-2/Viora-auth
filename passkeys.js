// Passkeys (WebAuthn). All verification is done by @simplewebauthn/server; this file only decides who may
// do what and what gets stored. Public keys live on the account record, and passkeys/<hash of credential id>.json
// points from a credential back to its account record (it holds no email).
import crypto from 'node:crypto';
import { withAccountLock } from './recovery.js';
import { verifyPassword } from './password.js';

export const MAX_PASSKEYS = 10;
export const RECENT_SIGN_IN_MS = 10 * 60e3;
const CHALLENGE_MS = 5 * 60e3;
const MAX_PENDING = 5000;
export const passkeyIndexKey = id => `passkeys/${crypto.createHash('sha256').update(String(id)).digest('hex')}.json`;

const publicView = p => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || null, synced: !!p.backedUp });
const cleanName = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';

/* Single-use, short-lived challenges. In memory: correct for ONE server instance only, like the account lock. */
function challengeStore() {
  const map = new Map();
  return {
    put(key, value) {
      const now = Date.now();
      for (const [k, v] of map) if (v.until <= now) map.delete(k);
      while (map.size >= MAX_PENDING) map.delete(map.keys().next().value);
      map.set(key, { ...value, until: now + CHALLENGE_MS });
    },
    take(key) {
      const hit = map.get(key);
      map.delete(key);
      return hit && hit.until > Date.now() ? hit : null;
    }
  };
}

export function createPasskeyService(deps) {
  const { site, loadLibrary = () => import('@simplewebauthn/server'), b2Ready, getJson, putJson, deleteObject, userKey,
    userOf, readBody, json, audit, sign, tooMany, limited, clientKey, forgetAuthCache } = deps;
  const registrations = challengeStore(), logins = challengeStore();
  let rp = null;
  try { const url = new URL(site); rp = { rpID: url.hostname, origin: url.origin }; } catch { /* SITE_URL missing: passkeys stay off */ }

  let library = null;
  async function webauthn() {
    try { return (library ||= await loadLibrary()); }
    catch (e) { console.error('passkeys unavailable, could not load @simplewebauthn/server:', e?.message || e); return null; }
  }

  /* Adding or removing a way to sign in needs more than a session token that may be weeks old. */
  async function confirmIdentity(res, user, record, password) {
    if (record.passwordHash) {
      if (tooMany('passkey:' + user.email)) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' }), false;
      if (typeof password !== 'string' || !await verifyPassword(password, record.passwordHash)) return json(res, 403, { error: 'Incorrect password.' }), false;
      return true;
    }
    if (Date.now() - (user.at || 0) <= RECENT_SIGN_IN_MS) return true;
    return json(res, 403, { code: 'reauth_required', error: 'For your security, sign out, sign in again, then retry within 10 minutes.' }), false;
  }

  async function manage(req, res, path) {
    const user = await userOf(req);
    if (!user) return json(res, 401, { error: 'Please sign in again.' });
    if (user.pwAdmin) return json(res, 403, { error: 'Sign in to your own account to do this.' });
    if (!b2Ready()) return json(res, 503, { error: 'Account storage is not configured.' });
    let body = {};
    if (req.method === 'POST') { try { body = await readBody(req, 16384); } catch { return json(res, 400, { error: 'Invalid request.' }); } }
    const key = userKey(user.email);
    return await withAccountLock(key, async () => {
      const record = await getJson(key);
      if (!record || record.status === 'suspended' || (record.sessionVersion || 0) !== (user.sv || 0) || (record.accountId || null) !== (user.accountId || null)) return json(res, 401, { error: 'Please sign in again.' });
      const list = Array.isArray(record.passkeys) ? record.passkeys : [];
      const pendingKey = user.email + '|' + user.accountId + '|' + (user.sv || 0);

      if (req.method === 'GET' && path === '') return json(res, 200, { passkeys: list.map(publicView), needsPassword: !!record.passwordHash });

      if (path === '/rename') {
        const name = cleanName(body.name), target = list.find(p => p.id === body.id);
        if (!name) return json(res, 400, { error: 'Enter a name for this passkey.' });
        if (!target) return json(res, 404, { error: 'Passkey not found.' });
        const next = list.map(p => p === target ? { ...p, name } : p);
        await putJson(key, { ...record, passkeys: next });
        return json(res, 200, { passkeys: next.map(publicView) });
      }

      if (path === '/remove') {
        if (!list.some(p => p.id === body.id)) return json(res, 404, { error: 'Passkey not found.' });
        if (!await confirmIdentity(res, user, record, body.password)) return;
        const next = list.filter(p => p.id !== body.id);
        await putJson(key, { ...record, passkeys: next });
        // The record is what grants access; a left-over pointer signs nobody in, so failing to delete it is not an error.
        await deleteObject(passkeyIndexKey(body.id)).catch(e => console.warn('passkey pointer not deleted:', e?.message || e));
        await audit(user.email, 'passkey_removed', user.email, 'success');
        return json(res, 200, { passkeys: next.map(publicView) });
      }

      const lib = rp && await webauthn();
      if (!lib) return json(res, 503, { error: 'Passkeys are not available right now.' });
      if (!record.accountId) return json(res, 409, { error: 'Sign out, sign in again, then add your passkey.' });

      if (path === '/options') {
        if (list.length >= MAX_PASSKEYS) return json(res, 409, { error: `You can have up to ${MAX_PASSKEYS} passkeys. Remove one first.` });
        if (!await confirmIdentity(res, user, record, body.password)) return;
        const options = await lib.generateRegistrationOptions({
          rpName: 'Viora', rpID: rp.rpID, userName: user.email, userDisplayName: record.name || user.email,
          userID: new TextEncoder().encode(record.accountId), attestationType: 'none',
          excludeCredentials: list.map(p => ({ id: p.id, transports: p.transports })),
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
        });
        registrations.put(pendingKey, { challenge: options.challenge });
        return json(res, 200, { options });
      }

      if (path === '') {
        const pending = registrations.take(pendingKey);
        if (!pending) return json(res, 400, { error: 'That request expired. Please try again.' });
        let result;
        try {
          result = await lib.verifyRegistrationResponse({ response: body.response, expectedChallenge: pending.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true });
        } catch (e) { console.warn('passkey registration rejected:', e?.message || e); }
        if (!result?.verified) return json(res, 400, { error: 'That passkey could not be verified.' });
        const { credential, credentialBackedUp } = result.registrationInfo;
        const pointer = await getJson(passkeyIndexKey(credential.id));
        const owner = pointer?.userKey ? (pointer.userKey === key ? record : await getJson(pointer.userKey)) : null;
        if (owner?.passkeys?.some(p => p.id === credential.id)) return json(res, 409, { error: 'That passkey is already registered.' });
        if (list.length >= MAX_PASSKEYS) return json(res, 409, { error: `You can have up to ${MAX_PASSKEYS} passkeys. Remove one first.` });
        const passkey = {
          id: credential.id, publicKey: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter,
          transports: credential.transports || [], backedUp: !!credentialBackedUp,
          name: cleanName(body.name) || `Passkey ${list.length + 1}`, createdAt: new Date().toISOString()
        };
        // Pointer first: if the second write fails, the leftover pointer grants nothing.
        await putJson(passkeyIndexKey(credential.id), { userKey: key });
        await putJson(key, { ...record, passkeys: [...list, passkey] });
        await audit(user.email, 'passkey_added', user.email, 'success');
        return json(res, 200, { passkeys: [...list, passkey].map(publicView) });
      }
      return json(res, 404, { error: 'Not found.' });
    });
  }

  async function signIn(req, res, step) {
    const origin = req.headers.origin;
    if (rp && origin && origin !== rp.origin) return json(res, 403, { error: 'Sign in from the Viora website.' });
    if (limited('passkey-' + step + ':' + clientKey(req))) return json(res, 429, { error: 'Too many attempts. Try again in a minute.' });
    if (!b2Ready()) return json(res, 503, { error: 'Account storage is not available.' });
    const lib = rp && await webauthn();
    if (!lib) return json(res, 503, { error: 'Passkeys are not available right now.' });
    let body; try { body = await readBody(req, 16384); } catch { return json(res, 400, { error: 'Invalid request.' }); }

    if (step === 'options') {
      // No email and no credential list: the device offers its own passkeys, so this reveals nothing about accounts.
      const options = await lib.generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required' });
      const flowId = crypto.randomUUID();
      logins.put(flowId, { challenge: options.challenge });
      return json(res, 200, { flowId, options });
    }

    const refuse = () => json(res, 401, { error: 'That passkey could not be used to sign in.' });
    const pending = logins.take(String(body.flowId || ''));
    if (!pending) return json(res, 400, { error: 'That request expired. Please try again.' });
    const id = typeof body.response?.id === 'string' ? body.response.id : '';
    const pointer = id ? await getJson(passkeyIndexKey(id)) : null;
    if (!pointer?.userKey) return refuse();
    const key = pointer.userKey;
    return await withAccountLock(key, async () => {
      const record = await getJson(key);
      const passkey = record?.passkeys?.find(p => p.id === id);
      if (!passkey || !record.accountId) return refuse();
      const handle = body.response.response?.userHandle;
      if (handle && Buffer.from(String(handle), 'base64url').toString() !== record.accountId) return refuse();
      const email = String(record.email || '').trim().toLowerCase();
      if (await getJson(`deleted/${crypto.createHash('sha256').update(email).digest('hex')}.json`)) return refuse();
      let result;
      try {
        result = await lib.verifyAuthenticationResponse({
          response: body.response, expectedChallenge: pending.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true,
          credential: { id: passkey.id, publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')), counter: passkey.counter, transports: passkey.transports }
        });
      } catch (e) { console.warn('passkey sign-in rejected:', e?.message || e); }
      if (!result?.verified) { await audit(email, 'login_passkey', email, 'denied'); return refuse(); }
      if (record.status === 'suspended') { await audit(email, 'login_passkey', email, 'denied', { reason: 'suspended' }); return json(res, 403, { error: 'This account is currently unavailable. Contact Viora support for help.' }); }
      const stamp = new Date().toISOString(), { newCounter, credentialBackedUp } = result.authenticationInfo;
      await putJson(key, {
        ...record, lastLoginAt: stamp, logins: (record.logins || 0) + 1,
        passkeys: record.passkeys.map(p => p === passkey ? { ...p, counter: newCounter, backedUp: !!credentialBackedUp, lastUsedAt: stamp } : p)
      });
      forgetAuthCache(email);
      await audit(email, 'login_passkey', email, 'success');
      const name = record.name || '', picture = record.picture || '';
      const token = sign({ email, name, picture, accountId: record.accountId, sv: record.sessionVersion || 0, at: Date.now(), exp: Date.now() + 30 * 864e5 });
      return json(res, 200, { token, email, name, picture, provider: record.provider === 'password' ? 'password' : 'google' });
    });
  }

  /** Returns true when the request was a passkey route (and has been answered). */
  return async function handle(req, res, u) {
    const account = /^\/api\/account\/passkeys(|\/options|\/rename|\/remove)$/.exec(u.pathname);
    const auth = /^\/api\/auth\/passkey\/(options|verify)$/.exec(u.pathname);
    if (!(account && (req.method === 'POST' || (req.method === 'GET' && !account[1]))) && !(auth && req.method === 'POST')) return false;
    try { await (account ? manage(req, res, account[1]) : signIn(req, res, auth[1])); }
    catch (e) { console.error('passkey request failed:', e?.message || e); if (!res.headersSent) json(res, 502, { error: 'Could not reach account storage. Please try again.' }); }
    return true;
  };
}
