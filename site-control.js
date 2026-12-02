/* Site announcements, the maintenance notice and the anonymous feedback inbox.

   Public routes (no sign-in):
     GET  /api/site/notices   the banners to show on every Viora page (only ones that are live right now)
     POST /api/feedback       an anonymous message from the help page. No email, account or IP address is stored with it.
   Admin routes (the caller has already been authorized by handleAdmin):
     GET  /api/admin/site            POST /api/admin/site              read / replace the announcements and maintenance notice
     GET  /api/admin/feedback        POST /api/admin/feedback/update   POST /api/admin/feedback/delete

   Data lives in the private bucket: site/config.json and feedback/<id>.json. */
import crypto from 'node:crypto';

export const CONFIG_KEY = 'site/config.json';
export const FEEDBACK_PREFIX = 'feedback/';
export const KINDS = ['info', 'success', 'warning', 'critical'];
export const FEEDBACK_KINDS = ['bug', 'idea', 'question', 'praise'];
export const FEEDBACK_STATUSES = ['new', 'in_progress', 'resolved', 'archived'];
const MAX_ANNOUNCEMENTS = 20, MAX_FEEDBACK_LIST = 200;

const clip = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);
const oneLine = (v, n) => clip(v, n * 2).replace(/\s+/g, ' ').slice(0, n);
const httpUrl = v => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href.slice(0, 500) : ''; } catch { return ''; } };
const isoOrEmpty = v => { if (!v) return ''; const t = Date.parse(String(v)); return Number.isFinite(t) ? new Date(t).toISOString() : ''; };
const newId = () => crypto.randomBytes(6).toString('hex');

export const emptyConfig = () => ({ announcements: [], maintenance: { on: false, message: '' }, updatedAt: null });

/** Turn whatever the admin page sent into a safe, bounded config. Unknown fields are dropped. */
export function cleanConfig(input) {
  const src = input && typeof input === 'object' ? input : {};
  const seen = new Set(), announcements = [];
  for (const a of (Array.isArray(src.announcements) ? src.announcements : []).slice(0, MAX_ANNOUNCEMENTS)) {
    if (!a || typeof a !== 'object') continue;
    const message = oneLine(a.message, 300);
    if (!message) continue;
    let id = /^[a-z0-9-]{4,40}$/i.test(String(a.id || '')) ? String(a.id) : newId();
    if (seen.has(id)) id = newId();
    seen.add(id);
    announcements.push({
      id, message, title: oneLine(a.title, 80), kind: KINDS.includes(a.kind) ? a.kind : 'info',
      linkUrl: httpUrl(a.linkUrl), linkLabel: oneLine(a.linkLabel, 40),
      startsAt: isoOrEmpty(a.startsAt), endsAt: isoOrEmpty(a.endsAt),
      active: a.active !== false, dismissible: a.dismissible !== false
    });
  }
  const m = src.maintenance && typeof src.maintenance === 'object' ? src.maintenance : {};
  const message = oneLine(m.message, 300);
  return { announcements, maintenance: { on: m.on === true && !!message, message }, updatedAt: null };
}

export function isLive(a, now = Date.now()) {
  if (a.active === false) return false;
  if (a.startsAt && Date.parse(a.startsAt) > now) return false;
  if (a.endsAt && Date.parse(a.endsAt) <= now) return false;
  return true;
}

/** What visitors may see: only live announcements, nothing about schedules or who edited them. */
export function publicNotices(config, now = Date.now()) {
  const c = config || emptyConfig();
  return {
    maintenance: { on: !!(c.maintenance && c.maintenance.on && c.maintenance.message), message: c.maintenance && c.maintenance.message || '' },
    announcements: (c.announcements || []).filter(a => isLive(a, now)).map(({ id, message, title, kind, linkUrl, linkLabel, dismissible }) => ({ id, message, title, kind, linkUrl, linkLabel, dismissible }))
  };
}

/** Validate a feedback submission. Returns { error } or { item }. */
export function cleanFeedback(body, now = new Date()) {
  const b = body && typeof body === 'object' ? body : {};
  const message = clip(b.message, 2000);
  if (message.length < 10) return { error: 'Please write at least a sentence so we can act on it.' };
  const kind = FEEDBACK_KINDS.includes(b.kind) ? b.kind : 'idea';
  let page = '';
  try { const u = new URL(String(b.page || '')); if (u.protocol === 'https:' || u.protocol === 'http:') page = u.origin + u.pathname; } catch { /* page is optional */ }
  const id = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + newId();
  return { item: { id, kind, message, page: page.slice(0, 300), status: 'new', note: '', createdAt: now.toISOString() } };
}

export const feedbackCounts = items => { const counts = {}; for (const f of items) counts[f.status] = (counts[f.status] || 0) + 1; return counts; };
const feedbackKey = id => FEEDBACK_PREFIX + id + '.json';
const validId = id => /^\d{14}-[a-f0-9]{12}$/.test(String(id || ''));

