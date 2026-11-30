import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { AiBudget, Usage } from './budget.js';
import { CopilotError, reserveRequest, type ModelClient } from './copilot.js';
import { runTool, type ApiGet, type ToolContext } from './tools.js';
import { promptVersion, type AiTracer } from './trace.js';
import { cleanText, textWarning, UNTRUSTED_RULE } from './untrusted.js';

/**
 * One-shot AI features, all on demand (a button press), cached and counted in the same free-tier
 * budget as the copilot:
 * - ship briefing: a short profile of a ship from its details, last 24 h and recent alerts;
 * - alert explanation: what an alert means and what to check next;
 * - guide: step-by-step directions for the on-screen "shadow cursor" (structured JSON output).
 * Data is read through the app's own API as the signed-in user, so the same visibility rules apply.
 */

export interface ExplainResult {
  text: string;
  cached: boolean;
  usage: Usage;
}

export interface GuideStep {
  target: string;
  say: string;
  action: 'click' | 'type' | 'look';
}

export interface GuideResult {
  title: string;
  steps: GuideStep[];
  note: string | null;
  cached: boolean;
  usage: Usage;
}

/** A control on the user's screen the guide may point at (sent by the app for its current layout). */
export interface GuideTarget {
  id: string;
  label: string;
  hint?: string;
}

const SHIP_TTL_S = 2 * 3600; // a briefing is shared by everyone for its hour, kept a little longer
const ALERT_TTL_S = 7 * 86_400; // an alert does not change
const GUIDE_TTL_S = 7 * 86_400; // the app's controls rarely change
const WATCH_TTL_S = 86_400; // per event version: an ongoing event gets a new explanation when it changes
const WATCH_BRIEF_TTL_S = 3600; // per set of open events: a new event makes a new brief
const GUIDE_VERSION = 2; // bump when GUIDE_PROMPT changes, so cached guides are made again

const SHIP_PROMPT = `You are a maritime analyst writing for a coastal surveillance operator.
Write a short briefing about the ship in the data: 3 or 4 sentences, at most 75 words.
Cover: what it is; where it is and where it is heading; what it did in the last 24 hours (from the
track summary: distance, speed, long stops, gaps in reception); anything unusual (a long stop at
sea, reception gaps, a speed odd for its type, a missing destination, alerts). If nothing is
unusual, say so in a few words. Use only the data given; when something is missing, say it is not
reported. Plain sentences: no markdown, no lists, no headings. Times in UTC.
${UNTRUSTED_RULE}`;

const ALERT_PROMPT = `You are a maritime analyst helping a coastal surveillance operator triage an alert.
In 2 or 3 sentences (at most 65 words) explain: what happened, why it may matter given the zone
and the ship, and the one thing worth checking next. Alert types: zone_enter / zone_exit (crossed
a zone border), loitering (slow inside a zone for a while), speeding (over the zone's limit),
ais_gap (stopped transmitting inside a zone). Use only the data given; do not invent intent.
Plain sentences: no markdown, no lists.
${UNTRUSTED_RULE}`;

const GUIDE_PROMPT = `You guide people through a ship-tracking map app by pointing at controls on
their screen, one step at a time, like a teacher's cursor. You get the user's question, the
screen layout (desktop or phone), which panel is open, and the list of controls you may point at
(id, label, hint). Reply with JSON: a short title and the steps in order.
Rules:
- Every step's "target" must be one of the given control ids. Never invent ids.
- "say" is one short instruction (at most 90 characters), e.g. "Tap Zones to open your shapes".
- "action": "click" when they must press it, "type" when they must type into it, "look" when
  they only need to look (e.g. a result).
- Start from the current screen: if the needed panel is already open, do not open it again.
- Include the steps done on the map itself (target "map", action "look"), such as drawing the
  zone's corners or tapping a ship, before any step that only appears after them (a form, a
  ship's details). Say exactly what to do there, e.g. "Tap the corners on the map, then Finish".
- Use the fewest steps that complete the task (at most 7).
- If the app cannot do what they ask, return no steps and explain briefly in "note".`;

