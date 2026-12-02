import './styles'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { Provider } from 'react-redux'
import { store } from './store/store'
import { restoreSession, sessionExpired } from './store/authSlice'
import { resetToDefaults } from './store/settingsSync'
import { setSessionExpiredHandler } from './services/api'
import { navigate } from './hooks/usePath'
import App from './App'
import ErrorBoundary from './components/ErrorBoundary'
import './index.css'

const endSession = () => {
  if (store.getState().auth.status !== 'signedIn') return
  store.dispatch(sessionExpired())
  resetToDefaults(store.dispatch)
  navigate('/login', { replace: true }) // straight back to signing in, not the landing page
}
setSessionExpiredHandler(endSession)
// Signed out in another tab: follow it here too.
window.addEventListener('storage', (e) => {
  if (e.key === 'css.session' && !e.newValue) endSession()
})

// After a new version is deployed, a tab still open on the old one asks for files that are gone:
// reload once to get the new version (not in a loop, if the file really cannot be loaded).
window.addEventListener('vite:preloadError', (e) => {
  const last = Number(sessionStorage.getItem('css.reloadedAt') || 0)
  if (Date.now() - last < 60_000) return
  e.preventDefault()
  sessionStorage.setItem('css.reloadedAt', String(Date.now()))
  window.location.reload()
})

// Outside React so StrictMode's double effects can't start two restores (and two token refreshes).
store.dispatch(restoreSession())

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <Provider store={store}>
        <App />
      </Provider>
    </ErrorBoundary>
  </React.StrictMode>
)
