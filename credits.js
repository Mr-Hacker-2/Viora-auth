/* Viora credits: a per-account allowance that refills on a rolling window, plus admin-granted bonus credits.

   Storage
   - credits/config.json            admin-editable configuration (allowance, window, per-feature costs)
   - credits/<sha256(email)>.json   one state object per account, holding the balance, the window and a rolling ledger

   The state lives in its own object, not in users/<id>.json, because several routes rewrite the whole user
   record (last-seen address, profile, location). A deduction stored there could be undone by one of those writes.

   Atomicity
   Backblaze B2 has no transactions or conditional writes, so every change to one account's credits runs through a
   per-account FIFO queue in this process: read, change, write, then the next operation. Two requests can never spend
   the same credits, a refund always lands before a request that arrives after it, and the balance can never go
   negative. This is correct for a single server instance (Render's default). Running several instances at once would
   need a shared lock; see README.

   Rolling window
   The window starts with the first paid request after a full allowance. resetAt = that moment + windowHours, stored
   on the server. When the clock passes resetAt the allowance refills on the next read or write. Page refreshes,
   sign-outs and other devices read the same stored timestamp, so none of them can move it.

   Bonus credits (granted by an admin) never expire and are not touched by a window reset. Paid requests spend the
   allowance first, then bonus credits. */
import crypto from 'node:crypto';

export const CREDIT_STATE_PREFIX = 'credits/';
export const CREDIT_CONFIG_KEY = 'credits/config.json';
export const LEDGER_LIMIT = 250;
export const REQUEST_MEMORY_MS = 24 * 3600e3;
export const REQUEST_MEMORY_MAX = 400;
export const MAX_CREDIT_CHANGE = 1_000_000;
export const MAX_COST = 1000;

/** Every chargeable feature, its label for the UI, and its default cost. Costs are whole credits. */
export const FEATURE_CATALOG = [
  { id: 'flash', label: 'Viora Flash / normal chat', group: 'Chat', default: 1, hint: 'One answer from Viora Flash (also used for weather explanations and Auto routing to Flash).' },
  { id: 'search', label: 'Pro Search', group: 'Chat', default: 2, hint: 'One answer from Pro Search, including a quick web research pass.' },
  { id: 'math', label: 'Code & Math', group: 'Chat', default: 2, hint: 'One answer from the Code & Math assistant.' },
  { id: 'humanize', label: 'Humanizer', group: 'Chat', default: 2, hint: 'One Humanizer rewrite (internal quality retries are free).' },
  { id: 'deepResearch', label: 'Deep Research add-on', group: 'Add-ons', default: 3, hint: 'Added when Pro Search runs in Deep Research mode.' },
  { id: 'think', label: 'Think mode add-on', group: 'Add-ons', default: 1, hint: 'Added when Think mode is switched on for an answer.' },
  { id: 'attachments', label: 'Image / video / audio add-on', group: 'Add-ons', default: 1, hint: 'Added when images, a video or an audio clip are sent for analysis.' },
  { id: 'voiceInput', label: 'Voice input (transcription)', group: 'Voice', default: 1, hint: 'One recording turned into text.' },
  { id: 'voiceOutput', label: 'Voice replies (speech)', group: 'Voice', default: 1, hint: 'One spoken reply, however many audio pieces it is split into (up to 25 pieces).' },
  { id: 'planner', label: 'Planner assistant', group: 'Labs', default: 1, hint: 'One @planner request handled by Viora Flash.' },
  { id: 'motion', label: 'Viora Motion (image to video)', group: 'Labs', default: 5, hint: 'One generated video. Credits are returned if the video service fails or times out.' },
  { id: 'utility', label: 'Background helpers', group: 'Labs', default: 0, hint: 'Very short internal calls such as automatic chat titles (64 tokens or fewer).' }
];
const FEATURE_IDS = new Set(FEATURE_CATALOG.map(f => f.id));
export const DEFAULT_COSTS = Object.fromEntries(FEATURE_CATALOG.map(f => [f.id, f.default]));
const LANE_FEATURE = { flash: 'flash', search: 'search', math: 'math', humanize: 'humanize' };

