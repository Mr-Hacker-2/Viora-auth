import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEngine } from '../linux-engine/src/server.js';
import { loadConfig } from '../linux-engine/src/config.js';
import { linuxUserHash } from '../linux-client.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const TOKEN_SECRET = 'linux-int-secret', ENGINE_SECRET = 'engine-signing-secret-'.padEnd(48, 'z');
const token = email => { const p = Buffer.from(JSON.stringify({ email, exp: Date.now() + 300000 })).toString('base64url'); return p + '.' + crypto.createHmac('sha256', TOKEN_SECRET).update(p).digest('base64url'); };
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const block = o => '```viora-tool\n' + JSON.stringify(o) + '\n```';

/* A stand-in AI provider. Each call takes the next scripted reply (a string, or a function of the request) and records the request. */
async function mockProvider(script) {
  const requests = [], port = await freePort();
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}'); requests.push(body);
    const next = script[Math.min(requests.length - 1, script.length - 1)];
    const content = typeof next === 'function' ? next(body, requests) : next;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => server.close() };
}

async function world(script, { credits = '1000', admin = 'admin@example.com' } = {}) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'linux-int-'));
  const config = loadConfig({ ENGINE_SECRET, ENGINE_BACKEND: 'dev', ENGINE_ALLOW_UNSANDBOXED: '1', ENGINE_DATA_DIR: dataDir, ENGINE_PORT: '1', ENGINE_PROXY_PORT: '1' });
  config.port = 0; config.proxy.port = 0;
  const engine = await createEngine(config); const { port: enginePort } = await engine.listen();
  const nv = await mockProvider(script);
  const port = await freePort(), b2 = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'tests/mock-auth-provider.mjs')).href, 'server.js'], { cwd: root, stdio: 'ignore', env: {
    ...process.env, PORT: String(port), BASE_URL: base, SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', TOKEN_SECRET,
    B2_KEY_ID: 'k', B2_APP_KEY: 'k', B2_BUCKET: 'b', B2_ENDPOINT: `http://127.0.0.1:${b2}`, B2_REGION: 'us-east-005', MOCK_B2_PORT: String(b2),
    NVIDIA_API_KEY: 'nvapi-test', NVIDIA_API_URL: nv.url, ADMIN_EMAILS: admin, INTEL_WORKER_DISABLED: '1',
    LINUX_ENGINE_URL: `http://127.0.0.1:${enginePort}`, LINUX_ENGINE_SECRET: ENGINE_SECRET, LINUX_CREDITS_PER_WINDOW: credits } });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const chat = async (email, text, extra = {}) => {
    const res = await fetch(base + '/api/chat', { method: 'POST', headers: { Authorization: 'Bearer ' + token(email), 'Content-Type': 'application/json' }, body: JSON.stringify({ assistant: 'flash', web: false, webEnabled: false, messages: [{ role: 'user', content: text }], ...extra }) });
    const raw = await res.text(); const events = [], out = { status: res.status, text: '', events, done: false, raw };
    for (const line of raw.split('\n')) { if (!line.startsWith('data:')) continue; const p = line.slice(5).trim(); if (p === '[DONE]') { out.done = true; continue; } try { const j = JSON.parse(p); events.push(j); out.text += j.choices?.[0]?.delta?.content || ''; } catch {} }
    return out;
  };
  const api = (email, method, p, body) => fetch(base + p, { method, headers: { Authorization: 'Bearer ' + token(email), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  return { chat, api, nv, dataDir, engine, async stop() { child.kill(); nv.close(); await engine.close(); await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}

test('a chat that needs Linux really runs the command and reports its true result', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'echo viora-was-here > proof.txt && python3 -c "print(6*7)"' }), (body, reqs) => {
    const last = body.messages.at(-1).content; const result = JSON.parse(last.split('\n')[1]);
    return `The command exited with code ${result.exitCode} and printed ${result.stdout.trim()}.`;
  }]);
  try {
    const r = await w.chat('user@example.com', 'please run a python script that prints 6*7');
    assert.equal(r.status, 200); assert.equal(r.done, true);
    assert.equal(r.text, 'The command exited with code 0 and printed 42.');
    const steps = r.events.filter(e => e.viora_linux); assert.deepEqual(steps.map(e => e.viora_linux.step), ['start', 'end']);
    assert.equal(steps[1].viora_linux.stdout.trim(), '42'); assert.equal(steps[1].viora_linux.exitCode, 0); assert.equal(steps[1].viora_linux.ok, true);
    const summary = r.events.find(e => e.viora_linux_summary).viora_linux_summary; assert.equal(summary.calls, 1); assert.ok(summary.creditsUsed >= 5); assert.ok(summary.creditsRemaining < 1000);
    assert.equal(r.events.at(-1).choices[0].finish_reason, 'stop');
    assert.match(w.nv.requests[0].messages[0].content, /private Linux computer/, 'the model was told it has a computer');
    assert.equal(await fsp.readFile(path.join(w.dataDir, 'workspaces', linuxUserHash('user@example.com'), 'proof.txt'), 'utf8'), 'viora-was-here\n', 'the file persists in that account\'s own home');
    const usage = await w.api('user@example.com', 'GET', '/api/linux/usage');
    assert.equal(usage.body.enabled, true); assert.equal(usage.body.limit, 1000); assert.equal(usage.body.windowHours, 5); assert.equal(usage.body.used, summary.creditsUsed); assert.ok(usage.body.resetsAt);
  } finally { await w.stop(); }
});

