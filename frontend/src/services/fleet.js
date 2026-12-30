import { apiFetch } from './api'

/** My fleet API (backend/src/api/routes/fleet.ts): the signed-in user's own list of ships. */
export const fleetApi = {
  /** { limit, vessels }: each ship in the map's ship shape plus label, notes, status, open_alerts, watch_events */
  list: (signal) => apiFetch('/api/fleet', { signal }),
  /** { mmsi, label?, notes? } -> the added ship */
  add: (body) => apiFetch('/api/fleet', { method: 'POST', body }),
  /** { label?, notes? } (null clears) -> the updated ship */
  edit: (mmsi, body) => apiFetch(`/api/fleet/${mmsi}`, { method: 'PATCH', body }),
  remove: (mmsi) => apiFetch(`/api/fleet/${mmsi}`, { method: 'DELETE' }),
}
