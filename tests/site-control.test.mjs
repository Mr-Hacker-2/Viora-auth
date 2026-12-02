import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cleanConfig, publicNotices, cleanFeedback, isLive, createSiteControl } from '../site-control.js';

test('cleanConfig bounds, sanitizes and drops unknown fields', () => {
  const c = cleanConfig({
    evil: 1,
    announcements: [
      { id: 'abcd1234', message: '  Hello\n\n world  ', kind: 'nope', linkUrl: 'javascript:alert(1)', startsAt: 'garbage', extra: 'x' },
      { message: '' }, null, 'str',
      { id: 'abcd1234', message: 'Duplicate id', kind: 'critical', linkUrl: 'https://viora.example/page', endsAt: '2030-01-01T00:00:00Z', dismissible: false, active: false }
    ],
    maintenance: { on: true, message: '   ' }
  });
  assert.equal(c.announcements.length, 2);
  assert.equal(c.announcements[0].message, 'Hello world');
  assert.equal(c.announcements[0].kind, 'info');
  assert.equal(c.announcements[0].linkUrl, '');
  assert.equal(c.announcements[0].startsAt, '');
  assert.equal(c.announcements[0].extra, undefined);
  assert.notEqual(c.announcements[1].id, c.announcements[0].id);
  assert.equal(c.announcements[1].linkUrl, 'https://viora.example/page');
  assert.equal(c.announcements[1].dismissible, false);
  assert.equal(c.announcements[1].active, false);
  assert.equal(c.maintenance.on, false, 'maintenance cannot be on without a message');
  assert.equal(cleanConfig({ announcements: Array.from({ length: 50 }, (_, i) => ({ message: 'm' + i })) }).announcements.length, 20);
  assert.deepEqual(cleanConfig(null).announcements, []);
});

test('publicNotices shows only live announcements and hides schedules', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const config = { maintenance: { on: true, message: 'Back soon' }, announcements: [
    { id: 'live', message: 'A', kind: 'info', active: true },
    { id: 'off', message: 'B', active: false },
    { id: 'later', message: 'C', startsAt: '2026-12-03T00:00:00Z' },
    { id: 'over', message: 'D', endsAt: '2026-12-01T00:00:00Z' },
    { id: 'window', message: 'E', startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-09T00:00:00Z' }
  ] };
  const out = publicNotices(config, now);
  assert.deepEqual(out.announcements.map(a => a.id), ['live', 'window']);
  assert.equal(out.maintenance.on, true);
  assert.ok(!('startsAt' in out.announcements[1]) && !('active' in out.announcements[1]));
  assert.equal(isLive({ active: true }, now), true);
  assert.deepEqual(publicNotices(null).announcements, []);
});

test('cleanFeedback validates and keeps only the page origin and path', () => {
  assert.match(cleanFeedback({ message: 'short' }).error, /at least a sentence/);
  const { item } = cleanFeedback({ kind: 'bug', message: '  The button does nothing when I tap it  ', page: 'https://viora.example/help?token=secret#x' }, new Date('2026-12-02T10:00:00Z'));
  assert.equal(item.kind, 'bug');
  assert.equal(item.page, 'https://viora.example/help');
  assert.equal(item.status, 'new');
  assert.match(item.id, /^20261202100000-[a-f0-9]{12}$/);
  assert.equal(cleanFeedback({ kind: 'weird', message: 'A long enough message here' }).item.kind, 'idea');
  assert.equal(cleanFeedback({ message: 'A long enough message here', page: 'javascript:alert(1)' }).item.page, '');
});

