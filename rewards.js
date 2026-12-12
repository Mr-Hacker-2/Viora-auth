/* Viora Rewards: daily points, fire streaks and the 10,000-point free membership.

   Storage
   - rewards/<sha256(email)>.json   one state object per account (points, streak, claim, recent history)

   It lives in its own object, like credits, because several routes rewrite the whole users/<id>.json record
   and a points change stored there could be undone by one of those writes.

   Trust
   The browser never sends points. A day is earned only when the server itself finishes delivering a real AI
   answer (see recordActivity's caller in server.js). The browser can only read the state, acknowledge the
   notification, or ask to claim; the claim is checked against the stored balance.

   Atomicity
   Backblaze B2 has no transactions, so every change to one account runs through a per-account FIFO queue in this
   process (correct for a single instance, like credits.js). A day can be earned once because the check
   "today is after lastDay" and the write happen inside the same queue turn.

   Local calendar day
   The browser supplies its IANA time zone name. The server validates it, stores it, and turns the current server
   time into that zone's calendar day. Moving the time zone cannot farm points: a day only counts when it is later
   than the last rewarded day, and a zone can move "today" by at most one day from UTC, so the most anyone gains
   is a single day of lead that real time then has to catch up with.

   Membership claim
   Claiming has two writes (rewards state, then the user record), so it records a pending claim with a unique id
   first, applies the membership idempotently by that id, then marks the claim completed. A crash between the steps
   is repaired by the next claim attempt, and the membership is never applied twice. */
import crypto from 'node:crypto';

export const DAILY_POINTS = 10;
export const GOAL_POINTS = 10000;
export const REWARD_MONTHS = 12;
export const HISTORY_LIMIT = 60;
export const REWARD_PREFIX = 'rewards/';
export const REFERRAL_POINTS = 20;
export const REFERRAL_CAP = 20; // sign-ups that pay the inviter; email accounts are unverified, so this limits farming
export const LEDGER_LIMIT = 30;
const CONFIG_KEY = REWARD_PREFIX + '_config.json';
const refKey = code => REWARD_PREFIX + 'ref/' + code + '.json';
export const validRefCode = code => typeof code === 'string' && /^[a-f0-9]{10}$/.test(code);

/* Every mission is something the server can see for itself. "daily" ones count events and reset each local day;
   "once" ones are checked against stored account data. Points are paid the moment the target is reached. */
export const MISSIONS = [
  { id: 'ask3', kind: 'daily', event: 'chat', target: 3, points: 5, title: 'Ask Viora 3 questions', hint: 'Any chat answer counts.' },
  { id: 'search', kind: 'daily', event: 'search', target: 1, points: 5, title: 'Use Pro Search', hint: 'Ask one question with Pro Search.' },
  { id: 'community', kind: 'daily', event: 'community', target: 1, points: 5, title: 'Post in Community', hint: 'Send a message in a channel or chat.' },
  { id: 'profile', kind: 'once', fact: 'profile', points: 25, title: 'Finish the welcome questions', hint: 'The 5 questions after sign-up.' },
  { id: 'passkey', kind: 'once', fact: 'passkey', points: 20, title: 'Add a passkey', hint: 'In Account settings.' },
  { id: 'streak7', kind: 'once', fact: 'streak7', points: 50, title: 'Reach a 7-day streak', hint: 'Use Viora 7 days in a row.' }
];
const whole = (v, fallback, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : fallback);
export function cleanConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    referralPoints: whole(c.referralPoints, REFERRAL_POINTS, 1000),
    referralCap: whole(c.referralCap, REFERRAL_CAP, 10000),
    missions: Object.fromEntries(MISSIONS.map(m => [m.id, { points: whole(c.missions?.[m.id]?.points, m.points, 1000), on: c.missions?.[m.id]?.on !== false }]))
  };
}

export const rewardKey = email => REWARD_PREFIX + crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex') + '.json';

