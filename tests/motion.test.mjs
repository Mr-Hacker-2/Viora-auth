/* Viora Motion. NVIDIA is replaced by a local HTTP server that speaks the documented Cosmos3 contract (200 with b64_video, or 202 + NVCF-REQID then polling).
   That server exists only in this test file: the product code has no fake generator and always calls the configured NVIDIA URL. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createMotionService, parseImage, imageSize, autoAspect, mapProviderStatus, MotionError } from '../motion.js';
import { defaultLabsTools, handleLabsAdmin, handleLabsPublic } from '../labs-cms.js';

const png = (w = 640, h = 360) => { const b = Buffer.alloc(64); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const jpeg = (w = 300, h = 500) => { const b = Buffer.alloc(64); Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).copy(b); b.write('JFIF', 6); Buffer.from([0xff, 0xc0, 0, 17, 8]).copy(b, 20); b.writeUInt16BE(h, 25); b.writeUInt16BE(w, 27); return b; };
const webp = (w = 512, h = 512) => { const b = Buffer.alloc(40); b.write('RIFF', 0); b.write('WEBP', 8); b.write('VP8X', 12); b[24] = (w - 1) & 255; b[25] = ((w - 1) >> 8) & 255; b[27] = (h - 1) & 255; b[28] = ((h - 1) >> 8) & 255; return b; };
const dataUri = (bytes, mime = 'image/png') => `data:${mime};base64,${bytes.toString('base64')}`;
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(300, 7)]);
const KEY = 'nvapi-test-secret-key';

async function mockNvidia(handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    const entry = { method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : null };
    seen.push(entry);
    await handler(entry, req, res, seen);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, seen, base: 'http://127.0.0.1:' + server.address().port };
}
const ok = (res, body = { b64_video: mp4.toString('base64') }) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const reply = (res, status, body = {}, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };

/* An HTTP front for the service so every request goes through handle(), exactly as server.js calls it. */
async function front(env, opts = {}) {
  const log = { errors: [], error: (...a) => log.errors.push(a.join(' ')) };
  const service = createMotionService({ env: { NVIDIA_API_KEY: KEY, MOTION_COOLDOWN_MS: '0', MOTION_POLL_MS: '50', ...env }, log, ...opts });
  const server = http.createServer((req, res) => {
    const email = req.headers['x-user'] || 'ann@example.test';
    service.handle(req, res, new URL(req.url, 'http://x'), { user: { email }, cors: () => ({}) });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, { method = 'GET', body, user } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(user ? { 'x-user': user } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const type = r.headers.get('content-type') || '';
    return { status: r.status, type, data: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), headers: r.headers };
  };
  const settle = async (id, user, ms = 8000) => { const end = Date.now() + ms; for (;;) { const j = await call('/api/motion/jobs/' + id, { user }); if (!['queued', 'running'].includes(j.data.status) || Date.now() > end) return j.data; await new Promise(r => setTimeout(r, 25)); } };
  return { service, call, settle, log, stop: () => { service.jobs.clear(); server.close(); } };
}
const gen = (extra = {}) => ({ image: dataUri(png()), prompt: 'The camera slowly pushes in while clouds drift past', ...extra });

test('image validation reads the bytes, not the declared type, and enforces size and dimensions', () => {
  assert.equal(parseImage(dataUri(png()), 4e6).kind, 'png');
  assert.equal(parseImage(dataUri(jpeg(), 'text/plain'), 4e6).mime, 'image/jpeg', 'declared type is ignored');
  assert.equal(parseImage(jpeg().toString('base64'), 4e6).kind, 'jpeg', 'bare base64 is accepted');
  assert.equal(parseImage(dataUri(webp()), 4e6).kind, 'webp');
  assert.deepEqual(parseImage(dataUri(png(1920, 1080)), 4e6).size, { width: 1920, height: 1080 });
  assert.deepEqual(imageSize(jpeg(300, 500), 'jpeg'), { width: 300, height: 500 });
  assert.deepEqual(imageSize(webp(800, 600), 'webp'), { width: 800, height: 600 });
  for (const [bad, code] of [[Buffer.from('GIF89a......'), 'unsupported_image'], [Buffer.from('MZ\x90\x00 not an image at all'), 'unsupported_image'], [png(32, 32), 'image_too_small'], [png(9000, 100), 'image_too_large']]) {
    assert.throws(() => parseImage(dataUri(bad), 4e6), e => e instanceof MotionError && e.code === code, code);
  }
  assert.throws(() => parseImage(dataUri(Buffer.concat([png(), Buffer.alloc(2e6)])), 1e6), e => e.code === 'image_too_large' && e.status === 413);
  assert.throws(() => parseImage('', 4e6), e => e.code === 'invalid_image');
  assert.throws(() => parseImage('data:image/png;base64,@@@@', 4e6), e => e.code === 'invalid_image');
  assert.equal(autoAspect({ width: 1920, height: 1080 }), '16_9');
  assert.equal(autoAspect({ width: 1000, height: 1000 }), '1_1');
  assert.equal(autoAspect({ width: 1080, height: 1920 }), '9_16');
  assert.equal(autoAspect({ width: 800, height: 600 }), '4_3');
  assert.equal(autoAspect({ width: 600, height: 800 }), '3_4');
  assert.equal(autoAspect(null), '16_9');
});

test('synchronous NVIDIA answer: correct request, real bytes back, owner-only access', async () => {
  const nv = await mockNvidia((e, _q, res) => ok(res)); const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/v1/cosmos/nvidia/cosmos3-nano' });
  try {
    const status = await f.call('/api/motion/status');
    assert.equal(status.data.available, true); assert.equal(status.data.modelId, 'nvidia/cosmos3-nano'); assert.equal(status.data.limits.remainingToday, 6);
    assert.ok(!JSON.stringify(status.data).includes(KEY), 'status never exposes the key');
    const start = await f.call('/api/motion/generate', { method: 'POST', body: gen({ seconds: 4, quality: '480', aspect: 'auto' }) });
    assert.equal(start.status, 202); assert.match(start.data.id, /^[a-f0-9]{24}$/);
    const done = await f.settle(start.data.id);
    assert.equal(done.status, 'done'); assert.equal(done.video.mime, 'video/mp4'); assert.equal(done.video.bytes, mp4.length);
    const sent = nv.seen[0];
    assert.equal(sent.method, 'POST'); assert.equal(sent.url, '/v1/cosmos/nvidia/cosmos3-nano'); assert.equal(sent.headers.authorization, 'Bearer ' + KEY);
    assert.equal(sent.body.model_mode, 'image2video'); assert.equal(sent.body.resolution, '480_16_9', 'auto picks the picture’s shape'); assert.equal(sent.body.num_frames, 97); assert.equal(sent.body.fps, 24);
    assert.equal(sent.body.prompt, 'The camera slowly pushes in while clouds drift past'); assert.ok(sent.body.input_reference.startsWith('data:image/png;base64,')); assert.ok(!('seed' in sent.body), 'seed is rejected by the hosted endpoint');
    const video = await f.call(`/api/motion/jobs/${start.data.id}/video`);
    assert.equal(video.status, 200); assert.equal(video.type, 'video/mp4'); assert.ok(video.data.equals(mp4), 'the downloaded file is exactly what NVIDIA returned');
    assert.equal((await f.call(`/api/motion/jobs/${start.data.id}`, { user: 'eve@example.test' })).status, 404, 'other accounts cannot see the job');
    assert.equal((await f.call(`/api/motion/jobs/${start.data.id}/video`, { user: 'eve@example.test' })).status, 404, 'or download the video');
    assert.equal((await f.call('/api/motion/status')).data.limits.remainingToday, 5);
    assert.equal((await f.call('/api/motion/jobs/' + start.data.id, { method: 'DELETE' })).status, 200); assert.equal((await f.call('/api/motion/jobs/' + start.data.id)).status, 404);
  } finally { f.stop(); nv.server.close(); }
});

test('portrait JPEG, 720p and 6 seconds map to the right NVIDIA parameters', async () => {
  const nv = await mockNvidia((e, _q, res) => ok(res)); const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x' });
  try {
    const a = await f.call('/api/motion/generate', { method: 'POST', body: { image: dataUri(jpeg(1080, 1920), 'image/jpeg'), prompt: 'Hair moves in the wind', seconds: 6, quality: '720' } });
    assert.equal((await f.settle(a.data.id)).status, 'done');
    assert.equal(nv.seen[0].body.resolution, '720_9_16'); assert.equal(nv.seen[0].body.num_frames, 145); assert.ok(nv.seen[0].body.input_reference.startsWith('data:image/jpeg'));
    const b = await f.call('/api/motion/generate', { method: 'POST', body: { image: dataUri(webp(), 'image/webp'), prompt: 'Gentle zoom', seconds: 99, quality: '4k', aspect: '1_1' } });
    assert.equal((await f.settle(b.data.id)).status, 'done');
    assert.equal(nv.seen[1].body.resolution, '480_1_1', 'unknown quality falls back to 480p'); assert.equal(nv.seen[1].body.num_frames, 97, 'unknown duration falls back to 4 s');
  } finally { f.stop(); nv.server.close(); }
});

test('asynchronous NVIDIA job: 202 + NVCF-REQID is polled until the video is ready', async () => {
  let polls = 0;
  const nv = await mockNvidia((e, _q, res) => {
    if (e.method === 'POST') return reply(res, 202, {}, { 'NVCF-REQID': 'a1b2c3d4-0000-4000-8000-123456789abc' });
    polls++; return polls < 3 ? reply(res, 202, {}, { 'NVCF-REQID': 'a1b2c3d4-0000-4000-8000-123456789abc' }) : ok(res);
  });
  const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/gen', NVIDIA_VIDEO_STATUS_URL: nv.base + '/v2/nvcf/pexec/status/' });
  try {
    const start = await f.call('/api/motion/generate', { method: 'POST', body: gen() });
    let sawPolling = false; for (let i = 0; i < 100; i++) { const j = (await f.call('/api/motion/jobs/' + start.data.id)).data; if (j.polling) sawPolling = true; if (j.status === 'done') break; await new Promise(r => setTimeout(r, 30)); }
    const done = await f.settle(start.data.id);
    assert.equal(done.status, 'done'); assert.ok(sawPolling, 'progress reports that NVIDIA is still working'); assert.equal(polls, 3);
    const statusCalls = nv.seen.filter(s => s.method === 'GET');
    assert.ok(statusCalls.every(s => s.url === '/v2/nvcf/pexec/status/a1b2c3d4-0000-4000-8000-123456789abc' && s.headers.authorization === 'Bearer ' + KEY));
    assert.equal(nv.seen.filter(s => s.method === 'POST').length, 1, 'the expensive POST is never repeated');
  } finally { f.stop(); nv.server.close(); }
});

test('a 202 with no job id, a bad result, and an unreadable body all fail cleanly with a refund', async () => {
  const modes = [(e, _q, res) => reply(res, 202), (e, _q, res) => ok(res, { b64_video: Buffer.from('this is not a video file at all, just text'.repeat(10)).toString('base64') }), (e, _q, res) => { res.writeHead(200); res.end('<html>oops</html>'); }];
  for (const handler of modes) {
    const nv = await mockNvidia(handler); const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x' });
    try {
      const s = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); const done = await f.settle(s.data.id);
      assert.equal(done.status, 'failed'); assert.equal(done.error.code, 'provider_error'); assert.ok(!('video' in done));
      assert.equal((await f.call('/api/motion/status')).data.limits.usedToday, 0, 'a failed generation does not use up the daily allowance');
    } finally { f.stop(); nv.server.close(); }
  }
});

