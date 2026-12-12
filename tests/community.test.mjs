import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommunityService, parseReminder } from '../community.js';

function harness({ ai = true, generate: generateFn = null } = {}) {
  const jsonStore = new Map();
  const objects = new Map();
  const notifications = [];
  const users = [
    { email: 'alice@example.com', name: 'Alice Stone', picture: '' },
    { email: 'bob@example.com', name: 'Bob Reed', picture: '' },
    { email: 'carol@example.com', name: 'Carol Diaz', picture: '' },
    { email: 'dave@example.com', name: 'Dave Kim', picture: '' }
  ];
  const tokens = { alice_token: 'alice@example.com', bob_token: 'bob@example.com', carol_token: 'carol@example.com', dave_token: 'dave@example.com' };
  const res = () => ({ code: 0, body: null, chunks: [], writeHead(code) { this.code = code; }, write(chunk) { this.chunks.push(String(chunk)); }, end(body) { if (body) this.body = String(body); }, on() {}, once() {} });
  const deps = {
    b2Ready: () => true,
    getJson: async key => jsonStore.has(key) ? structuredClone(jsonStore.get(key)) : null,
    putJson: async (key, value) => jsonStore.set(key, structuredClone(value)),
    getObject: async key => objects.has(key) ? { arrayBuffer: async () => Buffer.from(objects.get(key)) } : null,
    putObject: async (key, bytes) => objects.set(key, Buffer.from(bytes)),
    listUsers: async () => structuredClone(users),
    getUser: async email => {
      const user = users.find(u => u.email === email);
      return user ? { ...user } : null;
    },
    userOf: async req => {
      const email = tokens[(req.headers.authorization || '').replace(/^Bearer /, '')];
      return email ? { email, name: users.find(u => u.email === email).name } : null;
    },
    json: (r, code, data) => { r.code = code; r.body = data; return true; },
    readBody: async req => req.body || {},
    cors: () => ({}),
    generate: ai ? (generateFn || (async ({ messages }) => {
      const prompt = messages.map(m => m.content).join('\n');
      if (/ONLY JSON with keys to, subject, body/.test(prompt)) return JSON.stringify({ to: 'Bob', subject: 'Doctor appointment', body: 'Hi Bob, I wanted to tell you about my doctor appointment.' });
      if (/JSON array of 5 to 7 short checklist items/.test(prompt)) return JSON.stringify(['Pick the topic', 'Research sources', 'Write the outline', 'Build the project', 'Review together', 'Present it']);
      return 'A clear answer from Viora AI.';
    })) : null,
    searchWeb: async () => ({ sources: [{ title: 'Laptop guide', url: 'https://example.com/laptops', snippet: 'Affordable laptops for students.' }] }),
    signMedia: key => key,
    verifyMedia: tokenValue => tokenValue,
    audit: async (...args) => notifications.push(['audit', ...args]),
    newId: (() => { let n = 0; return () => '00000000-0000-4000-8000-' + (++n).toString(16).padStart(12, '0'); })()
  };
  return { jsonStore, objects, users, deps, res, notifications };
}

async function call(svc, res, token, method, path, body) {
  const req = { method, headers: token ? { authorization: 'Bearer ' + token } : {}, body, on() {}, once() {} };
  const response = res();
  await svc.handle(req, response, new URL(path, 'http://localhost'));
  return { code: response.code, body: response.body, res: response };
}
const login = token => token + '_token';
const ok = (out, code = 200) => assert.equal(out.res.code, code, JSON.stringify(out.res.body));

test('community creation seeds channels, persists, and appears in bootstrap', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const created = await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Makers Guild', description: 'Build cool things', visibility: 'public' });
  ok(created, 201);
  const community = created.res.body.community;
  assert.equal(community.name, 'Makers Guild');
  assert.deepEqual(community.channels.map(c => c.name), ['general', 'announcements']);
  assert.equal(community.role, 'owner');

  const fresh = createCommunityService(h.deps);
  const boot = await call(fresh, h.res, 'alice_token', 'GET', '/api/community/bootstrap');
  ok(boot);
  assert.equal(boot.res.body.communities.length, 1);
  assert.equal(boot.res.body.communities[0].id, community.id);
  assert.equal(boot.res.body.communities[0].channels.length, 2);
});