const WATCH_RULES = `Event types (an automatic rule flagged each one; you did not):
- position_jump: one MMSI reported positions further apart than a ship can sail, more than once. Common causes: two transmitters sharing an MMSI, a misconfigured unit, GPS faults; rarely deliberate spoofing.
- dark_gap: a moving ship that had been heard regularly went silent while ships near it were still heard. Common causes: a transponder fault or power loss, reception blocked by land or weather, a crew switching AIS off (sometimes legitimately, e.g. piracy risk).
- dark_jump: a silent ship reappeared further away than it could have sailed. Common causes: a wrong position before or after the gap, a shared MMSI, spoofing.
- loiter_at_sea: under 2 kn within 1 km for 2 h or more, not reporting "at anchor" or "moored". Common causes: waiting for a berth or orders, drifting to save fuel, fishing, repairs.
- rendezvous: two slow ships within 500 m for 1 h or more, away from crowds. Common causes: bunkering, supplies, crew change, pilots, ship-to-ship cargo transfer.`;

const WATCH_PROMPT = `You are an analyst helping the watch officer of a coastal surveillance centre review one event
found by the AI watch. In 3 or 4 sentences (at most 90 words):
1. what the rule saw, in plain words with the key numbers given;
2. the most likely ordinary explanations for this event type, and whether the data makes them more
   or less likely (ship type, speed, place, how long);
3. the one thing the officer should check next.
Use only the data given and say what is not known. Never say or suggest the ship is smuggling,
fishing illegally, evading sanctions or breaking any law, and never guess intent: the officer decides.
Plain sentences: no markdown, no lists. Times in UTC.
${WATCH_RULES}
${UNTRUSTED_RULE}`;

const WATCH_BRIEF_PROMPT = `You are the AI watch officer of a coastal surveillance centre, writing the brief an operator
reads at the start of a shift. You get the watch status (areas, ships tracked, whether data is coming
in) and the open events found by rules, highest score first, each with its score reasons.
Write at most 110 words, plain text:
- one sentence on the state of the watch (how many ships, how many open events; if no data is
  coming in or the watch is warming up, say so plainly and that nothing can be judged yet);
- then the events to look at first (at most 3), one short line each: ship name and MMSI, what
  happened, why it ranks high;
- then one line on what is routine or can wait.
Use only the data. Never say or suggest a ship is breaking the law or guess intent; these are leads
to check, not findings. No markdown headings or tables; short "- " lines are fine.
${WATCH_RULES}
${UNTRUSTED_RULE}`;

/** Prompt versions, recorded with every trace (they change when a prompt changes). */
export const PROMPT_VERSIONS = {
  brief: promptVersion(SHIP_PROMPT),
  alert: promptVersion(ALERT_PROMPT),
  guide: promptVersion(GUIDE_PROMPT, GUIDE_VERSION),
  watch: promptVersion(WATCH_PROMPT),
  watch_brief: promptVersion(WATCH_BRIEF_PROMPT),
};

/** A watch event as GET /api/watch/events returns it. */
interface WatchEventRow {
  id: string;
  type: string;
  mmsi: number;
  vessel_name: string | null;
  vessel_type: string | null;
  other_mmsi: number | null;
  other_vessel_name: string | null;
  other_vessel_type: string | null;
  score: number;
  latitude: number | null;
  longitude: number | null;
  facts: Record<string, unknown>;
  reasons: { fact: string; points: number }[];
  started_at: string;
  detected_at: string;
  updated_at: string;
  ended_at: string | null;
}

