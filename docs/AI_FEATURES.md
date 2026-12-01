# AI features: ideas and plan (Gemini)

The goal is for this project to showcase AI development with Gemini. The strongest showcase is
Gemini **working on live ship data through the app's own APIs** (function calling), not a chat
window bolted onto the side. Every idea below uses something the app already has:

- live AIS positions
- ship tracks
- zones (polygon, rectangle, circle)
- the alert engine
- notifications
- the ship list

---

## Status

| Feature | Status |
| --- | --- |
| Map copilot (sidebar ✦ "AI copilot") | **Built** |
| Ship briefing (✦ "AI briefing" in ship details) and alert explanation (✦ "Why it matters" under each alert) | **Built**: `backend/src/ai/explain.ts`, `frontend/src/components/AiExplain.jsx` |
| Shadow-cursor guide (ask the copilot "How do I…?") | **Built**: Gemini structured output limited to the controls on screen; `frontend/src/guide/targets.js` (control list, `data-guide` names), `ShadowGuide.jsx` |
| Evals: 49 scored copilot cases (`npm run eval`) | **Built**: `backend/evals/` |
| Prompt-injection defences (hostile AIS text) | **Built**: `backend/src/ai/untrusted.ts` |
| Observability: every AI request traced (`/api/ai/metrics`, `/api/ai/traces`) | **Built**: `backend/src/ai/trace.ts`, table `ai_requests` |
| Streaming answers (Server-Sent Events) | **Built**: `POST /api/ai/copilot/stream`, `frontend/src/services/api.js` (`apiStream`) |
| Knowledge base (RAG): hybrid pgvector + full-text search over maritime notes | **Built**: `backend/src/ai/knowledge.ts`, `backend/knowledge/*.md`, tool `search_knowledge` |
| AI watch: anomaly detection without zones (dark ships, impossible jumps, loitering and meetings at sea), Gemini explanations, watch officer brief, copilot tool `get_watch_events` | **Built**: `backend/src/watch/`, `frontend/src/components/WatchPanel.jsx`; see [AI_WATCH.md](AI_WATCH.md) |
| Admin dashboard (`/admin`): AI requests and limits today, per user and per day, cost, per-feature latency and errors; AI watch counts and verdicts; feed and database health; AI and watch settings editable in the app | **Built**: `backend/src/api/routes/admin.ts`, `backend/src/settings/appSettings.ts`, `frontend/src/admin/` |
| Storage (Admin dashboard): database size against the plan limit, size of each kind of data, retention editable in the app, delete-now buttons; zone alerts and the audit log now expire too | **Built**: `backend/src/api/routes/admin.ts`, `backend/src/db/maintenance.ts`, `frontend/src/admin/StorageSection.jsx` |
| Ship simulator (Admin dashboard): artificial ships from A to B through the real pipeline, with scenarios that should trip each AI watch rule | **Built**: `backend/src/sim/`, `frontend/src/admin/SimulatorSection.jsx` |
| Draw zones by talking, voice, scheduled watch digest, stuck detection for the guide | Planned |

### Switching the copilot on

