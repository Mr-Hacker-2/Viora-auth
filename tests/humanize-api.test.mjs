import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { humanizeWordCount } from '../humanize-control.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const secret = 'humanizer-api-test-secret';
const token = email => {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 60_000 })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
};
const freePort = () => new Promise(resolve => { const server = http.createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
const FIRST_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
const frame = value => 'data: ' + JSON.stringify(value) + '\n\n';

async function setup({ alwaysShort = false, correctMissingFacts = false } = {}) {
  const calls = [];
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}'); calls.push(body.model); requests.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const prompt = String(body.messages?.at(-1)?.content || '');
    const retryPrompt = body.messages?.some(message => message.role === 'system' && String(message.content).includes('omitted protected details'));
    const sourceFacts = 'Acme Corp reported 42.5% growth in 2023 (Smith et al., 2024). Contact NASA at https://acme.example/report or help@acme.example.';
    const text = correctMissingFacts
      ? `${retryPrompt ? sourceFacts + ' ' : ''}${Array.from({ length: 700 }, (_, i) => (retryPrompt ? 'word' : 'rejected') + i).join(' ')}`
      : alwaysShort || body.model === FIRST_MODEL
      ? 'This answer is only twelve words, but it lost the complete draft.'
      : Array.from({ length: 700 }, (_, i) => 'word' + i).join(' ');
    if (body.model === FIRST_MODEL && prompt.includes('simulate interrupted')) {
      res.write(frame({ choices: [{ delta: { content: 'partial response' } }] }));
      return res.end();
    }
    res.write(frame({ choices: [{ delta: { content: text } }] }));
    res.write(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const serverPort = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(serverPort), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x',
      TOKEN_SECRET: secret, HUMANIZER_MODELS: '', NVIDIA_API_KEY: 'test-key', NVIDIA_API_URL: 'http://127.0.0.1:' + provider.address().port }
  });
  const base = 'http://127.0.0.1:' + serverPort;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
  return { base, child, provider, calls, requests };
}
async function humanize(base, draft) {
  const prompt = 'Rewrite only JSON data: ' + JSON.stringify({ draft, voice_sample: '' });
  const response = await fetch(base + '/api/chat', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token('humanizer@example.test') },
    body: JSON.stringify({ assistant: 'humanize', messages: [{ role: 'user', content: prompt }] }) });
  return { status: response.status, text: await response.text() };
}
test('a complete 12-word stream is discarded and the next model supplies the full 1,119-word rewrite', { timeout: 60000 }, async t => {
  const ctx = await setup(); t.after(() => { ctx.child.kill(); ctx.provider.close(); });
  const draft = Array.from({ length: 1119 }, (_, i) => 'draft' + i).join(' ');
  const result = await humanize(ctx.base, draft);
  const events = [...result.text.matchAll(/^data: (\{.*\})$/gm)].map(match => JSON.parse(match[1]));
  const output = events.map(event => event.choices?.[0]?.delta?.content || '').join('');
  assert.equal(result.status, 200);
  assert.ok(events.some(event => event.viora_retry), 'fallback is reported');
  assert.deepEqual(ctx.calls, [FIRST_MODEL, 'moonshotai/kimi-k3']);
  assert.equal(output.split(/\s+/).filter(Boolean).length, 700);
  assert.doesNotMatch(result.text, /This answer is only twelve words/);
  assert.match(result.text, /data: \[DONE\]/);
});

test('a facts-missing rewrite gets specific fallback guidance while retaining the original draft', { timeout: 60000 }, async t => {
  const ctx = await setup({ correctMissingFacts: true }); t.after(() => { ctx.child.kill(); ctx.provider.close(); });
  const sourceFacts = 'Acme Corp reported 42.5% growth in 2023 (Smith et al., 2024). Contact NASA at https://acme.example/report or help@acme.example.';
  const draft = sourceFacts + ' ' + Array.from({ length: 688 - humanizeWordCount(sourceFacts) }, () => 'context').join(' ');
  const result = await humanize(ctx.base, draft);
  const events = [...result.text.matchAll(/^data: (\{.*\})$/gm)].map(match => JSON.parse(match[1]));
  const output = events.map(event => event.choices?.[0]?.delta?.content || '').join('');
  const retryMessages = ctx.requests[1].messages;
  const guidance = retryMessages.find(message => message.role === 'system' && message.content.includes('omitted protected details'))?.content || '';

  assert.equal(result.status, 200);
  assert.equal(humanizeWordCount(draft), 688);
  assert.equal(ctx.calls.length, 2);
  assert.match(guidance, /42\.5/);
  assert.match(guidance, /acme corp/i);
  assert.match(guidance, /https:\/\/acme\.example\/report/);
  assert.ok(retryMessages.at(-1).content.includes(draft), 'the original draft remains in the retry context');
  assert.match(output, /42\.5%/);
  assert.match(output, /help@acme\.example/);
  assert.doesNotMatch(output, /rejected0/, 'the rejected first rewrite is not passed through');
  assert.doesNotMatch(result.text, /viora_incomplete/);
});

