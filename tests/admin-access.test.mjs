import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAccess } from '../admin-access.js';

function setup(store = new Map()) {
  const events = [];
  const access = createAdminAccess({ b2Ready: () => true, getJson: async k => structuredClone(store.get(k) ?? null), putJson: async (k, v) => { store.set(k, structuredClone(v)); }, audit: async (actor, action, target, outcome, details) => { events.push({ actor, action, target, details }); } });
  return { access, events, store };
}

test('a new address is logged once, even across restarts and simultaneous requests', async () => {
  const { access, events, store } = setup();
  await Promise.all([access.seen('a@x.com', '1.2.3.4', 'Firefox'), access.seen('a@x.com', '1.2.3.4', 'Firefox')]);
  assert.deepEqual(events.map(e => [e.action, e.target]), [['admin_new_ip', '1.2.3.4']]);
  const restarted = setup(store);
  assert.equal((await restarted.access.seen('a@x.com', '1.2.3.4')).newIp, false);
  assert.equal((await restarted.access.seen('a@x.com', '5.6.7.8')).newIp, true);
});

test('location is logged at sign-in and once for a new address; a refusal is recorded too', async () => {
  const { access, events } = setup();
  assert.equal((await access.seen('a@x.com', '1.2.3.4')).askLocation, true);
  await access.checkin('a@x.com', '1.2.3.4', { status: 'denied' });
  assert.equal(events.at(-1).details.locationStatus, 'denied');
  assert.equal((await access.seen('a@x.com', '1.2.3.4')).askLocation, false);
  assert.equal((await access.checkin('a@x.com', '1.2.3.4', { status: 'denied' })).recorded, false);
  await access.checkin('a@x.com', '1.2.3.4', { signIn: true, location: { lat: 40.7, lon: -74, accuracy: 20 } });
  assert.equal(events.at(-1).action, 'admin_signin_location');
  assert.deepEqual(events.at(-1).details.location, { lat: 40.7, lon: -74, accuracy: 20 });
  await access.checkin('a@x.com', '1.2.3.4', { signIn: true, location: { lat: 999, lon: 0 }, status: 'shared' });
  assert.equal(events.at(-1).details.locationStatus, 'unavailable');
});

test('a storage read failure never wipes the known addresses', async () => {
  let broken = true; const writes = [];
  const access = createAdminAccess({ b2Ready: () => true, getJson: async () => { if (broken) throw new Error('down'); return { ips: [{ ip: '1.2.3.4' }] }; }, putJson: async (k, v) => writes.push(v), audit: async () => {} });
  await assert.rejects(access.seen('a@x.com', '1.2.3.4'));
  assert.equal(writes.length, 0);
  broken = false;
  assert.equal((await access.seen('a@x.com', '1.2.3.4')).newIp, false);
});