/** An event made safe and compact for the model: names cleaned and flagged, user-typed zone names cleaned. */
export function watchEventForModel(e: WatchEventRow) {
  const facts = { ...e.facts };
  if (typeof facts.near_restricted_zone === 'string') facts.near_restricted_zone = cleanText(facts.near_restricted_zone, 60);
  const ship = cleanText(e.vessel_name, 40) ?? `MMSI ${e.mmsi}`;
  const other = e.other_mmsi ? (cleanText(e.other_vessel_name, 40) ?? `MMSI ${e.other_mmsi}`) : null;
  return {
    type: e.type,
    score: e.score,
    ship: { mmsi: e.mmsi, name: ship, type: cleanText(e.vessel_type, 40) },
    ...(other ? { other_ship: { mmsi: e.other_mmsi, name: other, type: cleanText(e.other_vessel_type, 40) } } : {}),
    position: e.latitude != null ? { lat: Math.round(e.latitude * 1e4) / 1e4, lon: Math.round(e.longitude! * 1e4) / 1e4 } : null,
    started_at: e.started_at,
    detected_at: e.detected_at,
    ongoing: e.ended_at === null,
    ...(e.ended_at ? { ended_at: e.ended_at } : {}),
    facts,
    score_reasons: e.reasons,
    ...textWarning({ name: e.vessel_name, other_name: e.other_vessel_name }),
  };
}

const guideOutput = z.object({
  title: z.string().trim().min(1).max(100).catch('How to do it'),
  steps: z
    .array(
      z.object({
        target: z.string(),
        say: z.string().trim().min(1).max(160),
        action: z.enum(['click', 'type', 'look']).catch('click'),
      }),
    )
    .max(12)
    .catch([]),
  note: z.string().trim().max(300).nullable().optional(),
});

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);

export class Explainer {
  constructor(
    private readonly deps: {
      model: ModelClient;
      budget: AiBudget;
      redis: Redis;
      cachePrefix: string;
      tracer?: AiTracer;
      sleep?: (s: number) => Promise<void>;
    },
  ) {}

  private key(kind: string, id: string) {
    return `${this.deps.cachePrefix}:ai:${kind}:${id}`;
  }

  /** Cached answer, or ask Gemini once (one request from the user's budget) and cache it. Traced. */
  private async once<T>(
    feature: keyof typeof PROMPT_VERSIONS,
    userId: string,
    key: string,
    ttl: number,
    make: (model: ModelClient) => Promise<T>,
  ): Promise<{ value: T; cached: boolean }> {
    const run = this.deps.tracer?.run({ feature, userId, promptVersion: PROMPT_VERSIONS[feature] });
    try {
      const hit = await this.deps.redis.get(key);
      if (hit) {
        run?.cacheHit();
        return { value: JSON.parse(hit) as T, cached: true };
      }
      await reserveRequest(this.deps.budget, userId, this.deps.sleep);
      const value = await make(run ? run.wrap(this.deps.model) : this.deps.model);
      await this.deps.redis.set(key, JSON.stringify(value), 'EX', ttl);
      return { value, cached: false };
    } finally {
      await run?.finish();
    }
  }

  private async text(model: ModelClient, systemInstruction: string, data: unknown): Promise<string> {
    const res = await model.generate({
      contents: [{ role: 'user', parts: [{ text: JSON.stringify(data) }] }],
      systemInstruction,
      allowTools: false,
      tools: false,
      maxTokens: 400,
    });
    const text = res.text?.trim();
    if (!text) throw new CopilotError(502, 'Gemini returned an empty answer. Try again.');
    return text;
  }

  /** Short profile of a ship (shared by all users for the current hour: ship data is not private). */
  async shipBriefing(userId: string, mmsi: number, get: ApiGet): Promise<ExplainResult> {
    const ctx = toolContext(get);
    const ship = await runTool('get_ship', { mmsi }, ctx);
    if (ship.error) throw new CopilotError(404, String(ship.error));
    const hour = new Date().toISOString().slice(0, 13);
    const { value, cached } = await this.once('brief', userId, this.key('brief', `${mmsi}:${hour}`), SHIP_TTL_S, async (model) => {
      const [track, alerts] = await Promise.all([
        runTool('get_track_summary', { mmsi, hours: 24 }, ctx),
        runTool('get_alerts', { mmsi, hours: 72, limit: 5 }, ctx),
      ]);
      return this.text(model, SHIP_PROMPT, { now: new Date().toISOString(), ship: ship.result, last_24h: track.result ?? track, alerts: alerts.result ?? alerts });
    });
    return { text: value, cached, usage: await this.deps.budget.usage(userId) };
  }

