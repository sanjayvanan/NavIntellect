/* eslint-disable react/prop-types -- internal components; the project does not use PropTypes */
import { useCallback, useEffect, useState } from 'react'
import { useSelector } from 'react-redux'
import { adminApi } from '../services/admin'
import { navigate } from '../hooks/usePath'
import { WATCH_TYPES } from '../utils/watchText'
import BarChart from './BarChart'
import IngestSection from './IngestSection'
import Section from './Section'
import SimulatorSection from './SimulatorSection'
import StorageSection from './StorageSection'
import './AdminDashboard.css'

const FEATURE_LABEL = {
  copilot: 'Copilot chat',
  brief: 'Ship briefing',
  alert: 'Alert explanation',
  guide: 'Shadow-cursor guide',
  watch: 'Watch: why it matters',
  watch_brief: 'Watch officer brief',
  eval: 'Evals',
}
const AREA_PRESETS = [
  { label: 'India coast', box: [[5, 65], [24, 90]] },
  { label: 'Singapore Strait', box: [[1.0, 103.4], [1.5, 104.5]] },
  { label: 'Strait of Hormuz', box: [[25.5, 55.5], [27.0, 57.5]] },
]

const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString())
const usd = (n) => (n == null ? '–' : `$${Number(n).toFixed(n < 1 ? 4 : 2)}`)
const pct = (a, b) => (b ? Math.min(100, Math.round((a / b) * 100)) : 0)
const when = (iso) => (iso ? new Date(iso).toLocaleString() : null)

