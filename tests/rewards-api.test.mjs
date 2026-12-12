/* End-to-end Rewards tests: the real server.js process, a fake Backblaze bucket and a fake NVIDIA provider.
   Covers earning through real AI answers, once-per-day, abuse attempts, streak state and the free-membership claim. */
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


import crypto from 'node:crypto';
const rewardObjectKey = email => 'rewards/' + crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex') + '.json';
const settle = ms => new Promise(r => setTimeout(r, ms));
const TZ = 'America/New_York';

test('rewards end to end through HTTP', { timeout: 90000 }, async (t) => {
  const s = await start();
  const rewards = token => s.call('/api/rewards?tz=' + encodeURIComponent(TZ), { token });
  const ask = (token, extra = {}) => s.ask(token, { tz: TZ, ...extra });
  try {
    const user = await s.signup('rita@example.test', 'Rita');
    const other = await s.signup('omar@example.test', 'Omar');
    const boss = await s.signup('boss@example.test', 'Boss');
    await s.call('/api/admin/credits/adjust', { method: 'POST', token: boss, body: { email: 'rita@example.test', action: 'grant', amount: 100, reason: 'rewards test budget' } });

    await t.test('1. signed-out callers get nothing and a new account starts at zero', async () => {
      assert.equal((await s.call('/api/rewards')).status, 401);
      assert.equal((await s.call('/api/rewards/claim', { method: 'POST', body: {} })).status, 401);
      const r = await rewards(user);
      assert.equal(r.status, 200);
      assert.deepEqual([r.data.points, r.data.streak, r.data.longestStreak, r.data.earnedToday, r.data.goal, r.data.canClaim], [0, 0, 0, false, 10000, false]);
    });

    await t.test('2. the browser cannot add points', async () => {
      for (const path of ['/api/rewards', '/api/rewards/ack', '/api/rewards/claim']) {
        const r = await s.call(path, { method: 'PUT', token: user, body: { points: 10000 } });
        assert.ok(r.status === 405 || r.status === 404, path + ' accepts no writes of that kind');
      }
      const forged = await s.call('/api/rewards/claim', { method: 'POST', token: user, body: { points: 10000, claim: true } });
      assert.equal(forged.status, 403); assert.equal(forged.data.code, 'not_enough_points');
      assert.equal((await rewards(user)).data.points, 0);
    });

    await t.test('3. a delivered AI answer earns 10 points, a notification and a streak of 1', async () => {
      assert.equal((await ask(user)).status, 200);
      let r; for (let i = 0; i < 20; i++) { r = await rewards(user); if (r.data.earnedToday) break; await settle(100); }
      assert.equal(r.data.points, 10); assert.equal(r.data.streak, 1); assert.equal(r.data.longestStreak, 1); assert.equal(r.data.earnedToday, true);
      assert.equal(r.data.notice.points, 10);
      const ack = await s.call('/api/rewards/ack', { method: 'POST', token: user, body: { tz: TZ } });
      assert.equal(ack.data.notice, null); assert.equal(ack.data.points, 10);
    });

    await t.test('4. more answers the same day earn nothing more, even in parallel', async () => {
      await Promise.all(Array.from({ length: 6 }, () => ask(user)));
      await settle(400);
      const r = await rewards(user);
      assert.equal(r.data.points, 15, 'only the three-question mission is added'); assert.equal(r.data.streak, 1); assert.equal(r.data.notice, null);
    });

    await t.test('4b. invite links pay a new sign-up, and only admins can manage points', async () => {
      const code = (await rewards(user)).data.referral.code;
      const made = await s.call('/api/auth/signup', { method: 'POST', body: { email: 'friend@example.test', password: 'a long test password', name: 'Friend', terms: true, ref: code } });
      assert.equal(made.status, 200);
      assert.equal((await rewards(made.data.token)).data.points, 20);
      assert.equal((await rewards(user)).data.points, 35);
      assert.equal((await s.call('/api/admin/rewards/user?email=friend@example.test', { token: user })).status === 200, false);
      const cut = await s.call('/api/admin/rewards/adjust', { method: 'POST', token: boss, body: { email: 'friend@example.test', amount: -5, reason: 'test' } });
      assert.equal(cut.status, 200); assert.equal(cut.data.rewards.points, 15);
      assert.equal((await s.call('/api/admin/rewards/config', { token: boss })).data.config.referralPoints, 20);
    });

    await t.test('5. points belong to one account only', async () => {
      assert.equal((await rewards(other)).data.points, 0);
    });

    await t.test('6. failed answers and background helper calls do not earn', async () => {
      const failer = await s.signup('fay@example.test', 'Fay');
      s.nv.state.mode = 'fail';
      assert.equal((await ask(failer)).status, 502);
      s.nv.state.mode = 'ok';
      await settle(400);
      assert.equal((await rewards(failer)).data.points, 0, 'an error is not "using Viora"');
      assert.equal((await ask(failer, { max_tokens: 40 })).status, 200);
      await settle(400);
      assert.equal((await rewards(failer)).data.points, 0, 'automatic title helpers do not count');
      assert.equal((await ask(failer)).status, 200);
      await settle(400);
      assert.equal((await rewards(failer)).data.points, 10);
    });

    await t.test('7. claiming is refused below 10,000 points', async () => {
      const r = await s.call('/api/rewards/claim', { method: 'POST', token: user, body: { tz: TZ } });
      assert.equal(r.status, 403); assert.equal(r.data.code, 'not_enough_points');
      const plan = await s.call('/api/account/plan', { token: user });
      assert.equal(plan.data.premium, false);
    });

    await t.test('8. at 10,000 points the free year is unlocked, activated in the real membership system, and only once', async () => {
      const email = 'rita@example.test';
      const stored = JSON.parse(s.b2.objects.get(rewardObjectKey(email)).toString());
      stored.points = 9990; s.b2.objects.set(rewardObjectKey(email), Buffer.from(JSON.stringify(stored)));
      assert.equal((await rewards(user)).data.canClaim, false);
      // 9,990 points and the day already earned: the 10,000th point can only come tomorrow, so seed the day before.
      stored.lastDay = '2000-01-01'; stored.streak = 4; stored.longestStreak = 4; s.b2.objects.set(rewardObjectKey(email), Buffer.from(JSON.stringify(stored)));
      assert.equal((await ask(user)).status, 200);
      let r; for (let i = 0; i < 20; i++) { r = await rewards(user); if (r.data.points >= 10000) break; await settle(100); }
      assert.equal(r.data.points, 10000); assert.equal(r.data.canClaim, true); assert.equal(r.data.remaining, 0);
      assert.equal(r.data.streak, 1, 'a long gap reset the streak'); assert.equal(r.data.longestStreak, 4);

      const before = await s.call('/api/account/plan', { token: user });
      assert.equal(before.data.premium, false);
      const claim = await s.call('/api/rewards/claim', { method: 'POST', token: user, body: { tz: TZ } });
      assert.equal(claim.status, 200); assert.equal(claim.data.ok, true); assert.equal(claim.data.rewards.claimed, true);
      const until = Date.parse(claim.data.plan.premiumUntil), months = (until - Date.now()) / (864e5 * 30.4);
      assert.equal(claim.data.plan.premium, true); assert.ok(months > 11.9 && months < 12.1, 'about 12 months: ' + months);

      const plan = await s.call('/api/account/plan', { token: user });
      assert.equal(plan.data.premium, true); assert.equal(plan.data.premiumUntil, claim.data.plan.premiumUntil);
      assert.equal((await s.balance(user)).unlimited, true, 'the existing credit system now treats the account as a member');

      const again = await Promise.all(Array.from({ length: 5 }, () => s.call('/api/rewards/claim', { method: 'POST', token: user, body: { tz: TZ } })));
      for (const a of again) { assert.equal(a.status, 409); assert.equal(a.data.code, 'already_claimed'); }
      assert.equal((await s.call('/api/account/plan', { token: user })).data.premiumUntil, claim.data.plan.premiumUntil, 'the membership was not extended again');
      const state = (await rewards(user)).data;
      assert.equal(state.claimed, true); assert.equal(state.canClaim, false);
    });

    await t.test('admins can add points; members and bad amounts are refused', async () => {
      const member = await s.signup('pia@example.test', 'Pia');
      const give = (token, amount, email = 'pia@example.test') => s.call('/api/admin/users/points', { method: 'POST', token, body: { email, amount } });
      assert.ok([401, 403].includes((await give(member, 500)).status));
      assert.equal((await give(boss, -1)).status, 400);
      assert.equal((await give(boss, 2.5)).status, 400);
      assert.equal((await give(boss, 500, 'nobody@example.test')).status, 404);
      const ok = await give(boss, 500);
      assert.equal(ok.status, 200); assert.equal(ok.data.points, 500);
      assert.equal((await s.call('/api/rewards?tz=UTC', { token: member })).data.points, 500);
    });

    await t.test('9. a claim stacks on top of time the member already has', async () => {
      const member = await s.signup('mia@example.test', 'Mia');
      const g = await s.call('/api/admin/users/premium', { method: 'POST', token: boss, body: { email: 'mia@example.test', premium: true, days: 100 } });
      assert.equal(g.status, 200);
      s.b2.objects.set(rewardObjectKey('mia@example.test'), Buffer.from(JSON.stringify({ version: 1, email: 'mia@example.test', points: 10000, lastDay: '2026-12-10', streak: 1, longestStreak: 1, daysEarned: 1000 })));
      const claim = await s.call('/api/rewards/claim', { method: 'POST', token: member, body: { tz: TZ } });
      assert.equal(claim.status, 200);
      const extra = (Date.parse(claim.data.plan.premiumUntil) - Date.parse(g.data.premiumUntil)) / 864e5;
      assert.ok(extra > 364 && extra < 367, 'a full year was added after the existing end date: ' + extra);
    });

    await t.test('10. rewards data is protected in the storage admin and removed with the account', async () => {
      const { STORAGE_CATEGORIES } = await import('../admin-storage.js');
      const cat = STORAGE_CATEGORIES.find(c => c.prefix === 'rewards/');
      assert.ok(cat && cat.deletable === false, 'bulk storage deletion can never wipe claim records');
      const gone = await s.signup('gone@example.test', 'Gone');
      assert.equal((await ask(gone)).status, 200);
      for (let i = 0; i < 20 && !s.b2.objects.has(rewardObjectKey('gone@example.test')); i++) await settle(100);
      assert.ok(s.b2.objects.has(rewardObjectKey('gone@example.test')), 'points were stored');
      const del = await s.call('/api/account/delete', { method: 'POST', token: gone, body: { confirmation: 'DELETE', email: 'gone@example.test' } });
      assert.equal(del.status, 200);
      assert.equal(s.b2.objects.has(rewardObjectKey('gone@example.test')), false, 'the rewards object was deleted with the account');
    });
  } finally { s.stop(); }
});