test('public join, roles, announcement permissions and private channel access', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Science Club' })).res.body.community;
  const general = community.channels.find(c => c.name === 'general');
  const announcements = community.channels.find(c => c.name === 'announcements');

  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`)).res.code, 200);
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/channels/${general.id}/messages`, { content: 'Hello club' })).res.code, 201);
  const denied = await call(svc, h.res, 'bob_token', 'POST', `/api/community/channels/${announcements.id}/messages`, { content: 'Announcement from a member' });
  assert.equal(denied.res.code, 403);

  const privateChannel = await call(svc, h.res, 'alice_token', 'POST', `/api/community/communities/${community.id}/channels`, { name: 'leads', type: 'private', members: [] });
  ok(privateChannel, 201);
  const privateId = privateChannel.res.body.channel.id;
  assert.equal((await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${privateId}/messages`)).res.code, 403);

  const promoted = await call(svc, h.res, 'alice_token', 'PATCH', `/api/community/communities/${community.id}/members/${(await call(svc, h.res, 'alice_token', 'GET', `/api/community/communities/${community.id}`)).res.body.members.find(m => m.name === 'Bob Reed').id}`, { role: 'moderator' });
  assert.equal(promoted.res.code, 200);
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/channels/${announcements.id}/messages`, { content: 'Moderator announcement' })).res.code, 201);
});

test('messages persist across service instances and support replies, reactions, edits and search', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Persist Place' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const posted = await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'The first saved message' });
  ok(posted, 201);
  const message = posted.res.body.message;
  const reply = await call(svc, h.res, 'bob_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'Replying now', replyTo: message.id });
  assert.equal(reply.res.body.message.replyTo.author, 'Alice Stone');

  await call(svc, h.res, 'bob_token', 'POST', `/api/community/messages/${message.id}/reactions`, { scopeType: 'channel', scopeId: channel.id, emoji: '💜' });
  const edited = await call(svc, h.res, 'alice_token', 'PATCH', `/api/community/messages/${message.id}`, { scopeType: 'channel', scopeId: channel.id, content: 'Edited and saved' });
  assert.equal(edited.res.body.message.content, 'Edited and saved');

  const fresh = createCommunityService(h.deps);
  const list = await call(fresh, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`);
  ok(list);
  assert.equal(list.res.body.messages.length, 2);
  assert.equal(list.res.body.messages[0].content, 'Edited and saved');
  assert.equal(list.res.body.messages[0].reactions['💜'].length, 1);
  const search = await call(fresh, h.res, 'bob_token', 'GET', '/api/community/search?q=edited');
  ok(search);
  assert.equal(search.res.body.results.length, 1);
});

test('delete is limited to the author or a moderator', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Mod Test' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const msg = (await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'Owner message' })).res.body.message;
  assert.equal((await call(svc, h.res, 'bob_token', 'DELETE', `/api/community/messages/${msg.id}`, { scopeType: 'channel', scopeId: channel.id })).res.code, 403);
  assert.equal((await call(svc, h.res, 'alice_token', 'DELETE', `/api/community/messages/${msg.id}`, { scopeType: 'channel', scopeId: channel.id })).res.code, 200);
});

test('friends, requests, blocking and direct messages work end to end', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const found = await call(svc, h.res, 'alice_token', 'GET', '/api/community/users?q=bob');
  ok(found);
  assert.equal(found.res.body.users[0].name, 'Bob Reed');
  const bob = found.res.body.users[0];
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/friends/requests', { userId: bob.id })).res.code, 200);
  const incoming = (await call(svc, h.res, 'bob_token', 'GET', '/api/community/bootstrap')).res.body.requests.incoming;
  assert.equal(incoming.length, 1);
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/friends/requests/${incoming[0].id}/accept`)).res.code, 200);
  assert.equal((await call(svc, h.res, 'alice_token', 'GET', '/api/community/bootstrap')).res.body.friends.length, 1);

  const dm = await call(svc, h.res, 'alice_token', 'POST', '/api/community/dms', { userId: bob.id });
  ok(dm, 201);
  const conv = dm.res.body.conversation;
  const sent = await call(svc, h.res, 'alice_token', 'POST', `/api/community/dms/${conv.id}/messages`, { content: 'Private hello' });
  assert.equal(sent.res.code, 201);
  const fresh = createCommunityService(h.deps);
  const messages = await call(fresh, h.res, 'bob_token', 'GET', `/api/community/dms/${conv.id}/messages`);
  assert.equal(messages.res.body.messages[0].content, 'Private hello');
  assert.equal((await call(fresh, h.res, 'carol_token', 'GET', `/api/community/dms/${conv.id}/messages`)).res.code, 404);
});

