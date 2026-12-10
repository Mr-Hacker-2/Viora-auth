import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* Proves the Smart Response level reaches the provider request: a different answer budget, a different server
   guide, and the review pass only on Max and Ultra. The website has sent `responseLevel` for a while; before
   response-level.js the server ignored it. */

const root = fileURLToPath(new URL('..', import.meta.url));
const secret = 'response-level-api-secret';
const makeToken = email => {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 60_000 })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
};
const freePort = () => new Promise((resolve, reject) => { const s = http.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sse = obj => 'data: ' + JSON.stringify(obj) + '\n\n';

function startMockProvider(reply = 'Draft answer.') {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const system = String(body.messages?.[0]?.content || '');
    calls.push({ model: body.model, stream: body.stream === true, system, temperature: body.temperature, max_tokens: body.max_tokens, keys: Object.keys(body) });
    if (body.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ score: 9, retry: false }) } }] }));
    }
    const humanizer = system.includes('You are Viora Humanizer');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse({ choices: [{ delta: { content: humanizer ? 'The report covers the topic and reads clearly.' : reply } }] }));
    res.write(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, calls, close: () => server.close() })));
}

async function startServer(providerPort) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: secret,
      NVIDIA_API_KEY: 'test-key', NVIDIA_API_URL: 'http://127.0.0.1:' + providerPort }
  });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) return { base, child }; } catch {} await new Promise(r => setTimeout(r, 100)); }
  child.kill(); throw new Error('server did not start');
}

async function chat(base, email, body) {
  const response = await fetch(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + makeToken(email) }, body: JSON.stringify(body) });
  const text = await response.text();
  const events = [...text.matchAll(/^data: (\{.*\})$/gm)].map(m => JSON.parse(m[1]));
  const answer = events.map(e => e.choices?.[0]?.delta?.content).filter(Boolean).join('');
  return { status: response.status, text, events, answer, level: events.find(e => e.viora_level)?.viora_level };
}

const question = [{ role: 'user', content: 'What is 17 * 23?' }];
const streams = calls => calls.filter(c => c.stream);
const reviews = calls => calls.filter(c => !c.stream);

test('each level sends its own budget, guide and review decision to the provider', { timeout: 90000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });

  const seen = [];
  for (const level of ['low', 'balanced', 'max', 'ultra']) {
    const mark = provider.calls.length;
    const result = await chat(base, level + '@example.test', { assistant: 'flash', responseLevel: level, messages: question });
    assert.equal(result.status, 200, level);
    assert.equal(result.answer, 'Draft answer.', level + ' still streams the answer');
    assert.match(result.text, /data: \[DONE\]/, level);
    const calls = provider.calls.slice(mark);
    const main = streams(calls)[0];
    assert.match(main.system, new RegExp('RESPONSE LEVEL — ' + level.toUpperCase() + ' \\(server\\)'), level + ' gets its server guide');
    for (const other of ['LOW', 'BALANCED', 'MAX', 'ULTRA'].filter(x => x !== level.toUpperCase())) {
      assert.doesNotMatch(main.system, new RegExp('RESPONSE LEVEL — ' + other), level + ' must not carry the ' + other + ' guide');
    }
    const reviewCount = reviews(calls).length;
    assert.equal(reviewCount, level === 'max' || level === 'ultra' ? 1 : 0, level + ' review pass');
    assert.equal(result.level.applied, true, level + ' reports that it was applied');
    assert.equal(result.level.level, level);
    assert.equal(result.level.maxTokens, main.max_tokens, 'the report matches the request that was sent');
    assert.equal(result.level.review, reviewCount === 1);
    for (const call of calls) for (const key of call.keys) {
      assert.ok(['model', 'messages', 'temperature', 'max_tokens', 'stream'].includes(key), 'unexpected request parameter: ' + key);
    }
    seen.push({ level, tokens: main.max_tokens, temperature: main.temperature });
  }
  assert.deepEqual(seen.map(x => x.tokens), [1200, 2048, 2560, 3072], 'the four levels really differ');
  assert.equal(new Set(seen.map(x => x.temperature)).size, 1, 'the level does not change the temperature');
});

