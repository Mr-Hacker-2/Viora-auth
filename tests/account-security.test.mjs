import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const makeToken = (email, secret) => {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 60_000 })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
};
const call = async (base, path, { method = 'GET', token, body } = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
};

test('password change, sign-out-others and recovery over HTTP', async () => {
  const objects = new Map();
  const b2 = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '';
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix));
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join('') + '</ListBucketResult>');
    }
    const key = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent).join('/');
    if (req.method === 'PUT') { const c = []; for await (const x of req) c.push(x); objects.set(key, Buffer.concat(c)); res.writeHead(200); return res.end(); }
    if (req.method === 'GET') { if (!objects.has(key)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(objects.get(key)); }
    res.writeHead(405); res.end();
  });
  b2.listen(0, '127.0.0.1'); await once(b2, 'listening');
  const port = await new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });
  const base = 'http://127.0.0.1:' + port, secret = 'pw-test-secret';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: secret, ADMIN_EMAILS: 'boss@example.test',
      B2_KEY_ID: 'k', B2_APP_KEY: 's', B2_BUCKET: 'viora-private', B2_ENDPOINT: 'http://127.0.0.1:' + b2.address().port, B2_REGION: 'us-test-1' },
    stdio: 'ignore'
  });
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 100)); }
    assert.ok(ready, 'server starts');
    const post = (path, body, token) => call(base, path, { method: 'POST', body, token });
    const get = token => call(base, '/api/account/recovery-codes', { token });
    const first = (await post('/api/auth/signup', { email: 'a@example.test', password: 'first password', terms: true })).data.token;
    const other = (await post('/api/auth/login', { email: 'a@example.test', password: 'first password' })).data.token;

    const revoked = await post('/api/account/sessions/revoke-others', {}, first);
    assert.equal(revoked.status, 200);
    assert.equal((await get(other)).status, 401);
    assert.equal((await get(first)).status, 401);
    let token = revoked.data.token;
    assert.equal((await get(token)).status, 200);

    assert.equal((await post('/api/account/password', { currentPassword: 'wrong', newPassword: 'second password' }, token)).status, 403);
    const changed = await post('/api/account/password', { currentPassword: 'first password', newPassword: 'second password' }, token);
    assert.equal(changed.status, 200);
    assert.equal((await get(token)).status, 401);
    token = changed.data.token;

    const made = await post('/api/account/recovery-codes', { password: 'second password' }, token);
    assert.equal(made.data.codes.length, 10);
    const use = { email: 'a@example.test', code: made.data.codes[0], newPassword: 'third password' };
    assert.equal((await post('/api/auth/recover', use)).status, 200);
    assert.equal((await post('/api/auth/recover', use)).status, 401);
    assert.equal((await get(token)).status, 401);
    const back = await post('/api/auth/login', { email: 'a@example.test', password: 'third password' });
    assert.equal((await get(back.data.token)).data.remaining, 9);
    assert.equal((await post('/api/logout', {}, back.data.token)).status, 200);
    assert.equal((await get(back.data.token)).status, 401, 'logout revokes the signed token');
  } finally { child.kill(); b2.close(); }
});
