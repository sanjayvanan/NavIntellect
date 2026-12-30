/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { useMap } from 'react-leaflet'
import L from 'leaflet'
import { apiFetch } from '../services/api'
import { upsertShips } from '../store/shipSlice'
import {
  addFleetShip,
  editFleetShip,
  fleetName,
  loadFleet,
  removeFleetShip,
  selectFleet,
  selectFleetMmsis,
  selectFleetSummary,
  setShowFleetOnMap,
} from '../store/fleetSlice'
import { isPhoneLayout, timeAgo } from '../utils/alertText'
import { CloseIcon, SearchIcon } from './Icons'
import './TrackInfoPanel.css'
import './FleetPanel.css'

const DEBOUNCE_MS = 250
const STATUS = {
  underway: { label: 'Under way', short: 'Under way' },
  stopped: { label: 'Stopped', short: 'Stopped' },
  silent: { label: 'Silent (no report for an hour)', short: 'Silent' },
  no_position: { label: 'Not heard yet', short: 'Not heard' },
}
const FILTERS = ['underway', 'stopped', 'silent', 'no_position']

/** Label and notes editor for one fleet ship, with Remove. */
function FleetEditor({ ship, onDone }) {
  const dispatch = useDispatch()
  const [label, setLabel] = useState(ship.label ?? '')
  const [notes, setNotes] = useState(ship.notes ?? '')
  const [state, setState] = useState({ busy: false, error: null })

  const run = async (action) => {
    setState({ busy: true, error: null })
    try {
      await dispatch(action).unwrap()
      onDone()
    } catch (err) {
      setState({ busy: false, error: err.message || 'Could not save.' })
    }
  }

  return (
    <form
      className="fleet-editor"
      onSubmit={(e) => {
        e.preventDefault()
        run(editFleetShip({ mmsi: ship.mmsi, label: label.trim() || null, notes: notes.trim() || null }))
      }}
    >
      <label>
        <span>Your name for it</span>
        <input type="text" value={label} maxLength={60} placeholder={ship.track_name?.trim() || `MMSI ${ship.mmsi}`} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label>
        <span>Notes</span>
        <textarea value={notes} maxLength={500} rows={2} placeholder="Charter, crew, next port…" onChange={(e) => setNotes(e.target.value)} />
      </label>
      {state.error && <p className="fleet-error">{state.error}</p>}
      <div className="fleet-editor-actions">
        <button type="submit" className="fleet-primary" disabled={state.busy}>
          Save
        </button>
        <button type="button" onClick={onDone} disabled={state.busy}>
          Cancel
        </button>
        <button type="button" className="fleet-danger" disabled={state.busy} onClick={() => run(removeFleetShip(ship.mmsi))}>
          Remove from fleet
        </button>
      </div>
    </form>
  )
}

