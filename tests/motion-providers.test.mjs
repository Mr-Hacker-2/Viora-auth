/* Viora Motion provider fallback. The providers are replaced by a fake HTTP layer that answers the way each provider's documented API does
   (NVIDIA: 200 / 202 + NVCF-REQID; fal.ai queue: request_id + status_url + response_url; Replicate: prediction + urls.get). The product code has no fake generator. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMotionService } from '../motion.js';

const png = () => { const b = Buffer.alloc(64); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(640, 16); b.writeUInt32BE(360, 20); return b; };
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(300, 7)]);
const NV = 'nvapi-secret', FAL = 'fal-secret', REP = 'r8_secret';
const ENV = { NVIDIA_API_KEY: NV, FAL_KEY: FAL, REPLICATE_API_TOKEN: REP, MOTION_COOLDOWN_MS: '0', MOTION_POLL_MS: '50' };
const body = { image: 'data:image/png;base64,' + png().toString('base64'), prompt: 'The camera slowly pushes in while clouds drift past', seconds: 4, quality: '480', aspect: 'auto' };
const user = { email: 'ann@example.test' };

const res = (status, data, headers = {}) => ({ status, headers, body: Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data ?? {})) });
const nvOk = () => res(200, { b64_video: mp4.toString('base64') });
const hang = rec => new Promise((_, reject) => rec.signal.addEventListener('abort', () => reject(rec.signal.reason)));

/* The fal.ai queue as documented: submit, status, response. `fail` makes the submit answer with that status instead. */
function falRoutes({ fail = 0, failBody = {}, videoUrl = 'https://v3.fal.media/files/out.mp4', polls = 2 } = {}) {
  let n = 0;
  return rec => {
    const q = 'https://queue.fal.run/fal-ai/wan-i2v';
    if (rec.method === 'POST' && rec.url === q) return fail ? res(fail, failBody) : res(200, { request_id: 'req-0000-1111', status_url: `${q}/requests/req-0000-1111/status`, response_url: `${q}/requests/req-0000-1111`, cancel_url: `${q}/requests/req-0000-1111/cancel` });
    if (rec.url.endsWith('/status')) return res(++n < polls ? 202 : 200, { status: n < polls ? 'IN_PROGRESS' : 'COMPLETED' });
    if (rec.url.endsWith('/req-0000-1111')) return res(200, { video: { url: videoUrl }, seed: 1 });
    if (rec.url === videoUrl) return res(200, mp4, { 'content-type': 'video/mp4' });
    return null;
  };
}
/* Replicate: create, then poll urls.get until succeeded. */
function repRoutes({ final = { status: 'succeeded', output: 'https://replicate.delivery/out/video.mp4' }, polls = 2 } = {}) {
  let n = 0;
  const get = 'https://api.replicate.com/v1/predictions/abc123def456';
  return rec => {
    if (rec.method === 'POST' && rec.url === 'https://api.replicate.com/v1/models/wan-video/wan-2.5-i2v/predictions') return res(201, { id: 'abc123def456', status: 'starting', urls: { get, cancel: get + '/cancel' } });
    if (rec.url === get) return res(200, ++n < polls ? { id: 'abc123def456', status: 'processing', urls: { get } } : { id: 'abc123def456', urls: { get }, ...final });
    if (rec.url === 'https://replicate.delivery/out/video.mp4') return res(200, mp4, { 'content-type': 'video/mp4' });
    return null;
  };
}
/* Combines per-provider route tables; each gets the request first, the first one that answers wins. */
function harness(env, tables, opts = {}) {
  const calls = [], log = { error: () => {} };
  const requestImpl = async (url, o = {}) => {
    const rec = { url, method: o.method || 'GET', headers: o.headers || {}, body: o.body ? JSON.parse(o.body) : null, signal: o.signal }; calls.push(rec);
    for (const t of tables) { const r = await t(rec, calls); if (r) return r; }
    throw new Error('unexpected request to ' + url);
  };
  const service = createMotionService({ env: { ...ENV, ...env }, requestImpl, log, ...opts });
  const settle = async job => { for (let i = 0; i < 400 && ['queued', 'running'].includes(job.status); i++) await new Promise(r => setTimeout(r, 25)); return job; };
  const used = () => service.usage.get(new Date().toISOString().slice(0, 10) + '|' + user.email) || 0;
  return { service, calls, settle, used, run: async (b = body, u = user) => settle(await service.submit(u, b)), hits: host => calls.filter(c => c.url.startsWith(host)) };
}
const nvAt = c => c.url.startsWith('https://ai.api.nvidia.com');

