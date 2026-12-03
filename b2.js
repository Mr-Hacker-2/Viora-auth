// Backblaze B2 storage through its S3-compatible API. No dependencies: requests are signed with AWS SigV4.
//
// Render environment variables:
//   B2_KEY_ID    application key ID          (Backblaze: App Keys → keyID)
//   B2_APP_KEY   application key secret
//   B2_BUCKET    bucket name (keep the bucket PRIVATE)
//   B2_ENDPOINT  e.g. https://s3.us-west-004.backblazeb2.com  (shown on the bucket page as "Endpoint")
//   B2_REGION    optional; read from B2_ENDPOINT when omitted (the "us-west-004" part)
import crypto from 'node:crypto';

// Trim: a space or newline pasted along with a value breaks the signature or the request.
const [B2_KEY_ID, B2_APP_KEY, B2_BUCKET] = ['B2_KEY_ID', 'B2_APP_KEY', 'B2_BUCKET'].map(name => (process.env[name] || '').trim());
const ENDPOINT = (process.env.B2_ENDPOINT || '').trim().replace(/\/+$/, '');
const REGION = (process.env.B2_REGION || '').trim() ||
  (ENDPOINT.match(/(?:s3\.|s3-)([^.]+)\.backblazeb2\.com/) || [])[1] || '';

export const b2Ready = () => {
  if (!B2_KEY_ID || !B2_APP_KEY || !B2_BUCKET || !ENDPOINT || !REGION) return false;
  try {
    const url = new URL(ENDPOINT);
    return (url.protocol === 'https:' || url.protocol === 'http:') && Boolean(url.host);
  } catch {
    return false;
  }
};

const sha256 = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const decodeXml = value => String(value).replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/gi, (entity, decimal, hexadecimal, named) => {
  if (decimal) {
    const codePoint = Number(decimal);
    return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
  }
  if (hexadecimal) {
    const codePoint = parseInt(hexadecimal, 16);
    return codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
  }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[named.toLowerCase()] ?? entity;
});

