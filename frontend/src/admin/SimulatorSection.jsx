/* eslint-disable react/prop-types -- internal components; the project does not use PropTypes */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { MapContainer, TileLayer, CircleMarker, Polyline, Rectangle, Tooltip, useMapEvents } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import { adminApi } from '../services/admin'
import { navigate } from '../hooks/usePath'
import Section from './Section'

/**
 * Simulator: pick a start and an end on the map and a simulated ship sails between them. The
 * ingestor sends its reports through the same pipeline as real AIS, so the live map, zone alerts
 * and the AI watch can be checked end to end. Scenarios make it behave in ways the AI watch should
 * catch. Simulated MMSIs start with 999 and their destination is "SIMULATION".
 */

const SCENARIOS = {
  none: { label: 'Normal voyage', help: 'Sails from start to end. Checks the live map, the track and zone alerts (enter, leave, speeding).' },
  stop: { label: 'Stops at sea (loitering)', help: 'Stops halfway, engines on (not anchored), then carries on.', rule: 'loiter_minutes', ruleName: 'Loitering at sea' },
  dark: { label: 'Goes dark', help: 'Turns its AIS off halfway and keeps sailing, while 3 escort ships alongside keep reporting.', rule: 'dark_minutes', ruleName: 'Went dark' },
  spoof: { label: 'One MMSI in two places', help: 'Halfway, every other report is placed about 55 km away (like a spoofed or shared MMSI).', ruleName: 'One MMSI in two places' },
  meet: { label: 'Meets another ship', help: 'A second ship (a tanker) comes alongside halfway; both stop within 200 m.', rule: 'meet_minutes', ruleName: 'Meeting at sea' },
}
const SHIP_TYPES = { cargo: 'Cargo', tanker: 'Tanker', passenger: 'Passenger', fishing: 'Fishing', tug: 'Tug' }
const TYPE_BY_CODE = { 70: 'Cargo', 80: 'Tanker', 60: 'Passenger', 30: 'Fishing', 52: 'Tug' }
const PHASE = { sailing: 'Sailing', stopped: 'Stopped at sea', dark: 'Dark (silent)', spoofing: 'Spoofing', arrived: 'Arrived' }

const toRad = (d) => (d * Math.PI) / 180
function km(a, b) {
  const dLat = toRad(b[0] - a[0])
  const dLon = toRad(b[1] - a[1])
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(h))
}
const inAreas = (p, areas) =>
  (areas || []).some(([[a, b], [c, d]]) => p[0] >= Math.min(a, c) && p[0] <= Math.max(a, c) && p[1] >= Math.min(b, d) && p[1] <= Math.max(b, d))
const fmtMin = (m) => (m >= 90 ? `${Math.floor(m / 60)} h ${Math.round(m % 60)} min` : `${Math.round(m)} min`)
const fmtPt = (p) => (p ? `${p[0].toFixed(3)}, ${p[1].toFixed(3)}` : '–')

function ClickToPick({ onPick }) {
  useMapEvents({ click: (e) => onPick([Math.round(e.latlng.lat * 1e4) / 1e4, Math.round(e.latlng.lng * 1e4) / 1e4]) })
  return null
}