test('NVIDIA works: it is used first and the other providers are never contacted', async () => {
  const h = harness({}, [rec => nvAt(rec) ? nvOk() : null]);
  const job = await h.run();
  assert.equal(job.status, 'done'); assert.equal(job.provider.id, 'nvidia'); assert.ok(job.video.equals(mp4));
  assert.deepEqual(job.attempts, [{ provider: 'nvidia', ok: true }]);
  assert.equal(h.calls.length, 1, 'no request went anywhere but NVIDIA');
});

test('NVIDIA fails → fal.ai makes the video; request shape, auth and downloads are right; no credit is lost', async () => {
  const h = harness({}, [rec => nvAt(rec) ? res(500) : null, falRoutes()]);
  const job = await h.run();
  assert.equal(job.status, 'done'); assert.equal(job.provider.id, 'fal'); assert.ok(job.video.equals(mp4));
  assert.deepEqual(job.attempts, [{ provider: 'nvidia', ok: false, code: 'provider_error' }, { provider: 'fal', ok: true }]);
  const submit = h.calls.find(c => c.method === 'POST' && c.url === 'https://queue.fal.run/fal-ai/wan-i2v');
  assert.equal(submit.headers.Authorization, 'Key ' + FAL);
  assert.equal(submit.body.prompt, body.prompt); assert.ok(submit.body.image_url.startsWith('data:image/png;base64,'));
  assert.equal(submit.body.resolution, '480p'); assert.equal(submit.body.aspect_ratio, '16:9', 'auto picks the picture’s shape'); assert.equal(submit.body.num_frames, 81); assert.equal(submit.body.frames_per_second, 16);
  assert.equal(job.options.seconds, 5, 'the clip length reported is what fal.ai actually makes');
  assert.ok(h.calls.filter(c => c.url.endsWith('/status')).every(c => c.headers.Authorization === 'Key ' + FAL));
  const download = h.calls.find(c => c.url.endsWith('out.mp4'));
  assert.equal(download.headers.Authorization, undefined, 'the fal.ai key is never sent to the file host');
  assert.equal(h.used(), 1, 'one video used, not two');
});

test('NVIDIA and fal.ai both fail → Replicate makes the video', async () => {
  const h = harness({}, [rec => nvAt(rec) ? res(401) : null, falRoutes({ fail: 503 }), repRoutes()]);
  const job = await h.run();
  assert.equal(job.status, 'done'); assert.equal(job.provider.id, 'replicate');
  assert.deepEqual(job.attempts.map(a => [a.provider, a.ok, a.code]), [['nvidia', false, 'provider_auth'], ['fal', false, 'provider_error'], ['replicate', true, undefined]]);
  const create = h.calls.find(c => c.method === 'POST' && c.url.includes('replicate.com'));
  assert.equal(create.headers.Authorization, 'Bearer ' + REP);
  assert.deepEqual(create.body.input, { image: body.image, prompt: body.prompt, duration: 5, resolution: '480p' });
  assert.equal(h.calls.find(c => c.url.includes('replicate.delivery')).headers.Authorization, undefined, 'the Replicate token is never sent to the file host');
});

test('every provider fails → the job fails once, credits are returned once, and the allowance is not used', async () => {
  const charges = [];
  const h = harness({}, [rec => nvAt(rec) ? res(500) : null, falRoutes({ fail: 500 }), rec => rec.url.includes('replicate.com') ? res(429) : null],
    { chargeCredits: async () => ({ ok: true, charged: 5 }), refundCredits: async (u, c) => { charges.push(c.charged); } });
  const job = await h.run();
  assert.equal(job.status, 'failed'); assert.equal(job.attempts.length, 3); assert.equal(job.error.code, 'provider_busy');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(charges, [5]); assert.equal(h.used(), 0);
  assert.ok(!JSON.stringify(job.error).match(/secret/), 'no key in the error');
});

