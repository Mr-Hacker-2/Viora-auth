import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const secret = 'outage-secret';
const token = email => { const p = Buffer.from(JSON.stringify({ email, exp: Date.now() + 120000 })).toString('base64url'); return p + '.' + crypto.createHmac('sha256', secret).update(p).digest('base64url'); };
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const listen = (handler, port) => new Promise(r => { const s = http.createServer(handler); s.listen(port, '127.0.0.1', () => r(s)); });

test('chat still answers when storage (B2) rejects every request with 403', { timeout: 30000 }, async t => {
  const sse = o => 'data: ' + JSON.stringify(o) + '\n\n';
  const nvPort = await freePort(), b2Port = await freePort(), port = await freePort();
  const nv = await listen(async (req, res) => { for await (const _ of req); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(sse({ choices: [{ delta: { content: 'Hello there ' }, finish_reason: null }] })); res.end(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'); }, nvPort);
  const b2 = await listen((req, res) => { req.resume(); res.writeHead(403); res.end('forbidden'); }, b2Port);
  const child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: 'ignore', env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: secret,
    NVIDIA_API_KEY: 'nvapi-test', NVIDIA_API_URL: `http://127.0.0.1:${nvPort}/v1`, B2_KEY_ID: 'k', B2_APP_KEY: 'k', B2_BUCKET: 'b', B2_ENDPOINT: `http://127.0.0.1:${b2Port}`, B2_REGION: 'us-east-005', INTEL_WORKER_DISABLED: '1' } });
  t.after(() => { child.kill(); nv.close(); b2.close(); });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const res = await fetch(base + '/api/chat', { method: 'POST', headers: { Authorization: 'Bearer ' + token('a@example.com'), 'Content-Type': 'application/json' }, body: JSON.stringify({ assistant: 'flash', web: false, messages: [{ role: 'user', content: 'hi' }] }) });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 200));
  assert.match(text, /Hello there/);
});
