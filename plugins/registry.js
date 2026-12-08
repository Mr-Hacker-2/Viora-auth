/* The universal plugin contract. A plugin is one module exporting a definition object:
   { id, name, description, version, icon, category, availability: 'available' | 'planned',
     auth: { type: 'oauth2' | 'api_key' | 'none' | 'mcp', ... }, permissions: [{ id, label, description, access: 'read' | 'write' }],
     keywords?: RegExp (cheap check for "might this message need this plugin"),
     actions: [{ id, title, description, risk: 'read' | 'write', input: <schema>, output: <schema>, summarize?(input), execute(ctx, input) }],
     oauth?: { authorizeUrl, exchange, refresh, revoke }, health?, status? }
   The chat interface never mentions a specific plugin: it only reads these definitions. Adding or removing a plugin is adding or
   removing one module from plugins/catalog/ (or switching it off in /admin/plugins); nothing else changes. */
export const CATEGORIES = [
  { id: 'developer', name: 'Developer tools' },
  { id: 'storage', name: 'Files and storage' },
  { id: 'productivity', name: 'Productivity' },
  { id: 'communication', name: 'Communication' },
  { id: 'custom', name: 'Custom and MCP' }
];
const ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

export function validateDefinition(def) {
  const problems = [];
  const need = (cond, text) => { if (!cond) problems.push(text); };
  need(def && typeof def === 'object', 'definition must be an object');
  if (problems.length) return problems;
  need(ID_RE.test(def.id || ''), 'id must be lowercase letters, digits and dashes');
  need(typeof def.name === 'string' && def.name.length >= 2 && def.name.length <= 60, 'name is required (2-60 characters)');
  need(typeof def.description === 'string' && def.description.length >= 10 && def.description.length <= 600, 'description is required (10-600 characters)');
  need(SEMVER.test(def.version || ''), 'version must look like 1.2.3');
  need(typeof def.icon === 'string' && def.icon.length >= 1 && def.icon.length <= 40, 'icon is required');
  need(typeof def.category === 'string' && def.category, 'category is required');
  need(['available', 'planned'].includes(def.availability || 'available'), 'availability must be available or planned');
  need(['oauth2', 'api_key', 'none', 'mcp'].includes(def.auth?.type), 'auth.type must be oauth2, api_key, none or mcp');
  need(Array.isArray(def.permissions), 'permissions must be a list');
  need(Array.isArray(def.actions), 'actions must be a list');
  const seen = new Set();
  for (const action of def.actions || []) {
    need(ID_RE.test((action?.id || '').replace(/_/g, '-')), `action id "${action?.id}" is invalid`);
    need(!seen.has(action?.id), `duplicate action id "${action?.id}"`); seen.add(action?.id);
    need(['read', 'write'].includes(action?.risk), `action ${action?.id} needs risk "read" or "write"`);
    need(action?.input && action.input.type === 'object', `action ${action?.id} needs an input schema`);
    need(action?.output, `action ${action?.id} needs an output schema`);
    if ((def.availability || 'available') === 'available') need(typeof action?.execute === 'function', `action ${action?.id} needs an execute handler`);
  }
  if (def.auth?.type === 'oauth2' && (def.availability || 'available') === 'available') need(def.oauth && typeof def.oauth.authorizeUrl === 'function' && typeof def.oauth.exchange === 'function', 'oauth2 plugins need oauth.authorizeUrl and oauth.exchange');
  return problems;
}

/** What may be shown to a browser: everything except handlers, credentials and server-only hooks. */
export function publicDefinition(def, extra = {}) {
  return {
    id: def.id, name: def.name, description: def.description, longDescription: def.longDescription || '', version: def.version, icon: def.icon,
    category: def.category, availability: def.availability || 'available', authType: def.auth.type, homepage: def.homepage || '',
    permissions: def.permissions.map(p => ({ id: p.id, label: p.label, description: p.description, access: p.access })),
    actions: def.actions.map(a => ({ id: a.id, title: a.title, description: a.description, risk: a.risk, input: a.input, output: a.output })),
    ...extra
  };
}

/** Roadmap integrations: they appear in the marketplace as "coming soon" and cannot be connected or run until a module exists. */
const planned = (id, name, icon, category, description, auth, permissions, actions) => ({
  id, name, icon, category, version: '0.0.0', availability: 'planned', description, auth: { type: auth }, homepage: '',
  permissions, actions: actions.map(([aid, title, risk]) => ({ id: aid, title, description: title, risk, input: { type: 'object', properties: {} }, output: { type: 'object', properties: {} } }))
});
export const PLANNED = [
  planned('google-drive', 'Google Drive', 'drive', 'storage', 'Find, read and summarize files in your Google Drive.', 'oauth2', [{ id: 'drive.readonly', label: 'View files', description: 'Read the files you choose.', access: 'read' }], [['search_files', 'Search files', 'read'], ['read_file', 'Read a file', 'read']]),
  planned('google-calendar', 'Google Calendar', 'calendar', 'productivity', 'See your schedule and create events from a chat.', 'oauth2', [{ id: 'calendar.events', label: 'Manage events', description: 'View and create calendar events.', access: 'write' }], [['list_events', 'List events', 'read'], ['create_event', 'Create an event', 'write']]),
  planned('slack', 'Slack', 'slack', 'communication', 'Read channel history and post messages to the channels you allow.', 'oauth2', [{ id: 'channels.read', label: 'Read channels', description: 'Read messages in channels Viora is added to.', access: 'read' }, { id: 'chat.write', label: 'Post messages', description: 'Post to channels you allow.', access: 'write' }], [['read_channel', 'Read a channel', 'read'], ['post_message', 'Post a message', 'write']]),
  planned('discord', 'Discord', 'discord', 'communication', 'Read and post in the Discord servers where you add Viora.', 'oauth2', [{ id: 'messages.read', label: 'Read messages', description: 'Read messages in servers you add Viora to.', access: 'read' }], [['read_channel', 'Read a channel', 'read'], ['post_message', 'Post a message', 'write']]),
  planned('notion', 'Notion', 'notion', 'productivity', 'Search and read the Notion pages you share with Viora.', 'oauth2', [{ id: 'pages.read', label: 'Read pages', description: 'Read pages you share.', access: 'read' }], [['search_pages', 'Search pages', 'read'], ['read_page', 'Read a page', 'read']]),
  planned('custom-api', 'Custom API', 'api', 'custom', 'Connect your own REST API with an API key (architecture ready, enabled per deployment).', 'api_key', [{ id: 'api.call', label: 'Call your API', description: 'Make the requests an administrator defines.', access: 'write' }], [['call_endpoint', 'Call an endpoint', 'write']]),
  planned('mcp', 'MCP server', 'mcp', 'custom', 'Use tools from a Model Context Protocol server (future-compatible).', 'mcp', [{ id: 'mcp.tools', label: 'Use MCP tools', description: 'Run the tools a server exposes.', access: 'write' }], [['call_tool', 'Call a tool', 'write']])
];
