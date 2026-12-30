import { apiFetch } from './api'

/** Admin API (backend/src/api/routes/admin.ts). Admins only. */
export const adminApi = {
  /** AI usage and cost, AI watch, system health for the last `days` days. */
  dashboard: (days, signal) => apiFetch(`/api/admin/dashboard?days=${days}`, { signal }),
  /** { ai: { value, meta, defaults }, watch: { value, meta, defaults }, server: { gemini_key_set, model } } */
  settings: (signal) => apiFetch('/api/admin/settings', { signal }),
  /** Saves a whole group ('ai' | 'watch') -> { value, meta } */
  save: (key, value) => apiFetch(`/api/admin/settings/${key}`, { method: 'PUT', body: value }),
  /** Back to the server's .env values -> { value, meta } */
  reset: (key) => apiFetch(`/api/admin/settings/${key}`, { method: 'DELETE' }),
  /** { total_bytes, limit_mb, guard_percent, tables: [{ table, bytes }], track_days: [{ day, bytes }], counts } */
  storage: (signal) => apiFetch('/api/admin/storage', { signal }),
  /** Deletes one kind of data older than keep_days now -> { deleted, unit, before_bytes, after_bytes } */
  cleanup: (target, keep_days) => apiFetch('/api/admin/storage/cleanup', { method: 'POST', body: { target, keep_days } }),
  /** Runs the retention rules and size guard now -> { before_bytes, after_bytes } */
  runMaintenance: () => apiFetch('/api/admin/storage/maintenance', { method: 'POST' }),
  /** Simulated ships of the last 7 days, with status, progress and live position. */
  simulations: (signal) => apiFetch('/api/admin/simulations', { signal }),
  /** { name?, ship_type, from: [lat, lon], to, speed_kn, interval_s, scenario, scenario_minutes } */
  startSimulation: (body) => apiFetch('/api/admin/simulations', { method: 'POST', body }),
  stopSimulation: (group) => apiFetch(`/api/admin/simulations/${group}/stop`, { method: 'POST' }),
  /** The live AIS feed: { state, enabled, key_set, process_running, managed, connected, error, messages_per_second, last_message_at, areas, provider: { name, tier, area_limit, rate_limit, area_used, boxes, credit } } */
  ingest: (signal) => apiFetch('/api/admin/ingest', { signal }),
  /** Switches the feed on (the server starts an ingestor if none is running) -> the status after it */
  startIngest: () => apiFetch('/api/admin/ingest/start', { method: 'POST' }),
  /** Switches the feed off -> the status after it */
  stopIngest: () => apiFetch('/api/admin/ingest/stop', { method: 'POST' }),
  /** Where ships are followed: [[[lat, lon], [lat, lon]], ...] -> the status after it */
  saveIngestAreas: (areas) => apiFetch('/api/admin/ingest/areas', { method: 'PUT', body: { areas } }),
  removeSimulation: (group) => apiFetch(`/api/admin/simulations/${group}`, { method: 'DELETE' }),
}
