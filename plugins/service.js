/* Plugin service: storage, OAuth, token refresh, execution engine, confirmations, logging, user and admin HTTP routes.
   Dependencies are injected (storage, signing, fetch) so the real flow can be exercised end to end against any HTTP server.
   Storage layout (all JSON in the same bucket as the rest of Viora):
     plugins/config.json                         administrator settings (enabled, featured, categories, custom entries)
     plugins/stats.json                          counters per plugin (connections, executions, errors)
     plugins/connections/<uid>/<plugin>.json     one person's connection; credentials only inside an AES-GCM blob
     plugins/history/<uid>.json                  that person's recent executions (no tokens, no file contents)
     plugins/logs/recent.json                    recent executions for administrators (pseudonymous uid, no content)
     plugins/oauth-state/<nonce>.json            one-time authorization state
   <uid> is an HMAC of the email, so a bucket listing does not reveal who connected what. */
import crypto from 'node:crypto';
import { createVault } from './crypto.js';
import { PluginError } from './errors.js';
import { validate, project } from './schema.js';
import { CATEGORIES, PLANNED, publicDefinition, validateDefinition } from './registry.js';

const MINUTE = 60e3;
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const cleanText = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

export function createPluginService({
  catalog = [], getJson, putJson, deleteObject, listKeys, ready = () => true, sign, unsign, secret, env = process.env,
  fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, baseUrl = '', siteUrl = '', flushMs = 1500
} = {}) {
  const vault = createVault(env);
  const modules = new Map();
  for (const mod of [...catalog, ...PLANNED]) {
    const problems = validateDefinition(mod);
    if (problems.length) { log.error?.(`[plugins] skipped invalid plugin "${mod?.id}": ${problems.join('; ')}`); continue; }
    modules.set(mod.id, mod);
  }
  const redirectUri = id => `${baseUrl}/api/plugins/${id}/callback`;
  const uidOf = email => crypto.createHmac('sha256', secret).update('plugins:' + String(email || '').trim().toLowerCase()).digest('hex').slice(0, 40);
  const connKey = (uid, id) => `plugins/connections/${uid}/${id}.json`;
  const aad = (uid, id) => `${uid}:${id}`;

  /* ---------- tiny helpers: per-key serialization and a debounced journal ---------- */
  const queues = new Map();
  const serial = (key, fn) => {
    const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(fn);
    queues.set(key, next);
    next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
    return next;
  };
  const flights = new Map();
  const singleFlight = (key, fn) => {
    if (flights.has(key)) return flights.get(key);
    const p = fn().finally(() => flights.delete(key));
    flights.set(key, p); return p;
  };
  const journals = new Map();
  function journal(key, max) {
    let j = journals.get(key);
    if (!j) { j = { key, max, items: null, timer: null, loading: null }; journals.set(key, j); if (journals.size > 300) journals.delete(journals.keys().next().value); }
    return j;
  }
  async function journalAdd(key, entry, max) {
    const j = journal(key, max);
    if (!j.items) j.loading ||= (async () => { try { const saved = await getJson(key); j.items = Array.isArray(saved?.items) ? saved.items : []; } catch { j.items = []; } })();
    await j.loading;
    j.items.unshift(entry); if (j.items.length > max) j.items.length = max;
    if (!j.timer) { j.timer = setTimeout(() => { j.timer = null; void journalSave(j); }, flushMs); j.timer.unref?.(); }
  }
  async function journalSave(j) { try { if (ready()) await putJson(j.key, { items: j.items }); } catch (error) { log.warn?.('[plugins] journal save failed:', error?.message); } }
  async function flush() { for (const j of journals.values()) { if (j.timer) { clearTimeout(j.timer); j.timer = null; await journalSave(j); } } }
  async function journalRead(key, max) { const j = journals.get(key); if (j?.items) return j.items.slice(0, max); try { return (await getJson(key))?.items?.slice(0, max) || []; } catch { return []; } }

  /* ---------- administrator configuration and counters ---------- */
  let configCache = null;
  async function loadConfig(fresh = false) {
    if (!fresh && configCache && configCache.until > now()) return configCache.value;
    let value = null;
    try { value = ready() ? await getJson('plugins/config.json') : null; } catch {}
    value = { categories: [], overrides: {}, custom: [], ...(value || {}) };
    configCache = { value, until: now() + 15e3 };
    return value;
  }
  const saveConfig = mutate => serial('config', async () => {
    const config = await loadConfig(true);
    mutate(config);
    await putJson('plugins/config.json', config);
    configCache = { value: config, until: now() + 15e3 };
    return config;
  });
  async function loadStats() { try { const s = ready() ? await getJson('plugins/stats.json') : null; return { byPlugin: {}, ...(s || {}) }; } catch { return { byPlugin: {} }; } }
  const bump = (id, field, delta = 1) => serial('stats', async () => {
    if (!ready()) return;
    const stats = await loadStats();
    const row = (stats.byPlugin[id] ||= { connected: 0, connects: 0, disconnects: 0, executions: 0, errors: 0 });
    row[field] = Math.max(0, (row[field] || 0) + delta);
    await putJson('plugins/stats.json', stats);
  }).catch(() => {});

  /* ---------- definitions as seen by the site ---------- */
  async function definitions({ includeRemoved = false } = {}) {
    const config = await loadConfig();
    const out = [];
    for (const mod of modules.values()) {
      const o = config.overrides[mod.id] || {};
      if (o.removed && !includeRemoved) continue;
      out.push({ mod, override: o, custom: false });
    }
    for (const c of config.custom) out.push({ mod: { ...c, auth: c.auth || { type: 'none' }, permissions: c.permissions || [], actions: c.actions || [], availability: 'planned', version: c.version || '0.1.0' }, override: config.overrides[c.id] || {}, custom: true });
    return { items: out, categories: [...CATEGORIES, ...config.categories] };
  }
  const view = ({ mod, override, custom }, extra = {}) => publicDefinition({
    ...mod, name: cleanText(override.name, 60) || mod.name, description: cleanText(override.description, 600) || mod.description, category: override.category || mod.category
  }, { enabled: override.enabled !== false, featured: !!override.featured, removed: !!override.removed, custom, configured: mod.availability === 'planned' ? false : mod.oauth?.configured ? mod.oauth.configured(env) : true, ...extra });

  async function findPlugin(id) {
    const { items } = await definitions({ includeRemoved: true });
    return items.find(x => x.mod.id === id) || null;
  }

  /* ---------- connections ---------- */
  async function readConnection(uid, id) { try { return await getJson(connKey(uid, id)); } catch (error) { if (/not.?found|404|NoSuchKey/i.test(String(error?.message))) return null; throw error; } }
  async function connectedIds(uid) { try { const page = await listKeys(`plugins/connections/${uid}/`, '', 200); return (page.keys || []).map(k => k.split('/').pop().replace(/\.json$/, '')); } catch { return []; } }
  const publicConnection = rec => rec ? { connected: true, account: rec.account || null, connectedAt: rec.connectedAt, needsReconnect: rec.status === 'needs_reconnect', expiresAt: rec.expiresAt || 0 } : { connected: false };

  async function saveConnection(uid, id, { credentials, account, previous }) {
    const record = {
      pluginId: id, connectedAt: previous?.connectedAt || new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(), status: 'active',
      account: account || previous?.account || null, expiresAt: credentials.expiresAt || 0, cred: vault.encrypt(credentials, aad(uid, id))
    };
    await putJson(connKey(uid, id), record);
    return record;
  }
  const markReconnect = (uid, id) => serial(connKey(uid, id), async () => { const rec = await readConnection(uid, id); if (rec && rec.status !== 'needs_reconnect') { rec.status = 'needs_reconnect'; await putJson(connKey(uid, id), rec); } });

  /** Credentials for one call. Refreshes (once, shared by concurrent callers) when the token is about to expire or the caller saw a 401. */
  function credentialsFor(uid, mod, { staleToken = '' } = {}) {
    return singleFlight(`cred:${uid}:${mod.id}`, async () => {
      const rec = await readConnection(uid, mod.id);
      if (!rec) throw new PluginError('not_connected', `${mod.name} is not connected.`, 409);
      if (rec.status === 'needs_reconnect') throw new PluginError('reauthorization_required', `${mod.name} needs to be reconnected.`, 401);
      let creds;
      try { creds = vault.decrypt(rec.cred, aad(uid, mod.id)); } catch { throw new PluginError('credential_unreadable', `The saved ${mod.name} connection cannot be read. Disconnect and connect again.`, 409); }
      const expired = creds.expiresAt && creds.expiresAt - now() < 60e3;
      const rejected = staleToken && creds.accessToken === staleToken;
      if ((expired || rejected) && mod.oauth?.refresh) {
        if (!creds.refreshToken || (creds.refreshExpiresAt && creds.refreshExpiresAt < now())) { await markReconnect(uid, mod.id); throw new PluginError('reauthorization_required', `The ${mod.name} authorization expired. Reconnect to continue.`, 401); }
        try {
          creds = await mod.oauth.refresh({ env, fetchImpl, credentials: creds, now });
          await serial(connKey(uid, mod.id), () => saveConnection(uid, mod.id, { credentials: creds, previous: rec }));
        } catch (error) {
          if (error instanceof PluginError && error.code === 'reauthorization_required') await markReconnect(uid, mod.id);
          throw error;
        }
      } else if (expired) { await markReconnect(uid, mod.id); throw new PluginError('reauthorization_required', `The ${mod.name} authorization expired. Reconnect to continue.`, 401); }
      else if (vault.needsRotation(rec.cred)) await serial(connKey(uid, mod.id), () => saveConnection(uid, mod.id, { credentials: creds, previous: rec }));
      return creds;
    });
  }
  function contextFor(uid, mod) {
    let last = '';
    return {
      env, fetch: fetchImpl,
      token: async () => (last = (await credentialsFor(uid, mod)).accessToken),
      refresh: async () => { try { return last = (await credentialsFor(uid, mod, { staleToken: last })).accessToken; } catch (error) { if (error instanceof PluginError) throw error; return null; } }
    };
  }

  /* ---------- execution engine ---------- */
  const hits = new Map();
  const rateLimited = (key, max) => { const t = now(), list = (hits.get(key) || []).filter(x => t - x < MINUTE); list.push(t); hits.set(key, list); return list.length > max; };
  const usedConfirmations = new Map();
  const publicError = error => error instanceof PluginError ? { code: error.code, message: error.message } : { code: 'internal_error', message: 'Something went wrong while running that plugin action.' };

  async function record(uid, mod, action, ok, ms, extra = {}) {
    const entry = { at: new Date(now()).toISOString(), plugin: mod.id, action: action?.id || extra.action || '', risk: action?.risk || '', ok, ms, source: extra.source || 'ui', ...(ok ? {} : { code: extra.code || 'error', message: cleanText(extra.message, 200) }), ...(extra.target ? { target: cleanText(extra.target, 120) } : {}) };
    try {
      await journalAdd(`plugins/history/${uid}.json`, entry, 100);
      await journalAdd('plugins/logs/recent.json', { ...entry, user: uid.slice(0, 8) }, 500);
    } catch {}
    void bump(mod.id, 'executions'); if (!ok) void bump(mod.id, 'errors');
  }

  /**
   * Runs one action for one person. Never throws: the result is { ok:true, data } | { ok:false, error } | { ok:false, needsConfirmation } | { ok:false, notConnected }.
   * Writes are never run on the first request: they come back as needsConfirmation and run only when the person confirms.
   */
  async function execute({ user, pluginId, actionId, input, confirmed = false, source = 'ui' }) {
    const started = now();
    const found = await findPlugin(pluginId);
    const mod = found?.mod;
    if (!mod || found.override.removed) return { ok: false, error: { code: 'unknown_plugin', message: 'That plugin does not exist.' }, status: 404 };
    const action = mod.actions.find(a => a.id === actionId);
    if (!action) return { ok: false, error: { code: 'unknown_action', message: `${mod.name} has no action called "${cleanText(actionId, 60)}".` }, status: 404 };
    if (found.override.enabled === false) return { ok: false, error: { code: 'plugin_disabled', message: `${mod.name} is switched off by the administrator.` }, status: 403 };
    if (mod.availability === 'planned') return { ok: false, error: { code: 'not_available', message: `${mod.name} is not available yet.` }, status: 501 };
    const uid = uidOf(user.email);
    let target = '';
    try {
      const prepared = mod.prepareInput ? mod.prepareInput(input) : input;
      const checked = validate(action.input, prepared);
      if (!checked.ok) throw new PluginError('invalid_input', `Invalid input: ${checked.errors.slice(0, 3).join('; ')}.`, 400);
      const clean = checked.value;
      target = clean.owner && clean.repo ? `${clean.owner}/${clean.repo}` : '';
      if (rateLimited(`${uid}:${mod.id}:${action.risk}`, action.risk === 'write' ? 10 : 40)) throw new PluginError('rate_limited', 'Too many plugin requests. Wait a minute and try again.', 429);
      if (!ready() || !vault.configured) throw new PluginError('plugins_unavailable', 'Plugins are not set up on this server yet.', 503);
      const rec = await readConnection(uid, mod.id);
      if (!rec) return { ok: false, notConnected: { pluginId: mod.id, name: mod.name }, error: { code: 'not_connected', message: `${mod.name} is not connected. Connect it first.` }, status: 409 };
      if (rec.status === 'needs_reconnect') return { ok: false, notConnected: { pluginId: mod.id, name: mod.name, reconnect: true }, error: { code: 'reauthorization_required', message: `${mod.name} needs to be reconnected.` }, status: 401 };
      if (action.risk === 'write' && !confirmed) {
        action.check?.(clean);
        await action.precheck?.(contextFor(uid, mod), clean);
        const summary = action.summarize ? action.summarize(clean) : `${action.title}`;
        const token = sign({ t: 'pconf', u: uid, p: mod.id, a: action.id, i: clean, n: crypto.randomUUID(), exp: now() + 10 * MINUTE });
        return { ok: false, needsConfirmation: { token, plugin: mod.id, action: action.id, title: action.title, summary: cleanText(summary, 400), ...(action.preview ? { preview: action.preview(clean) } : {}), ...(action.requireText ? { requireText: action.requireText(clean) } : {}), expiresInSeconds: 600 }, status: 202 };
      }
      const ctx = contextFor(uid, mod);
      const result = await action.execute(ctx, clean);
      const data = project(action.output, result);
      await record(uid, mod, action, true, now() - started, { source, target });
      return { ok: true, data, status: 200 };
    } catch (error) {
      const pub = publicError(error);
      if (!(error instanceof PluginError)) log.error?.('[plugins] unexpected error:', error?.message);
      if (error?.code !== 'rate_limited') await record(uid, mod, action, false, now() - started, { source, code: pub.code, message: pub.message, target });
      return { ok: false, error: pub, status: error instanceof PluginError ? error.status : 500, ...(pub.code === 'reauthorization_required' ? { notConnected: { pluginId: mod.id, name: mod.name, reconnect: true } } : {}) };
    }
  }

  async function confirm({ user, token, typed }) {
    const p = unsign(token);
    const uid = uidOf(user.email);
    if (!p || p.t !== 'pconf' || p.exp < now()) return { ok: false, error: { code: 'confirmation_expired', message: 'This confirmation expired. Ask again to get a new one.' }, status: 410 };
    if (p.u !== uid) return { ok: false, error: { code: 'forbidden', message: 'This confirmation belongs to a different account.' }, status: 403 };
    const required = modules.get(p.p)?.actions.find(a => a.id === p.a)?.requireText?.(p.i);
    if (required && String(typed || '').trim() !== required) return { ok: false, error: { code: 'confirmation_mismatch', message: `Type ${required} exactly to approve this. Nothing was changed.` }, status: 400 };
    if (usedConfirmations.has(p.n)) return { ok: false, error: { code: 'already_confirmed', message: 'This action was already confirmed.' }, status: 409 };
    usedConfirmations.set(p.n, p.exp);
    for (const [n, exp] of usedConfirmations) if (exp < now()) usedConfirmations.delete(n);
    return execute({ user, pluginId: p.p, actionId: p.a, input: p.i, confirmed: true, source: 'confirmed' });
  }

  /* ---------- OAuth connect / callback / disconnect ---------- */
  async function beginConnect({ user, pluginId }) {
    const found = await findPlugin(pluginId), mod = found?.mod;
    if (!mod || found.override.removed) throw new PluginError('unknown_plugin', 'That plugin does not exist.', 404);
    if (found.override.enabled === false) throw new PluginError('plugin_disabled', `${mod.name} is switched off by the administrator.`, 403);
    if (mod.availability === 'planned' || mod.auth.type !== 'oauth2') throw new PluginError('not_available', `${mod.name} cannot be connected yet.`, 501);
    if (!ready() || !vault.configured) throw new PluginError('plugins_unavailable', 'Plugins are not set up on this server yet (storage or PLUGIN_ENCRYPTION_KEY missing).', 503);
    if (!mod.oauth.configured(env)) throw new PluginError('plugin_misconfigured', `${mod.name} is not configured on this server yet.`, 503);
    const uid = uidOf(user.email);
    if (rateLimited(`connect:${uid}`, 10)) throw new PluginError('rate_limited', 'Too many connection attempts. Wait a minute.', 429);
    const nonce = crypto.randomBytes(24).toString('base64url');
    const exp = now() + 10 * MINUTE;
    await putJson(`plugins/oauth-state/${nonce}.json`, { uid, pluginId, exp });
    const state = sign({ t: 'pstate', p: pluginId, u: uid, n: nonce, exp });
    return { url: mod.oauth.authorizeUrl({ env, state, redirectUri: redirectUri(pluginId) }) };
  }

  /** Browser redirect from the provider. Identity comes only from the signed, single-use state; a missing or reused state is refused. */
  async function finishConnect({ pluginId, code, state, error, installationId }) {
    const back = (query) => `${siteUrl || ''}/plugins/${encodeURIComponent(pluginId)}/?${new URLSearchParams(query)}`;
    const mod = (await findPlugin(pluginId))?.mod;
    // Installing the app from its install link redirects here without our state. Nothing is exchanged or saved; just send the person back.
    if (mod && !state && installationId) return back({ installed: '1' });
    const s = unsign(state);
    if (!mod || !s || s.t !== 'pstate' || s.p !== pluginId) return back({ error: 'invalid_state' });
    let stored = null;
    try { stored = await getJson(`plugins/oauth-state/${s.n}.json`); } catch {}
    if (!stored || stored.uid !== s.u) return back({ error: 'invalid_state' });
    try { await deleteObject(`plugins/oauth-state/${s.n}.json`); } catch {}
    if (error || !code) return back({ error: error === 'access_denied' ? 'access_denied' : 'authorization_failed' });
    try {
      const { credentials, account } = await mod.oauth.exchange({ env, fetchImpl, code: String(code).slice(0, 200), redirectUri: redirectUri(pluginId), now });
      const previous = await readConnection(s.u, pluginId);
      await serial(connKey(s.u, pluginId), () => saveConnection(s.u, pluginId, { credentials, account, previous }));
      if (!previous) { void bump(pluginId, 'connected'); void bump(pluginId, 'connects'); }
      return back({ connected: '1' });
    } catch (e) {
      log.warn?.('[plugins] connect failed:', e?.code || e?.message);
      return back({ error: e instanceof PluginError ? e.code : 'authorization_failed' });
    }
  }

  async function disconnect({ user, pluginId }) {
    const found = await findPlugin(pluginId), mod = found?.mod;
    if (!mod) throw new PluginError('unknown_plugin', 'That plugin does not exist.', 404);
    const uid = uidOf(user.email);
    const rec = await readConnection(uid, pluginId);
    if (!rec) return { disconnected: true, wasConnected: false, revoked: false };
    let revoked = false;
    try { revoked = !!(mod.oauth?.revoke && await mod.oauth.revoke({ env, fetchImpl, credentials: vault.decrypt(rec.cred, aad(uid, pluginId)) })); } catch {}
    await deleteObject(connKey(uid, pluginId));
    void bump(pluginId, 'connected', -1); void bump(pluginId, 'disconnects');
    return { disconnected: true, wasConnected: true, revoked };
  }

  /* ---------- user-facing summaries ---------- */
  async function catalogFor(user) {
    const uid = uidOf(user.email);
    const [{ items, categories }, mine, stats] = await Promise.all([definitions(), connectedIds(uid), loadStats()]);
    const plugins = items.filter(x => x.override.enabled !== false || mine.includes(x.mod.id)).map(x => view(x, { connected: mine.includes(x.mod.id), installs: stats.byPlugin[x.mod.id]?.connected || 0 }));
    const popular = [...plugins].filter(p => p.availability === 'available' && p.installs > 0).sort((a, b) => b.installs - a.installs).slice(0, 4).map(p => p.id);
    return { plugins, categories, featured: plugins.filter(p => p.featured).map(p => p.id), popular, ready: ready() && vault.configured };
  }
  async function detailFor(user, pluginId) {
    const found = await findPlugin(pluginId);
    if (!found || found.override.removed) throw new PluginError('unknown_plugin', 'That plugin does not exist.', 404);
    const uid = uidOf(user.email);
    return view(found, { connected: (await connectedIds(uid)).includes(pluginId), installs: (await loadStats()).byPlugin[pluginId]?.connected || 0 });
  }
  async function statusFor(user, pluginId) {
    const found = await findPlugin(pluginId), mod = found?.mod;
    if (!mod) throw new PluginError('unknown_plugin', 'That plugin does not exist.', 404);
    const uid = uidOf(user.email);
    const rec = await readConnection(uid, pluginId);
    const base = publicConnection(rec);
    if (!rec || rec.status === 'needs_reconnect' || !mod.status) return base;
    try { return { ...base, details: await mod.status(contextFor(uid, mod)) }; }
    catch (error) { return { ...base, detailsError: publicError(error) }; }
  }
  /** Which plugins the chat may use for this person right now. */
  async function chatPlugins(user) {
    if (!ready() || !vault.configured) return [];
    const { items } = await definitions();
    const mine = await connectedIds(uidOf(user.email));
    return items.filter(x => x.mod.availability === 'available' && x.override.enabled !== false).map(x => ({ mod: x.mod, name: cleanText(x.override.name, 60) || x.mod.name, connected: mine.includes(x.mod.id) }));
  }

  /* ---------- HTTP: people ---------- */
  const reply = (res, code, body, cors, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(), ...headers }); res.end(JSON.stringify(body)); };
  const fail = (res, error, cors) => error instanceof PluginError ? reply(res, error.status, { error: error.message, code: error.code }, cors) : (log.error?.('[plugins] route error:', error?.message), reply(res, 500, { error: 'Plugins could not complete that request.', code: 'internal_error' }, cors));

  async function handle(req, res, u, { userOf, cors, readBody }) {
    const parts = u.pathname.split('/').filter(Boolean); // api plugins ...
    const [, , a, b, c] = parts;
    try {
      if (req.method === 'GET' && b === 'callback' && a) {
        const location = await finishConnect({ pluginId: a, code: u.searchParams.get('code'), state: u.searchParams.get('state'), error: u.searchParams.get('error'), installationId: u.searchParams.get('installation_id') });
        res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end();
      }
      const user = await userOf(req);
      if (!user) return reply(res, 401, { error: 'Please sign in to use plugins.' }, cors);
      if (req.method === 'GET' && !a) return reply(res, 200, await catalogFor(user), cors);
      if (req.method === 'GET' && a === 'history') return reply(res, 200, { history: await journalRead(`plugins/history/${uidOf(user.email)}.json`, 100) }, cors);
      if (req.method === 'POST' && a === 'confirm') {
        const body = await readBody(req, 300000); // the signed token carries the code being confirmed
        const out = await confirm({ user, token: String(body.token || ''), typed: body.typed });
        return reply(res, out.status || 200, out, cors);
      }
      if (!a) return reply(res, 404, { error: 'Not found.' }, cors);
      if (req.method === 'GET' && !b) return reply(res, 200, await detailFor(user, a), cors);
      if (req.method === 'GET' && b === 'status') return reply(res, 200, await statusFor(user, a), cors);
      if (req.method === 'POST' && b === 'connect') return reply(res, 200, await beginConnect({ user, pluginId: a }), cors);
      if (req.method === 'POST' && b === 'disconnect') return reply(res, 200, await disconnect({ user, pluginId: a }), cors);
      if (req.method === 'POST' && b === 'actions' && c) {
        const body = await readBody(req, 60000);
        const out = await execute({ user, pluginId: a, actionId: c, input: body.input, source: 'ui' });
        return reply(res, out.status || 200, out, cors);
      }
      return reply(res, 404, { error: 'Not found.' }, cors);
    } catch (error) { return fail(res, error, cors); }
  }

  /* ---------- HTTP: administrators (never touches credentials) ---------- */
  async function handleAdmin(req, res, u, actor, { readBody, cors, audit }) {
    if (!u.pathname.startsWith('/api/admin/plugins')) return false;
    const parts = u.pathname.split('/').filter(Boolean); // api admin plugins [x] [y]
    const x = parts[3], y = parts[4];
    try {
      if (req.method === 'GET' && !x) {
        const { items, categories } = await definitions({ includeRemoved: true });
        const stats = await loadStats();
        return reply(res, 200, { ready: ready(), encryptionConfigured: vault.configured, categories, plugins: items.map(i => view(i, { stats: stats.byPlugin[i.mod.id] || { connected: 0, connects: 0, disconnects: 0, executions: 0, errors: 0 } })) }, cors), true;
      }
      if (req.method === 'GET' && x === 'logs') {
        const all = await journalRead('plugins/logs/recent.json', 500);
        const plugin = u.searchParams.get('plugin'), only = u.searchParams.get('ok');
        const logs = all.filter(l => (!plugin || l.plugin === plugin) && (only === null || String(l.ok) === only)).slice(0, Math.min(200, Number(u.searchParams.get('limit')) || 100));
        return reply(res, 200, { logs }, cors), true;
      }
      if (req.method === 'POST' && x === 'recount') {
        const counts = {};
        let token = '';
        do { const page = await listKeys('plugins/connections/', token, 1000); for (const key of page.keys || []) { const id = key.split('/').pop().replace(/\.json$/, ''); counts[id] = (counts[id] || 0) + 1; } token = page.truncated ? page.nextToken || '' : ''; } while (token);
        await serial('stats', async () => { const stats = await loadStats(); for (const id of new Set([...Object.keys(stats.byPlugin), ...Object.keys(counts)])) (stats.byPlugin[id] ||= { connected: 0, connects: 0, disconnects: 0, executions: 0, errors: 0 }).connected = counts[id] || 0; await putJson('plugins/stats.json', stats); });
        await audit?.(actor, 'plugins.recount', 'plugins', 'ok');
        return reply(res, 200, { counts }, cors), true;
      }
      if (x === 'categories') {
        if (req.method === 'POST') {
          const body = await readBody(req, 4000);
          const id = cleanText(body.id, 40).toLowerCase(), name = cleanText(body.name, 60);
          if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(id) || name.length < 2) return reply(res, 400, { error: 'A category needs an id (letters, digits, dashes) and a name.' }, cors), true;
          if (CATEGORIES.some(cat => cat.id === id)) return reply(res, 409, { error: 'That category already exists.' }, cors), true;
          await saveConfig(config => { const hit = config.categories.find(cat => cat.id === id); if (hit) hit.name = name; else config.categories.push({ id, name }); });
          await audit?.(actor, 'plugins.category.save', id, 'ok');
          return reply(res, 200, { ok: true }, cors), true;
        }
        if (req.method === 'DELETE' && y) {
          const { items } = await definitions({ includeRemoved: true });
          if (items.some(i => (i.override.category || i.mod.category) === y)) return reply(res, 409, { error: 'Move the plugins out of this category first.' }, cors), true;
          await saveConfig(config => { config.categories = config.categories.filter(cat => cat.id !== y); });
          await audit?.(actor, 'plugins.category.delete', y, 'ok');
          return reply(res, 200, { ok: true }, cors), true;
        }
      }
      if (req.method === 'POST' && !x) {
        const body = await readBody(req, 20000);
        const def = body.definition || {};
        const entry = { id: cleanText(def.id, 41).toLowerCase(), name: cleanText(def.name, 60), description: cleanText(def.description, 600), version: cleanText(def.version, 20) || '0.1.0', icon: cleanText(def.icon, 40) || 'api', category: cleanText(def.category, 40) || 'custom', homepage: /^https:\/\//.test(def.homepage || '') ? cleanText(def.homepage, 200) : '', auth: { type: ['oauth2', 'api_key', 'none', 'mcp'].includes(def.auth?.type) ? def.auth.type : 'none' }, permissions: [], actions: [] };
        const problems = validateDefinition({ ...entry, availability: 'planned' });
        if (problems.length) return reply(res, 400, { error: problems[0], problems }, cors), true;
        if (modules.has(entry.id)) return reply(res, 409, { error: 'A built-in plugin already uses that id.' }, cors), true;
        const { categories } = await definitions();
        if (!categories.some(cat => cat.id === entry.category)) return reply(res, 400, { error: 'Pick an existing category.' }, cors), true;
        let clash = false;
        await saveConfig(config => { if (config.custom.some(c => c.id === entry.id)) clash = true; else config.custom.push(entry); });
        if (clash) return reply(res, 409, { error: 'A plugin with that id already exists.' }, cors), true;
        await audit?.(actor, 'plugins.add', entry.id, 'ok');
        return reply(res, 201, { ok: true, id: entry.id, note: 'Saved as a listing. It cannot run until a handler module exists.' }, cors), true;
      }
      if (x && y === 'health' && req.method === 'POST') {
        const found = await findPlugin(x);
        if (!found) return reply(res, 404, { error: 'That plugin does not exist.' }, cors), true;
        const mod = found.mod;
        const result = mod.health ? await mod.health({ env, fetchImpl }) : { ok: mod.availability !== 'planned', checks: [{ name: 'Handler installed', ok: mod.availability !== 'planned', detail: mod.availability === 'planned' ? 'No handler module is installed for this plugin.' : '' }] };
        result.checks.push({ name: 'Credential encryption key set', ok: vault.configured, detail: vault.configured ? '' : 'Set PLUGIN_ENCRYPTION_KEY (32 bytes, hex or base64).' }, { name: 'Storage ready', ok: !!ready(), detail: ready() ? '' : 'Backblaze storage is not configured.' });
        result.ok = result.checks.every(check => check.ok);
        await audit?.(actor, 'plugins.health', x, result.ok ? 'ok' : 'failed');
        return reply(res, 200, result, cors), true;
      }
      if (x && req.method === 'PUT' && !y) {
        const found = await findPlugin(x);
        if (!found) return reply(res, 404, { error: 'That plugin does not exist.' }, cors), true;
        const body = await readBody(req, 8000);
        const { categories } = await definitions();
        if (body.category !== undefined && !categories.some(cat => cat.id === body.category)) return reply(res, 400, { error: 'Pick an existing category.' }, cors), true;
        await saveConfig(config => {
          const o = (config.overrides[x] ||= {});
          for (const key of ['enabled', 'featured', 'removed']) if (typeof body[key] === 'boolean') o[key] = body[key];
          if (typeof body.name === 'string') o.name = cleanText(body.name, 60);
          if (typeof body.description === 'string') o.description = cleanText(body.description, 600);
          if (typeof body.category === 'string') o.category = body.category;
        });
        await audit?.(actor, 'plugins.update', x, 'ok', { fields: Object.keys(body).filter(k => ['enabled', 'featured', 'removed', 'name', 'description', 'category'].includes(k)) });
        return reply(res, 200, { ok: true }, cors), true;
      }
      if (x && req.method === 'DELETE' && !y) {
        const found = await findPlugin(x);
        if (!found) return reply(res, 404, { error: 'That plugin does not exist.' }, cors), true;
        await saveConfig(config => { if (found.custom) { config.custom = config.custom.filter(c => c.id !== x); delete config.overrides[x]; } else (config.overrides[x] ||= {}).removed = true; });
        await audit?.(actor, 'plugins.remove', x, 'ok', { builtIn: !found.custom });
        return reply(res, 200, { ok: true, note: found.custom ? 'Removed.' : 'Removed from the marketplace. Connected users keep their connection until they disconnect; restore it any time.' }, cors), true;
      }
      return reply(res, 404, { error: 'Not found.' }, cors), true;
    } catch (error) { return fail(res, error, cors), true; }
  }

  return { handle, handleAdmin, execute, confirm, chatPlugins, catalogFor, definitions, flush, uidOf, vault, modules, _stats: loadStats };
}
