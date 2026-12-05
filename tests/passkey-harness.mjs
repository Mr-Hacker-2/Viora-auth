// Starts server.js against an in-memory bucket. Google is faked by tests/mock-auth-provider.mjs where needed.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const freePort = () => new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });

export async function startServer({ fake, site = 'http://localhost:5555', env = {}, readDelay = 0 }) {
  const objects = new Map();
  const b2 = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.searchParams.has('versions')) {
      const keys = [...objects.keys()].filter(k => k.startsWith(url.searchParams.get('prefix') || ''));
      res.writeHead(200); return res.end('<ListVersionsResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Version><Key>${k}</Key><VersionId>1</VersionId><IsLatest>true</IsLatest></Version>`).join('') + '</ListVersionsResult>');
    }
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const keys = [...objects.keys()].filter(k => k.startsWith(url.searchParams.get('prefix') || ''));
      res.writeHead(200); return res.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join('') + '</ListBucketResult>');
    }
    const key = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent).join('/');
    if (req.method === 'PUT') { const c = []; for await (const x of req) c.push(x); objects.set(key, Buffer.concat(c)); res.writeHead(200); return res.end(); }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && key.startsWith('users/')) await new Promise(r => setTimeout(r, readDelay));
    if (req.method === 'GET' && objects.has(key)) { res.writeHead(200); return res.end(objects.get(key)); }
    res.writeHead(404); res.end();
  });
  b2.listen(0, '127.0.0.1'); await once(b2, 'listening');
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const imports = fake ? ['--import', new URL('./fake-webauthn-register.mjs', import.meta.url).href] : [];
  const child = spawn(process.execPath, [...imports, 'server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), SITE_URL: site, GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: 'passkey-test-secret',
      B2_KEY_ID: 'k', B2_APP_KEY: 's', B2_BUCKET: 'viora-private', B2_ENDPOINT: 'http://127.0.0.1:' + b2.address().port, B2_REGION: 'us-test-1', ...env },
    stdio: 'ignore'
  });
  const stop = () => { child.kill(); b2.close(); };
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base)).ok) return { base, site, objects, stop }; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  stop(); throw new Error('server did not start');
}