async function setup(t, { ready = true } = {}) {
  const store = new Map(), audits = [];
  let clock = Date.parse('2026-12-02T12:00:00Z');
  const cors = () => ({ 'Access-Control-Allow-Origin': '*' });
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', ...cors() }); res.end(JSON.stringify(obj)); };
  const readBody = req => new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } }); });
  const sc = createSiteControl({
    b2Ready: () => ready, cors, json, readBody, now: () => clock,
    getJson: async k => store.has(k) ? JSON.parse(store.get(k)) : null,
    putJson: async (k, v) => { store.set(k, JSON.stringify(v)); },
    deleteObject: async k => { store.delete(k); },
    listKeys: async prefix => ({ keys: [...store.keys()].filter(k => k.startsWith(prefix)), truncated: false, nextToken: '' }),
    audit: async (...a) => { audits.push(a); return true; }
  });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (await sc.handlePublic(req, res, u, { ip: req.headers['x-test-ip'] || '1.1.1.1' })) return;
    if (await sc.handleAdmin(req, res, u, 'admin@example.com')) return;
    json(res, 404, { error: 'nope' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => { const r = await fetch(base + path, body === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  return { call, store, audits, tick: ms => { clock += ms; } };
}

test('admin saves announcements and visitors see only what is live', async t => {
  const { call, store, audits, tick } = await setup(t);
  assert.deepEqual((await call('/api/site/notices')).data, { maintenance: { on: false, message: '' }, announcements: [] });
  const saved = await call('/api/admin/site', { announcements: [{ message: 'New feature is out', kind: 'success' }, { message: 'Later', startsAt: '2026-12-03T00:00:00Z' }], maintenance: { on: true, message: 'Short break at noon' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.config.announcements.length, 2);
  assert.ok(store.has('site/config.json'));
  assert.equal(audits.at(-1)[1], 'site_settings_saved');
  const seen = (await call('/api/site/notices')).data;
  assert.deepEqual(seen.announcements.map(a => a.message), ['New feature is out']);
  assert.equal(seen.maintenance.message, 'Short break at noon');
  tick(24 * 3600e3 + 60e3);
  const later = (await call('/api/site/notices')).data;
  assert.equal(later.announcements.length, 2, 'a scheduled announcement goes live on time');
  assert.equal((await call('/api/admin/site')).data.config.announcements.length, 2);
});

test('feedback: anonymous submit, honeypot, rate limit, then admin review, update and delete', async t => {
  const { call, store, audits } = await setup(t);
  assert.equal((await call('/api/feedback', { kind: 'bug', message: 'x' })).status, 400);
  const ok = await call('/api/feedback', { kind: 'bug', message: 'The send button does not respond on my phone', page: 'https://viora.example/help?x=1' });
  assert.equal(ok.status, 200);
  const bot = await call('/api/feedback', { kind: 'idea', message: 'Buy cheap watches online now please', website: 'http://spam' });
  assert.equal(bot.status, 200);
  assert.equal([...store.keys()].filter(k => k.startsWith('feedback/')).length, 1, 'honeypot submissions are not stored');
  const stored = JSON.parse([...store.values()].find(v => v.includes('send button')));
  assert.deepEqual(Object.keys(stored).sort(), ['createdAt', 'id', 'kind', 'message', 'note', 'page', 'status']);
  for (let i = 0; i < 6; i++) await call('/api/feedback', { message: 'Another valid message number ' + i }, { 'x-test-ip': '9.9.9.9' });
  assert.equal((await call('/api/feedback', { message: 'One message too many for this address' }, { 'x-test-ip': '9.9.9.9' })).status, 429);

  const list = (await call('/api/admin/feedback')).data;
  assert.equal(list.feedback.length, 7);
  assert.equal(list.counts.new, 7);
  const target = list.feedback.find(f => f.kind === 'bug');
  const upd = await call('/api/admin/feedback/update', { id: target.id, status: 'resolved', note: 'Fixed in 1.2' });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.item.status, 'resolved');
  assert.equal((await call('/api/admin/feedback/update', { id: target.id, status: 'bogus' })).status, 400);
  assert.equal((await call('/api/admin/feedback/update', { id: '../../users/x', status: 'new' })).status, 400);
  assert.equal((await call('/api/admin/feedback/delete', { id: target.id })).status, 200);
  assert.equal((await call('/api/admin/feedback/delete', { id: target.id })).status, 404);
  assert.deepEqual(audits.map(a => a[1]).filter(a => a.startsWith('feedback')), ['feedback_updated', 'feedback_deleted']);
});

test('without storage, banners are empty, feedback says so, and admin routes explain', async t => {
  const { call } = await setup(t, { ready: false });
  assert.deepEqual((await call('/api/site/notices')).data.announcements, []);
  assert.equal((await call('/api/feedback', { message: 'A perfectly fine message here' })).status, 503);
  assert.equal((await call('/api/admin/site')).status, 503);
  assert.equal((await call('/api/admin/feedback')).status, 503);
});
