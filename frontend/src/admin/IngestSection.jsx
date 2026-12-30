/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */
import { useCallback, useEffect, useRef, useState } from 'react'
import { adminApi } from '../services/admin'
import Section from './Section'

const fmt = (n) => Number(n ?? 0).toLocaleString()
const ago = (iso) => {
  if (!iso) return null
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`
}

/** What each state means, in the operator's words. */
const STATE = {
  running: { pill: 'on', text: 'Live · receiving ships', note: null },
  connecting: { pill: 'warn', text: 'Connecting to aisstream…', note: 'The ingestor is running and is connecting to the AIS feed. Ships appear within a few seconds of connecting.' },
  paused: { pill: 'off', text: 'Stopped', note: 'The live feed is switched off: no new positions arrive, and ships on the map stay where they were last heard. Simulated ships and storage clean-up keep running.' },
  stopped: { pill: 'off', text: 'Ingestor not running', note: 'No ingestor process is running, so nothing is being received.' },
  no_key: { pill: 'warn', text: 'No AIS key on the server', note: 'The ingestor is running, but AISSTREAM_API_KEY is not set in backend/.env, so there is no live feed (simulated ships still work). Get a free key at aisstream.io, add it and restart the backend.' },
}

/**
 * Live feed (Admin dashboard): starts and stops the ingestion of live AIS. Start switches the
 * feed on and, when no ingestor process is running, has the API start one, so ships begin to
 * arrive on the map without touching a terminal. `onChange` reloads the rest of the dashboard.
 */
function IngestSection({ shipsLastHour, onChange }) {
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState(null) // 'start' | 'stop'
  const [error, setError] = useState(null)
  const [, tick] = useState(0)
  const changeRef = useRef(onChange)
  changeRef.current = onChange

  const load = useCallback(async (signal) => {
    try {
      setStatus(await adminApi.ingest(signal))
      setError(null)
    } catch (err) {
      if (!signal?.aborted) setError(err.message || 'Could not read the feed status.')
    }
  }, [])

  // Often while it is starting up, so the change shows at once; otherwise every 10 s.
  const state = status?.state
  // (Not while it reports why it cannot connect: that can last, and it retries by itself.)
  const settling = busy != null || (state === 'connecting' && !status?.error)
  useEffect(() => {
    const ctrl = new AbortController()
    load(ctrl.signal)
    const timer = setInterval(() => {
      load(ctrl.signal)
      tick((n) => n + 1)
    }, settling ? 2000 : 10_000)
    return () => {
      ctrl.abort()
      clearInterval(timer)
    }
  }, [load, settling])

  // The rest of the dashboard (ships heard, AI watch, simulator) follows the feed.
  const lastState = useRef(null)
  useEffect(() => {
    if (state && lastState.current && lastState.current !== state) changeRef.current?.()
    if (state) lastState.current = state
  }, [state])

  const act = async (what) => {
    setBusy(what)
    setError(null)
    try {
      setStatus(what === 'start' ? await adminApi.startIngest() : await adminApi.stopIngest())
    } catch (err) {
      setError(err.message || `Could not ${what} the feed.`)
    } finally {
      setBusy(null)
    }
  }

  const info = STATE[state] ?? { pill: 'off', text: 'Checking…', note: null }
  const on = state === 'running' || state === 'connecting' || state === 'no_key'
  // "stopped" with the switch on: the process is missing, so Start is what brings it back.
  const canStart = status && !on
  let note = info.note
  // Running but not delivering: say why (the ingestor keeps trying on its own).
  const feedError = status?.error
    ? /ENOTFOUND|EAI_AGAIN/.test(status.error)
      ? 'The AIS provider cannot be reached: its address (stream.aisstream.io) does not resolve right now. This is outside the app; the ingestor keeps retrying and ships arrive as soon as it is back.'
      : /rejected the subscription|401|403/i.test(status.error)
        ? `aisstream refused the connection (${status.error}). Check AISSTREAM_API_KEY in backend/.env.`
        : `Cannot connect to the AIS feed yet (${status.error}). The ingestor keeps retrying.`
    : null
  if (state === 'stopped') {
    note += status.can_start_process
      ? ' Press Start: the server starts it and connects to the AIS feed.'
      : ' This server is set not to start it (INGESTOR_AUTOSTART=false): start the ingestor service, then press Start.'
  }

  return (
    <Section id="feed" code="01" title="Live feed" aside={<span className={`adm-pill ${info.pill}`}>{busy === 'start' ? 'Starting…' : busy === 'stop' ? 'Stopping…' : feedError && state === 'connecting' ? 'Cannot reach aisstream · retrying' : info.text}</span>}>
      <div className="adm-feed">
        <div className="adm-feed-actions">
          {canStart ? (
            <button type="button" className="adm-primary adm-feed-button" disabled={busy != null} onClick={() => act('start')}>
              {busy === 'start' ? 'Starting…' : 'Start ingestor'}
            </button>
          ) : (
            <button type="button" className="adm-danger adm-feed-button" disabled={!status || busy != null} onClick={() => act('stop')}>
              {busy === 'stop' ? 'Stopping…' : 'Stop ingestor'}
            </button>
          )}
          <p>
            {on
              ? 'Ships are received from aisstream.io and written to the map, tracks, alerts and the AI watch.'
              : 'Start to receive live ships. They appear on the map within a few seconds.'}
          </p>
        </div>
        <div className="adm-tiles">
          <div className="adm-tile">
            <span className="adm-tile-label">AIS messages</span>
            <strong className="adm-tile-value">{state === 'running' ? `${fmt(status.messages_per_second)} /s` : '–'}</strong>
            <span className="adm-tile-sub">{status?.last_message_at ? `Last message ${ago(status.last_message_at)}` : 'No message yet'}</span>
          </div>
          <div className="adm-tile">
            <span className="adm-tile-label">Ships heard, last hour</span>
            <strong className="adm-tile-value">{fmt(shipsLastHour)}</strong>
          </div>
          <div className="adm-tile">
            <span className="adm-tile-label">Ingestor process</span>
            <strong className="adm-tile-value">{!status ? '–' : status.process_running ? 'Running' : 'Not running'}</strong>
            <span className="adm-tile-sub">
              {status?.process_running ? `${status.managed ? 'Started by the server' : 'Started separately'}${status.started_at ? ` · up since ${new Date(status.started_at).toLocaleTimeString()}` : ''}` : 'Start launches it'}
            </span>
          </div>
        </div>
      </div>
      {feedError ? <p className="adm-note adm-warn">{feedError}</p> : note && <p className={`adm-note ${state === 'no_key' || state === 'stopped' ? 'adm-warn' : ''}`}>{note}</p>}
      {error && (
        <p className="adm-note adm-error" role="alert">
          {error}
        </p>
      )}
    </Section>
  )
}

export default IngestSection
