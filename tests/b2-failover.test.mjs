import test from 'node:test';
import assert from 'node:assert/strict';
import { createFailover } from '../b2.js';

/** In-memory fake bucket that answers like the S3 API, with a switch to simulate an outage or a cap. */
function fakeBucket() {
  const objects = new Map();
  let failWith = 0;
  const respond = (status, body = '', type = 'application/octet-stream') => new Response(status === 204 || status === 404 ? null : body, { status, headers: { 'content-type': type } });
  const send = async (method, key, body, _q, contentType) => {
    if (failWith === -1) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (failWith) return respond(failWith, '<Error><Code>AccessDenied</Code></Error>');
    if (method === 'PUT') { objects.set(key, { body: Buffer.from(body), type: contentType }); return respond(200); }
    if (method === 'GET') { const o = objects.get(key); return o ? respond(200, o.body, o.type) : respond(404); }
    if (method === 'DELETE') { objects.delete(key); return respond(204); }
    return respond(400);
  };
  return { objects, send, fail: s => { failWith = s; } };
}

function setup(env = {}) {
  const p = fakeBucket(), s = fakeBucket();
  let clock = 1_000_000;
  const secondary = {
    missing: [], sameAsPrimary: () => false,
    raw: (...a) => s.send(...a),
    deleteMarker: async key => { s.objects.delete(key); },
    get: async key => { const o = s.objects.get(key); return o ? { body: o.body, contentType: o.type } : null; },
    list: async prefix => ({ keys: [...s.objects.keys()].filter(k => k.startsWith(prefix)), truncated: false, nextToken: '' })
  };
  const log = { error() {}, log() {} };
  const make = () => createFailover({ env, primarySend: (...a) => p.send(...a), secondary, log, now: () => clock });
  return { p, s, fo: make(), make, tick: ms => { clock += ms; } };
}
const text = async r => Buffer.from(await r.arrayBuffer()).toString();

test('normal writes go to the primary and are mirrored to the secondary', async () => {
  const { p, s, fo } = setup();
  const res = await fo.put('users/a.json', '{"v":1}', 'application/json');
  assert.equal(res.stored, 'both');
  assert.ok(p.objects.has('users/a.json'));
  assert.ok(s.objects.has('users/a.json'));
  const { response, from } = await fo.get('users/a.json');
  assert.equal(from, 'primary');
  assert.equal(await text(response), '{"v":1}');
});

test('when the primary hits a cap (403) or is down, reads come from the secondary', async () => {
  for (const failure of [403, 503, -1]) {
    const { p, fo } = setup();
    await fo.put('users/a.json', '{"v":1}', 'application/json');
    p.fail(failure);
    const { response, from } = await fo.get('users/a.json');
    assert.equal(from, 'secondary', 'failure ' + failure);
    assert.equal(await text(response), '{"v":1}');
    assert.equal(fo.status().activeForReads, 'secondary');
  }
});

test('signup during an outage is saved on the secondary, read back from it, then copied to the primary', async () => {
  const { p, s, fo, tick } = setup();
  p.fail(503);
  const res = await fo.put('users/new.json', '{"name":"new"}', 'application/json');
  assert.equal(res.stored, 'secondary');
  assert.equal(fo.status().waitingToCopyBackToPrimary, 1);
  assert.ok([...s.objects.keys()].some(k => k.startsWith('_viora-failover/pending/')), 'marker persisted');

  p.fail(0); tick(61_000); // primary is back and the down window has passed
  // Even though the primary answers, the newest copy is on the secondary, so it is read from there.
  assert.equal((await fo.get('users/new.json')).from, 'secondary');
  const out = await fo.resync();
  assert.equal(out.copiedToPrimary, 1);
  assert.equal(p.objects.get('users/new.json').body.toString(), '{"name":"new"}');
  assert.equal(fo.status().waitingToCopyBackToPrimary, 0);
  assert.ok(![...s.objects.keys()].some(k => k.startsWith('_viora-failover/pending/')), 'marker cleared');
  assert.equal((await fo.get('users/new.json')).from, 'primary');
});