function Tile({ label, value, sub, meter }) {
  return (
    <div className="adm-tile">
      <span className="adm-tile-label">{label}</span>
      <strong className="adm-tile-value">{value}</strong>
      {meter != null && (
        <span className={`adm-meter ${meter >= 90 ? 'full' : meter >= 70 ? 'high' : ''}`} role="meter" aria-valuenow={meter} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${meter}%` }} />
        </span>
      )}
      {sub && <span className="adm-tile-sub">{sub}</span>}
    </div>
  )
}

function NumberField({ label, hint, value, onChange, min, max, step = 1 }) {
  return (
    <label className="adm-field">
      <span>{label}</span>
      <input type="number" value={value} min={min} max={max} step={step} onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
      {hint && <small>{hint}</small>}
    </label>
  )
}

function Toggle({ label, hint, checked, onChange }) {
  return (
    <label className="adm-toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
    </label>
  )
}

/** Edit form for one settings group: Save, Reset to the server defaults, who changed it last. */
function SettingsForm({ group, data, onSaved, children }) {
  const [draft, setDraft] = useState(data.value)
  const [state, setState] = useState({ status: 'idle', error: null })
  useEffect(() => setDraft(data.value), [data.value])
  const dirty = JSON.stringify(draft) !== JSON.stringify(data.value)

  const save = async () => {
    setState({ status: 'saving', error: null })
    try {
      onSaved(await adminApi.save(group, draft))
      setState({ status: 'saved', error: null })
    } catch (err) {
      setState({ status: 'error', error: err.message })
    }
  }
  const reset = async () => {
    if (!window.confirm('Go back to the server defaults (.env) for these settings?')) return
    setState({ status: 'saving', error: null })
    try {
      onSaved(await adminApi.reset(group))
      setState({ status: 'saved', error: null })
    } catch (err) {
      setState({ status: 'error', error: err.message })
    }
  }

  return (
    <div className="adm-form">
      {children(draft, (patch) => setDraft((d) => ({ ...d, ...patch })))}
      <div className="adm-form-actions">
        <button type="button" className="adm-primary" disabled={!dirty || state.status === 'saving'} onClick={save}>
          {state.status === 'saving' ? 'Saving…' : 'Save'}
        </button>
        {dirty && (
          <button type="button" onClick={() => setDraft(data.value)}>
            Undo changes
          </button>
        )}
        <button type="button" className="adm-link" onClick={reset} disabled={!data.meta.updated_at}>
          Reset to server defaults
        </button>
        <span className="adm-form-note" role="status">
          {state.status === 'error' && <span className="adm-error">{state.error}</span>}
          {state.status === 'saved' && !dirty && 'Saved. The ingestor picks it up within a minute.'}
          {state.status === 'idle' &&
            (data.meta.updated_at ? `Last changed ${when(data.meta.updated_at)}${data.meta.updated_by_email ? ` by ${data.meta.updated_by_email}` : ''}` : 'Using the server defaults (.env)')}
        </span>
      </div>
    </div>
  )
}

function AreasEditor({ areas, onChange }) {
  const set = (i, corner, axis, v) => onChange(areas.map((a, j) => (j !== i ? a : a.map((c, k) => (k !== corner ? c : c.map((x, l) => (l === axis ? v : x)))))))
  return (
    <div className="adm-areas">
      <span className="adm-areas-title">Watch areas</span>
      <small>Corners in degrees (south-west and north-east). Ships are watched inside these boxes only.</small>
      {areas.map((a, i) => (
        <div className="adm-area" key={i}>
          {[
            [0, 0, 'South lat'],
            [0, 1, 'West lon'],
            [1, 0, 'North lat'],
            [1, 1, 'East lon'],
          ].map(([c, ax, l]) => (
            <label key={l}>
              <span>{l}</span>
              <input type="number" step="0.1" value={a[c][ax]} onChange={(e) => set(i, c, ax, e.target.value === '' ? '' : Number(e.target.value))} />
            </label>
          ))}
          <button type="button" className="adm-link" disabled={areas.length === 1} onClick={() => onChange(areas.filter((_, j) => j !== i))}>
            Remove
          </button>
        </div>
      ))}
      <div className="adm-presets">
        <span>Add:</span>
        {AREA_PRESETS.map((p) => (
          <button key={p.label} type="button" disabled={areas.length >= 10} onClick={() => onChange([...areas, p.box])}>
            {p.label}
          </button>
        ))}
        <button type="button" disabled={areas.length >= 10} onClick={() => onChange([...areas, [[0, 0], [1, 1]]])}>
          Custom box
        </button>
      </div>
    </div>
  )
}

function AiSection({ d, settings, onSaved }) {
  const ai = d.ai
  return (
    <Section
      id="ai"
      code="02"
      title="AI · Gemini"
      aside={
        <span className={`adm-pill ${ai.enabled ? 'on' : 'off'}`}>
          {!ai.key_set ? 'No API key on the server' : ai.enabled ? `Online · ${ai.model}` : 'Switched off'}
        </span>
      }
    >
      <div className="adm-tiles">
        <Tile label="Requests today" value={`${fmt(ai.today.used)} / ${fmt(ai.today.limit)}`} meter={pct(ai.today.used, ai.today.limit)} sub={`Day resets at midnight Pacific (${ai.today.day_pacific})`} />
        <Tile label="Left today" value={fmt(ai.today.left)} sub={`${ai.today.user_daily_limit} per user per day`} />
        <Tile label="This minute" value={`${fmt(ai.today.this_minute)} / ${fmt(ai.today.per_minute_limit)}`} meter={pct(ai.today.this_minute, ai.today.per_minute_limit)} />
        <Tile
          label={`Cost, last ${d.days} days`}
          value={usd(ai.period.cost_usd)}
          sub={`At list price ($${ai.period.price.input_per_m} / $${ai.period.price.output_per_m} per M tokens in/out); the free tier bills $0`}
        />
      </div>
      <p className="adm-note">
        {ai.quota_note.split('aistudio.google.com/rate-limit')[0]}
        <a href="https://aistudio.google.com/rate-limit" target="_blank" rel="noreferrer">
          aistudio.google.com/rate-limit
        </a>
        {ai.quota_note.split('aistudio.google.com/rate-limit')[1]}
      </p>

      <h3>Gemini requests per day (Pacific)</h3>
      <BarChart
        rows={ai.daily}
        value={(r) => r.requests}
        label="Gemini requests"
        tip={(r) => [`${fmt(r.requests)} requests`, `${fmt(r.cache_hits)} answered from cache`, `${fmt(r.errors)} ${r.errors === 1 ? 'error' : 'errors'}`, `${fmt(r.input_tokens + r.output_tokens)} tokens`, usd(r.cost_usd)]}
      />

      <div className="adm-cols">
        <div>
          <h3>By feature, last {d.days} days</h3>
          {ai.by_feature.length ? (
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Feature</th>
                  <th>Requests</th>
                  <th>Cached</th>
                  <th>Errors</th>
                  <th>p50 / p95</th>
                  <th>Cost</th>
                </tr>
              </thead>
              <tbody>
                {ai.by_feature.map((f) => (
                  <tr key={f.feature}>
                    <td>{FEATURE_LABEL[f.feature] ?? f.feature}</td>
                    <td>{fmt(f.requests)}</td>
                    <td>{fmt(f.cache_hits)}</td>
                    <td className={f.errors ? 'adm-bad' : ''}>{fmt(f.errors)}</td>
                    <td>{f.p50_ms != null ? `${(f.p50_ms / 1000).toFixed(1)}s / ${(f.p95_ms / 1000).toFixed(1)}s` : '–'}</td>
                    <td>{usd(f.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="adm-empty">No AI use in this period.</p>
          )}
        </div>
        <div>
          <h3>Who used it today</h3>
          {ai.users_today.length ? (
            <table className="adm-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>Requests</th>
                </tr>
              </thead>
              <tbody>
                {ai.users_today.map((u) => (
                  <tr key={u.user_id ?? 'other'}>
                    <td>{u.name || u.email || 'Unknown user'}</td>
                    <td>{u.role ?? '–'}</td>
                    <td>
                      {fmt(u.used)}
                      {u.user_id && u.used >= ai.today.user_daily_limit && <em className="adm-bad"> at limit</em>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="adm-empty">Nobody has used the AI today.</p>
          )}
          {ai.tools.length > 0 && (
            <>
              <h3>Copilot tools</h3>
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>Calls</th>
                    <th>Failed</th>
                    <th>Avg</th>
                  </tr>
                </thead>
                <tbody>
                  {ai.tools.map((t) => (
                    <tr key={t.tool}>
                      <td>{t.tool}</td>
                      <td>{fmt(t.calls)}</td>
                      <td className={t.failures ? 'adm-bad' : ''}>{fmt(t.failures)}</td>
                      <td>{t.avg_ms} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </div>

      <h3>AI settings</h3>
      <SettingsForm group="ai" data={settings.ai} onSaved={onSaved('ai')}>
        {(v, set) => (
          <>
            <Toggle label="AI features on" hint="Off: the copilot and every ✦ button say the AI is switched off. The API key stays on the server." checked={v.enabled} onChange={(enabled) => set({ enabled })} />
            <div className="adm-grid">
              <NumberField label="Requests per day (whole app)" hint={`Keep at or below Google's limit for ${settings.server.model}. Default ${settings.ai.defaults.daily_limit}.`} value={v.daily_limit} min={1} onChange={(daily_limit) => set({ daily_limit })} />
              <NumberField label="Requests per user per day" hint={`Default ${settings.ai.defaults.user_daily_limit}`} value={v.user_daily_limit} min={1} onChange={(user_daily_limit) => set({ user_daily_limit })} />
              <NumberField label="Requests per minute" hint={`Default ${settings.ai.defaults.per_minute}`} value={v.per_minute} min={1} onChange={(per_minute) => set({ per_minute })} />
            </div>
            <p className="adm-note">The model and API key stay in the server&apos;s .env (secrets are never stored in the database).</p>
          </>
        )}
      </SettingsForm>
    </Section>
  )
}

