/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { useMap } from 'react-leaflet'
import L from 'leaflet'
import { watchApi } from '../services/watch'
import { showTrack } from '../store/shipSlice'
import { WATCH_TYPES, SEVERITY_COLOR, describeWatch, scoreReasons, watchIcon, watchSeverity } from '../utils/watchText'
import { isPhoneLayout, timeAgo } from '../utils/alertText'
import AiExplain from './AiExplain'
import { CloseIcon } from './Icons'
import './Notifications.css'
import './WatchPanel.css'

const POLL_MS = 30_000

const areaText = (areas) =>
  (areas || [])
    .map(([[a, b], [c, d]]) => `lat ${Math.min(a, c)}..${Math.max(a, c)}, lon ${Math.min(b, d)}..${Math.max(b, d)}`)
    .join('; ')

function StatusLine({ summary }) {
  if (!summary) return null
  const s = summary.status
  const v = summary.verdicts
  let text
  let tone = 'ok'
  if (!s) {
    text = 'Detectors are not running. An admin can start the ingestor in the Admin dashboard (Live feed).'
    tone = 'off'
  } else if (s.enabled === false) {
    text = 'AI watch is switched off on the server (WATCH_ENABLED=false).'
    tone = 'off'
  } else if (s.warming_up) {
    text = `Warming up · tracking ${s.ships_tracked} ships. Nothing is flagged for the first minutes after a restart.`
    tone = 'warn'
  } else if (!s.ships_tracked) {
    text = `No AIS data in the watch area yet (${areaText(s.areas)}).`
    tone = 'warn'
  } else {
    text = `Watching ${s.ships_tracked.toLocaleString()} ships · ${s.messages_per_minute} reports/min`
  }
  return (
    <div className={`watch-status ${tone}`} data-guide="watch.status">
      <span className="watch-status-dot" aria-hidden="true" />
      <span>
        {text}
        {v?.reviewed > 0 && (
          <small>
            {' '}
            · operators found {Math.round(v.useful_share * 100)}% useful ({v.reviewed} reviewed)
          </small>
        )}
      </span>
    </div>
  )
}

/**
 * AI watch (sidebar radar): unusual behaviour found by rules over the live feed, with no zone
 * needed. Highest score first; ✦ explains one event, "Watch officer brief" sums up the shift.
 * Operators mark each event useful or a false alarm. Open events are drawn on the map.
 */
