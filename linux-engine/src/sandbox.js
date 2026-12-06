import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ENGINE_DIR } from './config.js';

export const HASH_RE = /^[a-f0-9]{64}$/;
export const SANDBOX_HOME = '/home/viora';
const SANDBOX_PATH = '/home/viora/.local/bin:/home/viora/.npm-global/bin:/usr/local/bin:/usr/bin:/bin';

export function workspaceDir(config, userHash) {
  if (!HASH_RE.test(userHash)) throw Object.assign(new Error('Invalid account id.'), { status: 400 });
  return path.join(config.dataDir, 'workspaces', userHash);
}

export async function ensureWorkspace(config, userHash) {
  const dir = workspaceDir(config, userHash);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function removeWorkspace(config, userHash) {
  await fsp.rm(workspaceDir(config, userHash), { recursive: true, force: true });
}

/** Disk use of one workspace in MB, cached briefly so a burst of calls does not walk the tree each time. */
const usageCache = new Map();
export async function diskUsageMb(config, userHash) {
  const hit = usageCache.get(userHash);
  if (hit && Date.now() - hit.at < 5000) return hit.mb;
  const dir = workspaceDir(config, userHash);
  const mb = await new Promise(resolve => {
    const child = spawn('du', ['-sk', '--', dir], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => resolve(0));
    child.on('close', () => resolve(Math.ceil((parseInt(out, 10) || 0) / 1024)));
  });
  usageCache.set(userHash, { at: Date.now(), mb });
  return mb;
}
export const forgetUsage = userHash => usageCache.delete(userHash);

/** Turns a user-supplied path into an absolute path inside the sandbox home. Throws on anything that tries to leave it. */
export function sandboxPath(input) {
  const raw = String(input ?? '.');
  if (raw.includes('\0') || raw.length > 1024) throw Object.assign(new Error('Invalid path.'), { status: 400 });
  const expanded = raw === '~' ? SANDBOX_HOME : raw.startsWith('~/') ? SANDBOX_HOME + raw.slice(1) : raw;
  const abs = path.posix.resolve(SANDBOX_HOME, expanded);
  if (abs !== SANDBOX_HOME && !abs.startsWith(SANDBOX_HOME + '/')) throw Object.assign(new Error('Paths must stay inside your home folder (/home/viora).'), { status: 400 });
  return abs;
}

/** The synthetic /etc/passwd and /etc/group the sandbox sees, so the account is called "viora" and has a real home. */
export async function ensureIdentityFiles(config) {
  const dir = path.join(config.dataDir, 'identity');
  await fsp.mkdir(dir, { recursive: true, mode: 0o755 });
  const passwd = path.join(dir, 'passwd'), group = path.join(dir, 'group');
  await fsp.writeFile(passwd, `viora:x:1000:1000:Viora:${SANDBOX_HOME}:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n`);
  await fsp.writeFile(group, 'viora:x:1000:\nnogroup:x:65534:\n');
  return { passwd, group };
}

export function sandboxEnv(config, { network, extra = {} }) {
  const env = {
    HOME: SANDBOX_HOME, USER: 'viora', LOGNAME: 'viora', SHELL: '/bin/bash', PATH: SANDBOX_PATH, LANG: 'C.UTF-8', TERM: 'dumb',
    NPM_CONFIG_PREFIX: `${SANDBOX_HOME}/.npm-global`, NPM_CONFIG_UPDATE_NOTIFIER: 'false', PYTHONUSERBASE: `${SANDBOX_HOME}/.local`,
    PIP_USER: '1', PIP_BREAK_SYSTEM_PACKAGES: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONDONTWRITEBYTECODE: '1',
    GIT_TERMINAL_PROMPT: '0', ...extra
  };
  if (network) {
    const url = `http://127.0.0.1:${config.proxy.port}`;
    Object.assign(env, { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: '', no_proxy: '' });
  }
  return env;
}

/** The bubblewrap command line. Every host path that is not listed here simply does not exist inside the sandbox. */
export function bwrapArgs(config, { workspace, metaDir, identity, network, env, program }) {
  const args = [
    '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--hostname', 'viora', '--clearenv',
    '--uid', '1000', '--gid', '1000',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib'
  ];
  if (fs.existsSync('/lib64')) args.push('--symlink', 'usr/lib64', '/lib64');
  for (const p of ['/etc/alternatives', '/etc/ssl', '/etc/ca-certificates', '/etc/ld.so.cache', '/etc/nsswitch.conf', '/etc/localtime', '/etc/mime.types']) args.push('--ro-bind-try', p, p);
  args.push('--ro-bind', identity.passwd, '/etc/passwd', '--ro-bind', identity.group, '/etc/group',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--dir', '/run',
    '--bind', workspace, SANDBOX_HOME, '--bind', metaDir, '/meta',
    '--ro-bind', path.join(ENGINE_DIR, 'sandbox', 'run.py'), '/opt/viora/run.py');
  if (network) args.push('--share-net');
  for (const [k, v] of Object.entries(env)) args.push('--setenv', k, String(v));
  args.push('--chdir', SANDBOX_HOME, '--', ...program);
  return args;
}

function childTree(rootPid, table) {
  const kids = new Map();
  for (const [pid, entry] of table) { if (!kids.has(entry.ppid)) kids.set(entry.ppid, []); kids.get(entry.ppid).push(pid); }
  const out = [], stack = [rootPid];
  while (stack.length) { const pid = stack.pop(); if (table.has(pid) || pid === rootPid) out.push(pid); for (const k of kids.get(pid) || []) stack.push(k); }
  return out;
}

/** Reads /proc once. Returns Map(pid -> {ppid, rssPages}). Empty on platforms without /proc. */
export function readProcTable() {
  const table = new Map();
  let names;
  try { names = fs.readdirSync('/proc'); } catch { return table; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      table.set(Number(name), { ppid: Number(rest[1]), rssPages: Number(rest[21]) || 0 });
    } catch { /* the process ended while we looked */ }
  }
  return table;
}

