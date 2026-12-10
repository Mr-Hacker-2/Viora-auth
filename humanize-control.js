/* Humanizer request limits and output-quality checks. Provider completion alone is not proof of a complete rewrite. */
export const MAX_HUMANIZE_WORDS = 5000;
export const MAX_HUMANIZE_CHARS = 160000;

export function humanizeWordCount(value) {
  return (String(value || '').match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || []).length;
}

/* The Studio sends its draft as JSON at the end of the instruction. Accept raw JSON too for older clients. */
export function extractHumanizeDraft(value) {
  const text = String(value || '');
  const marker = 'JSON data: ';
  const start = text.lastIndexOf(marker);
  const candidates = start >= 0 ? [text.slice(start + marker.length).trim()] : [text.trim()];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.draft === 'string') return parsed.draft;
    } catch {}
  }
  return null;
}

const trimUrl = value => value.replace(/[.,;:!?]+$/, '');
const normalizeNumber = value => value.replace(/[$€£,]/g, '').replace(/\.0+(?=%?$)/, '');
function protectedFacts(text) {
  const facts = new Set(), source = String(text || '');
  const urls = source.match(/\bhttps?:\/\/[^\s)\]>"']+|\bwww\.[^\s)\]>"']+/gi) || [];
  for (const value of urls) facts.add('url:' + trimUrl(value).toLowerCase());
  const emails = source.match(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g) || [];
  for (const value of emails) facts.add('email:' + value.toLowerCase());
  const citations = source.match(/\[\d+(?:[,–-]\s*\d+)*\]|\([A-Z][A-Za-z'’-]+(?: et al\.?| (?:and|&) [A-Z][A-Za-z'’-]+)?,? \d{4}[a-z]?\)/g) || [];
  for (const value of citations) facts.add('citation:' + value.replace(/\s+/g, ' '));
  let bare = source.replace(/\bhttps?:\/\/[^\s)\]>"']+|\bwww\.[^\s)\]>"']+/gi, ' ').replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, ' ');
  for (const value of bare.match(/(?<![\w.])[$€£]?\d(?:[\d,]*\d)?(?:\.\d+)?%?/g) || []) facts.add('number:' + normalizeNumber(value));
  for (const value of bare.match(/\b(?:[A-Z]{2,}[A-Z0-9]*|[a-z]+[A-Z][A-Za-z0-9]*)\b/g) || []) facts.add('identifier:' + value);
  const commonSentenceStarts = new Set(['A', 'An', 'As', 'At', 'After', 'Before', 'But', 'By', 'For', 'From', 'He', 'Her', 'Here', 'I', 'In', 'It', 'On', 'She', 'So', 'That', 'The', 'Their', 'There', 'They', 'This', 'Those', 'We', 'When', 'While']);
  /* A capitalised word only counts as a name when capitalisation is meaningful. A single word at the start of a sentence
     ("Yesterday we left") is capitalised by grammar, so rewording it must not be treated as losing a name. */
  for (const match of bare.matchAll(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})*/g)) {
    let words = match[0].split(/\s+/);
    while (words.length && commonSentenceStarts.has(words[0])) words.shift();
    if (!words.length) continue;
    const before = bare.slice(0, match.index).trimEnd();
    const atSentenceStart = before === '' || /[.!?:\n"“(]$/.test(before) || bare.slice(0, match.index).endsWith('\n');
    if (words.length === 1 && atSentenceStart && words[0] === match[0]) continue;
    facts.add('name:' + words.join(' ').toLowerCase());
  }
  return facts;
}

export function validateHumanizeOutput(draft, output, { complete = true, malformed = false, finishReason = '' } = {}) {
  const source = String(draft || ''), result = String(output || '').trim();
  const sourceWords = humanizeWordCount(source), outputWords = humanizeWordCount(result);
  if (!complete || malformed || finishReason === 'length') return { ok: false, reason: 'incomplete', sourceWords, outputWords, missing: [] };
  if (!result || !outputWords) return { ok: false, reason: 'empty', sourceWords, outputWords, missing: [] };
  const minimumWords = sourceWords ? Math.min(sourceWords, Math.max(1, Math.ceil(sourceWords * 0.55))) : 0;
  if (outputWords < minimumWords) return { ok: false, reason: 'too_short', sourceWords, outputWords, minimumWords, missing: [] };
  const before = protectedFacts(source), after = protectedFacts(result);
  const flat = result.toLowerCase().replace(/\s+/g, ' ');
  // Names are checked as text, so "Paris" may move or change case without counting as lost.
  const missing = [...before].filter(fact => !after.has(fact) && !(fact.startsWith('name:') && flat.includes(fact.slice(5))));
  if (missing.length) return { ok: false, reason: 'facts_missing', sourceWords, outputWords, minimumWords, missing };
  const addedNumbers = [...after].filter(fact => fact.startsWith('number:') && !before.has(fact));
  if (addedNumbers.length) return { ok: false, reason: 'facts_added', sourceWords, outputWords, minimumWords, missing: [], added: addedNumbers };
  return { ok: true, reason: '', sourceWords, outputWords, minimumWords, missing: [], added: [] };
}

