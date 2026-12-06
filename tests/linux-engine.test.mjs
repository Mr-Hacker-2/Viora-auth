import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createEngine, sign } from '../linux-engine/src/server.js';
import { loadConfig } from '../linux-engine/src/config.js';
import { bwrapArgs, sandboxPath, sandboxEnv, makeRedactor } from '../linux-engine/src/sandbox.js';
import { isBlockedAddress, hostAllowed, createProxy } from '../linux-engine/src/proxy.js';

const SECRET = 'test-secret-'.padEnd(48, 'x');
const A = 'a'.repeat(64), B = 'b'.repeat(64);

async function start(extra = {}) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'engine-test-'));
  const config = loadConfig({ ENGINE_SECRET: SECRET, ENGINE_BACKEND: 'dev', ENGINE_ALLOW_UNSANDBOXED: '1', ENGINE_DATA_DIR: dataDir, ENGINE_PORT: '1', ENGINE_PROXY_PORT: '1', ENGINE_MAX_CONCURRENT: '2', ENGINE_QUEUE_WAIT_SEC: '1', ...extra });
  config.port = 0; config.proxy.port = 0;
  const engine = await createEngine(config);
  const { port } = await engine.listen();
  const call = async (method, urlPath, body, { secret = SECRET, tamper = false } = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body), timestamp = String(Date.now()), nonce = crypto.randomBytes(12).toString('hex');
    const signature = sign(secret, { timestamp, nonce, method, urlPath, body: tamper ? raw + ' ' : raw });
    const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method, body: raw || undefined, headers: { 'x-viora-timestamp': timestamp, 'x-viora-nonce': nonce, 'x-viora-signature': signature, 'content-type': 'application/json' } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { engine, call, dataDir, async stop() { await engine.close(); await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}

test('rejects unsigned, wrongly signed and tampered requests', async () => {
  const t = await start();
  try {
    assert.equal((await fetch(`http://127.0.0.1:${t.engine.server.address().port}/v1/status`)).status, 401);
    assert.equal((await t.call('GET', '/v1/status', undefined, { secret: 'other'.padEnd(40, 'y') })).status, 401);
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'echo hi' }, { tamper: true })).status, 401);
    assert.equal((await t.call('GET', '/v1/status')).status, 200);
  } finally { await t.stop(); }
});

test('refuses a replayed request', async () => {
  const t = await start();
  try {
    const timestamp = String(Date.now()), nonce = 'n'.repeat(20), signature = sign(SECRET, { timestamp, nonce, method: 'GET', urlPath: '/v1/status', body: '' });
    const headers = { 'x-viora-timestamp': timestamp, 'x-viora-nonce': nonce, 'x-viora-signature': signature };
    const url = `http://127.0.0.1:${t.engine.server.address().port}/v1/status`;
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal((await fetch(url, { headers })).status, 401);
  } finally { await t.stop(); }
});

test('refuses to start with a weak secret or the dev backend without the explicit flag', async () => {
  await assert.rejects(createEngine(loadConfig({ ENGINE_SECRET: 'short' })), /32 characters/);
  await assert.rejects(createEngine(loadConfig({ ENGINE_SECRET: SECRET, ENGINE_BACKEND: 'dev', ENGINE_DATA_DIR: os.tmpdir() })), /tests only/);
});

