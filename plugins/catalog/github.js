/* GitHub, as a GitHub App (user-to-server tokens).
   Why a GitHub App: its permissions are fixed on the app, the person picks which repositories to install it on ("Only select repositories"),
   user tokens expire after 8 hours and are renewed with a refresh token, and a token can never reach a repository the app is not installed on.
   Permissions to give the app (nothing else): Metadata: read, Contents: read & write, Repository creation: read & write, Administration: read & write (deleting), Issues: read & write, Pull requests: read & write.
   Do NOT enable "Expire user authorization tokens" off, and enable "Request user authorization (OAuth) during installation". */
import { PluginError } from '../errors.js';

const OWNER = '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$';
const REPO = '^(?![.]{1,2}$)[A-Za-z0-9._-]{1,100}$';
const repoProps = {
  owner: { type: 'string', pattern: OWNER, description: 'Account or organization that owns the repository' },
  repo: { type: 'string', pattern: REPO, description: 'Repository name without the owner' }
};
const repoRequired = ['owner', 'repo'];
const text = (max, description = '') => ({ type: 'string', maxLength: max, description });
const SAFE_PATH = /^[^\\\u0000]{0,300}$/;

export const urls = (env = process.env) => ({
  web: String(env.GITHUB_WEB_URL || 'https://github.com').replace(/\/$/, ''),
  api: String(env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '')
});
const creds = (env = process.env) => ({ id: String(env.GITHUB_APP_CLIENT_ID || '').trim(), secret: String(env.GITHUB_APP_CLIENT_SECRET || '').trim(), slug: String(env.GITHUB_APP_SLUG || '').trim() });
const clip = (value, n) => { const s = String(value ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const cleanPath = value => {
  const p = String(value || '').replace(/^\/+|\/+$/g, '');
  if (!SAFE_PATH.test(p) || p.split('/').some(seg => seg === '..' || seg === '.')) throw new PluginError('invalid_input', 'That file path is not allowed.', 400);
  return p.split('/').filter(Boolean).map(encodeURIComponent).join('/');
};
const repoPath = i => `/repos/${encodeURIComponent(i.owner)}/${encodeURIComponent(i.repo)}`;
const user = u => u ? { login: u.login, url: u.html_url } : null;

/** GitHub answers are mapped to our own error codes; the model and the person only ever see these, never raw response bodies. */
function mapError(status, headers, body, what) {
  const message = clip(body?.message || '', 160);
  if (status === 401) return new PluginError('reauthorization_required', 'GitHub rejected the saved authorization. Reconnect GitHub to continue.', 401);
  if (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || /rate limit|abuse/i.test(message))) return new PluginError('provider_rate_limited', 'GitHub is rate limiting Viora right now. Try again in a few minutes.', 429);
  if (status === 403) return new PluginError('missing_permission', `GitHub says Viora does not have permission to ${what}. Check the app permissions and the repositories you shared with Viora.`, 403);
  if (status === 404) return new PluginError('not_found', `GitHub could not find that, or you did not share it with Viora. Viora only sees repositories you selected when installing the app.`, 404);
  if (status === 409) return new PluginError('conflict', `GitHub could not complete that (${message || 'conflict'}).`, 409);
  if (status === 422) return new PluginError('invalid_request', `GitHub rejected the request: ${message || 'validation failed'}.`, 422);
  if (status >= 500) return new PluginError('provider_unavailable', 'GitHub is having trouble right now. Try again shortly.', 502);
  return new PluginError('provider_error', `GitHub answered with an unexpected error (HTTP ${status}).`, 502);
}

/** One authenticated GitHub call. A 401 triggers exactly one refresh-and-retry through ctx.refresh(). */
async function gh(ctx, path, { method = 'GET', query, body, what = 'do that', accept = 'application/vnd.github+json' } = {}) {
  const { api } = urls(ctx.env);
  const url = new URL(api + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  const send = async token => {
    try {
      return await ctx.fetch(url, {
        method, signal: AbortSignal.timeout(15000),
        headers: { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${token}`, 'User-Agent': 'Viora-Plugins/1.0', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch (error) { throw new PluginError('network_error', error?.name === 'TimeoutError' ? 'GitHub did not answer in time.' : 'Could not reach GitHub.', 502); }
  };
  let response = await send(await ctx.token());
  if (response.status === 401) { const fresh = await ctx.refresh(); if (fresh) response = await send(fresh); }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw mapError(response.status, response.headers, data, what);
  return data;
}

const repoSummary = r => ({ full_name: r.full_name, private: !!r.private, description: clip(r.description, 200), language: r.language || '', default_branch: r.default_branch, stars: r.stargazers_count ?? 0, open_issues: r.open_issues_count ?? 0, updated_at: r.pushed_at || r.updated_at || '', url: r.html_url });
const repoOut = { type: 'object', properties: { full_name: { type: 'string' }, private: { type: 'boolean' }, description: { type: 'string' }, language: { type: 'string' }, default_branch: { type: 'string' }, stars: { type: 'integer' }, open_issues: { type: 'integer' }, updated_at: { type: 'string' }, url: { type: 'string' } } };
const personOut = { type: 'object', properties: { login: { type: 'string' }, url: { type: 'string' } } };
const issueOut = { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' }, state: { type: 'string' }, author: personOut, labels: { type: 'array', items: { type: 'string' } }, comments: { type: 'integer' }, created_at: { type: 'string' }, updated_at: { type: 'string' }, url: { type: 'string' }, body: { type: 'string' } } };
const issueSummary = (i, withBody = false) => ({ number: i.number, title: clip(i.title, 200), state: i.state, author: user(i.user), labels: (i.labels || []).map(l => typeof l === 'string' ? l : l.name).slice(0, 10), comments: i.comments ?? 0, created_at: i.created_at, updated_at: i.updated_at, url: i.html_url, ...(withBody ? { body: clip(i.body, 4000) } : {}) });
const prOut = { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' }, state: { type: 'string' }, draft: { type: 'boolean' }, merged: { type: 'boolean' }, author: personOut, head: { type: 'string' }, base: { type: 'string' }, additions: { type: 'integer' }, deletions: { type: 'integer' }, changed_files: { type: 'integer' }, commits: { type: 'integer' }, comments: { type: 'integer' }, created_at: { type: 'string' }, updated_at: { type: 'string' }, url: { type: 'string' }, body: { type: 'string' } } };
const prSummary = (p, withBody = false) => ({ number: p.number, title: clip(p.title, 200), state: p.state, draft: !!p.draft, merged: !!p.merged, author: user(p.user), head: p.head?.label || p.head?.ref || '', base: p.base?.ref || '', additions: p.additions, deletions: p.deletions, changed_files: p.changed_files, commits: p.commits, comments: (p.comments ?? 0) + (p.review_comments ?? 0), created_at: p.created_at, updated_at: p.updated_at, url: p.html_url, ...(withBody ? { body: clip(p.body, 4000) } : {}) });
const limitProp = (max, def) => ({ type: 'integer', minimum: 1, maximum: max, default: def });

/* ---------- project analysis helpers (pure, exported for the tests) ----------
   These read only the file tree and diffs GitHub already returns. They never guess what a file does: they group paths and
   let the model read the files it needs. */
const IGNORE_DIR = /(?:^|\/)(?:node_modules|bower_components|vendor|dist|build|out|coverage|\.next|\.nuxt|\.svelte-kit|target|__pycache__|\.venv|venv|\.git|\.hg|\.svn|\.idea|\.vscode|\.cache|Pods|\.terraform)\//i;
const BINARY_EXT = new Set('png jpg jpeg gif webp avif bmp ico pdf zip gz tar tgz bz2 7z rar jar war exe dll so dylib class pyc pyo o a mp3 mp4 mov avi mkv wav flac ogg webm woff woff2 ttf otf eot psd ai sketch xlsx xls docx doc pptx ppt sqlite db wasm'.split(' '));
const LANGS = {
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript',
  py: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift', php: 'PHP', cs: 'C#',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', m: 'Objective-C', scala: 'Scala', sh: 'Shell', bash: 'Shell',
  css: 'CSS', scss: 'SCSS', html: 'HTML', vue: 'Vue', svelte: 'Svelte', sql: 'SQL', json: 'JSON', md: 'Markdown',
  yml: 'YAML', yaml: 'YAML', toml: 'TOML', dart: 'Dart', ex: 'Elixir', exs: 'Elixir', lua: 'Lua', r: 'R', jl: 'Julia',
  hs: 'Haskell', clj: 'Clojure', zig: 'Zig'
};
const MANIFESTS = /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|Cargo\.lock|pom\.xml|build\.gradle(?:\.kts)?|Gemfile(?:\.lock)?|composer\.json|Dockerfile|docker-compose\.ya?ml|Makefile|README(?:\.[a-z]+)?|tsconfig\.json|\.nvmrc)$/i;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\//i;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/i;

/** File-tree summary: counts, main languages, busiest folders, manifests and test files. Skips build output and binaries. */
export function summarizeTree(entries, { maxEntries = 20000, topDirs = 12, topLanguages = 12, maxManifests = 25 } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const out = { files: 0, folder_count: 0, scanned: 0, ignored: 0, binary: 0, test_files: 0, languages: [], directories: [], manifests: [], truncated: list.length > maxEntries };
  const byLang = new Map(), byDir = new Map(), manifests = new Set();
  for (const entry of list.slice(0, maxEntries)) {
    const path = String(entry?.path || '');
    if (!path) continue;
    out.scanned++;
    if (entry.type === 'tree') { out.folder_count++; continue; }
    if (entry.type !== 'blob') continue;
    if (IGNORE_DIR.test(path + '/')) { out.ignored++; continue; }
    const name = path.split('/').pop();
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    if (BINARY_EXT.has(ext)) { out.binary++; continue; }
    out.files++;
    if (TEST_PATH.test(path) || TEST_FILE.test(path)) out.test_files++;
    const lang = LANGS[ext] || (ext ? ext.toUpperCase() : 'Other');
    byLang.set(lang, (byLang.get(lang) || 0) + 1);
    const segments = path.split('/');
    const top = segments.length > 1 ? segments[0] : '.';
    byDir.set(top, (byDir.get(top) || 0) + 1);
    if (MANIFESTS.test(name)) manifests.add(path);
  }
  const share = n => out.files ? Math.round((n / out.files) * 1000) / 10 : 0;
  out.languages = [...byLang].sort((a, b) => b[1] - a[1]).slice(0, topLanguages).map(([name, files]) => ({ name, files, share: share(files) }));
  out.directories = [...byDir].sort((a, b) => b[1] - a[1]).slice(0, topDirs).map(([path, files]) => ({ path, files }));
  out.manifests = [...manifests].slice(0, maxManifests);
  return out;
}

const RISK = [
  { id: 'secrets', why: 'may hold secrets or credentials', re: /(?:^|\/)(?:\.env(?:\.[\w-]+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|secrets?\.(?:json|ya?ml|txt))$/i },
  { id: 'ci', why: 'changes continuous integration', re: /^\.github\/workflows\//i },
  { id: 'auth', why: 'touches sign-in, sessions or tokens', re: /(?:auth|login|signin|session|passkey|oauth|token|password)/i },
  { id: 'data', why: 'touches stored, migrated or backed-up data', re: /(?:migration|schema|database|\bdb\b|storage|backup|b2\.js)/i },
  { id: 'dependencies', why: 'changes dependencies', re: /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|go\.mod|Cargo\.lock|Cargo\.toml|Gemfile\.lock)$/i },
  { id: 'money', why: 'touches credits, billing or prices', re: /(?:credit|billing|payment|invoice|price)/i },
  { id: 'deploy', why: 'changes deployment configuration', re: /(?:Dockerfile|render\.ya?ml|Procfile|vercel\.json|netlify\.toml|fly\.toml)$/i }
];

/** Totals, per-status counts, the riskiest paths and a bounded file list from a GitHub compare or PR file list. */
export function diffSummary(files, { maxFiles = 40, patchChars = 1200 } = {}) {
  const list = (Array.isArray(files) ? files : []).filter(f => f && typeof f.filename === 'string');
  const byStatus = {};
  let additions = 0, deletions = 0, binary = 0;
  const risky = [];
  for (const f of list) {
    const status = f.status || 'modified';
    byStatus[status] = (byStatus[status] || 0) + 1;
    additions += Number(f.additions) || 0;
    deletions += Number(f.deletions) || 0;
    if (!f.patch) binary++;
    const reasons = RISK.filter(r => r.re.test(f.filename)).map(r => ({ id: r.id, why: r.why }));
    if (reasons.length) risky.push({ path: f.filename, changes: (Number(f.additions) || 0) + (Number(f.deletions) || 0), reasons });
  }
  risky.sort((a, b) => b.changes - a.changes);
  return {
    changed_files: list.length, additions, deletions, binary_files: binary, by_status: byStatus,
    risky: risky.slice(0, 20), truncated: list.length > maxFiles,
    files: list.slice(0, maxFiles).map(f => ({ path: f.filename, previous_path: f.previous_filename || '', status: f.status || 'modified', additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0, patch: clip(f.patch || '', patchChars) }))
  };
}

const STAGE_LABELS = { ui: 'UI', handler: 'Client event handler', route: 'Backend route', service: 'Service or engine', storage: 'Storage', tests: 'Tests' };
const STAGE_IDS = ['ui', 'handler', 'route', 'service', 'storage', 'tests'];

/** Which layer a path most likely belongs to. This is a name-based hint for ordering reads, not proof of what the file does. */
export function stageOf(path) {
  const p = String(path || '');
  if (!p) return null;
  if (TEST_PATH.test(p) || TEST_FILE.test(p)) return 'tests';
  if (/\.(?:html|jsx|tsx|vue|svelte)$/i.test(p) || /(?:^|\/)(?:components?|pages?|views?|screens?|templates?)\//i.test(p)) return 'ui';
  if (/(?:^|\/)(?:storage|db|database|store|models?|persist|b2|backup|data)\b/i.test(p)) return 'storage';
  if (/(?:^|\/)(?:server|app|main|index|routes?|api|controllers?|handlers?)\.[cm]?[jt]s$/i.test(p) || /(?:^|\/)(?:routes?|api|controllers?)\//i.test(p)) return 'route';
  if (/(?:^|\/)(?:services?|lib|core|engine|modules?|plugins|workers?|utils?)\//i.test(p)) return 'service';
  if (/(?:^|\/)[\w.-]*(?:service|engine|client|agent|worker|util|helper)s?\.[cm]?[jt]s$/i.test(p)) return 'service';
  if (/\.[cm]?[jt]sx?$/i.test(p)) return 'handler';
  return null;
}

/** Search phrases from a bug report: quoted visible text first, then dotted/camel/snake identifiers. Up to `max`. */
export function buildTraceQueries(report, { max = 3 } = {}) {
  const text = String(report || '');
  const out = [];
  const push = value => {
    const q = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (q.length >= 2 && !out.includes(q)) out.push(q);
  };
  for (const m of text.matchAll(/["'“”‘’`]([^"'“”‘’`\n]{2,80})["'“”‘’`]/g)) push(m[1]);
  const err = text.match(/\b(?:error|exception|failed|undefined|cannot|not found)[^.\n]{0,80}/i);
  if (err) push(err[0]);
  for (const m of text.matchAll(/\b[a-z][A-Za-z0-9]*(?:[._][a-zA-Z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z]+_[a-z_]+\b/g)) push(m[0]);
  if (!out.length) {
    const words = text.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) || [];
    for (const w of [...new Set(words)].slice(0, 2)) push(w);
  }
  return out.slice(0, max);
}

/** Group code-search matches by layer. Every stage is returned, and a layer with no match is reported as missing. */
export function traceStages(matches, { maxPerStage = 6 } = {}) {
  const map = new Map(STAGE_IDS.map(id => [id, new Map()]));
  for (const m of Array.isArray(matches) ? matches : []) {
    const id = stageOf(m?.path);
    const slot = id && map.get(id);
    if (!slot || slot.size >= 50) continue;
    const prev = slot.get(m.path) || [];
    slot.set(m.path, [...new Set([...prev, ...(Array.isArray(m.fragments) ? m.fragments : [])])].slice(0, 4));
  }
  const stages = STAGE_IDS.map(id => {
    const files = [...map.get(id)].slice(0, maxPerStage).map(([path, fragments]) => ({ path, fragments }));
    return { id, label: STAGE_LABELS[id], found: files.length > 0, files };
  });
  return { stages, missing: stages.filter(s => !s.found).map(s => s.label) };
}

const BRANCH = '^(?![-/])(?!.*(?:\\.\\.|//))[A-Za-z0-9._/-]{1,100}(?<![/.])$';
const MAX_CHANGE_CHARS = 40000;
const MAX_REWRITE_BYTES = 12000;
const READ_CHARS = 20000; // one page of a file; small enough to reach the model whole
const bad = message => new PluginError('invalid_input', message, 400);

/** Everything about a change that can be checked before the person is asked to confirm it, and again before it runs. */
function checkFiles(files) {
  if (!files?.length) throw bad('Give at least one file to change.');
  const seen = new Set();
  let size = 0;
  for (const f of files) {
    const segments = String(f.path || '').split('/');
    if (!SAFE_PATH.test(f.path) || /[\r\n]/.test(f.path) || segments.some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) throw bad('That file path is not allowed.');
    if (/^\.github\/workflows\//i.test(f.path)) throw bad('Viora cannot change GitHub Actions workflow files.');
    if (seen.has(f.path)) throw bad(`${f.path} is listed twice. Put all its edits in one entry.`);
    seen.add(f.path);
    if ([f.content !== undefined, !!f.edits?.length, f.delete === true].filter(Boolean).length !== 1) throw bad(`Give exactly one of "content", "edits" or "delete" for ${f.path}.`);
    size += (f.content || '').length + (f.edits || []).reduce((n, e) => n + e.find.length + e.replace.length, 0);
  }
  if (size > MAX_CHANGE_CHARS) throw bad('That change is too large for one commit. Split it into smaller commits.');
}
const prefixed = (mark, value) => value.split('\n').map(line => mark + line).join('\n');
const previewFiles = files => files.map(f => f.delete ? `=== ${f.path} (DELETE this file) ===` : f.content !== undefined
  ? `=== ${f.path} (whole file) ===\n${f.content}`
  : `=== ${f.path} ===\n` + f.edits.map(e => `${prefixed('- ', e.find)}\n${prefixed('+ ', e.replace)}`).join('\n\n')).join('\n\n');

/** The new text of one file, worked out against the exact commit being built on. */
async function nextContent(ctx, input, file, ref) {
  let current = null;
  try { current = await gh(ctx, `${repoPath(input)}/contents/${cleanPath(file.path)}`, { query: { ref }, what: 'read this file' }); }
  catch (error) { if (error.code !== 'not_found') throw error; }
  if (Array.isArray(current)) throw bad(`${file.path} is a folder.`);
  if (file.content !== undefined) {
    if (current && current.size > MAX_REWRITE_BYTES) throw bad(`${file.path} is too large to replace as a whole. Use "edits".`);
    return file.content;
  }
  if (!current || current.type !== 'file' || current.encoding !== 'base64') throw bad(`${file.path} cannot be edited. It must be an existing text file under 1 MB.`);
  const raw = Buffer.from(current.content, 'base64');
  if (raw.includes(0)) throw bad(`${file.path} is a binary file.`);
  let body = raw.toString('utf8');
  const crlf = body.includes('\r\n');
  const eol = s => crlf ? s.replace(/\r?\n/g, '\r\n') : s;
  for (const edit of file.edits) {
    const find = eol(edit.find), replace = eol(edit.replace);
    const parts = body.split(find);
    if (parts.length !== 2) throw bad(`An edit to ${file.path} must match exactly one place; it matched ${parts.length - 1}. Read the file again.`);
    body = parts.join(replace);
  }
  return body;
}

export const permissions = [
  { id: 'metadata', label: 'Repository metadata', description: 'See repository names, descriptions and settings for the repositories you choose.', access: 'read' },
  { id: 'contents', label: 'Code (read and write)', description: 'Browse and read files and commits, and commit to a separate branch when you confirm. Viora never commits straight to your default branch.', access: 'write' },
  { id: 'issues', label: 'Issues (read and write)', description: 'List issues, create issues and add comments. Writes always ask you first.', access: 'write' },
  { id: 'repository_creation', label: 'Create repositories', description: 'Create a new repository when you confirm.', access: 'write' },
  { id: 'administration', label: 'Delete repositories', description: 'Delete a repository only after you type its name to approve.', access: 'write' },
  { id: 'pull_requests', label: 'Pull requests (read and write)', description: 'Read and summarize pull requests, and open one when you confirm.', access: 'write' }
];

export const actions = [
  {
    id: 'list_repositories', title: 'List repositories', risk: 'read', description: 'List the repositories you shared with Viora (optionally filtered by a search text).',
    input: { type: 'object', additionalProperties: false, properties: { query: text(100, 'Only repositories whose name or description contains this'), limit: limitProp(100, 30) } },
    output: { type: 'object', properties: { total: { type: 'integer' }, repositories: { type: 'array', items: repoOut }, needs_install: { type: 'boolean' }, install_url: { type: 'string' }, note: { type: 'string' } } },
    async execute(ctx, input) {
      const installs = await gh(ctx, '/user/installations', { query: { per_page: 100 }, what: 'list installations' });
      const list = installs?.installations || [];
      const { web } = urls(ctx.env);
      if (!list.length) return { total: 0, repositories: [], needs_install: true, install_url: creds(ctx.env).slug ? `${web}/apps/${creds(ctx.env).slug}/installations/new` : '', note: 'The Viora GitHub app is not installed on any account yet. Install it and choose which repositories to share.' };
      const repos = [];
      for (const inst of list.slice(0, 10)) {
        for (let page = 1; page <= 3; page++) {
          const data = await gh(ctx, `/user/installations/${inst.id}/repositories`, { query: { per_page: 100, page }, what: 'list repositories' });
          const batch = data?.repositories || [];
          repos.push(...batch);
          if (batch.length < 100) break;
        }
      }
      const q = String(input.query || '').toLowerCase();
      const filtered = repos.filter(r => !q || `${r.full_name} ${r.description || ''}`.toLowerCase().includes(q));
      filtered.sort((a, b) => String(b.pushed_at || '').localeCompare(String(a.pushed_at || '')));
      return { total: filtered.length, repositories: filtered.slice(0, input.limit).map(repoSummary) };
    }
  },
  {
    id: 'most_active_repositories', title: 'Find your most active repositories', risk: 'read', description: 'Rank repositories by how many commits the person made recently. Use for "which repo have I worked on / been on the most".',
    input: { type: 'object', additionalProperties: false, properties: { days: limitProp(365, 90) } },
    output: { type: 'object', properties: { days: { type: 'integer' }, checked: { type: 'integer' }, unchecked: { type: 'integer' }, total: { type: 'integer' }, repositories: { type: 'array', items: { type: 'object', properties: { ...repoOut.properties, commits: { type: 'integer' } } } } } },
    async execute(ctx, input) {
      const { login } = await gh(ctx, '/user', { what: 'read your account name' });
      const all = await actions.find(a => a.id === 'list_repositories').execute(ctx, { limit: 100 });
      const since = new Date(Date.now() - input.days * 864e5).toISOString();
      // Repositories come newest push first, so one with no push in the period cannot hold a commit from it.
      const recent = all.repositories.filter(r => r.updated_at >= since), checked = recent.slice(0, 30), counted = [];
      for (let i = 0; i < checked.length; i += 6) counted.push(...await Promise.all(checked.slice(i, i + 6).map(async r => {
        const [owner, repo] = r.full_name.split('/');
        try {
          const list = await gh(ctx, `${repoPath({ owner, repo })}/commits`, { query: { author: login, since, per_page: 100 }, what: 'view commits' });
          return { ...r, commits: list.length };
        } catch (error) { if (error.code !== 'conflict') throw error; return { ...r, commits: 0 }; } // an empty repository
      })));
      const ranked = counted.filter(r => r.commits).sort((a, b) => b.commits - a.commits).slice(0, 5);
      return { days: input.days, checked: checked.length, unchecked: recent.length - checked.length, total: ranked.length, repositories: ranked };
    }
  },
  {
    id: 'get_repository', title: 'View repository information', risk: 'read', description: 'Show details about one repository: description, language, default branch, counts and topics.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: repoProps },
    output: { type: 'object', properties: { ...repoOut.properties, topics: { type: 'array', items: { type: 'string' } }, license: { type: 'string' }, forks: { type: 'integer' }, created_at: { type: 'string' } } },
    async execute(ctx, input) {
      const r = await gh(ctx, repoPath(input), { what: 'view this repository' });
      return { ...repoSummary(r), topics: (r.topics || []).slice(0, 20), license: r.license?.spdx_id || '', forks: r.forks_count ?? 0, created_at: r.created_at };
    }
  },
  {
    id: 'list_files', title: 'Browse repository files', risk: 'read', description: 'List the files and folders at a path in a repository (empty path is the top level).',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, path: text(300, 'Folder path, empty for the top level'), ref: text(200, 'Branch, tag or commit; default branch if empty') } },
    output: { type: 'object', properties: { path: { type: 'string' }, entries: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' }, type: { type: 'string' }, size: { type: 'integer' } } } } } },
    async execute(ctx, input) {
      const p = cleanPath(input.path);
      const data = await gh(ctx, `${repoPath(input)}/contents${p ? '/' + p : ''}`, { query: { ref: input.ref }, what: 'browse these files' });
      if (!Array.isArray(data)) throw new PluginError('not_a_directory', 'That path is a file. Use read file instead.', 400);
      return { path: input.path || '', entries: data.slice(0, 200).map(e => ({ name: e.name, path: e.path, type: e.type, size: e.size ?? 0 })) };
    }
  },
  {
    id: 'read_file', title: 'Read file contents', risk: 'read', description: 'Read a text file from a repository. A long file comes in parts: when "next_start_line" is returned, call again with it as "start_line".',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'path'], properties: { ...repoProps, path: { type: 'string', minLength: 1, maxLength: 300 }, ref: text(200, 'Branch, tag or commit; default branch if empty'), start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } } },
    output: { type: 'object', properties: { path: { type: 'string' }, size: { type: 'integer' }, truncated: { type: 'boolean' }, content: { type: 'string' }, url: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' }, total_lines: { type: 'integer' }, next_start_line: { type: 'integer' } } },
    async execute(ctx, input) {
      const data = await gh(ctx, `${repoPath(input)}/contents/${cleanPath(input.path)}`, { query: { ref: input.ref }, what: 'read this file' });
      if (Array.isArray(data)) throw new PluginError('is_directory', 'That path is a folder. Use browse files instead.', 400);
      if ((data.size || 0) > 1024 * 1024) throw new PluginError('file_too_large', 'That file is larger than 1 MB, so Viora will not read it.', 413);
      if (data.type !== 'file' || data.encoding !== 'base64') throw new PluginError('unsupported_file', 'Viora can only read regular text files.', 400);
      const raw = Buffer.from(String(data.content || ''), 'base64');
      if (raw.includes(0)) throw new PluginError('binary_file', 'That looks like a binary file, which Viora cannot read as text.', 415);
      const lines = raw.toString('utf8').split('\n');
      const start = input.start_line || 1, last = Math.min(lines.length, input.end_line || lines.length);
      if (start > last) throw bad(`${input.path} has ${lines.length} lines.`);
      let end = start, chars = lines[start - 1].length;
      while (end < last && chars + lines[end].length + 1 <= READ_CHARS) chars += lines[end++].length + 1;
      const cut = chars > READ_CHARS; // a single enormous line, such as minified code
      return {
        path: data.path, size: data.size ?? raw.length, truncated: cut || end < last, content: lines.slice(start - 1, end).join('\n').slice(0, READ_CHARS), url: data.html_url,
        start_line: start, end_line: end, total_lines: lines.length, ...(end < last ? { next_start_line: end + 1 } : {})
      };
    }
  },
  {
    id: 'find_files', title: 'Find files', risk: 'read', description: 'Find files anywhere in a repository by part of their path or name. Leave "query" empty to see the whole file tree. "truncated" says that more matches exist than were returned.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, query: text(200, 'Part of a file path or name'), ref: text(200, 'Branch, tag or commit; default branch if empty'), limit: limitProp(1000, 300) } },
    output: { type: 'object', properties: { total: { type: 'integer' }, returned: { type: 'integer' }, truncated: { type: 'boolean' }, incomplete: { type: 'boolean' }, paths: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } } },
    async execute(ctx, input) {
      const what = 'browse these files';
      const ref = input.ref || (await gh(ctx, repoPath(input), { what })).default_branch;
      const data = await gh(ctx, `${repoPath(input)}/git/trees/${encodeURIComponent(ref)}`, { query: { recursive: 1 }, what });
      const q = String(input.query || '').toLowerCase();
      const found = (data.tree || []).filter(e => e.type === 'blob' && e.path.toLowerCase().includes(q)).map(e => e.path);
      const limit = input.limit || 300;
      const paths = found.slice(0, limit);
      const truncated = found.length > paths.length || !!data.truncated;
      return {
        total: found.length, returned: paths.length, truncated, incomplete: truncated, paths,
        note: truncated ? `Viora returned ${paths.length} of ${found.length} matches${data.truncated ? ', and GitHub shortened the file tree itself' : ''}. Add more of the path to narrow the search.` : ''
      };
    }
  },
  {
    id: 'search_code', title: 'Search code', risk: 'read', description: 'Search the text of one repository\'s default branch for a word, name or phrase, to find which files to read. "truncated" says that more results exist than were returned.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'query'], properties: { ...repoProps, query: { type: 'string', minLength: 2, maxLength: 200 } } },
    output: { type: 'object', properties: { total: { type: 'integer' }, returned: { type: 'integer' }, truncated: { type: 'boolean' }, results: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, matches: { type: 'array', items: { type: 'string' } } } } }, note: { type: 'string' } } },
    async execute(ctx, input) {
      // Sent as one quoted phrase, so the text cannot add search qualifiers that reach outside this repository.
      const q = `"${input.query.replace(/["\\]/g, ' ')}" repo:${input.owner}/${input.repo}`;
      const data = await gh(ctx, '/search/code', { query: { q, per_page: 15 }, accept: 'application/vnd.github.text-match+json', what: 'search this code' });
      const results = (data.items || []).map(i => ({ path: i.path, matches: (i.text_matches || []).slice(0, 2).map(m => clip(m.fragment, 300)) }));
      const total = data.total_count ?? results.length;
      const truncated = total > results.length || data.incomplete_results === true;
      return {
        total, returned: results.length, truncated, results,
        note: truncated ? `Viora returned ${results.length} of ${total} matches. Search more specific words, or use find_files.` : ''
      };
    }
  },
  {
    id: 'list_commits', title: 'View commits', risk: 'read', description: 'List recent commits on a branch (or touching a path).',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, branch: text(200, 'Branch, tag or commit SHA'), path: text(300, 'Only commits that touched this path'), limit: limitProp(50, 15) } },
    output: { type: 'object', properties: { commits: { type: 'array', items: { type: 'object', properties: { sha: { type: 'string' }, message: { type: 'string' }, author: { type: 'string' }, date: { type: 'string' }, url: { type: 'string' } } } } } },
    async execute(ctx, input) {
      const data = await gh(ctx, `${repoPath(input)}/commits`, { query: { sha: input.branch, path: input.path ? decodeURIComponent(cleanPath(input.path)) : '', per_page: input.limit }, what: 'view commits' });
      return { commits: (Array.isArray(data) ? data : []).map(c => ({ sha: String(c.sha || '').slice(0, 7), message: clip(String(c.commit?.message || '').split('\n')[0], 200), author: c.author?.login || c.commit?.author?.name || '', date: c.commit?.author?.date || '', url: c.html_url })) };
    }
  },
  {
    id: 'list_issues', title: 'List issues', risk: 'read', description: 'List issues (not pull requests) in a repository.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, state: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' }, labels: text(200, 'Comma-separated label names'), limit: limitProp(50, 20) } },
    output: { type: 'object', properties: { issues: { type: 'array', items: issueOut } } },
    async execute(ctx, input) {
      const data = await gh(ctx, `${repoPath(input)}/issues`, { query: { state: input.state, labels: input.labels, per_page: Math.min(100, input.limit * 2) }, what: 'list issues' });
      return { issues: (Array.isArray(data) ? data : []).filter(i => !i.pull_request).slice(0, input.limit).map(i => issueSummary(i)) };
    }
  },
  {
    id: 'get_issue', title: 'Read an issue', risk: 'read', description: 'Read one issue, including its description and recent comments.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'number'], properties: { ...repoProps, number: { type: 'integer', minimum: 1 } } },
    output: { type: 'object', properties: { ...issueOut.properties, recent_comments: { type: 'array', items: { type: 'object', properties: { author: { type: 'string' }, body: { type: 'string' }, created_at: { type: 'string' } } } } } },
    async execute(ctx, input) {
      const issue = await gh(ctx, `${repoPath(input)}/issues/${input.number}`, { what: 'read this issue' });
      const comments = issue.comments ? await gh(ctx, `${repoPath(input)}/issues/${input.number}/comments`, { query: { per_page: 10 }, what: 'read comments' }) : [];
      return { ...issueSummary(issue, true), recent_comments: (Array.isArray(comments) ? comments : []).map(c => ({ author: c.user?.login || '', body: clip(c.body, 1500), created_at: c.created_at })) };
    }
  },
  {
    id: 'list_pull_requests', title: 'List pull requests', risk: 'read', description: 'List pull requests in a repository.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, state: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' }, limit: limitProp(50, 20) } },
    output: { type: 'object', properties: { pull_requests: { type: 'array', items: prOut } } },
    async execute(ctx, input) {
      const data = await gh(ctx, `${repoPath(input)}/pulls`, { query: { state: input.state, per_page: input.limit }, what: 'list pull requests' });
      return { pull_requests: (Array.isArray(data) ? data : []).map(p => prSummary(p)) };
    }
  },
  {
    id: 'get_pull_request', title: 'Read a pull request', risk: 'read', description: 'Read one pull request: description, status and size.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'number'], properties: { ...repoProps, number: { type: 'integer', minimum: 1 } } },
    output: prOut,
    async execute(ctx, input) { return prSummary(await gh(ctx, `${repoPath(input)}/pulls/${input.number}`, { what: 'read this pull request' }), true); }
  },
  {
    id: 'summarize_pull_request', title: 'Summarize a pull request', risk: 'read', description: 'Fetch a pull request with its changed files, diffs (shortened) and commit messages so it can be summarized.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'number'], properties: { ...repoProps, number: { type: 'integer', minimum: 1 } } },
    output: { type: 'object', properties: { ...prOut.properties, files: { type: 'array', items: { type: 'object', properties: { filename: { type: 'string' }, status: { type: 'string' }, additions: { type: 'integer' }, deletions: { type: 'integer' }, patch: { type: 'string' } } } }, files_shown: { type: 'integer' }, commit_messages: { type: 'array', items: { type: 'string' } } } },
    async execute(ctx, input) {
      const base = `${repoPath(input)}/pulls/${input.number}`;
      const pr = await gh(ctx, base, { what: 'read this pull request' });
      const files = await gh(ctx, `${base}/files`, { query: { per_page: 40 }, what: 'read the changed files' });
      const commits = await gh(ctx, `${base}/commits`, { query: { per_page: 30 }, what: 'read the commits' });
      let budget = 14000;
      const shown = (Array.isArray(files) ? files : []).slice(0, 40).map(f => { const patch = clip(f.patch || '', Math.min(1800, Math.max(0, budget))); budget -= patch.length; return { filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, patch }; });
      return { ...prSummary(pr, true), files: shown, files_shown: shown.length, commit_messages: (Array.isArray(commits) ? commits : []).map(c => clip(String(c.commit?.message || '').split('\n')[0], 160)) };
    }
  },
  {
    id: 'create_repository', title: 'Create a repository', risk: 'write', description: 'Create a new repository on the person\'s own GitHub account. It is private unless "private" is false.',
    input: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', pattern: REPO }, description: text(300), private: { type: 'boolean', default: true } } },
    output: { type: 'object', properties: { full_name: { type: 'string' }, private: { type: 'boolean' }, default_branch: { type: 'string' }, url: { type: 'string' } } },
    summarize: i => `Create ${i.private === false ? 'PUBLIC' : 'private'} repository “${i.name}” on your GitHub account`,
    async execute(ctx, input) {
      const r = await gh(ctx, '/user/repos', { method: 'POST', body: { name: input.name, description: input.description, private: input.private !== false, auto_init: true }, what: 'create repositories' });
      return { full_name: r.full_name, private: !!r.private, default_branch: r.default_branch, url: r.html_url };
    }
  },
  {
    id: 'commit_files', title: 'Commit code', risk: 'write',
    description: 'Write code: commit changes to a new or existing branch that is NOT the default branch, and open a pull request when "pr_title" is given. "files" is a list of {"path", "content"} for new or small files, or {"path", "edits":[{"find","replace"}]} to change part of an existing file (each "find" must be exact text that occurs once), or {"path", "delete":true} to remove a file.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'branch', 'message', 'files'], properties: { ...repoProps, branch: { type: 'string', pattern: BRANCH }, message: { type: 'string', minLength: 3, maxLength: 500 },
      files: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string', minLength: 1, maxLength: 300 }, content: { type: 'string', maxLength: MAX_CHANGE_CHARS }, delete: { type: 'boolean' },
        edits: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['find', 'replace'], properties: { find: { type: 'string', minLength: 1, maxLength: 20000 }, replace: { type: 'string', maxLength: 20000 } } } } } } },
      pr_title: { type: 'string', minLength: 3, maxLength: 200 }, pr_body: text(8000) } },
    output: { type: 'object', properties: { branch: { type: 'string' }, commit: { type: 'string' }, files_changed: { type: 'integer' }, url: { type: 'string' }, pull_request_url: { type: 'string' }, pull_request_error: { type: 'string' } } },
    check: i => checkFiles(i.files),
    summarize: i => `Commit to ${i.owner}/${i.repo} on branch ${i.branch}${i.pr_title ? ' and open a pull request' : ''}: ${i.files.map(f => f.delete ? `DELETE ${f.path}` : f.path).join(', ')}`,
    preview: i => `${i.message}\n${i.pr_title ? `\nPull request: ${i.pr_title}\n${i.pr_body || ''}\n` : ''}\n${previewFiles(i.files)}`,
    async execute(ctx, input) {
      checkFiles(input.files);
      const base = repoPath(input), what = 'write code here';
      const { default_branch: main } = await gh(ctx, base, { what });
      if (input.branch === main) throw bad(`Viora does not commit straight to ${main}. Use a new branch and open a pull request.`);
      const ref = input.branch.split('/').map(encodeURIComponent).join('/');
      let head = null;
      try { head = await gh(ctx, `${base}/git/ref/heads/${ref}`, { what }); } catch (error) { if (error.code !== 'not_found') throw error; }
      const from = head || await gh(ctx, `${base}/git/ref/heads/${main.split('/').map(encodeURIComponent).join('/')}`, { what });
      const parent = from.object.sha;
      const parentCommit = await gh(ctx, `${base}/git/commits/${parent}`, { what });
      const tree = [];
      for (const file of input.files) tree.push({ path: file.path, mode: '100644', type: 'blob', ...(file.delete ? { sha: null } : { content: await nextContent(ctx, input, file, parent) }) });
      const newTree = await gh(ctx, `${base}/git/trees`, { method: 'POST', body: { base_tree: parentCommit.tree.sha, tree }, what });
      const commit = await gh(ctx, `${base}/git/commits`, { method: 'POST', body: { message: input.message, tree: newTree.sha, parents: [parent] }, what });
      if (head) await gh(ctx, `${base}/git/refs/heads/${ref}`, { method: 'PATCH', body: { sha: commit.sha, force: false }, what });
      else await gh(ctx, `${base}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${input.branch}`, sha: commit.sha }, what });
      const out = { branch: input.branch, commit: String(commit.sha).slice(0, 7), files_changed: tree.length, url: commit.html_url };
      if (input.pr_title) {
        // The commit is already saved, so a pull request failure is reported beside it rather than as a failed commit.
        try { out.pull_request_url = (await gh(ctx, `${base}/pulls`, { method: 'POST', body: { title: input.pr_title, body: input.pr_body, head: input.branch, base: main }, what: 'open pull requests here' })).html_url; }
        catch (error) {
          // A follow-up commit to a branch that already has a pull request updates it; point at that one.
          const open = await gh(ctx, `${base}/pulls`, { query: { head: `${input.owner}:${input.branch}`, state: 'open' }, what: 'list pull requests' }).catch(() => null);
          if (open?.[0]?.html_url) out.pull_request_url = open[0].html_url;
          else out.pull_request_error = error.message;
        }
      }
      return out;
    }
  },
  {
    id: 'delete_branch', title: 'Delete a branch', risk: 'write', description: 'Delete a branch that is not the default branch.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'branch'], properties: { ...repoProps, branch: { type: 'string', pattern: BRANCH } } },
    output: { type: 'object', properties: { deleted: { type: 'string' } } },
    summarize: i => `Delete branch ${i.branch} in ${i.owner}/${i.repo}. Commits that are only on this branch will be lost.`,
    mustBeNamed: i => ({ name: i.branch }),
    async execute(ctx, input) {
      const what = 'delete this branch';
      const { default_branch: main } = await gh(ctx, repoPath(input), { what });
      if (input.branch === main) throw bad(`${main} is the default branch, so Viora will not delete it.`);
      await gh(ctx, `${repoPath(input)}/git/refs/heads/${input.branch.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', what });
      return { deleted: input.branch };
    }
  },
  {
    id: 'close_issue', title: 'Close an issue or pull request', risk: 'write', description: 'Close an issue or pull request. It can be reopened later.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'number'], properties: { ...repoProps, number: { type: 'integer', minimum: 1 } } },
    output: { type: 'object', properties: { number: { type: 'integer' }, state: { type: 'string' }, url: { type: 'string' } } },
    summarize: i => `Close #${i.number} in ${i.owner}/${i.repo}`,
    async execute(ctx, input) {
      const r = await gh(ctx, `${repoPath(input)}/issues/${input.number}`, { method: 'PATCH', body: { state: 'closed' }, what: 'close this' });
      return { number: r.number, state: r.state, url: r.html_url };
    }
  },
  {
    id: 'delete_repository', title: 'Delete a repository', risk: 'write', description: 'Permanently delete a whole repository. The person must type its full name to approve.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: repoProps },
    output: { type: 'object', properties: { deleted: { type: 'string' } } },
    summarize: i => `PERMANENTLY DELETE the repository ${i.owner}/${i.repo}, including its code, issues and pull requests`,
    requireText: i => `${i.owner}/${i.repo}`,
    mustBeNamed: i => ({ name: i.repo, full: `${i.owner}/${i.repo}` }),
    // Checked before the person is asked to approve, so they are never asked to approve a repository that is not there.
    async precheck(ctx, input) {
      try { await gh(ctx, repoPath(input), { what: 'view this repository' }); }
      catch (error) {
        if (error.code !== 'not_found') throw error;
        const { repositories } = await actions.find(a => a.id === 'list_repositories').execute(ctx, { limit: 100 });
        const same = repositories.filter(r => r.full_name.split('/')[1].toLowerCase() === input.repo.toLowerCase()).map(r => r.full_name);
        throw new PluginError('not_found', `There is no repository ${input.owner}/${input.repo} shared with Viora.${same.length ? ` Did you mean ${same.join(' or ')}?` : ''} Nothing was deleted.`, 404);
      }
    },
    async execute(ctx, input) {
      await gh(ctx, repoPath(input), { method: 'DELETE', what: 'delete this repository' });
      return { deleted: `${input.owner}/${input.repo}` };
    }
  },
  {
    id: 'create_issue', title: 'Create an issue', risk: 'write', description: 'Open a new issue in a repository.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'title'], properties: { ...repoProps, title: { type: 'string', minLength: 3, maxLength: 200 }, body: text(8000), labels: { type: 'array', maxItems: 10, items: text(50) } } },
    output: { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' }, url: { type: 'string' } } },
    summarize: i => `Create issue “${clip(i.title, 100)}” in ${i.owner}/${i.repo}`,
    async execute(ctx, input) {
      const created = await gh(ctx, `${repoPath(input)}/issues`, { method: 'POST', body: { title: input.title, body: input.body, labels: input.labels }, what: 'create issues here' });
      return { number: created.number, title: created.title, url: created.html_url };
    }
  },
  {
    id: 'comment_on_issue', title: 'Comment on an issue or pull request', risk: 'write', description: 'Add a comment to an issue or pull request.',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'number', 'body'], properties: { ...repoProps, number: { type: 'integer', minimum: 1 }, body: { type: 'string', minLength: 1, maxLength: 8000 } } },
    output: { type: 'object', properties: { url: { type: 'string' }, number: { type: 'integer' } } },
    summarize: i => `Comment on #${i.number} in ${i.owner}/${i.repo}: “${clip(i.body, 140)}”`,
    async execute(ctx, input) {
      const c = await gh(ctx, `${repoPath(input)}/issues/${input.number}/comments`, { method: 'POST', body: { body: input.body }, what: 'comment here' });
      return { url: c.html_url, number: input.number };
    }
  },
  {
    id: 'create_pull_request', title: 'Open a pull request', risk: 'write', description: 'Open a pull request from an existing branch. The branch must already exist on GitHub (commit_files can create it).',
    input: { type: 'object', additionalProperties: false, required: [...repoRequired, 'title', 'head', 'base'], properties: { ...repoProps, title: { type: 'string', minLength: 3, maxLength: 200 }, head: text(200, 'Branch with the changes (or owner:branch)'), base: text(200, 'Branch to merge into'), body: text(8000), draft: { type: 'boolean' } } },
    output: { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' }, url: { type: 'string' }, draft: { type: 'boolean' } } },
    summarize: i => `Open ${i.draft ? 'draft ' : ''}pull request “${clip(i.title, 100)}” in ${i.owner}/${i.repo}: ${i.head} → ${i.base}`,
    async execute(ctx, input) {
      const pr = await gh(ctx, `${repoPath(input)}/pulls`, { method: 'POST', body: { title: input.title, head: input.head, base: input.base, body: input.body, draft: input.draft }, what: 'open pull requests here' });
      return { number: pr.number, title: pr.title, url: pr.html_url, draft: !!pr.draft };
    }
  },
  {
    id: 'repository_overview', title: 'Map a repository', risk: 'read',
    description: 'Summarize a repository: file and folder counts, main languages, busiest folders, build/manifest files and test files. Skips node_modules, build output and binary files. Use this before planning a change.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, ref: text(200, 'Branch, tag or commit; default branch if empty') } },
    output: {
      type: 'object', properties: {
        ref: { type: 'string' }, files: { type: 'integer' }, folder_count: { type: 'integer' }, scanned: { type: 'integer' },
        ignored: { type: 'integer' }, binary: { type: 'integer' }, test_files: { type: 'integer' }, truncated: { type: 'boolean' },
        languages: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, files: { type: 'integer' }, share: { type: 'number' } } } },
        directories: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, files: { type: 'integer' } } } },
        manifests: { type: 'array', items: { type: 'string' } }, note: { type: 'string' }
      }
    },
    async execute(ctx, input) {
      const meta = await gh(ctx, repoPath(input), { what: 'view this repository' });
      const ref = input.ref || meta.default_branch;
      const data = await gh(ctx, `${repoPath(input)}/git/trees/${encodeURIComponent(ref)}`, { query: { recursive: 1 }, what: 'map these files' });
      const summary = summarizeTree(data?.tree);
      const truncated = !!data?.truncated || summary.truncated;
      return {
        ref, ...summary, truncated,
        note: `Counts come from the file tree only; no file contents were read.${truncated ? ' GitHub shortened very large trees, so these counts are a minimum.' : ''} Folder names such as node_modules, dist, build and vendor were skipped.`
      };
    }
  },
  {
    id: 'read_files', title: 'Read several files', risk: 'read',
    description: 'Read up to 5 text files in one call, each capped by "max_chars" (default 3000). Use it to see a feature end to end. A missing or unreadable file is listed in "errors" and the other files are still returned.',
    input: {
      type: 'object', additionalProperties: false, required: [...repoRequired, 'paths'], properties: {
        ...repoProps, ref: text(200, 'Branch, tag or commit; default branch if empty'),
        paths: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 300 } },
        max_chars: { type: 'integer', minimum: 200, maximum: 8000, default: 3000 }
      }
    },
    output: {
      type: 'object', properties: {
        ref: { type: 'string' },
        files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, total_lines: { type: 'integer' }, content: { type: 'string' }, truncated: { type: 'boolean' }, url: { type: 'string' } } } },
        errors: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, code: { type: 'string' }, message: { type: 'string' } } } },
        note: { type: 'string' }
      }
    },
    async execute(ctx, input) {
      const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(p => String(p || '').trim()).filter(Boolean))];
      if (!paths.length) throw bad('Give at least one file path.');
      if (paths.length > 5) throw bad('Read at most 5 files in one call.');
      const max = input.max_chars || 3000;
      const files = [], errors = [];
      for (const path of paths) {
        try {
          const data = await gh(ctx, `${repoPath(input)}/contents/${cleanPath(path)}`, { query: { ref: input.ref }, what: 'read these files' });
          if (Array.isArray(data)) throw new PluginError('is_directory', `${path} is a folder. Use find_files or list_files.`, 400);
          if ((data.size || 0) > 1024 * 1024) throw new PluginError('file_too_large', `${path} is larger than 1 MB, so Viora will not read it.`, 413);
          if (data.type !== 'file' || data.encoding !== 'base64') throw new PluginError('unsupported_file', `${path} is not a regular text file.`, 400);
          const raw = Buffer.from(String(data.content || ''), 'base64');
          if (raw.includes(0)) throw new PluginError('binary_file', `${path} looks like a binary file.`, 415);
          const body = raw.toString('utf8');
          files.push({ path: data.path || path, total_lines: body.split('\n').length, content: body.slice(0, max), truncated: body.length > max, url: data.html_url || '' });
        } catch (error) {
          if (!(error instanceof PluginError)) throw error;
          errors.push({ path, code: error.code, message: error.message });
        }
      }
      return {
        ref: input.ref || '', files, errors,
        note: errors.length ? `${errors.length} of ${paths.length} files could not be read; "errors" says why. Do not describe a file you did not receive.` : ''
      };
    }
  },
  {
    id: 'diff_analysis', title: 'Analyze a diff or pull request', risk: 'read',
    description: 'Compare a branch with its base (or read a pull request) and return real totals, per-status counts, the riskiest paths (auth, secrets, data, dependencies, billing, deployment) and shortened patches. Use it before you say a change is safe.',
    input: { type: 'object', additionalProperties: false, required: repoRequired, properties: { ...repoProps, number: { type: 'integer', minimum: 1, description: 'Pull request number (instead of base/head)' }, base: text(200, 'Branch or commit to compare from'), head: text(200, 'Branch or commit to compare to'), max_files: limitProp(100, 40) } },
    output: {
      type: 'object', properties: {
        kind: { type: 'string' }, title: { type: 'string' }, state: { type: 'string' }, merged: { type: 'boolean' }, draft: { type: 'boolean' },
        base: { type: 'string' }, head: { type: 'string' }, ahead_by: { type: 'integer' }, behind_by: { type: 'integer' }, total_commits: { type: 'integer' },
        additions: { type: 'integer' }, deletions: { type: 'integer' }, changed_files: { type: 'integer' }, files_fetched: { type: 'integer' }, binary_files: { type: 'integer' },
        by_status: { type: 'object' }, risky: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, changes: { type: 'integer' }, reasons: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, why: { type: 'string' } } } } } } },
        truncated: { type: 'boolean' },
        files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, previous_path: { type: 'string' }, status: { type: 'string' }, additions: { type: 'integer' }, deletions: { type: 'integer' }, patch: { type: 'string' } } } },
        url: { type: 'string' }, note: { type: 'string' }
      }
    },
    async execute(ctx, input) {
      const base = repoPath(input);
      if (input.number) {
        const what = 'read this pull request';
        const pr = await gh(ctx, `${base}/pulls/${input.number}`, { what });
        const files = [];
        for (let page = 1; page <= 2; page++) {
          const batch = await gh(ctx, `${base}/pulls/${input.number}/files`, { query: { per_page: 100, page }, what: 'read the changed files' });
          if (!Array.isArray(batch) || !batch.length) break;
          files.push(...batch);
          if (batch.length < 100) break;
        }
        const summary = diffSummary(files, { maxFiles: input.max_files });
        /* This endpoint is read in pages. `changed_files` is GitHub's real total; `files_fetched` is what was read, so the
           model can say "60 of 240 files read" instead of treating the slice as the whole change. */
        const total = Number.isFinite(pr.changed_files) ? pr.changed_files : summary.changed_files;
        const allRead = files.length >= total;
        return {
          kind: 'pull_request', title: clip(pr.title, 200), state: pr.state || '', merged: !!pr.merged, draft: !!pr.draft,
          base: pr.base?.ref || '', head: pr.head?.label || pr.head?.ref || '', ahead_by: 0, behind_by: 0, total_commits: pr.commits ?? 0,
          ...summary, changed_files: total, files_fetched: files.length,
          additions: Number.isFinite(pr.additions) ? pr.additions : summary.additions, deletions: Number.isFinite(pr.deletions) ? pr.deletions : summary.deletions,
          url: pr.html_url || '',
          note: 'Read from GitHub\'s pull request file list.'
            + (allRead ? '' : ` The file list covers ${files.length} of ${total} changed files; the risk scan and status counts use those ${files.length} files only.`)
            + (allRead && summary.truncated ? ' Only the first files are listed; the risk scan uses every file that was read.' : '')
        };
      }
      if (!input.base || !input.head) throw bad('Give a pull request number, or both "base" and "head".');
      const enc = value => String(value).split('/').map(encodeURIComponent).join('/');
      const data = await gh(ctx, `${base}/compare/${enc(input.base)}...${enc(input.head)}`, { what: 'compare these branches' });
      const summary = diffSummary(data?.files, { maxFiles: input.max_files });
      return {
        kind: 'compare', title: '', state: data?.status || '', merged: false, draft: false,
        base: input.base, head: input.head, ahead_by: data?.ahead_by ?? 0, behind_by: data?.behind_by ?? 0, total_commits: data?.total_commits ?? 0,
        ...summary, files_fetched: Array.isArray(data?.files) ? data.files.length : 0, url: data?.html_url || '',
        note: `Compared ${input.base} with ${input.head}.${summary.truncated ? ' Only the first files are listed; the risk scan uses every file that was read.' : ''}${Array.isArray(data?.files) && data.files.length >= 300 ? ' GitHub caps this comparison at 300 files, so a bigger change is not fully covered.' : ''} A shortened patch is not the whole change.`
      };
    }
  },
  {
    id: 'trace_project', title: 'Trace a bug through the project', risk: 'read',
    description: 'From a bug report or a visible label, find the files at each layer (UI, client handler, backend route, service, storage, tests) so the whole feature can be read before a fix. It reports which layers it could not find instead of guessing.',
    input: {
      type: 'object', additionalProperties: false, required: [...repoRequired, 'report'], properties: {
        ...repoProps, report: { type: 'string', minLength: 3, maxLength: 2000, description: 'The bug, symptom or visible text to trace' },
        queries: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 2, maxLength: 200 }, description: 'Optional search phrases; Viora picks them from the report when empty' },
        ref: text(200, 'Branch, tag or commit; default branch if empty')
      }
    },
    output: {
      type: 'object', properties: {
        ref: { type: 'string' },
        queries_used: { type: 'array', items: { type: 'string' } },
        searches: { type: 'array', items: { type: 'object', properties: { query: { type: 'string' }, total: { type: 'integer' }, returned: { type: 'integer' }, error: { type: 'string' } } } },
        stages: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' }, found: { type: 'boolean' }, files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, fragments: { type: 'array', items: { type: 'string' } } } } } } } },
        missing: { type: 'array', items: { type: 'string' } },
        files_considered: { type: 'integer' }, truncated: { type: 'boolean' }, note: { type: 'string' }
      }
    },
    async execute(ctx, input) {
      const queries = (Array.isArray(input.queries) && input.queries.length ? input.queries.map(String) : buildTraceQueries(input.report))
        .map(q => q.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 3);
      if (!queries.length) throw bad('Give the bug report, or one or two words to search for.');
      const searches = [], matches = [];
      for (const query of queries) {
        try {
          const data = await gh(ctx, '/search/code', { query: { q: `"${query.replace(/["\\]/g, ' ')}" repo:${input.owner}/${input.repo}`, per_page: 10 }, accept: 'application/vnd.github.text-match+json', what: 'search this code' });
          const items = Array.isArray(data?.items) ? data.items : [];
          searches.push({ query, total: data?.total_count ?? items.length, returned: items.length, error: '' });
          for (const item of items) matches.push({ path: item.path, fragments: (item.text_matches || []).slice(0, 2).map(m => clip(m.fragment, 200)) });
        } catch (error) {
          if (!(error instanceof PluginError)) throw error;
          searches.push({ query, total: 0, returned: 0, error: error.message });
        }
      }
      const traced = traceStages(matches);
      const failed = searches.filter(s => s.error).length;
      const truncated = searches.some(s => s.total > s.returned);
      const note = failed === searches.length
        ? 'Every code search failed, so no layer was traced. This is a search failure, not proof that the feature is missing.'
        : !matches.length
          ? 'The searches ran and found no matching file. Try a visible label or an exact error message from the report.'
          : `Layer names come from file paths and are hints, not proof. Read the files before changing anything.${truncated ? ' Some searches matched more files than were returned.' : ''}${failed ? ` ${failed} of ${searches.length} searches failed.` : ''}`;
      return { ref: input.ref || '', queries_used: queries, searches, stages: traced.stages, missing: traced.missing, files_considered: new Set(matches.map(m => m.path)).size, truncated, note };
    }
  }
];