/* ---------- AI-sounding patterns ----------
   Stock phrases and habits that make text read as machine-written. A rewrite is only held against these when the draft did not
   already contain them, so the writer's own words are never penalised. Pure functions, no network. */
const TELLS = [
  ['delve', /\bdelv(?:e|es|ed|ing)\b/gi], ['tapestry', /\btapestry\b/gi], ['testament', /\ba testament to\b/gi],
  ['important to note', /\bit(?:'|’)?s (?:important|worth|crucial) to (?:note|mention|remember)\b|\bit is (?:important|worth|crucial) to (?:note|mention|remember)\b/gi],
  ['today\'s world', /\bin today(?:'|’)?s (?:fast-paced|digital|modern|ever-changing|rapidly evolving)\b/gi],
  ['realm', /\bin the (?:realm|world|landscape) of\b/gi], ['navigate', /\bnavigat(?:e|es|ing) the (?:complexities|landscape|challenges|intricacies)\b/gi],
  ['furthermore', /\b(?:furthermore|moreover|additionally|in addition),/gi], ['leverage', /\bleverag(?:e|es|ed|ing)\b/gi], ['utilize', /\butiliz(?:e|es|ed|ing)\b/gi],
  ['multifaceted', /\b(?:multifaceted|multi-faceted|pivotal|paramount|myriad|plethora)\b/gi],
  ['vital role', /\bplays? an? (?:vital|crucial|key|significant|pivotal|important) role\b/gi],
  ['underscore', /\bunderscor(?:e|es|ed|ing)\b/gi], ['foster', /\bfoster(?:s|ed|ing)?\b/gi], ['seamless', /\bseamless(?:ly)?\b/gi],
  ['robust', /\b(?:robust|holistic|cutting-edge|game-changer|game-changing|ever-evolving|transformative)\b/gi],
  ['unlock', /\bunlock(?:s|ed|ing)? (?:the )?(?:full )?(?:potential|power)\b/gi], ['embark', /\bembark(?:s|ed|ing)? on\b/gi],
  ['shed light', /\bshed(?:s|ding)? light on\b|\bpav(?:e|es|ed|ing) the way\b/gi],
  ['not only', /\bnot only\b[^.!?]{3,80}\bbut also\b/gi], ['in conclusion', /\bin conclusion,|\bin summary,|\bto sum up,/gi],
  ['stands as', /\bstands as (?:a|an)\b|\bserves as (?:a|an)\b/gi],
  ['not just', /\bnot (?:just|only)\b[^.!?]{2,60}\b(?:it(?:'|’)?s|it (?:is|was)|but)\b/gi],
  ['at its core', /\bat (?:its|the) core\b|\bat the heart of\b/gi], ['in a world', /\bin a world (?:where|of)\b/gi],
  ['dive', /\b(?:dive|dives|diving|dived) (?:in|into|deeper)\b|\blet(?:'|’)?s dive\b/gi], ['unpack', /\bunpack(?:s|ed|ing)?\b/gi],
  ['elevate', /\belevat(?:e|es|ed|ing)\b/gi], ['comprehensive', /\bcomprehensive(?:ly)?\b/gi], ['nuanced', /\bnuanced\b/gi],
  ['the world of', /\bin the world of\b/gi]
];
const count = (text, re) => (String(text || '').match(re) || []).length;
export function aiTellCounts(text) {
  const counts = {};
  for (const [name, re] of TELLS) { const n = count(text, re); if (n) counts[name] = n; }
  const dashes = count(text, /—|\s–\s|\s--\s/g);
  if (dashes) counts['em dash'] = dashes;
  return counts;
}
/* Ordinary words that are fine once. Only a repeated habit counts as machine-written. */
const SOFT_TELLS = new Set(['comprehensive', 'elevate', 'dive', 'unpack']);
/* Tells the rewrite introduced: any pattern that appears more often than in the draft. */
export function newAiTells(draft, output) {
  const before = aiTellCounts(draft), after = aiTellCounts(output), added = [];
  for (const [name, n] of Object.entries(after)) {
    const allowed = name === 'em dash' ? Math.max(1, before[name] || 0) : (before[name] || 0) + (SOFT_TELLS.has(name) ? 1 : 0);
    if (n > allowed) added.push(name);
  }
  return added;
}
/* Sentences of near-identical length are a strong machine signal. Only judged on 8+ sentences. */
export function sentenceRhythm(text) {
  const lengths = sentencesOf(text).map(sentence => humanizeWordCount(sentence)).filter(Boolean);
  if (lengths.length < 8) return { sentences: lengths.length, variation: null };
  const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length;
  const sd = Math.sqrt(lengths.reduce((a, b) => a + (b - mean) ** 2, 0) / lengths.length);
  return { sentences: lengths.length, variation: sd / mean };
}
/* Patterns with no ordinary meaning to protect. In a real rewrite these must go even when the draft had them: removing them is the
   point of the Humanizer. Words such as "foster" or "robust" are left out because they are often meant literally. */
const ALWAYS_REMOVE = new Set(['delve', 'tapestry', 'testament', 'important to note', 'today\'s world', 'realm', 'navigate', 'furthermore', 'multifaceted', 'vital role', 'unlock', 'shed light', 'not only']);
const unquoted = text => String(text || '').replace(/"[^"\n]*"|“[^”\n]*”/g, ' ');
/* Light, grammar-only and keep-my-voice requests ask for the writer's wording to stay. The website states the mode in its instructions. */
export function keepsWording(message) {
  const text = String(message || ''), end = text.lastIndexOf('JSON data: ');
  return /Editing mode: (?:Make minimal changes|Correct grammar|Make only the edits needed)/.test(end < 0 ? '' : text.slice(0, end));
}
/* Remove em dashes the model introduced. A draft that uses them keeps them. */
export function tidyRewrite(draft, output) {
  const text = String(output || '');
  return String(draft || '').includes('—') ? text : text.replace(/(?<=\S)[ \t]*—[ \t]*(?=\S)/g, ', ');
}

/* prose: leave out list lines, because "- The system shall ..." items are not prose sentences. */
const sentencesOf = (text, prose = false) => String(text || '').split(/(?<=[.!?])["'”’)]*\s+|\n+/).map(s => s.trim())
  .filter(s => /\w/.test(s) && !(prose && /^(?:[-*•–]|\d+[.)])\s/.test(s)));

/* Sentences that all open the same way. "I" is left out: it is normal in first-person writing. Needs 6+ sentences, 4+ repeats
   and half of them, so a natural draft is not penalised. List items are not counted. */
export function repeatedOpeners(text) {
  const sentences = sentencesOf(text, true), counts = new Map();
  if (sentences.length < 6) return { sentences: sentences.length, word: '', count: 0 };
  for (const sentence of sentences) {
    const first = ((sentence.match(/[A-Za-z'’]+/g) || [])[0] || '').toLowerCase();
    if (first) counts.set(first, (counts.get(first) || 0) + 1);
  }
  const [word, count] = [...counts].sort((a, b) => b[1] - a[1])[0] || ['', 0];
  const lean = !!word && word !== 'i' && count >= 4 && count / sentences.length >= 0.5;
  return lean ? { sentences: sentences.length, word, count } : { sentences: sentences.length, word: '', count: 0 };
}

/* Paragraphs of near-identical length, the shape of a generated answer. Needs 3+ paragraphs of 20+ words. */
export function paragraphUniformity(text) {
  const sizes = String(text || '').split(/\n\s*\n/).map(p => p.trim()).filter(p => /\w/.test(p)).map(humanizeWordCount);
  if (sizes.length < 3 || sizes.some(n => n < 20)) return { paragraphs: sizes.length, uniform: false, variation: 0 };
  const mean = sizes.reduce((a, b) => a + b, 0) / sizes.length;
  const sd = Math.sqrt(sizes.reduce((a, b) => a + (b - mean) ** 2, 0) / sizes.length);
  return { paragraphs: sizes.length, uniform: sd / mean <= 0.15, variation: sd / mean };
}

/* Quality check run only after the rewrite already passed every meaning check. Returns { ok, tells, flat, openers, uniformParagraphs }.
   With rewrite on, stock phrases carried over from the draft count too, not only new ones. */
export function checkHumanStyle(draft, output, { rewrite = false } = {}) {
  const kept = rewrite ? Object.keys(aiTellCounts(unquoted(output))).filter(name => ALWAYS_REMOVE.has(name)) : [];
  const tells = [...new Set([...newAiTells(draft, output), ...kept])];
  const rhythm = sentenceRhythm(output), source = sentenceRhythm(draft);
  const flat = rhythm.variation != null && rhythm.variation < 0.3 && (source.variation == null || rhythm.variation < source.variation * 0.85);
  // Shape habits only count when the rewrite adds them: the writer's own style is never an error.
  const openers = repeatedOpeners(output), sourceOpeners = repeatedOpeners(draft);
  const leanOnOpener = openers.count > 0 && openers.count > sourceOpeners.count;
  const shape = paragraphUniformity(output), sourceShape = paragraphUniformity(draft);
  // Even paragraphs are only a fault when the draft was not already even; a rewrite may add or merge a paragraph.
  const uniformParagraphs = shape.uniform && !sourceShape.uniform;
  return {
    ok: tells.length === 0 && !flat && !leanOnOpener && !uniformParagraphs,
    tells, flat, variation: rhythm.variation,
    openers: leanOnOpener ? openers : { sentences: openers.sentences, word: '', count: 0 },
    uniformParagraphs, paragraphVariation: shape.variation
  };
}