const flag = (value, fallback) => { const t = String(value ?? '').trim(); return t ? /^(1|true|yes|on)$/i.test(t) : fallback; };
const intIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function defaultConfig(env = process.env) {
  const allowance = Number.parseInt(env.CREDITS_DEFAULT_ALLOWANCE || '', 10);
  return {
    version: 1,
    enabled: flag(env.CREDITS_ENABLED, true),
    defaultAllowance: intIn(allowance, 0, MAX_CREDIT_CHANGE) ? allowance : 50,
    windowHours: 5,
    exemptAdmins: true,
    exemptPremium: true,
    costs: { ...DEFAULT_COSTS },
    updatedAt: null,
    updatedBy: null
  };
}

/** Merges a stored or submitted config onto the defaults, keeping only valid values. */
export function cleanConfig(input, base = defaultConfig()) {
  const src = input && typeof input === 'object' ? input : {};
  const out = { ...base, costs: { ...base.costs } };
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
  if (typeof src.exemptAdmins === 'boolean') out.exemptAdmins = src.exemptAdmins;
  if (typeof src.exemptPremium === 'boolean') out.exemptPremium = src.exemptPremium;
  if (intIn(src.defaultAllowance, 0, MAX_CREDIT_CHANGE)) out.defaultAllowance = src.defaultAllowance;
  if (intIn(src.windowHours, 1, 168)) out.windowHours = src.windowHours;
  if (src.costs && typeof src.costs === 'object') for (const [id, cost] of Object.entries(src.costs)) if (FEATURE_IDS.has(id) && intIn(cost, 0, MAX_COST)) out.costs[id] = cost;
  if (typeof src.updatedAt === 'string') out.updatedAt = src.updatedAt.slice(0, 40);
  if (typeof src.updatedBy === 'string') out.updatedBy = src.updatedBy.slice(0, 254);
  return out;
}

/** Validates an admin config update strictly: anything present must be valid, so a typo is an error, not a silent no-op. */
export function validateConfigUpdate(input) {
  if (!input || typeof input !== 'object') return 'Send a configuration object.';
  for (const k of ['enabled', 'exemptAdmins', 'exemptPremium']) if (k in input && typeof input[k] !== 'boolean') return `"${k}" must be true or false.`;
  if ('defaultAllowance' in input && !intIn(input.defaultAllowance, 0, MAX_CREDIT_CHANGE)) return 'The default allowance must be a whole number from 0 to 1,000,000.';
  if ('windowHours' in input && !intIn(input.windowHours, 1, 168)) return 'The reset window must be a whole number of hours from 1 to 168.';
  if ('costs' in input) {
    if (!input.costs || typeof input.costs !== 'object') return '"costs" must be an object.';
    for (const [id, cost] of Object.entries(input.costs)) {
      if (!FEATURE_IDS.has(id)) return `Unknown feature "${String(id).slice(0, 40)}".`;
      if (!intIn(cost, 0, MAX_COST)) return `The cost for ${id} must be a whole number from 0 to ${MAX_COST}.`;
    }
  }
  return null;
}

