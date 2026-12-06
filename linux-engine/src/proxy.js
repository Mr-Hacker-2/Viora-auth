import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

/** True for any address a sandboxed command must never reach: loopback, private, link-local (cloud metadata), CGNAT, multicast, unspecified. */
export function isBlockedAddress(address) {
  const v = net.isIP(address);
  if (v === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const lower = address.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedAddress(mapped[1]);
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff') || lower.startsWith('64:ff9b');
  }
  return true;
}

export function hostAllowed(host, allow) {
  const name = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!name || net.isIP(name)) return false; /* names only, so the allowlist cannot be skipped with a raw address */
  return allow.some(rule => rule.startsWith('.') ? name === rule.slice(1) || name.endsWith(rule) : name === rule);
}

/**
 * A CONNECT-only forward proxy for the sandbox. The sandbox's firewall lets it reach only this port, so a command that ignores
 * the proxy settings simply has no network. Names are checked against the allowlist, resolved here, and connected by the
 * validated address, which closes the DNS-rebinding gap.
 */
export function createProxy({ allow, log = () => {}, resolve = dns.lookup }) {
  const server = http.createServer((req, res) => {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Only HTTPS (CONNECT) is allowed through the Viora engine proxy.\n');
  });
  server.on('connect', async (req, client, head) => {
    const deny = (code, why) => { log('deny', req.url, why); try { client.end(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\n\r\n`); } catch {} };
    client.on('error', () => {});
    const match = /^([^:\/]+|\[[^\]]+\]):(\d+)$/.exec(req.url || '');
    if (!match) return deny(400, 'Bad Request');
    const host = match[1], port = Number(match[2]);
    if (port !== 443) return deny(403, 'Port not allowed');
    if (!hostAllowed(host, allow)) return deny(403, 'Host not allowed');
    let address;
    try { address = (await resolve(host)).address; } catch { return deny(502, 'Bad Gateway'); }
    if (isBlockedAddress(address)) return deny(403, 'Address not allowed');
    const upstream = net.connect({ host: address, port }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.setTimeout(120000, () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  return server;
}