test('group chats include several friends, persist messages, and reject outsiders', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const bob = (await call(svc, h.res, 'alice_token', 'GET', '/api/community/users?q=bob')).res.body.users[0];
  const carol = (await call(svc, h.res, 'alice_token', 'GET', '/api/community/users?q=carol')).res.body.users[0];
  assert.ok(bob && carol);
  for (const target of [bob, carol]) {
    await call(svc, h.res, 'alice_token', 'POST', '/api/community/friends/requests', { userId: target.id });
    const incoming = (await call(svc, h.res, target.id === bob.id ? 'bob_token' : 'carol_token', 'GET', '/api/community/bootstrap')).res.body.requests.incoming;
    await call(svc, h.res, target.id === bob.id ? 'bob_token' : 'carol_token', 'POST', `/api/community/friends/requests/${incoming[0].id}/accept`);
  }
  const group = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/dms', { memberIds: [bob.id, carol.id], name: 'Study group' })).res.body.conversation;
  assert.equal(group.type, 'group');
  assert.equal(group.members.length, 3);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', `/api/community/dms/${group.id}/messages`, { content: 'Group hello' })).res.code, 201);
  assert.equal((await call(svc, h.res, 'bob_token', 'GET', `/api/community/dms/${group.id}/messages`)).res.body.messages[0].content, 'Group hello');
  assert.equal((await call(svc, h.res, 'carol_token', 'GET', `/api/community/dms/${group.id}/messages`)).res.body.messages.length, 1);
  assert.equal((await call(svc, h.res, 'dave_token', 'GET', `/api/community/dms/${group.id}/messages`)).res.code, 404);
});

test('notification preferences turn message notifications off and on', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Quiet Room' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  assert.equal((await call(svc, h.res, 'bob_token', 'PATCH', '/api/community/settings', { notifications: { messages: false } })).res.code, 200);
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'This should be quiet' });
  let notices = (await call(svc, h.res, 'bob_token', 'GET', '/api/community/notifications')).res.body.items;
  assert.equal(notices.filter(n => n.type === 'message').length, 0, 'message notifications are off');
  assert.equal((await call(svc, h.res, 'bob_token', 'PATCH', '/api/community/settings', { notifications: { messages: true } })).res.code, 200);
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'This should notify' });
  notices = (await call(svc, h.res, 'bob_token', 'GET', '/api/community/notifications')).res.body.items;
  assert.ok(notices.some(n => n.type === 'message'), 'message notifications are on');
});