test('a failing command is reported as failing, with the real error', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'python3 -c "import nosuchmodule"' }), body => { const r = JSON.parse(body.messages.at(-1).content.split('\n')[1]); return `It failed (exit ${r.exitCode}): ${r.stderr.trim().split('\n').at(-1)}`; }]);
  try {
    const r = await w.chat('user@example.com', 'run python and import nosuchmodule');
    assert.match(r.text, /It failed \(exit 1\): ModuleNotFoundError/);
    const end = r.events.find(e => e.viora_linux?.step === 'end').viora_linux; assert.equal(end.ok, false); assert.equal(end.exitCode, 1); assert.match(end.stderr, /No module named/);
  } finally { await w.stop(); }
});

test('ordinary questions stay on the normal streaming path and never touch Linux', { timeout: 60000 }, async () => {
  const w = await world(['should not be used']);
  try {
    const r = await w.chat('user@example.com', 'what is the capital of France');
    assert.ok(!r.events.some(e => e.viora_linux) && !w.nv.requests.some(q => JSON.stringify(q).includes('private Linux computer')));
  } finally { await w.stop(); }
});

test('the client can switch Linux off for a request', { timeout: 60000 }, async () => {
  const w = await world(['x']);
  try { await w.chat('user@example.com', 'run python for me', { linux: false }); assert.ok(!w.nv.requests.some(q => JSON.stringify(q).includes('private Linux computer'))); } finally { await w.stop(); }
});

test('secrets never reach the model or the browser', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'env; echo $ENGINE_SECRET' }), 'done']);
  try {
    const r = await w.chat('user@example.com', 'run env and show me everything');
    for (const q of w.nv.requests) assert.ok(!JSON.stringify(q).includes(ENGINE_SECRET), 'engine secret in a prompt');
    assert.ok(!r.raw.includes(ENGINE_SECRET), 'engine secret in the response');
    assert.ok(!r.raw.includes('NVIDIA_API_KEY') && !r.raw.includes('nvapi-test') && !r.raw.includes('TOKEN_SECRET'), 'server secrets visible to the sandbox');
  } finally { await w.stop(); }
});

/* The dev backend used here has no mount namespace; hiding other accounts' paths is the bwrap backend's job and is checked by deploy/verify-host.sh on the real host. */
test('accounts have separate homes: one account\'s files are not in another\'s', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'echo mine > private.txt' }), 'ok', block({ tool: 'exec', command: 'ls -a' }), body => 'listing: ' + JSON.parse(body.messages.at(-1).content.split('\n')[1]).stdout]);
  try {
    await w.chat('alice@example.com', 'run a command to save a file');
    const r = await w.chat('bob@example.com', 'run a command and list files');
    assert.ok(!r.text.includes('mine') && !r.text.includes('private.txt'), r.text);
  } finally { await w.stop(); }
});

test('an exhausted allowance stops execution and the person is told', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'echo one' }), 'first done', block({ tool: 'exec', command: 'echo two' }), 'The allowance is used up, so I could not run it.'], { credits: '6' });
  try {
    const first = await w.chat('user@example.com', 'run echo one'); assert.equal(first.events.find(e => e.viora_linux?.step === 'end').viora_linux.ok, true);
    const second = await w.chat('user@example.com', 'run echo two');
    const end = second.events.find(e => e.viora_linux?.step === 'end').viora_linux;
    assert.equal(end.ok, false); assert.equal(end.error, 'out_of_credits'); assert.match(second.text, /used up/);
    assert.ok(!(await fsp.readdir(path.join(w.dataDir, 'logs')).then(async names => (await Promise.all(names.map(n => fsp.readFile(path.join(w.dataDir, 'logs', n), 'utf8')))).join(''))).includes('echo two'), 'the refused command never reached the engine');
  } finally { await w.stop(); }
});

