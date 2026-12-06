/**
 * Linux usage credits: a fixed allowance per rolling window (default 1,000 credits per 5 hours). The window opens with an
 * account's first spend and closes five hours later; the next spend after that opens a fresh one.
 * Cost: a command costs 5 plus 1 per second it ran (plus 5 with network access); reading or listing costs 1; writing or editing 2.
 */
export const COSTS = { execBase: 5, execPerSecond: 1, network: 5, read: 1, write: 2 };

export function createLinuxCredits({ getJson, putJson, perWindow = 1000, windowHours = 5, now = () => Date.now() }) {
  const windowMs = windowHours * 3600e3;
  const chains = new Map();
  const keyFor = hash => `linux-usage/${hash}.json`;
  /* One writer at a time per account, so two quick calls cannot both read the same balance. */
  const exclusive = (hash, work) => {
    const run = (chains.get(hash) || Promise.resolve()).catch(() => {}).then(work);
    chains.set(hash, run.catch(() => {}));
    return run;
  };
  const current = async hash => {
    const record = await getJson(keyFor(hash)).catch(() => null);
    return record && Number.isFinite(record.windowStart) && now() < record.windowStart + windowMs ? { windowStart: record.windowStart, used: Math.max(0, Number(record.used) || 0) } : { windowStart: null, used: 0 };
  };
  const view = (state, unlimited) => ({
    limit: perWindow, used: Math.min(state.used, perWindow), remaining: unlimited ? perWindow : Math.max(0, perWindow - state.used), windowHours,
    resetsAt: state.windowStart ? new Date(state.windowStart + windowMs).toISOString() : null, unlimited: !!unlimited
  });
  return {
    perWindow, windowHours,
    usage: async (hash, { unlimited = false } = {}) => view(await current(hash), unlimited),
    /** Holds `amount` credits before a call runs. Returns {ok:false} with the reset time when the allowance cannot cover it. */
    reserve: (hash, amount, { unlimited = false } = {}) => exclusive(hash, async () => {
      const state = await current(hash);
      if (!unlimited && state.used + amount > perWindow) return { ok: false, ...view(state, false) };
      const next = { windowStart: state.windowStart ?? now(), used: state.used + amount };
      await putJson(keyFor(hash), next);
      return { ok: true, ...view(next, unlimited) };
    }),
    /** Replaces a reservation with what the call really cost (never negative). */
    settle: (hash, reserved, actual, { unlimited = false } = {}) => exclusive(hash, async () => {
      const state = await current(hash);
      const next = { windowStart: state.windowStart ?? now(), used: Math.max(0, state.used - reserved + actual) };
      await putJson(keyFor(hash), next);
      return view(next, unlimited);
    }),
    costOf: ({ tool, durationMs = 0, network = false }) => tool === 'exec' ? COSTS.execBase + Math.ceil(durationMs / 1000) * COSTS.execPerSecond + (network ? COSTS.network : 0)
      : tool === 'write_file' || tool === 'edit_file' ? COSTS.write : COSTS.read,
    maxCostOf: ({ tool, timeoutSec = 30, network = false }) => tool === 'exec' ? COSTS.execBase + Math.ceil(timeoutSec) * COSTS.execPerSecond + (network ? COSTS.network : 0)
      : tool === 'write_file' || tool === 'edit_file' ? COSTS.write : COSTS.read
  };
}