/** True for an IANA zone name this runtime understands, such as "America/New_York". */
export function validTimeZone(tz) {
  if (typeof tz !== 'string' || tz.length < 1 || tz.length > 64 || !/^[A-Za-z0-9_+\-\/]+$/.test(tz)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const formatters = new Map();
/** The calendar day ("YYYY-MM-DD") that the instant `ms` falls on in time zone `tz`. */
export function dayIn(tz, ms) {
  let f = formatters.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); formatters.set(tz, f); }
  const parts = Object.fromEntries(f.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
/** Whole days since 1970-01-01 for a "YYYY-MM-DD" day. Differences between two of these are calendar days, DST-proof. */
export const dayNumber = day => Math.round(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 864e5);

/** Adds calendar months in UTC, clamping the day (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(ms, months) {
  const d = new Date(ms), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

export class RewardError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const nonNeg = v => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const isDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

export function emptyState(email, nowIso) {
  return { version: 1, email, points: 0, streak: 0, longestStreak: 0, daysEarned: 0, lastDay: null, lastAwardAt: null, tz: null, claim: null, notice: null, history: [], createdAt: nowIso, updatedAt: nowIso };
}
function cleanState(raw, email, nowIso) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const claim = s.claim && typeof s.claim === 'object' && typeof s.claim.id === 'string' ? {
    id: s.claim.id.slice(0, 80), status: s.claim.status === 'completed' ? 'completed' : 'pending',
    at: typeof s.claim.at === 'string' ? s.claim.at : null, months: REWARD_MONTHS,
    until: typeof s.claim.until === 'string' ? s.claim.until : null, completedAt: typeof s.claim.completedAt === 'string' ? s.claim.completedAt : null
  } : null;
  const m = s.missions && typeof s.missions === 'object' ? s.missions : {};
  return {
    ...emptyState(email, nowIso), ...s, email,
    missions: { day: isDay(m.day) ? m.day : null, counts: { ...(m.counts || {}) }, done: Array.isArray(m.done) ? m.done : [] },
    once: Array.isArray(s.once) ? s.once : [],
    refCode: validRefCode(s.refCode) ? s.refCode : null, referrals: nonNeg(s.referrals), referred: s.referred === true,
    ledger: Array.isArray(s.ledger) ? s.ledger.slice(-LEDGER_LIMIT) : [],
    points: nonNeg(s.points), streak: nonNeg(s.streak), longestStreak: nonNeg(s.longestStreak), daysEarned: nonNeg(s.daysEarned),
    lastDay: isDay(s.lastDay) ? s.lastDay : null,
    lastAwardAt: typeof s.lastAwardAt === 'string' ? s.lastAwardAt : null,
    tz: validTimeZone(s.tz) ? s.tz : null, claim,
    notice: s.notice && typeof s.notice === 'object' && Number.isInteger(s.notice.points) ? s.notice : null,
    history: Array.isArray(s.history) ? s.history.filter(h => h && isDay(h.day)).slice(-HISTORY_LIMIT) : []
  };
}

/** The streak the user should see right now: it survives today and yesterday, and is 0 once a full day was missed. */
export function liveStreak(state, today) {
  if (!state.lastDay || !state.streak) return 0;
  return dayNumber(today) - dayNumber(state.lastDay) <= 1 ? state.streak : 0;
}

export function createRewardsService({ getJson, putJson, grantMembership, now = () => Date.now(), ready = () => true, facts = async () => ({}), log = console } = {}) {
  const queues = new Map();
  /** Runs fn after every earlier operation for the same account has finished. */
  function withLock(email, fn) {
    const previous = queues.get(email) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    queues.set(email, tail);
    tail.then(() => { if (queues.get(email) === tail) queues.delete(email); });
    return run;
  }
  const load = async email => cleanState(await getJson(rewardKey(email)), email, new Date(now()).toISOString());
  const save = async state => { state.updatedAt = new Date(now()).toISOString(); await putJson(rewardKey(state.email), state); };
  let configCache = null;
  async function getConfig({ fresh = false } = {}) {
    if (!fresh && configCache && now() - configCache.at < 60000) return configCache.value;
    const value = cleanConfig(await getJson(CONFIG_KEY));
    configCache = { at: now(), value };
    return value;
  }
  async function saveConfig(update) {
    const before = await getConfig({ fresh: true });
    const value = cleanConfig({ ...before, ...update, missions: { ...before.missions, ...(update?.missions || {}) } });
    await putJson(CONFIG_KEY, value);
    configCache = { at: now(), value };
    return value;
  }
  function add(state, points, why) {
    state.points = Math.max(0, state.points + points);
    state.ledger.push({ at: new Date(now()).toISOString(), points, why: String(why).slice(0, 160) });
    if (state.ledger.length > LEDGER_LIMIT) state.ledger.splice(0, state.ledger.length - LEDGER_LIMIT);
  }
  /** Moves daily counters on, then pays whatever is newly complete. Returns true when the state changed. */
  function settleMissions(state, config, today, { event, known = {} } = {}) {
    let changed = false;
    if (!state.missions.day || dayNumber(today) > dayNumber(state.missions.day)) {
      if (!event) { /* nothing to reset until something happens today */ } else { state.missions = { day: today, counts: {}, done: [] }; changed = true; }
    }
    if (event && state.missions.day === today) { state.missions.counts[event] = nonNeg(state.missions.counts[event]) + 1; changed = true; }
    const facts = { ...known, streak7: state.longestStreak >= 7 };
    for (const m of MISSIONS) {
      const setting = config.missions[m.id];
      if (!setting.on) continue;
      const done = m.kind === 'once' ? state.once : state.missions.done;
      if (done.includes(m.id)) continue;
      const complete = m.kind === 'once' ? facts[m.fact] === true : state.missions.day === today && nonNeg(state.missions.counts[m.event]) >= m.target;
      if (!complete) continue;
      done.push(m.id); add(state, setting.points, 'Mission: ' + m.title); changed = true;
    }
    return changed;
  }
  function missionView(state, config, today) {
    const current = state.missions.day === today;
    return MISSIONS.filter(m => config.missions[m.id].on).map(m => {
      const done = m.kind === 'once' ? state.once.includes(m.id) : current && state.missions.done.includes(m.id);
      const target = m.target || 1;
      return { id: m.id, kind: m.kind, title: m.title, hint: m.hint, points: config.missions[m.id].points, target, done,
        progress: done ? target : m.kind === 'daily' && current ? Math.min(target, nonNeg(state.missions.counts[m.event])) : 0 };
    });
  }
  async function ensureRefCode(state) {
    if (state.refCode) return false;
    const code = crypto.randomBytes(5).toString('hex');
    await putJson(refKey(code), { email: state.email });
    state.refCode = code;
    return true;
  }
  const zoneFor = (state, tz) => (validTimeZone(tz) ? tz : state.tz || 'UTC');

  function view(state, tz) {
    const today = dayIn(tz, now());
    const earnedToday = state.lastDay === today;
    const streak = liveStreak(state, today);
    const claimed = state.claim?.status === 'completed';
    const unlocked = state.points >= GOAL_POINTS;
    return {
      enabled: true,
      dailyPoints: DAILY_POINTS, goal: GOAL_POINTS, rewardMonths: REWARD_MONTHS,
      points: state.points, remaining: Math.max(0, GOAL_POINTS - state.points),
      progress: Math.min(1, state.points / GOAL_POINTS),
      daysToGoal: Math.max(0, Math.ceil((GOAL_POINTS - state.points) / DAILY_POINTS)),
      streak, longestStreak: Math.max(state.longestStreak, streak), daysEarned: state.daysEarned,
      earnedToday, today, tz,
      /* True while the streak is alive but today's points are not earned yet: using Viora today keeps it going. */
      streakAtRisk: streak > 0 && !earnedToday,
      canClaim: unlocked && !claimed, claimed, claimPending: state.claim?.status === 'pending',
      claim: state.claim ? { status: state.claim.status, at: state.claim.at, until: state.claim.until, completedAt: state.claim.completedAt } : null,
      notice: state.notice, recent: state.history.slice(-14).reverse(),
      serverTime: new Date(now()).toISOString()
    };
  }

  /** The account's rewards state for display. The browser supplies nothing that can change points: the only writes here
      are the invite code and one-time missions the server has checked for itself. */
  async function status(email, { tz } = {}) {
    const config = await getConfig(), known = await facts(email).catch(() => ({}));
    return withLock(email, async () => {
      const s = await load(email), zone = zoneFor(s, tz), today = dayIn(zone, now());
      const paid = settleMissions(s, config, today, { known }), coded = await ensureRefCode(s);
      if (paid || coded) await save(s);
      return extras(s, config, view(s, zone), today);
    });
  }
  const extras = (state, config, base, today) => ({
    ...base, missions: missionView(state, config, today),
    referral: { code: state.refCode, points: config.referralPoints, cap: config.referralCap, count: state.referrals },
    ledger: state.ledger.slice(-10).reverse()
  });

  /** Counts a server-seen event (a Community post) towards today's missions. */
  async function recordEvent(email, event, { tz } = {}) {
    const config = await getConfig();
    return withLock(email, async () => {
      const state = await load(email);
      if (settleMissions(state, config, dayIn(zoneFor(state, tz), now()), { event })) await save(state);
    });
  }

  /** Pays both sides when a brand-new account signed up through someone's link. Call only for a new account. */
  async function applyReferral(newEmail, code) {
    if (!validRefCode(code)) return { applied: false };
    const inviter = (await getJson(refKey(code)))?.email;
    if (!inviter || inviter.toLowerCase() === String(newEmail).toLowerCase()) return { applied: false };
    const config = await getConfig();
    const fresh = await withLock(newEmail, async () => {
      const state = await load(newEmail);
      if (state.referred) return false;
      state.referred = true; add(state, config.referralPoints, 'Joined with an invite link'); await save(state);
      return true;
    });
    if (!fresh) return { applied: false };
    await withLock(inviter, async () => {
      const state = await load(inviter);
      if (state.referrals >= config.referralCap) return;
      state.referrals += 1; add(state, config.referralPoints, 'A friend joined with your link'); await save(state);
    });
    return { applied: true };
  }

  /** Administrator adds (positive) or removes (negative) points. The balance never goes below zero. */
  async function adjust(email, amount, reason) {
    if (!Number.isInteger(amount) || !amount) throw new RewardError(400, 'invalid_amount', 'The amount must be a whole number that is not zero.');
    return withLock(email, async () => {
      const state = await load(email);
      add(state, amount, reason ? 'Admin: ' + reason : 'Admin adjustment'); await save(state);
      return state.points;
    });
  }
  /** Read-only summary for the admin page. */
  async function inspect(email) {
    const config = await getConfig();
    return withLock(email, async () => {
      const s = await load(email), zone = zoneFor(s), today = dayIn(zone, now());
      return extras(s, config, view(s, zone), today);
    });
  }

  /** Called by the server after it delivered a real AI answer. Earns the day's points at most once per local calendar day. */
  async function recordActivity(email, { tz, event } = {}) {
    const config = await getConfig();
    return withLock(email, async () => {
      const state = await load(email), zone = zoneFor(state, tz), t = now(), today = dayIn(zone, t);
      const missionsChanged = event ? settleMissions(state, config, today, { event }) : false;
      if (state.lastDay && dayNumber(today) <= dayNumber(state.lastDay)) {
        /* Already earned for this day (or the clock zone moved backwards): nothing changes and nothing is written
           unless the zone itself should be remembered. */
        const zoneChanged = validTimeZone(tz) && state.tz !== tz;
        if (zoneChanged) state.tz = tz;
        if (zoneChanged || missionsChanged) await save(state);
        return { awarded: false, ...view(state, zone) };
      }
      const consecutive = state.lastDay && dayNumber(today) - dayNumber(state.lastDay) === 1;
      const iso = new Date(t).toISOString();
      state.streak = consecutive ? state.streak + 1 : 1;
      state.longestStreak = Math.max(state.longestStreak, state.streak);
      state.points += DAILY_POINTS; state.daysEarned += 1;
      state.lastDay = today; state.lastAwardAt = iso; state.tz = zone;
      state.history.push({ day: today, points: DAILY_POINTS, streak: state.streak, at: iso });
      if (state.history.length > HISTORY_LIMIT) state.history.splice(0, state.history.length - HISTORY_LIMIT);
      state.notice = { points: DAILY_POINTS, streak: state.streak, at: iso, unlockedGoal: state.points >= GOAL_POINTS && state.points - DAILY_POINTS < GOAL_POINTS };
      settleMissions(state, config, today, {}); // a 7th day in a row pays its mission now
      await save(state);
      return { awarded: true, ...view(state, zone) };
    });
  }

  /** Clears the "+10 Points Earned!" notice once the browser has shown it. It never touches points or streaks. */
  async function acknowledge(email, { tz } = {}) {
    return withLock(email, async () => {
      const state = await load(email);
      if (state.notice) { state.notice = null; await save(state); }
      return view(state, zoneFor(state, tz));
    });
  }

  /** Administrator gift of points. Only the admin route calls this; it does not count as a day or touch the streak. */
  async function grant(email, amount) {
    const n = nonNeg(amount);
    if (!n) throw new RewardError(400, 'invalid_amount', 'The amount must be a positive whole number.');
    return withLock(email, () => creditLocked(email, n));
  }

  /** Read the balance when the caller already holds this account's lock. */
  async function balanceLocked(email) {
    const state = await load(email);
    return state.points;
  }

  /** Spend points inside a caller-held lock. The balance can never go below zero. */
  async function debitLocked(email, amount) {
    const n = nonNeg(amount);
    if (!n) throw new RewardError(400, 'invalid_amount', 'The amount must be a positive whole number.');
    const state = await load(email);
    if (state.points < n) throw new RewardError(402, 'not_enough_points', `You need ${n} points. You have ${state.points}.`);
    state.points -= n;
    await save(state);
    return state.points;
  }

  /** Give points back inside a caller-held lock, used when a purchase save fails after the debit. */
  async function creditLocked(email, amount) {
    const n = nonNeg(amount);
    const state = await load(email);
    if (!n) return state.points;
    state.points += n;
    await save(state);
    return state.points;
  }

  /** Claims the free membership. Safe to repeat: it is applied once, a second claim is refused with 409. */
  async function claim(email, { tz } = {}) {
    return withLock(email, async () => {
      const state = await load(email), zone = zoneFor(state, tz);
      if (state.claim?.status === 'completed') throw new RewardError(409, 'already_claimed', 'You already claimed your free year of Viora Membership.', { rewards: view(state, zone) });
      if (state.points < GOAL_POINTS) throw new RewardError(403, 'not_enough_points', `You need ${GOAL_POINTS.toLocaleString('en-US')} points to claim this. You have ${state.points.toLocaleString('en-US')}.`, { rewards: view(state, zone) });
      const iso = new Date(now()).toISOString();
      /* Step 1: remember the claim before touching the membership, so a crash can be repaired by retrying. */
      if (!state.claim) { state.claim = { id: crypto.randomUUID(), status: 'pending', at: iso, months: REWARD_MONTHS, until: null, completedAt: null }; await save(state); }
      /* Step 2: apply the membership, idempotent by claim id. */
      const granted = await grantMembership(email, { claimId: state.claim.id, months: REWARD_MONTHS });
      /* Step 3: mark it done. */
      state.claim.status = 'completed'; state.claim.until = granted?.until || null; state.claim.completedAt = new Date(now()).toISOString();
      state.notice = null;
      await save(state);
      return view(state, zone);
    });
  }

  return { ready, status, recordActivity, recordEvent, applyReferral, adjust, inspect, getConfig, saveConfig, acknowledge, claim, grant, withLock, balanceLocked, debitLocked, creditLocked };
}