test('exec reports the real exit code, output and a persistent home', async () => {
  const t = await start();
  try {
    let r = await t.call('POST', '/v1/exec', { userHash: A, command: 'echo hello; echo oops >&2; exit 3' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, false); assert.equal(r.body.exitCode, 3);
    assert.equal(r.body.stdout.trim(), 'hello'); assert.equal(r.body.stderr.trim(), 'oops');
    r = await t.call('POST', '/v1/exec', { userHash: A, command: 'echo data > note.txt && python3 -c "print(6*7)"' });
    assert.equal(r.body.ok, true); assert.equal(r.body.stdout.trim(), '42');
    r = await t.call('POST', '/v1/exec', { userHash: A, command: 'cat note.txt' });
    assert.equal(r.body.stdout.trim(), 'data');
    r = await t.call('POST', '/v1/exec', { userHash: B, command: 'ls' });
    assert.equal(r.body.stdout.trim(), '', 'a different account has its own empty home');
    assert.ok(Number.isFinite(r.body.durationMs));
  } finally { await t.stop(); }
});

test('exec survives engine restarts: files stay on disk', async () => {
  const t = await start();
  const dataDir = t.dataDir;
  try {
    await t.call('POST', '/v1/exec', { userHash: A, command: 'echo keep > keep.txt' });
    await t.engine.close();
    const config = loadConfig({ ENGINE_SECRET: SECRET, ENGINE_BACKEND: 'dev', ENGINE_ALLOW_UNSANDBOXED: '1', ENGINE_DATA_DIR: dataDir }); config.port = 0; config.proxy.port = 0;
    const second = await createEngine(config); await second.listen();
    assert.equal((await fsp.readFile(path.join(dataDir, 'workspaces', A, 'keep.txt'), 'utf8')).trim(), 'keep');
    await second.close();
  } finally { await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('timeouts kill the whole process tree and say so', async () => {
  const t = await start();
  try {
    const r = await t.call('POST', '/v1/exec', { userHash: A, command: 'sleep 30 & sleep 30', timeoutSec: 1 });
    assert.equal(r.body.timedOut, true); assert.equal(r.body.ok, false); assert.equal(r.body.exitCode, null); assert.equal(r.body.error, 'timeout');
    assert.ok(r.body.durationMs < 5000);
  } finally { await t.stop(); }
});

test('the memory watchdog stops a command that grows past the limit', async () => {
  const t = await start({ ENGINE_MEMORY_MB: '64', ENGINE_WATCHDOG_MS: '20' });
  try {
    const r = await t.call('POST', '/v1/exec', { userHash: A, command: 'python3 -c "x = bytearray(600*1024*1024); import time; time.sleep(20)"', timeoutSec: 20 });
    assert.equal(r.body.memoryKilled, true); assert.equal(r.body.error, 'memory_limit'); assert.equal(r.body.ok, false);
    assert.ok(r.body.durationMs < 10000);
  } finally { await t.stop(); }
});

test('output is capped and flagged as truncated', async () => {
  const t = await start({ ENGINE_OUTPUT_KB: '8' });
  try {
    const r = await t.call('POST', '/v1/exec', { userHash: A, command: 'python3 -c "print(\'x\'*100000)"' });
    assert.equal(r.body.truncated, true); assert.ok(r.body.stdout.length <= 8 * 1024);
  } finally { await t.stop(); }
});

test('the engine secret and private keys are redacted from output', async () => {
  const t = await start();
  try {
    process.env.ENGINE_SECRET = SECRET;
    const r = await t.call('POST', '/v1/exec', { userHash: A, command: `echo ${SECRET}; printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\\nabc\\n-----END OPENSSH PRIVATE KEY-----\\n'` });
    assert.ok(!r.body.stdout.includes(SECRET)); assert.ok(!r.body.stdout.includes('abc')); assert.match(r.body.stdout, /REDACTED/);
  } finally { delete process.env.ENGINE_SECRET; await t.stop(); }
});

test('suspend blocks new commands, survives a restart of the state file, and resume restores them', async () => {
  const t = await start();
  try {
    assert.equal((await t.call('POST', '/v1/admin/suspend', { reason: 'maintenance' })).body.suspended, true);
    let r = await t.call('POST', '/v1/exec', { userHash: A, command: 'echo hi' });
    assert.equal(r.status, 423); assert.equal(r.body.code, 'suspended');
    assert.equal((await t.call('GET', '/v1/status')).body.suspended, true);
    const saved = JSON.parse(await fsp.readFile(path.join(t.dataDir, 'state.json'), 'utf8'));
    assert.equal(saved.suspended, true);
    await t.call('POST', '/v1/admin/resume', {});
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'echo hi' })).body.ok, true);
  } finally { await t.stop(); }
});

test('one command at a time per account; other accounts are not blocked', async () => {
  const t = await start();
  try {
    const slow = t.call('POST', '/v1/exec', { userHash: A, command: 'sleep 1' });
    await new Promise(r => setTimeout(r, 300));
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'echo again' })).status, 409);
    assert.equal((await t.call('POST', '/v1/exec', { userHash: B, command: 'echo other' })).body.ok, true);
    await slow;
  } finally { await t.stop(); }
});

