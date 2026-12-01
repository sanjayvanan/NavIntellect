import { createLogger, defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const API = 'http://localhost:3000' // the backend in development (backend/.env PORT)

// The live map's WebSocket (/ws) is passed through to the backend. When the backend restarts
// (`npm run dev` reloads it on every file change) or a tab is reloaded or closed, that connection
// is cut and Vite prints "ws proxy socket error: ECONNRESET". It is harmless: the app reconnects
// on its own. Only that one message is hidden; every other error is still shown.
const logger = createLogger()
const logError = logger.error
logger.error = (msg, options) => {
  if (msg.includes('ws proxy socket error') && /ECONNRESET|EPIPE/.test(`${msg} ${options?.error?.message ?? ''}`)) return
  logError(msg, options)
}

// https://vite.dev/config/
export default defineConfig({
  customLogger: logger,
  plugins: [react()],
  server: {
    // Reachable from other devices on the network (open http://<this computer's IP>:5173 on a phone).
    host: true,
    // The app calls /api and /ws on its own address; the dev server passes them to the backend,
    // so phones and other computers work without knowing where the API runs (and without CORS).
    proxy: {
      '/api': { target: API, changeOrigin: true, xfwd: true },
      '/ws': { target: API.replace(/^http/, 'ws'), ws: true, changeOrigin: true, xfwd: true },
    },
  },
})