test('NVIDIA errors become helpful messages; secrets never reach the browser; only real failures are refunded', async () => {
  const cases = [[401, {}, 'provider_auth', true], [403, {}, 'provider_auth', true], [404, {}, 'provider_unavailable', true], [429, {}, 'provider_busy', true], [500, {}, 'provider_error', true], [503, {}, 'provider_error', true],
    [422, { detail: 'Input rejected by content safety guardrails' }, 'rejected_by_safety', false], [422, { detail: 'num_frames out of range' }, 'invalid_request', true], [413, {}, 'image_too_large', true]];
  for (const [status, body, code, refunded] of cases) {
    const nv = await mockNvidia((e, _q, res) => reply(res, status, { ...body, leaked: KEY })); const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x' });
    try {
      const s = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); const done = await f.settle(s.data.id);
      assert.equal(done.status, 'failed', String(status)); assert.equal(done.error.code, code, String(status));
      assert.ok(done.error.message.length > 20 && !done.error.message.includes(KEY) && !JSON.stringify(done).includes(KEY), 'no provider body or key in the message');
      assert.equal((await f.call('/api/motion/status')).data.limits.usedToday, refunded ? 0 : 1, `status ${status} refund`);
    } finally { f.stop(); nv.server.close(); }
  }
  assert.equal(mapProviderStatus(401).status, 503, 'an upstream auth failure is reported as the service being unavailable, not as the user’s fault');
  assert.match(mapProviderStatus(404).message, /endpoint URL.*Public API Endpoints access/i, '404s point operators to endpoint routing and NVIDIA account access');
});

