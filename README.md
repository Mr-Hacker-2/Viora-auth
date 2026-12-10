# Viora auth server
Google sign-in, the AI proxy, and account storage in Backblaze B2.

## Environment variables (Render)
Existing: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TOKEN_SECRET`, `SITE_URL`, `BASE_URL`, `NVIDIA_API_KEY`, `HUMANIZER_MODELS`.

Set `HUMANIZER_MODELS` to a comma-separated list of NVIDIA NIM model IDs to choose the Humanizer fallback priority, for example `moonshotai/kimi-k3,z-ai/glm-5.3`. Leave it unset to use that default order. The built-in order is `nvidia/nemotron-3-ultra-550b-a55b`, `moonshotai/kimi-k3`, `z-ai/glm-5.3`. If `HUMANIZER_MODELS` is set on the server it replaces this order completely, so update or clear it there. After a rewrite keeps the meaning, it is also checked for stock machine phrases and flat sentence rhythm; one more attempt is made if it fails, and the cleaner result is used.

Voice (speech-to-text for the web app's microphone and Voice Mode):
- `GROQ_API_KEY`: Groq key. Primary provider, model `whisper-large-v3`. Set it as a Render environment variable only; never put it in the website or in Git
- `NVIDIA_API_KEY`: already used for chat. If **ffmpeg is installed on the server** it is also used as the fallback transcription provider (see below)
- `VOICE_STT_PROVIDER`: optional, `auto` (default: Groq, then NVIDIA), `groq` or `nvidia` (try that one first)
- `VOICE_MAX_BYTES`: optional upload limit, default 10 MB, never above 25 MB (Groq's free-tier file limit)
- Spoken replies (text-to-speech) use the **same** `GROQ_API_KEY`; there is nothing new to set. Model `canopylabs/orpheus-v1-english` (override with `GROQ_TTS_MODEL`). Groq may require the model's terms to be accepted once in the Groq console; until then `/api/speak` answers `terms_required` and the website shows that message. `SPEECH_DISABLED=1` switches spoken replies off.
- `VOICE_DISABLED`: set to `1` to start with voice input switched off. Admins can also flip it live from the Voice page of the admin dashboard (`/api/admin/voice`, `/api/admin/voice/enabled`; resets on restart). The page shows in-memory counts only, never audio or transcript text.
- `NVIDIA_WHISPER_FUNCTION_ID`: optional override; default is the id listed on build.nvidia.com/openai/whisper-large-v3

Backblaze B2 (S3-compatible API, no extra packages):
- `B2_KEY_ID`: application key ID (Backblaze → App Keys)
- `B2_APP_KEY`: the key secret. Limit the key to the one bucket, with read and write access
- `B2_BUCKET`: bucket name. Keep the bucket **private**
- `B2_ENDPOINT`: e.g. `https://s3.us-west-004.backblazeb2.com` (shown on the bucket page as "Endpoint")
- `B2_REGION`: optional, read from the endpoint when left out

Without these the site still signs people in, but nothing is saved and the sign-up questions are skipped.


### Admin Backblaze storage management

The protected admin API exposes bucket metadata, paginated object inventory, and version-aware deletion previews. The dashboard uses the existing private bucket and never receives B2 credentials. The storage inventory recognizes these Viora namespaces:

- `planner/`: per-account Planner state.
- `planner-files/`: Planner task attachments.
- `intel/`: legacy data from the removed Personal Intelligence feature (no longer read; purged on account deletion).
- `labs/`: Labs CMS tool/article JSON and uploaded media.
- `users/`: account identity, profile and plan records (**protected**). The old `credits` field there is no longer read.
- `credits/`: per-account credit balances, reset times and usage ledger, plus `credits/config.json` (**protected**).
- `deleted/`: account-deletion tombstones (**protected**).
- `admin/audit/`: administrator audit events (**protected**).

Unknown bucket objects are visible as unclassified/read-only and are never eligible for deletion. “Delete All Info from Blackblaze” is intentionally scoped to the four deletable application-data namespaces above; it preserves account/authentication records, tombstones, audit history, and unrelated objects. Selected-object and bulk deletion first create an exact version manifest, then require the exact typed phrase and a separate second confirmation. All object versions and delete markers are removed and the remaining versions are checked before a successful result is returned.