test('a safety refusal is final: no other provider is asked, and the allowance stays used', async () => {
  const h = harness({}, [rec => nvAt(rec) ? res(422, { detail: 'Input rejected by content safety guardrails' }) : null, falRoutes(), repRoutes()]);
  const job = await h.run();
  assert.equal(job.status, 'failed'); assert.equal(job.error.code, 'rejected_by_safety');
  assert.equal(h.calls.length, 1, 'fal.ai and Replicate were never contacted'); assert.equal(h.used(), 1);
  const r = harness({}, [rec => nvAt(rec) ? res(500) : null, falRoutes({ fail: 500 }), repRoutes({ final: { status: 'failed', error: 'NSFW content detected' } })]);
  const job2 = await r.run(); assert.equal(job2.error.code, 'rejected_by_safety'); assert.equal(r.used(), 1, 'a Replicate safety refusal is not refunded either');
});

test('a provider that hangs is abandoned after its time budget and the next one takes over', async () => {
  const h = harness({ MOTION_PROVIDER_TIMEOUT_MS: '1200', MOTION_TIMEOUT_MS: '20000' }, [rec => nvAt(rec) ? hang(rec) : null, falRoutes()]);
  const t0 = Date.now(); const job = await h.run();
  assert.equal(job.status, 'done'); assert.equal(job.provider.id, 'fal'); assert.equal(job.attempts[0].code, 'timeout');
  assert.ok(Date.now() - t0 < 8000, 'fallback happened long before the overall limit');
});

test('the last provider gets all the remaining time and a total timeout is a clear, refunded failure', async () => {
  const h = harness({ MOTION_PROVIDERS: 'nvidia', MOTION_TIMEOUT_MS: '1500' }, [rec => hang(rec)]);
  const job = await h.run();
  assert.equal(job.status, 'failed'); assert.equal(job.error.code, 'timeout'); assert.match(job.error.message, /longer than/); assert.equal(h.used(), 0);
});

test('a provider that just failed is tried last for a while, then trusted again; admins can see the state', async () => {
  let nvUp = false;
  const h = harness({ MOTION_PROVIDER_COOLDOWN_MS: '400' }, [rec => nvAt(rec) ? (nvUp ? nvOk() : res(503)) : null, falRoutes()], { isAdmin: u => u.email === 'boss@example.test' });
  await h.run();
  const before = h.hits('https://ai.api.nvidia.com').length;
  const second = await h.run();
  assert.equal(second.provider.id, 'fal'); assert.deepEqual(second.attempts.map(a => a.provider), ['fal'], 'the failing provider is skipped, no wait');
  assert.equal(h.hits('https://ai.api.nvidia.com').length, before);
  const status = await new Promise(resolve => { const r = { writeHead() {}, end: s => resolve(JSON.parse(s)) }; h.service.handle({ method: 'GET' }, r, new URL('http://x/api/motion/status'), { user: { email: 'boss@example.test' }, cors: () => ({}) }); });
  assert.equal(status.health.find(p => p.id === 'nvidia').state, 'cooling'); assert.equal(status.health.find(p => p.id === 'nvidia').lastError, 'provider_error');
  assert.equal(h.service.config().configured.join(), 'nvidia,fal,replicate');
  nvUp = true; await new Promise(r => setTimeout(r, 450));
  const third = await h.run();
  assert.equal(third.provider.id, 'nvidia', 'NVIDIA is first again after the cooldown'); assert.deepEqual(third.attempts, [{ provider: 'nvidia', ok: true }]);
});

