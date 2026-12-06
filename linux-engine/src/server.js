import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ENGINE_VERSION, loadConfig } from './config.js';
import { createProxy } from './proxy.js';
import { createStore } from './store.js';
import {
  HASH_RE, SANDBOX_HOME, sandboxPath, sandboxEnv, runLimited, ensureWorkspace, removeWorkspace, diskUsageMb, forgetUsage,
  workspaceDir, makeRedactor, killTree, newId
} from './sandbox.js';

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

/** Signature a client must send. The secret itself never travels. */
export function sign(secret, { timestamp, nonce, method, urlPath, body }) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${nonce}.${method}.${urlPath}.${sha256(body)}`).digest('hex');
}

export async function createEngine(config = loadConfig()) {
  if (config.secret.length < 32) throw new Error('ENGINE_SECRET must be at least 32 characters.');
  if (config.backend === 'dev' && !config.allowUnsandboxed) throw new Error('ENGINE_BACKEND=dev needs ENGINE_ALLOW_UNSANDBOXED=1 and is for tests only.');
  await fsp.mkdir(config.dataDir, { recursive: true, mode: 0o750 });
  const store = createStore(config.dataDir);
  await store.load();
  const startedAt = Date.now();
  const redact = makeRedactor([config.secret, ...Object.entries(process.env).filter(([k]) => /SECRET|TOKEN|KEY|PASSWORD/i.test(k)).map(([, v]) => v)]);
  const running = new Map(); /* id -> { userHash, startedAt, command, pid } */
  const userBusy = new Set();
  const waiters = [];
  let slots = config.limits.maxConcurrent, shuttingDown = false;
  const nonces = new Map();

  const acquireSlot = () => new Promise((resolve, reject) => {
    if (slots > 0) { slots--; return resolve(); }
    const waiter = { resolve };
    waiter.timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(httpError(503, 'The Linux computer is busy. Try again in a moment.', 'busy')); }, config.limits.queueWaitSec * 1000);
    waiters.push(waiter);
  });
  const releaseSlot = () => { const next = waiters.shift(); if (next) { clearTimeout(next.timer); next.resolve(); } else slots++; };

  /** Runs `work` while holding this account's lock (one command at a time per account) and a global CPU slot. */
  async function guarded(userHash, work) {
    if (shuttingDown) throw httpError(503, 'The Linux computer is restarting.', 'unavailable');
    if (store.state.suspended) throw httpError(423, store.state.reason ? `The Linux computer is suspended: ${store.state.reason}` : 'The Linux computer is suspended by an administrator.', 'suspended');
    if (userBusy.has(userHash)) throw httpError(409, 'A command is already running for this account.', 'busy');
    userBusy.add(userHash);
    try { await acquireSlot(); } catch (error) { userBusy.delete(userHash); throw error; }
    try { return await work(); } finally { releaseSlot(); userBusy.delete(userHash); }
  }

  const baseEnv = () => sandboxEnv(config, { network: false });
  function cwdFor(workspace, abs) {
    return config.backend === 'bwrap' ? abs : path.join(workspace, path.posix.relative(SANDBOX_HOME, abs));
  }

  async function overQuota(userHash) {
    return (await diskUsageMb(config, userHash)) >= config.limits.diskQuotaMb;
  }

  async function execCommand(body) {
    const userHash = String(body.userHash || '');
    if (!HASH_RE.test(userHash)) throw httpError(400, 'Invalid account id.');
    const command = typeof body.command === 'string' ? body.command : '';
    if (!command.trim() || command.length > 20000 || command.includes('\0')) throw httpError(400, 'A command of up to 20,000 characters is required.');
    const abs = sandboxPath(body.cwd || '.');
    const timeoutSec = Math.min(config.limits.maxTimeoutSec, Math.max(1, Number.isFinite(body.timeoutSec) ? Math.floor(body.timeoutSec) : config.limits.timeoutSec));
    const network = body.network === true;
    const workspace = await ensureWorkspace(config, userHash);
    return guarded(userHash, async () => {
      /* Over quota: only commands that free space may run. */
      if (await overQuota(userHash) && !/^\s*(rm|rmdir|du|ls|find|cat|df)\b/.test(command)) {
        throw httpError(507, `Your workspace is over its ${config.limits.diskQuotaMb} MB limit. Delete files first (for example with rm).`, 'quota');
      }
      const id = newId();
      running.set(id, { userHash, startedAt: new Date().toISOString(), command: redact(command).slice(0, 300), pid: null });
      let result, error = null;
      try {
        const env = {
          ...baseEnv(), ...(network ? sandboxEnv(config, { network: true }) : {}),
          VIORA_CMD: command, VIORA_META: config.backend === 'bwrap' ? '/meta' : '', VIORA_CWD: cwdFor(workspace, abs),
          VIORA_CPU_SECONDS: String(config.limits.cpuSeconds), VIORA_FSIZE_MB: '256', VIORA_NPROC: String(config.limits.maxProcesses)
        };
        result = await runLimited(config, userHash, { program: ['python3', '$RUNPY'], env, network, timeoutSec, memoryMb: config.limits.memoryMb, redact, onStart: pid => { const r = running.get(id); if (r) r.pid = pid; } });
        if (result.spawnError) { error = 'spawn_failed'; }
      } catch (e) { error = 'spawn_failed'; result = { exitCode: null, signal: null, timedOut: false, memoryKilled: false, stdout: '', stderr: String(e.message || e), truncated: false, outputBytes: 0, durationMs: 0, cpuMs: null, maxRssKb: null }; }
      finally { running.delete(id); forgetUsage(userHash); }
      if (result.memoryKilled) error = 'memory_limit';
      else if (result.timedOut) error = 'timeout';
      await store.record({ id, userHash, tool: 'exec', command: redact(command).slice(0, 2000), cwd: abs, network, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, durationMs: result.durationMs, cpuMs: result.cpuMs, maxRssKb: result.maxRssKb, outputBytes: result.outputBytes, error });
      return { id, ok: !error && result.exitCode === 0, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, memoryKilled: result.memoryKilled, stdout: result.stdout, stderr: result.stderr, truncated: result.truncated, durationMs: result.durationMs, cpuMs: result.cpuMs, maxRssKb: result.maxRssKb, network, error };
    });
  }

  /* ---- file tools. In production every one of them runs inside the sandbox, so symlinks cannot lead out of the home folder. ---- */
  const FILE_ENV = () => baseEnv();
  async function sandboxed(userHash, program, { stdin = null, timeoutSec = 15 } = {}) {
    return runLimited(config, userHash, { program, env: FILE_ENV(), network: false, stdin, timeoutSec, memoryMb: 256, redact: s => s });
  }
  /* Dev backend only (tests): contain by real path, since there is no mount namespace. */
  async function devPath(userHash, abs) {
    const root = await fsp.realpath(await ensureWorkspace(config, userHash));
    const target = path.join(root, path.posix.relative(SANDBOX_HOME, abs));
    let probe = target;
    while (true) { try { probe = await fsp.realpath(probe); break; } catch { const up = path.dirname(probe); if (up === probe) break; probe = up; } }
    if (probe !== root && !probe.startsWith(root + path.sep)) throw httpError(400, 'Paths must stay inside your home folder (/home/viora).');
    return target;
  }

  async function fileTool(tool, body) {
    const userHash = String(body.userHash || '');
    if (!HASH_RE.test(userHash)) throw httpError(400, 'Invalid account id.');
    const abs = sandboxPath(body.path ?? '.');
    const maxBytes = config.limits.fileMaxKb * 1024;
    await ensureWorkspace(config, userHash);
    return guarded(userHash, async () => {
      const id = newId(), t0 = Date.now();
      let out, error = null, bytes = 0;
      try {
        if (tool === 'read_file' || tool === 'edit_file') {
          const want = Math.min(maxBytes, Number.isInteger(body.maxBytes) ? body.maxBytes : maxBytes);
          let buffer;
          if (config.backend === 'bwrap') {
            const r = await sandboxed(userHash, ['head', '-c', String(want + 1), '--', abs]);
            if (r.exitCode !== 0) throw httpError(404, (r.stderr || 'Could not read that file.').trim().slice(0, 300), 'not_found');
            buffer = Buffer.from(r.stdout, 'utf8');
          } else {
            try { buffer = (await fsp.readFile(await devPath(userHash, abs))).subarray(0, want + 1); } catch (e) { if (e.status) throw e; throw httpError(404, 'Could not read that file.', 'not_found'); }
          }
          const cut = buffer.length > want;
          const text = buffer.subarray(0, want).toString('utf8');
          bytes = text.length;
          if (tool === 'read_file') out = { path: abs, content: redact(text), truncated: cut, bytes };
          else {
            if (cut) throw httpError(413, 'That file is too large to edit with this tool.', 'limit');
            const { oldString, newString } = body;
            if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string') throw httpError(400, 'oldString and newString are required.');
            const count = text.split(oldString).length - 1;
            if (count !== 1) throw httpError(409, count ? `oldString appears ${count} times; it must appear exactly once.` : 'oldString was not found in the file.', 'no_match');
            const updated = text.replace(oldString, () => newString);
            await writeFile(userHash, abs, updated, false);
            out = { path: abs, replaced: 1, bytes: Buffer.byteLength(updated) };
          }
        } else if (tool === 'write_file') {
          const content = typeof body.content === 'string' ? body.content : null;
          if (content == null) throw httpError(400, 'content must be text.');
          if (Buffer.byteLength(content) > maxBytes) throw httpError(413, `A file written in one call can be up to ${config.limits.fileMaxKb} KB. Write it in parts with append, or generate it with a command.`, 'limit');
          if (await overQuota(userHash)) throw httpError(507, `Your workspace is over its ${config.limits.diskQuotaMb} MB limit.`, 'quota');
          await writeFile(userHash, abs, content, body.append === true);
          bytes = Buffer.byteLength(content);
          out = { path: abs, bytes, appended: body.append === true };
        } else if (tool === 'list_dir') {
          let rows;
          if (config.backend === 'bwrap') {
            const r = await sandboxed(userHash, ['find', abs, '-maxdepth', '1', '-mindepth', '1', '-printf', '%y\t%s\t%f\n']);
            if (r.exitCode !== 0) throw httpError(404, (r.stderr || 'Could not list that folder.').trim().slice(0, 300), 'not_found');
            rows = r.stdout.split('\n').filter(Boolean).map(l => { const [type, size, ...name] = l.split('\t'); return { type: type === 'd' ? 'dir' : type === 'l' ? 'link' : 'file', size: Number(size), name: name.join('\t') }; });
          } else {
            let entries; try { entries = await fsp.readdir(await devPath(userHash, abs), { withFileTypes: true }); } catch { throw httpError(404, 'Could not list that folder.', 'not_found'); }
            rows = await Promise.all(entries.map(async e => ({ type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : 'file', size: e.isFile() ? (await fsp.stat(path.join(await devPath(userHash, abs), e.name))).size : 0, name: e.name })));
          }
          rows.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
          out = { path: abs, entries: rows.slice(0, 500), truncated: rows.length > 500 };
        } else throw httpError(404, 'Unknown tool.');
      } catch (e) { error = e.code || 'failed'; await store.record({ id, userHash, tool, path: abs, durationMs: Date.now() - t0, outputBytes: bytes, error }); throw e; }
      forgetUsage(userHash);
      await store.record({ id, userHash, tool, path: abs, durationMs: Date.now() - t0, outputBytes: bytes, error: null });
      return { id, ok: true, durationMs: Date.now() - t0, ...out };
    });
  }

  async function writeFile(userHash, abs, content, append) {
    if (config.backend === 'bwrap') {
      const script = append ? 'mkdir -p -- "$(dirname -- "$1")" && cat >> "$1"' : 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
      const r = await sandboxed(userHash, ['sh', '-c', script, 'sh', abs], { stdin: content });
      if (r.exitCode !== 0) throw httpError(400, (r.stderr || 'Could not write that file.').trim().slice(0, 300), 'failed');
    } else {
      const target = await devPath(userHash, abs);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      if (append) await fsp.appendFile(target, content); else await fsp.writeFile(target, content);
    }
  }

  async function status() {
    const stat = fs.statfsSync ? fs.statfsSync(config.dataDir) : null;
    const since = Date.now() - 86400000;
    const recent = await store.history({ limit: 5000, sinceMs: since });
    const workspaces = await fsp.readdir(path.join(config.dataDir, 'workspaces')).catch(() => []);
    return {
      version: ENGINE_VERSION, startedAt: new Date(startedAt).toISOString(), uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      suspended: store.state.suspended, suspendedReason: store.state.reason,
      host: {
        arch: os.arch(), cpus: os.cpus().length, memTotalMb: Math.round(os.totalmem() / 1048576), memFreeMb: Math.round(os.freemem() / 1048576),
        diskTotalGb: stat ? Math.round(stat.blocks * stat.bsize / 1073741824) : null, diskFreeGb: stat ? Math.round(stat.bavail * stat.bsize / 1073741824) : null, load1: Number(os.loadavg()[0].toFixed(2))
      },
      sandbox: { backend: config.backend === 'bwrap' ? 'bwrap' : 'unsandboxed-dev', network: 'proxy', memoryLimit: 'watchdog' },
      limits: { ...config.limits },
      running: [...running].map(([id, r]) => ({ id, userHash: r.userHash.slice(0, 8), startedAt: r.startedAt, command: r.command })),
      counts: { ...store.state.totals, last24h: recent.length },
      workspaces: workspaces.length
    };
  }

  const routes = {
    'GET /v1/status': async () => status(),
    'POST /v1/exec': body => execCommand(body),
    'POST /v1/files/read': body => fileTool('read_file', body),
    'POST /v1/files/write': body => fileTool('write_file', body),
    'POST /v1/files/edit': body => fileTool('edit_file', body),
    'POST /v1/files/list': body => fileTool('list_dir', body),
    'POST /v1/history': async body => {
      const userHash = body.userHash ? String(body.userHash) : null;
      if (userHash && !HASH_RE.test(userHash)) throw httpError(400, 'Invalid account id.');
      const items = await store.history({ limit: Math.min(200, Math.max(1, Number(body.limit) || 50)), userHash });
      return { items: items.map(i => ({ ...i, userHash: String(i.userHash || '').slice(0, 8), command: i.command ? redact(i.command) : i.command })) };
    },
    'POST /v1/admin/suspend': async body => { await store.setSuspended(true, body.reason); return { ok: true, suspended: true }; },
    'POST /v1/admin/resume': async () => { await store.setSuspended(false); return { ok: true, suspended: false }; },
    'POST /v1/admin/restart': async () => {
      shuttingDown = true;
      for (const r of running.values()) if (r.pid) killTree(r.pid);
      setTimeout(() => server.close(() => process.exit(0)), 200).unref?.();
      setTimeout(() => process.exit(0), 3000).unref?.(); /* systemd starts a fresh engine */
      return { ok: true };
    },
    'POST /v1/admin/workspace/reset': async body => {
      const userHash = String(body.userHash || '');
      if (!HASH_RE.test(userHash)) throw httpError(400, 'Invalid account id.');
      if (userBusy.has(userHash)) throw httpError(409, 'A command is running for this account.');
      await removeWorkspace(config, userHash); forgetUsage(userHash);
      return { ok: true };
    }
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { const text = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(text); };
    try {
      const urlPath = new URL(req.url, 'http://engine').pathname;
      if (req.method === 'GET' && urlPath === '/healthz') return send(200, { ok: true });
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 4 * 1024 * 1024) throw httpError(413, 'Request too large.'); chunks.push(chunk); }
      const raw = Buffer.concat(chunks).toString('utf8');
      const timestamp = String(req.headers['x-viora-timestamp'] || ''), nonce = String(req.headers['x-viora-nonce'] || ''), given = String(req.headers['x-viora-signature'] || '');
      const fresh = /^\d{13}$/.test(timestamp) && Math.abs(Date.now() - Number(timestamp)) < 60000 && /^[A-Za-z0-9_-]{16,64}$/.test(nonce);
      const wanted = fresh ? sign(config.secret, { timestamp, nonce, method: req.method, urlPath, body: raw }) : '';
      const okSig = fresh && given.length === wanted.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(wanted));
      if (!okSig) return send(401, { error: 'Unauthorized.' });
      for (const [n, at] of nonces) if (Date.now() - at > 120000) nonces.delete(n);
      if (nonces.has(nonce)) return send(401, { error: 'Unauthorized.' });
      nonces.set(nonce, Date.now());
      const handler = routes[`${req.method} ${urlPath}`];
      if (!handler) return send(404, { error: 'Not found.' });
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch { return send(400, { error: 'Invalid JSON.' }); } }
      return send(200, await handler(body && typeof body === 'object' ? body : {}));
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500 && !error.code) console.error('engine error:', error?.message || error);
      send(status, { error: status >= 500 && !error.code ? 'The Linux engine hit an internal error.' : error.message, code: error.code || undefined });
    }
  });

  const proxy = createProxy({ allow: config.proxy.allow, log: (...a) => console.info('proxy', ...a) });
  return {
    server, proxy, store, config,
    async listen() {
      await new Promise(resolve => server.listen(config.port, config.host, resolve));
      if (config.proxy.embedded) await new Promise(resolve => proxy.listen(config.proxy.port, '127.0.0.1', resolve));
      return { port: server.address().port, proxyPort: config.proxy.embedded ? proxy.address().port : config.proxy.port };
    },
    async close() { shuttingDown = true; await new Promise(r => server.close(r)); if (proxy.listening) await new Promise(r => proxy.close(r)); }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const config = loadConfig();
  createEngine(config).then(async engine => {
    const { port } = await engine.listen();
    console.info(`Viora Linux Engine ${ENGINE_VERSION} listening on ${config.host}:${port} (backend: ${config.backend})`);
  }).catch(error => { console.error('Viora Linux Engine failed to start:', error.message); process.exit(1); });
}
