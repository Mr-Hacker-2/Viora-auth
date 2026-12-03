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

  return { test, overview };
}