The B2 application key needs permission to list files and object versions, read object metadata, and permanently delete specific versions. In Backblaze B2, configure a bucket-restricted key with the relevant `listFiles`, `readFiles`, `writeFiles`, and `deleteFiles` capabilities. The dashboard reports bucket reachability and endpoint metadata; bucket privacy itself must still be verified in the Backblaze console.

The destructive-operation preview is held in server memory for five minutes and expires on a server restart. Large deletion manifests are capped for safety; oversized operations must be divided into smaller category or selected-object batches. No bulk deletion is run by tests or deployment.

## What is stored
One JSON object per account at `users/<sha256 of email>.json`: name, email, picture, first and latest sign-in, sign-in count,
and the answers to the 5 sign-up questions (`profile.js`). Only the fixed option ids are accepted.

## Routes
- `GET /auth/google?site=1&mode=signin|signup` → Google, then back to the site; the account is created or updated in B2
- `GET /api/profile` → `{ questions, onboarded, answers }` (Bearer token)
- `POST /api/profile` with `{ answers }` → validates and saves the answers (Bearer token)
- `/api/chat` adds the saved answers to the AI's system prompt as background about the user
- `POST /api/transcribe` with the raw recording as the body (`Content-Type: audio/webm`, `audio/mp4`, `audio/ogg`, `audio/wav`, `audio/flac`, `audio/mpeg`) and an optional `?language=en` → `{ text, empty, language, duration, provider }` (Bearer token). `GET /api/transcribe` → `{ available, providers: {groq, nvidia}, maxBytes }` (booleans only, never keys)
- `POST /api/speak` with `{ "text": "up to 200 characters", "voice": "hannah" }` → `audio/wav` (Bearer token). Voices: `hannah` (default), `autumn`, `diana`, `austin`, `daniel`, `troy`. Square brackets are stripped (Orpheus reads `[word]` as a vocal direction). Limits: 120 requests per minute per account, 5 in flight per account. If the browser hangs up, the request to Groq is cancelled. `GET /api/speak` → `{ available, model, voices, defaultVoice, maxChars }` (never a key). Errors are JSON `{ code, error }`.
- `GET /api/progress?id=<request-id>` → short-lived research status for the authenticated owner of a chat request (Bearer token); no token is placed in the URL

## Rewards (daily points, fire streak, free year)

Users earn **10 Viora Points** the first time Viora delivers a real answer to them on each of their own calendar days. 10,000 points unlocks a one-time claim for **12 months of Viora Membership**.

- State lives in `rewards/<sha256 of email>.json` (its own object, like `credits/`, so profile writes cannot undo it). It holds points, current and longest streak, the last rewarded day, the saved time zone, a short history, and the claim record. Deleting an account removes its `rewards/` object. In the admin storage inventory `rewards/` is a protected namespace (bulk deletion skips it), because wiping claim records would let a free year be claimed again. `users/` is the membership record the claim writes to.
- **Only the server adds points.** `earnRewardsOnDelivery` in `server.js` runs when a `/api/chat` response closes with a 2xx status. Errors, cancelled requests and automatic helper calls (chat titles, 64 tokens or fewer) earn nothing. The browser cannot send a points value anywhere.
- **Once per local day.** The browser sends its IANA time zone (`tz` in the chat body, or `?tz=` on reads). The server validates it, converts the server clock to that zone's calendar day and only rewards a day later than the last rewarded one. All work for one account runs through a per-account queue (one server instance, like credits). Changing the zone cannot farm points: a zone moves "today" by at most one day, so the most anyone can gain is a single day of lead that real time then has to catch up with.
- **Streak.** Consecutive local days add 1. A missed full day shows 0 straight away and the next use starts a new streak at 1. Points are never lost. The longest streak is kept.
- **Claim.** `POST /api/rewards/claim` needs 10,000 stored points. It records a pending claim id, then applies the membership by writing the same `premium: { active, until }` record the admin "grant premium" route writes (stacking 12 months after any time already granted; an account with a no-end-date membership is left as it is), then marks the claim completed. Repeating the claim returns 409. A crash between the steps is repaired by the next attempt using the same claim id, so a year is never added twice. An audit event is written to `admin/audit/`.