test('a missing, unknown or malformed level behaves like Balanced and never like Ultra', { timeout: 60000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  for (const level of [undefined, 'HIGH', 4, null, { level: 'ultra' }]) {
    const mark = provider.calls.length;
    const result = await chat(base, 'unset@example.test', { assistant: 'flash', ...(level === undefined ? {} : { responseLevel: level }), messages: question });
    assert.equal(result.status, 200);
    const main = streams(provider.calls.slice(mark))[0];
    assert.equal(main.max_tokens, 2048, JSON.stringify(level) + ' uses the Balanced budget');
    assert.match(main.system, /RESPONSE LEVEL — BALANCED/);
    assert.equal(reviews(provider.calls.slice(mark)).length, 0, 'no review pass for an unknown level');
    assert.equal(result.level.level, 'balanced');
  }
});

test('the Humanizer is not limited by a level, and says so', { timeout: 60000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  const result = await chat(base, 'writer@example.test', { assistant: 'humanize', responseLevel: 'low', messages: [{ role: 'user', content: JSON.stringify({ draft: 'The report is comprehensive and robust.' }) }] });
  assert.equal(result.status, 200);
  const main = streams(provider.calls)[0];
  assert.ok(main.max_tokens > 4000, 'a rewrite keeps room for the whole draft');
  assert.doesNotMatch(main.system, /RESPONSE LEVEL — LOW/);
  assert.equal(result.level.applied, false);
  assert.match(result.level.note, /Writing Studio/);
});

test('an explicit smaller max_tokens from the client lowers the level budget and the report says so', { timeout: 60000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  let mark = provider.calls.length;
  const smaller = await chat(base, 'a@example.test', { assistant: 'flash', responseLevel: 'ultra', max_tokens: 100, messages: question });
  const sent = streams(provider.calls.slice(mark))[0].max_tokens;
  assert.equal(sent, 100, 'a smaller client value is kept');
  assert.equal(smaller.level.maxTokens, sent, 'the report shows the budget that was sent, not the level cap');
  mark = provider.calls.length;
  await chat(base, 'b@example.test', { assistant: 'flash', responseLevel: 'low', max_tokens: 99999, messages: question });
  assert.equal(streams(provider.calls.slice(mark))[0].max_tokens, 1200, 'a larger client value cannot raise the level cap');
});

test('a continuation is never reviewed, even at Ultra', { timeout: 60000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  const result = await chat(base, 'cont@example.test', {
    continuation: true, assistant: 'flash', responseLevel: 'ultra',
    messages: [...question, { role: 'assistant', content: 'The answer was cut' }, { role: 'user', content: 'Continue exactly from the last word.' }]
  });
  assert.equal(result.status, 200);
  /* The short classifier call (max_tokens 140) is the intent reader, not the review. The review call uses 120. */
  assert.equal(provider.calls.filter(c => !c.stream && c.max_tokens === 120).length, 0, 'a half-written answer is not rewritten by the review pass');
  assert.equal(result.events.some(e => e.viora_quality || e.viora_retry), false, 'the page is not told an answer was reviewed or repaired');
  assert.equal(result.level.review, false);
  assert.equal(result.level.maxTokens, 3072, 'Ultra still keeps its own budget for Flash');
});

test('a careful answer gets real quality notes, and simple chat does not pay for them', { timeout: 60000 }, async t => {
  const provider = await startMockProvider('Here is the code:\n```js\nconst = 1;\n```');
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  const careful = await chat(base, 'notes@example.test', { assistant: 'flash', responseLevel: 'max', messages: question });
  const notes = careful.events.find(e => e.viora_notes)?.viora_notes;
  assert.ok(notes, 'the page is told what is wrong with the answer');
  assert.match(notes.notes.join(' '), /syntax check/i, 'the broken code block is named');
  const quick = await chat(base, 'quick@example.test', { assistant: 'flash', messages: question });
  assert.equal(quick.events.some(e => e.viora_notes), false, 'a normal reply runs no note pass');
});

test('the client level rule and the server guide are not both sent', { timeout: 60000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  let mark = provider.calls.length;
  await chat(base, 'rule@example.test', { assistant: 'flash', responseLevel: 'max', context: { instructions: 'Smart Response level: Max. Be careful.' }, messages: question });
  const withRule = streams(provider.calls.slice(mark))[0];
  assert.match(withRule.system, /Smart Response level: Max\./, 'the client rule reaches the model');
  assert.doesNotMatch(withRule.system, /RESPONSE LEVEL — MAX \(server\)/, 'the server guide is not repeated');
  assert.equal(withRule.max_tokens, 2560, 'the level budget still applies');
  mark = provider.calls.length;
  await chat(base, 'norule@example.test', { assistant: 'flash', responseLevel: 'max', messages: question });
  const without = streams(provider.calls.slice(mark))[0];
  assert.match(without.system, /RESPONSE LEVEL — MAX \(server\)/, 'without a client rule, the server supplies one');
});
