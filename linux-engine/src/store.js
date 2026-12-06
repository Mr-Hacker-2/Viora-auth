import fsp from 'node:fs/promises';
import path from 'node:path';

/** Execution history (one JSON line per call, one file per day) and the small persistent state file (suspension, totals). */
export function createStore(dataDir) {
  const logDir = path.join(dataDir, 'logs'), statePath = path.join(dataDir, 'state.json');
  let state = { suspended: false, reason: null, suspendedAt: null, totals: { total: 0, errors: 0, timeouts: 0 } };
  const dayFile = (d = new Date()) => path.join(logDir, `exec-${d.toISOString().slice(0, 10)}.jsonl`);

  const save = async () => { await fsp.mkdir(dataDir, { recursive: true }); await fsp.writeFile(statePath + '.tmp', JSON.stringify(state)); await fsp.rename(statePath + '.tmp', statePath); };
  return {
    async load() {
      await fsp.mkdir(logDir, { recursive: true });
      try { state = { ...state, ...JSON.parse(await fsp.readFile(statePath, 'utf8')) }; } catch { /* first start */ }
      return state;
    },
    get state() { return state; },
    async setSuspended(suspended, reason = null) {
      state = { ...state, suspended, reason: suspended ? String(reason || '').slice(0, 300) || null : null, suspendedAt: suspended ? new Date().toISOString() : null };
      await save();
    },
    async record(entry) {
      const line = { at: new Date().toISOString(), ...entry };
      state.totals.total++; if (entry.error || (entry.exitCode != null && entry.exitCode !== 0)) state.totals.errors++; if (entry.timedOut) state.totals.timeouts++;
      await fsp.mkdir(logDir, { recursive: true });
      await fsp.appendFile(dayFile(), JSON.stringify(line) + '\n');
      save().catch(() => {});
      return line;
    },
    /** Newest first. Reads back through the daily files until enough rows are found. */
    async history({ limit = 50, userHash = null, sinceMs = null } = {}) {
      const names = (await fsp.readdir(logDir).catch(() => [])).filter(n => /^exec-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().reverse();
      const out = [];
      for (const name of names) {
        const rows = (await fsp.readFile(path.join(logDir, name), 'utf8').catch(() => '')).split('\n').filter(Boolean).reverse();
        for (const row of rows) {
          let item; try { item = JSON.parse(row); } catch { continue; }
          if (sinceMs && Date.parse(item.at) < sinceMs) return out;
          if (userHash && item.userHash !== userHash) continue;
          out.push(item);
          if (out.length >= limit) return out;
        }
        if (sinceMs && out.length) continue;
      }
      return out;
    }
  };
}