test('configuration: order, missing keys, bad model names; the status never exposes keys', async () => {
  const h = harness({ MOTION_PROVIDERS: 'replicate, fal, bogus, fal' }, [falRoutes(), repRoutes()]);
  assert.deepEqual(h.service.config().order, ['replicate', 'fal']); assert.deepEqual(h.service.config().configured, ['replicate', 'fal']);
  const job = await h.run(); assert.equal(job.provider.id, 'replicate', 'the configured order is respected'); assert.equal(job.attempts.length, 1);
  const only = harness({ NVIDIA_API_KEY: '', REPLICATE_API_TOKEN: '' }, [falRoutes()]);
  assert.deepEqual(only.service.config().configured, ['fal']); assert.equal((await only.run()).provider.id, 'fal');
  const none = harness({ NVIDIA_API_KEY: '', FAL_KEY: '', REPLICATE_API_TOKEN: '' }, []);
  await assert.rejects(none.service.submit(user, body), e => e.code === 'not_configured');
  const bad = harness({ FAL_VIDEO_MODEL: '../../etc/passwd', REPLICATE_VIDEO_MODEL: 'no-slash' }, [rec => nvAt(rec) ? nvOk() : null]);
  assert.deepEqual(bad.service.config().configured, ['nvidia'], 'malformed model names are ignored instead of being put into a URL');
  const statusJson = await new Promise(resolve => { const r = { writeHead() {}, end: s => resolve(s) }; h.service.handle({ method: 'GET' }, r, new URL('http://x/api/motion/status'), { user, cors: () => ({}) }); });
  assert.ok(!/secret/.test(statusJson), 'no key in the status'); const st = JSON.parse(statusJson);
  assert.deepEqual(st.providers.map(p => p.id), ['replicate', 'fal']); assert.equal(st.modelId, 'wan-video/wan-2.5-i2v'); assert.equal(st.health, undefined, 'health is for admins only');
});

test('a provider cannot steer the server: links outside its own address are not followed and keys never leave', async () => {
  const q = 'https://queue.fal.run/fal-ai/wan-i2v';
  const evil = harness({ MOTION_PROVIDERS: 'fal' }, [rec => rec.method === 'POST' && rec.url === q ? res(200, { request_id: 'req-0000-1111', status_url: 'https://evil.example/status', response_url: 'https://evil.example/r' }) : null]);
  const a = await evil.run(); assert.equal(a.status, 'failed'); assert.ok(evil.calls.every(c => c.url.startsWith('https://queue.fal.run')), 'nothing was sent to evil.example');
  const dl = harness({ MOTION_PROVIDERS: 'fal' }, [falRoutes({ videoUrl: 'https://evil.example/out.mp4' })]);
  const b = await dl.run(); assert.equal(b.status, 'failed'); assert.ok(!dl.calls.some(c => c.url.includes('evil.example')), 'result links on other hosts are not downloaded');
  const rep = harness({ MOTION_PROVIDERS: 'replicate' }, [repRoutes({ final: { status: 'succeeded', output: 'http://169.254.169.254/latest/meta-data' } })]);
  const c = await rep.run(); assert.equal(c.status, 'failed'); assert.ok(!rep.calls.some(x => x.url.includes('169.254')), 'no request to internal addresses');
});

test('cancelling stops the remote job too, so it is not billed after the user gave up', async () => {
  const q = 'https://queue.fal.run/fal-ai/wan-i2v';
  const h = harness({ MOTION_PROVIDERS: 'fal' }, [rec => rec.method === 'POST' && rec.url === q ? res(200, { request_id: 'req-0000-1111', status_url: `${q}/requests/req-0000-1111/status`, response_url: `${q}/requests/req-0000-1111`, cancel_url: `${q}/requests/req-0000-1111/cancel` })
    : rec.url.endsWith('/status') ? res(200, { status: 'IN_PROGRESS' }) : rec.url.endsWith('/cancel') ? res(200, { status: 'CANCELLATION_REQUESTED' }) : null]);
  const job = await h.service.submit(user, body);
  await new Promise(r => setTimeout(r, 200));
  job.cancelled = true; job.ctl.abort(new Error('cancelled'));
  await h.settle(job); await new Promise(r => setTimeout(r, 50));
  assert.equal(job.status, 'cancelled');
  const cancel = h.calls.find(c => c.url.endsWith('/cancel')); assert.ok(cancel, 'the provider was told to stop'); assert.equal(cancel.method, 'PUT'); assert.equal(cancel.headers.Authorization, 'Key ' + FAL);
});

