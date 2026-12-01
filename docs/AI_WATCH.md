# AI watch

Status: **built 2026-11-30** (phases 1–5, plus an on-demand watch officer brief). Thresholds are first
guesses and are **not yet tuned on real data**: India still has no AIS source (see Phase 0 results).
Planned 2026-11-28.

## What was built

| Part | Where |
| --- | --- |
| Detectors, in memory per ship, in the ingestor: `position_jump`, `dark_gap`, `dark_jump`, `loiter_at_sea`, `rendezvous` | `backend/src/watch/detectors.ts` |
| Score 0–100 from named facts (every point listed), and drops (harbour craft; stops inside shared port/anchorage zones) | `backend/src/watch/score.ts` |
| Storage: one row per ongoing event, reopened if it recurs within 2 h, daily cap, 7-day retention | `backend/src/watch/store.ts`, migration `016_watch_events.sql` |
| Ingestor wiring: fed after each batch is written, never blocks or fails it; sweep every minute; status in Redis | `backend/src/watch/index.ts`, `src/bin/ingestor.ts` |
| API: list, one event, operator verdict, summary | `backend/src/api/routes/watch.ts` |
| Gemini: "Why it matters" per event; **watch officer brief** for the shift; copilot tool `get_watch_events` | `backend/src/ai/explain.ts`, `src/ai/tools.ts` |
| UI: sidebar radar "AI watch" (More on phones): status, brief, type filter, list by score, map markers, show track, useful / false alarm | `frontend/src/components/WatchPanel.jsx` |
| Tests: 15 detector and score cases (dark ship vs our own outage, crowds, anchored ships, pairs…); 4 copilot eval cases, one with a hostile ship name | `backend/test/watch.test.ts`, `backend/evals/cases.ts` |

Answers to the open questions, as built: **viewers** see watch events, **operators** judge them; only
**shared** zones count for port/anchorage/restricted context (personal zone names never reach events).

**Guards against false alarms, as built:** dark only if the ship was heard regularly (6+ reports over
30+ min) and moving, 3+ other ships within 20 km were heard during its silence, and our feed had data
in every 10-minute slot; nothing during a 10-minute warm-up after a restart; ships just outside the
area are tracked (0.5° margin) so sailing out is not silence; more than 3 slow ships within 1 km
counts as an anchorage; "at anchor"/"moored" ends loitering.

**Settings are edited in the app** (Account → Admin dashboard, admins only): on/off, watch areas,
thresholds, daily cap and retention. They are stored in `app_settings` (migration 017); `.env` only
gives the starting values. The ingestor reloads them every minute. Turning the watch off or
changing its areas closes ongoing events and restarts the detectors (with the warm-up); new
thresholds apply without losing what the detectors have learned.

**Simulator** (Admin dashboard → Simulator): pick a start and an end on a map and an artificial ship
(MMSI 999…, destination SIMULATION) sails between them. The ingestor sends its reports through the
same pipeline as live AIS, so the map, zone alerts and the AI watch see it like a real ship. It also
runs without an aisstream key in development. Scenarios: normal voyage, stops at sea, goes dark
(with 3 escorts still reporting, since the rule needs ships nearby), one MMSI in two places, and
meets another ship. `backend/test/sim.test.ts` runs each scenario through the real detectors and
checks it raises the right event. "Remove" deletes everything a simulation left behind.

Building the simulator found a real gap: ships sailing beside a dark ship had moved more than 20 km
away by the time its silence reached 60 min, so the rule thought nobody nearby was heard. The rule
now keeps the most ships heard near it at any point during the silence.

**To see it working** before India has data, add the "Singapore Strait" area in the Admin dashboard, draw shared **anchorage** zones over the anchorages there, run
for a few hours and mark events. Phase 0 predicted far too many `dark_gap` and `loiter_at_sea`
candidates there; the guards above target that, but this has **not been measured** yet.

---

# Plan (2026-11-28)

AI watch finds unusual ship behaviour **without anyone drawing a zone first**, and has Gemini explain
a case when a user opens it.

Today every detector in `backend/src/alerts/engine.ts` (loitering, speeding, AIS gap) works only for
ships inside a zone.

**Core rule:** SQL and TypeScript rules decide what is flagged. Gemini only explains. Detection stays
cheap, repeatable and testable, and works without a Gemini key.

---

## Is this already taken?

**Yes, commercially.** The idea is not new.