function WatchPanel({ style, theme, onClose }) {
  const dispatch = useDispatch()
  const map = useMap()
  const role = useSelector((state) => state.auth.user?.role)
  const canJudge = role === 'operator' || role === 'admin'
  const ref = useRef(null)
  const [tab, setTab] = useState('open')
  const [type, setType] = useState(null)
  const [items, setItems] = useState([])
  const [summary, setSummary] = useState(null)
  const [state, setState] = useState({ status: 'loading', error: null })
  const [, tick] = useState(0)

  useEffect(() => {
    L.DomEvent.disableClickPropagation(ref.current)
    L.DomEvent.disableScrollPropagation(ref.current)
  }, [])

  const load = useCallback(
    async (signal) => {
      try {
        const params = { status: tab, hours: '72', sort: tab === 'open' ? 'score' : 'recent', limit: '100' }
        if (type) params.type = type
        const [list, sum] = await Promise.all([watchApi.list(params, signal), watchApi.summary(signal)])
        setItems(list)
        setSummary(sum)
        setState({ status: 'ready', error: null })
      } catch (err) {
        if (signal?.aborted) return
        setState({ status: 'failed', error: err.message || 'Could not load the watch.' })
      }
    },
    [tab, type],
  )

  useEffect(() => {
    const ctrl = new AbortController()
    setState((s) => ({ ...s, status: 'loading' }))
    load(ctrl.signal)
    const timer = setInterval(() => {
      load(ctrl.signal)
      tick((n) => n + 1)
    }, POLL_MS)
    return () => {
      ctrl.abort()
      clearInterval(timer)
    }
  }, [load])

  const focus = useCallback(
    (e) => {
      window.handleShipFocus?.(e.mmsi, e.latitude, e.longitude)
      dispatch(showTrack({ mmsi: e.mmsi, hours: 6 }))
      if (isPhoneLayout()) onClose() // on a phone the panel would hide the ship
    },
    [dispatch, onClose],
  )

  // Markers for the listed events while the panel is open.
  useEffect(() => {
    const layer = L.layerGroup().addTo(map)
    for (const e of items) {
      if (e.latitude == null) continue
      const color = SEVERITY_COLOR[watchSeverity(e.score)]
      const { title } = describeWatch(e)
      L.circleMarker([e.latitude, e.longitude], {
        radius: 11,
        color,
        weight: 2,
        fillColor: color,
        fillOpacity: e.ended_at ? 0.08 : 0.22,
        dashArray: e.ended_at ? '3 4' : null,
        className: 'watch-marker',
      })
        .bindTooltip(`${watchIcon(e.type)} ${title} · score ${e.score}`, { direction: 'top', offset: [0, -8] })
        .on('click', () => focus(e))
        .addTo(layer)
    }
    return () => {
      map.removeLayer(layer)
    }
  }, [map, items, focus])

  const judge = async (e, verdict) => {
    try {
      await watchApi.verdict(e.id, verdict)
      setItems((list) => list.filter((x) => x.id !== e.id))
      load()
    } catch (err) {
      setState((s) => ({ ...s, error: err.message || 'Could not save.' }))
    }
  }

  const counts = Object.fromEntries((summary?.open?.by_type ?? []).map((r) => [r.type, r.open]))

  return (
    <div ref={ref} className={`layer-control-panel notifications-panel watch-panel ${theme}`} style={style} data-guide-panel="watch">
      <div className="panel-header">
        <span>AI watch</span>
        <button className="panel-close" onClick={onClose} aria-label="Close">
          <CloseIcon size={16} />
        </button>
      </div>

      <StatusLine summary={summary} />

      <AiExplain className="watch-brief" label="Watch officer brief" guide="watch.brief" load={(signal) => watchApi.brief(signal)} />

      <div className="watch-tabs" role="tablist">
        {[
          ['open', `To review${summary?.open?.total ? ` (${summary.open.total})` : ''}`],
          ['reviewed', 'Reviewed'],
        ].map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      <div className="watch-chips" data-guide="watch.filter">
        <button type="button" className={!type ? 'active' : ''} onClick={() => setType(null)}>
          All
        </button>
        {WATCH_TYPES.map((t) => (
          <button key={t.id} type="button" className={type === t.id ? 'active' : ''} onClick={() => setType(type === t.id ? null : t.id)}>
            <span aria-hidden="true">{t.icon}</span> {t.label}
            {tab === 'open' && counts[t.id] ? <em>{counts[t.id]}</em> : null}
          </button>
        ))}
      </div>

      {state.status === 'failed' && !items.length && (
        <div className="notif-empty">
          <p>{state.error}</p>
          <button type="button" className="notif-retry" onClick={() => load()}>
            Try again
          </button>
        </div>
      )}
      {state.status === 'loading' && !items.length && <div className="notif-empty">Loading…</div>}
      {state.status === 'ready' && !items.length && (
        <div className="notif-empty">
          <p>{tab === 'open' ? 'Nothing unusual to review.' : 'No reviewed events yet.'}</p>
          <small>
            Rules watch for ships going dark, one MMSI in two places, loitering at sea and meetings at sea, without any zone.
          </small>
        </div>
      )}

      {items.length > 0 && (
        <ul className="notif-list watch-list" data-guide="watch.list">
          {items.map((e) => {
            const { title, detail } = describeWatch(e)
            const sev = watchSeverity(e.score)
            return (
              <li key={e.id} className={e.ended_at ? 'ended' : ''}>
                <button type="button" className={`notif-item sev-${sev}`} onClick={() => focus(e)} title={`Show on the map\n\nScore ${e.score}:\n${scoreReasons(e)}`}>
                  <span className="alert-icon" aria-hidden="true">
                    {watchIcon(e.type)}
                  </span>
                  <span className="notif-body">
                    <span className="alert-text">
                      <strong>{title}</strong>
                    </span>
                    <span className="notif-meta">
                      <span>{detail}</span>
                    </span>
                    <span className="notif-meta">
                      <span className={`watch-score sev-${sev}`}>{e.score}</span>
                      <time dateTime={e.detected_at} title={new Date(e.detected_at).toLocaleString()}>
                        {timeAgo(e.detected_at)}
                      </time>
                      <span>· {e.ended_at ? 'ended' : 'ongoing'}</span>
                      {e.verdict && <span className={`watch-verdict ${e.verdict}`}>· {e.verdict === 'useful' ? 'Useful' : 'False alarm'}</span>}
                    </span>
                  </span>
                </button>
                <AiExplain iconOnly className="notif-explain" label="Why it matters" guide="watch.explain" load={(signal) => watchApi.explain(e.id, signal)} />
                {canJudge && tab === 'open' && (
                  <div className="watch-actions" data-guide="watch.verdict">
                    <button type="button" onClick={() => judge(e, 'useful')}>
                      Useful
                    </button>
                    <button type="button" onClick={() => judge(e, 'false_alarm')}>
                      False alarm
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export default WatchPanel
