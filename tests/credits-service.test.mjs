/* Unit tests for credits.js: the rolling window, spending, refunds, bonus credits, admin changes, idempotency and
   concurrency, against an in-memory store and a controllable clock. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCreditService, chatCost, defaultConfig, cleanConfig, validateConfigUpdate, creditKey, CREDIT_CONFIG_KEY, CreditError, DEFAULT_COSTS } from '../credits.js';

const H = 3600e3;
function setup({ env = {}, latency = 0 } = {}) {
  const store = new Map();
  let clock = Date.parse('2026-12-05T12:00:00Z');
  const delay = () => latency ? new Promise(r => setTimeout(r, Math.random() * latency)) : Promise.resolve();
  const getJson = async key => { await delay(); return store.has(key) ? JSON.parse(store.get(key)) : null; };
  const putJson = async (key, value) => { await delay(); store.set(key, JSON.stringify(value)); };
  const svc = createCreditService({ getJson, putJson, now: () => clock, env, log: { error() {} } });
  return { svc, store, advance: ms => { clock += ms; }, now: () => clock };
}
const EMAIL = 'ada@example.test';

test('1. a new account starts with the configured allowance and no running window', async () => {
  const { svc } = setup({ env: { CREDITS_DEFAULT_ALLOWANCE: '40' } });
  const s = await svc.status(EMAIL);
  assert.equal(s.enabled, true); assert.equal(s.unlimited, false);
  assert.equal(s.allowance, 40); assert.equal(s.remaining, 40); assert.equal(s.total, 40); assert.equal(s.used, 0);
  assert.equal(s.resetAt, null, 'the 5-hour window only starts with the first paid request');
});

test('2-3. each feature is priced from the server configuration, never from the request', () => {
  const c = defaultConfig({});
  assert.deepEqual(chatCost({ assistant: 'flash', messages: [] }, c).cost, DEFAULT_COSTS.flash);
  assert.equal(chatCost({ assistant: 'search', webEnabled: true, researchMode: 'quick' }, c).cost, DEFAULT_COSTS.search);
  assert.equal(chatCost({ assistant: 'search', webEnabled: true, researchMode: 'deep' }, c).cost, DEFAULT_COSTS.search + DEFAULT_COSTS.deepResearch);
  assert.equal(chatCost({ assistant: 'search', webEnabled: false, researchMode: 'deep' }, c).cost, DEFAULT_COSTS.search, 'deep research costs extra only when research can run');
  assert.equal(chatCost({ assistant: 'math', think: true }, c).cost, DEFAULT_COSTS.math + DEFAULT_COSTS.think);
  assert.equal(chatCost({ assistant: 'humanize' }, c).cost, DEFAULT_COSTS.humanize);
  assert.equal(chatCost({ assistant: 'flash', images: ['data:image/png;base64,AA'] }, c).cost, DEFAULT_COSTS.flash + DEFAULT_COSTS.attachments);
  assert.equal(chatCost({ assistant: 'flash', max_tokens: 48 }, c).cost, DEFAULT_COSTS.utility, 'chat titles are utility calls');
  assert.equal(chatCost({ assistant: 'flash', max_tokens: 48, think: true }, c).cost, DEFAULT_COSTS.flash + DEFAULT_COSTS.think, 'a short limit does not make an expensive request free');
  assert.equal(chatCost({ assistant: 'flash', cost: 0, credits: 9999 }, c).cost, DEFAULT_COSTS.flash, 'client-sent cost fields are ignored');
  const custom = cleanConfig({ costs: { flash: 7 } }, c);
  assert.equal(chatCost({ assistant: 'flash' }, custom).cost, 7, 'admins change prices in the configuration');
});

test('2. spending deducts the exact cost and starts a 5-hour window stored on the server', async () => {
  const { svc, now } = setup();
  const r = await svc.reserve(EMAIL, { feature: 'search', cost: 2, requestId: 'req-000001' });
  assert.equal(r.charged, true);
  const s = await svc.status(EMAIL);
  assert.equal(s.remaining, 48); assert.equal(s.used, 2); assert.equal(s.total, 50);
  assert.equal(Date.parse(s.resetAt), now() + 5 * H);
  assert.equal(s.recent[0].type, 'spend'); assert.equal(s.recent[0].amount, -2); assert.equal(s.recent[0].feature, 'search');
});

test('6-7. the window refills exactly at resetAt; reading the status again never moves it', async () => {
  const { svc, advance } = setup();
  await svc.reserve(EMAIL, { feature: 'flash', cost: 10 });
  const first = (await svc.status(EMAIL)).resetAt;
  advance(2 * H);
  for (let i = 0; i < 5; i++) assert.equal((await svc.status(EMAIL)).resetAt, first, 'refreshing does not restart the timer');
  await svc.reserve(EMAIL, { feature: 'flash', cost: 5 });
  assert.equal((await svc.status(EMAIL)).resetAt, first, 'later requests in the same window do not move it');
  advance(3 * H - 1);
  assert.equal((await svc.status(EMAIL)).remaining, 35, 'one millisecond before the reset nothing has refilled');
  advance(1);
  const after = await svc.status(EMAIL);
  assert.equal(after.remaining, 50); assert.equal(after.used, 0); assert.equal(after.resetAt, null);
  assert.equal(after.recent[0].type, 'window_reset');
});

test('out of credits: a request that costs more than the balance is refused and nothing is taken', async () => {
  const { svc } = setup({ env: { CREDITS_DEFAULT_ALLOWANCE: '3' } });
  await svc.reserve(EMAIL, { feature: 'search', cost: 2 });
  await assert.rejects(svc.reserve(EMAIL, { feature: 'search', cost: 2 }), e => e instanceof CreditError && e.status === 402 && e.code === 'out_of_credits' && e.extra.credits.remaining === 1);
  await svc.reserve(EMAIL, { feature: 'flash', cost: 1 });
  await assert.rejects(svc.reserve(EMAIL, { feature: 'flash', cost: 1 }), e => e.status === 402);
  assert.equal((await svc.status(EMAIL)).remaining, 0, 'the balance never goes negative');
});

test('12. simultaneous requests cannot spend the same credits', async () => {
  const { svc } = setup({ env: { CREDITS_DEFAULT_ALLOWANCE: '10' }, latency: 5 });
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => svc.reserve(EMAIL, { feature: 'flash', cost: 1, requestId: 'parallel-' + i })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 10, 'exactly the allowance is spent');
  assert.ok(results.filter(r => r.status === 'rejected').every(r => r.reason.status === 402));
  const s = await svc.status(EMAIL);
  assert.equal(s.remaining, 0); assert.equal(s.used, 10);
});

test('repeated requests with the same id are charged once', async () => {
  const { svc } = setup({ latency: 3 });
  const tries = await Promise.allSettled([1, 2, 3].map(() => svc.reserve(EMAIL, { feature: 'flash', cost: 1, requestId: 'same-request-1' })));
  assert.equal(tries.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(tries.filter(r => r.status === 'rejected').every(r => r.reason.code === 'duplicate_request' && r.reason.status === 409));
  assert.equal((await svc.status(EMAIL)).remaining, 49);
});

test('13. a failed request is refunded once; a refunded id may be retried and is charged again', async () => {
  const { svc } = setup();
  const r = await svc.reserve(EMAIL, { feature: 'math', cost: 2, requestId: 'retry-me-1' });
  await svc.refund(EMAIL, r);
  await svc.refund(EMAIL, r);
  let s = await svc.status(EMAIL);
  assert.equal(s.remaining, 50, 'refunding twice returns the credits only once');
  assert.equal(s.recent[0].type, 'refund');
  await svc.reserve(EMAIL, { feature: 'math', cost: 2, requestId: 'retry-me-1' });
  s = await svc.status(EMAIL);
  assert.equal(s.remaining, 48);
});

test('a refund after the window has already reset does not hand out extra allowance', async () => {
  const { svc, advance } = setup();
  const r = await svc.reserve(EMAIL, { feature: 'flash', cost: 5 });
  advance(5 * H + 1);
  await svc.refund(EMAIL, r);
  assert.equal((await svc.status(EMAIL)).remaining, 50, 'the allowance is already full; the refund is not added on top');
});

test('bonus credits: spent after the allowance, refunded to the bonus, untouched by a window reset', async () => {
  const { svc, advance } = setup({ env: { CREDITS_DEFAULT_ALLOWANCE: '5' } });
  await svc.adminChange(EMAIL, 'grant', { amount: 20, reason: 'Thanks for the bug report', actor: 'boss@example.test' });
  let s = await svc.status(EMAIL);
  assert.equal(s.remaining, 25); assert.equal(s.bonus, 20); assert.equal(s.total, 25);
  const r = await svc.reserve(EMAIL, { feature: 'search', cost: 7 });
  s = await svc.status(EMAIL);
  assert.equal(s.allowanceRemaining, 0); assert.equal(s.bonus, 18); assert.equal(s.remaining, 18); assert.equal(s.used, 7); assert.equal(s.total, 25, 'total stays stable inside the window');
  await svc.refund(EMAIL, r);
  s = await svc.status(EMAIL);
  assert.equal(s.bonus, 20); assert.equal(s.remaining, 25);
  await svc.reserve(EMAIL, { feature: 'search', cost: 8 });
  advance(5 * H);
  s = await svc.status(EMAIL);
  assert.equal(s.allowanceRemaining, 5, 'the allowance refills'); assert.equal(s.bonus, 17, 'spent bonus credits are not restored, unspent ones do not disappear');
});

test('9. admin grant, remove, allowance and reset follow their documented rules and record who did it', async () => {
  const { svc } = setup({ env: { CREDITS_DEFAULT_ALLOWANCE: '10' } });
  await svc.adminChange(EMAIL, 'grant', { amount: 5, actor: 'boss@example.test', reason: 'support' });
  let { after } = await svc.adminChange(EMAIL, 'remove', { amount: 8, actor: 'boss@example.test', reason: 'abuse' });
  assert.equal(after.bonus, 0, 'removal takes bonus credits first'); assert.equal(after.allowanceRemaining, 7);
  assert.ok(after.resetAt, 'removed allowance credits come back at a reset, so a window is started');
  ({ after } = await svc.adminChange(EMAIL, 'remove', { amount: 999, actor: 'boss@example.test' }));
  assert.equal(after.remaining, 0, 'removal never goes below zero');
  ({ after } = await svc.adminChange(EMAIL, 'allowance', { allowance: 100, actor: 'boss@example.test' }));
  assert.equal(after.allowance, 100); assert.equal(after.allowanceRemaining, 90, 'used credits still count against the new allowance');
  ({ after } = await svc.adminChange(EMAIL, 'reset', { actor: 'boss@example.test' }));
  assert.equal(after.remaining, 100); assert.equal(after.resetAt, null);
  ({ after } = await svc.adminChange(EMAIL, 'allowance', { allowance: null, actor: 'boss@example.test' }));
  assert.equal(after.allowance, 10, 'null returns the account to the default allowance');
  const full = await svc.status(EMAIL, { admin: true, includeLedger: 50 });
  const kinds = full.recent.map(e => e.type);
  for (const k of ['grant', 'remove', 'allowance', 'admin_reset']) assert.ok(kinds.includes(k), k + ' is in the ledger');
  assert.ok(full.recent.filter(e => e.type !== 'window_reset').every(e => e.actor === 'boss@example.test'), 'each admin entry names the admin');
  assert.equal(full.recent.find(e => e.type === 'remove' && e.reason === 'abuse').fromBonus, 5);
  const user = await svc.status(EMAIL);
  assert.ok(user.recent.every(e => !('actor' in e)), 'users do not see administrator emails');
  await assert.rejects(svc.adminChange(EMAIL, 'grant', { amount: 0 }), e => e.status === 400);
  await assert.rejects(svc.adminChange(EMAIL, 'grant', { amount: 1.5 }), e => e.status === 400);
  await assert.rejects(svc.adminChange(EMAIL, 'allowance', { allowance: -1 }), e => e.status === 400);
  await assert.rejects(svc.adminChange(EMAIL, 'explode', {}), e => e.status === 400);
});

test('reset with clearBonus also removes bonus credits; without it they are kept', async () => {
  const { svc } = setup();
  await svc.adminChange(EMAIL, 'grant', { amount: 9 });
  assert.equal((await svc.adminChange(EMAIL, 'reset', {})).after.bonus, 9);
  assert.equal((await svc.adminChange(EMAIL, 'reset', { clearBonus: true })).after.bonus, 0);
});

test('exempt accounts and a disabled system are never charged', async () => {
  const { svc } = setup();
  assert.equal((await svc.reserve(EMAIL, { feature: 'flash', cost: 1, exempt: true })).charged, false);
  await svc.saveConfig({ enabled: false }, 'boss@example.test');
  assert.equal((await svc.reserve(EMAIL, { feature: 'flash', cost: 1 })).charged, false);
  assert.equal((await svc.status(EMAIL)).unlimited, true);
});

test('configuration: validated strictly, stored on the server, and used for new requests', async () => {
  const { svc, store } = setup();
  assert.match(validateConfigUpdate({ costs: { flash: -1 } }), /flash/);
  assert.match(validateConfigUpdate({ costs: { teleport: 1 } }), /Unknown feature/);
  assert.match(validateConfigUpdate({ defaultAllowance: 'lots' }), /allowance/);
  assert.match(validateConfigUpdate({ windowHours: 0 }), /hours/);
  assert.equal(validateConfigUpdate({ costs: { flash: 3 }, defaultAllowance: 80 }), null);
  await assert.rejects(svc.saveConfig({ costs: { flash: 1001 } }, 'x'), e => e.status === 400);
  const { after } = await svc.saveConfig({ costs: { flash: 3 }, defaultAllowance: 80 }, 'boss@example.test');
  assert.equal(after.costs.flash, 3); assert.equal(after.costs.search, DEFAULT_COSTS.search, 'other costs are kept');
  assert.equal(JSON.parse(store.get(CREDIT_CONFIG_KEY)).updatedBy, 'boss@example.test');
  assert.equal((await svc.status(EMAIL)).allowance, 80);
});

test('11. state is keyed by account on the server, so every device reads the same balance', async () => {
  const { svc, store } = setup();
  await svc.reserve(EMAIL, { feature: 'flash', cost: 4 });
  await svc.reserve(' ADA@Example.test ', { feature: 'flash', cost: 1 });
  assert.ok(store.has(creditKey(EMAIL)));
  assert.equal(creditKey(EMAIL), creditKey('ADA@EXAMPLE.TEST'));
  const [a, b] = await Promise.all([svc.status(EMAIL), svc.status(EMAIL)]);
  assert.deepEqual([a.remaining, a.resetAt], [b.remaining, b.resetAt]);
});

test('the ledger and request memory stay bounded', async () => {
  const { svc, store } = setup({ env: { CREDITS_DEFAULT_ALLOWANCE: '100000' } });
  for (let i = 0; i < 600; i++) await svc.reserve(EMAIL, { feature: 'flash', cost: 1, requestId: 'bulk-' + String(i).padStart(4, '0') });
  const raw = JSON.parse(store.get(creditKey(EMAIL)));
  assert.equal(raw.ledger.length, 250); assert.ok(Object.keys(raw.requests).length <= 400);
  assert.equal((await svc.status(EMAIL)).used, 600, 'the balance stays exact when old ledger entries roll off');
});
