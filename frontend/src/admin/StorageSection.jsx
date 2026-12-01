/* eslint-disable react/prop-types -- internal components; the project does not use PropTypes */
import { useCallback, useEffect, useState } from 'react'
import { adminApi } from '../services/admin'
import BarChart from './BarChart'
import Section from './Section'

/**
 * Storage: what fills the database, how long each kind of data is kept (editable), and buttons
 * to delete old data now. The free Supabase plan is 500 MB and goes read-only when full.
 */

// What each table is, in plain words, and which clean-up applies to it (null: managed automatically).
const TABLES = {
  vessel_tracks: { label: 'Track history', hint: 'Ship paths, one block per day', target: 'tracks', keep: 'track_days', unit: 'days' },
  vessel_positions: { label: 'Raw positions', hint: 'The last hours, before they are packed into tracks', target: null, keep: 'raw_hours' },
  vessel_latest: { label: 'Live map', hint: 'Each ship’s latest position', target: 'map', keep: 'latest_days', count: 'map_ships', oldest: 'map_oldest' },
  vessels: { label: 'Ship details', hint: 'Name, type, size of ships seen', target: 'ships', keep: 'vessels_days', count: 'ships' },
  alerts: { label: 'Zone alerts', hint: 'Enter, leave, speeding, loitering', target: 'alerts', keep: 'alerts_days', count: 'alerts', oldest: 'alerts_oldest' },
  watch_events: { label: 'AI watch events', hint: 'Dark ships, meetings, loitering', target: 'watch', keepFrom: 'watch', count: 'watch', oldest: 'watch_oldest' },
  ai_requests: { label: 'AI logs', hint: 'One row per Gemini request', target: 'ai_traces', keep: 'ai_trace_days', count: 'ai_traces', oldest: 'ai_traces_oldest' },
  audit_log: { label: 'Audit log', hint: 'Who changed what', target: 'audit', keep: 'audit_days', count: 'audit', oldest: 'audit_oldest' },
  knowledge_chunks: { label: 'AI knowledge base', hint: 'Reference notes for the copilot', target: null },
  _other: { label: 'Supabase & system', hint: 'Auth, extensions, Postgres internals', target: null },
}

const MB = 1024 * 1024
const mb = (b) => (b >= 100 * MB ? `${Math.round(b / MB)}` : (b / MB).toFixed(1))
const ago = (iso) => {
  if (!iso) return null
  const d = (Date.now() - Date.parse(iso)) / 86_400_000
  return d < 1 ? 'today' : `${Math.floor(d)} d`
}

