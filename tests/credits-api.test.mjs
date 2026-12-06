/* End-to-end credit tests: the real server.js process, a fake Backblaze bucket and a fake NVIDIA provider.
   Covers the HTTP layer: pricing, enforcement, refunds, idempotency, concurrency, admin routes and audit records. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

async function fakeB2() {
  const objects = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '', keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join('') + '</ListBucketResult>');
    }
    if (req.method === 'GET' && url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') || '', keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListVersionsResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Version><Key>${k}</Key><VersionId>v-${k}</VersionId><IsLatest>true</IsLatest></Version>`).join('') + '</ListVersionsResult>');
    }
    const key = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent).join('/');
    if (req.method === 'PUT') { const c = []; for await (const x of req) c.push(x); objects.set(key, Buffer.concat(c)); res.writeHead(200); return res.end(); }
    if (req.method === 'GET' || req.method === 'HEAD') { if (!objects.has(key)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(req.method === 'HEAD' ? undefined : objects.get(key)); }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    res.writeHead(405); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, objects, port: server.address().port };
}

/** A fake NVIDIA chat endpoint. mode: 'ok' streams a short answer, 'fail' answers HTTP 500, 'slow' waits before answering. */
async function fakeNvidia() {
  const state = { mode: 'ok', calls: 0, delayMs: 0 };
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    state.calls++;
    if (state.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":"boom"}'); }
    if (state.delayMs) await new Promise(r => setTimeout(r, state.delayMs));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hello from the test model. ' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'All good.' }, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, state, port: server.address().port };
}
const freePort = () => new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });

async function start(extra = {}) {
  const b2 = await fakeB2(), nv = await fakeNvidia(), port = await freePort(), base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', process.env.CREDIT_TEST_DEBUG ? 'inherit' : 'ignore', 'pipe'],
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: 'credit-test-secret', ADMIN_EMAILS: 'boss@example.test',
      NVIDIA_API_KEY: 'nvapi-test', NVIDIA_API_URL: 'http://127.0.0.1:' + nv.port, B2_KEY_ID: 'k', B2_APP_KEY: 's', B2_BUCKET: 'viora-private', B2_ENDPOINT: 'http://127.0.0.1:' + b2.port, B2_REGION: 'us-test-1',
      B2_FAILOVER_ENABLED: 'false', B2_SECONDARY_ENABLED: 'false', GROQ_API_KEY: '', BRAVE_SEARCH_API_KEY: '', CREDITS_DEFAULT_ALLOWANCE: '6', ...extra }
  });
  child.stderr.on('data', d => { if (process.env.CREDIT_TEST_DEBUG) process.stderr.write(d); });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let data = {}; try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
  const signup = async (email, name = 'Test') => (await call('/api/auth/signup', { method: 'POST', body: { email, password: 'S3cret-pass phrase', name, terms: true } })).data.token;
  const login = async email => (await call('/api/auth/login', { method: 'POST', body: { email, password: 'S3cret-pass phrase' } })).data.token;
  let n = 0;
  const ask = (token, extraBody = {}) => call('/api/chat', { method: 'POST', token, body: { assistant: 'flash', messages: [{ role: 'user', content: 'distinct question number ' + (++n) + ' ' + Math.random() }], ...extraBody } });
  const balance = async token => (await call('/api/credits', { token })).data;
  return { base, b2, nv, call, signup, login, ask, balance, stop: () => { child.kill(); b2.server.close(); nv.server.close(); } };
}

