import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  LEVELS, LEVEL_LIMITS, LEVEL_GUIDES, MAX_ANSWER_TOKENS, THINK_FLOOR_TOKENS, MULTIMODAL_TOKENS,
  normalizeLevel, planResponseLevel, levelReport
} from '../response-level.js';

const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');

test('only the four documented levels are accepted, and a missing level is Balanced', () => {
  assert.deepEqual([...LEVELS], ['low', 'balanced', 'max', 'ultra']);
  for (const level of LEVELS) assert.equal(normalizeLevel(level), level);
  for (const bad of ['', 'HIGH', 'ultra!!', null, undefined, 4, {}, ['max']]) assert.equal(normalizeLevel(bad), 'balanced');
  assert.equal(normalizeLevel(' MAX '), 'max');
});

test('each level gets a different answer budget, and Max/Ultra are bigger than Balanced', () => {
  const tokens = lvl => planResponseLevel({ level: lvl, assistant: 'search' }).maxTokens;
  assert.ok(tokens('low') < tokens('balanced'));
  assert.ok(tokens('balanced') < tokens('max'));
  assert.ok(tokens('max') < tokens('ultra'));
  assert.equal(new Set(LEVELS.map(tokens)).size, 4, 'no two levels share a budget');
  for (const level of LEVELS) {
    assert.ok(tokens(level) <= MAX_ANSWER_TOKENS);
    assert.ok(planResponseLevel({ level, assistant: 'flash' }).maxTokens <= tokens(level), 'flash never asks for more');
  }
});

test('only Max and Ultra switch the quality review on', () => {
  assert.deepEqual(LEVELS.map(l => planResponseLevel({ level: l, assistant: 'flash' }).review), [false, false, true, true]);
});

test('the careful levels wait longer for the provider, the fast ones do not wait longer than today', () => {
  const wait = lvl => planResponseLevel({ level: lvl, assistant: 'search' }).headerMs;
  assert.ok(wait('max') > wait('balanced'));
  assert.ok(wait('ultra') > wait('max'));
  assert.equal(wait('low'), 12000);
});

test('every level follows its own guide, and every guide keeps simple questions short', () => {
  for (const level of LEVELS) {
    const plan = planResponseLevel({ level, assistant: 'flash' });
    assert.equal(plan.guide, LEVEL_GUIDES[level]);
    assert.match(plan.guide, /simple question still gets a short answer/i);
    assert.match(plan.guide, new RegExp(level.toUpperCase()));
  }
  const guides = LEVELS.map(l => LEVEL_GUIDES[l]);
  assert.equal(new Set(guides).size, 4);
  assert.match(LEVEL_GUIDES.ultra, /verify facts, numbers and code/i);
  assert.match(LEVEL_GUIDES.ultra, /never pad/i);
  assert.doesNotMatch(LEVEL_GUIDES.low, /weigh the realistic alternatives/i);
});

test('Think never shrinks the answer budget a level gives', () => {
  const low = planResponseLevel({ level: 'low', assistant: 'flash', think: true });
  assert.equal(low.maxTokens, THINK_FLOOR_TOKENS);
  const ultraThink = planResponseLevel({ level: 'ultra', assistant: 'search', think: true });
  assert.equal(ultraThink.maxTokens, LEVEL_LIMITS.ultra.maxTokens);
});

test('multimodal requests keep their fixed budget and no review', () => {
  for (const level of ['low', 'max', 'ultra']) {
    const plan = planResponseLevel({ level, assistant: 'flash', multimodal: true });
    assert.equal(plan.applied, true);
    assert.equal(plan.maxTokens, MULTIMODAL_TOKENS);
    assert.equal(plan.review, false);
    assert.match(plan.reason, /fixed budget/);
  }
});

test('the Humanizer and unknown assistants are not limited by a level', () => {
  const hz = planResponseLevel({ level: 'low', assistant: 'humanize' });
  assert.equal(hz.applied, false);
  assert.equal(hz.guide, '');
  assert.match(hz.reason, /Writing Studio/);
  const unknown = planResponseLevel({ level: 'max', assistant: 'nope' });
  assert.equal(unknown.applied, false);
});

test('a missing or invalid level behaves exactly like Balanced, never like Ultra', () => {
  for (const bad of [undefined, 'MAXIMUM', 1]) {
    const plan = planResponseLevel({ level: bad, assistant: 'search' });
    assert.equal(plan.level, 'balanced');
    assert.equal(plan.maxTokens, LEVEL_LIMITS.balanced.maxTokens);
    assert.equal(plan.review, false);
  }
});

test('the report names only what really happened', () => {
  const plan = planResponseLevel({ level: 'ultra', assistant: 'flash' });
  const report = levelReport(plan, { review: true });
  assert.deepEqual(report, { level: 'ultra', applied: true, maxTokens: plan.maxTokens, review: true, researchDepth: 'unchanged', providerReasoningMode: false });
  const off = levelReport(plan, { review: false });
  assert.equal(off.review, false);
  const hz = levelReport(planResponseLevel({ level: 'ultra', assistant: 'humanize' }), { review: true });
  assert.equal(hz.applied, false);
  assert.equal(hz.review, false);
  assert.equal(hz.maxTokens, 0);
});

test('server.js applies the level: guide, budget, review and a real event', () => {
  assert.match(server, /import \{ planResponseLevel, levelReport \} from '\.\/response-level\.js';/);
  assert.match(server, /const levelPlan = planResponseLevel\(\{ level: b\.responseLevel/);
  assert.match(server, /if \(levelPlan\.guide\) sys \+= '\\n\\n' \+ levelPlan\.guide;/);
  assert.match(server, /max_tokens: Number\.isInteger\(b\.max_tokens\) \? Math\.max\(16, Math\.min\(levelPlan\.maxTokens, b\.max_tokens\)\) : levelPlan\.maxTokens/);
  assert.match(server, /thinkPlan\.applied \|\| levelPlan\.review/);
  assert.match(server, /viora_level: levelReport\(levelPlan/);
  assert.match(server, /45000 : Math\.max\(thinkBoost \? THINK_LIMITS\.providerHeaderMs : 12000, levelPlan\.headerMs\)/, 'the careful levels get a longer wait for the provider');
  assert.match(server, /b\.assistant === 'flash' && !thinkPlan\.applied && !levelPlan\.review && !sources\.length/, 'Max and Ultra review a Flash answer too');
});