test('blocked users cannot start a new direct message', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const users = (await call(svc, h.res, 'alice_token', 'GET', '/api/community/users?q=bob')).res.body.users;
  const bob = users[0];
  // Become friends first, then block.
  await call(svc, h.res, 'alice_token', 'POST', '/api/community/friends/requests', { userId: bob.id });
  const incoming = (await call(svc, h.res, 'bob_token', 'GET', '/api/community/bootstrap')).res.body.requests.incoming;
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/friends/requests/${incoming[0].id}/accept`);
  const dm = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/dms', { userId: bob.id })).res.body.conversation;
  assert.ok(dm);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/block/' + bob.id)).res.code, 200);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/dms', { userId: bob.id })).res.code, 403);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', `/api/community/dms/${dm.id}/messages`, { content: 'Blocked hello' })).res.code, 403);
  assert.equal((await call(svc, h.res, 'alice_token', 'DELETE', '/api/community/block/' + bob.id)).res.code, 200);
});

test('Viora AI reminder is private, saved, and fires through the reminder tick', async () => {
  const h = harness();
  let clock = Date.parse('2026-12-11T12:00:00Z');
  h.deps.now = () => clock;
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'AI Lab' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const posted = await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Remind me tomorrow to go to the doctor' });
  ok(posted, 201);
  await svc.drainAI();

  const alice = await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`);
  const bob = await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`);
  const aliceAi = alice.res.body.messages.filter(m => m.ai);
  const bobAi = bob.res.body.messages.filter(m => m.ai);
  assert.equal(aliceAi.length, 1);
  assert.equal(bobAi.length, 0, 'a private reminder is never visible to other members');
  assert.match(aliceAi[0].content, /Remind you|will remind you/i);
  assert.equal(aliceAi[0].action.kind, 'reminder');
  const reminders = await call(svc, h.res, 'alice_token', 'GET', '/api/community/reminders');
  assert.equal(reminders.res.body.reminders.length, 1);
  assert.equal(reminders.res.body.reminders[0].text, 'go to the doctor');

  clock += 2 * 864e5;
  const tick = await svc.tick();
  assert.equal(tick.fired, 1);
  const notes = await call(svc, h.res, 'alice_token', 'GET', '/api/community/notifications');
  assert.equal(notes.res.body.items.some(n => n.type === 'reminder'), true);
});

test('Viora AI creates a shared checklist and polls can be voted on', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Project Room' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Make a checklist for our science project' });
  await svc.drainAI();
  let messages = (await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const checklist = messages.find(m => m.tasks);
  assert.ok(checklist, 'the checklist message is shared');
  assert.equal(checklist.tasks.length, 6);
  const toggled = await call(svc, h.res, 'bob_token', 'POST', `/api/community/messages/${checklist.id}/tasks/${checklist.tasks[0].id}`, { scopeType: 'channel', scopeId: channel.id });
  assert.equal(toggled.res.body.message.tasks[0].done, true);
  assert.equal(toggled.res.body.message.tasks[0].doneBy, 'Bob Reed');

  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Help us schedule a meeting this weekend' });
  await svc.drainAI();
  messages = (await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const poll = messages.find(m => m.poll);
  assert.ok(poll);
  assert.equal(poll.poll.options.length, 3);
  const voted = await call(svc, h.res, 'bob_token', 'POST', `/api/community/messages/${poll.id}/vote`, { scopeType: 'channel', scopeId: channel.id, optionId: poll.poll.options[0].id });
  assert.equal(voted.res.body.message.poll.options[0].votes.length, 1);
});

test('a plain Viora AI answer can be regenerated in place', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Regenerate Room' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Explain how AI works' });
  await svc.drainAI();
  let messages = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const reply = messages.find(m => m.ai);
  assert.ok(reply);
  assert.equal(reply.regenerable, true);
  const bobView = await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`);
  assert.equal(bobView.res.body.messages.find(m => m.ai).regenerable, false, 'only the asker can regenerate the reply');

  const member = await call(svc, h.res, 'bob_token', 'POST', '/api/community/ai/regenerate', { scopeType: 'channel', scopeId: channel.id, messageId: reply.id });
  assert.equal(member.code, 403);
  const outsider = await call(svc, h.res, 'carol_token', 'POST', '/api/community/ai/regenerate', { scopeType: 'channel', scopeId: channel.id, messageId: reply.id });
  assert.equal(outsider.code, 403);

  const again = await call(svc, h.res, 'alice_token', 'POST', '/api/community/ai/regenerate', { scopeType: 'channel', scopeId: channel.id, messageId: reply.id });
  ok(again);
  assert.equal(again.res.body.message.id, reply.id, 'the same message is updated, not duplicated');
  assert.equal(again.res.body.message.content, 'A clear answer from Viora AI.');
  assert.ok(again.res.body.message.editedAt);

  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Make a checklist for our science project' });
  await svc.drainAI();
  messages = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const checklist = messages.find(m => m.tasks);
  assert.equal(checklist.regenerable, false, 'a fixed result offers no regenerate action');
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/ai/regenerate', { scopeType: 'channel', scopeId: channel.id, messageId: checklist.id })).code, 400);
});