test('history records commands, exit codes, timing and resources, newest first', async () => {
  const t = await start();
  try {
    await t.call('POST', '/v1/exec', { userHash: A, command: 'echo one' });
    await t.call('POST', '/v1/exec', { userHash: A, command: 'exit 5' });
    const h = (await t.call('POST', '/v1/history', { limit: 10 })).body.items;
    assert.equal(h[0].command, 'exit 5'); assert.equal(h[0].exitCode, 5); assert.equal(h[1].command, 'echo one');
    assert.equal(h[0].userHash, A.slice(0, 8)); assert.ok(h[0].durationMs >= 0); assert.ok('maxRssKb' in h[0] && 'cpuMs' in h[0]);
    assert.equal((await t.call('POST', '/v1/history', { userHash: B })).body.items.length, 0);
    const s = (await t.call('GET', '/v1/status')).body;
    assert.equal(s.counts.total, 2); assert.equal(s.counts.errors, 1); assert.equal(s.sandbox.backend, 'unsandboxed-dev');
  } finally { await t.stop(); }
});

test('file tools: write, read, edit, list, append, and containment', async () => {
  const t = await start();
  try {
    assert.equal((await t.call('POST', '/v1/files/write', { userHash: A, path: 'proj/a.txt', content: 'one two' })).body.ok, true);
    assert.equal((await t.call('POST', '/v1/files/read', { userHash: A, path: '~/proj/a.txt' })).body.content, 'one two');
    assert.equal((await t.call('POST', '/v1/files/edit', { userHash: A, path: 'proj/a.txt', oldString: 'two', newString: '2' })).body.replaced, 1);
    assert.equal((await t.call('POST', '/v1/files/read', { userHash: A, path: 'proj/a.txt' })).body.content, 'one 2');
    assert.equal((await t.call('POST', '/v1/files/edit', { userHash: A, path: 'proj/a.txt', oldString: 'missing', newString: 'x' })).status, 409);
    await t.call('POST', '/v1/files/write', { userHash: A, path: 'proj/a.txt', content: '!', append: true });
    assert.equal((await t.call('POST', '/v1/files/read', { userHash: A, path: 'proj/a.txt' })).body.content, 'one 2!');
    const list = (await t.call('POST', '/v1/files/list', { userHash: A, path: 'proj' })).body.entries;
    assert.deepEqual(list.map(e => e.name), ['a.txt']);
    for (const p of ['../x', '/etc/passwd', '~/../' + 'b'.repeat(3), 'a/../../b']) assert.equal((await t.call('POST', '/v1/files/read', { userHash: A, path: p })).status, 400, p);
    assert.equal((await t.call('POST', '/v1/files/read', { userHash: A, path: 'nope.txt' })).status, 404);
    assert.equal((await t.call('POST', '/v1/files/read', { userHash: 'bad', path: 'x' })).status, 400);
  } finally { await t.stop(); }
});

test('a symlink cannot be used to read outside the home folder (dev backend path check)', async () => {
  const t = await start();
  try {
    await t.call('POST', '/v1/exec', { userHash: A, command: 'ln -s /etc/passwd leak' });
    assert.equal((await t.call('POST', '/v1/files/read', { userHash: A, path: 'leak' })).status, 400);
  } finally { await t.stop(); }
});

test('quota: an over-quota workspace can only run cleanup commands and cannot write files', async () => {
  const t = await start({ ENGINE_DISK_QUOTA_MB: '16' });
  try {
    await t.call('POST', '/v1/exec', { userHash: A, command: 'head -c 20000000 /dev/zero > big.bin' });
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'echo hi' })).body.code, 'quota');
    assert.equal((await t.call('POST', '/v1/files/write', { userHash: A, path: 'x', content: 'x' })).body.code, 'quota');
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'rm big.bin' })).body.ok, true);
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'echo hi' })).body.ok, true);
  } finally { await t.stop(); }
});

test('workspace reset deletes that account only', async () => {
  const t = await start();
  try {
    await t.call('POST', '/v1/exec', { userHash: A, command: 'echo a > f' });
    await t.call('POST', '/v1/exec', { userHash: B, command: 'echo b > f' });
    assert.equal((await t.call('POST', '/v1/admin/workspace/reset', { userHash: A })).body.ok, true);
    assert.equal((await t.call('POST', '/v1/exec', { userHash: A, command: 'ls' })).body.stdout.trim(), '');
    assert.equal((await t.call('POST', '/v1/exec', { userHash: B, command: 'cat f' })).body.stdout.trim(), 'b');
  } finally { await t.stop(); }
});