test('unreachable NVIDIA is reported without crashing', async () => {
  const f = await front({ NVIDIA_VIDEO_URL: 'http://127.0.0.1:9/x' });
  try { const s = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); const done = await f.settle(s.data.id); assert.equal(done.status, 'failed'); assert.equal(done.error.code, 'provider_error'); }
  finally { f.stop(); }
});

test('generation that never finishes times out with a clear message, for both sync and polling', async () => {
  for (const handler of [() => {}, (e, _q, res) => reply(res, 202, {}, { 'NVCF-REQID': 'a1b2c3d4-0000-4000-8000-123456789abc' })]) {
    const nv = await mockNvidia(handler); const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x', NVIDIA_VIDEO_STATUS_URL: nv.base + '/s/', MOTION_TIMEOUT_MS: '1200' });
    try {
      const s = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); const done = await f.settle(s.data.id, undefined, 10000);
      assert.equal(done.status, 'failed'); assert.equal(done.error.code, 'timeout'); assert.match(done.error.message, /longer than/);
      assert.equal((await f.call('/api/motion/status')).data.limits.usedToday, 0, 'a timeout is refunded');
    } finally { f.stop(); nv.server.closeAllConnections?.(); nv.server.close(); }
  }
});

test('cancelling stops the work and frees the account for a new video', async () => {
  const nv = await mockNvidia(() => {}); const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x' });
  try {
    const s = await f.call('/api/motion/generate', { method: 'POST', body: gen() });
    await new Promise(r => setTimeout(r, 100));
    assert.equal((await f.call('/api/motion/jobs/' + s.data.id, { method: 'DELETE' })).status, 200);
    const done = await f.settle(s.data.id); assert.equal(done.status, 'cancelled'); assert.equal(done.error.code, 'cancelled');
    nv.server.closeAllConnections?.();
    const again = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); assert.equal(again.status, 202, 'no stuck "already generating" state');
  } finally { f.stop(); nv.server.closeAllConnections?.(); nv.server.close(); }
});