test('a failed regeneration keeps the current answer', async () => {
  let calls = 0;
  const h = harness({ generate: async () => { calls += 1; if (calls > 1) throw new Error('provider down'); return 'The first answer.'; } });
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Safe Regenerate' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Explain how AI works' });
  await svc.drainAI();
  let messages = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const reply = messages.find(m => m.ai);
  assert.equal(reply.content, 'The first answer.');
  const failed = await call(svc, h.res, 'alice_token', 'POST', '/api/community/ai/regenerate', { scopeType: 'channel', scopeId: channel.id, messageId: reply.id });
  assert.equal(failed.code, 502);
  messages = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  assert.equal(messages.find(m => m.id === reply.id).content, 'The first answer.', 'the old answer is kept when the provider fails');
});

test('Viora AI researches with sources, answers, and drafts email only with confirmation', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Research Lab' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Research the best affordable laptops for students' });
  await svc.drainAI();
  let messages = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const research = messages.find(m => m.ai && /Sources/.test(m.content));
  assert.ok(research);
  assert.match(research.content, /Laptop guide/);

  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Email my friend about my doctor appointment' });
  await svc.drainAI();
  messages = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages;
  const email = messages.find(m => m.ai && m.action?.kind === 'email');
  assert.ok(email, 'the email draft message exists');
  assert.equal(email.action.status, 'confirm');
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', '/api/community/ai/confirm', { actionId: email.action.id, decision: 'confirm' })).res.code, 404);
  const confirmed = await call(svc, h.res, 'alice_token', 'POST', '/api/community/ai/confirm', { actionId: email.action.id, decision: 'confirm' });
  assert.equal(confirmed.res.code, 200);
  assert.equal(confirmed.res.body.action.status, 'unavailable');
});

test('uploads are scoped to the conversation and protected without a ticket', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Media Room' })).res.body.community;
  const channel = community.channels[0];
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]).toString('base64');
  const upload = await call(svc, h.res, 'alice_token', 'POST', '/api/community/media', { name: 'photo.png', contentType: 'image/png', data: png, scope: { type: 'channel', id: channel.id } });
  ok(upload, 201);
  const attachment = upload.res.body.attachment;
  const posted = await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'Look', attachments: [attachment] });
  assert.equal(posted.res.code, 201);
  const url = posted.res.body.message.attachments[0].url;
  assert.match(url, /^\/api\/community\/media\/channel\//);

  const fake = h.res();
  await svc.handle({ method: 'GET', headers: {}, on() {}, once() {} }, fake, new URL(url.split('?')[0], 'http://localhost'));
  assert.equal(fake.code, 401, 'a download without a ticket or session is refused');
});

