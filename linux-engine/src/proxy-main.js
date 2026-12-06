import { loadConfig } from './config.js';
import { createProxy } from './proxy.js';

/** The allowlist proxy as its own service, run as the dedicated "vioraproxy" user. Only this user may open outbound connections. */
const config = loadConfig();
createProxy({ allow: config.proxy.allow, log: (...a) => console.info('proxy', ...a) })
  .listen(config.proxy.port, '127.0.0.1', () => console.info(`Viora engine proxy on 127.0.0.1:${config.proxy.port}, allowing: ${config.proxy.allow.join(', ')}`));