test('abuse limits: validation, one job at a time, cooldown, daily and global caps, capacity; admins skip the per-user caps', async () => {
  const nv = await mockNvidia(() => {}); // never answers, so jobs stay running
  const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x', MOTION_COOLDOWN_MS: '60000', MOTION_DAILY_LIMIT: '2', MOTION_MAX_CONCURRENT: '2', MOTION_GLOBAL_DAILY_LIMIT: '4' }, { isAdmin: u => u.email === 'boss@example.test' });
  try {
    const post = (body, user) => f.call('/api/motion/generate', { method: 'POST', body, user });
    for (const [body, status, code] of [[{ image: dataUri(png()), prompt: 'hi' }, 400, 'prompt_required'], [{ prompt: 'make it move' }, 400, 'invalid_image'], [{ image: dataUri(Buffer.from('GIF89a......')), prompt: 'make it move' }, 415, 'unsupported_image'],
      [{ image: dataUri(Buffer.concat([png(), Buffer.alloc(5e6)])), prompt: 'make it move' }, 413, 'image_too_large']]) {
      const r = await post(body, 'ann@example.test'); assert.equal(r.status, status, code); assert.equal(r.data.code, code);
    }
    assert.equal((await f.call('/api/motion/status')).data.limits.usedToday, 0, 'rejected requests cost nothing');
    const first = await post(gen(), 'ann@example.test'); assert.equal(first.status, 202);
    const dup = await post(gen(), 'ann@example.test'); assert.equal(dup.status, 409); assert.equal(dup.data.code, 'job_in_progress'); assert.equal(dup.data.jobId, first.data.id);
    await f.call('/api/motion/jobs/' + first.data.id, { method: 'DELETE', user: 'ann@example.test' }); await f.settle(first.data.id, 'ann@example.test');
    const cool = await post(gen(), 'ann@example.test'); assert.equal(cool.status, 429); assert.equal(cool.data.code, 'cooldown'); assert.match(cool.data.error, /wait \d+ seconds/);
    const bob1 = await post(gen(), 'bob@example.test'); assert.equal(bob1.status, 202, 'cooldown is per account');
    const cat = await post(gen(), 'cat@example.test'); assert.equal(cat.status, 202);
    const dan = await post(gen(), 'dan@example.test'); assert.equal(dan.status, 503); assert.equal(dan.data.code, 'busy', 'two videos at once is the cap');
    for (const id of [bob1.data.id, cat.data.id]) await f.call('/api/motion/jobs/' + id, { method: 'DELETE', user: id === bob1.data.id ? 'bob@example.test' : 'cat@example.test' });
    const boss = await post(gen(), 'boss@example.test'); assert.equal(boss.status, 202, 'admins are not cooldown- or quota-limited');
    await f.call('/api/motion/jobs/' + boss.data.id, { method: 'DELETE', user: 'boss@example.test' }); await f.settle(boss.data.id, 'boss@example.test');
    const eve = await post(gen(), 'eve@example.test'); assert.equal(eve.status, 429); assert.equal(eve.data.code, 'global_limit', 'the whole site is capped per day to protect the NVIDIA key');
  } finally { f.stop(); nv.server.closeAllConnections?.(); nv.server.close(); }
  const nv2 = await mockNvidia(() => {}); const f2 = await front({ NVIDIA_VIDEO_URL: nv2.base + '/x', MOTION_DAILY_LIMIT: '1' });
  try {
    const a = await f2.call('/api/motion/generate', { method: 'POST', body: gen() }); await f2.call('/api/motion/jobs/' + a.data.id, { method: 'DELETE' }); await f2.settle(a.data.id);
    const b = await f2.call('/api/motion/generate', { method: 'POST', body: gen() }); assert.equal(b.status, 429); assert.equal(b.data.code, 'daily_limit'); assert.match(b.data.error, /used all 1 videos/);
  } finally { f2.stop(); nv2.server.closeAllConnections?.(); nv2.server.close(); }
});