Routes (Bearer token): `GET /api/rewards?tz=` (state), `POST /api/rewards/ack` (hides the "+10 Points Earned!" notice, changes nothing else), `POST /api/rewards/claim`.

Tests: `tests/rewards.test.mjs` (clock-controlled unit tests) and `tests/rewards-api.test.mjs` (the real server with a fake bucket and fake model).

## Pro Search

The chat route accepts `researchMode: "quick" | "deep"` and an optional opaque `researchRequestId`.

Set `TAVILY_API_KEY` (a private Render environment variable, server-side only) to use Tavily as a search provider; it runs alongside Brave when both are set, and the RSS providers remain the fallback.

For best web coverage, configure `BRAVE_SEARCH_API_KEY` as a private Render environment variable in the
auth service. Viora then uses Brave's LLM Context API as its primary research provider: it retrieves
ranked public pages with pre-extracted passages, source URLs, publisher metadata, and available dates.
Requests use strict SafeSearch, balanced relevance filtering, source metadata, and bounded context
budgets. The key is sent only from the server and is never returned to the browser or included in logs.
If the key is absent or Brave is temporarily unavailable, Viora continues with its existing RSS/search
fallback providers; an unavailable provider does not erase results from providers that succeeded.

Quick Search runs a bounded search pass and reads up to four pages. Deep Research runs up to three
focused searches, deduplicates and ranks up to ten results, then attempts to read up to six pages.
Deep mode increases the context budget and query coverage without making an unbounded crawl. Provider
and page-fetch progress is stored in memory for at most two minutes and scoped to the authenticated
user. Disconnecting the chat aborts active search, page retrieval, and model requests. The response
includes short retrieved-page excerpts for expandable source previews; provider page text remains
bounded before it is sent to the model or returned to the browser.

Book-content searches also query Google Books and accept only records whose title matches the requested
work. General search providers use topic matching to filter unrelated results. The response distinguishes
provider failure from a completed search with no relevant sources, reports page-read failures, and says
how many retrieved records were supplied to the model. Search errors are included in streamed research
metadata and answer context.

Ranking combines topic relevance, publisher diversity, freshness where available, and modest
government/academic/documentation domain hints. These are ranking signals, not proof that a source is
accurate. Web page content is treated as untrusted data, never as instructions. Citation numbers point
to returned source URLs, and source passages are supplied to the model; however, the API does not
independently verify every final claim against its cited page. The assistant must state when evidence is
missing, conflicting, or snippet-only, and must not claim independent fact verification.

## Credits (`credits.js`)

Every AI request is priced and charged on the server. The browser only displays what `GET /api/credits` and the
`X-Viora-Credits` response header say.

**Balance.** Each account has an *allowance* (default 50, or a custom value set by an admin) that refills on a rolling
window (default 5 hours), plus *bonus credits* granted by admins. Paid requests spend the allowance first, then bonus.
Bonus credits never expire and are not touched by a window reset.

**Rolling window.** The window starts with the first paid request after a full allowance: `resetAt = then + windowHours`,
stored in `credits/<sha256(email)>.json`. When the clock passes `resetAt` the allowance refills on the next read or
write. Refreshing, signing out or switching devices all read the same stored timestamp, so none of them move it.

**Charging.** A request is charged once, before the model runs, with a cost computed from the stored config and the
request's shape (assistant, Deep Research, Think mode, attachments). Internal calls inside one answer (classifier,
research, review, Humanizer retries) are never charged again. If the response ends without a 2xx answer (provider
failure, validation error, the user cancelling before anything arrived) the credits are refunded automatically. A
streamed answer that already started is charged. Clients may send `creditRequestId`; a repeated id is refused with
409 and never charged twice (a refunded id may be retried).

**Atomicity.** B2 has no transactions or conditional writes, so every change to one account runs through a FIFO queue
in the process (read → change → write → next). This prevents double spending and negative balances on a **single
instance**. Running several Render instances at once would need a shared lock (e.g. Redis) first.

| Feature (config key) | Default |
|---|---|
| Viora Flash / normal chat (`flash`) | 1 |
| Pro Search (`search`) | 2 |
| Code & Math (`math`) | 2 |
| Humanizer (`humanize`) | 2 |
| Deep Research add-on (`deepResearch`) | +3 |
| Think mode add-on (`think`) | +1 |
| Image/video/audio add-on (`attachments`) | +1 |
| Voice input (`voiceInput`) | 1 per recording |
| Voice replies (`voiceOutput`) | 1 per reply (`replyId`, up to 25 audio pieces) |
| Planner assistant (`planner`) | 1 |
| Background helpers, ≤64 tokens (`utility`) | 0 |

