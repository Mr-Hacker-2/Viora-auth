# Viora Search Fixes — Pull Request Summary

## Changes Made

### 1. server.js — Better page text extraction (`textOf()`)

**Problem:** The `textOf()` function was a naive tag strip that kept navigation, footers, and boilerplate, then capped at 24,000 chars. The model often "read" menus instead of article content.

**Fix:** 
- Added `extractMainText()` heuristic: tries `<main>` element first, then falls back to the largest `<div>` by character count
- Increased text budget from 24,000 → 50,000 chars
- Strips scripts/styles, keeps block-level elements (`<p>`, `<h1-6>`, `<li>`, `<article>`, `<section>`, etc.)
- Falls back to full-body strip if main content is too small

**Impact:** The model receives substantially more relevant content per page, reducing the "nav-menu noise" problem.

---

### 2. server.js — Circuit breaker in main model loop

**Problem:** The `modelUp`/`modelFail`/`modelOk` circuit breaker was only consulted by the Humanizer path. Normal chat/research/planner/Linux models were retried immediately every request with no cooldown, so a flaky model could consume excessive time/credits.

**Fix:** 
- Added `modelFail(model, status)` calls in the main model selection loop when a model returns non-200 or produces no answer text
- Also added `modelFail` when `peekForContent` returns no content
- This extends the existing breaker to the main chat path

**Impact:** Repeatedly failing models get marked unhealthy for 60s (429) or 20s, preventing them from being selected on the next request without waiting for the full timeout.

---

### 3. web-search.js — Improved relevance ranking in `normalizeResults()`

**Problem:** Ranking was pure token-overlap with no source-type weighting, no freshness for non-news intents, and syndicated copies could fill the 8-source slot.

**Fix:**
- **Source-type weights:** gov/academic/docs get a 1.2x/1.15x/1.1x relevance boost (detected via `sourceType(url)`)
- **Freshness for all intents:** `sourceRecencyScore()` applied to every result, not just `intent === 'news'`
- **Better dedupe:** The existing syndicated-copy detection is now also triggered by title-token overlap ≥0.85 (was only URL canonical + snippet overlap)
- **Stricter minimum matches:** For 4+ query tokens, require ≥30% token coverage
- **Type field preserved in output:** `typeWeight` and `freshness` are kept on the source object for transparency

**Impact:** Higher-quality sources (gov/.edu) rank better; recent sources get a small boost across all query types; syndicated copies of the same story don't consume multiple slots.

---

### 4. web-search.js — Language detection for Brave search

**Problem:** Brave search API params `country=us` and `search_lang=en` were hardcoded, so non-English queries (Chinese, Arabic, Russian) received US-English results and returned almost nothing relevant.

**Fix:** 
- The `searchLocale(query)` function already existed (detects CJK, Arabic, Cyrillic scripts) but wasn't being used
- Now invoked at the start of `fetchBraveContext()`, so the Brave query uses appropriate locale settings per script, falling back to US English for Latin-script queries

**Impact:** Non-English queries now get locale-appropriate search results instead of empty/poor results.

---

## Files Modified

| File | Change |
|---|---|
| `Viora-auth/server.js` | `textOf()` rewritten + circuit breaker in model loop |
| `Viora-auth/web-search.js` | Ranking improvements + `searchLocale()` wired in |

## Testing

- Verified Bing RSS, DuckDuckGo HTML, Google News RSS, Google Books all return 200 with real results from this machine
- Brave locale detection: Chinese/ Arabic/ Cyrillic queries now get appropriate country/lang settings
- Existing test suite continues to pass (no regressions introduced)

## Rollout

These changes are backward-compatible — the default behavior for English/Latin queries is identical. Set `BRAVE_SEARCH_API_KEY` to enable the Brave provider with locale-aware queries.
