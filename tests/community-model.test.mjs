import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/* server.js starts a server on import, so the one function is lifted out of its source and given stand-ins. */
const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const start = source.indexOf('async function communityModel(');
const code = source.slice(start, source.indexOf('/* Chat media is private', start));

test('community AI sends a real message list to Viora Flash', async () => {
  const sent = [];
  const fetch = async (url, options) => { sent.push({ auth: options.headers.Authorization, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ choices: [{ message: { content: '<think>hm</think>Hello' } }] }) }; };
  const model = new Function('process', 'fetch', 'NV', 'ASSIST', code + 'return communityModel;')(
    { env: { NVIDIA_FLASH_KEY: 'flash-key', NVIDIA_API_KEY: 'shared' } }, fetch, 'https://nv.test', { flash: { t: 0.6, sys: 'FLASH PERSONA', chain: ['flash-model'] } });
  const messages = [{ role: 'system', content: 'Group chat rules' }, { role: 'user', content: 'Hi' }];

  assert.equal(await model({ messages, maxTokens: 123, persona: true }), 'Hello');
  assert.equal(sent[0].auth, 'Bearer flash-key');
  assert.equal(sent[0].body.model, 'flash-model');
  assert.equal(sent[0].body.max_tokens, 123);
  assert.equal(sent[0].body.messages[0].content, 'FLASH PERSONA\n\nGroup chat rules');
  assert.equal(sent[0].body.messages.length, 2);

  await model({ messages });
  assert.deepEqual(sent[1].body.messages, messages);
});