const awsEncode = value => encodeURIComponent(String(value)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
/** One signed request, no retry. */
async function sendOnce(config, method, key, body, queryParams, contentType) {
  const { keyId: B2_KEY_ID, appKey: B2_APP_KEY, bucket: B2_BUCKET, endpoint: ENDPOINT, region: REGION, timeoutMs = 10000 } = config;
  const host = new URL(ENDPOINT).host;
  const objectParts = key ? key.split('/') : [];
  const path = '/' + [B2_BUCKET, ...objectParts].map(awsEncode).join('/');
  const query = queryParams ? [...queryParams.entries()]
    .map(([k, v]) => [awsEncode(k), awsEncode(v)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    .map(([k, v]) => k + '=' + v).join('&') : '';
  const payload = body == null ? '' : body;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(payload);
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [
    method, path, query,
    'host:' + host + '\nx-amz-content-sha256:' + payloadHash + '\nx-amz-date:' + amzDate + '\n',
    signedHeaders, payloadHash
  ].join('\n');
  const scope = day + '/' + REGION + '/s3/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + B2_APP_KEY, day), REGION), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  const headers = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: 'AWS4-HMAC-SHA256 Credential=' + B2_KEY_ID + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature
  };
  if (method === 'PUT' && contentType) headers['Content-Type'] = contentType;
  const url = ENDPOINT + path + (query ? '?' + query : '');
  return fetch(url, { method, headers, body: method === 'PUT' ? payload : undefined, signal: AbortSignal.timeout(timeoutMs) });
}

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** Plain-language cause for the Render log. */
function explainStatus(status, code) {
  if (status === 401 || status === 403) {
    const regionHint = /SignatureDoesNotMatch|AuthorizationHeaderMalformed/i.test(code)
      ? ' Also verify B2_ENDPOINT and B2_REGION.'
      : '';
    return 'Backblaze rejected the request. Check B2_KEY_ID and B2_APP_KEY, bucket permissions, and Backblaze Caps & Alerts for a reached transaction cap.' + regionHint;
  }
  if (status === 404 && /NoSuchBucket/i.test(code)) {
    return 'The bucket was not found. Check B2_BUCKET and that B2_ENDPOINT matches the bucket endpoint.';
  }
  if (status === 400 || status === 301 || status === 307 || /AuthorizationHeaderMalformed|IncorrectEndpoint|PermanentRedirect/i.test(code)) {
    return 'The endpoint or region may not match the bucket. Check B2_ENDPOINT and B2_REGION.';
  }
  if (status >= 500 || status === 408 || status === 429) return 'Backblaze answered with a temporary error.';
  return 'Unexpected answer from Backblaze.';
}

function explainNetwork(error) {
  const code = error?.cause?.code || error?.code || '';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    return 'The request to Backblaze timed out.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return 'The host in B2_ENDPOINT could not be found. Check that it is spelled exactly as shown on the bucket page.';
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return 'The connection to Backblaze was refused or dropped.';
  return 'Could not connect to Backblaze.';
}

const folderOf = key => {
  if (!key) return '(bucket)';
  const parts = String(key).split('/');
  return parts.length > 1 ? parts[0] + '/…' : '(root object)';
};

const singleLine = value => value.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ');

function redactKey(text, key) {
  if (!key) return text;
  const encoded = String(key).split('/').map(awsEncode).join('/');
  return text.replaceAll(String(key), folderOf(key)).replaceAll(encoded, folderOf(key));
}

/* Backblaze sometimes quotes the key ID or bucket name back in its error text. Neither belongs in a log. */
const redactSecrets = (text, config) => [config.keyId, config.appKey, config.bucket].filter(value => value && value.length >= 6)
  .reduce((out, value) => out.replaceAll(value, '[redacted]'), text);

async function logHttpFailure(config, method, key, response) {
  if (response.status === 404 && key) return;
  let code = '', message = '';
  try {
    const xml = (await response.clone().text()).slice(0, 2000);
    code = (xml.match(/<Code>([\s\S]*?)<\/Code>/) || [])[1] || '';
    message = (xml.match(/<Message>([\s\S]*?)<\/Message>/) || [])[1] || '';
    code = singleLine(redactKey(decodeXml(code), key)).slice(0, 100);
    message = singleLine(redactSecrets(redactKey(decodeXml(message), key), config)).slice(0, 160);
    code = redactSecrets(code, config);
  } catch {
    // Keep the status and hint useful when the response body is unreadable.
  }
  console.error(
    '[b2] ' + method + ' ' + folderOf(key) + ' failed: HTTP ' + response.status +
    ' Code=' + (code || '(none)') + ' Message=' + (message || '(none)') +
    '. ' + explainStatus(response.status, code) + (config.envPrefix === 'B2_' ? '' : ' (This is the ' + config.envPrefix + '* account.)')
  );
}

async function requestWith(config, method, key, body, queryParams = null, contentType = 'application/json') {
  for (let attempt = 1; attempt <= 2; attempt++) {
    let response;
    try {
      response = await sendOnce(config, method, key, body, queryParams, contentType);
    } catch (error) {
      console.error('[b2] ' + method + ' ' + folderOf(key) + ' attempt ' + attempt + ' failed: ' + explainNetwork(error));
      if (attempt === 2) throw error;
      await pause(600);
      continue;
    }

    if (!response.ok) await logHttpFailure(config, method, key, response);
    if (attempt === 1 && RETRY_STATUS.has(response.status)) {
      await response.arrayBuffer().catch(() => {});
      await pause(600);
      continue;
    }
    return response;
  }
}

const primaryConfig = { keyId: B2_KEY_ID, appKey: B2_APP_KEY, bucket: B2_BUCKET, endpoint: ENDPOINT, region: REGION, envPrefix: 'B2_' };
async function request(...args) {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  return requestWith(primaryConfig, ...args);
}

/* A second, independent client for the backup system. It can only list, read and write: it has no delete operation.
   `prefix` names the environment variables, e.g. 'B2_' (primary account) or 'B2_SECONDARY_' (secondary account). */
/* Alternate variable names accepted for each account, so B2_BACKUP_* / B2_PRIMARY_* settings are not silently ignored. */
const PREFIX_ALIASES = { B2_: ['B2_', 'B2_PRIMARY_'], B2_SECONDARY_: ['B2_SECONDARY_', 'B2_BACKUP_'] };
const NAME_ALIASES = { BUCKET: ['BUCKET', 'BUCKET_NAME'] };
export function createBackupClient(prefix, env = process.env) {
  const prefixes = PREFIX_ALIASES[prefix] || [prefix];
  const value = name => {
    for (const p of prefixes) for (const n of NAME_ALIASES[name] || [name]) {
      const found = String(env[p + n] || '').trim();
      if (found) return found;
    }
    return '';
  };
  /** Which variable a setting came from and whether its raw text has stray spaces or quotes. Never the value itself. */
  const source = name => {
    for (const p of prefixes) for (const n of NAME_ALIASES[name] || [name]) {
      const raw = env[p + n];
      if (raw != null && String(raw).trim()) {
        const text = String(raw);
        return { variable: p + n, set: true, hasSpaces: text !== text.trim(), hasQuotes: /^\s*["'`]|["'`]\s*$/.test(text) };
      }
    }
    return { variable: prefix + ((NAME_ALIASES[name] || [name])[0]), set: false, hasSpaces: false, hasQuotes: false };
  };
  const endpoint = value('ENDPOINT').replace(/\/+$/, '');
  const config = {
    keyId: value('KEY_ID'), appKey: value('APP_KEY'), bucket: value('BUCKET'), endpoint, envPrefix: prefix, timeoutMs: 60000,
    region: value('REGION') || (endpoint.match(/(?:s3\.|s3-)([^.]+)\.backblazeb2\.com/) || [])[1] || ''
  };
  const missing = ['KEY_ID', 'APP_KEY', 'BUCKET', 'ENDPOINT'].filter(name => !value(name)).map(name => prefix + name);
  if (endpoint && !config.region) missing.push(prefix + 'REGION');
  const send = async (...args) => {
    if (missing.length) throw new Error('Backblaze B2 is not configured');
    return requestWith(config, ...args);
  };
  return {
    missing,
    envPrefix: prefix,
    /** Variable names and safe shape facts for the configuration checker. Secrets are reduced to length and first characters. */
    settings: () => ({
      keyId: { ...source('KEY_ID'), length: config.keyId.length, preview: config.keyId ? config.keyId.slice(0, 6) + '…' : '' },
      appKey: { ...source('APP_KEY'), length: config.appKey.length, startsWithK: config.appKey.startsWith('K') },
      bucket: { ...source('BUCKET'), value: config.bucket },
      bucketId: { ...source('BUCKET_ID'), value: value('BUCKET_ID') },
      endpoint: { ...source('ENDPOINT'), value: endpoint },
      region: { ...source('REGION'), value: config.region, derived: !value('REGION') && Boolean(config.region) }
    }),
    /** Non-secret facts for the admin page: never the key ID or app key. */
    describe: () => ({ bucket: config.bucket, bucketId: value('BUCKET_ID'), endpoint: endpoint ? (() => { try { return new URL(endpoint).host; } catch { return endpoint; } })() : '', region: config.region }),
    /** Native B2 login for diagnostics. Returns only non-secret facts: account ID, S3 endpoint and the buckets this key can see. */
    async inspectAccount(fetchImpl = fetch) {
      if (!config.keyId || !config.appKey) throw new Error('Key ID or application key missing');
      const basic = Buffer.from(config.keyId + ':' + config.appKey).toString('base64');
      const auth = await fetchImpl('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', { headers: { Authorization: 'Basic ' + basic }, signal: AbortSignal.timeout(15000) });
      const data = await auth.json().catch(() => ({}));
      if (!auth.ok) return { ok: false, status: auth.status, code: data.code || '', message: data.message || '' };
      const storage = data.apiInfo?.storageApi || {};
      const allowed = storage.allowed || {};
      let buckets = Array.isArray(allowed.buckets) ? allowed.buckets.filter(b => b && b.name).map(b => ({ id: b.id, name: b.name })) : [];
      const restricted = buckets.length > 0;
      if (!restricted && storage.apiUrl) {
        const listed = await fetchImpl(storage.apiUrl + '/b2api/v3/b2_list_buckets', { method: 'POST', headers: { Authorization: data.authorizationToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: data.accountId }), signal: AbortSignal.timeout(15000) });
        const body = await listed.json().catch(() => ({}));
        if (listed.ok && Array.isArray(body.buckets)) buckets = body.buckets.map(b => ({ id: b.bucketId, name: b.bucketName }));
      }
      return { ok: true, accountId: data.accountId, s3ApiUrl: storage.s3ApiUrl || '', restricted, capabilities: allowed.capabilities || [], buckets };
    },
    /** Raw signed request for diagnostics: returns the HTTP response untouched. */
    raw: (...args) => send(...args),
    /** Deletes ONLY failover bookkeeping markers. */
    async deleteMarker(key) {
      if (!/^_viora-failover\/pending\/[a-f0-9]{64}\.json$/.test(key)) throw new Error('Refusing to delete a non-marker object');
      const response = await send('DELETE', key);
      if (!response.ok && response.status !== 404) throw new Error(`B2 DELETE ${response.status}`);
    },
    /** Deletes ONLY objects under the storage-test prefix. Real data can never be removed through this. */
    async deleteTestObject(key) {
      if (!/^_viora-storage-test\/[a-z0-9-]+\.txt$/.test(key)) throw new Error('Refusing to delete a non-test object');
      const response = await send('DELETE', key);
      if (!response.ok && response.status !== 404) throw new Error(`B2 DELETE ${response.status}`);
      return response.status;
    },
    /** True when both clients would use the same key or write to the same bucket, so they are not independent copies. */
    sharesAccountWith: other => other.matches(config),
    matches: theirs => theirs.keyId === config.keyId || (theirs.bucket === config.bucket && theirs.endpoint === config.endpoint),
    async get(key) {
      const response = await send('GET', key);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`B2 GET ${response.status}`);
      return { body: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'application/octet-stream' };
    },
    async put(key, body, contentType = 'application/octet-stream') {
      const response = await send('PUT', key, body, null, contentType);
      if (!response.ok) throw new Error(`B2 PUT ${response.status}`);
    },
    async list(keyPrefix = '', token = '', maxKeys = 1000) {
      const params = new URLSearchParams({ 'list-type': '2', 'max-keys': String(maxKeys) });
      if (keyPrefix) params.set('prefix', keyPrefix);
      if (token) params.set('continuation-token', token);
      const response = await send('GET', '', null, params);
      if (!response.ok) throw new Error(`B2 LIST ${response.status}`);
      return parseKeyList(await response.text());
    }
  };
}

/* ───────────── Automatic failover to the secondary account ─────────────
   - Primary stays the default for every read and write.
   - Every write is also copied to the secondary bucket under the same name (a live mirror).
   - If the primary is down, capped, or refusing requests, reads and writes go to the secondary.
   - A write that landed only on the secondary is remembered (in memory and as a small marker
     object in the secondary bucket) and copied back to the primary once it recovers.
   - A write is reported successful only if at least one account stored it. If both fail, it throws.
   Keys under backups/ and _viora-storage-test/ are never mirrored. Turn it off with B2_FAILOVER_ENABLED=false. */
const MARKERS = '_viora-failover/pending/';
const PRIMARY_DOWN_MS = 60000;
const failoverStatus = status => status === 401 || status === 403 || RETRY_STATUS.has(status);
const skipMirror = key => !key || key.startsWith('backups/') || key.startsWith('_viora-storage-test/') || key.startsWith('_viora-failover/');
const markerKey = key => MARKERS + sha256(key) + '.json';

export function createFailover({ env = process.env, primarySend, primaryList = async () => ({ keys: [], truncated: false }), secondary, log = console, now = () => Date.now() } = {}) {
  const flag = String(env.B2_FAILOVER_ENABLED ?? '').trim();
  const secondaryFlag = String(env.B2_SECONDARY_ENABLED ?? env.B2_BACKUP_ENABLED ?? '').trim();
  const secondaryOn = secondaryFlag ? /^(1|true|yes|on)$/i.test(secondaryFlag) : true;
  const independent = !secondary.missing.length && !(secondary.sameAsPrimary?.());
  const enabled = independent && secondaryOn && (flag ? /^(1|true|yes|on)$/i.test(flag) : true);

  let primaryDownUntil = 0, lastPrimaryError = '', lastFailoverAt = null;
  const pending = new Map();      // key -> { op: 'put' | 'delete', at } : newest copy is only on the secondary
  const mirrorRetry = new Map();  // key -> 'put' | 'delete' : secondary missed a write the primary has
  const counters = { primaryFailures: 0, servedBySecondary: 0, writesOnlyOnSecondary: 0, mirrorFailures: 0, resynced: 0 };
  let markersLoaded = false;

  const primaryDown = () => now() < primaryDownUntil;
  const markPrimaryDown = reason => {
    counters.primaryFailures += 1;
    lastPrimaryError = reason;
    if (!primaryDown()) log.error('[b2-failover] primary unavailable (' + reason + '), using the secondary account for ' + PRIMARY_DOWN_MS / 1000 + 's');
    primaryDownUntil = now() + PRIMARY_DOWN_MS;
    lastFailoverAt = new Date(now()).toISOString();
  };

  /** Primary request. Returns { response } or { failover: reason } when the secondary should be used instead. */
  async function tryPrimary(method, key, body, contentType) {
    if (enabled && primaryDown()) return { failover: 'primary marked down' };
    try {
      const response = await primarySend(method, key, body, null, contentType);
      if (enabled && failoverStatus(response.status)) {
        await response.arrayBuffer().catch(() => {});
        markPrimaryDown('HTTP ' + response.status);
        return { failover: 'HTTP ' + response.status };
      }
      return { response };
    } catch (error) {
      if (!enabled) throw error;
      markPrimaryDown(error?.name === 'TimeoutError' ? 'timeout' : (error?.cause?.code || 'network error'));
      return { failover: 'network' };
    }
  }

  async function saveMarker(key, op) {
    pending.set(key, { op, at: new Date(now()).toISOString() });
    try { await secondary.raw('PUT', markerKey(key), JSON.stringify({ key, op, at: pending.get(key).at }), null, 'application/json'); }
    catch { log.error('[b2-failover] could not store the resync marker; it is kept in memory'); }
  }
  async function clearMarker(key) {
    pending.delete(key);
    try { await secondary.deleteMarker(markerKey(key)); } catch {}
  }

  /** Load markers left by a previous server run, so a restart does not forget unsynced writes. */
  async function loadMarkers() {
    if (!enabled || markersLoaded) return;
    markersLoaded = true;
    try {
      let token = '';
      do {
        const page = await secondary.list(MARKERS, token);
        for (const mk of page.keys) {
          const stored = await secondary.get(mk).catch(() => null);
          try { const m = JSON.parse(stored.body.toString('utf8')); if (m?.key && !pending.has(m.key)) pending.set(m.key, { op: m.op === 'delete' ? 'delete' : 'put', at: m.at }); } catch {}
        }
        token = page.truncated ? page.nextToken : '';
      } while (token);
    } catch (error) { markersLoaded = false; log.error('[b2-failover] could not read resync markers: ' + (error?.message || 'error')); }
  }

  async function mirror(method, key, body, contentType) {
    if (!enabled || skipMirror(key)) return;
    try {
      const r = await secondary.raw(method, key, body, null, contentType);
      if (!r.ok && !(method === 'DELETE' && r.status === 404)) throw new Error('HTTP ' + r.status);
      mirrorRetry.delete(key);
    } catch (error) {
      counters.mirrorFailures += 1;
      mirrorRetry.set(key, method === 'DELETE' ? 'delete' : 'put');
      log.error('[b2-failover] secondary copy failed (' + (error?.message || 'error') + '); will retry');
    }
  }

  async function get(key) {
    await loadMarkers();
    // The newest version is only on the secondary: read it there first.
    if (enabled && pending.has(key)) {
      if (pending.get(key).op === 'delete') return { status: 404 };
      const r = await secondary.raw('GET', key);
      if (r.ok || r.status === 404) { counters.servedBySecondary += 1; return { response: r, from: 'secondary' }; }
    }
    const first = await tryPrimary('GET', key);
    if (first.response) return { response: first.response, from: 'primary' };
    if (skipMirror(key)) throw new Error('B2 GET 503');
    const r = await secondary.raw('GET', key);
    counters.servedBySecondary += 1;
    return { response: r, from: 'secondary' };
  }

  async function put(key, body, contentType) {
    await loadMarkers();
    const first = await tryPrimary('PUT', key, body, contentType);
    if (first.response) {
      if (!first.response.ok) return { response: first.response };
      await mirror('PUT', key, body, contentType);
      if (pending.has(key)) await clearMarker(key); // primary now holds the newest copy
      return { response: first.response, stored: enabled && !skipMirror(key) && !mirrorRetry.has(key) ? 'both' : 'primary' };
    }
    if (skipMirror(key)) throw new Error('B2 PUT 503');
    const r = await secondary.raw('PUT', key, body, null, contentType);
    if (!r.ok) throw new Error('B2 PUT ' + r.status + ' (primary and secondary both failed)');
    counters.writesOnlyOnSecondary += 1;
    await saveMarker(key, 'put');
    return { response: r, stored: 'secondary' };
  }

  async function del(key) {
    await loadMarkers();
    const first = await tryPrimary('DELETE', key);
    if (first.response) {
      if (!first.response.ok && first.response.status !== 404) return { response: first.response };
      await mirror('DELETE', key);
      if (pending.has(key)) await clearMarker(key);
      return { response: first.response };
    }
    if (skipMirror(key)) throw new Error('B2 DELETE 503');
    const r = await secondary.raw('DELETE', key);
    if (!r.ok && r.status !== 404) throw new Error('B2 DELETE ' + r.status + ' (primary and secondary both failed)');
    await saveMarker(key, 'delete');
    return { response: r };
  }

  /** Copy writes made during an outage back to the primary, and retry missed mirror copies. Verifies by SHA-256. */
  async function resync() {
    if (!enabled || primaryDown()) return { skipped: true };
    await loadMarkers();
    const result = { copiedToPrimary: 0, mirrored: 0, failed: 0 };
    for (const [key, item] of [...pending]) {
      try {
        if (item.op === 'delete') {
          const r = await primarySend('DELETE', key);
          if (!r.ok && r.status !== 404) throw new Error('HTTP ' + r.status);
        } else {
          const src = await secondary.raw('GET', key);
          if (src.status === 404) { await clearMarker(key); continue; }
          if (!src.ok) throw new Error('secondary HTTP ' + src.status);
          const body = Buffer.from(await src.arrayBuffer());
          const type = src.headers.get('content-type') || 'application/octet-stream';
          const w = await primarySend('PUT', key, body, null, type);
          if (!w.ok) throw new Error('primary HTTP ' + w.status);
          const check = await primarySend('GET', key);
          const back = check.ok ? Buffer.from(await check.arrayBuffer()) : null;
          if (!back || sha256(back) !== sha256(body)) throw new Error('verification mismatch');
        }
        await clearMarker(key);
        counters.resynced += 1; result.copiedToPrimary += 1;
      } catch (error) {
        result.failed += 1;
        log.error('[b2-failover] resync to primary failed: ' + (error?.message || 'error'));
        if (/HTTP (401|403|5\d\d)|network|fetch failed/i.test(error?.message || '')) { markPrimaryDown('resync failed'); break; }
      }
    }
    for (const [key, op] of [...mirrorRetry]) {
      try {
        if (op === 'delete') { await mirror('DELETE', key); }
        else {
          const src = await primarySend('GET', key);
          if (src.status === 404) { mirrorRetry.delete(key); continue; }
          if (!src.ok) throw new Error('primary HTTP ' + src.status);
          await mirror('PUT', key, Buffer.from(await src.arrayBuffer()), src.headers.get('content-type') || 'application/octet-stream');
        }
        if (!mirrorRetry.has(key)) result.mirrored += 1; else result.failed += 1;
      } catch { result.failed += 1; }
    }
    return result;
  }

  /** Admin-approved one-off copy of existing data to the secondary. Copies only objects the secondary does not
      have yet, verifies each by SHA-256, never overwrites and never deletes. Runs in the background. */
  const seed = { running: false, startedAt: null, finishedAt: null, scanned: 0, copied: 0, alreadyThere: 0, failed: 0, lastError: '' };
  async function seedSecondary() {
    if (!enabled) throw Object.assign(new Error('Failover is not enabled'), { status: 409 });
    if (seed.running) throw Object.assign(new Error('The copy is already running'), { status: 409 });
    if (primaryDown()) throw Object.assign(new Error('The primary is unavailable right now'), { status: 409 });
    Object.assign(seed, { running: true, startedAt: new Date(now()).toISOString(), finishedAt: null, scanned: 0, copied: 0, alreadyThere: 0, failed: 0, lastError: '' });
    (async () => {
      try {
        let token = '';
        do {
          const page = await primaryList('', token);
          for (const key of page.keys) {
            if (skipMirror(key)) continue;
            seed.scanned += 1;
            try {
              const head = await secondary.raw('HEAD', key);
              if (head.ok) { seed.alreadyThere += 1; continue; }
              if (head.status !== 404) throw new Error('secondary HTTP ' + head.status);
              const src = await primarySend('GET', key);
              if (src.status === 404) continue;
              if (!src.ok) throw new Error('primary HTTP ' + src.status);
              const body = Buffer.from(await src.arrayBuffer());
              const w = await secondary.raw('PUT', key, body, null, src.headers.get('content-type') || 'application/octet-stream');
              if (!w.ok) throw new Error('secondary HTTP ' + w.status);
              const back = await secondary.raw('GET', key);
              if (!back.ok || sha256(Buffer.from(await back.arrayBuffer())) !== sha256(body)) throw new Error('verification mismatch');
              seed.copied += 1;
            } catch (error) { seed.failed += 1; seed.lastError = error?.message || 'error'; }
          }
          token = page.truncated ? page.nextToken : '';
        } while (token);
      } catch (error) { seed.lastError = 'listing failed: ' + (error?.message || 'error'); }
      finally { seed.running = false; seed.finishedAt = new Date(now()).toISOString(); log.log('[b2-failover] existing-data copy finished: ' + seed.copied + ' copied, ' + seed.alreadyThere + ' already there, ' + seed.failed + ' failed'); }
    })();
    return { started: true };
  }

  function startResync(intervalMs = 5 * 60e3) {
    if (!enabled) return null;
    const timer = setInterval(() => resync().catch(() => {}), intervalMs);
    timer.unref?.();
    return timer;
  }

  const status = () => ({
    enabled,
    reason: enabled ? '' : !independent ? (secondary.missing.length ? 'secondary_not_configured' : 'secondary_same_as_primary') : !secondaryOn ? 'secondary_switched_off' : 'failover_switched_off',
    activeForReads: enabled && primaryDown() ? 'secondary' : 'primary',
    primaryDownUntil: primaryDown() ? new Date(primaryDownUntil).toISOString() : null,
    lastPrimaryError, lastFailoverAt,
    waitingToCopyBackToPrimary: pending.size,
    waitingToCopyToSecondary: mirrorRetry.size,
    counters: { ...counters },
    existingDataCopy: { ...seed }
  });

  return { get, put, del, resync, startResync, seedSecondary, status, isEnabled: () => enabled };
}

let failover = null;
const getFailover = () => {
  if (!failover) {
    const secondary = createBackupClient('B2_SECONDARY_');
    secondary.sameAsPrimary = () => secondary.matches(primaryConfig);
    failover = createFailover({ primarySend: (...args) => request(...args), primaryList: (prefix, token) => listKeys(prefix, token), secondary });
  }
  return failover;
};
export const storageFailoverStatus = () => getFailover().status();
export const resyncStorage = () => getFailover().resync();
export const startStorageResync = interval => getFailover().startResync(interval);
export const copyExistingDataToSecondary = () => getFailover().seedSecondary();

/** Read a JSON object. Returns null when it does not exist yet. Falls back to the secondary account. */
export async function getJson(key) {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  const { response: r } = await getFailover().get(key);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`B2 GET ${r.status}`);
  return JSON.parse(await r.text());
}

/** Create or replace a JSON object on the primary and its mirror (or the secondary alone during an outage). */
export async function putJson(key, obj) {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  const { response: r } = await getFailover().put(key, JSON.stringify(obj), 'application/json');
  if (!r.ok) throw new Error(`B2 PUT ${r.status}`);
}

/** Store a bounded binary object using the same private bucket and server-side key. */
export async function putObject(key, body, contentType = 'application/octet-stream') {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  const { response: r } = await getFailover().put(key, body, contentType);
  if (!r.ok) throw new Error(`B2 PUT ${r.status}`);
}

/** Read a private object. The caller must enforce per-account ownership before returning it. */
export async function getObject(key) {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  const { response: r } = await getFailover().get(key);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`B2 GET ${r.status}`);
  return r;
}