function SimulatorSection({ watchSettings, ingestRunning }) {
  const [from, setFrom] = useState(null)
  const [to, setTo] = useState(null)
  const [picking, setPicking] = useState('from')
  const [form, setForm] = useState({ name: '', ship_type: 'cargo', speed_kn: 12, interval_s: 10, scenario: 'none', scenario_minutes: 30 })
  const [sims, setSims] = useState([])
  const [busy, setBusy] = useState(null)
  const [message, setMessage] = useState(null)
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))

  const load = useCallback(async (signal) => {
    try {
      setSims(await adminApi.simulations(signal))
    } catch (err) {
      if (!signal?.aborted) setMessage({ error: true, text: err.message })
    }
  }, [])

  useEffect(() => {
    const ctrl = new AbortController()
    load(ctrl.signal)
    const t = setInterval(() => load(ctrl.signal), 5000)
    return () => {
      ctrl.abort()
      clearInterval(t)
    }
  }, [load])

  const pick = (p) => {
    if (picking === 'from') {
      setFrom(p)
      setPicking('to')
    } else {
      setTo(p)
      setPicking(null)
    }
  }

  const scenario = SCENARIOS[form.scenario]
  const ruleMinutes = scenario.rule ? watchSettings?.[scenario.rule] : null
  const chooseScenario = (id) => {
    const rule = SCENARIOS[id].rule
    set({ scenario: id, scenario_minutes: rule && watchSettings ? watchSettings[rule] + 15 : id === 'spoof' ? 20 : 30 })
  }

  const distance = from && to ? km(from, to) : null
  const sailing = distance ? (distance / 1.852 / form.speed_kn) * 60 : null
  const total = sailing ? sailing + (form.scenario === 'stop' || form.scenario === 'meet' ? form.scenario_minutes : 0) : null

  const warnings = []
  if (from && to && watchSettings && form.scenario !== 'none') {
    const mid = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    if (!watchSettings.enabled) warnings.push('The AI watch is switched off, so it will not flag this.')
    else if (!inAreas(mid, watchSettings.areas)) warnings.push('The halfway point is outside the AI watch areas, so the watch will not see it. Pick a route inside a watch area (dashed boxes).')
    if (ruleMinutes && form.scenario_minutes < ruleMinutes) warnings.push(`${scenario.ruleName} is only flagged after ${ruleMinutes} min (AI watch settings). Make it longer or lower that setting.`)
    if (sailing && sailing < 25) warnings.push('The route is short: the event happens halfway, so give the ship enough sea to sail first.')
    if (sailing && sailing / 2 > 120) warnings.push(`The event only starts after about ${fmtMin(sailing / 2)}. For a quick test, pick a shorter route (20-60 km) or a higher speed.`)
  }
  if (!ingestRunning) warnings.push('The ingestor is not running. Simulated ships are sent by it: press Start ingestor under Live feed.')

  const start = async () => {
    setBusy('start')
    setMessage(null)
    try {
      const r = await adminApi.startSimulation({ ...form, name: form.name.trim() || undefined, from, to })
      setMessage({ text: `Started ${r.ships === 1 ? 'a simulated ship' : `${r.ships} simulated ships`} (MMSI from ${r.first_mmsi}). It appears on the map within a few seconds.` })
      load()
    } catch (err) {
      setMessage({ error: true, text: err.message })
    } finally {
      setBusy(null)
    }
  }

  const act = async (group, what) => {
    if (what === 'remove' && !window.confirm('Remove this simulation and everything it left behind (map, track, alerts, watch events)?')) return
    setBusy(group)
    try {
      if (what === 'stop') await adminApi.stopSimulation(group)
      else await adminApi.removeSimulation(group)
      load()
    } catch (err) {
      setMessage({ error: true, text: err.message })
    } finally {
      setBusy(null)
    }
  }

  const showOnMap = (s) => {
    const at = s.position ?? { lat: s.from[0], lon: s.from[1] }
    try {
      sessionStorage.setItem('css.focusShip', JSON.stringify({ mmsi: s.mmsi, lat: at.lat, lon: at.lon }))
    } catch {
      // storage unavailable: the map just opens where it was
    }
    navigate('/')
  }

  // One row per scenario (main ship), with its escorts / partner listed under it.
  const groups = useMemo(() => {
    const by = new Map()
    for (const s of sims) {
      const g = by.get(s.group_id) ?? { main: null, others: [] }
      if (s.role === 'main') g.main = s
      else g.others.push(s)
      by.set(s.group_id, g)
    }
    return [...by.entries()].filter(([, g]) => g.main)
  }, [sims])
  const running = sims.filter((s) => !s.stopped_at && s.status !== 'arrived')

  return (
    <Section
      id="sim"
      code="04"
      title="Simulator"
      aside={<span className={`adm-pill ${running.length ? 'on' : 'off'}`}>{running.length ? `${running.length} simulated ships running` : 'Nothing running'}</span>}
    >
      <p className="adm-note" style={{ marginTop: 0 }}>
        Send an artificial ship from one place to another to check that the live map, zone alerts and the AI watch work. Its reports go through the same
        pipeline as real AIS. Simulated ships have MMSIs starting with 999 and the destination SIMULATION.
      </p>

      <div className="sim-layout">
        <div className="sim-map">
          <div className="sim-map-bar">
            <button type="button" className={picking === 'from' ? 'active' : ''} onClick={() => setPicking('from')}>
              <span className="sim-dot start" /> Start: {fmtPt(from)}
            </button>
            <button type="button" className={picking === 'to' ? 'active' : ''} onClick={() => setPicking('to')}>
              <span className="sim-dot end" /> End: {fmtPt(to)}
            </button>
            {(from || to) && (
              <button type="button" className="adm-link" onClick={() => { setFrom(null); setTo(null); setPicking('from') }}>
                Clear
              </button>
            )}
          </div>
          <MapContainer center={[14, 78]} zoom={4} className="sim-leaflet" worldCopyJump>
            <TileLayer url="https://cartodb-basemaps-{s}.global.ssl.fastly.net/dark_all/{z}/{x}/{y}.png" attribution="&copy; OpenStreetMap contributors &copy; CARTO" />
            <ClickToPick onPick={pick} />
            {(watchSettings?.areas || []).map(([[a, b], [c, d]], i) => (
              // Not interactive, so clicks inside a watch area still place the route points.
              <Rectangle key={i} bounds={[[a, b], [c, d]]} interactive={false} pathOptions={{ color: '#d6a54a', weight: 1, dashArray: '4 4', fillOpacity: 0.05 }} />
            ))}
            {from && to && <Polyline positions={[from, to]} interactive={false} pathOptions={{ color: '#6eb6ff', weight: 2, dashArray: '6 6' }} />}
            {from && <CircleMarker center={from} radius={7} interactive={false} pathOptions={{ color: '#fff', weight: 2, fillColor: '#16a34a', fillOpacity: 1 }} />}
            {to && <CircleMarker center={to} radius={7} interactive={false} pathOptions={{ color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1 }} />}
            {running.filter((s) => s.position).map((s) => (
              <CircleMarker key={s.id} center={[s.position.lat, s.position.lon]} radius={5} pathOptions={{ color: '#fff', weight: 1.5, fillColor: '#f59e0b', fillOpacity: 1 }}>
                <Tooltip>{`${s.name} · ${PHASE[s.status] ?? s.status}`}</Tooltip>
              </CircleMarker>
            ))}
          </MapContainer>
          <small className="sim-hint">
            {picking ? `Click the map to place the ${picking === 'from' ? 'start' : 'end'}.` : 'Route set. Click Start or End above to move a point.'} Dashed brass
            boxes are the AI watch areas; orange dots are simulated ships now.
          </small>
        </div>

        <div className="sim-form">
          <div className="adm-grid sim-grid">
            <label className="adm-field">
              <span>Name</span>
              <input type="text" maxLength={14} placeholder="SIM 001" value={form.name} onChange={(e) => set({ name: e.target.value.toUpperCase() })} />
            </label>
            <label className="adm-field">
              <span>Ship type</span>
              <select value={form.ship_type} onChange={(e) => set({ ship_type: e.target.value })}>
                {Object.entries(SHIP_TYPES).map(([id, l]) => (
                  <option key={id} value={id}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            <label className="adm-field">
              <span>Speed (kn)</span>
              <input type="number" min={1} max={40} value={form.speed_kn} onChange={(e) => set({ speed_kn: Number(e.target.value) })} />
            </label>
            <label className="adm-field">
              <span>Report every (s)</span>
              <input type="number" min={2} max={60} value={form.interval_s} onChange={(e) => set({ interval_s: Number(e.target.value) })} />
            </label>
          </div>

          <fieldset className="sim-scenarios">
            <legend>What should happen on the way?</legend>
            {Object.entries(SCENARIOS).map(([id, s]) => (
              <label key={id} className={form.scenario === id ? 'active' : ''}>
                <input type="radio" name="scenario" checked={form.scenario === id} onChange={() => chooseScenario(id)} />
                <span>
                  {s.label}
                  <small>
                    {s.help}
                    {s.ruleName && ` Should raise "${s.ruleName}" in the AI watch.`}
                  </small>
                </span>
              </label>
            ))}
          </fieldset>
          {form.scenario !== 'none' && (
            <label className="adm-field">
              <span>For how long (min)</span>
              <input type="number" min={1} max={600} value={form.scenario_minutes} onChange={(e) => set({ scenario_minutes: Number(e.target.value) })} />
              {ruleMinutes != null && <small>The AI watch flags this after {ruleMinutes} min (change it in Watch settings above).</small>}
            </label>
          )}

          {distance != null && (
            <p className="adm-note">
              {distance.toFixed(1)} km · about {fmtMin(total)} in all
              {form.scenario !== 'none' && `, the ${form.scenario === 'meet' ? 'meeting' : 'event'} starts after about ${fmtMin(sailing / 2)}`}.
            </p>
          )}
          {warnings.map((w) => (
            <p key={w} className="adm-note adm-warn">
              {w}
            </p>
          ))}
          <div className="adm-form-actions">
            <button type="button" className="adm-primary" disabled={!from || !to || busy === 'start'} onClick={start}>
              {busy === 'start' ? 'Starting…' : 'Start simulation'}
            </button>
            {message && <span className={`adm-form-note ${message.error ? 'adm-error' : ''}`} role="status">{message.text}</span>}
          </div>
        </div>
      </div>

      <h3>Simulations (last 7 days)</h3>
      {groups.length ? (
        <div className="sim-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Ship</th>
                <th>Scenario</th>
                <th>Status</th>
                <th>Progress</th>
                <th>Found</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {groups.map(([group, { main, others }]) => {
                const live = !main.stopped_at && main.status !== 'arrived'
                const alerts = main.alerts + others.reduce((n, o) => n + o.alerts, 0)
                return (
                  <tr key={group}>
                    <td>
                      <strong>{main.name}</strong>
                      <small className="sim-sub">
                        MMSI {main.mmsi}
                        {others.length > 0 && ` + ${others.length} ${others[0].role === 'escort' ? (others.length === 1 ? 'escort' : 'escorts') : 'partner ship'}`} · {TYPE_BY_CODE[main.ship_type] ?? main.ship_type} · {main.speed_kn} kn
                      </small>
                    </td>
                    <td>{SCENARIOS[main.scenario]?.label ?? main.scenario}</td>
                    <td>
                      <span className={`sim-status ${main.status}`}>{main.stopped_at ? 'Stopped' : PHASE[main.status] ?? main.status}</span>
                      {live && main.minutes_left > 0 && <small className="sim-sub">{fmtMin(main.minutes_left)} left</small>}
                      {live && !main.position && <small className="sim-sub">No report on the map yet</small>}
                    </td>
                    <td>
                      {main.progress != null ? (
                        <span className="adm-meter sim-progress" role="meter" aria-valuenow={main.progress} aria-valuemin={0} aria-valuemax={100}>
                          <span style={{ width: `${main.progress}%` }} />
                        </span>
                      ) : (
                        '–'
                      )}
                    </td>
                    <td>
                      {main.watch_events} watch · {alerts} zone
                    </td>
                    <td>
                      <div className="sim-actions">
                      <button type="button" onClick={() => showOnMap(main)}>
                        Show on map
                      </button>
                      {live && (
                        <button type="button" disabled={busy === group} onClick={() => act(group, 'stop')}>
                          Stop
                        </button>
                      )}
                      <button type="button" className="adm-link" disabled={busy === group} onClick={() => act(group, 'remove')}>
                        {busy === group ? 'Removing…' : 'Remove'}
                      </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="adm-empty">No simulations yet. Pick a start and an end on the map, then Start simulation.</p>
      )}
    </Section>
  )
}

export default SimulatorSection
