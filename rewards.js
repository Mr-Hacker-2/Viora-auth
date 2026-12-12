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
  return {
    ...emptyState(email, nowIso), ...s, email,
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

export function createRewardsService({ getJson, putJson, grantMembership, now = () => Date.now(), ready = () => true, log = console } = {}) {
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

  /** The account's rewards state for display. Read-only: nothing here can change points. */
  async function status(email, { tz } = {}) {
    return withLock(email, async () => { const s = await load(email); return view(s, zoneFor(s, tz)); });
  }

  /** Called by the server after it delivered a real AI answer. Earns the day's points at most once per local calendar day. */
  async function recordActivity(email, { tz } = {}) {
    return withLock(email, async () => {
      const state = await load(email), zone = zoneFor(state, tz), t = now(), today = dayIn(zone, t);
      if (state.lastDay && dayNumber(today) <= dayNumber(state.lastDay)) {
        /* Already earned for this day (or the clock zone moved backwards): nothing changes and nothing is written
           unless the zone itself should be remembered. */
        if (validTimeZone(tz) && state.tz !== tz) { state.tz = tz; await save(state); }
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

  return { ready, status, recordActivity, acknowledge, claim, grant, withLock, balanceLocked, debitLocked, creditLocked };
}