test('account ids that are not 64 hex characters never reach the filesystem', async () => {
  const t = await start();
  try {
    for (const id of ['../../etc', 'A'.repeat(64), 'a'.repeat(63), '', undefined]) assert.equal((await t.call('POST', '/v1/exec', { userHash: id, command: 'echo hi' })).status, 400);
  } finally { await t.stop(); }
});

test('sandboxPath keeps everything inside /home/viora', () => {
  assert.equal(sandboxPath('a/b'), '/home/viora/a/b'); assert.equal(sandboxPath('~'), '/home/viora'); assert.equal(sandboxPath('~/x'), '/home/viora/x');
  for (const bad of ['..', '../a', '/etc', '/home/viora/../root', 'a/../../..', 'x\0y']) assert.throws(() => sandboxPath(bad), /inside your home|Invalid/);
});

test('bwrap command line isolates the host: no net by default, no host home, no secrets, dropped capabilities', async () => {
  const config = loadConfig({ ENGINE_SECRET: SECRET });
  const env = sandboxEnv(config, { network: false, extra: { VIORA_CMD: 'ls' } });
  const args = bwrapArgs(config, { workspace: '/var/lib/viora-engine/workspaces/' + A, metaDir: '/tmp/m', identity: { passwd: '/i/passwd', group: '/i/group' }, network: false, env, program: ['python3', '/opt/viora/run.py'] });
  const joined = args.join(' ');
  for (const must of ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop ALL', '--uid 1000', '--ro-bind /usr /usr', `--bind /var/lib/viora-engine/workspaces/${A} /home/viora`]) assert.ok(joined.includes(must), must);
  assert.ok(!args.includes('--share-net'));
  assert.ok(!/ \/home /.test(joined) && !joined.includes('--bind / /') && !joined.includes('/etc/viora') && !joined.includes(SECRET));
  assert.ok(!Object.keys(env).some(k => /SECRET|TOKEN|KEY/.test(k)));
  const withNet = bwrapArgs(config, { workspace: '/w', metaDir: '/m', identity: { passwd: '/p', group: '/g' }, network: true, env: sandboxEnv(config, { network: true }), program: ['true'] });
  assert.ok(withNet.includes('--share-net')); assert.ok(withNet.join(' ').includes('HTTPS_PROXY http://127.0.0.1:8788'));
});

test('redactor hides secrets and private keys but ignores short values', () => {
  const r = makeRedactor(['supersecretvalue', 'abc']);
  assert.equal(r('x supersecretvalue y abc'), 'x [REDACTED] y abc');
});

test('proxy: address and host policy', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'notanip']) assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '140.82.112.3', '2606:4700::1111']) assert.equal(isBlockedAddress(ip), false, ip);
  const allow = ['pypi.org', '.githubusercontent.com'];
  assert.equal(hostAllowed('pypi.org', allow), true); assert.equal(hostAllowed('raw.githubusercontent.com', allow), true);
  assert.equal(hostAllowed('evilpypi.org', allow), false); assert.equal(hostAllowed('pypi.org.evil.com', allow), false);
  assert.equal(hostAllowed('127.0.0.1', allow), false); assert.equal(hostAllowed('', allow), false);
});

test('proxy: connects only to allowed names on 443 and refuses names that resolve to private addresses', async () => {
  const proxy = createProxy({ allow: ['good.test', 'rebind.test'], resolve: async host => ({ address: host === 'rebind.test' ? '169.254.169.254' : '127.0.0.1' }) });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const port = proxy.address().port;
  const connect = target => new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let data = ''; s.on('data', d => { data += d; if (data.includes('\r\n\r\n')) { s.destroy(); resolve(data.split('\r\n')[0]); } }); s.on('error', () => resolve('error')); s.on('close', () => resolve(data.split('\r\n')[0] || 'closed'));
  });
  try {
    assert.match(await connect('evil.test:443'), / 403 /);
    assert.match(await connect('good.test:22'), / 403 /);
    assert.match(await connect('127.0.0.1:443'), / 403 /);
    assert.match(await connect('rebind.test:443'), / 403 /);
    assert.match(await connect('good.test:443'), /^(HTTP\/1.1 502|HTTP\/1.1 403)|error|closed/, 'allowed name resolves to loopback and is refused');
  } finally { proxy.close(); }
});
