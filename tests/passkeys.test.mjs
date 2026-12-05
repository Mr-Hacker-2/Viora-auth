import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startServer } from './passkey-harness.mjs';
import { createAuthenticator } from './software-authenticator.mjs';

const installed = await import('@simplewebauthn/server').then(() => true, () => false);

async function setup(fake, options = {}) {
  const server = await startServer({ fake, ...options });
  const call = async (path, { body, token, method = body === undefined ? 'GET' : 'POST', origin } = {}) => {
    const r = await fetch(server.base + path, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  const signup = async email => (await call('/api/auth/signup', { body: { email, password: 'first password', terms: true } })).data.token;
  const add = async (token, device, name) => {
    const { data } = await call('/api/account/passkeys/options', { token, body: { password: 'first password' } });
    return call('/api/account/passkeys', { token, body: { name, response: device.register(data.options, server.site) } });
  };
  const login = async (device, { origin = server.site, ...how } = {}) => {
    const { data } = await call('/api/auth/passkey/options', { body: {} });
    const body = { flowId: data.flowId, response: device.authenticate(data.options, origin, how) };
    return { ...await call('/api/auth/passkey/verify', { body }), body };
  };
  return { ...server, call, signup, add, login };
}

async function lifecycle(fake) {
  const s = await setup(fake);
  try {
    const token = await s.signup('a@example.test'), device = createAuthenticator();
    assert.equal((await s.call('/api/account/passkeys')).status, 401);
    assert.equal((await s.call('/api/account/passkeys/options', { token, body: { password: 'wrong' } })).status, 403);

    const added = await s.add(token, device, '  Laptop ');
    assert.equal(added.status, 200);
    assert.deepEqual(added.data.passkeys.map(p => p.name), ['Laptop']);
    assert.equal(added.data.passkeys[0].publicKey, undefined, 'key material is not returned');
    assert.equal((await s.add(token, device, 'again')).status, 409);

    const signedIn = await s.login(device);
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.data.email, 'a@example.test');
    assert.equal((await s.call('/api/verify', { token: signedIn.data.token })).status, 200);
    assert.equal((await s.call('/api/auth/passkey/verify', { body: signedIn.body })).status, 400, 'a challenge works once');

    assert.equal((await s.login(device, { origin: 'https://evil.example' })).status, 401);
    assert.equal((await s.login(createAuthenticator())).status, 401, 'unknown passkey');

    const id = device.id;
    assert.equal((await s.call('/api/account/passkeys/rename', { token, body: { id, name: '   ' } })).status, 400);
    assert.equal((await s.call('/api/account/passkeys/rename', { token, body: { id, name: 'Phone' } })).data.passkeys[0].name, 'Phone');
    const stranger = await s.signup('b@example.test');
    assert.equal((await s.call('/api/account/passkeys/rename', { token: stranger, body: { id, name: 'mine' } })).status, 404);
    assert.equal((await s.call('/api/account/passkeys/remove', { token: stranger, body: { id, password: 'first password' } })).status, 404);

    assert.equal((await s.call('/api/account/passkeys/remove', { token, body: { id, password: 'wrong' } })).status, 403);
    assert.deepEqual((await s.call('/api/account/passkeys/remove', { token, body: { id, password: 'first password' } })).data.passkeys, []);
    assert.equal((await s.login(device)).status, 401);

    // Revoking sessions stops an older token from managing passkeys.
    await s.call('/api/account/sessions/revoke-others', { token, body: {} });
    assert.equal((await s.call('/api/account/passkeys', { token })).status, 401);

    // Account deletion removes the credential pointers.
    const second = createAuthenticator();
    assert.equal((await s.add(stranger, second)).status, 200);
    assert.ok([...s.objects.keys()].some(k => k.startsWith('passkeys/')));
    assert.equal((await s.call('/api/account/delete', { token: stranger, body: { email: 'b@example.test', confirmation: 'DELETE' } })).status, 200);
    assert.ok(![...s.objects.keys()].some(k => k.startsWith('passkeys/')));
    assert.equal((await s.login(second)).status, 401);
  } finally { s.stop(); }
}

test('passkey register, sign in, rename and remove (stand-in verifier)', () => lifecycle(true));

test('passkey rules the server owns: suspended accounts, foreign origin, Google re-authentication', async () => {
  const s = await setup(true);
  try {
    const token = await s.signup('c@example.test'), device = createAuthenticator();
    await s.add(token, device);
    assert.equal((await s.call('/api/auth/passkey/options', { body: {}, origin: 'https://evil.example' })).status, 403);
    const key = [...s.objects.keys()].find(k => k.startsWith('users/'));
    const edit = change => s.objects.set(key, Buffer.from(JSON.stringify(change(JSON.parse(s.objects.get(key))))));
    edit(r => ({ ...r, status: 'suspended' }));
    assert.equal((await s.login(device)).status, 403);

    // An account without a password (Google) needs a recent sign-in instead.
    edit(({ passwordHash, status, ...r }) => ({ ...r, provider: 'google' }));
    await new Promise(r => setTimeout(r, 10100)); // let the 10 s account-status cache lapse
    const old = (() => {
      const claims = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
      const p = Buffer.from(JSON.stringify({ ...claims, at: Date.now() - 11 * 60e3 })).toString('base64url');
      return p + '.' + crypto.createHmac('sha256', 'passkey-test-secret').update(p).digest('base64url');
    })();
    assert.equal((await s.call('/api/account/passkeys/options', { token: old, body: {} })).data.code, 'reauth_required');
    assert.equal((await s.call('/api/account/passkeys/options', { token, body: {} })).status, 200);
  } finally { s.stop(); }
});

test('Google claiming an unverified account drops its passkeys, recovery codes and sessions', async () => {
  const bucket = await startServer({ fake: true, env: { MOCK_USER_EMAIL: 'victim@example.test', NODE_OPTIONS: '--import ' + new URL('./passkey-google-mock.mjs', import.meta.url).href } });
  try {
    const post = (path, body, token) => fetch(bucket.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) }).then(r => r.json());
    const squatter = (await post('/api/auth/signup', { email: 'victim@example.test', password: 'first password', terms: true })).token;
    const device = createAuthenticator();
    const { options } = await post('/api/account/passkeys/options', { password: 'first password' }, squatter);
    await post('/api/account/passkeys', { response: device.register(options, bucket.site) }, squatter);
    await post('/api/account/recovery-codes', { password: 'first password' }, squatter);

    const start = await fetch(bucket.base + '/auth/google?site=1&mode=signin', { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const done = await fetch(bucket.base + '/auth/callback?code=c&state=' + encodeURIComponent(state), { redirect: 'manual' });
    assert.match(done.headers.get('location'), /token=/);

    const record = JSON.parse(bucket.objects.get([...bucket.objects.keys()].find(k => k.startsWith('users/'))));
    assert.equal(record.passkeys, undefined);
    assert.equal(record.recoveryHashes, undefined);
    assert.equal(record.passwordHash, undefined);
    assert.equal((await fetch(bucket.base + '/api/verify', { headers: { Authorization: 'Bearer ' + squatter } })).status, 401);
    const flow = await post('/api/auth/passkey/options', {});
    const attempt = await post('/api/auth/passkey/verify', { flowId: flow.flowId, response: device.authenticate(flow.options, bucket.site) });
    assert.equal(attempt.token, undefined);
  } finally { bucket.stop(); }
});

test('a recovery code removes passkeys', async () => {
  const s = await setup(true);
  try {
    const token = await s.signup('r@example.test'), device = createAuthenticator();
    await s.add(token, device);
    const { data } = await s.call('/api/account/recovery-codes', { token, body: { password: 'first password' } });
    assert.equal((await s.call('/api/auth/recover', { body: { email: 'r@example.test', code: data.codes[0], newPassword: 'second password' } })).status, 200);
    assert.equal((await s.login(device)).status, 401);
    assert.ok(![...s.objects.keys()].some(k => k.startsWith('passkeys/')));
  } finally { s.stop(); }
});

test('simultaneous account writes do not overwrite a passkey change', async () => {
  const s = await setup(true, { readDelay: 100 });
  try {
    const token = await s.signup('w@example.test'), device = createAuthenticator();
    await s.add(token, device, 'Old');
    const results = await Promise.all([
      s.call('/api/account/passkeys/rename', { token, body: { id: device.id, name: 'New' } }),
      s.call('/api/account/profile', { token, body: { name: 'Someone' } })
    ]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    const record = JSON.parse(s.objects.get([...s.objects.keys()].find(k => k.startsWith('users/'))));
    assert.equal(record.name, 'Someone');
    assert.equal(record.passkeys[0].name, 'New');
  } finally { s.stop(); }
});

// The checks that matter for security run only with the real library. CI must never skip them.
test('passkey lifecycle and signature checks with @simplewebauthn/server', { skip: !installed && !process.env.CI && '@simplewebauthn/server is not installed' }, async () => {
  assert.ok(installed, '@simplewebauthn/server must be installed in CI');
  await lifecycle(false);
  const s = await setup(false);
  try {
    const token = await s.signup('d@example.test'), device = createAuthenticator();
    const { data } = await s.call('/api/account/passkeys/options', { token, body: { password: 'first password' } });
    const unverified = device.register(data.options, s.site, { flags: 0x41 });
    assert.equal((await s.call('/api/account/passkeys', { token, body: { response: unverified } })).status, 400, 'registration without user verification');
    assert.equal((await s.add(token, device)).status, 200);
    assert.equal((await s.login(device, { tamper: true })).status, 401, 'bad signature');
    assert.equal((await s.login(device, { flags: 0x01 })).status, 401, 'no user verification');
    assert.equal((await s.login(device)).status, 200);
  } finally { s.stop(); }
});
