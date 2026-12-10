/* Viora Smart Response levels (server side).

   The website has sent `responseLevel` ("low" | "balanced" | "max" | "ultra") for a while, but until now the
   server ignored it and the only difference was one sentence inside `context.instructions`. This module makes the
   level a real, bounded server decision:

   - answer budget (max_tokens) per level, so Max and Ultra can finish a longer, reasoned answer;
   - wait for the provider's first response, longer for the careful levels;
   - the answer-quality review pass (a second model call) on for Max and Ultra;
   - a short server-side guide, so the level still applies when the browser does not send its own rule.

   It does NOT change: the model chain (that is Think Mode's job, think.js), the research depth (research depth changes what
   a request costs in credits, so it stays an explicit user choice), temperature, or any tool. Everyone's level is
   per-request only and nothing is stored.

   Simple questions stay fast: every level's guide says to answer a simple question in a few sentences, and Low
   answers with the review pass off. */

export const LEVELS = Object.freeze(['low', 'balanced', 'max', 'ultra']);

/* maxTokens: the answer budget for that level. flash has a smaller default budget today, so it keeps its own number.
   headerMs: how long the provider may take to send its first token. review: run the quality review pass. */
export const LEVEL_LIMITS = Object.freeze({
  low: { maxTokens: 1600, flash: 1200, headerMs: 12000, review: false },
  balanced: { maxTokens: 3072, flash: 2048, headerMs: 12000, review: false },
  max: { maxTokens: 3584, flash: 2560, headerMs: 20000, review: true },
  ultra: { maxTokens: 4096, flash: 3072, headerMs: 25000, review: true }
});

/* The highest budget any level may ask for. It is the ceiling the code already allowed with Think Mode (4096), so a
   level switch can never raise the output cost of one request beyond what a person could already get. */
export const MAX_ANSWER_TOKENS = 4096;
/* Think Mode already pays for a longer answer; a level never makes that smaller. */
export const THINK_FLOOR_TOKENS = 4096;
/* Image, audio and video requests keep the fixed budget the multimodal lanes already use. */
export const MULTIMODAL_TOKENS = 3072;

const SIMPLE_QUESTION_RULE =
  'A simple question still gets a short answer at every level: match the length to the request, not to the level.';

export const LEVEL_GUIDES = Object.freeze({
  low: [
    'RESPONSE LEVEL — LOW (server): answer in the fewest words that fully solve the request.',
    'Lead with the result. No extra sections, examples, background or restatement.',
    'Skip the self-check pass unless the question involves arithmetic, code or a factual claim you are unsure about.',
    SIMPLE_QUESTION_RULE
  ].join(' '),
  balanced: [
    'RESPONSE LEVEL — BALANCED (server): give the detail the request needs and nothing more.',
    'For multi-step or technical questions, check the important steps before you finish.',
    SIMPLE_QUESTION_RULE
  ].join(' '),
  max: [
    'RESPONSE LEVEL — MAX (server): work carefully before you answer.',
    'Cover the key steps and the edge cases that change the result, use a clear structure, and check calculations, code and factual claims by an independent route before you commit to them.',
    'Name any assumption that affects the answer, and say plainly what you could not check.',
    SIMPLE_QUESTION_RULE
  ].join(' '),
  ultra: [
    'RESPONSE LEVEL — ULTRA (server): plan before you write.',
    'Break the task into parts, weigh the realistic alternatives, cover edge cases, and verify facts, numbers and code before you finish.',
    'State the assumptions that matter and separate what you verified from what you infer. Do not write out private scratch work or a "thinking" section.',
    'Be thorough on a complex request, but never pad: no repeated conclusions and no generic summaries.',
    SIMPLE_QUESTION_RULE
  ].join(' ')
});

/** A level name from the request, or 'balanced' when it is missing or unknown. */
export function normalizeLevel(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return LEVELS.includes(name) ? name : 'balanced';
}

/**
 * Decide what the level does for one request. Pure: the caller applies the result.
 * `applied` is false for the Humanizer (a rewrite must keep the whole draft) and for an unknown assistant.
 */
export function planResponseLevel({ level, assistant, think = false, multimodal = false } = {}) {
  const requested = normalizeLevel(level);
  const plan = {
    requested,
    level: requested,
    applied: false,
    maxTokens: LEVEL_LIMITS.balanced.maxTokens,
    headerMs: LEVEL_LIMITS.balanced.headerMs,
    review: false,
    guide: '',
    reason: ''
  };
  if (!LEVEL_LIMITS[requested]) return plan;
  if (!['flash', 'search', 'math'].includes(assistant)) {
    plan.reason = assistant === 'humanize'
      ? 'The Writing Studio rewrites a whole draft, so the response level does not limit it.'
      : 'This assistant does not use response levels.';
    return plan;
  }
  const limits = LEVEL_LIMITS[requested];
  plan.applied = true;
  plan.guide = LEVEL_GUIDES[requested];
  plan.maxTokens = assistant === 'flash' ? limits.flash : limits.maxTokens;
  plan.review = limits.review;
  plan.headerMs = limits.headerMs;
  if (multimodal) {
    plan.maxTokens = MULTIMODAL_TOKENS;
    plan.review = false;
    plan.reason = 'Image, audio and video requests keep a fixed budget and no review pass.';
  } else if (think && plan.maxTokens < THINK_FLOOR_TOKENS) {
    plan.maxTokens = THINK_FLOOR_TOKENS;
  }
  plan.maxTokens = Math.min(MAX_ANSWER_TOKENS, plan.maxTokens);
  return plan;
}

/** The budget actually sent to the provider: the level cap, lowered by a client value, never raised by it. */
export function effectiveTokens(plan, requested) {
  const cap = Number.isInteger(plan?.maxTokens) ? plan.maxTokens : 0;
  return Number.isInteger(requested) ? Math.max(16, Math.min(cap, requested)) : cap;
}

/** The level this request really used, with the same honesty rules as thinkReport.js. `maxTokens` must be the value
    that was sent to the provider, not the level's cap. */
export function levelReport(plan, { review = false, maxTokens = null } = {}) {
  const applied = plan?.applied === true;
  const used = Number.isInteger(maxTokens) ? maxTokens : plan?.maxTokens;
  return {
    level: plan?.level || 'balanced',
    applied,
    maxTokens: applied ? used : 0,
    review: applied && review === true,
    researchDepth: 'unchanged',
    providerReasoningMode: false,
    ...(plan?.reason ? { note: plan.reason } : {})
  };
}