/** Server-side price of one /api/chat request. Only the request body's shape is used; nothing the client says about cost is read. */
export function chatCost(body, config) {
  const costs = config.costs, b = body || {};
  const lane = LANE_FEATURE[b.assistant];
  if (!lane) return { cost: 0, feature: 'invalid', parts: [] };
  const hasMedia = (Array.isArray(b.images) && b.images.length > 0) || !!b.video || !!b.audio;
  const think = b.think === true;
  const web = (typeof b.webEnabled === 'boolean' ? b.webEnabled : b.web === true) && b.assistant !== 'humanize';
  const deep = b.assistant === 'search' && web && b.researchMode === 'deep';
  /* Short internal calls (chat titles) are capped at 64 output tokens by the chat route, so they are priced as utility,
     unless they also ask for something expensive. */
  if (Number.isInteger(b.max_tokens) && b.max_tokens <= 64 && !hasMedia && !think && !web) return { cost: costs.utility, feature: 'utility', parts: [{ id: 'utility', cost: costs.utility }] };
  const parts = [{ id: lane, cost: costs[lane] }];
  if (deep) parts.push({ id: 'deepResearch', cost: costs.deepResearch });
  if (think) parts.push({ id: 'think', cost: costs.think });
  if (hasMedia) parts.push({ id: 'attachments', cost: costs.attachments });
  return { cost: parts.reduce((n, p) => n + p.cost, 0), feature: lane, parts };
}

export const creditKey = email => CREDIT_STATE_PREFIX + crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex') + '.json';

export function emptyState(email, nowIso) {
  return { version: 1, email, allowanceOverride: null, used: 0, bonus: 0, windowStart: null, resetAt: null, windowSpent: 0, windowBonusSpent: 0, lifetimeSpent: 0, lifetimeGranted: 0, createdAt: nowIso, updatedAt: nowIso, ledger: [], requests: {} };
}

const nonNeg = v => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
function cleanState(raw, email, nowIso) {
  const s = raw && typeof raw === 'object' ? raw : emptyState(email, nowIso);
  return {
    ...emptyState(email, nowIso), ...s, email,
    allowanceOverride: Number.isInteger(s.allowanceOverride) && s.allowanceOverride >= 0 ? s.allowanceOverride : null,
    used: nonNeg(s.used), bonus: nonNeg(s.bonus), windowSpent: nonNeg(s.windowSpent), windowBonusSpent: nonNeg(s.windowBonusSpent),
    lifetimeSpent: nonNeg(s.lifetimeSpent), lifetimeGranted: nonNeg(s.lifetimeGranted),
    windowStart: typeof s.windowStart === 'string' ? s.windowStart : null,
    resetAt: typeof s.resetAt === 'string' && Number.isFinite(Date.parse(s.resetAt)) ? s.resetAt : null,
    ledger: Array.isArray(s.ledger) ? s.ledger.slice(-LEDGER_LIMIT) : [],
    requests: s.requests && typeof s.requests === 'object' ? s.requests : {}
  };
}

export const allowanceOf = (state, config) => state.allowanceOverride ?? config.defaultAllowance;
export function balanceOf(state, config) {
  const allowance = allowanceOf(state, config);
  const allowanceRemaining = Math.max(0, allowance - state.used);
  return { allowance, allowanceRemaining, bonus: state.bonus, remaining: allowanceRemaining + state.bonus, used: state.windowSpent, total: allowanceRemaining + state.bonus + state.windowSpent };
}

function pushLedger(state, entry, config) {
  const bal = balanceOf(state, config);
  state.ledger.push({ id: crypto.randomUUID(), at: entry.at, ...entry, balanceAfter: bal.remaining, bonusAfter: state.bonus });
  if (state.ledger.length > LEDGER_LIMIT) state.ledger.splice(0, state.ledger.length - LEDGER_LIMIT);
}

/** Applies a due window reset. Returns true when the state changed. Pure apart from the state object. */
export function applyWindow(state, config, now) {
  if (!state.resetAt || now < Date.parse(state.resetAt)) return false;
  const at = state.resetAt, restored = Math.min(state.used, allowanceOf(state, config));
  state.used = 0; state.windowSpent = 0; state.windowBonusSpent = 0; state.windowStart = null; state.resetAt = null;
  pushLedger(state, { at, type: 'window_reset', amount: restored, note: 'Allowance refilled after the reset window.' }, config);
  return true;
}