function CleanupControl({ meta, defaultKeep, onDone }) {
  const [keep, setKeep] = useState(defaultKeep)
  const [busy, setBusy] = useState(false)
  useEffect(() => setKeep(defaultKeep), [defaultKeep])
  if (!meta.target) return <span className="adm-muted-tag">auto</span>
  const run = async () => {
    const what = meta.target === 'tracks' ? `track history older than the last ${keep} day${keep === 1 ? '' : 's'}` : `${meta.label.toLowerCase()} older than ${keep} days`
    if (!window.confirm(`Delete ${what}? This cannot be undone.`)) return
    setBusy(true)
    try {
      onDone(await adminApi.cleanup(meta.target, keep))
    } catch (err) {
      onDone({ error: err.message })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="stor-clean">
      <label>
        <span>keep</span>
        <input type="number" min={1} value={keep} onChange={(e) => setKeep(Math.max(1, Number(e.target.value) || 1))} />
        <span>d</span>
      </label>
      <button type="button" className="adm-danger" disabled={busy} onClick={run}>
        {busy ? 'Deleting…' : 'Delete older'}
      </button>
    </div>
  )
}

function StorageSection({ settings, watchSettings, SettingsForm, NumberField, onSaved }) {
  const [data, setData] = useState(null)
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (signal) => {
    try {
      setData(await adminApi.storage(signal))
    } catch (err) {
      if (!signal?.aborted) setMsg({ error: true, text: err.message })
    }
  }, [])
  useEffect(() => {
    const ctrl = new AbortController()
    load(ctrl.signal)
    return () => ctrl.abort()
  }, [load])

  const done = (r) => {
    if (r.error) setMsg({ error: true, text: r.error })
    else {
      const freed = r.before_bytes - r.after_bytes
      setMsg({
        text:
          r.deleted != null
            ? `Deleted ${r.deleted.toLocaleString()} ${r.unit}. Database now ${mb(r.after_bytes)} MB${freed > MB / 2 ? ` (${mb(freed)} MB freed)` : ''}.`
            : `Clean-up ran. Database now ${mb(r.after_bytes)} MB${freed > MB / 2 ? ` (${mb(freed)} MB freed)` : ''}.`,
      })
    }
    load()
  }

  const runNow = async () => {
    setBusy(true)
    try {
      done(await adminApi.runMaintenance())
    } catch (err) {
      setMsg({ error: true, text: err.message })
    } finally {
      setBusy(false)
    }
  }

  const v = settings.storage.value
  const total = data?.total_bytes ?? 0
  const limit = (data?.limit_mb ?? v.db_limit_mb) * MB
  const used = Math.min(100, (total / limit) * 100)
  const guard = data?.guard_percent ?? v.guard_percent
  const tone = used >= guard ? 'full' : used >= guard - 15 ? 'high' : ''
  const keepFor = (meta) => (meta.keepFrom === 'watch' ? watchSettings.retention_days : v[meta.keep]) ?? 7

  return (
    <Section
      id="storage"
      code="04"
      title="Storage"
      aside={
        <button type="button" className="adm-ghost" disabled={busy} onClick={runNow}>
          {busy ? 'Running…' : 'Run clean-up now'}
        </button>
      }
    >
      <div className="stor-gauge">
        <div className="stor-gauge-head">
          <span className="adm-tile-label">Database</span>
          <span className={`stor-gauge-value ${tone}`}>
            <strong>{data ? mb(total) : '—'}</strong>
            <span>/ {v.db_limit_mb} MB</span>
          </span>
          <span className="adm-tile-sub">{data ? `${Math.round(used)}% used · oldest track day dropped automatically above ${guard}%` : 'Loading…'}</span>
        </div>
        <div className={`stor-bar ${tone}`} role="meter" aria-valuenow={Math.round(used)} aria-valuemin={0} aria-valuemax={100} aria-label="Database size">
          <span className="stor-fill" style={{ width: `${used}%` }} />
          <span className="stor-guard" style={{ left: `${guard}%` }} title={`Guard at ${guard}%`} />
          {[25, 50, 75].map((t) => (
            <span key={t} className="stor-tick" style={{ left: `${t}%` }} />
          ))}
        </div>
      </div>

      {msg && <p className={`adm-note ${msg.error ? 'adm-error' : 'adm-ok'}`} role="status">{msg.text}</p>}

      {data && (
        <div className="stor-table-wrap">
          <table className="adm-table stor-table">
            <thead>
              <tr>
                <th>Data</th>
                <th className="num">MB</th>
                <th>Share</th>
                <th className="num">Rows</th>
                <th className="num">Oldest</th>
                <th>Kept</th>
                <th>Clean up now</th>
              </tr>
            </thead>
            <tbody>
              {data.tables
                .filter((t) => t.bytes > 0)
                .map((t) => {
                  const meta = TABLES[t.table] ?? { label: t.table, hint: '', target: null }
                  const share = total ? (t.bytes / total) * 100 : 0
                  const count = meta.count ? data.counts[meta.count] : null
                  const oldest = meta.oldest ? ago(data.counts[meta.oldest]) : t.table === 'vessel_tracks' && data.track_days[0] ? data.track_days[0].day : null
                  const kept = meta.keep === 'raw_hours' ? `${v.raw_hours} h` : meta.keep || meta.keepFrom ? `${keepFor(meta)} d` : '—'
                  return (
                    <tr key={t.table}>
                      <td>
                        <strong>{meta.label}</strong>
                        <small className="sim-sub">{meta.hint}</small>
                      </td>
                      <td className="num">{mb(t.bytes)}</td>
                      <td>
                        <span className="stor-share">
                          <span style={{ width: `${Math.max(1, share)}%` }} />
                        </span>
                      </td>
                      <td className="num">{count != null ? count.toLocaleString() : '—'}</td>
                      <td className="num">{oldest ?? '—'}</td>
                      <td>{kept}</td>
                      <td>
                        <CleanupControl meta={meta} defaultKeep={meta.target === 'tracks' ? Math.max(1, v.track_days - 1) : keepFor(meta)} onDone={done} />
                      </td>
                    </tr>
                  )
                })}
            </tbody>
          </table>
        </div>
      )}

      {data?.track_days?.length > 0 && (
        <>
          <h3>Track history per day (UTC)</h3>
          <BarChart rows={data.track_days} value={(r) => Math.round((r.bytes / MB) * 10) / 10} label="Track history (MB)" unit=" MB" tip={(r) => [`${mb(r.bytes)} MB`]} />
        </>
      )}

      <p className="adm-note">
        Old track days are dropped whole, so their space comes back at once. Deleted rows (alerts, logs) leave space Postgres reuses for new
        data; the reported size only shrinks after a full vacuum, so the number may not fall right away.
      </p>

      <h3>How long data is kept</h3>
      <SettingsForm group="storage" data={settings.storage} onSaved={onSaved('storage')}>
        {(d, set) => (
          <>
            <div className="adm-grid">
              <NumberField label="Track history (days)" hint="Ship paths. Usually the biggest table." value={d.track_days} min={1} max={60} onChange={(track_days) => set({ track_days })} />
              <NumberField label="Raw positions (hours)" hint="Before they are packed into tracks" value={d.raw_hours} min={2} max={48} onChange={(raw_hours) => set({ raw_hours })} />
              <NumberField label="Live map (days)" hint="Ships not heard this long leave the map" value={d.latest_days} min={1} max={60} onChange={(latest_days) => set({ latest_days })} />
              <NumberField label="Ship details (days)" hint="Names and types of ships not seen" value={d.vessels_days} min={1} max={365} onChange={(vessels_days) => set({ vessels_days })} />
              <NumberField label="Zone alerts (days)" value={d.alerts_days} min={1} max={365} onChange={(alerts_days) => set({ alerts_days })} />
              <NumberField label="AI logs (days)" value={d.ai_trace_days} min={1} max={365} onChange={(ai_trace_days) => set({ ai_trace_days })} />
              <NumberField label="Audit log (days)" value={d.audit_days} min={7} max={3650} onChange={(audit_days) => set({ audit_days })} />
              <NumberField label="Database limit (MB)" hint="Your plan's size; free Supabase is 500" value={d.db_limit_mb} min={100} onChange={(db_limit_mb) => set({ db_limit_mb })} />
              <NumberField label="Safety guard (%)" hint="Above this, the oldest track day is dropped" value={d.guard_percent} min={50} max={95} onChange={(guard_percent) => set({ guard_percent })} />
            </div>
            <p className="adm-note">Applied by the ingestor every 10 minutes, or now with “Run clean-up now”. AI watch events are kept as set in Watch settings.</p>
          </>
        )}
      </SettingsForm>
    </Section>
  )
}

export default StorageSection