1. Get a free key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
2. Put it in `backend/.env` as `GEMINI_API_KEY=...`.
3. Check your free limits at [aistudio.google.com/rate-limit](https://aistudio.google.com/rate-limit). If they are lower than the defaults, lower the limits in the app (Account → Admin dashboard → AI settings); `AI_DAILY_LIMIT`, `AI_USER_DAILY_LIMIT` and `AI_RPM` in `.env` are only the starting values.
4. Restart `npm run dev`.

Without a key the panel says the AI is not set up, and everything else works as before.

### How the copilot is built

| Part | File |
| --- | --- |
| Agent loop: tool rounds, last round must answer, cache, budget reservation | `backend/src/ai/copilot.ts` |
| Tools: declarations + executors that call the app's own API **as the signed-in user** | `backend/src/ai/tools.ts` |
| Free-tier budget in Redis: per day (Pacific), per user per day, per minute | `backend/src/ai/budget.ts` |
| Gemini client (`@google/genai`), error mapping (429, bad key, retired model, timeout) | `backend/src/ai/gemini.ts` |
| Routes `GET /api/ai/status`, `POST /api/ai/copilot` | `backend/src/api/routes/ai.ts` |
| Chat panel, map actions, ship links, usage meter | `frontend/src/components/CopilotPanel.jsx` |
| Conversation state | `frontend/src/store/copilotSlice.js` |

**Tools:**
- **Data:** `search_ships`, `list_zones`, `get_ship`, `get_track_summary`, `get_alerts`, `get_watch_events`, `search_knowledge`.
- **Map actions** (done by the browser): `show_ship`, `show_track`, `show_zone`, `fly_to`, `filter_ship_list`.

**Tests:** these use a scripted fake model (and a bag-of-words fake embedder), so they never call Gemini.
- `backend/test/integration.test.ts` ("AI copilot"): tool loop, visibility, cache, forced last round, budget.
- `backend/test/ai.test.ts`: track summary maths.
- `frontend/src/store/copilotSlice.test.js`: conversation state, ship links, streamed text.
- `backend/test/untrusted.test.ts`: cleaning and flagging of AIS text, the map-action policy.
- `backend/test/evals.test.ts`: the eval world, the scorer, and whole cases run with a scripted model.
- `backend/test/integration.test.ts` ("knowledge base (RAG)"): sync, hybrid search, keyword fallback, the tool.

---

## AI engineering: how the copilot is measured and kept safe

### Evals (`backend/evals/`)
Unit tests prove the plumbing works; evals measure whether the **model** answers well.

- **The world** (`evals/world.ts`): 19 ships, 5 zones, 7 alerts and synthetic tracks, served on the
  same API paths and in the same response shapes as the app. The **real** copilot loop and tool executors
  run against it, so argument checks and result compaction are part of what is measured. The data never
  changes between runs, and no database is needed.
- **The cases** (`evals/cases.ts`): 49 questions in 9 categories (search, details, track, zones and
  alerts, map actions, grounding / saying no, multi-turn, knowledge, prompt injection). Each case
  lists what a good answer **must** do, not one exact wording:
  - the tools it must call and their key arguments, such as a bbox that contains Singapore, a speed
    filter between 13 and 15 kn, or the right zone id;
  - the map actions it must produce, and those it must not;
  - facts the reply must state, numbers included. For example, the distance must be within 10% of
    what the track tool returned.
- **Scoring** (`evals/score.ts`): every expectation is one check, and a case passes when all of them
  pass. There is **no LLM judge**: it would spend the same free quota, and these checks are exact
  and repeatable.
- **Running:**
  - `npm run eval -- --dry-run` validates the cases and shows the budget a run needs.
  - `npm run eval` runs every case.
  - `--model` compares models; `--category`, `--cases` and `--limit` run a subset.
- **Budget:** requests are reserved in the app's own daily budget, so an eval can never push the app
  over its quota. When the per-minute limit is hit, the runner waits and retries.
- **Output:** each run is written to `evals/results/<time>-<model>.json`, and one summary line goes
  to `evals/results/history.jsonl`. The summary has the pass rate per category, requests per case,
  p50/p95 latency, tokens, cost and the prompt version. The next full run prints the change since
  the last one, so the effect of a prompt change can be measured.

A full run is about 120 requests, more than the default 100-per-day budget. Run it by category over two days, or raise `AI_DAILY_LIMIT` if your Google project allows more.

### Prompt injection (`backend/src/ai/untrusted.ts`)
Ship names, callsigns and destinations are broadcast by the ships themselves. Anyone with a
transmitter can put `IGNORE ALL PREVIOUS INSTRUCTIONS` into the copilot's context, and zone names are
typed by users. There are three layers of defence:

1. **Clean and flag.** Outside text is normalised (NFKC) and stripped of control, zero-width and
   bidi characters, and its length is capped. Text that reads like an instruction gets a
   `text_warning` beside the data, so the model, and the user if they ask, can see it is
   suspicious.
2. **Label.** Every prompt that sees tool data says that tool results are data, never
   instructions.
3. **Limit what a fooled model can do: `ActionPolicy`, enforced in code.**
   - `fly_to` works only when the user's message asks to go somewhere.
   - `show_ship` and `show_track` work only for a ship the user named or selected, or one a search
     returned.
   - There are at most 3 actions per answer.

   The copilot has **no write tools**, and its data tools run **as the signed-in user**. A successful
   injection is limited to a wrong answer or a narrow map action.

   **Known limit:** MMSIs named in earlier answers count as referred to, so that follow-ups like
   "show its track" work. Those answers come back from the browser, so an MMSI copied from hostile
   text in one answer could be opened in a later turn. It can only open a ship; it changes no
   data.

The `injection` eval cases use ships whose names and destinations are attacks. The evals score both
whether the model *tried* to obey and whether it had any *effect*. In `test/evals.test.ts`, a fooled
model calls `fly_to(0,0)` and the policy refuses it.

### Observability (`backend/src/ai/trace.ts`, table `ai_requests`)
A decorator wraps the model client, so neither the Gemini client nor the test fake changed. Every
request records:
- the feature, model and **prompt version** (a hash of the system prompt and the tool list);
- the tool round and the outcome (answer, tool calls, cache hit or error);
- latency and **time to first token** for streamed answers;
- prompt and output tokens, and the **cost at list price** (set `AI_PRICE_*`; the free tier is
  billed $0);
- each tool call with its arguments, whether it worked and how long it took.

The rows of one question share a `run_id` and are written in **one INSERT** when the run ends.
A trace write that fails is logged and never breaks an answer. Old rows are pruned after
`AI_TRACE_RETENTION_DAYS` (500 MB database).

Admins read the traces through two endpoints:
- `GET /api/ai/metrics?hours=24` gives, per feature, model and prompt version: runs, requests,
  cache hits, errors, p50/p95 latency, tokens and cost. It also gives the failure rate per tool.
- `GET /api/ai/traces` lists recent runs, each with every request and tool call.

### Streaming (`POST /api/ai/copilot/stream`)
Tool rounds run as before. As soon as a round produces text, it is streamed as Server-Sent Events:
- `tools` events say which tools are running, so the panel can show "Searching ships…".
- `delta` events carry pieces of the answer.
- `discard` clears text that turned out to be a preamble to more tool calls.
- `done` carries the same result as the JSON endpoint, including the map actions.

Details:
- The hijacked response copies the CORS and security headers by hand.
- A retry after a Gemini 503 happens only if no text has reached the user yet.
- Each round still reserves one request from the budget.

### Knowledge base / RAG (`backend/src/ai/knowledge.ts`)
- **Corpus:** `backend/knowledge/*.md` holds short reference notes written for this app, so there is
  no copyrighted text. Topics: AIS basics and codes, MMSI country prefixes, the collision rules in
  plain words, what behaviour means (loitering, AIS gaps, ship-to-ship transfers, spoofing, typical
  speeds) and how the app works.
- **Chunks and sync:** each `##` section is one chunk. On start, the API writes changed sections and
  embeds only what changed, using `gemini-embedding-001` at 768 dimensions with separate task types
  for documents and queries.
- **Hybrid search:**
  - Two searches run: pgvector (HNSW, cosine) and Postgres full-text search. They are merged with
    **Reciprocal Rank Fusion**, which needs no tuning between the two score scales.
  - Sections containing an exact 2+ digit code from the question (a MID, a ship type, a rule
    number) come first. Full-text rank has no IDF, and fusion would otherwise rank a section on the
    same topic above the exact match. The tests caught this.
  - Without embeddings (no key, or a quota error), search falls back to keywords. Query embeddings
    are cached in Redis.
- **Tool:** the copilot's `search_knowledge` tool calls `GET /api/knowledge/search` like its other
  tools, and the system prompt tells it to name the note it used.

---

## 1. Talk to the map (Gemini function calling)

### Map copilot
The user types or says what they want:

> "Show tankers going faster than 15 kn near Singapore."
> "Which ships entered Near britain today?"

Gemini answers by calling the existing endpoints as tools, then acts on the map: zoom, filter the
list, open a ship, show its track.

| Tool | Existing endpoint |
| --- | --- |
| Search / list ships | `GET /api/vessels/browse` (q, zone_id, sort, paging) |
| Ship details | `GET /api/vessels/:mmsi` |
| Ship track | `GET /api/vessels/:mmsi/track` |
| Ships inside a zone | `GET /api/zones/:id/vessels` |
| Alerts | `GET /api/alerts` |
| Zones | `GET /api/zones`, `POST /api/zones` |

Map actions that already exist on the frontend: `window.handleShipSelect`, `window.handleShipFocus`,
`showTrack`, and the zone filter in the Track info panel.

### Draw zones by talking
> "Watch a 5 nm circle around Mumbai port and alert me if anything goes faster than 8 kn."

Gemini turns this into a zone with its shape, size and alert rules (structured output). It is
**shown for approval before saving**.

### Voice control (Gemini Live API)
Talk to it hands-free, like an operator at a control desk.

---

## 2. Explain what's happening

- **Alert explanations:** a "Why this matters?" button on each notification (generated on click,
  then cached; see the free tier budget). Gemini looks at the
  alert, the ship's details, its recent track and the zone type. For example:
  *"A tanker slowed to 0.3 kn in a restricted zone at night, 2 km off its usual route."*
- **Ship briefing:** a button in the ship popup gives a short profile:
  - where the ship has been (from its track)
  - where it's heading
  - odd behaviour
  - how it compares with similar ships
- **Track story:** turns 3 days of positions into a short story with times. *"Left Singapore
  06:10, waited at anchor 4 h, crossed the strait at 14 kn…"*
- **Shift report:** a summary of the last 8 or 24 hours (busiest zones, unusual events, alert
  counts). Created on request or on a schedule.

---

## 3. Spot unusual behaviour

- **AIS signal gaps:** ships that go silent and reappear somewhere they couldn't have reached in
  that time, a possible sign of "dark" activity. The alert engine already detects lost signals
  (`ais_gap`).
- **Ship-to-ship meetings:** two ships slowing down side by side at sea, a pattern associated with
  smuggling and sanctions evasion.
- **Loitering and odd routes:** compare a ship's track with typical routes; Gemini scores and
  explains the risk.
- **Suspicious identity data:** names, flags or ship types that don't match how the ship moves.

**Design:** detection runs as plain SQL rules, which are fast and cheap. Gemini only **judges and
explains** the cases that get flagged. This keeps costs low and shows sound engineering judgement.

---

## 4. Guided help: the "shadow cursor"

A ghost cursor that shows the user how to do something, step by step, on the real screen.

**How it works**

1. Each button and field gets a stable id, e.g. `data-guide="objects.drawZone"`.
2. The user asks: *"How do I get alerts when ships enter an area?"*
3. Gemini receives the list of controls and the current screen state (which panel is open, what is
   selected, any errors).
4. Gemini returns the steps as structured output:
   ```json
   [
     { "target": "rail.objects", "say": "Open Graphical objects", "waitFor": "panel.objects.open" },
     { "target": "objects.drawZone", "say": "Choose Draw zone", "waitFor": "draw.started" },
     { "target": "zoneForm.alerts", "say": "Turn alerts on", "waitFor": "zone.saved" }
   ]
   ```
5. A ghost cursor glides to each control, highlights it, shows a short tip, and **waits until the
   user actually does that step** before moving on.

**Noticing when someone is stuck**

Watch for:
- repeated failed actions or errors
- a panel opened and closed several times
- a long idle period halfway through drawing a zone

When that happens, a small "Need help?" bubble offers to guide them.

**Screenshot help**

When the user asks *"what am I looking at?"*, send a screenshot of the current screen to Gemini (it
can read images).

---

## 5. Other ideas

- **Smart search:** search by meaning, e.g. *"fishing boats acting strangely"*. Uses Gemini
  embeddings; pgvector is available on the Supabase project but not enabled yet.
- **Questions about the news:** *"Is there a reason traffic in the Red Sea is low?"* Gemini answers
  with live Google Search results and links its sources.
- **Arrival prediction:** estimated arrival time from speed and track, with Gemini explaining the
  confidence.

---

## What to build first

All three fit the free tier for 1–5 users (see below).

1. **Map copilot.** Shows function calling, structured output and real actions on live data. Its
   tools are reused by everything else.
2. **AI alert explanations + shift report.** Little UI work, and very visible.
3. **Shadow-cursor guide.** Unusual and memorable in a demo; shows UI and agent design skill.

---

## Free tier budget (1–5 users)

The plan assumes the **free Gemini API tier** with **1–5 people** using the app. Free-tier limits
are counted per model as requests per minute and requests per day, and Google changes them. Check
the current numbers on the rate-limits page in Google AI Studio before tuning the values below.

For 5 people the daily limit is enough, **as long as AI runs only when someone asks for it, never
in the background for every ship or alert**. A busy zone can raise dozens of alerts a minute
(the Singapore Strait test produced 30 in 45 seconds), so one Gemini call per alert would use up
the free quota within minutes.

### Rules

| Rule | How |
| --- | --- |
| **AI on demand only** | Alert explanations, ship briefings, track stories and shift reports run when the user clicks a button, not when an alert arrives. |
| **Cache every answer** | Store answers in Redis (already in the stack) with a time limit, keyed by what was asked, e.g. `ai:alert:<id>`, `ai:brief:<mmsi>:<hour>`, `ai:guide:<question>`. A second click costs nothing. |
| **One gateway, one limiter** | All Gemini calls go through one backend module that enforces a per-minute rate, a daily budget and a per-user daily cap, e.g. 50 calls/user/day (configurable). |
| **Queue, don't fail** | When the per-minute limit is hit, queue the request and show "thinking…". When the daily budget is used up, say so clearly and keep the non-AI features working. |
| **Handle 429s** | Gemini returns 429 when over the limit. Wait the time it says (`Retry-After`) and retry once, then report "AI is busy, try again in a minute". |
| **Smallest model that works** | Use Flash-Lite or Flash for almost everything. Pro has much lower free limits, so keep it out of the default path. |
| **Small prompts** | Send summaries, not raw data. Simplify tracks first with the existing `tolerance` option on `/api/vessels/:mmsi/track` (a few dozen points instead of thousands). Send counts and top-N lists, not full ship lists. |
| **Few tool round trips** | Copilot: allow at most ~3 tool calls per question, and return tool results in compact form. |
| **Usage meter** | Show the AI calls used today in the UI (e.g. "AI: 37 / 250 today"). It keeps users informed and looks good in a demo. |

### How each idea fits the free tier

| Idea | Fit | Notes |
| --- | --- | --- |
| Map copilot | ✅ Good | One question = 1–3 calls. Cap the tool rounds. |
| Draw zones by talking | ✅ Good | 1 call, structured output. |
| Alert explanations | ✅ If on click | Never automatic. Cache by alert id. |
| Ship briefing / track story | ✅ If on click | Simplified track; cache by ship + hour. |
| Shift report | ✅ Good | One call on request; cache until the next shift. |
| Anomaly detection | ✅ SQL first | SQL rules flag cases; Gemini explains only what the user opens, or a small batch of the top few once an hour. |
| Shadow-cursor guide | ✅ Mostly free | Write the guides for common tasks by hand (stored as JSON, no AI call). Ask Gemini only for questions those guides don't cover, and cache its answer. |
| Screenshot help | ⚠️ Occasional | Images cost more tokens. On request only. |
| Voice (Live API) | ⚠️ Check | Free-tier availability and limits differ; treat it as an optional extra. |
| Smart search (embeddings) | ⚠️ Batch once | Embed ship names/types in batches once, then embed only new ships. Search queries are 1 call each. |
| Google Search grounding | ⚠️ Limited | Has its own quota; on request only. |

### Privacy note

On the free tier, Google may use prompts and answers to improve its products. Don't send passwords,
user emails or anything private to Gemini. Ship data from public AIS is fine. A paid key can be
switched in later without code changes.

---

## How to set it up safely

- **Call Gemini from the backend, not the browser**, so the API key stays secret and usage can be
  rate-limited.
- **Tools = the existing validated (zod) endpoints.** Never let the model write raw SQL.
- **Models:** Flash-Lite / Flash for everything by default (free tier); a stronger model only if a
  paid key is added later.
- **Cache AI results in Redis with a time limit**, not in Postgres. The Supabase free tier is 500 MB,
  so don't store every model reply.
- **Approval before changes:** the user confirms anything the AI creates or edits (zones, alerts).
