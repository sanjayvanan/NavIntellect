import { lazy, Suspense, useEffect } from 'react'
import { useSelector } from 'react-redux'
import { navigate, usePath } from './hooks/usePath'
import emblem from './assets/navintellect-emblem.svg'
import './App.css'
import './components/AuthScreen.css'

// Each screen is downloaded when first shown (styles: see styles.js).
const Workspace = lazy(() => import('./components/Workspace'))
const AuthScreen = lazy(() => import('./components/AuthScreen'))
const Landing = lazy(() => import('./landing/Landing'))
const AdminDashboard = lazy(() => import('./admin/AdminDashboard'))

function Splash() {
  return (
    <div className="auth-splash" role="status">
      <div className="auth-splash-content">
        <div className="auth-splash-badge">
          <img src={emblem} alt="" />
        </div>
        <p>Restoring your workspace</p>
      </div>
    </div>
  )
}

const AUTH_PATHS = { '/login': 'signin', '/signup': 'register' }

/**
 * Signed out: the landing page at '/', the sign-in page at '/login' and '/signup'.
 * Signed in: the map, at '/'; admins also have the admin dashboard at '/admin'.
 */
function Screen() {
  const status = useSelector((state) => state.auth.status)
  const role = useSelector((state) => state.auth.user?.role)
  const path = usePath()
  const signedIn = status === 'signedIn'

  // After signing in from /login or /signup, the address goes back to '/'.
  useEffect(() => {
    if (signedIn && AUTH_PATHS[path]) navigate('/', { replace: true })
  }, [signedIn, path])

  // /admin is for admins only; anyone else gets the map.
  useEffect(() => {
    if (signedIn && path === '/admin' && role !== 'admin') navigate('/', { replace: true })
  }, [signedIn, path, role])

  if (status === 'checking') return <Splash />
  if (signedIn && path === '/admin' && role === 'admin') return <AdminDashboard />
  if (signedIn) return <Workspace />
  const mode = AUTH_PATHS[path]
  if (mode) {
    return (
      <AuthScreen
        mode={mode}
        onModeChange={(m) => navigate(m === 'register' ? '/signup' : '/login', { replace: true })}
        onBack={() => navigate('/')}
      />
    )
  }
  return <Landing />
}

function App() {
  return (
    <Suspense fallback={<Splash />}>
      <Screen />
    </Suspense>
  )
}

export default App