test('suspending the engine stops Linux in chat, and resuming brings it back', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'echo hi' }), 'done']);
  try {
    assert.equal((await w.api('admin@example.com', 'POST', '/api/admin/linux/suspend', { reason: 'testing' })).body.suspended, true);
    const status = (await w.api('admin@example.com', 'GET', '/api/admin/linux/status')).body;
    assert.equal(status.suspended, true); assert.equal(status.suspendedReason, 'testing'); assert.equal(status.enabled, false); assert.equal(status.reachable, true);
    assert.equal((await w.api('user@example.com', 'GET', '/api/linux/usage')).body.enabled, false);
    const blocked = await w.chat('user@example.com', 'run echo hi');
    assert.ok(!blocked.events.some(e => e.viora_linux), 'no commands while suspended');
    await w.api('admin@example.com', 'POST', '/api/admin/linux/resume', {});
    assert.equal((await w.api('admin@example.com', 'GET', '/api/admin/linux/status')).body.suspended, false);
  } finally { await w.stop(); }
});

test('admin API: status, history, usage, reset; and ordinary users are refused', { timeout: 60000 }, async () => {
  const w = await world([block({ tool: 'exec', command: 'echo hi > f.txt' }), 'done']);
  try {
    await w.chat('user@example.com', 'run echo hi into a file');
    const status = (await w.api('admin@example.com', 'GET', '/api/admin/linux/status')).body;
    assert.equal(status.configured, true); assert.equal(status.reachable, true); assert.equal(status.engine.limits.maxConcurrent, 2); assert.equal(status.credits.perWindow, 1000);
    assert.ok(!JSON.stringify(status).includes(ENGINE_SECRET) && !JSON.stringify(status).includes('127.0.0.1:'), 'no secret or engine address is shown');
    const hist = (await w.api('admin@example.com', 'GET', '/api/admin/linux/history?limit=5&email=user@example.com')).body.items;
    assert.equal(hist.length, 1); assert.equal(hist[0].command, 'echo hi > f.txt'); assert.equal(hist[0].exitCode, 0); assert.equal(hist[0].userHash, linuxUserHash('user@example.com').slice(0, 8));
    assert.equal((await w.api('admin@example.com', 'GET', '/api/admin/linux/history?email=other@example.com')).body.items.length, 0);
    assert.ok((await w.api('admin@example.com', 'GET', '/api/admin/linux/usage?email=user@example.com')).body.used >= 5);
    assert.equal((await w.api('admin@example.com', 'POST', '/api/admin/linux/workspace/reset', { email: 'user@example.com', confirm: 'wrong@example.com' })).status, 400);
    assert.equal((await w.api('admin@example.com', 'POST', '/api/admin/linux/workspace/reset', { email: 'user@example.com', confirm: 'USER@example.com' })).body.ok, true);
    await assert.rejects(fsp.access(path.join(w.dataDir, 'workspaces', linuxUserHash('user@example.com'), 'f.txt')));
    for (const [m, p] of [['GET', '/api/admin/linux/status'], ['POST', '/api/admin/linux/suspend'], ['POST', '/api/admin/linux/restart'], ['GET', '/api/admin/linux/history']]) assert.equal((await w.api('user@example.com', m, p, m === 'POST' ? {} : undefined)).status, 403, p);
    const audit = await (await w.api('admin@example.com', 'GET', '/api/admin/activity')).body;
    assert.ok(audit.events.some(e => e.action === 'linux_workspace_reset'), 'admin actions are audit-logged');
  } finally { await w.stop(); }
});

test('with no engine configured the feature is simply off', { timeout: 60000 }, async () => {
  const w = await world(['plain answer']);
  try {
    // Point at a dead address by stopping the engine first.
    await w.engine.close();
    const usage = await w.api('user@example.com', 'GET', '/api/linux/usage'); assert.equal(usage.body.enabled, false);
    const status = (await w.api('admin@example.com', 'GET', '/api/admin/linux/status')).body; assert.equal(status.reachable, false); assert.ok(status.error);
    const r = await w.chat('user@example.com', 'run a python script');
    assert.ok(!r.events.some(e => e.viora_linux));
  } finally { await w.stop(); }
});