test('an interrupted first model is discarded and the next model is tried', { timeout: 60000 }, async t => {
  const ctx = await setup(); t.after(() => { ctx.child.kill(); ctx.provider.close(); });
  const draft = 'simulate interrupted ' + Array.from({ length: 1117 }, (_, i) => 'detail' + i).join(' ');
  const result = await humanize(ctx.base, draft);
  assert.equal(ctx.calls.length, 2);
  assert.doesNotMatch(result.text, /partial response/);
  assert.match(result.text, /word699/);
});

test('if every model returns a short answer, no rewrite text is exposed as complete', { timeout: 60000 }, async t => {
  const ctx = await setup({ alwaysShort: true }); t.after(() => { ctx.child.kill(); ctx.provider.close(); });
  const draft = Array.from({ length: 1119 }, (_, i) => 'draft' + i).join(' ');
  const result = await humanize(ctx.base, draft);
  const events = [...result.text.matchAll(/^data: (\{.*\})$/gm)].map(match => JSON.parse(match[1]));
  assert.deepEqual(ctx.calls, [FIRST_MODEL, 'moonshotai/kimi-k3', 'z-ai/glm-5.3', 'deepseek-ai/deepseek-v4.1-flash']);
  assert.ok(events.some(event => event.viora_incomplete));
  assert.equal(events.flatMap(event => event.choices?.[0]?.delta?.content || '').join(''), '');
  assert.match(result.text, /data: \[DONE\]/);
});

test('a rewrite that still sounds machine-written gets one more attempt with specific guidance, then the better one is used', { timeout: 60000 }, async t => {
  const calls = [], requests = [];
  const provider = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}'); calls.push(body.model); requests.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const firstAttempt = calls.length === 1;
    const filler = Array.from({ length: 700 }, (_, i) => 'word' + i).join(' ');
    const text = (firstAttempt ? 'Furthermore, we leveraged a robust plan. ' : 'We made a plan. ') + filler;
    res.write(frame({ choices: [{ delta: { content: text } }] }));
    res.write(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const serverPort = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: 'ignore', env: { ...process.env, PORT: String(serverPort), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: secret, HUMANIZER_MODELS: '', NVIDIA_API_KEY: 'test-key', NVIDIA_API_URL: 'http://127.0.0.1:' + provider.address().port } });
  t.after(() => { child.kill(); provider.close(); });
  const base = 'http://127.0.0.1:' + serverPort;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
  const draft = 'We changed the plan. ' + Array.from({ length: 690 }, (_, i) => 'word' + i).join(' ');
  const result = await humanize(base, draft);
  const events = [...result.text.matchAll(/^data: (\{.*\})$/gm)].map(match => JSON.parse(match[1]));
  const output = events.map(event => event.choices?.[0]?.delta?.content || '').join('');
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2, 'exactly one extra attempt for style');
  const guidance = requests[1].messages.find(message => message.role === 'system' && message.content.includes('did not read like a person wrote it'))?.content || '';
  assert.match(guidance, /furthermore/);
  assert.match(guidance, /leverage/);
  assert.ok(requests[1].messages.at(-1).content.includes(draft), 'the original draft is still sent');
  assert.match(output, /^We made a plan\./, 'the cleaner second rewrite is delivered');
  assert.doesNotMatch(output, /Furthermore/);
  assert.ok(requests[0].max_tokens >= 4096 && requests[0].top_p === 0.92);
  assert.doesNotMatch(result.text, /viora_incomplete/);
});