/** How to do good work with these actions. Added to the chat prompt only when GitHub is in play. */
const GUIDE = `How to work with GitHub well:
- Know the repository first. If the person gave no owner, call list_repositories and use the matching full name. Never guess an owner, path or branch.
- For a repository you have not read yet, call repository_overview: it gives the file counts, main languages, busy folders, manifests and test files without reading file contents. Do not list every folder by hand.
- When the person reports a bug or names a visible label, call trace_project first. It searches the code and groups matches into UI, client handler, backend route, service, storage and tests. Read the files it returns, and say which layers it could not find.
- Locate before reading: search_code for a name or visible text, find_files for a file name. If search finds nothing, try find_files; search covers only the default branch. Check "truncated" before saying there are no other matches.
- Read before editing. Read every part of a file you will change (follow next_start_line, or use start_line/end_line). To see a feature end to end, read_files reads up to 5 files at once. To continue work on a branch, pass it as "ref".
- Edit with small "edits": copy "find" exactly from what you read, including indentation, with just enough lines to occur once. Use "content" only for new or small files. Never replace code with "..." or "rest unchanged".
- Make the smallest change that does what was asked, in the style of the surrounding code. Check other places that use what you changed.
- One commit_files call per change, with all its files. Branch names like fix/login-button or feat/dark-mode. The message says what changed in one line.
- Always give "pr_title" and "pr_body" for a new branch. The body says what changed, why, and how to check it. For follow-up changes, commit to the same branch so the pull request updates.
- Before you say a change is safe or ready, call diff_analysis on the branch or pull request. Report its real totals and the risky paths it lists. Say plainly that a shortened patch, a binary file or an unread file was not reviewed.
- You cannot run code or tests, and cannot merge. Say the change is untested and that the person reviews and merges it.
- If an edit does not match, read the file again and retry with the exact text.
- To review a pull request, use summarize_pull_request or diff_analysis, then point out real problems with the file name; say if a diff was shortened.`;