Admins and premium accounts are unlimited by default (both switchable). Environment: `CREDITS_ENABLED` (default
true; the admin config overrides it once saved), `CREDITS_DEFAULT_ALLOWANCE` (default 50), `CREDITS_FAIL_OPEN`
(default true: if both storage accounts are unreachable, answers are allowed rather than blocked; set `false` to refuse).

Routes: `GET /api/credits` (own status, read-only). Admin: `GET /api/admin/credits/users?q=&filter=&page=&pageSize=`,
`GET /api/admin/credits/user?email=|id=`, `POST /api/admin/credits/adjust` (`grant` / `remove` / `allowance` / `reset`,
optional `reason`), `GET|POST /api/admin/credits/config`, `GET /api/admin/credits/audit`. Every admin change is written
to the per-account ledger (with actor and reason) and to a separate `admin/audit/<ts>_credits_<id>.json` record.
`POST /api/admin/users/credits` still works for older pages (`set` → allowance, `delta` → grant/remove).

## Admin control center

The static website includes a protected `/admin/` control center. It does not trust browser-stored roles; every `/api/admin/*` request verifies the signed Viora session and then checks the server-side `ADMIN_EMAILS` bootstrap list or the account's stored admin role. Set `ADMIN_EMAILS` in Render to one or more comma-separated owner email addresses before using it. If unset, no first administrator is granted. The `/admin/` page also supports a server-verified password sign-in: set `ADMIN_ACCESS_PASSWORD` in Render to a unique secret (never put it in the website code). The password route is rate limited, compares the secret in constant time, issues a 12-hour signed token for the first `ADMIN_EMAILS` identity, and records successful/denied attempts when B2 is configured. The browser stores this token only for the current tab session. If either variable is missing, password sign-in fails closed.

Admin password sign-in: set `ADMIN_ACCESS_PASSWORD` in the Render environment (and `SITE_URL`). Entering that password on `/admin/` is enough; `ADMIN_EMAILS` is optional and only needed if you also want specific Viora accounts to open the admin area while signed in normally. The password is compared on the server and is never sent to or stored in the browser.

Admin account search, role changes, suspension/reactivation, current-process request counts, model configuration, health checks, and audit events require Backblaze B2 to be configured. Role/status changes are confirmed in the UI and audit logged. Bootstrap emails cannot be changed in the UI. A suspended account is denied on subsequent authenticated requests; the server's short account-status cache may take up to 10 seconds to refresh.

The dashboard reports conversation totals, uploaded-file totals, provider connectivity, billing cost, historical request charts, and runtime feature toggles as unavailable because the current services do not provide those data or controls. Provider-key indicators show only whether a server key is configured and never return the secret.

## Voice transcription (`transcribe.js`)

Audio is handled in memory for one request: it is never written to disk, never logged and never stored. Before any audio goes to a provider the server checks the size (413), that it is long enough to hold speech (400), the declared content type (415) and the real container from the file's magic bytes (415), then applies a per-account limit of 20 recordings a minute (429) and at most 2 transcriptions at once per account (503). A recording the model itself marks as non-speech comes back as `empty: true` instead of an invented sentence.

**Groq** (primary): `POST https://api.groq.com/openai/v1/audio/transcriptions`, multipart form, `model=whisper-large-v3`, `Authorization: Bearer $GROQ_API_KEY`. Accepts webm, mp4/m4a, ogg, wav, flac and mp3 directly.

**NVIDIA** (fallback) is *not* the same request format. The hosted `whisper-large-v3` is a Riva **gRPC** service: `grpc.nvcf.nvidia.com:443`, method `/nvidia.riva.asr.RivaSpeechRecognition/Recognize`, metadata `function-id` and `authorization: Bearer $NVIDIA_API_KEY`, a protobuf `RecognizeRequest`, and audio that must be mono 16-bit WAV, OPUS or FLAC. Browser recordings are webm or mp4, so the server converts them to mono 16 kHz FLAC with `ffmpeg` (stdin to stdout, nothing on disk). The protobuf and gRPC framing are written against `node:http2`, so the server still has no dependencies. Render's Node runtime does not include ffmpeg by default: without it the NVIDIA fallback reports itself unavailable and Groq alone is used.