test('short videos are accepted, scoped and served', async () => {
  const h = harness();
  h.deps.apiBase = 'https://api.example';
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Video Room' })).res.body.community;
  const channel = community.channels[0];
  const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 1]).toString('base64');
  const upload = await call(svc, h.res, 'alice_token', 'POST', '/api/community/media', { name: 'clip.mp4', contentType: 'video/mp4', data: mp4, scope: { type: 'channel', id: channel.id } });
  ok(upload, 201);
  assert.equal(upload.res.body.attachment.contentType, 'video/mp4');
  assert.match(upload.res.body.attachment.url, /^https:\/\/api\.example\/api\/community\/media\/channel\//);
  assert.match(upload.res.body.attachment.key, /\.mp4$/);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/media', { name: 'fake.png', contentType: 'image/png', data: Buffer.from('not a png').toString('base64'), scope: { type: 'icon', id: '' } })).res.code, 400);
});

test('server-sent events deliver new messages in real time', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Live Room' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const ticket = (await call(svc, h.res, 'bob_token', 'POST', '/api/community/stream-ticket')).res.body.ticket;
  const stream = h.res();
  const req = { method: 'GET', headers: {}, on() {}, once() {} };
  await svc.handle(req, stream, new URL('/api/community/stream?ticket=' + ticket, 'http://localhost'));
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'Live hello' });
  const data = stream.chunks.join('');
  assert.match(data, /event: message/);
  assert.match(data, /Live hello/);
});

test('a member never receives another member\'s private AI message through reactions', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Private Live' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const ticket = (await call(svc, h.res, 'bob_token', 'POST', '/api/community/stream-ticket')).res.body.ticket;
  const stream = h.res();
  await svc.handle({ method: 'GET', headers: {}, on() {}, once() {} }, stream, new URL('/api/community/stream?ticket=' + ticket, 'http://localhost'));
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Remind me tomorrow to call mom' });
  await svc.drainAI();
  const privateMessage = (await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.body.messages.find(m => m.private);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', `/api/community/messages/${privateMessage.id}/reactions`, { scopeType: 'channel', scopeId: channel.id, emoji: '💜' })).res.code, 200);
  const updates = stream.chunks.join('').split('event: message-update').slice(1).join('');
  assert.doesNotMatch(updates, /call mom|Private reminder|scheduled|dueAt/, 'Bob gets no private content in the live update');
});

test('deleting a community revokes channel, community and invite access', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Temporary' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const invite = (await call(svc, h.res, 'alice_token', 'POST', `/api/community/communities/${community.id}/invite`, {})).res.body;
  assert.equal((await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.code, 200);
  assert.equal((await call(svc, h.res, 'alice_token', 'DELETE', `/api/community/communities/${community.id}`)).res.code, 200);
  assert.equal((await call(svc, h.res, 'bob_token', 'GET', `/api/community/channels/${channel.id}/messages`)).res.code, 404);
  assert.equal((await call(svc, h.res, 'bob_token', 'GET', `/api/community/communities/${community.id}`)).res.code, 404);
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`, { code: invite.code })).res.code, 404);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Bad icon', iconId: 'channel/00000000-0000-4000-8000-000000000000.png' })).res.code, 400);
});

test('private communities require an invite code to join', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Secret Lab', visibility: 'private' })).res.body.community;
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`)).res.code, 403);
  const invite = await call(svc, h.res, 'alice_token', 'POST', `/api/community/communities/${community.id}/invite`, {});
  assert.equal(invite.res.code, 200);
  const joined = await call(svc, h.res, 'bob_token', 'POST', '/api/community/invites/join', { code: invite.res.body.code });
  assert.equal(joined.res.code, 200);
  assert.equal(joined.res.body.community.visibility, 'private');
});

test('invalid media types, oversized uploads and unauthorized reactions are rejected', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Safety' })).res.body.community;
  const channel = community.channels[0];
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/media', { name: 'evil.html', contentType: 'text/html', data: 'PGh0bWw+', scope: { type: 'channel', id: channel.id } })).res.code, 400);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/media', { name: 'fake.png', contentType: 'image/png', data: Buffer.from('not a png').toString('base64'), scope: { type: 'channel', id: channel.id } })).res.code, 400);
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  const message = (await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'hi' })).res.body.message;
  assert.equal((await call(svc, h.res, 'carol_token', 'POST', `/api/community/messages/${message.id}/reactions`, { scopeType: 'channel', scopeId: channel.id, emoji: '💜' })).res.code, 403);
});