export async function deleteObject(key) {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  const { response: r } = await getFailover().del(key);
  if (!r.ok && r.status !== 404) throw new Error(`B2 DELETE ${r.status}`);
}

/** One private object per account. The key is a hash, so emails never appear in file names. */
export const userKey = (email) => `users/${sha256(String(email).trim().toLowerCase())}.json`;

/** List object keys from the private bucket without exposing credentials to callers. */
export async function listKeys(prefix = '', continuationToken = '', maxKeys = 1000) {
  const params = new URLSearchParams();
  params.set('list-type', '2');
  params.set('max-keys', String(Math.max(1, Math.min(1000, Math.floor(maxKeys) || 1000))));
  if (prefix) params.set('prefix', prefix);
  if (continuationToken) params.set('continuation-token', continuationToken);
  const r = await request('GET', '', null, params);
  if (!r.ok) throw new Error('B2 LIST ' + r.status);
  return parseKeyList(await r.text());
}

function parseKeyList(xml) {
  const unxml = decodeXml;
  const keys = [...xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map(match => unxml(match[1]));
  const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  return { keys, truncated: /<IsTruncated>true<\/IsTruncated>/i.test(xml), nextToken: next ? unxml(next[1]) : '' };
}


/** List current objects with size and upload timestamp for the admin inventory. */
export async function listObjects(prefix = '', continuationToken = '', maxKeys = 100) {
  const params = new URLSearchParams();
  params.set('list-type', '2');
  params.set('max-keys', String(Math.max(1, Math.min(1000, Math.floor(maxKeys) || 100))));
  if (prefix) params.set('prefix', prefix);
  if (continuationToken) params.set('continuation-token', continuationToken);
  const response = await request('GET', '', null, params);
  if (!response.ok) throw new Error('B2 LIST OBJECTS ' + response.status);
  const xml = await response.text();
  const decode = decodeXml;
  const objects = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    const value = tag => { const found = block.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>')); return found ? decode(found[1]) : ''; };
    const key = value('Key');
    if (!key) continue;
    const size = Number(value('Size'));
    objects.push({ key, size: Number.isFinite(size) && size >= 0 ? size : null, lastModified: value('LastModified') || null, etag: value('ETag') || null, storageClass: value('StorageClass') || null });
  }
  const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  return { objects, truncated: /<IsTruncated>true<\/IsTruncated>/i.test(xml), nextToken: next ? decode(next[1]) : '' };
}

/** Verify that the configured bucket endpoint is reachable without exposing credentials. */
export async function getBucketInfo() {
  if (!b2Ready()) throw new Error('Backblaze B2 is not configured');
  const response = await request('HEAD', '');
  if (!response.ok) throw new Error('B2 HEAD BUCKET ' + response.status);
  return { bucket: B2_BUCKET, endpoint: new URL(ENDPOINT).host, region: REGION, reachable: true };
}

/** Enumerate every S3 object version and delete marker below a prefix. */
export async function listObjectVersions(prefix = '', keyMarker = '', versionIdMarker = '', maxKeys = 1000) {
  const params = new URLSearchParams();
  params.set('versions', '');
  params.set('max-keys', String(Math.max(1, Math.min(1000, Math.floor(maxKeys) || 1000))));
  if (prefix) params.set('prefix', prefix);
  if (keyMarker) params.set('key-marker', keyMarker);
  if (versionIdMarker) params.set('version-id-marker', versionIdMarker);
  const response = await request('GET', '', null, params);
  if (!response.ok) throw new Error('B2 LIST VERSIONS ' + response.status);
  const xml = await response.text();
  const decode = decodeXml;
  const versions = [];
  for (const match of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
    const block = match[2];
    const value = tag => { const found = block.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>')); return found ? decode(found[1]) : ''; };
    const key = value('Key'), versionId = value('VersionId');
    if (key && versionId) { const size = Number(value('Size')); versions.push({ key, versionId, deleteMarker: match[1] === 'DeleteMarker', isLatest: value('IsLatest') === 'true', size: Number.isFinite(size) && size >= 0 ? size : 0, lastModified: value('LastModified') || null }); }
  }
  const marker = tag => { const found = xml.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>')); return found ? decode(found[1]) : ''; };
  return { versions, truncated: /<IsTruncated>true<\/IsTruncated>/i.test(xml), nextKeyMarker: marker('NextKeyMarker'), nextVersionIdMarker: marker('NextVersionIdMarker') };
}

/** Permanently remove one exact object version or delete marker. */
export async function deleteObjectVersion(key, versionId) {
  if (!key || !versionId) throw new Error('A key and version ID are required for version deletion.');
  const response = await request('DELETE', key, null, new URLSearchParams({ versionId }));
  if (!response.ok && response.status !== 404) throw new Error('B2 DELETE VERSION ' + response.status);
}