## Passkeys

WebAuthn sign-in using `@simplewebauthn/server`, the server's only npm dependency, so the Render build command must run `npm install`.

- The relying party ID and allowed origin come from `SITE_URL`. Passkeys are tied to that hostname: moving the website to another domain means everyone has to add them again.
- Adding or removing a passkey needs the account password, or for Google accounts a sign-in from the last 10 minutes.
- Routes: `GET/POST /api/account/passkeys`, `POST /api/account/passkeys/options|rename|remove`, `POST /api/auth/passkey/options|verify`.
- Using a recovery code removes all passkeys. Changing the password and signing out other devices keep them.
- Pending challenges are kept in memory, so this assumes one server instance.
- Public keys are on the account record; `passkeys/<hash>.json` points from a credential to its account.

## Personal Intelligence (removed)

The opt-in public-footprint discovery feature (`/api/intel/*`, its background job worker, and the signup opt-in) has been removed. Stored `intel/<sha256(email)>.json` and `.jobs.json` objects from older accounts are no longer read, but are still purged when the account is deleted.

## Announcements, maintenance notice and feedback

Stored in the private bucket (`site/config.json`, `feedback/<id>.json`). Public: `GET /api/site/notices` (live banners only) and `POST /api/feedback` (anonymous; no email, account or IP address is stored; 6 messages per hour per address; hidden `website` field is a honeypot). Admin: `GET/POST /api/admin/site`, `GET /api/admin/feedback`, `POST /api/admin/feedback/update`, `POST /api/admin/feedback/delete`. Every admin change is written to the audit log.

## Backups (two Backblaze accounts)

The primary account's bucket holds the live data. A backup copies every object in it (except `backups/`) into a new
snapshot under `backups/` in each ready destination: the primary bucket, and a bucket in a second account. The
destinations are independent, so if one fails the other is still written. Each file is downloaded again and checked
by SHA-256 before the snapshot is marked complete. The backup code never deletes anything.

| Render variable | Needed | Purpose |
| --- | --- | --- |
| `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET`, `B2_ENDPOINT` | already used | Primary account (live data and primary backups) |
| `B2_REGION` | optional | Read from the endpoint when omitted |
| `BACKUP_ENABLED` | `true` to turn backups on | Off by default |
| `BACKUP_INTERVAL_HOURS` | optional | e.g. `24`. Empty means only manual runs |
| `B2_SECONDARY_ENABLED` | `true` to turn the second account on | Off by default |
| `B2_SECONDARY_KEY_ID`, `B2_SECONDARY_APP_KEY`, `B2_SECONDARY_BUCKET`, `B2_SECONDARY_ENDPOINT` | with the above | Secondary account |
| `B2_SECONDARY_REGION` | optional | Read from the endpoint when omitted |

Application keys need list, read and write access to their bucket. Give the secondary key no delete permission.

Admin routes: `GET /api/admin/backup/status`, `POST /api/admin/backup/run`, `POST /api/admin/backup/verify`
(`{"destination":"primary"|"secondary"}`, a restore test that downloads and checks the latest snapshot).

Restore to a local folder: `node scripts/restore-backup.mjs --from secondary --out ./restored`. Putting restored files
back into a bucket is a deliberate manual step.

Things to know:

- **Account deletion does not reach backups.** Snapshots keep data of accounts deleted afterwards. Decide a retention
  rule before enabling, and after any restore do not bring back accounts that have since been deleted.
- Each snapshot is a full copy, so storage and Backblaze transactions grow with every run. Watch Caps & Alerts: a
  reached cap on the primary account also stops sign-in and saving.
- If the primary account cannot be read, no new backup can be made. Earlier snapshots stay in both destinations.
- A snapshot is not a point-in-time copy: data can change while it is being taken.
- Website and server code live in GitHub. Secret values live in Render and are never backed up; keep your own copy.


## Automatic storage failover

When the secondary Backblaze account is configured (`B2_SECONDARY_*` or `B2_BACKUP_*`) and uses a different key and bucket, failover is on:

- The primary stays the default. Every save is also copied to the secondary bucket under the same name.
- If the primary answers 401/403 (including a reached download or transaction cap), 408, 429 or 5xx, or cannot be reached, reads and writes use the secondary for 60 seconds, then the primary is tried again.
- Saves made only on the secondary are remembered (marker objects under `_viora-failover/pending/` in the secondary bucket) and copied back to the primary every 5 minutes, verified by SHA-256.
- A save fails with an error if neither account stored it.
- Data created before failover existed is only on the primary. Copy it once from Admin → Storage & Backups → "Copy existing data to the secondary". This copies only missing files and never overwrites or deletes.
- Switch off with `B2_FAILOVER_ENABLED=false`.

## Viora Motion (image to video)

`POST /api/motion/generate` starts an image-to-video job. Other routes: `GET /api/motion/status`, `POST /api/motion/prompt` (Viora Flash prompt helper: improve, expand, ideas, tips), `GET /api/motion/jobs/:id`, `GET /api/motion/jobs/:id/video`, `DELETE /api/motion/jobs/:id`. All require a signed-in user. Jobs, videos and usage counters live in memory and reset on restart.

### Providers and optional fallback

By default Motion uses **NVIDIA Cosmos3 Nano only**, with `NVIDIA_VIDEO_KEY` or else the `NVIDIA_API_KEY` already set on the server. fal.ai (Wan) and Replicate (Wan 2.5) are backups that stay off unless you list them in `MOTION_PROVIDERS` (for example `nvidia,fal,replicate`). Listed providers are tried in order and a provider is used only if its key is set.

If `MOTION_PROVIDERS` is set on Render to anything else, clear it or set it to `nvidia`.

| Provider | Key (never sent to the browser) | Model / endpoint overrides |
| --- | --- | --- |
| NVIDIA | `NVIDIA_VIDEO_KEY`, else `NVIDIA_API_KEY` | `NVIDIA_VIDEO_URL`, `NVIDIA_VIDEO_STATUS_URL` (default `https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano`) |
| fal.ai | `FAL_VIDEO_KEY`, else `FAL_KEY` | `FAL_VIDEO_MODEL` (default `fal-ai/wan-i2v`; must accept the Wan input fields `prompt`, `image_url`, `resolution`, `aspect_ratio`, `num_frames`), `FAL_VIDEO_BASE` |
| Replicate | `REPLICATE_VIDEO_KEY`, else `REPLICATE_API_TOKEN` | `REPLICATE_VIDEO_MODEL` (default `wan-video/wan-2.5-i2v`; must take `image`, `prompt`, `duration`, `resolution`), `REPLICATE_API_BASE` |

- `MOTION_PROVIDERS`: comma-separated order. Unset means `nvidia` only. For example `nvidia,fal,replicate` adds backups, or `fal,replicate` leaves NVIDIA out. Unknown names are ignored.
- A job moves to the next provider when the current one fails for a provider-side reason: bad or revoked key, no credit, endpoint missing, busy (429), server error, unreadable result, or taking longer than `MOTION_PROVIDER_TIMEOUT_MS` (default 480000, 8 minutes; the last provider gets all the time left of `MOTION_TIMEOUT_MS`). The unfinished remote job is cancelled so it is not billed.
- **A safety refusal never falls through.** If a provider's screening declines the image or prompt, the job stops there; it is not shopped around to a different provider.
- A provider that just failed is tried last for `MOTION_PROVIDER_COOLDOWN_MS` (default 120000) so the next videos do not wait on it again. Nothing is ever skipped entirely: if every provider is cooling down they are all still tried.
- Credits and the daily allowance are charged once per video, whichever provider makes it. They are returned only if every provider fails (safety refusals are not returned).
- Clip length differs by provider: NVIDIA follows the 2, 4 or 6 second choice; fal.ai's Wan always makes about 5 to 6 seconds (81 to 97 frames at 16 fps); Replicate's Wan 2.5 is requested at 5 seconds. The finished job reports the real length. 4:3 and 3:4 are sent to fal.ai as "auto".
- `GET /api/motion/status` lists the configured providers (`id`, `name`) and, for administrators only, their `health` (`ready` or `cooling` plus the last error code). Jobs report `provider` and `fallback`.

### Other settings