test('private AI messages cannot be replied to or reacted to by another member', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Private AI' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Remind me tomorrow to call mom' });
  await svc.drainAI();
  const aliceBox = await call(svc, h.res, 'alice_token', 'GET', `/api/community/channels/${channel.id}/messages`);
  const privateMessage = aliceBox.res.body.messages.find(m => m.private);
  assert.ok(privateMessage);
  const reply = await call(svc, h.res, 'bob_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: 'Trying to reply', replyTo: privateMessage.id });
  assert.equal(reply.res.code, 201);
  assert.equal(reply.res.body.message.replyTo, null, 'the private reminder text is not copied into a reply');
  assert.equal((await call(svc, h.res, 'bob_token', 'POST', `/api/community/messages/${privateMessage.id}/reactions`, { scopeType: 'channel', scopeId: channel.id, emoji: '💜' })).res.code, 404);
  assert.equal((await call(svc, h.res, 'bob_token', 'DELETE', `/api/community/messages/${privateMessage.id}`, { scopeType: 'channel', scopeId: channel.id })).res.code, 404);
});

test('an admin cannot demote another admin, but the owner can', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Role Test' })).res.body.community;
  await call(svc, h.res, 'bob_token', 'POST', `/api/community/communities/${community.id}/join`);
  await call(svc, h.res, 'carol_token', 'POST', `/api/community/communities/${community.id}/join`);
  const details = await call(svc, h.res, 'alice_token', 'GET', `/api/community/communities/${community.id}`);
  const bob = details.res.body.members.find(m => m.name === 'Bob Reed');
  const carol = details.res.body.members.find(m => m.name === 'Carol Diaz');
  assert.equal((await call(svc, h.res, 'alice_token', 'PATCH', `/api/community/communities/${community.id}/members/${bob.id}`, { role: 'admin' })).res.code, 200);
  assert.equal((await call(svc, h.res, 'alice_token', 'PATCH', `/api/community/communities/${community.id}/members/${carol.id}`, { role: 'admin' })).res.code, 200);
  assert.equal((await call(svc, h.res, 'bob_token', 'PATCH', `/api/community/communities/${community.id}/members/${carol.id}`, { role: 'moderator' })).res.code, 403);
  assert.equal((await call(svc, h.res, 'alice_token', 'PATCH', `/api/community/communities/${community.id}/members/${carol.id}`, { role: 'moderator' })).res.code, 200);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', '/api/community/block/not-a-user')).res.code, 400);
});

test('a completed reminder never fires', async () => {
  const h = harness();
  let clock = Date.parse('2026-12-11T12:00:00Z');
  h.deps.now = () => clock;
  const svc = createCommunityService(h.deps);
  const community = (await call(svc, h.res, 'alice_token', 'POST', '/api/community/communities', { name: 'Reminder Room' })).res.body.community;
  const channel = community.channels[0];
  await call(svc, h.res, 'alice_token', 'POST', `/api/community/channels/${channel.id}/messages`, { content: '@Viora Remind me in 1 minute to stretch' });
  await svc.drainAI();
  const reminders = (await call(svc, h.res, 'alice_token', 'GET', '/api/community/reminders')).res.body.reminders;
  assert.equal(reminders.length, 1);
  assert.equal((await call(svc, h.res, 'alice_token', 'POST', `/api/community/reminders/${reminders[0].id}/done`)).res.code, 200);
  clock += 2 * 864e5;
  const fired = await svc.tick();
  assert.equal(fired.fired, 0, 'a completed reminder is skipped');
});