  /** What an alert means. Checked against the user's visibility first (404 otherwise), then cached. */
  async alertExplanation(userId: string, alertId: string, get: ApiGet): Promise<ExplainResult> {
    const res = await get(`/api/alerts/${encodeURIComponent(alertId)}`);
    if (res.status === 404 || res.status === 400) throw new CopilotError(404, 'Alert not found.');
    if (res.status >= 400) throw new CopilotError(502, 'Could not read the alert.');
    const a = res.body as {
      id: string; type: string; severity: string; mmsi: number; vessel_name: string | null; zone_name: string | null;
      zone_kind: string | null; zone_rules: unknown; details: unknown; created_at: string; latitude: number | null; longitude: number | null;
    };
    const { value, cached } = await this.once('alert', userId, this.key('alert', a.id), ALERT_TTL_S, async (model) => {
      const ctx = toolContext(get);
      const [ship, track] = await Promise.all([runTool('get_ship', { mmsi: a.mmsi }, ctx), runTool('get_track_summary', { mmsi: a.mmsi, hours: 6 }, ctx)]);
      return this.text(model, ALERT_PROMPT, {
        now: new Date().toISOString(),
        alert: {
          type: a.type, severity: a.severity, at: a.created_at, details: a.details,
          position: a.latitude != null ? { lat: a.latitude, lon: a.longitude } : null,
          zone: a.zone_name ? { name: cleanText(a.zone_name), kind: a.zone_kind, rules: a.zone_rules } : null,
        },
        ship: ship.result ?? { mmsi: a.mmsi, name: cleanText(a.vessel_name, 40) },
        last_6h: track.result ?? null,
      });
    });
    return { text: value, cached, usage: await this.deps.budget.usage(userId) };
  }

  /** Why one AI watch event may matter. Cached per event version (it changes while it goes on). */
  async watchExplanation(userId: string, eventId: string, get: ApiGet): Promise<ExplainResult> {
    const res = await get(`/api/watch/events/${encodeURIComponent(eventId)}`);
    if (res.status === 404 || res.status === 400) throw new CopilotError(404, 'Watch event not found.');
    if (res.status >= 400) throw new CopilotError(502, 'Could not read the watch event.');
    const e = res.body as WatchEventRow;
    const key = this.key('watch', `${e.id}:${e.updated_at}`);
    const { value, cached } = await this.once('watch', userId, key, WATCH_TTL_S, async (model) => {
      const ctx = toolContext(get);
      const hours = Math.min(72, Math.max(6, Math.ceil((Date.now() - Date.parse(e.started_at)) / 3_600_000) + 2));
      const [ship, track, other] = await Promise.all([
        runTool('get_ship', { mmsi: e.mmsi }, ctx),
        runTool('get_track_summary', { mmsi: e.mmsi, hours }, ctx),
        e.other_mmsi ? runTool('get_ship', { mmsi: e.other_mmsi }, ctx) : Promise.resolve(null),
      ]);
      return this.text(model, WATCH_PROMPT, {
        now: new Date().toISOString(),
        event: watchEventForModel(e),
        ship_now: ship.result ?? null,
        ...(other ? { other_ship_now: other.result ?? null } : {}),
        [`track_last_${hours}h`]: track.result ?? null,
      });
    });
    return { text: value, cached, usage: await this.deps.budget.usage(userId) };
  }