/** Search every known ship (name, MMSI, IMO, callsign) and add one to the fleet. */
function FleetAdd({ full }) {
  const dispatch = useDispatch()
  const mine = useSelector(selectFleetMmsis)
  const [text, setText] = useState('')
  const [results, setResults] = useState(null) // null = not searched
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)

  const q = text.trim()
  useEffect(() => {
    setError(null)
    if (q.length < 2) {
      setResults(null)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      apiFetch(`/api/vessels?${new URLSearchParams({ q, limit: '8' })}`, { signal: controller.signal })
        .then(setResults)
        .catch((err) => {
          if (err.name !== 'AbortError') setResults([])
        })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [q])

  const add = async (mmsi) => {
    setBusy(mmsi)
    setError(null)
    try {
      await dispatch(addFleetShip({ mmsi })).unwrap()
      setText('')
    } catch (err) {
      setError(err.message || 'Could not add the ship.')
    } finally {
      setBusy(null)
    }
  }

  // A full MMSI that no ship has reported yet can still be added; it shows up when first heard.
  const typedMmsi = /^\d{9}$/.test(q) ? Number(q) : null
  const unknownMmsi = typedMmsi && results && !results.some((r) => r.mmsi === typedMmsi) && !mine.has(typedMmsi) ? typedMmsi : null

  return (
    <div className="fleet-add" data-guide="fleet.add">
      <label className="ti-search">
        <SearchIcon size={16} />
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a ship: name, MMSI, IMO, callsign" aria-label="Find a ship to add to your fleet" />
      </label>
      {error && <p className="fleet-error">{error}</p>}
      {full && q.length >= 2 && <p className="fleet-error">Your fleet is full. Remove a ship to add another.</p>}
      {results && !full && (
        <ul className="fleet-results">
          {results.map((r) => (
            <li key={r.mmsi}>
              <span className="ti-main">
                <span className="ti-name">{r.track_name?.trim() || `MMSI ${r.mmsi}`}</span>
                <span className="ti-sub">
                  {r.type} · {r.mmsi}
                  {r.last_seen ? ` · ${timeAgo(r.last_seen)}` : ''}
                </span>
              </span>
              {mine.has(r.mmsi) ? (
                <span className="fleet-in">In fleet</span>
              ) : (
                <button type="button" className="fleet-primary" disabled={busy != null} onClick={() => add(r.mmsi)}>
                  {busy === r.mmsi ? 'Adding…' : 'Add'}
                </button>
              )}
            </li>
          ))}
          {unknownMmsi && (
            <li>
              <span className="ti-main">
                <span className="ti-name">MMSI {unknownMmsi}</span>
                <span className="ti-sub">Not heard yet. It appears on the map once it reports.</span>
              </span>
              <button type="button" className="fleet-primary" disabled={busy != null} onClick={() => add(unknownMmsi)}>
                {busy === unknownMmsi ? 'Adding…' : 'Add'}
              </button>
            </li>
          )}
          {!results.length && !unknownMmsi && <li className="fleet-none">No ship matches “{q}”. To add a ship that has not been heard yet, type its full 9-digit MMSI.</li>}
        </ul>
      )}
    </div>
  )
}

/**
 * My fleet (sidebar): the ships you follow as your own. Add ships by search (or from a ship's
 * details on the map), see at a glance which are under way, stopped or silent and which have
 * open alerts, give each your own name and notes, and jump to any of them on the map.
 */
function FleetPanel({ style, theme, onClose }) {
  const dispatch = useDispatch()
  const map = useMap()
  const ref = useRef(null)
  const fleet = useSelector(selectFleet)
  const summary = useSelector(selectFleetSummary)
  const { status, error, limit, showOnMap } = useSelector((state) => state.fleet)
  const selectedMmsi = useSelector((state) => state.ships.selectedShip?.mmsi ?? null)
  const [filter, setFilter] = useState(null)
  const [editing, setEditing] = useState(null)
  const [, tick] = useState(0)

  useEffect(() => {
    L.DomEvent.disableClickPropagation(ref.current)
    L.DomEvent.disableScrollPropagation(ref.current)
  }, [])

  // Fresh positions when the panel opens; "5m ago" keeps counting between refreshes.
  useEffect(() => {
    const request = dispatch(loadFleet())
    const timer = setInterval(() => tick((n) => n + 1), 30_000)
    return () => {
      clearInterval(timer)
      request.abort()
    }
  }, [dispatch])

  const shown = useMemo(() => (filter ? fleet.filter((s) => s.status === filter) : fleet), [fleet, filter])
  const located = fleet.filter((s) => s.latitude != null)

  const openShip = (ship) => {
    if (ship.latitude == null || ship.longitude == null) return
    dispatch(upsertShips([ship])) // on the map even when it is outside the loaded area
    window.handleShipSelect?.(ship)
    if (isPhoneLayout()) onClose() // on a phone the panel would hide the ship
  }

  const showAll = () => {
    if (!located.length) return
    const bounds = L.latLngBounds(located.map((s) => [s.latitude, s.longitude]))
    map.fitBounds(bounds.pad(0.2), { maxZoom: 11 })
    if (isPhoneLayout()) onClose()
  }

  return (
    <div ref={ref} className={`layer-control-panel track-info-panel fleet-panel ${theme}`} style={style} data-guide-panel="fleet">
      <div className="panel-header">
        <span>My fleet</span>
        <button className="panel-close" onClick={onClose} aria-label="Close">
          <CloseIcon size={16} />
        </button>
      </div>

      <div className="fleet-summary" aria-live="polite">
        <div className="ti-total">
          <strong>{status === 'loading' && !fleet.length ? '…' : summary.total}</strong>
          <span>
            {summary.total === 1 ? 'ship' : 'ships'} of {limit}
            {summary.alerts ? ` · ${summary.alerts} need attention` : ''}
          </span>
        </div>
        {fleet.length > 0 && (
          <div className="fleet-chips" role="group" aria-label="Filter by status" data-guide="fleet.filter">
            <button type="button" className={!filter ? 'active' : ''} onClick={() => setFilter(null)}>
              All
            </button>
            {FILTERS.filter((id) => summary[id]).map((id) => (
              <button key={id} type="button" className={`${id} ${filter === id ? 'active' : ''}`} aria-pressed={filter === id} onClick={() => setFilter(filter === id ? null : id)}>
                <span className={`fleet-dot ${id}`} aria-hidden="true" />
                {STATUS[id].short} <em>{summary[id]}</em>
              </button>
            ))}
          </div>
        )}
      </div>

      <FleetAdd full={fleet.length >= limit} />

      {fleet.length > 0 && (
        <div className="fleet-tools">
          <label>
            <input type="checkbox" checked={showOnMap} onChange={(e) => dispatch(setShowFleetOnMap(e.target.checked))} />
            <span>Ring my ships on the map</span>
          </label>
          <button type="button" onClick={showAll} disabled={!located.length} title="Zoom the map to show every fleet ship">
            Show all
          </button>
        </div>
      )}

      <div className="ti-list fleet-list" data-guide="fleet.list">
        {status === 'failed' && (
          <div className="ti-empty">
            <p>{error}</p>
            <button type="button" onClick={() => dispatch(loadFleet())}>
              Try again
            </button>
          </div>
        )}
        {status === 'loading' && !fleet.length && <div className="ti-empty">Loading your fleet…</div>}
        {status === 'ready' && !fleet.length && (
          <div className="ti-empty">
            <p>No ships in your fleet yet.</p>
            <small>Search above to add one, or open any ship on the map and choose “Add to my fleet”.</small>
          </div>
        )}
        {fleet.length > 0 && !shown.length && <div className="ti-empty">No fleet ship is {STATUS[filter].short.toLowerCase()} right now.</div>}
        <ul>
          {shown.map((s) => {
            const hasPosition = s.latitude != null
            const named = s.label && s.track_name?.trim() && s.label !== s.track_name.trim()
            return (
              <li key={s.mmsi} className={editing === s.mmsi ? 'editing' : ''}>
                <div className="fleet-row-wrap">
                  <button
                    type="button"
                    className={`ti-row fleet-row ${s.mmsi === selectedMmsi ? 'selected' : ''}`}
                    onClick={() => openShip(s)}
                    disabled={!hasPosition}
                    title={hasPosition ? 'Show this ship on the map' : 'No position yet: this ship has not been heard'}
                  >
                    <span className={`fleet-dot ${s.status}`} title={STATUS[s.status]?.label} aria-label={STATUS[s.status]?.label} />
                    <span className="ti-main">
                      <span className="ti-name">
                        {fleetName(s)}
                        {s.open_alerts > 0 && <em className="fleet-badge alert" title={`${s.open_alerts} open zone ${s.open_alerts === 1 ? 'alert' : 'alerts'}`}>{s.open_alerts}</em>}
                        {s.watch_events > 0 && <em className="fleet-badge watch" title={`${s.watch_events} AI watch ${s.watch_events === 1 ? 'event' : 'events'} to review`}>{s.watch_events}</em>}
                      </span>
                      <span className="ti-sub">
                        {named ? `${s.track_name.trim()} · ` : ''}
                        {s.type} · {s.mmsi}
                        {s.destination ? ` · → ${s.destination}` : ''}
                      </span>
                      {s.notes && <span className="ti-sub fleet-notes">{s.notes}</span>}
                    </span>
                    <span className="ti-side">
                      <span className="ti-speed">{hasPosition ? `${Number(s.speed_over_ground).toFixed(1)} kn` : '–'}</span>
                      <span className="ti-seen">{s.sensor_timestamp ? timeAgo(s.sensor_timestamp) : STATUS.no_position.short}</span>
                    </span>
                  </button>
                  <button type="button" className="fleet-edit" aria-label={`Edit ${fleetName(s)}`} aria-expanded={editing === s.mmsi} title="Name, notes, remove" onClick={() => setEditing(editing === s.mmsi ? null : s.mmsi)}>
                    ⋯
                  </button>
                </div>
                {editing === s.mmsi && <FleetEditor ship={s} onDone={() => setEditing(null)} />}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

export default FleetPanel