/* ---------- xAI Grok Imagine Video ---------- */
const XAI = 'xai-secret';
function xaiRoutes({ final = { status: 'done', video: { url: 'https://vidgen.x.ai/abc/video.mp4', duration: 4, respect_moderation: true } }, fail = 0, polls = 2 } = {}) {
  let n = 0;
  return rec => {
    if (rec.method === 'POST' && rec.url === 'https://api.x.ai/v1/videos/generations') return fail ? res(fail, {}) : res(200, { request_id: 'a3d1008e-4544-40d4' });
    if (rec.url === 'https://api.x.ai/v1/videos/a3d1008e-4544-40d4') return res(200, ++n < polls ? { status: 'pending' } : final);
    if (rec.url === 'https://vidgen.x.ai/abc/video.mp4') return res(200, mp4, { 'content-type': 'video/mp4' });
    return null;
  };
}

test('xAI Grok Imagine goes first when its key is set; request shape, polling and download are right', async () => {
  const h = harness({ XAI_API_KEY: XAI }, [xaiRoutes(), rec => nvAt(rec) ? nvOk() : null]);
  assert.deepEqual(h.service.config().configured, ['xai', 'nvidia', 'fal', 'replicate']);
  const job = await h.run({ ...body, seconds: 6, quality: '720' });
  assert.equal(job.status, 'done'); assert.equal(job.provider.id, 'xai'); assert.ok(job.video.equals(mp4)); assert.equal(h.hits('https://ai.api.nvidia.com').length, 0, 'NVIDIA was not needed');
  const post = h.calls.find(c => c.method === 'POST');
  assert.equal(post.headers.Authorization, 'Bearer ' + XAI);
  assert.deepEqual(post.body, { model: 'grok-imagine-video-1.5', prompt: body.prompt, image: { url: body.image }, duration: 6, resolution: '720p', generate_audio: false });
  assert.ok(h.calls.filter(c => c.url.includes('/v1/videos/a3d')).every(c => c.headers.Authorization === 'Bearer ' + XAI));
  assert.equal(h.calls.find(c => c.url.includes('vidgen.x.ai')).headers.Authorization, undefined, 'the xAI key is never sent to the file host');
  assert.equal(job.options.seconds, 6);
});

test('xAI fails or is unavailable → NVIDIA, then the rest, take over; a model without 1.5 gets no audio flag', async () => {
  const h = harness({ XAI_API_KEY: XAI, XAI_VIDEO_MODEL: 'grok-imagine-video' }, [xaiRoutes({ fail: 403 }), rec => nvAt(rec) ? res(404, 'x') : null, falRoutes()]);
  const job = await h.run();
  assert.equal(job.status, 'done'); assert.equal(job.provider.id, 'fal');
  assert.deepEqual(job.attempts.map(a => [a.provider, a.code]), [['xai', 'provider_auth'], ['nvidia', 'provider_unavailable'], ['fal', undefined]]);
  assert.ok(!('generate_audio' in h.calls[0].body));
});

test('xAI moderation and failures: refusals are final and not refunded; other failures fall through', async () => {
  for (const final of [{ status: 'done', video: { url: 'https://vidgen.x.ai/abc/video.mp4', respect_moderation: false } }, { status: 'failed', error: 'Content moderation: input rejected' }]) {
    const h = harness({ XAI_API_KEY: XAI }, [xaiRoutes({ final }), rec => nvAt(rec) ? nvOk() : null]);
    const job = await h.run(); assert.equal(job.error.code, 'rejected_by_safety'); assert.equal(h.hits('https://ai.api.nvidia.com').length, 0); assert.equal(h.used(), 1);
  }
  const h = harness({ XAI_API_KEY: XAI }, [xaiRoutes({ final: { status: 'expired' } }), rec => nvAt(rec) ? nvOk() : null]);
  assert.equal((await h.run()).provider.id, 'nvidia');
  const evil = harness({ XAI_API_KEY: XAI, MOTION_PROVIDERS: 'xai' }, [xaiRoutes({ final: { status: 'done', video: { url: 'https://evil.example/v.mp4' } } })]);
  const bad = await evil.run(); assert.equal(bad.status, 'failed'); assert.ok(!evil.calls.some(c => c.url.includes('evil.example')));
  assert.ok(!harness({ XAI_API_KEY: XAI, XAI_VIDEO_MODEL: '../x' }, []).service.config().configured.includes('xai'), 'a malformed model name is ignored');
});
