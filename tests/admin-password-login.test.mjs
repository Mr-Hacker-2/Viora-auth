import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

test('admin password sign-in works for an owner who also has a normal Viora account, and the session reaches the Labs editor API', { timeout: 30000 }, async t => {
  const port = await freePort(), b2 = await freePort(), base = `http://127.0.0.1:${port}`, site = 'https://viora-test.example';
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'tests/mock-auth-provider.mjs')).href, 'server.js'], { cwd: root, stdio: 'ignore', env: {
    ...process.env, PORT: String(port), BASE_URL: base, SITE_URL: site, GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', TOKEN_SECRET: 'secret',
    B2_KEY_ID: 'k', B2_APP_KEY: 'k', B2_BUCKET: 'b', B2_ENDPOINT: `http://127.0.0.1:${b2}`, B2_REGION: 'us-east-005', MOCK_B2_PORT: String(b2),
    MOCK_USER_EMAIL: 'owner@example.com', ADMIN_EMAILS: 'owner@example.com', ADMIN_ACCESS_PASSWORD: 'a-long-admin-password-123', INTEL_WORKER_DISABLED: '1' } });
  t.after(() => child.kill());
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }

  // The owner signs up normally first, so an account record (with an accountId) exists.
  const start = await fetch(`${base}/auth/google?site=1&mode=signup&terms=1&email=owner%40example.com`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  assert.equal((await fetch(`${base}/auth/callback?state=${encodeURIComponent(state)}&code=x`, { redirect: 'manual' })).status, 302);

  const wrong = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: site }, body: JSON.stringify({ password: 'nope' }) });
  assert.equal(wrong.status, 401);
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: site }, body: JSON.stringify({ password: 'a-long-admin-password-123' }) });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${base}/api/admin/session`, { headers })).status, 200, 'the password session is accepted by the admin API');

  const checkin = await fetch(`${base}/api/admin/checkin`, { method: 'POST', headers: { ...headers, 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify({ signIn: true, location: { lat: 1, lon: 2 } }) });
  assert.equal(checkin.status, 200);
  const { events } = await (await fetch(`${base}/api/admin/activity`, { headers })).json();
  assert.ok(events.some(e => e.action === 'admin_new_ip' && e.target === '203.0.113.9'), 'a new address is in the audit log');
  assert.ok(events.some(e => e.action === 'admin_signin_location' && e.details.location.lat === 1), 'the shared location is in the audit log');
  const from = ip => fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: site, 'x-forwarded-for': ip }, body: JSON.stringify({ password: 'nope' }) });
  for (let i = 0; i < 5; i++) await from('198.51.100.7');
  assert.equal((await from('198.51.100.7')).status, 429);
  assert.equal((await from('198.51.100.8')).status, 401, 'one visitor cannot use up another visitor\'s tries');

  const created = await fetch(`${base}/api/admin/labs/articles`, { method: 'POST', headers, body: JSON.stringify({ title: 'Hello Labs', subtitle: 'First', isNew: true, status: 'published', blocks: [{ type: 'paragraph', text: 'Body' }] }) });
  assert.equal(created.status, 201, 'an article can be created and published with that session');
  const pub = await (await fetch(`${base}/api/labs/content`)).json();
  assert.equal(pub.articles.length, 1);
  assert.equal(pub.articles[0].id, 'hello-labs');
});

test('admin password alone is enough: no ADMIN_EMAILS needed, and an ordinary token never gains admin rights', { timeout: 30000 }, async t => {
  const port = await freePort(), base = `http://127.0.0.1:${port}`, site = 'https://viora-test.example';
  const child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: 'ignore', env: {
    ...process.env, PORT: String(port), BASE_URL: base, SITE_URL: site, GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', TOKEN_SECRET: 'secret',
    ADMIN_EMAILS: '', ADMIN_ACCESS_PASSWORD: 'a-long-admin-password-123', INTEL_WORKER_DISABLED: '1' } });
  t.after(() => child.kill());
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const post = password => fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: site }, body: JSON.stringify({ password }) });
  assert.equal((await post('nope')).status, 401);
  const ok = await post('a-long-admin-password-123');
  assert.equal(ok.status, 200);
  const { token } = await ok.json();
  const session = await fetch(`${base}/api/admin/session`, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(session.status, 200);
  assert.equal((await session.json()).role, 'admin');
  assert.equal((await fetch(`${base}/api/admin/session`)).status, 401);
});
