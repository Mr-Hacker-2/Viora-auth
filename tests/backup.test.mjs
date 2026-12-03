import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackupService, readSnapshot } from '../backup.js';
import { createBackupClient } from '../b2.js';
import { restore } from '../scripts/restore-backup.mjs';

const quiet = { log() {}, error() {} };
/* An in-memory bucket. It has no delete method, like the real backup client. */
function bucket(initial = {}, faults = {}) {
  const files = new Map(Object.entries(initial).map(([key, value]) => [key, { body: Buffer.from(value), contentType: 'application/json' }]));
  const puts = [];
  const boom = op => { if (faults[op]) throw new Error(`B2 ${op.toUpperCase()} ${faults[op]}`); };
  return {
    files, puts, faults, missing: [], sharesAccountWith: () => false,
    async get(key) { boom('get'); const found = files.get(key); if (!found) return null; return { ...found, body: faults.corrupt && key.includes('/data/') ? Buffer.from('bad') : found.body }; },
    async put(key, body, contentType) { boom('put'); puts.push(key); files.set(key, { body: Buffer.from(body), contentType }); },
    async list(prefix = '', token = '', max = 1000) {
      boom('list');
      const all = [...files.keys()].filter(key => key.startsWith(prefix)).sort(), from = Number(token || 0), size = Math.min(max, 2);
      return { keys: all.slice(from, from + size), truncated: all.length > from + size, nextToken: String(from + size) };
    }
  };
}
const live = { 'users/a.json': '{"a":1}', 'planner/a.json': '{"t":[]}', 'labs/media/x': 'img' };
const ON = { BACKUP_ENABLED: 'true', B2_SECONDARY_ENABLED: 'true' };
const service = (primary, secondary, env = ON) => createBackupService({ env, clients: { primary, secondary }, log: quiet });
const manifests = store => [...store.files.keys()].filter(key => key.startsWith('backups/v1/manifests/'));

test('nothing happens unless backups are switched on', async () => {
  const primary = bucket(live), secondary = bucket();
  await assert.rejects(service(primary, secondary, {}).run(), /backups_disabled/);
  assert.equal(primary.puts.length + secondary.puts.length, 0);
});

test('the secondary stays untouched until it is explicitly enabled', async () => {
  const primary = bucket(live), secondary = bucket();
  const report = await service(primary, secondary, { BACKUP_ENABLED: 'true' }).run();
  assert.equal(report.outcome, 'ok');
  assert.equal(report.destinations[1].reason, 'disabled');
  assert.equal(secondary.puts.length, 0);
});

test('both destinations get verified copies, and live objects are never rewritten', async () => {
  const primary = bucket(live), secondary = bucket(), api = service(primary, secondary);
  assert.equal((await api.run()).outcome, 'ok');
  await api.run();
  assert.equal(manifests(primary).length, 2);
  assert.equal(manifests(secondary).length, 2);
  assert.ok(primary.puts.every(key => key.startsWith('backups/')));
  assert.equal(new Set(primary.puts).size, primary.puts.length, 'no key written twice');
  assert.deepEqual((await readSnapshot(secondary)).files, 3, 'backups are not backed up again');
});

for (const broken of ['primary', 'secondary']) test(`a failing ${broken} destination does not stop the other`, async () => {
  const stores = { primary: bucket(live), secondary: bucket() };
  const put = stores[broken].put;
  stores[broken].put = async () => { throw new Error('B2 PUT 403'); };
  const report = await service(stores.primary, stores.secondary).run();
  stores[broken].put = put;
  const other = broken === 'primary' ? 'secondary' : 'primary';
  assert.equal(report.outcome, 'partial');
  assert.equal(report.destinations.find(row => row.id === broken).reason, 'access_denied_or_cap_reached');
  assert.equal(manifests(stores[broken]).length, 0);
  assert.equal((await readSnapshot(stores[other])).ok, true);
});

test('a copy that does not read back identically is never marked complete', async () => {
  const secondary = bucket({}, { corrupt: true });
  const report = await service(bucket(live), secondary).run();
  assert.equal(report.destinations[1].reason, 'verification_mismatch');
  assert.equal(manifests(secondary).length, 0);
});

