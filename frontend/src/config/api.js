// Empty = the app's own address: in development Vite passes /api and /ws on to the backend
// (vite.config.js), so the app also works when opened from a phone. Set VITE_API_BASE_URL when
// the API is served from a different address.
export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
