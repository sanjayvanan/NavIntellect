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
}