test('disabled or unconfigured: clear status and refusal, and the NVIDIA key is never needed by the browser', async () => {
  for (const [env, reason] of [[{ MOTION_DISABLED: '1' }, 'disabled'], [{ NVIDIA_API_KEY: '' }, 'not_configured']]) {
    const f = await front(env);
    try {
      const st = await f.call('/api/motion/status'); assert.equal(st.data.available, false); assert.equal(st.data.reason, reason);
      const r = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); assert.equal(r.status, 503); assert.equal(r.data.code, reason);
    } finally { f.stop(); }
  }
  const f = await front({ NVIDIA_API_KEY: '', NVIDIA_VIDEO_KEY: 'nvapi-dedicated' });
  try { assert.equal((await f.call('/api/motion/status')).data.available, true, 'NVIDIA_VIDEO_KEY can replace the shared key'); } finally { f.stop(); }
});

test('credits are charged per video, refunded on failure, and a missing balance blocks the job', async () => {
  const calls = []; let allow = true;
  const nv = await mockNvidia((e, _q, res) => reply(res, 500));
  const f = await front({ NVIDIA_VIDEO_URL: nv.base + '/x', MOTION_CREDIT_COST: '5' }, { creditsEnforced: () => true,
    chargeCredits: async (u, cost) => { calls.push(['charge', u.email, cost]); return allow ? { ok: true, charged: cost } : { ok: false, charged: 0 }; }, refundCredits: async (u, c) => { calls.push(['refund', u.email, c.charged]); } });
  try {
    assert.equal((await f.call('/api/motion/status')).data.limits.creditCost, 5);
    const a = await f.call('/api/motion/generate', { method: 'POST', body: gen() }); await f.settle(a.data.id);
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(calls, [['charge', 'ann@example.test', 5], ['refund', 'ann@example.test', 5]]);
    allow = false; const b = await f.call('/api/motion/generate', { method: 'POST', body: gen() });
    assert.equal(b.status, 402); assert.equal(b.data.code, 'out_of_credits'); assert.equal((await f.call('/api/motion/status')).data.limits.usedToday, 0);
  } finally { f.stop(); nv.server.close(); }
});

