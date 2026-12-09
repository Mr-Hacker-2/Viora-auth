/* Who has been into /admin, and from where. The first request from an address that has not been seen before is written to the
   admin audit log, and so is the location the administrator's browser reports (or that it was not shared). An address comes from
   the proxy headers and a location from the browser, so both are records to review, not proof of who someone is. */
import { cleanLocation } from './visitor.js';

const KEY = 'admin/known-ips.json';
const MAX_KNOWN = 100;
const STATUSES = new Set(['shared', 'denied', 'unavailable']);

export function createAdminAccess({ b2Ready, getJson, putJson, audit, now = () => new Date().toISOString() }) {
  let known = null; // ip -> { ip, firstAt, locationAt }
  let queue = Promise.resolve();
  const serial = task => { const run = queue.then(task); queue = run.catch(() => {}); return run; };

  async function load() {
    if (known) return known;
    // A failed read throws and is retried next time; it must never be taken to mean "nothing is known" and overwrite the list.
    const saved = b2Ready() ? await getJson(KEY) : null;
    known = new Map((saved?.ips || []).filter(e => e?.ip).map(e => [e.ip, e]));
    return known;
  }
  const save = async () => { if (b2Ready()) await putJson(KEY, { ips: [...known.values()].slice(-MAX_KNOWN) }); };

  /** Call on every admin request. Cheap once the address is known. */
  const seen = (actor, ip, userAgent = '') => serial(async () => {
    if (!ip) return { newIp: false, askLocation: false };
    const map = await load();
    const entry = map.get(ip);
    if (entry) return { newIp: false, askLocation: !entry.locationAt };
    map.set(ip, { ip, firstAt: now() });
    await audit(actor, 'admin_new_ip', ip, 'success', { ip, browser: String(userAgent).slice(0, 200) });
    await save();
    return { newIp: true, askLocation: true };
  });

  /** What the browser answered when asked for its location. Logged at every sign-in, and once for a new address. */
  const checkin = (actor, ip, body = {}) => serial(async () => {
    const map = await load();
    const entry = map.get(ip);
    const signIn = body.signIn === true;
    if (!signIn && entry?.locationAt) return { recorded: false };
    const location = cleanLocation(body.location);
    const status = location ? 'shared' : STATUSES.has(body.status) && body.status !== 'shared' ? body.status : 'unavailable';
    await audit(actor, signIn ? 'admin_signin_location' : 'admin_new_ip_location', ip || 'unknown', 'success', { ip, locationStatus: status, ...(location ? { location } : {}) });
    if (entry) { entry.locationAt = now(); await save(); }
    return { recorded: true };
  });

  return { seen, checkin };
}
