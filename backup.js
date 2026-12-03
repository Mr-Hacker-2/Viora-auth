// Two-destination backups of the private Backblaze bucket that holds Viora's live data.
//
//   source       the primary account's bucket (everything except backups/)
//   destinations "primary"   backups/ inside that same bucket
//                "secondary" backups/ inside a bucket in a second Backblaze account
//
// Each destination is written independently, so one failing never stops the other. Every run gets a new
// snapshot ID, nothing is ever deleted, and a snapshot's manifest is written only after every file has been
// downloaded again and matched by SHA-256. No manifest means the snapshot is not usable.
//
// Nothing here runs unless BACKUP_ENABLED=true. The secondary also needs B2_SECONDARY_ENABLED=true.
// Results carry short codes only: never credentials, bucket names, endpoints or object names.
import crypto from 'node:crypto';
import { createBackupClient } from './b2.js';

const ROOT = 'backups/';
const MANIFESTS = ROOT + 'v1/manifests/';
const dataPrefix = id => ROOT + 'v1/data/' + id + '/';
const manifestKey = id => MANIFESTS + id + '.json';
const SNAPSHOT_ID = /^\d{8}T\d{9}Z-[a-f0-9]{6}$/;
/** Names only. Their values are secrets and are never copied anywhere. */
const CONFIG_NAMES = /^(B2_|BACKUP_|NVIDIA_|GOOGLE_|ADMIN_|TOKEN_SECRET$|BASE_URL$|SITE_URL$|ALLOWED_EXT$|CREDITS_ENFORCED$|GROQ_|GITHUB_TOKEN$|GRAVATAR_)/;

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
/** On when explicitly enabled, or when its credentials are set and it was not explicitly switched off. */
export const secondaryEnabled = env => {
  const flag = String(env.B2_SECONDARY_ENABLED ?? env.B2_BACKUP_ENABLED ?? '').trim();
  if (flag) return isOn(flag);
  return Boolean(String(env.B2_SECONDARY_KEY_ID || env.B2_BACKUP_KEY_ID || '').trim());
};
const isOn = value => /^(1|true|yes|on)$/i.test(String(value || '').trim());
const createdAt = id => `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}:${id.slice(13, 15)}.${id.slice(15, 18)}Z`;

export function errorCode(error) {
  if (error?.code && /^[a-z_]+$/.test(error.code)) return error.code;
  const status = Number((String(error?.message).match(/^B2 \w+ (\d{3})/) || [])[1]);
  if (status === 401 || status === 403) return 'access_denied_or_cap_reached';
  if (status === 404) return 'bucket_not_found';
  if (status) return 'provider_error_' + status;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout';
  return 'unreachable';
}
const fail = code => Object.assign(new Error(code), { code });

async function listAll(client, prefix) {
  const keys = [];
  let token = '';
  do {
    const page = await client.list(prefix, token);
    keys.push(...page.keys);
    if (page.truncated && !page.nextToken) throw fail('listing_incomplete');
    token = page.truncated ? page.nextToken : '';
  } while (token);
  return keys;
}

const snapshotIds = async client => (await listAll(client, MANIFESTS))
  .map(key => key.slice(MANIFESTS.length, -'.json'.length)).filter(id => SNAPSHOT_ID.test(id)).sort();

/** Write, then download again and compare. Throws unless the stored bytes are exactly what was sent. */
async function putVerified(client, key, body, contentType) {
  await client.put(key, body, contentType);
  const stored = await client.get(key);
  if (!stored || stored.body.length !== body.length || sha256(stored.body) !== sha256(body)) throw fail('verification_mismatch');
}