test('credit system end to end through HTTP', { timeout: 90000 }, async (t) => {
  const s = await start();
  try {
    const user = await s.signup('walker@example.test', 'Walker Smith');
    const boss = await s.signup('boss@example.test', 'Boss');

    await t.test('1. a new user receives the configured starting allowance', async () => {
      const b = await s.balance(user);
      assert.equal(b.enabled, true); assert.equal(b.unlimited, false);
      assert.equal(b.remaining, 6); assert.equal(b.total, 6); assert.equal(b.used, 0); assert.equal(b.resetAt, null);
      assert.ok(Array.isArray(b.catalog) && b.catalog.some(f => f.id === 'search'), 'the cost catalog is published for the UI');
      assert.equal((await s.call('/api/credits')).status, 401, 'signed-out callers get nothing');
    });

    await t.test('2/4. an answer deducts the configured cost, and the response carries the new balance', async () => {
      const r = await s.ask(user);
      assert.equal(r.status, 200); assert.match(r.text, /All good/);
      const header = JSON.parse(r.headers.get('x-viora-credits'));
      assert.equal(header.remaining, 5); assert.equal(header.cost, 1); assert.equal(header.feature, 'flash');
      assert.match(r.headers.get('access-control-expose-headers') || '', /X-Viora-Credits/i, 'the browser is allowed to read the header');
      const b = await s.balance(user);
      assert.equal(b.remaining, 5); assert.equal(b.used, 1);
      assert.ok(Date.parse(b.resetAt) - Date.now() > 4.9 * 3600e3, 'a 5-hour window started on the server');
      assert.equal(b.recent[0].type, 'spend'); assert.equal(b.recent[0].feature, 'flash');
    });

    await t.test('3. different features charge their configured amounts', async () => {
      await s.call('/api/admin/credits/adjust', { method: 'POST', token: boss, body: { email: 'walker@example.test', action: 'grant', amount: 20, reason: 'test budget' } });
      const before = (await s.balance(user)).remaining;
      assert.equal((await s.ask(user, { assistant: 'math' })).status, 200);
      assert.equal((await s.balance(user)).remaining, before - 2, 'Code & Math costs 2');
      assert.equal((await s.ask(user, { assistant: 'search', webEnabled: false, researchMode: 'deep' })).status, 200);
      assert.equal((await s.balance(user)).remaining, before - 4, 'Pro Search without research costs 2 (deep add-on needs research)');
      assert.equal((await s.ask(user, { assistant: 'math', think: true })).status, 200);
      assert.equal((await s.balance(user)).remaining, before - 7, 'Think mode adds 1');
      assert.equal((await s.ask(user, { max_tokens: 40 })).status, 200);
      assert.equal((await s.balance(user)).remaining, before - 7, 'chat-title calls are free utility calls');
      await s.call('/api/admin/credits/config', { method: 'POST', token: boss, body: { costs: { flash: 3 } } });
      assert.equal((await s.ask(user)).status, 200);
      assert.equal((await s.balance(user)).remaining, before - 10, 'a cost changed by an admin applies to the next request');
      await s.call('/api/admin/credits/config', { method: 'POST', token: boss, body: { costs: { flash: 1 } } });
    });

    await t.test('8. direct API calls cannot bypass pricing, balances or admin routes', async () => {
      const before = (await s.balance(user)).remaining;
      assert.equal((await s.ask(user, { cost: 0, credits: 9999, creditCost: 0 })).status, 200);
      assert.equal((await s.balance(user)).remaining, before - 1, 'cost and balance fields in the body are ignored');
      assert.equal((await s.call('/api/credits', { method: 'POST', token: user, body: { remaining: 1000, resetAt: null } })).status, 405, 'the status route is read-only');
      for (const [path, body] of [['/api/admin/credits/adjust', { email: 'walker@example.test', action: 'grant', amount: 100 }], ['/api/admin/credits/config', { costs: { flash: 0 } }], ['/api/admin/users/credits', { email: 'walker@example.test', delta: 100 }]]) {
        assert.equal((await s.call(path, { method: 'POST', token: user, body })).status, 403, path + ' refuses ordinary users');
        assert.equal((await s.call(path, { method: 'POST', body })).status, 401, path + ' refuses signed-out callers');
      }
      assert.equal((await s.call('/api/admin/credits/users', { token: user })).status, 403);
      assert.equal((await s.balance(user)).remaining, before - 1, 'nothing above changed the balance');
    });

    await t.test('13. failed AI requests are refunded; bad requests are not charged', async () => {
      const before = (await s.balance(user)).remaining;
      s.nv.state.mode = 'fail';
      const r = await s.ask(user);
      assert.equal(r.status, 502);
      s.nv.state.mode = 'ok';
      await new Promise(r => setTimeout(r, 150));
      const b = await s.balance(user);
      assert.equal(b.remaining, before, 'the credits came back');
      assert.equal(b.recent[0].type, 'refund');
      assert.equal((await s.call('/api/chat', { method: 'POST', token: user, body: { assistant: 'flash', messages: [] } })).status, 400);
      assert.equal((await s.call('/api/chat', { method: 'POST', token: user, body: { assistant: 'nope', messages: [{ role: 'user', content: 'x' }] } })).status, 400);
      assert.equal((await s.balance(user)).remaining, before, 'invalid requests are rejected before anything is charged');
    });

    await t.test('voice replies that fail are refunded; voice output is priced per reply, not per piece', async () => {
      const before = (await s.balance(user)).remaining;
      const r = await s.call('/api/speak', { method: 'POST', token: user, body: { text: 'Hello there', replyId: 'reply-abc-123' } });
      assert.notEqual(r.status, 200, 'speech is not configured in this test, so it fails');
      await new Promise(r => setTimeout(r, 150));
      const b = await s.balance(user);
      assert.equal(b.remaining, before, 'the failed spoken reply was not charged');
      assert.ok(b.recent.some(e => e.type === 'spend' && e.feature === 'voiceOutput') && b.recent.some(e => e.type === 'refund' && e.feature === 'voiceOutput'), 'it was charged up front and refunded');
    });

    await t.test('13. a request the user cancels before any answer arrives is refunded', async () => {
      const before = (await s.balance(user)).remaining;
      s.nv.state.delayMs = 2500;
      const ctl = new AbortController();
      const pending = fetch(s.base + '/api/chat', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + user }, body: JSON.stringify({ assistant: 'flash', messages: [{ role: 'user', content: 'cancel me please ' + Math.random() }] }) }).catch(e => e);
      await new Promise(r => setTimeout(r, 400));
      assert.equal((await s.balance(user)).remaining, before - 1, 'charged while the answer is being prepared');
      ctl.abort(); await pending;
      await new Promise(r => setTimeout(r, 300));
      s.nv.state.delayMs = 0;
      assert.equal((await s.balance(user)).remaining, before, 'returned after the cancel');
    });

    await t.test('repeated requests with the same id are charged once', async () => {
      const before = (await s.balance(user)).remaining;
      const body = { creditRequestId: 'msg-repeat-0001' };
      const first = await s.ask(user, body), again = await s.ask(user, body);
      assert.equal(first.status, 200); assert.equal(again.status, 409); assert.equal(again.data.code, 'duplicate_request');
      assert.equal((await s.balance(user)).remaining, before - 1);
    });

    await t.test('11. two devices (two sessions) see the same balance and reset time', async () => {
      const phone = await s.login('walker@example.test');
      assert.ok(phone);
      const [a, b] = await Promise.all([s.balance(user), s.balance(phone)]);
      assert.equal(a.remaining, b.remaining); assert.equal(a.resetAt, b.resetAt);
      await s.ask(phone);
      assert.equal((await s.balance(user)).remaining, a.remaining - 1, 'spending on one device shows on the other');
    });

    await t.test('7. reading the balance and signing in again never restart the timer', async () => {
      const first = (await s.balance(user)).resetAt;
      for (let i = 0; i < 3; i++) assert.equal((await s.balance(user)).resetAt, first);
      const again = await s.login('walker@example.test');
      assert.equal((await s.balance(again)).resetAt, first);
    });

    await t.test('12. simultaneous requests cannot overspend; out of credits is refused before any model call', async () => {
      const racer = await s.signup('racer@example.test', 'Racer');
      const calls = s.nv.state.calls;
      s.nv.state.delayMs = 150;
      const results = await Promise.all(Array.from({ length: 12 }, () => s.ask(racer)));
      s.nv.state.delayMs = 0;
      assert.equal(results.filter(r => r.status === 200).length, 6, 'exactly the 6-credit allowance was spent');
      const refused = results.filter(r => r.status === 402);
      assert.equal(refused.length, 6); assert.equal(refused[0].data.code, 'out_of_credits'); assert.equal(refused[0].data.credits.remaining, 0);
      assert.equal(s.nv.state.calls - calls, 6, 'refused requests never reached the AI provider');
      const b = await s.balance(racer);
      assert.equal(b.remaining, 0); assert.equal(b.used, 6);
    });

    await t.test('9/10. admins grant, remove, set allowance and reset; every change is audited with actor and reason', async () => {
      const adjust = body => s.call('/api/admin/credits/adjust', { method: 'POST', token: boss, body: { email: 'racer@example.test', ...body } });
      let r = await adjust({ action: 'grant', amount: 10, reason: 'Support ticket 42' });
      assert.equal(r.status, 200); assert.equal(r.data.credits.remaining, 10); assert.equal(r.data.credits.bonus, 10);
      r = await adjust({ action: 'remove', amount: 4, reason: 'Correction' });
      assert.equal(r.data.credits.remaining, 6);
      r = await adjust({ action: 'allowance', allowance: 20 });
      assert.equal(r.data.credits.allowance, 20); assert.equal(r.data.credits.remaining, 20, '14 allowance left (20 - 6 used) + 6 bonus');
      r = await adjust({ action: 'reset' });
      assert.equal(r.data.credits.remaining, 26); assert.equal(r.data.credits.resetAt, null);
      for (const body of [{ action: 'grant', amount: 0 }, { action: 'grant', amount: -5 }, { action: 'grant', amount: 2.5 }, { action: 'allowance', allowance: -1 }, { action: 'fly' }]) assert.equal((await adjust(body)).status, 400, JSON.stringify(body));
      assert.equal((await s.call('/api/admin/credits/adjust', { method: 'POST', token: boss, body: { email: 'ghost@example.test', action: 'grant', amount: 1 } })).status, 404);

      const detail = await s.call('/api/admin/credits/user?email=racer@example.test', { token: boss });
      assert.equal(detail.status, 200);
      const grant = detail.data.credits.recent.find(e => e.type === 'grant');
      assert.equal(grant.actor, 'boss@example.test'); assert.equal(grant.reason, 'Support ticket 42');

      const audit = await s.call('/api/admin/credits/audit?email=racer@example.test', { token: boss });
      const actions = audit.data.events.map(e => e.action);
      for (const a of ['credits_grant', 'credits_remove', 'credits_allowance', 'credits_reset']) assert.ok(actions.includes(a), a + ' is in the audit log');
      assert.ok(audit.data.events.every(e => e.actor === 'boss@example.test' && e.target === 'racer@example.test'));
      assert.ok([...s.b2.objects.keys()].some(k => /^admin\/audit\/\d+_credits_/.test(k)), 'audit records are separate immutable objects');
      const racerToken = await s.login('racer@example.test');
      assert.ok((await s.balance(racerToken)).recent.every(e => !('actor' in e)), 'users do not see administrator identities');
    });

    await t.test('admin search, filters and pagination', async () => {
      let r = await s.call('/api/admin/credits/users?q=walker', { token: boss });
      assert.equal(r.status, 200); assert.deepEqual(r.data.users.map(u => u.email), ['walker@example.test']);
      assert.equal(typeof r.data.users[0].credits.remaining, 'number');
      r = await s.call('/api/admin/credits/users?q=Racer', { token: boss });
      assert.equal(r.data.users[0].email, 'racer@example.test', 'search matches names');
      const id = r.data.users[0].accountId;
      if (id) assert.equal((await s.call('/api/admin/credits/users?q=' + encodeURIComponent(id), { token: boss })).data.users[0].email, 'racer@example.test', 'search matches account ids');
      r = await s.call('/api/admin/credits/users?pageSize=5&page=1', { token: boss });
      assert.equal(r.data.total, 3); assert.equal(r.data.pages, 1);
      r = await s.call('/api/admin/credits/users?filter=bonus', { token: boss });
      assert.ok(r.data.users.every(u => u.credits.bonus > 0) && r.data.users.length >= 1);
      r = await s.call('/api/admin/credits/users?filter=custom', { token: boss });
      assert.deepEqual(r.data.users.map(u => u.email), ['racer@example.test']);
    });

    await t.test('admins are exempt by default and the system can be switched off by an admin', async () => {
      const b = await s.balance(boss);
      assert.equal(b.unlimited, true);
      const calls = s.nv.state.calls;
      assert.equal((await s.ask(boss)).status, 200);
      assert.equal(s.nv.state.calls - calls, 1);
      const cfg = await s.call('/api/admin/credits/config', { token: boss });
      assert.equal(cfg.data.config.windowHours, 5);
      assert.equal((await s.call('/api/admin/credits/config', { method: 'POST', token: boss, body: { windowHours: 0 } })).status, 400);
    });

    await t.test('deleting an account removes its credit record', async () => {
      const temp = await s.signup('temp@example.test');
      await s.ask(temp);
      const has = () => [...s.b2.objects.keys()].some(k => /^credits\/[a-f0-9]{64}\.json$/.test(k) && JSON.parse(s.b2.objects.get(k)).email === 'temp@example.test');
      assert.ok(has());
      const del = await s.call('/api/account/delete', { method: 'POST', token: temp, body: { confirmation: 'DELETE', email: 'temp@example.test' } });
      assert.equal(del.status, 200);
      assert.ok(!has());
    });
  } finally { s.stop(); }
});