test('reminder parsing understands tomorrow, relative times and times of day', () => {
  const at = Date.parse('2026-12-11T12:00:00Z');
  const tomorrow = parseReminder('Remind me tomorrow to call mom', at);
  assert.equal(tomorrow.text, 'call mom');
  assert.equal(tomorrow.dueAt.slice(0, 10), '2026-12-12');
  const inTwoHours = parseReminder('Remind me in 2 hours to stretch', at);
  assert.equal(inTwoHours.text, 'stretch');
  assert.equal(Date.parse(inTwoHours.dueAt), at + 2 * 3600e3 - ((at + 2 * 3600e3) % 60000));
  const atTime = parseReminder('Remind me tomorrow at 7pm to water the plants', at);
  assert.match(atTime.when, /7:00 PM/);
  assert.equal(atTime.text, 'water the plants');
});

test('replying or reacting marks the chat and its notifications as read', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const api = async (token, method, path, body) => (await call(svc, h.res, token, method, '/api/community' + path, body)).res;
  const bob = (await api('bob_token', 'GET', '/bootstrap')).body.me;
  const alice = (await api('alice_token', 'GET', '/bootstrap')).body.me;
  const asked = await api('alice_token', 'POST', '/friends/requests', { userId: bob.id });
  assert.ok(asked.code < 300, JSON.stringify(asked.body));
  assert.equal((await api('bob_token', 'POST', `/friends/requests/${alice.id}/accept`)).code, 200);
  const dm = (await api('alice_token', 'POST', '/dms', { memberIds: [bob.id] })).body.conversation;
  const state = async () => {
    const body = (await api('bob_token', 'GET', '/bootstrap')).body;
    return { unread: body.dms.find(d => d.id === dm.id).unread, notes: body.notifications.items.filter(n => !n.read && n.link?.dmId === dm.id).length };
  };
  const hello = (await api('alice_token', 'POST', `/dms/${dm.id}/messages`, { content: 'hello' })).body.message;
  assert.deepEqual(await state(), { unread: 1, notes: 1 });
  await new Promise(r => setTimeout(r, 5));
  assert.equal((await api('bob_token', 'POST', `/dms/${dm.id}/messages`, { content: 'hi back' })).code, 201);
  assert.deepEqual(await state(), { unread: 0, notes: 0 });

  await new Promise(r => setTimeout(r, 5));
  await api('alice_token', 'POST', `/dms/${dm.id}/messages`, { content: 'still there?' });
  assert.deepEqual(await state(), { unread: 1, notes: 1 });
  await new Promise(r => setTimeout(r, 5));
  assert.equal((await api('bob_token', 'POST', `/messages/${hello.id}/reactions`, { scopeType: 'dm', scopeId: dm.id, emoji: '👍' })).code, 200);
  assert.deepEqual(await state(), { unread: 0, notes: 0 });
});

test('@viora answers in a thread under the question, and /viora no longer summons it', async () => {
  const h = harness();
  const svc = createCommunityService(h.deps);
  const api = async (method, path, body) => (await call(svc, h.res, 'alice_token', method, '/api/community' + path, body)).res;
  const channel = (await api('POST', '/communities', { name: 'Makers', visibility: 'public' })).body.community.channels[0];
  const send = async (content, threadId) => (await api('POST', `/channels/${channel.id}/messages`, { content, threadId })).body.message;
  const list = async () => (await api('GET', `/channels/${channel.id}/messages`)).body.messages;
  await send('/viora hello');
  await svc.drainAI();
  assert.equal((await list()).filter(m => m.ai).length, 0);
  const root = await send('@Viora what is a relay?');
  await svc.drainAI();
  const follow = await send('@Viora and a transistor?', root.id);
  await svc.drainAI();
  assert.equal(follow.threadId, root.id);
  const replies = (await list()).filter(m => m.threadId === root.id);
  assert.deepEqual(replies.map(m => m.ai), [true, false, true]);
  assert.equal((await send('stray', 'not-a-message')).threadId, '');
});