function WatchSection({ d, settings, onSaved }) {
  const w = d.watch
  const s = w.status
  const statusText = !s
    ? 'Detectors not running (start the ingestor under Live feed)'
    : !s.enabled
      ? 'Switched off'
      : s.warming_up
        ? `Warming up · ${fmt(s.ships_tracked)} ships`
        : `Watching ${fmt(s.ships_tracked)} ships · ${fmt(s.messages_per_minute)} reports/min`
  return (
    <Section id="watch" code="03" title="AI watch" aside={<span className={`adm-pill ${s?.enabled && !s.warming_up ? 'on' : 'off'}`}>{statusText}</span>}>
      <div className="adm-tiles">
        <Tile label="Open events (72 h)" value={fmt(w.open.total)} sub={`${fmt(w.open.high)} scored 60 or more`} />
        <Tile label="Reviewed by operators" value={fmt(w.verdicts.reviewed)} sub={w.verdicts.useful_share != null ? `${Math.round(w.verdicts.useful_share * 100)}% marked useful` : 'None yet'} />
        <Tile label="Ongoing now" value={fmt(s?.ongoing ?? 0)} sub="Still happening, by the detectors' count" />
      </div>
      {s?.enabled && !s.warming_up && !s.ships_tracked && <p className="adm-note adm-warn">No AIS data in the watch areas. The detectors can only flag ships the feed reports.</p>}

      <h3>Events found per day (UTC)</h3>
      <BarChart
        rows={w.daily}
        value={(r) => WATCH_TYPES.reduce((n, t) => n + (r[t.id] ?? 0), 0)}
        label="Watch events"
        tip={(r) => WATCH_TYPES.filter((t) => r[t.id]).map((t) => `${t.label}: ${r[t.id]}`).concat(WATCH_TYPES.some((t) => r[t.id]) ? [] : ['No events'])}
      />

      {w.verdicts.by_type.length > 0 && (
        <table className="adm-table">
          <thead>
            <tr>
              <th>Event type</th>
              <th>Useful</th>
              <th>False alarm</th>
            </tr>
          </thead>
          <tbody>
            {w.verdicts.by_type.map((r) => (
              <tr key={r.type}>
                <td>{WATCH_TYPES.find((t) => t.id === r.type)?.label ?? r.type}</td>
                <td>{fmt(r.useful)}</td>
                <td>{fmt(r.false_alarm)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>Watch settings</h3>
      <SettingsForm group="watch" data={settings.watch} onSaved={onSaved('watch')}>
        {(v, set) => (
          <>
            <Toggle label="AI watch on" hint="Off: the detectors stop and ongoing events are closed." checked={v.enabled} onChange={(enabled) => set({ enabled })} />
            <AreasEditor areas={v.areas} onChange={(areas) => set({ areas })} />
            <div className="adm-grid">
              <NumberField label="Went dark after (min)" hint="A moving ship silent this long, while ships near it are still heard" value={v.dark_minutes} min={10} onChange={(dark_minutes) => set({ dark_minutes })} />
              <NumberField label="Loitering after (min)" hint="Under 2 kn within 1 km this long" value={v.loiter_minutes} min={10} onChange={(loiter_minutes) => set({ loiter_minutes })} />
              <NumberField label="Meeting after (min)" hint="Two slow ships within 500 m this long" value={v.meet_minutes} min={10} onChange={(meet_minutes) => set({ meet_minutes })} />
              <NumberField label="Warm-up after a restart (min)" hint="Nothing is flagged while the detectors learn" value={v.warmup_minutes} min={0} onChange={(warmup_minutes) => set({ warmup_minutes })} />
              <NumberField label="Most new events per day" hint="Protects the database from a noisy rule" value={v.max_events_per_day} min={1} onChange={(max_events_per_day) => set({ max_events_per_day })} />
              <NumberField label="Keep events (days)" value={v.retention_days} min={1} max={90} onChange={(retention_days) => set({ retention_days })} />
            </div>
            <p className="adm-note">Applies within a minute, without a restart. Turning the watch off or changing its areas closes the ongoing events and starts the detectors again, with the warm-up.</p>
          </>
        )}
      </SettingsForm>
    </Section>
  )
}

function SystemSection({ d }) {
  const sys = d.system
  const ing = sys.ingest
  return (
    <Section id="system" code="06" title="System">
      <div className="adm-tiles">
        <Tile label="AIS feed" value={ing ? (ing.connected ? 'Connected' : ing.feed_enabled === false ? 'Stopped' : 'Disconnected') : 'Ingestor not running'} sub={ing ? `${ing.msgPerSec} messages/s` : 'Start it under Live feed'} />
        <Tile label="Ships heard, last hour" value={fmt(sys.ships_last_hour)} />
        <Tile label="Database" value={`${fmt(sys.db_mb)} / ${fmt(sys.db_limit_mb)} MB`} meter={pct(sys.db_mb, sys.db_limit_mb)} />
        <Tile label="Users" value={fmt(Object.values(sys.users_by_role).reduce((a, b) => a + b, 0))} sub={Object.entries(sys.users_by_role).map(([r, n]) => `${n} ${r}`).join(' · ')} />
        <Tile label="Open zone alerts" value={fmt(sys.open_alerts)} />
      </div>
    </Section>
  )
}

/** Admin dashboard (/admin): AI usage and limits, the AI watch, system health, and their settings. */
function AdminDashboard() {
  const theme = useSelector((state) => state.theme.mode)
  const [days, setDays] = useState(14)
  const [data, setData] = useState(null)
  const [settings, setSettings] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(
    async (signal) => {
      setLoading(true)
      try {
        const [d, s] = await Promise.all([adminApi.dashboard(days, signal), adminApi.settings(signal)])
        setData(d)
        setSettings(s)
        setError(null)
      } catch (err) {
        if (!signal?.aborted) setError(err.message || 'Could not load the dashboard.')
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [days],
  )

  useEffect(() => {
    const ctrl = new AbortController()
    load(ctrl.signal)
    const t = setInterval(() => load(ctrl.signal), 60_000)
    return () => {
      ctrl.abort()
      clearInterval(t)
    }
  }, [load])

  const onSaved = (key) => (res) => {
    setSettings((s) => ({ ...s, [key]: { ...s[key], ...res } }))
    load()
  }

  const sections = [
    ['feed', '01', 'Live feed'],
    ['ai', '02', 'AI · Gemini'],
    ['watch', '03', 'AI watch'],
    ['sim', '04', 'Simulator'],
    ['storage', '05', 'Storage'],
    ['system', '06', 'System'],
  ]
  const go = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  const feed = data?.system?.ingest
  const lights = data
    ? {
        feed: feed?.connected ? 'ok' : feed && feed.feed_enabled !== false && feed.live_feed !== false ? 'warn' : 'off',
        ai: data.ai.enabled ? 'ok' : 'off',
        watch: !data.watch.status ? 'off' : data.watch.status.warming_up ? 'warn' : data.watch.status.enabled ? 'ok' : 'off',
        sim: feed ? 'ok' : 'off',
        storage: data.system.db_mb / data.system.db_limit_mb >= 0.85 ? 'bad' : data.system.db_mb / data.system.db_limit_mb >= 0.7 ? 'warn' : 'ok',
        system: feed?.connected ? 'ok' : feed ? 'warn' : 'bad',
      }
    : {}

  return (
    <div className={`adm-page ${theme}`}>
      <div className="adm-shell">
        <aside className="adm-nav" aria-label="Dashboard sections">
          <div className="adm-brand">
            <span className="adm-brand-mark" aria-hidden="true" />
            <span>
              NAV·INTELLECT
              <small>Control console</small>
            </span>
          </div>
          <nav>
            {sections.map(([id, code, label]) => (
              <button key={id} type="button" onClick={() => go(id)}>
                <span className="adm-nav-code">{code}</span>
                <span className="adm-nav-label">{label}</span>
                <span className={`adm-led ${lights[id] ?? 'off'}`} aria-hidden="true" />
              </button>
            ))}
          </nav>
          <button type="button" className="adm-back" onClick={() => navigate('/')}>
            ← Back to map
          </button>
        </aside>

        <div className="adm-content">
          <header className="adm-header">
            <div>
              <span className="adm-eyebrow">Administration</span>
              <h1>Control console</h1>
            </div>
            <div className="adm-header-actions">
              <Clock />
              <label>
                <span className="adm-sr">Period</span>
                <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  <option value={7}>7 days</option>
                  <option value={14}>14 days</option>
                  <option value={30}>30 days</option>
                </select>
              </label>
              <button type="button" className="adm-ghost" onClick={() => load()} disabled={loading}>
                {loading ? 'Syncing…' : 'Refresh'}
              </button>
            </div>
          </header>

          {error && (
            <p className="adm-note adm-error" role="alert">
              {error}
            </p>
          )}
          {!data && !error && <p className="adm-empty">Loading…</p>}
          {data && settings && (
            <main className="adm-main">
              <IngestSection shipsLastHour={data.system.ships_last_hour} onChange={() => load()} />
              <AiSection d={data} settings={settings} onSaved={onSaved} />
              <WatchSection d={data} settings={settings} onSaved={onSaved} />
              <SimulatorSection watchSettings={settings.watch.value} ingestRunning={Boolean(data.system.ingest)} />
              <StorageSection settings={settings} watchSettings={settings.watch.value} SettingsForm={SettingsForm} NumberField={NumberField} onSaved={onSaved} />
              <SystemSection d={data} />
            </main>
          )}
        </div>
      </div>
    </div>
  )
}

/** UTC and local time, like a bridge clock. */
function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  const utc = now.toISOString().slice(11, 19)
  const local = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  return (
    <div className="adm-clock" aria-label={`UTC ${utc}`}>
      <span>
        <small>UTC</small>
        {utc}
      </span>
      <span>
        <small>LOCAL</small>
        {local}
      </span>
    </div>
  )
}

export default AdminDashboard
