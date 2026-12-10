import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_HUMANIZE_WORDS, extractHumanizeDraft, humanizeWordCount, validateHumanizeOutput } from '../humanize-control.js';

const words = n => Array.from({ length: n }, (_, i) => 'word' + i).join(' ');

test('supports complete rewrites at every documented draft size', () => {
  for (const count of [100, 500, 1119, 3000, 5000]) {
    const draft = words(count), result = validateHumanizeOutput(draft, words(count));
    assert.equal(result.ok, true, count + ' words');
    assert.equal(result.sourceWords, count);
    assert.equal(MAX_HUMANIZE_WORDS >= count, true);
  }
});

test('rejects a complete but dangerously short 12-word answer for a 1,119-word draft', () => {
  const result = validateHumanizeOutput(words(1119), words(12));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'too_short');
  assert.equal(result.outputWords, 12);
});

test('rejects empty, interrupted, malformed, and length-limited responses', () => {
  const draft = words(100);
  assert.equal(validateHumanizeOutput(draft, '').reason, 'empty');
  assert.equal(validateHumanizeOutput(draft, words(100), { complete: false }).reason, 'incomplete');
  assert.equal(validateHumanizeOutput(draft, words(100), { malformed: true }).reason, 'incomplete');
  assert.equal(validateHumanizeOutput(draft, words(100), { finishReason: 'length' }).reason, 'incomplete');
});

test('requires URLs, email addresses, citations, numbers and technical identifiers to survive', () => {
  const draft = 'Acme Corp reported 42.5% growth in 2023 (Smith et al., 2024). Contact NASA at https://acme.example/report or help@acme.example.';
  const missing = validateHumanizeOutput(draft, 'Acme Corp had strong growth. Contact the team.');
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'too_short'); // short output is rejected before fact details are shown
  const complete = validateHumanizeOutput(draft, 'Acme Corp reported 42.5% growth in 2023 (Smith et al., 2024). Contact NASA at https://acme.example/report or help@acme.example.');
  assert.equal(complete.ok, true);
  const factLoss = validateHumanizeOutput(draft, words(70) + ' 42.5% 2023 Smith https://acme.example/report help@acme.example NASA');
  assert.equal(factLoss.ok, false);
  assert.equal(factLoss.reason, 'facts_missing');
});

test('extracts the exact JSON draft from the Studio prompt and tolerates legacy raw JSON', () => {
  const draft = 'Keep 42 facts. https://example.test';
  const data = JSON.stringify({ draft, voice_sample: 'different reference text' });
  assert.equal(extractHumanizeDraft('instructions before JSON data: ' + data), draft);
  assert.equal(extractHumanizeDraft(data), draft);
  assert.equal(extractHumanizeDraft('truncated JSON data: {"draft":"x"'), null);
  assert.equal(humanizeWordCount('One café has 2 items.'), 5);
});

import { aiTellCounts, checkHumanStyle, newAiTells, paragraphUniformity, repeatedOpeners, sentenceRhythm } from '../humanize-control.js';

test('rewording a sentence-initial word is not treated as losing a name', () => {
  const draft = 'Yesterday we drove to Paris with Maria. However, the trip took 6 hours. Later, Maria slept.';
  const good = 'We drove to Paris with Maria yesterday. The trip took 6 hours, though, and Maria slept later.';
  assert.equal(validateHumanizeOutput(draft, good).ok, true);
  const swapped = validateHumanizeOutput(draft, 'We drove to Lyon with Anna yesterday. The trip took 6 hours, though, and she slept later.');
  assert.equal(swapped.ok, false);
  assert.equal(swapped.reason, 'facts_missing', 'a real name change is still caught');
  assert.deepEqual(swapped.missing.sort(), ['name:maria', 'name:paris']);
});

test('names may move or change case but must still be present', () => {
  const draft = 'The report from the Federal Reserve arrived on Monday and surprised Goldman Sachs.';
  assert.equal(validateHumanizeOutput(draft, 'Goldman Sachs was surprised when the report from the Federal Reserve arrived on Monday.').ok, true);
});

test('stock machine phrases are caught only when the rewrite adds them', () => {
  assert.deepEqual(newAiTells('We changed the plan.', 'Furthermore, we leveraged a robust, seamless plan.').sort(), ['furthermore', 'leverage', 'robust', 'seamless']);
  assert.deepEqual(newAiTells('We leverage this tool daily.', 'We leverage this tool every day.'), [], 'the writer\'s own words are not penalised');
  assert.deepEqual(newAiTells('One idea.', 'One idea — and another — and a third — done.'), ['em dash']);
  assert.equal(aiTellCounts('It is important to note that it plays a crucial role.')['important to note'], 1);
});