| Product | What it does | Difference from this plan |
| --- | --- | --- |
| [Windward Early Detection](https://windward.ai/solutions/early-detection/) + [MAI Expert](https://windward.ai/solutions/mai-expert/) | Flags dark activity, loitering and ship-to-ship activity; a generative AI agent adds context (vendor's claims; [AWS describes the architecture](https://aws.amazon.com/blogs/machine-learning/from-isolated-alerts-to-contextual-intelligence-agentic-maritime-anomaly-analysis-with-generative-ai)) | Closest match. Commercial product |
| [Skylight](https://www.skylight.global/platform) (Ai2) | Free to governments and conservation groups; area entry, speed and dark-rendezvous events, satellite radar for ships with AIS off | Far stronger data than we have |
| [Global Fishing Watch](https://globalfishingwatch.org/our-apis/documentation/docs/v3/events) | Gaps, encounters, loitering, port visits | Rule-based, about 72 h behind, non-commercial use only |
| Indian Navy | Reported work on [AI maritime awareness](https://thedefensepost.com/2026/09/04/india-ai-maritime-domain-awareness/) | Defence systems, not public tools |
| Research, e.g. [AIS-LLM](https://arxiv.org/abs/2508.07668v1) | LLMs for anomaly detection and explanation | Papers; no public code confirmed |

A short web search found no open-source project doing real-time detection with grounded AI
explanations on a free tier. That is limited searching, **not proof that none exists**.

**Fair way to describe this project:** a self-hosted, real-time, low-cost take on an established
idea, with your own zones and explanations that are evaluated. Not a first.

---

## Limits of our data (decide the design)

| Limit | Effect |
| --- | --- |
| **aisstream delivers next to nothing around India** (measured, see Phase 0 results) | India cannot be watched until another AIS source is added |
| AIS is received mainly near coasts. Sources disagree on aisstream.io's range (about [200 km](https://arxiv.org/html/2505.12046v1) in one paper; terrestrial AIS in general is often quoted at [20–40 nautical miles](https://bigoceandata.com/ais-explained/)). Not confirmed from aisstream's own docs | Most "silence" offshore is lost coverage, not a switched-off transponder |
| Raw positions kept 3 h, sampled every 120 s; packed tracks 3 days and costly to decode | Detect while data streams in. Do not scan history worldwide |
| 500 MB database | One small row per event, short retention |
| Timestamps come from the feed (future times are clamped) | Late or duplicated messages can look like jumps |
| No port or coastline data | Anchorages will look like loitering and meetings |
| Free Gemini tier (defaults: 100 requests a day, 8 a minute) | Never one AI call per event |

---

## Detectors

In build order, easiest to trust first.

| # | Event | Rule (starting values, to be tuned) | Guard against false alarms |
| --- | --- | --- | --- |
| 1 | `position_jump` | Speed implied by two reports is over 60 kn and the distance over 5 km | Drop 0,0 and out-of-range fixes; ignore very short time steps; require repeats before calling it one MMSI in two places |
| 2 | `dark_gap` | A moving ship is silent for 60 min | **Other ships near its last position were still heard** during the gap; no flag if our own feed was down or restarting |
| 2b | `dark_jump` | It reappears farther away than it could have sailed | Same checks as `position_jump` |
| 3 | `loiter_at_sea` | Under 2 kn within a 1 km radius for 2 h | Watch area only; skip `port` and `anchorage` zones, and ships reporting "at anchor" or "moored" |
| 4 | `rendezvous` | Two ships within 500 m, both under 2 kn, for 1 h | Same exclusions; skip tugs and pilot boats; skip crowds of slow ships |

Each event gets a score from 0 to 100 built from named facts (gap length, neighbours heard, ship
type, restricted zone nearby). The facts are stored, so the score can always be explained without AI.

**Watch area:** the Indian coast is the target. A new `WATCH_BBOXES` setting. Start with one region, not the world: fewer false
alarms and easier checking. Anchorage zones there are drawn by hand until we add port data.

---

## Design

```
aisstream -> batcher -> write -> zone rules (as today)
                             -> watch detectors (in memory, per MMSI)  --+
timer (every minute) -> gap sweep on vessel_latest ----------------------+-> watch_events -> Redis -> UI
user opens an event -> evidence (track_points for one ship) -> Gemini explanation (cached)
```

- **New table `watch_events`**, separate from `alerts`. Alerts with no zone are shown and pushed to
  every user, so worldwide events there would flood the alert centre. A separate table also leaves the
  `alert_type` enum alone.
  - Columns: `id, type, mmsi, other_mmsi, score, geom, facts jsonb, started_at, updated_at,
    dismissed_at, verdict`.
  - One open row per `(type, mmsi, other_mmsi)`, updated rather than repeated. The unique index needs
    `NULLS NOT DISTINCT` (Postgres 15+), because `other_mmsi` is empty for single-ship events. Store a
    pair with the lower MMSI first, so A–B and B–A are one event.
  - Keep 7 days. Measure rows per day during tuning and set a hard cap before release.
- **Detectors** live in `backend/src/watch/`, as pure functions plus bounded per-ship state, like
  `ingest/sampler.ts`. A restart forgets that state; start with a warm-up period that flags nothing.
- **Failures** in watch code are caught and logged, and never stop position writes or zone alerts.
- **API:** `GET /api/watch/events`, `POST /api/watch/events/:id/verdict` (operator).
- **UI:** a "Watch" list sorted by score, a map marker, "show track", "Why it matters", and
  "useful / false alarm" buttons.

### Where Gemini comes in

| Use | When | Cost |
| --- | --- | --- |
| Explain one event | User clicks; cached by event id | 1 request |
| Copilot tool `get_watch_events` ("anything odd off Chennai?") | User asks | Part of the question |
| Digest of the top 5 | Later, off by default, with its own daily cap | At most a few a day |

Reuse `ai/explain.ts`, `ai/untrusted.ts` (ship names are untrusted text), `ai/budget.ts` and
`ai/trace.ts`. The explanation must state only stored facts and say what is unknown. It must never
claim a ship is smuggling or breaking the law.

---

## Phases (one commit each)

| Phase | Delivers | Done when |
| --- | --- | --- |
| 0. Measure | Script that counts candidate events on recorded live AIS for the watch area | We know events per day and have checked a sample by hand |
| 1. Foundation | `watch_events`, retention, API, `position_jump` | Unit and integration tests pass; ingest speed unchanged |
| 2. Dark ships | `dark_gap`, `dark_jump`, coverage check | A simulated feed outage creates no events |
| 3. UI | Watch list, map marker, verdict buttons | An operator can review and dismiss events |
| 4. Explain | "Why it matters", copilot tool, eval cases including a hostile ship name | Evals pass; no invented facts |
| 5. At sea | `loiter_at_sea`, `rendezvous`, anchorage exclusions | Most of a reviewed sample is judged useful |
| 6. Digest (optional) | Scheduled summary | Cannot use up users' daily AI budget |

Phase 0 can record live data with `backend/scripts/capture-aisstream.ts`. The current capture in `backend/test/fixtures/` is a starting point for tests; detector cases need
hand-written tracks as well.

**Measure of success:** the share of events marked "useful". Agree a target after phase 0 shows
what the data is really like.

---

## Phase 0 results (2026-11-28)

Run with `npm run watch:measure -- [minLat minLon maxLat maxLon]` in `backend/`.

**India** (lat 5..24, lon 65..90, the default):
- Stored history: 49 points from 7 ships, all on 2026-11-26 between 05:19 and 11:31 UTC; six of the
  ships were at Chennai. This looks like one receiver that was online for a few hours (an inference).
- Live check: 0 messages in 90 s from an India-only subscription. A second, 120 s subscription
  returned none for India and 69 ships for the Singapore Strait on the same connection.
- No candidates. There is not enough data to tune or judge any detector.

**Singapore Strait** (lat 1.0..1.5, lon 103.4..104.5), a stand-in for a busy area only.
24,268 points, 1,730 ships, 10 hours with data:

| Detector | Candidates | Scaled to a day | First reading |
| --- | --- | --- | --- |
| `position_jump` | 1 | about 2 | Plausible volume. Not checked by hand |
| `dark_gap` | 418 | about 1,000 | Far too many. 224 were heard again, 173 within 3 h |
| `loiter_at_sea` | 144 | about 350 | Far too many; samples look like harbour craft and anchored ships |
| `rendezvous` | 6 (4 ships) | about 14 | One pair is counted more than once; same spot each time |

Caveats: the history has a long break while ingestion was off, which inflates gaps that never end;
points are sampled every 120 s; "scaled to a day" is a rough extrapolation from 10 hours; navigation
status is each ship's latest, not its status at the time; no sample has been verified by hand.

**Changes needed before phase 2 and 5:** require a ship to have been heard regularly before its
silence counts; do not count gaps that run into our own outages; add anchorage and port zones; merge
repeated meetings of the same pair.

## Open questions

1. Where will Indian AIS data come from? Options: your own receiver on the coast, a customer's
   receiver, or another provider. Each needs a new input adapter.
2. Should viewers see watch events, or only operators?
3. Is a port or coastline dataset acceptable later, given the database size?
