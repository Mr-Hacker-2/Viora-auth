// Live Backblaze diagnostics for the admin "Storage & Backups" page.
// Every step makes a real signed request to Backblaze. The only object ever written or deleted is a
// small temporary file under _viora-storage-test/, with a fresh random name per test run.
import crypto from 'node:crypto';
import { createBackupClient } from './b2.js';

const TEST_PREFIX = '_viora-storage-test/';
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

/** Backblaze's own <Code>/<Message>, with credentials and bucket name removed. */
async function providerError(response, client) {
  let text = '';
  try { text = (await response.text()).slice(0, 2000); } catch {}
  const code = (text.match(/<Code>([\s\S]*?)<\/Code>/) || [])[1] || '';
  const message = (text.match(/<Message>([\s\S]*?)<\/Message>/) || [])[1] || '';
  let out = `HTTP ${response.status}${code ? ' ' + code : ''}${message ? ': ' + message : ''}`;
  const info = client.describe();
  void info;
  return out.replace(/[\x00-\x1f]/g, ' ').slice(0, 300);
}
const networkError = error => (error?.name === 'TimeoutError' ? 'Request timed out' : (error?.cause?.code || error?.message || 'Network error'));

export function createStorageTester({ env = process.env, clients } = {}) {
  const accounts = {
    primary: { label: 'Primary Backblaze', client: clients?.primary || createBackupClient('B2_', env) },
    secondary: { label: 'Secondary Backblaze (Backup)', client: clients?.secondary || createBackupClient('B2_SECONDARY_', env) }
  };
  const last = { primary: {}, secondary: {} };
  const pending = { primary: null, secondary: null }; // key + hash of the test file awaiting download/delete

  const step = async (id, name, fn) => {
    const started = Date.now();
    let result;
    try { result = { name, ...(await fn()) }; }
    catch (error) { result = { name, ok: false, error: networkError(error) }; }
    result.ms = Date.now() - started;
    result.at = new Date().toISOString();
    if (result.ok) last[id].lastSuccess = { step: name, at: result.at };
    last[id][name] = result;
    return result;
  };

  const steps = {
    async connection(id, client) {
      let account = null;
      const auth = await step(id, 'authentication', async () => {
        account = await client.inspectAccount();
        if (!account.ok) return { ok: false, error: `HTTP ${account.status} ${account.code}: ${account.message}`.trim() };
        return { ok: true, detail: `account ${account.accountId}, key ${account.restricted ? 'restricted to ' + account.buckets.map(b => b.name).join(', ') : 'covers all buckets'}` };
      });
      const bucket = await step(id, 'bucketAccess', async () => {
        const info = client.describe();
        const hints = [];
        if (account?.ok) {
          const exact = account.buckets.find(b => b.name === info.bucket);
          const byId = info.bucketId && account.buckets.find(b => b.id === info.bucketId);
          const caseOnly = !exact && account.buckets.find(b => b.name.toLowerCase() === info.bucket.toLowerCase());
          if (byId && byId.name !== info.bucket) hints.push(`Bucket ID ${info.bucketId} is named "${byId.name}" in this account, so set the bucket variable to exactly "${byId.name}".`);
          else if (caseOnly) hints.push(`This account has "${caseOnly.name}" (different capital letters). Bucket names must match exactly.`);
          else if (!exact && account.buckets.length) hints.push(`No bucket named "${info.bucket}" in this account. Buckets this key can see: ${account.buckets.map(b => b.name).join(', ')}.`);
          else if (!exact) hints.push('This key cannot see any bucket.');
          const s3Host = account.s3ApiUrl ? new URL(account.s3ApiUrl).host : '';
          if (s3Host && info.endpoint && s3Host !== info.endpoint) hints.push(`This account's endpoint is ${account.s3ApiUrl}, not ${info.endpoint}.`);
          const caps = account.capabilities;
          const needed = ['listFiles', 'readFiles', 'writeFiles', 'deleteFiles'].filter(c => caps.length && !caps.includes(c));
          if (needed.length) hints.push('The key is missing these permissions: ' + needed.join(', ') + '.');
        }
        const r = await client.raw('GET', '', null, new URLSearchParams({ 'list-type': '2', 'max-keys': '1' }));
        if (!r.ok) return { ok: false, error: [await providerError(r, client), ...hints].join(' ') };
        await r.arrayBuffer().catch(() => {});
        return hints.length ? { ok: true, detail: hints.join(' ') } : { ok: true };
      });
      return [auth, bucket];
    },
    async upload(id, client) {
      const key = TEST_PREFIX + Date.now() + '-' + crypto.randomBytes(6).toString('hex') + '.txt';
      const body = Buffer.from(`Viora storage test ${new Date().toISOString()} ${crypto.randomBytes(16).toString('hex')}\n`);
      return [await step(id, 'upload', async () => {
        const r = await client.raw('PUT', key, body, null, 'text/plain');
        if (!r.ok) return { ok: false, error: await providerError(r, client) };
        pending[id] = { key, hash: sha256(body), size: body.length };
        return { ok: true, detail: `${body.length} bytes written` };
      })];
    },
    async download(id, client) {
      const file = pending[id];
      if (!file) return [{ name: 'download', ok: false, error: 'No test file uploaded yet. Run Test Upload first.' }];
      let bytes = null;
      const dl = await step(id, 'download', async () => {
        const r = await client.raw('GET', file.key);
        if (!r.ok) return { ok: false, error: await providerError(r, client) };
        bytes = Buffer.from(await r.arrayBuffer());
        return { ok: true, detail: `${bytes.length} bytes read` };
      });
      const integrity = await step(id, 'integrity', async () => {
        if (!bytes) return { ok: false, error: 'Nothing downloaded to verify' };
        const ok = bytes.length === file.size && sha256(bytes) === file.hash;
        return ok ? { ok: true, detail: 'SHA-256 matches' } : { ok: false, error: 'Downloaded bytes do not match the uploaded file' };
      });
      return [dl, integrity];
    },
    async delete(id, client) {
      const file = pending[id];
      if (!file) return [{ name: 'deleteTestFile', ok: false, error: 'No temporary test file to delete.' }];
      const res = await step(id, 'deleteTestFile', async () => {
        await client.deleteTestObject(file.key);
        return { ok: true };
      });
      if (res.ok) pending[id] = null;
      return [res];
    }
  };

  async function test(id, which) {
    const account = accounts[id];
    if (!account) throw Object.assign(new Error('Unknown account'), { status: 400 });
    if (account.client.missing.length) return { account: id, ok: false, results: [{ name: 'configuration', ok: false, error: 'Missing: ' + account.client.missing.join(', ') }] };
    const order = which === 'full' ? ['connection', 'upload', 'download', 'delete'] : [which];
    if (!order.every(name => steps[name])) throw Object.assign(new Error('Unknown test'), { status: 400 });
    const results = [];
    for (const name of order) {
      results.push(...await steps[name](id, account.client));
      if (which === 'full' && name === 'connection' && results.some(r => !r.ok)) break;
    }
    // A full run always cleans up its own temp file, even if download failed.
    if (which === 'full' && pending[id] && !results.some(r => r.name === 'deleteTestFile')) results.push(...await steps.delete(id, account.client));
    return { account: id, ok: results.every(r => r.ok), results };
  }


  /** Checks every setting of one account and says which variable is wrong and what to put in it. Writes nothing. */
  async function diagnose(id) {
    const account = accounts[id];
    if (!account) throw Object.assign(new Error('Unknown account'), { status: 400 });
    const client = account.client, cfg = client.settings();
    const checks = [];
    const add = (setting, variable, status, message, fix = '') => checks.push({ setting, variable, status, message, fix });
    const hygiene = (label, item) => {
      if (item.hasQuotes) add(label, item.variable, 'wrong', 'The value starts or ends with a quote mark.', 'Remove the quotes. Render values are pasted without quotes.');
      else if (item.hasSpaces) add(label, item.variable, 'warning', 'The value has a space or line break before or after it.', 'Re-paste the value without spaces. (The server trims it, so this alone is not the problem.)');
    };

    if (id === 'secondary') {
      const flag = String(env.B2_SECONDARY_ENABLED ?? env.B2_BACKUP_ENABLED ?? '').trim();
      if (flag && !/^(1|true|yes|on)$/i.test(flag)) add('Switched on', 'B2_SECONDARY_ENABLED', 'wrong', `It is set to "${flag}", which turns the backup account off.`, 'Set B2_SECONDARY_ENABLED=true, or delete the variable.');
    }

    // Key ID
    if (!cfg.keyId.set) add('Key ID', cfg.keyId.variable, 'missing', 'Not set.', 'Copy the keyID shown when you created the application key in Backblaze → Application Keys.');
    else {
      hygiene('Key ID', cfg.keyId);
      if (cfg.keyId.length !== 12 && cfg.keyId.length !== 25)
        add('Key ID', cfg.keyId.variable, 'warning', `It is ${cfg.keyId.length} characters long. Backblaze key IDs are 25 characters (or 12 for the master key).`, 'Check that you copied the keyID, not the key name or the application key.');
    }
    // Application key
    if (!cfg.appKey.set) add('Application key', cfg.appKey.variable, 'missing', 'Not set.', 'Backblaze shows the applicationKey only once, when the key is created. Create a new key if you no longer have it.');
    else {
      hygiene('Application key', cfg.appKey);
      if (cfg.appKey.length !== 31) add('Application key', cfg.appKey.variable, 'warning', `It is ${cfg.appKey.length} characters long. Backblaze application keys are 31 characters.`, 'Check that the whole applicationKey was copied.');
    }
    // Independence
    if (id === 'secondary' && !accounts.primary.client.missing.length && !client.missing.length && client.sharesAccountWith(accounts.primary.client))
      add('Independent backup', cfg.keyId.variable, 'wrong', 'The secondary uses the same key ID or the same bucket as the primary, so it is not a separate backup.', 'Use a key and bucket from your second Backblaze account.');

    // Native login: proves the key pair and tells us the real buckets, endpoint and permissions.
    let info = null;
    if (cfg.keyId.set && cfg.appKey.set) {
      try { info = await client.inspectAccount(); }
      catch (error) { add('Key ID + application key', cfg.keyId.variable, 'unknown', 'Could not reach Backblaze to check the key: ' + networkError(error)); }
      if (info && !info.ok) {
        add('Key ID + application key', cfg.keyId.variable + ' / ' + cfg.appKey.variable, 'wrong',
          `Backblaze refused the key: HTTP ${info.status} ${info.code} ${info.message}`.trim(),
          'The two values do not belong together, or the key was deleted. Create a new application key and paste both its keyID and applicationKey.');
        info = null;
      } else if (info) add('Key ID + application key', cfg.keyId.variable + ' / ' + cfg.appKey.variable, 'ok', `Backblaze accepted the key (account ${info.accountId}).`);
    }

    // Bucket name and ID
    if (!cfg.bucket.set) add('Bucket name', cfg.bucket.variable, 'missing', 'Not set.', 'Copy the bucket name from Backblaze → Buckets.');
    else {
      hygiene('Bucket name', cfg.bucket);
      if (info) {
        const names = info.buckets.map(b => b.name);
        const exact = info.buckets.find(b => b.name === cfg.bucket.value);
        const byId = cfg.bucketId.value && info.buckets.find(b => b.id === cfg.bucketId.value);
        const caseOnly = !exact && info.buckets.find(b => b.name.toLowerCase() === cfg.bucket.value.toLowerCase());
        if (exact) add('Bucket name', cfg.bucket.variable, 'ok', `"${cfg.bucket.value}" exists and this key can use it.`);
        else if (byId) add('Bucket name', cfg.bucket.variable, 'wrong', `"${cfg.bucket.value}" is not in this account.`, `Set ${cfg.bucket.variable} to exactly: ${byId.name}`);
        else if (caseOnly) add('Bucket name', cfg.bucket.variable, 'wrong', `The capital letters differ from the real bucket.`, `Set ${cfg.bucket.variable} to exactly: ${caseOnly.name}`);
        else if (names.length) add('Bucket name', cfg.bucket.variable, 'wrong', `"${cfg.bucket.value}" is not a bucket this key can use.`, `Buckets this key can see: ${names.join(', ')}. Use one of them, or create the key again with access to the right bucket${info.restricted ? ' (this key is restricted to specific buckets)' : ''}. If the bucket is in your other Backblaze account, this key cannot reach it.`);
        else add('Bucket name', cfg.bucket.variable, 'wrong', 'This key cannot see any bucket.', 'Create a bucket in this Backblaze account, or create a key with access to it.');
      }
    }
    if (cfg.bucketId.set && info) {
      const match = info.buckets.find(b => b.id === cfg.bucketId.value);
      if (!match) add('Bucket ID', cfg.bucketId.variable, 'wrong', 'No bucket with this ID is in this account.', 'Copy the Bucket ID from Backblaze → Buckets, or delete this variable (it is only shown on the admin page).');
      else if (cfg.bucket.set && match.name !== cfg.bucket.value) add('Bucket ID', cfg.bucketId.variable, 'warning', `This ID belongs to "${match.name}", not to "${cfg.bucket.value}".`, `Make ${cfg.bucket.variable} and ${cfg.bucketId.variable} point at the same bucket.`);
      else add('Bucket ID', cfg.bucketId.variable, 'ok', 'Matches the bucket name.');
    }

    // Endpoint and region
    if (!cfg.endpoint.set) add('Endpoint', cfg.endpoint.variable, 'missing', 'Not set.', info?.s3ApiUrl ? `Set ${cfg.endpoint.variable} to: ${info.s3ApiUrl}` : 'Copy the Endpoint from the bucket page in Backblaze and put https:// in front of it.');
    else {
      hygiene('Endpoint', cfg.endpoint);
      let url = null;
      try { url = new URL(cfg.endpoint.value); } catch {}
      if (!url || url.protocol !== 'https:') add('Endpoint', cfg.endpoint.variable, 'wrong', 'It is not a full https:// address.', info?.s3ApiUrl ? `Set ${cfg.endpoint.variable} to: ${info.s3ApiUrl}` : 'It should look like https://s3.us-east-005.backblazeb2.com');
      else if (info?.s3ApiUrl && new URL(info.s3ApiUrl).host !== url.host) add('Endpoint', cfg.endpoint.variable, 'wrong', `This account lives at ${info.s3ApiUrl}, not ${url.origin}.`, `Set ${cfg.endpoint.variable} to: ${info.s3ApiUrl}`);
      else add('Endpoint', cfg.endpoint.variable, 'ok', info ? 'Matches this account.' : 'Looks valid.');
      const fromUrl = url && (url.host.match(/(?:s3\.|s3-)([^.]+)\.backblazeb2\.com/) || [])[1];
      if (cfg.region.set && fromUrl && cfg.region.value !== fromUrl) add('Region', cfg.region.variable, 'wrong', `"${cfg.region.value}" does not match the endpoint's region "${fromUrl}".`, `Set ${cfg.region.variable} to ${fromUrl}, or delete it (it is read from the endpoint).`);
      else if (cfg.region.value) add('Region', cfg.region.variable, 'ok', cfg.region.derived ? `Read from the endpoint: ${cfg.region.value}.` : 'Matches the endpoint.');
      else add('Region', cfg.region.variable, 'missing', 'Could not be read from the endpoint.', `Set ${cfg.region.variable}, e.g. us-east-005.`);
    }

    // Permissions
    if (info) {
      const need = { listFiles: 'list', readFiles: 'read', writeFiles: 'write', deleteFiles: 'delete (only for test files)' };
      const lacking = Object.keys(need).filter(c => info.capabilities.length && !info.capabilities.includes(c));
      const essential = lacking.filter(c => c !== 'deleteFiles');
      if (lacking.length) add('Key permissions', cfg.appKey.variable, essential.length ? 'wrong' : 'warning', 'The key cannot ' + lacking.map(c => need[c]).join(', ') + '.', 'Create a new application key with Read and Write access, then update both key variables.');
      else add('Key permissions', cfg.appKey.variable, 'ok', 'Can list, read, write and delete.');
    }

    // Final proof: the same S3 request the app makes.
    if (!client.missing.length) {
      try {
        const r = await client.raw('GET', '', null, new URLSearchParams({ 'list-type': '2', 'max-keys': '1' }));
        if (r.ok) { await r.arrayBuffer().catch(() => {}); add('Live bucket access', '', 'ok', 'The app can open the bucket.'); }
        else add('Live bucket access', '', 'wrong', 'Backblaze said: ' + await providerError(r, client), 'Fix the items marked ❌ above, save in Render, wait for the redeploy, then check again.');
      } catch (error) { add('Live bucket access', '', 'wrong', 'Could not connect: ' + networkError(error), `Check ${cfg.endpoint.variable}.`); }
    }

    const bad = checks.filter(c => c.status === 'wrong' || c.status === 'missing');
    return { account: id, label: account.label, ok: bad.length === 0, toFix: [...new Set(bad.map(c => c.variable).filter(Boolean))], checks, checkedAt: new Date().toISOString() };
  }

  function overview() {
    const [p, s] = [accounts.primary.client, accounts.secondary.client];
    const shared = !p.missing.length && !s.missing.length && s.sharesAccountWith(p);
    return Object.entries(accounts).map(([id, { label, client }]) => ({
      id, label, configured: !client.missing.length, missing: client.missing,
      warning: id === 'secondary' && shared ? 'The secondary uses the same key ID or bucket as the primary, so it is not an independent backup.' : '',
      info: client.missing.length ? null : client.describe(),
      pendingTestFile: Boolean(pending[id]),
      last: last[id]
    }));
  }

  return { test, overview, diagnose };
}