test('Viora Flash prompt help: improve, expand, ideas, tips; validated, rate limited, and honest when Flash is down', async () => {
  const asked = [];
  const flash = async (messages, opts) => { asked.push({ messages, opts }); const task = messages[1].content?.[0]?.text || messages[1].content;
    if (/four distinct/.test(task)) return '<think>hidden</think>\n1. Slow dolly in as mist rolls over the hills\n2. Gentle pan right while birds cross the sky\n- Waves roll in softly with a locked camera\n"A time-lapse of clouds drifting"\nok';
    if (/five short/.test(task)) return '- Keep one clear motion\n- Use 480p to start\n- Describe the camera\n- Avoid text in the frame\n- Ask for slow movement';
    return '"Improved prompt: A slow push-in on the lake as ripples spread and soft light shifts across the water."'; };
  const f = await front({ MOTION_PROMPT_PER_MINUTE: '6' }, { flash });
  try {
    const call = body => f.call('/api/motion/prompt', { method: 'POST', body });
    const imp = await call({ mode: 'improve', prompt: 'lake moving' }); assert.equal(imp.status, 200); assert.equal(imp.data.prompt, 'A slow push-in on the lake as ripples spread and soft light shifts across the water.');
    assert.match(asked[0].messages[0].content, /first frame/); assert.match(asked[0].messages[1].content, /<user_prompt>lake moving<\/user_prompt>/);
    assert.ok((await call({ mode: 'expand', prompt: 'a city' })).data.prompt.length > 20);
    const ideas = await call({ mode: 'ideas', prompt: '' }); assert.equal(ideas.data.items.length, 4); assert.ok(ideas.data.items.every(x => !/^\d|^-|think/.test(x)), 'numbering and reasoning are stripped');
    const tips = await call({ mode: 'tips', prompt: 'a dog' }); assert.equal(tips.data.items.length, 5);
    const withImage = await call({ mode: 'ideas', thumbnail: 'data:image/jpeg;base64,/9j/AAAA' }); assert.equal(withImage.status, 200);
    assert.equal(asked.at(-1).opts.vision, true); assert.equal(asked.at(-1).messages[1].content[1].type, 'image_url');
    assert.equal((await call({ mode: 'ideas', thumbnail: 'https://evil.example/x.png' }).then(r => (asked.at(-1).opts.vision))), false, 'only an inline preview image is ever forwarded');
    assert.equal((await call({ mode: 'hack' })).status, 400); assert.equal((await call({ mode: 'improve', prompt: '' })).data.code, 'prompt_required');
    assert.equal((await call({ mode: 'tips' })).status, 429, 'seventh request in a minute is limited');
  } finally { f.stop(); }
  const down = await front({}, { flash: async () => { throw new Error('boom'); } });
  try { const r = await down.call('/api/motion/prompt', { method: 'POST', body: { mode: 'improve', prompt: 'a lake' } }); assert.equal(r.status, 503); assert.equal(r.data.code, 'flash_unavailable'); } finally { down.stop(); }
  const none = await front({}, {});
  try { assert.equal((await none.call('/api/motion/prompt', { method: 'POST', body: { mode: 'ideas' } })).status, 503); } finally { none.stop(); }
});