export function createSiteControl({ b2Ready, getJson, putJson, listKeys, deleteObject, readBody, audit, cors, json, now = () => Date.now() }) {
  let cache = null;
  const loadConfig = async ({ fresh = false } = {}) => {
    if (!fresh && cache && cache.until > now()) return cache.config;
    const stored = await getJson(CONFIG_KEY);
    const config = stored ? { ...cleanConfig(stored), updatedAt: stored.updatedAt || null } : emptyConfig();
    cache = { config, until: now() + 30e3 };
    return config;
  };
  const hits = new Map();
  const tooMany = ip => {
    const t = now(), list = (hits.get(ip) || []).filter(x => t - x < 3600e3);
    list.push(t); hits.set(ip, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(x => t - x < 3600e3)) hits.delete(k);
    return list.length > 6;
  };

  async function handlePublic(req, res, u, { ip = '' } = {}) {
    if (req.method === 'GET' && u.pathname === '/api/site/notices') {
      let config = null;
      try { if (b2Ready()) config = await loadConfig(); } catch { /* never break pages because the banner could not load */ }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30', ...cors() });
      res.end(JSON.stringify(publicNotices(config, now())));
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/feedback') {
      let body;
      try { body = await readBody(req, 8000); } catch { json(res, 400, { error: 'Could not read your feedback.' }); return true; }
      if (typeof body.website === 'string' && body.website.trim()) { json(res, 200, { ok: true }); return true; } // honeypot: pretend it worked
      if (tooMany(ip || 'unknown')) { json(res, 429, { error: 'You have sent several messages already. Please try again later.' }); return true; }
      const { error, item } = cleanFeedback(body, new Date(now()));
      if (error) { json(res, 400, { error }); return true; }
      if (!b2Ready()) { json(res, 503, { error: 'Feedback is not available right now. Please try again later.' }); return true; }
      try { await putJson(feedbackKey(item.id), item); }
      catch { json(res, 503, { error: 'Could not save your feedback. Please try again shortly.' }); return true; }
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  async function handleAdmin(req, res, u, actor) {
    const path = u.pathname;
    if (path !== '/api/admin/site' && !path.startsWith('/api/admin/feedback')) return false;
    if (!b2Ready()) { json(res, 503, { error: 'Storage is not configured, so this cannot be saved or loaded.' }); return true; }
    if (req.method === 'GET' && path === '/api/admin/site') {
      try { json(res, 200, { config: await loadConfig({ fresh: true }) }); }
      catch { json(res, 503, { error: 'Site settings could not be read from storage.' }); }
      return true;
    }
    if (req.method === 'POST' && path === '/api/admin/site') {
      let body; try { body = await readBody(req, 60000); } catch { json(res, 400, { error: 'Invalid request.' }); return true; }
      const config = { ...cleanConfig(body), updatedAt: new Date(now()).toISOString() };
      try {
        await putJson(CONFIG_KEY, { ...config, updatedBy: actor });
        cache = { config, until: now() + 30e3 };
        await audit(actor, 'site_settings_saved', 'announcements and maintenance', 'success', { announcements: config.announcements.length, maintenance: config.maintenance.on });
        json(res, 200, { config });
      } catch { json(res, 503, { error: 'Site settings could not be saved. Nothing was changed.' }); }
      return true;
    }
    if (req.method === 'GET' && path === '/api/admin/feedback') {
      try {
        const keys = [];
        let token = '';
        for (let page = 0; page < 20; page++) {
          const got = await listKeys(FEEDBACK_PREFIX, token, 1000);
          keys.push(...got.keys);
          if (!got.truncated || !got.nextToken) break;
          token = got.nextToken;
        }
        const newest = keys.filter(k => k.endsWith('.json')).sort().reverse();
        const items = [];
        for (let i = 0; i < Math.min(newest.length, MAX_FEEDBACK_LIST); i += 25) {
          const batch = await Promise.all(newest.slice(i, Math.min(i + 25, MAX_FEEDBACK_LIST)).map(k => getJson(k).catch(() => null)));
          items.push(...batch.filter(Boolean));
        }
        const feedback = items.map(f => ({ id: f.id, kind: f.kind, message: f.message, page: f.page || '', status: FEEDBACK_STATUSES.includes(f.status) ? f.status : 'new', note: f.note || '', createdAt: f.createdAt }));
        json(res, 200, { feedback, counts: feedbackCounts(feedback), total: newest.length, shown: feedback.length });
      } catch { json(res, 503, { error: 'Feedback could not be read from storage.' }); }
      return true;
    }
    if (req.method === 'POST' && (path === '/api/admin/feedback/update' || path === '/api/admin/feedback/delete')) {
      let body; try { body = await readBody(req, 6000); } catch { json(res, 400, { error: 'Invalid request.' }); return true; }
      if (!validId(body.id)) { json(res, 400, { error: 'A valid feedback id is required.' }); return true; }
      try {
        const key = feedbackKey(body.id), item = await getJson(key);
        if (!item) { json(res, 404, { error: 'That feedback message no longer exists.' }); return true; }
        if (path.endsWith('/delete')) {
          await deleteObject(key);
          await audit(actor, 'feedback_deleted', body.id, 'success', {});
          json(res, 200, { ok: true });
          return true;
        }
        if (!FEEDBACK_STATUSES.includes(body.status)) { json(res, 400, { error: 'Choose a valid status.' }); return true; }
        const next = { ...item, status: body.status, note: clip(body.note, 2000), updatedAt: new Date(now()).toISOString() };
        await putJson(key, next);
        await audit(actor, 'feedback_updated', body.id, 'success', { status: next.status });
        json(res, 200, { ok: true, item: { id: next.id, kind: next.kind, message: next.message, page: next.page || '', status: next.status, note: next.note, createdAt: next.createdAt } });
      } catch { json(res, 503, { error: 'That change could not be saved.' }); }
      return true;
    }
    return false;
  }
  return { handlePublic, handleAdmin, loadConfig };
}
