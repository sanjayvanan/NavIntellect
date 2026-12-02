/* eslint-disable react/prop-types -- small internal components; the project does not use PropTypes */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { clearAuthError, login, register } from '../store/authSlice'
import emblem from '../landing/assets/emblem.webp'
import heroPhoto from '../landing/assets/hero-sunrise.webp'
import { useUtcClock } from '../landing/lib/motion'
import './AuthScreen.css'

const FEATURES = [
  { title: 'Live AIS, worldwide', text: 'Every vessel position, pushed to the map as it is reported.' },
  { title: 'Zones & alerts', text: 'Entering, leaving, speeding, loitering and AIS gaps, flagged as they happen.' },
  { title: 'Your watch, remembered', text: 'Theme, layers and the exact region you were watching, restored on sign-in.' },
]

// 0–4: length, mixed case, digits, symbols.
function passwordScore(pw) {
  if (!pw) return 0
  let score = pw.length >= 10 ? 1 : 0
  if (pw.length >= 14) score++
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++
  return Math.min(score, 4)
}
const STRENGTH = ['Too short', 'Fair', 'Good', 'Strong', 'Excellent']

function Field({ id, label, type = 'text', value, onChange, autoComplete, icon, children, inputRef }) {
  return (
    <div className="auth-field">
      <span className="auth-field-icon" aria-hidden="true">{icon}</span>
      <input
        ref={inputRef}
        id={id}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        placeholder=" "
        required={id !== 'name'}
      />
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  )
}

const MailIcon = (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m3 7 9 6 9-6" />
  </svg>
)
const LockIcon = (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </svg>
)
const UserIcon = (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0 1 16 0" />
  </svg>
)
const EyeIcon = ({ open }) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
    <circle cx="12" cy="12" r="3" />
    {!open && <path d="M3 3l18 18" />}
  </svg>
)

/**
 * Full-screen sign-in / create-account page. `mode` comes from the address (/login or /signup);
 * switching tabs reports the new mode so the address follows. `onBack` returns to the landing page.
 */
