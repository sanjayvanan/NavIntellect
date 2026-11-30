import { apiFetch } from './api'

/** AI watch API (backend/src/api/routes/watch.ts, and the Gemini explanations in routes/ai.ts). */
export const watchApi = {
  /** params: { status: 'open' | 'reviewed' | 'all', type, hours, sort, limit, bbox } -> events, highest score first */
  list: (params, signal) => apiFetch(`/api/watch/events?${new URLSearchParams(params)}`, { signal }),
  /** { status, configured_areas, open: { total, high, by_type }, verdicts: { reviewed, useful, useful_share } } */
  summary: (signal) => apiFetch('/api/watch/summary', { signal }),
  /** Operators: 'useful' | 'false_alarm' -> the updated event */
  verdict: (id, verdict) => apiFetch(`/api/watch/events/${encodeURIComponent(id)}/verdict`, { method: 'POST', body: { verdict } }),
  /** Why one event may matter (Gemini) -> { text, cached, usage } */
  explain: (id, signal) => apiFetch(`/api/ai/explain/watch/${encodeURIComponent(id)}`, { method: 'POST', signal }),
  /** The AI watch officer's shift brief (Gemini) -> { text, cached, events, usage } */
  brief: (signal) => apiFetch('/api/ai/watch/brief', { method: 'POST', signal }),
}