test('an unreadable or empty source produces no manifest anywhere', async () => {
  for (const primary of [bucket({}), bucket(live)]) {
    if (primary.files.size) primary.get = async key => { if (key === 'users/a.json') throw new Error('B2 GET 503'); return null; };
    const secondary = bucket();
    assert.equal((await service(primary, secondary).run()).outcome, 'failed');
    assert.equal(manifests(secondary).length, 0);
  }
});

test('the restore test detects damage, and restore writes the files locally', async t => {
  const primary = bucket(live), secondary = bucket(), api = service(primary, secondary);
  await api.run();
  assert.equal((await api.verify('secondary')).ok, true);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'viora-restore-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const writes = secondary.puts.length;
  assert.equal((await restore(secondary, dir)).checked, 3);
  assert.equal(await fs.readFile(path.join(dir, 'users/a.json'), 'utf8'), live['users/a.json']);
  await assert.rejects(restore(secondary, dir), /empty/);
  assert.equal(secondary.puts.length, writes);
  const key = [...secondary.files.keys()].find(item => item.endsWith('users/a.json'));
  secondary.files.delete(key);
  const result = await api.verify('secondary');
  assert.equal(result.ok, false);
  assert.equal(result.damaged, 1);
});

test('scheduled runs wait for the interval', async () => {
  const api = service(bucket(live), bucket(), { ...ON, BACKUP_INTERVAL_HOURS: '24' });
  assert.equal((await api.runIfDue()).outcome, 'ok');
  assert.equal(await api.runIfDue(), null);
});

test('status, logs and errors never contain credentials, bucket names or endpoints', async t => {
  const env = {
    ...ON, B2_KEY_ID: 'PRIMARYKEYID', B2_APP_KEY: 'PRIMARYSECRET', B2_BUCKET: 'primary-bucket-name', B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
    B2_SECONDARY_KEY_ID: 'SECONDKEYID', B2_SECONDARY_APP_KEY: 'SECONDSECRET', B2_SECONDARY_BUCKET: 'second-bucket-name', B2_SECONDARY_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com'
  };
  const lines = [], previous = { fetch: globalThis.fetch, error: console.error };
  // each account quotes its own key ID and bucket back in the error, as Backblaze can
  globalThis.fetch = async url => new Response('<Error><Code>InvalidAccessKeyId</Code><Message>' + (String(url).includes('eu-central') ? 'Key SECONDKEYID bad for second-bucket-name' : 'Key PRIMARYKEYID bad for primary-bucket-name') + '</Message></Error>', { status: 403 });
  console.error = (...args) => lines.push(args.join(' '));
  t.after(() => { globalThis.fetch = previous.fetch; console.error = previous.error; });
  const api = createBackupService({ env, log: { log: line => lines.push(line), error: line => lines.push(line) } });
  const report = await api.run(), status = await api.status();
  assert.equal(report.outcome, 'failed');
  assert.equal(status.destinations[1].state, 'unreachable');
  const output = JSON.stringify([report, status]) + lines.join('\n');
  for (const secret of ['PRIMARYSECRET', 'SECONDSECRET', 'backblazeb2.com', 'primary-bucket-name', 'second-bucket-name']) assert.ok(!output.includes(secret), secret);
  for (const id of ['PRIMARYKEYID', 'SECONDKEYID']) assert.ok(!output.includes(id), id);
  assert.ok(lines.some(line => line.includes('[redacted]')));
});

test('missing variables are named, and the same bucket twice is refused', async () => {
  const env = { ...ON, B2_KEY_ID: 'k', B2_APP_KEY: 's', B2_BUCKET: 'b', B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com' };
  let status = await createBackupService({ env: { ...env, BACKUP_ENABLED: '' }, clients: { primary: bucket() }, log: quiet }).status();
  assert.deepEqual(status.destinations[1].missing, ['B2_SECONDARY_KEY_ID', 'B2_SECONDARY_APP_KEY', 'B2_SECONDARY_BUCKET', 'B2_SECONDARY_ENDPOINT']);
  const same = { ...env, B2_SECONDARY_KEY_ID: 'other', B2_SECONDARY_APP_KEY: 's', B2_SECONDARY_BUCKET: 'b', B2_SECONDARY_ENDPOINT: env.B2_ENDPOINT };
  assert.equal(createBackupClient('B2_SECONDARY_', same).sharesAccountWith(createBackupClient('B2_', same)), true);
});