/** Download a snapshot and check every file against its manifest. onFile receives each verified file. */
export async function readSnapshot(client, requested = 'latest', onFile = async () => {}) {
  const id = requested === 'latest' ? (await snapshotIds(client)).at(-1) : requested;
  if (!id) throw fail('no_backup_yet');
  if (!SNAPSHOT_ID.test(id)) throw fail('invalid_snapshot_id');
  const stored = await client.get(manifestKey(id));
  if (!stored) throw fail('manifest_missing');
  let manifest;
  try { manifest = JSON.parse(stored.body.toString('utf8')); } catch { throw fail('manifest_unreadable'); }
  if (manifest?.id !== id || !Array.isArray(manifest.files) || !manifest.files.length) throw fail('manifest_unreadable');
  let checked = 0, damaged = 0;
  for (const file of manifest.files) {
    const object = await client.get(dataPrefix(id) + file.key);
    if (!object || object.body.length !== file.size || sha256(object.body) !== file.sha256) { damaged += 1; continue; }
    await onFile(file, object.body);
    checked += 1;
  }
  return { snapshot: id, createdAt: createdAt(id), files: manifest.files.length, checked, damaged, ok: damaged === 0 };
}

export function createBackupService({ env = process.env, clients, now = () => new Date(), log = console } = {}) {
  const primary = clients?.primary || createBackupClient('B2_', env);
  const secondary = clients?.secondary || createBackupClient('B2_SECONDARY_', env);
  const enabled = isOn(env.BACKUP_ENABLED);
  const intervalHours = Math.max(0, Number(env.BACKUP_INTERVAL_HOURS) || 0);

  const destinations = [
    { id: 'primary', label: 'Primary Backblaze account', client: primary, switchedOn: true },
    { id: 'secondary', label: 'Secondary Backblaze account', client: secondary, switchedOn: secondaryEnabled(env) }
  ];
  /** 'ready', 'disabled', 'not_configured' or 'same_as_primary'. */
  const setup = destination => {
    if (destination.client.missing?.length) return 'not_configured';
    if (!destination.switchedOn) return 'disabled';
    if (destination.id === 'secondary' && secondary.sharesAccountWith?.(primary)) return 'same_as_primary';
    return 'ready';
  };

  const history = { primary: {}, secondary: {} };
  let running = false, lastRun = null, lastAttemptAt = 0;

  async function run() {
    if (!enabled) throw fail('backups_disabled');
    if (running) throw fail('already_running');
    running = true;
    const started = now();
    lastAttemptAt = started.getTime();
    const id = started.toISOString().replace(/[-:.]/g, '') + '-' + crypto.randomBytes(3).toString('hex');
    const targets = destinations.filter(destination => setup(destination) === 'ready').map(destination => ({ ...destination, error: '' }));
    const alive = () => targets.filter(target => !target.error);
    const drop = (target, error) => {
      if (target.error) return;
      target.error = errorCode(error);
      log.error(`[backup] ${target.id} destination failed: ${target.error}`);
    };
    const files = [];
    let skipped = 0, sourceError = '';
    try {
      if (!targets.length) throw fail('no_destination_ready');
      // Never write into a snapshot that already holds anything.
      for (const target of targets) {
        try { if ((await target.client.list(dataPrefix(id), '', 1)).keys.length || await target.client.get(manifestKey(id))) throw fail('snapshot_already_exists'); }
        catch (error) { drop(target, error); }
      }
      try {
        const keys = (await listAll(primary, '')).filter(key => !key.startsWith(ROOT));
        if (!keys.length) throw fail('source_empty'); // an empty "successful" backup would hide a wrong or wiped bucket
        for (const key of keys) {
          if (!alive().length) break;
          const object = await primary.get(key);
          if (!object) { skipped += 1; continue; } // removed since it was listed
          await Promise.all(alive().map(async target => {
            const path = dataPrefix(id) + key;
            try {
              await putVerified(target.client, path, object.body, object.contentType)
                .catch(() => putVerified(target.client, path, object.body, object.contentType));
            } catch (error) { drop(target, error); }
          }));
          files.push({ key, size: object.body.length, sha256: sha256(object.body), contentType: object.contentType });
        }
        if (alive().length && !files.length) throw fail('source_empty');
      } catch (error) {
        sourceError = errorCode(error);
        log.error(`[backup] could not read the live data: ${sourceError}`);
      }
      if (!sourceError) {
        const manifest = Buffer.from(JSON.stringify({
          version: 1, id, createdAt: createdAt(id), files, skipped,
          environmentVariableNames: Object.keys(env).filter(name => CONFIG_NAMES.test(name)).sort()
        }));
        await Promise.all(alive().map(async target => {
          try { await putVerified(target.client, manifestKey(id), manifest, 'application/json'); }
          catch (error) { drop(target, error); }
        }));
      }
      const results = destinations.map(destination => {
        const target = targets.find(item => item.id === destination.id);
        if (!target) return { id: destination.id, result: 'skipped', reason: setup(destination) };
        const error = target.error || (sourceError ? 'source_' + sourceError.replace(/^source_/, '') : '');
        const outcome = error ? { result: 'failed', reason: error } : { result: 'verified' };
        history[destination.id].lastAttempt = { at: createdAt(id), ...outcome };
        return { id: destination.id, ...outcome };
      });
      const good = results.filter(item => item.result === 'verified').length;
      lastRun = { snapshot: id, startedAt: createdAt(id), finishedAt: now().toISOString(), outcome: !good ? 'failed' : good === targets.length ? 'ok' : 'partial', files: files.length, skipped, destinations: results };
      log.log(`[backup] finished: ${lastRun.outcome}, ${files.length} files`);
      return lastRun;
    } catch (error) {
      lastRun = { snapshot: id, startedAt: createdAt(id), finishedAt: now().toISOString(), outcome: 'failed', reason: errorCode(error), files: 0, destinations: [] };
      return lastRun;
    } finally { running = false; }
  }

  /** Restore drill: downloads one destination's latest snapshot and checks every file. Writes nothing. */
  async function verify(destinationId) {
    const destination = destinations.find(item => item.id === destinationId);
    if (!destination) throw fail('unknown_destination');
    if (setup(destination) !== 'ready') throw fail(setup(destination));
    let result;
    try { result = await readSnapshot(destination.client); }
    catch (error) { result = { ok: false, reason: errorCode(error) }; }
    history[destination.id].lastRestoreTest = { at: now().toISOString(), ...result };
    return history[destination.id].lastRestoreTest;
  }

  async function status() {
    const report = await Promise.all(destinations.map(async destination => {
      const state = setup(destination);
      const row = { id: destination.id, label: destination.label, state, missing: destination.client.missing || [], latestBackup: null, ...history[destination.id] };
      if (state !== 'ready') return row;
      try {
        const latest = (await snapshotIds(destination.client)).at(-1);
        row.state = 'reachable';
        if (latest) row.latestBackup = { snapshot: latest, createdAt: createdAt(latest) };
      } catch (error) { row.state = 'unreachable'; row.reason = errorCode(error); }
      return row;
    }));
    return { enabled, running, intervalHours, lastRun, destinations: report, checkedAt: now().toISOString() };
  }

  /** Runs a backup when the newest one (or the last attempt) is older than the interval. */
  async function runIfDue() {
    if (!enabled || !intervalHours || running) return null;
    const due = since => now().getTime() - since >= intervalHours * 3600e3;
    if (lastAttemptAt && !due(lastAttemptAt)) return null;
    const dates = (await status()).destinations.map(row => Date.parse(row.latestBackup?.createdAt || '') || 0);
    return due(Math.max(0, ...dates)) ? run() : null;
  }

  function startSchedule() {
    if (!enabled || !intervalHours) return null;
    const tick = () => runIfDue().catch(error => log.error('[backup] scheduled run failed: ' + errorCode(error)));
    const first = setTimeout(tick, 60e3); first.unref?.();
    const timer = setInterval(tick, 15 * 60e3); timer.unref?.();
    return timer;
  }

  return { run, verify, status, runIfDue, startSchedule, isEnabled: () => enabled, isRunning: () => running };
}