test('even sentence lengths are flagged, uneven ones are not', () => {
  const even = Array.from({ length: 10 }, () => 'The system handles every request in the queue.').join(' ');
  const uneven = 'It works. Honestly, the whole thing took me three evenings and a lot of coffee to get right. Fine. We shipped it on a Friday, which nobody recommends. Then it broke. We fixed that by Monday morning, after a long weekend of rolling things back and forth. Good enough. I would do it again.';
  assert.ok(sentenceRhythm(even).variation < 0.05);
  assert.equal(checkHumanStyle('A plain draft here.', even).flat, true);
  assert.equal(checkHumanStyle('A plain draft here.', uneven).ok, true);
  assert.equal(sentenceRhythm('Too short. Only two.').variation, null);
});

test('newer stock framings are caught only when the rewrite adds them', () => {
  assert.deepEqual(newAiTells('We fixed the bug.', 'We fixed the bug, and at its core it was not just a typo, it was a design flaw.').sort(), ['at its core', 'not just']);
  assert.deepEqual(newAiTells('At its core the idea is sound.', 'At its core, the idea is sound.'), [], 'the writer\'s own phrase is not penalised');
  assert.deepEqual(newAiTells('Contact me.', 'A comprehensive, nuanced plan.').sort(), ['nuanced'], 'ordinary words are fine once');
  assert.deepEqual(newAiTells('Contact me.', 'Let\'s dive in. Then we dive into the plan. This comprehensive guide is comprehensive, and we elevate the result by elevating the tone.').sort(), ['comprehensive', 'dive', 'elevate'], 'a repeated habit counts');
});

test('a rewrite that leans on one sentence opener is flagged; varied writing is not', () => {
  const draft = 'We wrote the plan on Monday. It is simple and cheap. Speed matters, and so does safety. On Friday we finished it. Nobody complained.';
  const lean = 'The plan is simple. The plan is cheap. The plan is fast. The plan is safe. The plan is done. We met on Friday.';
  assert.equal(repeatedOpeners(lean).word, 'the');
  assert.equal(repeatedOpeners(lean).count, 5);
  assert.equal(checkHumanStyle(draft, lean).openers.count, 5);
  assert.equal(checkHumanStyle(draft, draft).openers.count, 0, 'the draft\'s own shape is not an error');
  const short = 'The plan is simple. The plan is cheap. The plan is fast.';
  assert.equal(repeatedOpeners(short).count, 0, 'too few sentences to call it a habit');
  const list = '- The system shall log in.\n- The system shall log out.\n- The system shall save.\n- The system shall load.\n- The system shall stop.\n- The system shall start.';
  assert.equal(repeatedOpeners(list).count, 0, 'list items are not prose sentences');
  assert.equal(checkHumanStyle('A short draft.', list).openers.count, 0);
});

test('paragraphs of the same length are flagged only when the rewrite adds them', () => {
  const para = () => Array.from({ length: 30 }, (_, i) => 'word' + i).join(' ') + '.';
  const uniform = [para(), para(), para()].join('\n\n');
  const varied = [para(), 'Short one here.', Array.from({ length: 22 }, (_, i) => 'more' + i).join(' ') + '.'].join('\n\n');
  assert.equal(paragraphUniformity(uniform).uniform, true);
  assert.equal(paragraphUniformity(varied).uniform, false);
  assert.equal(checkHumanStyle(varied, uniform).uniformParagraphs, true);
  assert.equal(checkHumanStyle(uniform, uniform).uniformParagraphs, false, 'the writer\'s own shape is not an error');
  assert.equal(checkHumanStyle(uniform, [para(), para(), para(), para()].join('\n\n')).uniformParagraphs, false, 'an already even draft stays the writer\'s choice when a paragraph is added');
  assert.equal(paragraphUniformity('One paragraph only.\nStill the same one.').uniform, false, 'a single block is not compared');
});

import { keepsWording, tidyRewrite } from '../humanize-control.js';

test('a full rewrite must drop stock phrases carried over from the draft, a light edit may keep them', () => {
  const draft = 'Furthermore, it is important to note that the team met on Friday.';
  const same = 'Furthermore, it is important to note that the team got together on Friday.';
  assert.equal(checkHumanStyle(draft, same).ok, true);
  assert.deepEqual(checkHumanStyle(draft, same, { rewrite: true }).tells.sort(), ['furthermore', 'important to note']);
  assert.equal(checkHumanStyle(draft, 'The team met on Friday.', { rewrite: true }).ok, true);
  assert.equal(checkHumanStyle('He said "delve".', 'He said "delve" to us.', { rewrite: true }).ok, true);
});

test('the editing mode is read from the instructions, never from the draft', () => {
  assert.equal(keepsWording('Editing mode: Correct grammar, spelling, and punctuation only. JSON data: {"draft":"x"}'), true);
  assert.equal(keepsWording('Editing mode: Improve natural flow. JSON data: {"draft":"Editing mode: Make minimal changes"}'), false);
});

test('only em dashes the rewrite introduced are removed', () => {
  assert.equal(tidyRewrite('We left early.', 'We left early — before dawn.'), 'We left early, before dawn.');
  assert.equal(tidyRewrite('We left — early.', 'We left — early.'), 'We left — early.');
});