test('Labs: Viora Motion is a default tool, is seeded once into saved lists, and its page link is protected', async () => {
  assert.ok(defaultLabsTools().some(t => t.id === 'motion' && t.href === '/labs/motion' && t.active && !t.assistant));
  const store = new Map([['labs/tools.json', { tools: defaultLabsTools().filter(t => t.id !== 'motion').map(t => ({ ...t, order: t.order + 10 })) }]]);
  const deps = { b2Ready: () => true, getJson: async k => store.has(k) ? structuredClone(store.get(k)) : null, putJson: async (k, v) => store.set(k, structuredClone(v)), getObject: async () => null, readBody: async r => r.body, audit: async () => {}, cors: () => ({}), json: (res, code, body) => { res.code = code; res.body = body; return true; } };
  const res = {};
  await handleLabsPublic({ method: 'GET' }, res, { pathname: '/api/labs/content' }, deps);
  const seeded = res.body.tools.find(t => t.id === 'motion'); assert.ok(seeded, 'a list saved before Motion existed still shows it'); assert.ok(seeded.order > 14);
  const admin = async (tools) => { const r = {}; await handleLabsAdmin({ method: 'POST', body: { tools } }, r, { pathname: '/api/admin/labs/tools' }, 'admin@x', deps); return r; };
  const list = (await (async () => { const r = {}; await handleLabsAdmin({ method: 'GET' }, r, { pathname: '/api/admin/labs/tools' }, 'admin@x', deps); return r.body.tools; })());
  assert.ok(list.some(t => t.id === 'motion'));
  assert.equal((await admin(list.filter(t => t.id !== 'motion'))).code, 200, 'an admin can delete it');
  await handleLabsPublic({ method: 'GET' }, res, { pathname: '/api/labs/content' }, deps); assert.equal(res.body.tools.some(t => t.id === 'motion'), false, 'and it stays deleted');
  const edited = list.map(t => t.id === 'motion' ? { ...t, name: 'Motion Studio', featured: false, active: false, order: 1 } : t);
  const saved = await admin(edited); assert.equal(saved.code, 200); const m = saved.body.tools.find(t => t.id === 'motion');
  assert.deepEqual([m.name, m.featured, m.active, m.order, m.href], ['Motion Studio', false, false, 1, '/labs/motion'], 'name, featured, enabled and order are editable; the page is fixed');
  assert.equal((await admin(list.map(t => t.id === 'motion' ? { ...t, href: '/labs/other' } : t))).code, 400);
  assert.equal((await admin(list.map(t => t.id === 'motion' ? { ...t, href: undefined } : t))).body.tools.find(t => t.id === 'motion').href, '/labs/motion', 'an old admin form that omits href cannot break it');
  const extra = { id: 'demo', name: 'Demo', short: 'A demo', order: 9 };
  for (const href of ['https://evil.example', '//evil.example', '/labs/../admin', 'javascript:alert(1)', '/app.html']) assert.equal((await admin([...list, { ...extra, href }])).code, 400, href);
  assert.equal((await admin([...list, { ...extra, href: '/labs/demo' }])).code, 200);
  assert.equal((await admin([...list, { ...extra, href: '/labs/demo', assistant: 'math' }])).code, 400, 'a tool opens an assistant or a page, not both');
});

