/* Rewards service tests with a controllable clock and an in-memory store: daily points, streaks,
   local calendar days, abuse attempts, the 10,000-point claim and crash recovery. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRewardsService, rewardKey, dayIn, dayNumber, addMonths, validTimeZone, DAILY_POINTS, GOAL_POINTS, RewardError } from '../rewards.js';

function setup({ start = '2026-12-10T15:00:00Z', failGrantOnce = false } = {}) {
  const store = new Map(); let t = Date.parse(start); const grants = []; let failNext = failGrantOnce;
  const svc = createRewardsService({
    getJson: async k => (store.has(k) ? JSON.parse(store.get(k)) : null),
    putJson: async (k, v) => { store.set(k, JSON.stringify(v)); },
    grantMembership: async (email, { claimId, months }) => {
      if (failNext) { failNext = false; throw new Error('storage down'); }
      if (!grants.find(g => g.claimId === claimId)) grants.push({ email, claimId, months });
      return { until: new Date(addMonths(t, months)).toISOString() };
    },
    now: () => t
  });
  return { svc, store, grants, at: iso => { t = Date.parse(iso); }, plus: ms => { t += ms; }, raw: email => JSON.parse(store.get(rewardKey(email))) };
}
const E = 'a@example.test', NY = 'America/New_York';
const seed = (ctx, patch) => ctx.store.set(rewardKey(E), JSON.stringify({ version: 1, email: E, points: 0, streak: 0, longestStreak: 0, daysEarned: 0, lastDay: null, ...patch }));

test('helpers: local day, day numbers, months, time zones', () => {
  assert.equal(dayIn(NY, Date.parse('2026-12-10T03:30:00Z')), '2026-12-09', '10:30 pm the evening before in New York');
  assert.equal(dayIn('Asia/Tokyo', Date.parse('2026-12-10T20:00:00Z')), '2026-12-11');
  assert.equal(dayNumber('2026-03-09') - dayNumber('2026-03-08'), 1, 'DST change days are still one day apart');
  assert.equal(new Date(addMonths(Date.parse('2026-01-31T00:00:00Z'), 1)).toISOString(), '2026-02-28T00:00:00.000Z');
  assert.equal(new Date(addMonths(Date.parse('2026-12-10T12:00:00Z'), 12)).toISOString(), '2027-12-10T12:00:00.000Z');
  assert.equal(new Date(addMonths(Date.parse('2028-02-29T00:00:00Z'), 12)).toISOString(), '2029-02-28T00:00:00.000Z');
  assert.ok(validTimeZone(NY)); assert.ok(!validTimeZone('Not/AZone')); assert.ok(!validTimeZone('../../etc')); assert.ok(!validTimeZone(5));
});

test('a new account starts at zero', async () => {
  const c = setup(); const v = await c.svc.status(E, { tz: NY });
  assert.equal(v.points, 0); assert.equal(v.streak, 0); assert.equal(v.longestStreak, 0); assert.equal(v.earnedToday, false);
  assert.equal(v.remaining, GOAL_POINTS); assert.equal(v.canClaim, false); assert.equal(v.claimed, false);
  assert.equal(v.referral.count, 0); assert.equal(c.raw(E).points, 0, 'the first read only saves the invite code');
  const writes = JSON.stringify([...c.store]);
  await c.svc.status(E, { tz: NY });
  assert.equal(JSON.stringify([...c.store]), writes, 'reading again never writes');
});

test('using Viora earns 10 points once per local day, however often it is used', async () => {
  const c = setup();
  const first = await c.svc.recordActivity(E, { tz: NY });
  assert.equal(first.awarded, true); assert.equal(first.points, DAILY_POINTS); assert.equal(first.streak, 1); assert.equal(first.earnedToday, true);
  assert.equal(first.notice.points, 10);
  for (let i = 0; i < 25; i++) assert.equal((await c.svc.recordActivity(E, { tz: NY })).awarded, false);
  const all = await Promise.all(Array.from({ length: 20 }, () => c.svc.recordActivity(E, { tz: NY })));
  assert.equal(all.filter(r => r.awarded).length, 0, 'parallel requests cannot double-earn');
  assert.equal((await c.svc.status(E, { tz: NY })).points, 10);
});

test('parallel first requests earn exactly once', async () => {
  const c = setup();
  const all = await Promise.all(Array.from({ length: 30 }, () => c.svc.recordActivity(E, { tz: NY })));
  assert.equal(all.filter(r => r.awarded).length, 1);
  assert.equal(c.raw(E).points, 10); assert.equal(c.raw(E).daysEarned, 1);
});

test('the next local day earns again and the fire streak grows', async () => {
  const c = setup({ start: '2026-12-10T15:00:00Z' });
  await c.svc.recordActivity(E, { tz: NY });
  c.at('2026-12-11T15:00:00Z'); const d2 = await c.svc.recordActivity(E, { tz: NY });
  c.at('2026-12-12T15:00:00Z'); const d3 = await c.svc.recordActivity(E, { tz: NY });
  assert.deepEqual([d2.awarded, d2.streak, d3.awarded, d3.streak, d3.points, d3.longestStreak], [true, 2, true, 3, 30, 3]);
});

test('the day changes at local midnight, not UTC midnight', async () => {
  const c = setup({ start: '2026-12-10T23:30:00-05:00' }); // 11:30 pm in New York, already 04:30 UTC on the 11th
  assert.equal((await c.svc.recordActivity(E, { tz: NY })).awarded, true);
  c.at('2026-12-11T00:10:00-05:00'); // 40 minutes later: next local day
  const next = await c.svc.recordActivity(E, { tz: NY });
  assert.equal(next.awarded, true); assert.equal(next.streak, 2);
  c.at('2026-12-11T23:59:00-05:00');
  assert.equal((await c.svc.recordActivity(E, { tz: NY })).awarded, false, 'same local day');
});

test('missing a full day resets the streak, the longest streak is kept', async () => {
  const c = setup({ start: '2026-12-10T15:00:00Z' });
  for (const d of ['10', '11', '12', '13']) { c.at(`2026-12-${d}T15:00:00Z`); await c.svc.recordActivity(E, { tz: NY }); }
  c.at('2026-12-14T15:00:00Z'); // today not played yet: streak still alive and at risk
  let v = await c.svc.status(E, { tz: NY });
  assert.equal(v.streak, 4); assert.equal(v.streakAtRisk, true); assert.equal(v.earnedToday, false);
  c.at('2026-12-15T15:00:00Z'); // 14th was missed entirely
  v = await c.svc.status(E, { tz: NY });
  assert.equal(v.streak, 0, 'shown as 0 as soon as a full day was missed'); assert.equal(v.longestStreak, 4);
  const back = await c.svc.recordActivity(E, { tz: NY });
  assert.equal(back.streak, 1); assert.equal(back.longestStreak, 4); assert.equal(back.points, 50, 'points are never lost');
});

test('streaks survive daylight-saving changes', async () => {
  const c = setup({ start: '2026-03-07T20:00:00Z' });
  for (const d of ['2026-03-07T20:00:00Z', '2026-03-08T20:00:00Z', '2026-03-09T20:00:00Z']) { c.at(d); await c.svc.recordActivity(E, { tz: NY }); }
  assert.equal(c.raw(E).streak, 3);
});

test('moving the clock back or switching time zone cannot farm extra days', async () => {
  const c = setup({ start: '2026-12-10T15:00:00Z' });
  await c.svc.recordActivity(E, { tz: NY }); // 10th
  const ahead = await c.svc.recordActivity(E, { tz: 'Pacific/Kiritimati' }); // already the 11th there (UTC+14)
  assert.equal(ahead.awarded, true, 'at most one day of lead can be gained');
  for (const tz of ['Pacific/Kiritimati', NY, 'Pacific/Pago_Pago', 'UTC', 'Asia/Tokyo', 'Europe/London']) {
    assert.equal((await c.svc.recordActivity(E, { tz })).awarded, false, 'no further points from hopping zones: ' + tz);
  }
  assert.equal(c.raw(E).points, 20);
});

test('invalid time zones and junk are ignored safely', async () => {
  const c = setup();
  const r = await c.svc.recordActivity(E, { tz: '../../x' });
  assert.equal(r.awarded, true); assert.equal(r.tz, 'UTC');
  assert.equal((await c.svc.status(E, { tz: 'nope' })).tz, 'UTC');
});

test('accounts are isolated', async () => {
  const c = setup();
  await c.svc.recordActivity('one@example.test', { tz: NY }); await c.svc.recordActivity('one@example.test', { tz: NY });
  assert.equal((await c.svc.status('two@example.test', { tz: NY })).points, 0);
  assert.equal((await c.svc.status('one@example.test', { tz: NY })).points, 10);
});

test('the notice is cleared by acknowledging and acknowledging changes no points', async () => {
  const c = setup(); await c.svc.recordActivity(E, { tz: NY });
  assert.ok((await c.svc.status(E, { tz: NY })).notice);
  const v = await c.svc.acknowledge(E, { tz: NY });
  assert.equal(v.notice, null); assert.equal(v.points, 10);
});

test('progress, points left and the unlock at exactly 10,000', async () => {
  const c = setup({ start: '2026-12-10T15:00:00Z' });
  seed(c, { points: 9980, streak: 5, longestStreak: 9, lastDay: '2026-12-09', daysEarned: 998, tz: NY, once: ['streak7'] });
  let v = await c.svc.status(E, { tz: NY });
  assert.equal(v.remaining, 20); assert.equal(v.canClaim, false); assert.ok(Math.abs(v.progress - 0.998) < 1e-9);
  await assert.rejects(c.svc.claim(E, { tz: NY }), e => e instanceof RewardError && e.status === 403 && e.code === 'not_enough_points');
  v = await c.svc.recordActivity(E, { tz: NY }); // 9990
  assert.equal(v.canClaim, false);
  c.at('2026-12-11T15:00:00Z'); v = await c.svc.recordActivity(E, { tz: NY }); // 10000
  assert.equal(v.points, 10000); assert.equal(v.canClaim, true); assert.equal(v.remaining, 0); assert.equal(v.notice.unlockedGoal, true);
  assert.equal(c.grants.length, 0, 'unlocking does not grant anything by itself');
});

test('claiming gives 12 months once and cannot be repeated', async () => {
  const c = setup(); seed(c, { points: 10000, streak: 3, longestStreak: 9, lastDay: '2026-12-10', daysEarned: 1000, tz: NY });
  const v = await c.svc.claim(E, { tz: NY });
  assert.equal(v.claimed, true); assert.equal(v.canClaim, false); assert.equal(v.claim.status, 'completed');
  assert.equal(c.grants.length, 1); assert.equal(c.grants[0].months, 12);
  assert.equal(v.claim.until, '2027-12-10T15:00:00.000Z');
  for (let i = 0; i < 3; i++) await assert.rejects(c.svc.claim(E, { tz: NY }), e => e.status === 409 && e.code === 'already_claimed');
  const parallel = await Promise.allSettled(Array.from({ length: 10 }, () => c.svc.claim(E, { tz: NY })));
  assert.equal(parallel.filter(r => r.status === 'fulfilled').length, 0);
  assert.equal(c.grants.length, 1);
});

test('simultaneous claims grant exactly one membership', async () => {
  const c = setup(); seed(c, { points: 10500, lastDay: '2026-12-10', tz: NY });
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => c.svc.claim(E, { tz: NY })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(c.grants.length, 1);
});

test('a claim interrupted before the membership was saved is repaired, not duplicated', async () => {
  const c = setup({ failGrantOnce: true }); seed(c, { points: 10000, lastDay: '2026-12-10', tz: NY });
  await assert.rejects(c.svc.claim(E, { tz: NY }), /storage down/);
  let v = await c.svc.status(E, { tz: NY });
  assert.equal(v.claimed, false); assert.equal(v.claimPending, true); assert.equal(v.canClaim, true, 'the user can simply press the button again');
  const claimId = c.raw(E).claim.id;
  v = await c.svc.claim(E, { tz: NY });
  assert.equal(v.claimed, true); assert.equal(c.raw(E).claim.id, claimId, 'the same claim id is reused'); assert.equal(c.grants.length, 1);
});

test('points keep counting after the claim but the reward stays single', async () => {
  const c = setup({ start: '2026-12-10T15:00:00Z' }); seed(c, { points: 10000, lastDay: '2026-12-10', streak: 1, tz: NY });
  await c.svc.claim(E, { tz: NY });
  c.at('2026-12-11T15:00:00Z');
  const v = await c.svc.recordActivity(E, { tz: NY });
  assert.equal(v.points, 10010); assert.equal(v.claimed, true); assert.equal(v.canClaim, false);
});

test('a corrupted state object is cleaned instead of crashing', async () => {
  const c = setup(); c.store.set(rewardKey(E), JSON.stringify({ points: -5, streak: 'x', lastDay: 'yesterday', claim: 'yes', history: 'no', tz: 7 }));
  const v = await c.svc.status(E, { tz: NY });
  assert.equal(v.points, 0); assert.equal(v.streak, 0); assert.equal(v.claimed, false);
});

test('an admin grant adds points without earning a day or starting a streak', async () => {
  const store = new Map();
  const rewards = createRewardsService({ getJson: async k => store.get(k) ?? null, putJson: async (k, v) => store.set(k, structuredClone(v)) });
  assert.equal(await rewards.grant('mia@example.test', 250), 250);
  assert.equal(await rewards.grant('mia@example.test', 50), 300);
  await assert.rejects(rewards.grant('mia@example.test', -5), /positive whole number/);
  const view = await rewards.status('mia@example.test', { tz: 'UTC' });
  assert.deepEqual([view.points, view.streak, view.daysEarned], [300, 0, 0]);
});

test('daily missions pay once a day from events the server saw, and reset the next day', async () => {
  const c = setup();
  for (let i = 0; i < 5; i++) await c.svc.recordActivity(E, { tz: NY, event: 'chat' });
  let v = await c.svc.status(E, { tz: NY });
  assert.equal(v.points, DAILY_POINTS + 5, 'the three-question mission pays once');
  await c.svc.recordEvent(E, 'community', { tz: NY }); await c.svc.recordEvent(E, 'community', { tz: NY });
  v = await c.svc.status(E, { tz: NY });
  assert.equal(v.points, DAILY_POINTS + 10); assert.equal(v.missions.find(m => m.id === 'community').done, true);
  c.plus(864e5);
  v = await c.svc.status(E, { tz: NY });
  assert.deepEqual(v.missions.filter(m => m.kind === 'daily').map(m => [m.done, m.progress]), [[false, 0], [false, 0], [false, 0]]);
});

test('an invite link pays both people once, never yourself, and stops at the cap', async () => {
  const c = setup();
  const { referral } = await c.svc.status(E, { tz: NY });
  assert.equal((await c.svc.applyReferral(E, referral.code)).applied, false, 'no self-referral');
  assert.equal((await c.svc.applyReferral('b@example.test', 'ffffffffff')).applied, false, 'unknown code');
  assert.equal((await c.svc.applyReferral('b@example.test', referral.code)).applied, true);
  assert.equal((await c.svc.applyReferral('b@example.test', referral.code)).applied, false, 'only once per friend');
  assert.equal(c.raw('b@example.test').points, 20); assert.equal(c.raw(E).points, 20);
  await c.svc.saveConfig({ referralCap: 1 });
  await c.svc.applyReferral('d@example.test', referral.code);
  assert.equal(c.raw(E).points, 20, 'the inviter stops earning at the cap'); assert.equal(c.raw('d@example.test').points, 20);
});

test('an admin can add and remove points, never below zero, and change mission values', async () => {
  const c = setup();
  assert.equal(await c.svc.adjust(E, 100, 'gift'), 100);
  assert.equal(await c.svc.adjust(E, -500, 'fix'), 0);
  await assert.rejects(c.svc.adjust(E, 0), RewardError);
  await c.svc.saveConfig({ missions: { ask3: { points: 7, on: true }, search: { points: 5, on: false } } });
  for (let i = 0; i < 3; i++) await c.svc.recordActivity(E, { tz: NY, event: 'chat' });
  const v = await c.svc.inspect(E);
  assert.equal(v.points, DAILY_POINTS + 7); assert.equal(v.missions.some(m => m.id === 'search'), false);
});