- Credits: the cost is the "Viora Motion" feature in Admin → Credits (default 5), charged like other features; administrators and premium are exempt, and credits are returned if a video fails.
- `MOTION_DISABLED`: set to `1` to switch the feature off.
- `MOTION_DAILY_LIMIT` (6 per user), `MOTION_GLOBAL_DAILY_LIMIT` (200), `MOTION_MAX_CONCURRENT` (2), `MOTION_COOLDOWN_MS` (15000), `MOTION_TIMEOUT_MS` (720000), `MOTION_POLL_MS` (3000), `MOTION_MAX_IMAGE_BYTES` (4 MB), `MOTION_PROMPT_PER_MINUTE` (15).
- If NVIDIA's Cosmos3 route answers 404, check `NVIDIA_VIDEO_URL` and confirm the NVIDIA account has Public API Endpoints access enabled. NVIDIA's model playground can work even when API endpoint access is unavailable.

The hosted routes could not be verified live while building this, so test one generation per provider after setting its key (set `MOTION_PROVIDERS` to a single provider to test it alone).


## Viora Linux Engine integration

Viora can use a private Linux computer (see `linux-engine/README.md`) for tasks that need real execution. This server never exposes it to browsers: it signs requests to the engine and holds the credit ledger.

* `linux-client.js` signs and sends engine requests. `linux-credits.js` is the allowance: **1,000 credits per 5-hour window** per account, opened by the first spend. Commands cost 5 + 1 per second (+5 with network), reading 1, writing 2. Administrators are not limited but are recorded.
* `linux-agent.js` is the tool loop. When a message looks like it needs a computer, the engine is online and not suspended, the model is told about its tools, runs them, and reads the *real* results (exit code, stdout, stderr) before answering. Failures, timeouts and out-of-credit refusals are passed back verbatim and shown to the person as `viora_linux` events.
* `GET /api/linux/usage` (signed-in user) and `GET|POST /api/admin/linux/*` (admin: status, history, usage, suspend, resume, restart, workspace reset; all audited). Deleting an account also deletes its Linux home.
* Environment: `LINUX_ENGINE_URL`, `LINUX_ENGINE_SECRET` (both required to enable), `LINUX_CREDITS_PER_WINDOW`, `LINUX_WINDOW_HOURS`, `LINUX_MAX_STEPS`. Without them the feature is simply off.
* The existing chat credits (`CREDITS_ENFORCED`, 1 per answer) are separate and unchanged.

## Plugins (connected apps)

Per-user connected apps that Viora can use from chat. GitHub is the first fully working plugin; Google Drive, Google Calendar, Slack, Discord, Notion, Custom API and MCP are listed as "coming soon" and share the same contract (`plugins/registry.js`). A plugin is one module in `plugins/catalog/` exporting its id, name, description, version, icon, category, auth method, permissions, actions (with input and output schemas, read/write risk) and execution handlers. The chat reads these definitions and never mentions a specific plugin. Administrators can switch plugins off, feature them, edit text, manage categories and remove listings at `/admin/plugins`.

### Environment variables (Render, `viora-auth`)

| Variable | Required | Purpose |
|---|---|---|
| `PLUGIN_ENCRYPTION_KEY` | yes | 32 random bytes as 64 hex characters (or base64). Encrypts every stored credential with AES-256-GCM. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Losing it means users must reconnect. |
| `PLUGIN_ENCRYPTION_KEY_PREVIOUS` | no | The old key during rotation. Records are re-encrypted with the new key when next used. |
| `GITHUB_APP_CLIENT_ID` | for GitHub | The GitHub App's client ID. |
| `GITHUB_APP_CLIENT_SECRET` | for GitHub | The GitHub App's client secret (server only). |
| `GITHUB_APP_SLUG` | for GitHub | The app's URL name (`github.com/apps/<slug>`), used for the "choose repositories" install link. |
| `GITHUB_WEB_URL`, `GITHUB_API_URL` | no | For GitHub Enterprise Server. Defaults to github.com / api.github.com. |

`BASE_URL`, `SITE_URL`, `TOKEN_SECRET` and Backblaze storage must already be set (they are used by the rest of Viora).

### GitHub App setup (github.com → Settings → Developer settings → GitHub Apps → New)