test('an update made during an outage is not hidden by the stale primary copy', async () => {
  const { p, fo, tick } = setup();
  await fo.put('users/a.json', '{"v":1}', 'application/json');
  p.fail(503);
  await fo.put('users/a.json', '{"v":2}', 'application/json');
  p.fail(0); tick(61_000);
  assert.equal(await text((await fo.get('users/a.json')).response), '{"v":2}');
});

test('a restarted server remembers writes that still need copying back', async () => {
  const { p, fo, make, tick } = setup();
  p.fail(503);
  await fo.put('users/x.json', '{"x":1}', 'application/json');
  p.fail(0); tick(61_000);
  const fresh = make(); // same buckets, new process
  assert.equal((await fresh.get('users/x.json')).from, 'secondary');
  assert.equal((await fresh.resync()).copiedToPrimary, 1);
});

test('a write fails loudly when both accounts fail; nothing is reported as saved', async () => {
  const { p, s, fo } = setup();
  p.fail(503); s.fail(503);
  await assert.rejects(() => fo.put('users/a.json', '{}', 'application/json'), /both failed/);
});

test('a failed mirror copy is retried and does not break the primary write', async () => {
  const { s, fo } = setup();
  s.fail(503);
  const res = await fo.put('users/a.json', '{"v":1}', 'application/json');
  assert.equal(res.stored, 'primary');
  assert.equal(fo.status().waitingToCopyToSecondary, 1);
  s.fail(0);
  assert.equal((await fo.resync()).mirrored, 1);
  assert.ok(s.objects.has('users/a.json'));
});

test('backups and test files are never mirrored, and failover can be switched off', async () => {
  const { s, fo } = setup();
  await fo.put('backups/v1/data/x', 'b');
  await fo.put('_viora-storage-test/1-a.txt', 't');
  assert.equal(s.objects.size, 0);
  const off = setup({ B2_FAILOVER_ENABLED: 'false' });
  assert.equal(off.fo.isEnabled(), false);
  await off.fo.put('users/a.json', '{}');
  assert.equal(off.s.objects.size, 0);
  off.p.fail(503);
  assert.equal((await off.fo.get('users/a.json')).response.status, 503);
});

test('copying existing data only adds missing objects and never overwrites the secondary', async () => {
  const p = fakeBucket(), s = fakeBucket();
  p.objects.set('users/old.json', { body: Buffer.from('{"old":1}'), type: 'application/json' });
  p.objects.set('users/both.json', { body: Buffer.from('{"primary":1}'), type: 'application/json' });
  p.objects.set('backups/v1/data/x', { body: Buffer.from('b'), type: 'x' });
  s.objects.set('users/both.json', { body: Buffer.from('{"secondary":1}'), type: 'application/json' });
  const secondary = { missing: [], sameAsPrimary: () => false, raw: (m, ...a) => m === 'HEAD' ? s.send('GET', ...a) : s.send(m, ...a), deleteMarker: async () => {}, get: async () => null, list: async () => ({ keys: [], truncated: false }) };
  const fo = createFailover({ env: {}, primarySend: (...a) => p.send(...a), primaryList: async () => ({ keys: [...p.objects.keys()], truncated: false }), secondary, log: { error() {}, log() {} } });
  await fo.seedSecondary();
  for (let i = 0; i < 50 && fo.status().existingDataCopy.running; i++) await new Promise(r => setTimeout(r, 5));
  const report = fo.status().existingDataCopy;
  assert.equal(report.copied, 1);
  assert.equal(report.alreadyThere, 1);
  assert.equal(report.failed, 0);
  assert.equal(s.objects.get('users/old.json').body.toString(), '{"old":1}');
  assert.equal(s.objects.get('users/both.json').body.toString(), '{"secondary":1}', 'existing secondary copy untouched');
  assert.ok(!s.objects.has('backups/v1/data/x'));
});