export function treeRssBytes(rootPid, pageSize) {
  const table = readProcTable();
  return childTree(rootPid, table).reduce((sum, pid) => sum + (table.get(pid)?.rssPages || 0) * pageSize, 0);
}

export function killTree(rootPid) {
  const table = readProcTable();
  for (const pid of childTree(rootPid, table).reverse()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  try { process.kill(-rootPid, 'SIGKILL'); } catch {}
}

/** Starts the right program for the configured backend. Never goes through a shell on the host. */
export async function launch(config, userHash, { program, env, network = false, stdin = null }) {
  const workspace = await ensureWorkspace(config, userHash);
  const metaDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'viora-meta-'));
  let cmd, args, opts;
  if (config.backend === 'bwrap') {
    const identity = await ensureIdentityFiles(config);
    cmd = config.bwrapPath;
    args = bwrapArgs(config, { workspace, metaDir, identity, network, env, program: program.map(p => p === '$RUNPY' ? '/opt/viora/run.py' : p) });
    opts = { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } };
  } else {
    if (!config.allowUnsandboxed) throw Object.assign(new Error('Unsandboxed mode is disabled.'), { status: 500 });
    cmd = program[0] === 'python3' ? config.pythonPath : program[0];
    args = program.slice(1).map(p => p === '$RUNPY' ? path.join(ENGINE_DIR, 'sandbox', 'run.py') : p);
    opts = { detached: true, cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'], env: { ...env, HOME: workspace, PATH: process.env.PATH, VIORA_META: metaDir } };
  }
  const child = spawn(cmd, args, opts);
  if (stdin != null) child.stdin.end(stdin); else child.stdin.end();
  return { child, metaDir, workspace };
}

const REDACT_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g;
export function makeRedactor(secrets) {
  const list = secrets.filter(s => typeof s === 'string' && s.length >= 8);
  return text => {
    let out = String(text).replace(REDACT_BLOCK, '[REDACTED PRIVATE KEY]');
    for (const s of list) out = out.split(s).join('[REDACTED]');
    return out;
  };
}

/**
 * Runs a program to completion with a wall-clock timeout, an output cap and a memory watchdog.
 * Returns the facts as measured by the engine; nothing here is taken from the command's own claims.
 */
export async function runLimited(config, userHash, { program, env, network, stdin, timeoutSec, memoryMb, redact, onStart = () => {} }) {
  const startedAt = Date.now();
  const { child, metaDir } = await launch(config, userHash, { program, env, network, stdin });
  onStart(child.pid);
  const cap = config.limits.outputKb * 1024;
  let stdout = '', stderr = '', outBytes = 0, truncated = false, reason = null, exited = false;
  const take = (which, chunk) => {
    outBytes += chunk.length;
    const room = cap - (stdout.length + stderr.length);
    if (room <= 0) { truncated = true; return; }
    const piece = chunk.toString('utf8', 0, Math.min(chunk.length, room));
    if (which === 'out') stdout += piece; else stderr += piece;
    if (piece.length < chunk.length) truncated = true;
  };
  child.stdout.on('data', c => take('out', c));
  child.stderr.on('data', c => take('err', c));
  let peak = 0;
  const stop = why => { if (!reason) { reason = why; killTree(child.pid); } };
  const timer = setTimeout(() => stop('timeout'), timeoutSec * 1000);
  const watch = setInterval(() => {
    if (exited) return;
    const rss = treeRssBytes(child.pid, config.pageSize);
    if (rss > peak) peak = rss;
    if (rss > memoryMb * 1024 * 1024) stop('memory');
  }, config.watchdogMs);
  const result = await new Promise(resolve => {
    child.on('error', error => resolve({ code: null, signal: null, spawnError: error.message }));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  exited = true; clearInterval(watch); clearTimeout(timer);
  killTree(child.pid); /* nothing is allowed to outlive its command */
  let usage = {};
  try { usage = JSON.parse(await fsp.readFile(path.join(metaDir, 'usage.json'), 'utf8')); } catch { /* the command was killed before it could write */ }
  fsp.rm(metaDir, { recursive: true, force: true }).catch(() => {});
  return {
    exitCode: reason ? null : result.code, signal: result.signal || null, timedOut: reason === 'timeout', memoryKilled: reason === 'memory',
    stdout: redact(stdout), stderr: redact(stderr), truncated, outputBytes: outBytes, durationMs: Date.now() - startedAt,
    cpuMs: Number.isFinite(usage.cpuMs) ? usage.cpuMs : null,
    maxRssKb: Math.max(Number.isFinite(usage.maxRssKb) ? usage.maxRssKb : 0, Math.round(peak / 1024)) || null,
    spawnError: result.spawnError || null
  };
}

export const newId = () => crypto.randomBytes(8).toString('hex');
