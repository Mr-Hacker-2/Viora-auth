import crypto from 'node:crypto';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

/** Account id used by the Linux engine: the same SHA-256 of the lower-cased email that the deletion records use. */
export const linuxUserHash = email => sha256(String(email || '').trim().toLowerCase());

/**
 * Signed client for the Linux engine. The signing secret lives only in this process (Render environment). It is never placed in a
 * prompt, a response, a log line or a browser-visible value, and every request carries only an HMAC, never the secret.
 */
export function createEngineClient({ url, secret, allowHttp = false, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  let base = null;
  try {
    const parsed = new URL(String(url || ''));
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (local || allowHttp))) base = parsed.origin;
  } catch { /* not configured */ }
  const configured = !!base && String(secret || '').length >= 32;

  async function call(method, urlPath, body, { timeout = timeoutMs } = {}) {
    if (!configured) throw Object.assign(new Error('The Linux computer is not configured.'), { code: 'unavailable' });
    const raw = body === undefined ? '' : JSON.stringify(body);
    const timestamp = String(Date.now()), nonce = crypto.randomBytes(12).toString('hex');
    const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${nonce}.${method}.${urlPath}.${sha256(raw)}`).digest('hex');
    let response;
    try {
      response = await fetchImpl(base + urlPath, {
        method, body: raw || undefined, redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'content-type': 'application/json', 'x-viora-timestamp': timestamp, 'x-viora-nonce': nonce, 'x-viora-signature': signature }
      });
    } catch (error) {
      throw Object.assign(new Error(error?.name === 'TimeoutError' ? 'The Linux computer took too long to answer.' : 'The Linux computer could not be reached.'), { code: 'unavailable' });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(String(data.error || `The Linux computer returned HTTP ${response.status}.`)), { code: data.code || (response.status === 423 ? 'suspended' : response.status >= 500 ? 'unavailable' : 'failed'), status: response.status });
    return data;
  }

  return {
    configured,
    status: () => call('GET', '/v1/status', undefined, { timeout: 6000 }),
    exec: (userHash, { command, cwd, timeoutSec, network }) => call('POST', '/v1/exec', { userHash, command, cwd, timeoutSec, network }, { timeout: (Math.min(300, timeoutSec || 30) + 20) * 1000 }),
    readFile: (userHash, path) => call('POST', '/v1/files/read', { userHash, path }),
    writeFile: (userHash, path, content, append) => call('POST', '/v1/files/write', { userHash, path, content, append: append === true }),
    editFile: (userHash, path, oldString, newString) => call('POST', '/v1/files/edit', { userHash, path, oldString, newString }),
    listDir: (userHash, path) => call('POST', '/v1/files/list', { userHash, path }),
    history: (limit, userHash) => call('POST', '/v1/history', { limit, userHash }),
    suspend: reason => call('POST', '/v1/admin/suspend', { reason }),
    resume: () => call('POST', '/v1/admin/resume', {}),
    restart: () => call('POST', '/v1/admin/restart', {}),
    resetWorkspace: userHash => call('POST', '/v1/admin/workspace/reset', { userHash })
  };
}
