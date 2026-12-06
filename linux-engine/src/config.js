import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENGINE_VERSION = '1.0.0';
export const ENGINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const int = (value, fallback, min, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const flag = value => /^(1|true|yes|on)$/i.test(String(value || ''));

/** All settings come from the environment of the engine host. None of them is ever sent to the AI or the browser. */
export function loadConfig(env = process.env) {
  const timeoutSec = int(env.ENGINE_TIMEOUT_SEC, 30, 1, 600);
  return {
    secret: String(env.ENGINE_SECRET || ''),
    host: env.ENGINE_HOST || '127.0.0.1',
    port: int(env.ENGINE_PORT, 8787, 1, 65535),
    dataDir: env.ENGINE_DATA_DIR || '/var/lib/viora-engine',
    backend: env.ENGINE_BACKEND === 'dev' ? 'dev' : 'bwrap',
    allowUnsandboxed: flag(env.ENGINE_ALLOW_UNSANDBOXED),
    bwrapPath: env.ENGINE_BWRAP || 'bwrap',
    pythonPath: env.ENGINE_PYTHON || 'python3',
    limits: {
      timeoutSec,
      maxTimeoutSec: Math.max(timeoutSec, int(env.ENGINE_MAX_TIMEOUT_SEC, 300, 1, 900)),
      memoryMb: int(env.ENGINE_MEMORY_MB, 1024, 64, 16384),
      cpuSeconds: int(env.ENGINE_CPU_SECONDS, 120, 1, 3600),
      outputKb: int(env.ENGINE_OUTPUT_KB, 256, 8, 4096),
      diskQuotaMb: int(env.ENGINE_DISK_QUOTA_MB, 2048, 16, 102400),
      maxConcurrent: int(env.ENGINE_MAX_CONCURRENT, 2, 1, 16),
      maxProcesses: int(env.ENGINE_MAX_PROCESSES, 256, 8, 4096),
      fileMaxKb: int(env.ENGINE_FILE_MAX_KB, 1024, 1, 16384),
      queueWaitSec: int(env.ENGINE_QUEUE_WAIT_SEC, 20, 0, 120)
    },
    proxy: {
      port: int(env.ENGINE_PROXY_PORT, 8788, 1, 65535),
      /* In production the proxy runs as its own service under its own user, so the firewall can tell it apart from sandboxed commands. */
      embedded: !/^(0|false|no|off)$/i.test(String(env.ENGINE_PROXY_EMBEDDED || '1')),
      /* Exact names, or ".example.com" for a name and everything below it. */
      allow: String(env.ENGINE_NET_ALLOW || [
        'pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org', 'registry.yarnpkg.com',
        'github.com', '.githubusercontent.com', 'codeload.github.com', 'gitlab.com',
        'crates.io', 'static.crates.io', 'index.crates.io', 'proxy.golang.org', 'sum.golang.org',
        'deb.nodesource.com', 'nodejs.org'
      ].join(',')).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    },
    pageSize: int(env.ENGINE_PAGE_SIZE, 4096, 1024, 1 << 20),
    watchdogMs: int(env.ENGINE_WATCHDOG_MS, 100, 20, 2000)
  };
}