function AuthScreen({ mode: initialMode = 'signin', onModeChange, onBack }) {
  const dispatch = useDispatch()
  const { busy, error } = useSelector((state) => state.auth)
  const [mode, setMode] = useState(initialMode) // 'signin' | 'register'
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [localError, setLocalError] = useState(null)
  const [shake, setShake] = useState(0)
  const firstInput = useRef(null)
  const utc = useUtcClock()

  const isRegister = mode === 'register'
  const score = useMemo(() => passwordScore(password), [password])
  const shownError = localError || error

  useEffect(() => {
    firstInput.current?.focus()
  }, [mode])

  // Back/forward between /login and /signup.
  useEffect(() => {
    setMode(initialMode)
  }, [initialMode])

  useEffect(() => {
    if (shownError) setShake((n) => n + 1)
  }, [shownError])

  const switchMode = (next) => {
    if (next === mode) return
    setMode(next)
    onModeChange?.(next)
    setLocalError(null)
    setConfirm('')
    dispatch(clearAuthError())
  }

  const submit = (e) => {
    e.preventDefault()
    setLocalError(null)
    if (isRegister) {
      if (password.length < 10) return setLocalError('Use at least 10 characters for your password.')
      if (password !== confirm) return setLocalError('The passwords do not match.')
      dispatch(register({ name: name.trim(), email: email.trim(), password }))
    } else {
      dispatch(login({ email: email.trim(), password }))
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-media" aria-hidden="true">
        <img src={heroPhoto} alt="" />
      </div>
      <div className="auth-hud" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
        <p className="auth-cam">
          <span className="auth-rec">
            <span className="auth-rec-dot" />
            Live
          </span>
          <span>Station CSS-07</span>
          <span>Secure access</span>
        </p>
        <p className="auth-coords">
          LAT <b>12°58′42″ N</b>
          <br />
          LON <b>080°17′06″ E</b>
          <br />
          {utc}
        </p>
      </div>

      {onBack && (
        <button type="button" className="auth-back" onClick={onBack}>
          <span aria-hidden="true">←</span> Back to home
        </button>
      )}

      <div className="auth-layout">
        <section className="auth-hero">
          <p className="auth-eyebrow">{isRegister ? 'Create your account' : 'Operator sign-in'}</p>
          <h1>
            {isRegister ? 'Join the' : 'Back on'}
            <b>watch.</b>
          </h1>
          <ul className="auth-features">
            {FEATURES.map((f) => (
              <li key={f.title}>
                <span className="auth-feature-mark" aria-hidden="true" />
                <div>
                  <strong>{f.title}</strong>
                  <p>{f.text}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <div className="auth-column">
          <p className="auth-note" role="note">
            Kindly wait about 30 seconds for the server to wake up. Sorry for the inconvenience 🙂.
          </p>

          <section className="auth-card" aria-label={isRegister ? 'Create account' : 'Sign in'}>
            <span className="auth-corner c1" aria-hidden="true" />
            <span className="auth-corner c2" aria-hidden="true" />
            <span className="auth-corner c3" aria-hidden="true" />
            <span className="auth-corner c4" aria-hidden="true" />
            <div className="auth-brand">
              <img src={emblem} alt="" />
              <span>
                <b>Coastal Surveillance</b>
                <small>System · Nav-Intellect</small>
              </span>
            </div>

            <div className="auth-tabs" role="tablist" data-mode={mode}>
              <span className="auth-tab-indicator" aria-hidden="true" />
              <button type="button" role="tab" aria-selected={!isRegister} onClick={() => switchMode('signin')}>
                Sign in
              </button>
              <button type="button" role="tab" aria-selected={isRegister} onClick={() => switchMode('register')}>
                Create account
              </button>
            </div>

            <form key={mode} className="auth-form" onSubmit={submit} noValidate={false}>
              {isRegister && (
                <Field id="name" label="Full name (optional)" value={name} onChange={setName} autoComplete="name" icon={UserIcon} inputRef={firstInput} />
              )}
              <Field
                id="email"
                label="Email address"
                type="email"
                value={email}
                onChange={setEmail}
                autoComplete="email"
                icon={MailIcon}
                inputRef={isRegister ? undefined : firstInput}
              />
              <Field
                id="password"
                label="Password"
                type={showPw ? 'text' : 'password'}
                value={password}
                onChange={setPassword}
                autoComplete={isRegister ? 'new-password' : 'current-password'}
                icon={LockIcon}
              >
                <button
                  type="button"
                  className="auth-eye"
                  onClick={() => setShowPw((v) => !v)}
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                >
                  <EyeIcon open={showPw} />
                </button>
              </Field>

              {isRegister && (
                <>
                  <div className={`auth-strength s${score}`} aria-live="polite">
                    <div className="bars">
                      {[1, 2, 3, 4].map((i) => (
                        <span key={i} className={score >= i ? 'on' : ''} />
                      ))}
                    </div>
                    <small>{password ? STRENGTH[score] : 'At least 10 characters'}</small>
                  </div>
                  <Field
                    id="confirm"
                    label="Confirm password"
                    type={showPw ? 'text' : 'password'}
                    value={confirm}
                    onChange={setConfirm}
                    autoComplete="new-password"
                    icon={LockIcon}
                  />
                </>
              )}

              {shownError && (
                <p key={shake} className="auth-error" role="alert">
                  {shownError}
                </p>
              )}

              <button type="submit" className="auth-submit" disabled={busy}>
                {busy ? <span className="auth-spinner" aria-label="Please wait" /> : isRegister ? 'Create account' : 'Sign in'}
              </button>
            </form>

            <p className="auth-switch">
              {isRegister ? 'Already have an account?' : 'New to NavIntellect?'}{' '}
              <button type="button" onClick={() => switchMode(isRegister ? 'signin' : 'register')}>
                {isRegister ? 'Sign in' : 'Create an account'}
              </button>
            </p>
          </section>
        </div>
      </div>
    </div>
  )
}

export default AuthScreen