function pruneRequests(state, now) {
  const entries = Object.entries(state.requests).filter(([, r]) => r && now - Date.parse(r.at) < REQUEST_MEMORY_MS);
  entries.sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at));
  state.requests = Object.fromEntries(entries.slice(-(REQUEST_MEMORY_MAX - 1))); // room for the one being added
}

export class CreditError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const cleanReason = r => (typeof r === 'string' ? r.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) : '');
const cleanRequestId = id => (typeof id === 'string' && /^[A-Za-z0-9:_.-]{6,120}$/.test(id) ? id : '');

export function createCreditService({ getJson, putJson, now = () => Date.now(), env = process.env, ready = () => true, log = console } = {}) {
  const queues = new Map();
  let configCache = null, configAt = 0;

  /** Runs fn after every earlier operation for the same account has finished. */
  function withLock(email, fn) {
    const previous = queues.get(email) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    queues.set(email, tail);
    tail.then(() => { if (queues.get(email) === tail) queues.delete(email); });
    return run;
  }

  async function getConfig({ fresh = false } = {}) {
    if (!fresh && configCache && now() - configAt < 15000) return configCache;
    const base = defaultConfig(env);
    let stored = null;
    try { stored = await getJson(CREDIT_CONFIG_KEY); } catch (error) { if (configCache) return configCache; throw error; }
    configCache = cleanConfig(stored, base); configAt = now();
    return configCache;
  }

  async function saveConfig(update, actor) {
    const error = validateConfigUpdate(update);
    if (error) throw new CreditError(400, 'invalid_config', error);
    const current = await getConfig({ fresh: true });
    const next = cleanConfig({ ...current, ...update, costs: { ...current.costs, ...(update.costs || {}) }, updatedAt: new Date(now()).toISOString(), updatedBy: actor }, defaultConfig(env));
    await putJson(CREDIT_CONFIG_KEY, next);
    configCache = next; configAt = now();
    return { before: current, after: next };
  }

  async function load(email) {
    const iso = new Date(now()).toISOString();
    return cleanState(await getJson(creditKey(email)), email, iso);
  }
  async function save(state) {
    state.updatedAt = new Date(now()).toISOString();
    await putJson(creditKey(state.email), state);
  }

  function view(state, config, { exempt = false, includeLedger = 20, admin = false } = {}) {
    const bal = balanceOf(state, config), t = now();
    const ledger = state.ledger.slice(-includeLedger).reverse().map(e => admin ? e : ({
      at: e.at, type: e.type, feature: e.feature || null, amount: e.amount, balanceAfter: e.balanceAfter,
      note: e.type === 'grant' || e.type === 'remove' || e.type === 'allowance' || e.type === 'admin_reset' ? (e.reason || 'Changed by an administrator') : (e.note || null)
    }));
    return {
      enabled: config.enabled, unlimited: exempt || !config.enabled,
      ...bal,
      allowanceOverride: state.allowanceOverride,
      windowHours: config.windowHours,
      windowStart: state.windowStart, resetAt: state.resetAt,
      resetInMs: state.resetAt ? Math.max(0, Date.parse(state.resetAt) - t) : null,
      serverTime: new Date(t).toISOString(),
      lifetimeSpent: state.lifetimeSpent, lifetimeGranted: state.lifetimeGranted,
      costs: config.costs,
      recent: ledger,
      ...(admin ? { email: state.email, createdAt: state.createdAt, updatedAt: state.updatedAt } : {})
    };
  }

  /** The account's current credits, with any due reset applied (and saved). */
  async function status(email, { exempt = false, includeLedger = 20, admin = false } = {}) {
    const config = await getConfig();
    return withLock(email, async () => {
      const state = await load(email);
      if (applyWindow(state, config, now())) await save(state);
      return view(state, config, { exempt, includeLedger, admin });
    });
  }

  /** Takes credits before work starts. Returns a reservation, or throws CreditError (402 out of credits, 409 duplicate). */
  async function reserve(email, { feature, cost, requestId = '', exempt = false, detail = null } = {}) {
    const config = await getConfig();
    if (!config.enabled || exempt) return { charged: false, exempt: true, cost: 0, feature, config };
    if (!Number.isInteger(cost) || cost < 0) throw new CreditError(500, 'bad_cost', 'The credit cost could not be calculated.');
    const id = cleanRequestId(requestId) || 'auto:' + crypto.randomUUID();
    return withLock(email, async () => {
      const t = now(), iso = new Date(t).toISOString();
      const state = await load(email);
      const changed = applyWindow(state, config, t);
      pruneRequests(state, t);
      const prior = state.requests[id];
      if (prior && prior.s !== 'refunded') {
        if (changed) await save(state);
        throw new CreditError(409, 'duplicate_request', 'This request was already received, so it was not charged again.', { credits: view(state, config) });
      }
      if (cost === 0) {
        if (changed) await save(state);
        return { charged: false, cost: 0, feature, id, credits: view(state, config, { includeLedger: 0 }) };
      }
      const bal = balanceOf(state, config);
      if (cost > bal.remaining) {
        if (changed) await save(state);
        throw new CreditError(402, 'out_of_credits', bal.remaining > 0
          ? `This needs ${cost} credits and you have ${bal.remaining} left.`
          : 'You are out of credits.', { credits: view(state, config, { includeLedger: 0 }), cost });
      }
      const fromAllowance = Math.min(cost, bal.allowanceRemaining), fromBonus = cost - fromAllowance;
      state.used += fromAllowance; state.bonus -= fromBonus;
      state.windowSpent += cost; state.windowBonusSpent += fromBonus; state.lifetimeSpent += cost;
      if (!state.resetAt) { state.windowStart = iso; state.resetAt = new Date(t + config.windowHours * 3600e3).toISOString(); }
      state.requests[id] = { s: 'charged', at: iso, cost, fromAllowance, fromBonus, window: state.windowStart, feature };
      pushLedger(state, { at: iso, type: 'spend', feature, amount: -cost, requestId: id, ...(detail ? { detail } : {}) }, config);
      await save(state);
      return { charged: true, cost, feature, id, credits: view(state, config, { includeLedger: 0 }) };
    });
  }

  /** Gives back the credits of a reservation whose request failed. Safe to call twice. */
  async function refund(email, reservation, reason = 'Request failed, credits returned.') {
    if (!reservation?.charged) return null;
    /* Joins the queue at once (config is read inside), so a retry sent after this response can never overtake the refund. */
    return withLock(email, async () => {
      const config = await getConfig();
      const t = now(), iso = new Date(t).toISOString();
      const state = await load(email);
      applyWindow(state, config, t);
      const r = state.requests[reservation.id];
      if (!r || r.s !== 'charged') { return view(state, config, { includeLedger: 0 }); }
      r.s = 'refunded'; r.refundedAt = iso;
      state.bonus += r.fromBonus; state.lifetimeSpent = Math.max(0, state.lifetimeSpent - r.cost);
      let returned = r.fromBonus;
      if (state.windowStart && state.windowStart === r.window) {
        state.used = Math.max(0, state.used - r.fromAllowance);
        state.windowSpent = Math.max(0, state.windowSpent - r.cost);
        state.windowBonusSpent = Math.max(0, state.windowBonusSpent - r.fromBonus);
        returned += r.fromAllowance;
      }
      pushLedger(state, { at: iso, type: 'refund', feature: r.feature, amount: returned, requestId: reservation.id, note: reason }, config);
      await save(state);
      return view(state, config, { includeLedger: 0 });
    });
  }

  /** Administrator changes. Each returns { before, after } views. */
  async function adminChange(email, action, { amount, allowance, clearBonus = false, reason = '', actor = '' } = {}) {
    const config = await getConfig();
    const why = cleanReason(reason);
    if (action === 'grant' || action === 'remove') {
      if (!intIn(amount, 1, MAX_CREDIT_CHANGE)) throw new CreditError(400, 'invalid_amount', 'Enter a whole number of credits from 1 to 1,000,000.');
    } else if (action === 'allowance') {
      if (!(allowance === null || intIn(allowance, 0, MAX_CREDIT_CHANGE))) throw new CreditError(400, 'invalid_allowance', 'The allowance must be a whole number from 0 to 1,000,000, or null for the default.');
    } else if (action !== 'reset') throw new CreditError(400, 'invalid_action', 'Unknown credit action.');
    return withLock(email, async () => {
      const t = now(), iso = new Date(t).toISOString();
      const state = await load(email);
      applyWindow(state, config, t);
      const before = view(state, config, { includeLedger: 0, admin: true });
      const base = { at: iso, actor: String(actor).slice(0, 254), ...(why ? { reason: why } : {}) };
      if (action === 'grant') {
        state.bonus += amount; state.lifetimeGranted += amount;
        pushLedger(state, { ...base, type: 'grant', amount }, config);
      } else if (action === 'remove') {
        const bal = balanceOf(state, config);
        const fromBonus = Math.min(amount, state.bonus), fromAllowance = Math.min(amount - fromBonus, bal.allowanceRemaining);
        state.bonus -= fromBonus; state.used += fromAllowance;
        /* Removed allowance credits come back at the next reset, so a window must be running for them to come back. */
        if (fromAllowance > 0 && !state.resetAt) { state.windowStart = iso; state.resetAt = new Date(t + config.windowHours * 3600e3).toISOString(); }
        pushLedger(state, { ...base, type: 'remove', amount: -(fromBonus + fromAllowance), requested: amount, fromBonus, fromAllowance }, config);
      } else if (action === 'allowance') {
        const from = state.allowanceOverride;
        state.allowanceOverride = allowance;
        pushLedger(state, { ...base, type: 'allowance', amount: 0, from, to: allowance, note: allowance === null ? 'Allowance returned to the default.' : `Allowance set to ${allowance}.` }, config);
      } else {
        const clearedBonus = clearBonus ? state.bonus : 0;
        state.used = 0; state.windowSpent = 0; state.windowBonusSpent = 0; state.windowStart = null; state.resetAt = null;
        if (clearBonus) state.bonus = 0;
        pushLedger(state, { ...base, type: 'admin_reset', amount: 0, clearedBonus }, config);
      }
      await save(state);
      return { before, after: view(state, config, { includeLedger: 0, admin: true }) };
    });
  }

  /** Reads states for many accounts without taking locks (admin lists). Due resets are shown, not saved. */
  async function peek(email) {
    const config = await getConfig();
    const state = await load(email);
    applyWindow(state, config, now());
    return { state, view: view(state, config, { includeLedger: 0, admin: true }) };
  }

  /** Attaches the usual settle rule to an HTTP response: if nothing was delivered (no 2xx sent), the credits go back. */
  function settleOnClose(res, email, reservation, onRefund = null) {
    if (!reservation?.charged) return;
    let done = false;
    res.once('close', () => {
      if (done) return; done = true;
      const delivered = res.headersSent && res.statusCode >= 200 && res.statusCode < 300 && !res.vioraUndelivered;
      if (delivered) return;
      refund(email, reservation, res.statusCode >= 400 ? 'Request failed, credits returned.' : 'Request was cancelled before an answer arrived, credits returned.')
        .then(v => { if (onRefund) onRefund(v); })
        .catch(error => log.error('[credits] refund failed:', error?.message || error));
    });
  }

  return { ready, getConfig, saveConfig, status, reserve, refund, adminChange, peek, settleOnClose, withLock, chatCost: body => getConfig().then(c => chatCost(body, c)) };
}
