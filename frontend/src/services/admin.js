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
  /** Simulated ships of the last 7 days, with status, progress and live position. */
  simulations: (signal) => apiFetch('/api/admin/simulations', { signal }),
  /** { name?, ship_type, from: [lat, lon], to, speed_kn, interval_s, scenario, scenario_minutes } */
  startSimulation: (body) => apiFetch('/api/admin/simulations', { method: 'POST', body }),
  stopSimulation: (group) => apiFetch(`/api/admin/simulations/${group}/stop`, { method: 'POST' }),
  removeSimulation: (group) => apiFetch(`/api/admin/simulations/${group}`, { method: 'DELETE' }),
}