/* ---------- the real server: authentication and the whole flow over HTTP ---------- */
/* A session token signed the same way the server signs one (HMAC over a base64url payload), so no sign-in provider is needed. */
const mint = (email, exp = Date.now() + 3600e3) => { const p = Buffer.from(JSON.stringify({ email, name: 'Test', exp })).toString('base64url'); return p + '.' + crypto.createHmac('sha256', 'motion-test-secret').update(p).digest('base64url'); };
const freePort = () => new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });
async function startServer(nvBase) {
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: 'motion-test-secret', NVIDIA_API_KEY: KEY,
      NVIDIA_API_URL: nvBase + '/v1', NVIDIA_VIDEO_URL: nvBase + '/v1/cosmos/nvidia/cosmos3-nano', MOTION_COOLDOWN_MS: '0', MOTION_POLL_MS: '50', B2_KEY_ID: '', B2_APP_KEY: '', B2_BUCKET: '', B2_ENDPOINT: '' } });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const call = async (path, { method = 'GET', body, token } = {}) => { const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const type = r.headers.get('content-type') || ''; return { status: r.status, type, data: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) }; };
  return { call, base, stop: () => child.kill() };
}

test('server: sign-in is required everywhere, and a signed-in user can run the full flow with the key kept server-side', { timeout: 60000 }, async () => {
  const nv = await mockNvidia((e, _q, res) => {
    if (e.url.endsWith('/chat/completions')) return reply(res, 200, { choices: [{ message: { content: 'A slow push-in as the sea mist drifts across the hills.' } }] });
    return ok(res);
  });
  const s = await startServer(nv.base);
  try {
    for (const [method, path] of [['GET', '/api/motion/status'], ['POST', '/api/motion/generate'], ['POST', '/api/motion/prompt'], ['GET', '/api/motion/jobs/' + 'a'.repeat(24)], ['GET', '/api/motion/jobs/' + 'a'.repeat(24) + '/video'], ['DELETE', '/api/motion/jobs/' + 'a'.repeat(24)]]) {
      const r = await s.call(path, { method, body: method === 'POST' ? gen() : undefined }); assert.equal(r.status, 401, method + ' ' + path);
      assert.equal((await s.call(path, { method, token: 'forged.token', body: method === 'POST' ? gen() : undefined })).status, 401, 'forged token: ' + path);
    }
    assert.equal((await s.call('/api/motion/status', { token: mint('maker@example.test', Date.now() - 1000) })).status, 401, 'expired token');
    assert.equal(nv.seen.length, 0, 'nothing reached NVIDIA without a valid session');
    const token = mint('maker@example.test');
    const st = await s.call('/api/motion/status', { token }); assert.equal(st.status, 200); assert.equal(st.data.available, true); assert.equal(st.data.flash, true);
    const helped = await s.call('/api/motion/prompt', { method: 'POST', token, body: { mode: 'improve', prompt: 'sea mist' } });
    assert.equal(helped.status, 200); assert.match(helped.data.prompt, /slow push-in/);
    const chat = nv.seen.find(x => x.url.endsWith('/chat/completions')); assert.equal(chat.headers.authorization, 'Bearer ' + KEY); assert.ok(['nvidia/nemotron-3.5-lightning-30b-a3b', 'z-ai/glm-5.3-flash'].includes(chat.body.model), 'prompt help uses the Viora Flash model chain');
    const start = await s.call('/api/motion/generate', { method: 'POST', token, body: gen() }); assert.equal(start.status, 202);
    let job; for (let i = 0; i < 100; i++) { job = (await s.call('/api/motion/jobs/' + start.data.id, { token })).data; if (job.status !== 'running' && job.status !== 'queued') break; await new Promise(r => setTimeout(r, 50)); }
    assert.equal(job.status, 'done');
    const video = await s.call(job.video.url, { token }); assert.equal(video.status, 200); assert.equal(video.type, 'video/mp4'); assert.ok(video.data.equals(mp4));
    assert.equal((await s.call(job.video.url)).status, 401, 'the video itself needs the session');
    const other = mint('other@example.test');
    assert.equal((await s.call(job.video.url, { token: other })).status, 404, 'another account cannot fetch it');
    const video2 = nv.seen.find(x => x.url.includes('cosmos3-nano')); assert.equal(video2.headers.authorization, 'Bearer ' + KEY);
    const seenByBrowser = JSON.stringify([st.data, start.data, job]); assert.ok(!seenByBrowser.includes(KEY) && !seenByBrowser.includes('nvapi'), 'no credential in any response');
  } finally { s.stop(); nv.server.close(); }
});