/** Models often write "owner/repo" in one field; accept it, then validation applies as usual. */
export function prepareInput(input) {
  const out = { ...(input || {}) };
  if (typeof out.repo === 'string' && out.repo.includes('/')) { const [o, r] = out.repo.split('/'); if (!out.owner) out.owner = o; out.repo = r; }
  if (typeof out.repository === 'string' && out.repository.includes('/') && !out.repo) { const [o, r] = out.repository.split('/'); out.owner ||= o; out.repo = r; delete out.repository; }
  if (typeof out.number === 'string' && /^#?\d+$/.test(out.number)) out.number = Number(out.number.replace('#', ''));
  return out;
}

async function tokenRequest(env, fetchImpl, params, now = Date.now) {
  const { web } = urls(env), c = creds(env);
  let response;
  try {
    response = await fetchImpl(`${web}/login/oauth/access_token`, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Viora-Plugins/1.0' }, body: JSON.stringify({ client_id: c.id, client_secret: c.secret, ...params }) });
  } catch { throw new PluginError('network_error', 'Could not reach GitHub to complete authorization.', 502); }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.error || !data.access_token) {
    const code = data?.error;
    const refreshFailed = code === 'bad_refresh_token' || code === 'bad_verification_code' || code === 'incorrect_client_credentials';
    throw new PluginError(code === 'bad_refresh_token' ? 'reauthorization_required' : code === 'incorrect_client_credentials' ? 'plugin_misconfigured' : 'authorization_failed', code === 'bad_refresh_token' ? 'The GitHub authorization expired. Reconnect GitHub.' : code === 'incorrect_client_credentials' ? 'The GitHub app credentials on the server are wrong.' : 'GitHub did not approve the authorization. Try connecting again.', refreshFailed ? 401 : 502);
  }
  const at = now();
  return { accessToken: data.access_token, refreshToken: data.refresh_token || '', expiresAt: data.expires_in ? at + data.expires_in * 1000 : 0, refreshExpiresAt: data.refresh_token_expires_in ? at + data.refresh_token_expires_in * 1000 : 0 };
}

export default {
  id: 'github', name: 'GitHub', version: '1.0.0', icon: 'github', category: 'developer', availability: 'available', homepage: 'https://github.com',
  description: 'Browse repositories, read code and pull requests, commit code to branches, and create issues and pull requests, only in the repositories you choose.',
  longDescription: 'Viora connects through a GitHub App. You choose which repositories to share when you install it, and you can change that at any time in GitHub. Viora never gets access to anything you did not share, asks for your confirmation before anything is created, committed, commented, closed or deleted.',
  auth: { type: 'oauth2', provider: 'github-app' },
  keywords: /\b(?:github|repo|repos|repositor(?:y|ies)|pull requests?|prs?|commits?|(?:open|closed|my|list|new|create(?: an?)?|file an?) issues?|issue #?\d+)\b|\breadme\b.*\b[\w-]+\/[\w.-]+/i,
  permissions, actions, prepareInput, guide: GUIDE,
  oauth: {
    configured: env => { const c = creds(env); return !!(c.id && c.secret); },
    authorizeUrl({ env, state, redirectUri }) {
      const { web } = urls(env);
      return `${web}/login/oauth/authorize?${new URLSearchParams({ client_id: creds(env).id, redirect_uri: redirectUri, state })}`;
    },
    async exchange({ env, fetchImpl, code, redirectUri, now }) {
      const credentials = await tokenRequest(env, fetchImpl, { code, redirect_uri: redirectUri }, now);
      const { api } = urls(env);
      const response = await fetchImpl(`${api}/user`, { signal: AbortSignal.timeout(15000), headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${credentials.accessToken}`, 'User-Agent': 'Viora-Plugins/1.0' } }).catch(() => null);
      const profile = response?.ok ? await response.json().catch(() => null) : null;
      if (!profile?.login) throw new PluginError('authorization_failed', 'GitHub approved the sign-in but Viora could not read the account name.', 502);
      return { credentials, account: { login: profile.login, id: profile.id, url: profile.html_url } };
    },
    refresh: ({ env, fetchImpl, credentials, now }) => tokenRequest(env, fetchImpl, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken }, now),
    async revoke({ env, fetchImpl, credentials }) {
      const { api } = urls(env), c = creds(env);
      const response = await fetchImpl(`${api}/applications/${encodeURIComponent(c.id)}/grant`, { method: 'DELETE', signal: AbortSignal.timeout(15000), headers: { Accept: 'application/vnd.github+json', Authorization: 'Basic ' + Buffer.from(`${c.id}:${c.secret}`).toString('base64'), 'Content-Type': 'application/json', 'User-Agent': 'Viora-Plugins/1.0' }, body: JSON.stringify({ access_token: credentials.accessToken }) }).catch(() => null);
      return !!response && (response.status === 204 || response.status === 404);
    }
  },
  /** Connection details shown to the person (never a token). */
  async status(ctx) {
    const { web } = urls(ctx.env), c = creds(ctx.env);
    const data = await gh(ctx, '/user/installations', { query: { per_page: 30 }, what: 'list installations' });
    return {
      installations: (data?.installations || []).map(i => ({ id: i.id, account: i.account?.login || '', repository_selection: i.repository_selection, manage_url: i.html_url || `${web}/settings/installations/${i.id}` })),
      install_url: c.slug ? `${web}/apps/${c.slug}/installations/new` : ''
    };
  },
  async health({ env, fetchImpl }) {
    const { api } = urls(env), c = creds(env), checks = [];
    checks.push({ name: 'Client ID and secret set', ok: !!(c.id && c.secret), detail: c.id && c.secret ? '' : 'Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET.' });
    checks.push({ name: 'App slug set (install link)', ok: !!c.slug, detail: c.slug ? '' : 'Set GITHUB_APP_SLUG so people can choose repositories.' });
    try { const r = await fetchImpl(`${api}/zen`, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Viora-Plugins/1.0' } }); checks.push({ name: 'GitHub API reachable', ok: r.ok, detail: r.ok ? '' : `HTTP ${r.status}` }); }
    catch { checks.push({ name: 'GitHub API reachable', ok: false, detail: 'The server could not reach GitHub.' }); }
    if (c.id && c.secret) {
      try {
        const r = await fetchImpl(`${api}/applications/${encodeURIComponent(c.id)}/token`, { method: 'POST', signal: AbortSignal.timeout(8000), headers: { Accept: 'application/vnd.github+json', Authorization: 'Basic ' + Buffer.from(`${c.id}:${c.secret}`).toString('base64'), 'Content-Type': 'application/json', 'User-Agent': 'Viora-Plugins/1.0' }, body: JSON.stringify({ access_token: 'viora-health-check' }) });
        const valid = r.status === 404 || r.status === 422 || r.status === 200;
        checks.push({ name: 'Client credentials accepted by GitHub', ok: valid, detail: valid ? '' : r.status === 401 || r.status === 403 ? 'GitHub rejected the client ID/secret.' : `HTTP ${r.status}` });
      } catch { checks.push({ name: 'Client credentials accepted by GitHub', ok: false, detail: 'Could not check.' }); }
    }
    return { ok: checks.every(x => x.ok), checks };
  }
};