  /**
   * The AI watch officer's shift brief: the state of the watch and which open events to look at
   * first. One request; shared by everyone until the set of open events changes (or an hour).
   */
  async watchBrief(userId: string, get: ApiGet): Promise<ExplainResult & { events: number }> {
    const [list, summary] = await Promise.all([
      get('/api/watch/events?status=open&hours=24&sort=score&limit=8'),
      get('/api/watch/summary'),
    ]);
    if (list.status >= 400 || summary.status >= 400) throw new CopilotError(502, 'Could not read the watch events.');
    const events = list.body as WatchEventRow[];
    const s = summary.body as { status: Record<string, unknown> | null; configured_areas: unknown; open: { total: number; high: number; by_type: unknown } };
    const status = s.status
      ? { running: true, warming_up: s.status.warming_up, ships_tracked: s.status.ships_tracked, messages_per_minute: s.status.messages_per_minute, areas: s.status.areas }
      : { running: false, areas: s.configured_areas, note: 'The detectors have not reported: the ingestor is not running or has just started.' };
    const key = this.key('watch_brief', hash([events.map((e) => [e.id, e.updated_at]), s.open.total, status.running, Boolean(status.warming_up)]));
    const { value, cached } = await this.once('watch_brief', userId, key, WATCH_BRIEF_TTL_S, (model) =>
      this.text(model, WATCH_BRIEF_PROMPT, {
        now: new Date().toISOString(),
        watch: status,
        open_events_last_72h: s.open,
        top_open_events_last_24h: events.map(watchEventForModel),
      }),
    );
    return { text: value, cached, events: events.length, usage: await this.deps.budget.usage(userId) };
  }

  /**
   * Steps for the shadow-cursor guide. Gemini answers with JSON (structured output) restricted to
   * the controls on the user's screen; any step pointing elsewhere is dropped. Cached per question,
   * layout and open panel (the same for everyone).
   */
  async guide(
    userId: string,
    req: { question: string; layout: 'desktop' | 'phone'; panel: string | null; targets: GuideTarget[] },
  ): Promise<GuideResult> {
    const ids = req.targets.map((t) => t.id);
    if (!ids.length) throw new CopilotError(400, 'No controls to point at.');
    const question = req.question.trim().replace(/\s+/g, ' ');
    const key = this.key('guide', hash([GUIDE_VERSION, question.toLowerCase(), req.layout, req.panel, ids]));
    const { value, cached } = await this.once('guide', userId, key, GUIDE_TTL_S, async (model) => {
      const res = await model.generate({
        contents: [{ role: 'user', parts: [{ text: JSON.stringify({ question, layout: req.layout, open_panel: req.panel, controls: req.targets }) }] }],
        systemInstruction: GUIDE_PROMPT,
        allowTools: false,
        tools: false,
        maxTokens: 700,
        json: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string', enum: ids },
                  say: { type: 'string' },
                  action: { type: 'string', enum: ['click', 'type', 'look'] },
                },
                required: ['target', 'say', 'action'],
              },
            },
            note: { type: 'string' },
          },
          required: ['title', 'steps'],
        },
      });
      return parseGuide(res.text ?? '', ids);
    });
    return { ...value, cached, usage: await this.deps.budget.usage(userId) };
  }
}

/** Validates Gemini's JSON: unknown targets dropped, at most 7 steps; nothing usable is an error. */
export function parseGuide(text: string, ids: string[]): Omit<GuideResult, 'cached' | 'usage'> {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new CopilotError(502, 'The guide could not be read. Try asking again.');
  }
  const parsed = guideOutput.safeParse(raw);
  if (!parsed.success) throw new CopilotError(502, 'The guide could not be read. Try asking again.');
  const allowed = new Set(ids);
  const steps = parsed.data.steps.filter((s) => allowed.has(s.target)).slice(0, 7);
  const note = parsed.data.note?.trim() || null;
  if (!steps.length && !note) throw new CopilotError(502, "Couldn't work out the steps for that. Try rephrasing the question.");
  return { title: parsed.data.title, steps, note };
}

function toolContext(get: ApiGet): ToolContext {
  return { get, viewBbox: null, actions: [], ships: new Map() };
}
