/* Character shop tests: server-side prices, one-time charges, ownership and equipping. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRewardsService, rewardKey } from '../rewards.js';
import { createCustomizeService, customizeKey, CATALOG, CustomizeError } from '../customize.js';

const E = 'shopper@example.test';

function setup(points = 0) {
  const store = new Map();
  const now = () => Date.parse('2026-12-11T10:00:00Z');
  const rewards = createRewardsService({
    getJson: async key => (store.has(key) ? JSON.parse(store.get(key)) : null),
    putJson: async (key, value) => { store.set(key, JSON.stringify(value)); },
    grantMembership: async () => ({ until: null }), now
  });
  const svc = createCustomizeService({ getJson: async key => (store.has(key) ? JSON.parse(store.get(key)) : null), putJson: async (key, value) => { store.set(key, JSON.stringify(value)); }, rewards, now });
  if (points) store.set(rewardKey(E), JSON.stringify({ version: 1, email: E, points }));
  return { svc, store, points: () => JSON.parse(store.get(rewardKey(E))).points, owned: kind => JSON.parse(store.get(customizeKey(E))).owned[kind] };
}

test('every catalog item is unique and priced correctly', () => {
  const all = [...CATALOG.characters, ...CATALOG.accessories, ...CATALOG.themes];
  assert.equal(new Set(all.map(item => item.id)).size, all.length, 'item ids are unique');
  for (const item of all) {
    assert.ok(item.name && item.rarity && item.description, item.id + ' has display copy');
    assert.ok(['Common', 'Rare', 'Epic', 'Legendary'].includes(item.rarity), item.id + ' has a real rarity');
    assert.ok(Number.isInteger(item.price) && item.price >= 0, item.id + ' has a whole price');
  }
  assert.equal(CATALOG.characters.find(c => c.id === 'nova').price, 0, 'the default character is free');
  assert.deepEqual([...new Set(CATALOG.characters.map(c => c.category))].sort(), ['cute', 'fantasy', 'future', 'legendary', 'robots', 'scifi']);
  assert.equal(CATALOG.characters.filter(c => c.rarity === 'Legendary').length >= 4, true, 'there are legendary characters');
  assert.ok(CATALOG.accessories.some(a => a.slot === 'back'), 'back gear is sold');
  assert.ok(CATALOG.accessories.some(a => a.slot === 'shoes'), 'shoes are sold');
  assert.ok(CATALOG.accessories.some(a => a.id === 'armor'), 'armor is sold');
});

test('a new account owns Nova, has no theme, and reads the live balance', async () => {
  const c = setup(75);
  const v = await c.svc.status(E);
  assert.equal(v.points, 75);
  assert.deepEqual(v.owned.characters, ['nova']);
  assert.deepEqual(v.owned.accessories, []);
  assert.deepEqual(v.owned.themes, []);
  assert.equal(v.equipped.character, 'nova');
  assert.equal(v.equipped.theme, null);
  assert.equal(c.store.size, 1, 'reading only wrote nothing new');
});

test('a purchase deducts the real price once and unlocks the item', async () => {
  const c = setup(200);
  const v = await c.svc.buy(E, 'pulse');
  assert.equal(v.points, 80);
  assert.equal(c.points(), 80, 'rewards balance is the source of truth');
  assert.ok(v.owned.characters.includes('pulse'));
  assert.equal((await c.svc.status(E)).owned.characters.includes('pulse'), true, 'ownership is stored');
});

test('buying an owned item is refused before any points move', async () => {
  const c = setup(200);
  await c.svc.buy(E, 'pulse');
  await assert.rejects(() => c.svc.buy(E, 'pulse'), error => error instanceof CustomizeError && error.status === 409 && error.code === 'already_owned');
  assert.equal(c.points(), 80, 'the second buy did not charge');
  assert.equal(c.owned('characters').filter(id => id === 'pulse').length, 1);
});

test('parallel buys of one item charge exactly once', async () => {
  const c = setup(300);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => c.svc.buy(E, 'orbit')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'already_owned').length, 7);
  assert.equal(c.points(), 0);
  assert.equal(c.owned('characters').filter(id => id === 'orbit').length, 1);
});

test('a browser cannot buy with too few points, or invent an item', async () => {
  const c = setup(100);
  await assert.rejects(() => c.svc.buy(E, 'orbitrings'), error => error.status === 402 && error.code === 'not_enough_points');
  assert.equal(c.points(), 100);
  assert.equal(c.store.has(customizeKey(E)), false, 'nothing was unlocked');
  await assert.rejects(() => c.svc.buy(E, 'not-a-real-item'), error => error.status === 404);
  await assert.rejects(() => c.svc.buy(E, 'nova'), error => error.status === 400);
});

test('only owned items can be equipped, and accessories can be removed', async () => {
  const c = setup(500);
  await assert.rejects(() => c.svc.equip(E, { kind: 'character', itemId: 'pulse' }), error => error.status === 403);
  await c.svc.buy(E, 'pulse');
  let v = await c.svc.equip(E, { kind: 'character', itemId: 'pulse' });
  assert.equal(v.equipped.character, 'pulse');
  assert.equal((await c.svc.status(E)).equipped.character, 'pulse', 'equip is saved');

  await c.svc.buy(E, 'cap');
  v = await c.svc.equip(E, { kind: 'accessory', itemId: 'cap' });
  assert.equal(v.equipped.accessories.hat, 'cap');
  v = await c.svc.equip(E, { kind: 'accessory', itemId: null, slot: 'hat' });
  assert.equal(v.equipped.accessories.hat, undefined);
  await assert.rejects(() => c.svc.equip(E, { kind: 'accessory', itemId: null, slot: 'nope' }), error => error.status === 400);

  await c.svc.buy(E, 'cyberpunk');
  v = await c.svc.equip(E, { kind: 'theme', itemId: 'cyberpunk' });
  assert.equal(v.equipped.theme, 'cyberpunk');
  v = await c.svc.equip(E, { kind: 'theme', itemId: null });
  assert.equal(v.equipped.theme, null, 'the free classic theme can be restored');
});

test('a theme cannot be applied before it is bought, and a bad kind is refused', async () => {
  const c = setup(200);
  await assert.rejects(() => c.svc.equip(E, { kind: 'theme', itemId: 'auroratheme' }), error => error.status === 403);
  await assert.rejects(() => c.svc.equip(E, { kind: 'hat', itemId: 'cap' }), error => error.status === 400);
  await assert.rejects(() => c.svc.equip(E, { kind: 'character', itemId: 'missing' }), error => error.status === 404);
});

test('stored collections are repaired: unknown ids and wrong kinds disappear', async () => {
  const c = setup(0);
  c.store.set(customizeKey(E), JSON.stringify({
    owned: { characters: ['pulse', 'ghost', 'cap'], accessories: ['cap', 'pulse', 'bad'], themes: ['auroratheme', 'cap'] },
    equipped: { character: 'ghost', theme: 'cap', accessories: { hat: 'cap', glasses: 'cap', mask: 'nope' } }
  }));
  const v = await c.svc.status(E);
  assert.deepEqual(v.owned.characters.sort(), ['nova', 'pulse']);
  assert.deepEqual(v.owned.accessories, ['cap']);
  assert.deepEqual(v.owned.themes, ['auroratheme']);
  assert.equal(v.equipped.character, 'nova', 'an unknown equipped character falls back to Nova');
  assert.equal(v.equipped.theme, null, 'an unowned theme falls back to classic');
  assert.deepEqual(v.equipped.accessories, { hat: 'cap' }, 'only the matching owned slot is kept');
});

test('the API only accepts an item id, never a price or a balance', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /\/api\/customize\/buy/, 'buy route exists');
  assert.match(server, /\/api\/customize\/equip/, 'equip route exists');
  const block = server.slice(server.indexOf("u.pathname === '/api/customize'"), server.indexOf('// The sign-up questions'));
  assert.doesNotMatch(block, /body\.(price|points|balance|rarity)/, 'the request body cannot set price, points, balance or rarity');
  assert.match(block, /customize\.buy\(email, itemId\)/, 'the service decides the price');
});