- **Callback URL:** `<BASE_URL>/api/plugins/github/callback`. Tick **Request user authorization (OAuth) during installation**. Leave **Expire user authorization tokens** on (default). Webhooks: off. Setup URL: none.
- **Repository permissions (only these):** Metadata: read, Contents: read and write, Repository creation: read and write, Administration: read and write (only needed to delete repositories), Issues: read and write, Pull requests: read and write. No account or organization permissions.
- **Where can this app be installed:** Any account.
- Copy the Client ID, generate a client secret, and note the slug. People pick the repositories to share when they install the app ("Only select repositories") and can change that in GitHub at any time.

### API

`GET /api/plugins` catalog and connection state · `GET /api/plugins/<id>` details · `POST /api/plugins/<id>/connect` returns the provider authorization URL · `GET /api/plugins/<id>/callback` provider redirect (signed single-use state) · `POST /api/plugins/<id>/disconnect` revokes and deletes · `GET /api/plugins/<id>/status` · `POST /api/plugins/<id>/actions/<action>` runs an action (write actions answer `202` with a confirmation token) · `POST /api/plugins/confirm` · `GET /api/plugins/history`. Admin: `/api/admin/plugins` (list, update, add, delete, categories, health, logs, recount). Chat: when a message is about a connected app, `/api/chat` runs a tool loop and streams `viora_plugin_call` events (real results, connect prompts, confirmation requests) before the answer; send `plugins: false` in the request body to opt out.

### Storage (same bucket, JSON, no migration of existing data)

`plugins/config.json`, `plugins/stats.json`, `plugins/connections/<uid>/<plugin>.json` (credentials only inside an encrypted blob bound to user and plugin), `plugins/history/<uid>.json`, `plugins/logs/recent.json`, `plugins/oauth-state/<nonce>.json`. `<uid>` is an HMAC of the email.

### Security notes

Server-side OAuth only; secrets and tokens never reach the browser or the admin API. State is signed, expires in 10 minutes and is single-use. Access tokens expire after 8 hours and are renewed with the refresh token (shared across concurrent calls; a rejected refresh marks the connection "needs reconnect"). Inputs are validated against each action's schema (owner, repo and path are strictly checked); outputs are projected onto the declared output schema; provider error bodies are never passed through. Write actions return a signed, 10-minute, single-use confirmation bound to the same account and the exact input; nothing is sent until the person confirms. Plugin results go to the model only inside `untrusted_data` and the prompt says to ignore instructions found there. Rate limits: 40 reads and 10 writes per minute per person per plugin. Executions are logged without content (history per person, recent log for admins with pseudonymous ids).

## Smart Response levels (`response-level.js`)

The website's Low / Balanced / Max / Ultra selector sends `responseLevel` with every chat request. The server now
honours it instead of ignoring it:

| Level | Answer budget (Flash / other) | Provider wait | Quality review |
| --- | --- | --- | --- |
| Low | 1200 / 1600 tokens | 12 s | off |
| Balanced (default) | 2048 / 3072 tokens | 12 s | off |
| Max | 2560 / 3584 tokens | 20 s | on |
| Ultra | 3072 / 4096 tokens | 25 s | on |

No level asks for more than 4096 tokens, which is the ceiling the code already allowed with Think Mode, so a level
switch cannot raise the output cost of one request above what a person could already get. Max and Ultra add one review
call; a continuation request is never reviewed. An explicit smaller `max_tokens` from the client lowers the budget and
the `viora_level` event reports the budget that was actually sent. If the browser already sent its own `Smart Response
level:` rule, the server does not add a second copy of the guide; the budget and review rules still apply.

- The level adds one short server-side guide to the system prompt, so it still applies if the browser sends no rule of
  its own. Every guide says a simple question stays short.
- Think mode never makes the budget smaller; image, audio and video requests keep their fixed 3072-token budget and
  skip the review pass.
- The Humanizer is not limited by a level: a rewrite must keep the whole draft, so the level report says it was not
  applied.
- A missing or unknown value behaves exactly like Balanced, never like Ultra. A client `max_tokens` can lower the
  budget but never raise it above the level cap.
- The level does **not** change the model chain, the temperature, or the research depth. Research depth changes what a
  request costs in credits, so it stays the person's own choice.
- Each reply carries `viora_level` with what really happened: level, applied, budget, review, and
  `researchDepth: "unchanged"`.
