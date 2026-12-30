import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CAMERA_MODES, TIME_MODES, ShipScene } from './scene'
import { compassPoint } from './geo'
import { toDMS } from '../utils/coords'
import './Ship3DView.css'

const CAMERAS = { chase: 'Follow', orbit: 'Orbit', bridge: 'Bridge', top: 'Overhead' }
const TIMES = { live: 'Live sun', day: 'Day', sunset: 'Sunset', night: 'Night' }
const TAPE = ['N', '15', '30', 'NE', '60', '75', 'E', '105', '120', 'SE', '150', '165', 'S', '195', '210', 'SW', '240', '255', 'W', '285', '300', 'NW', '330', '345']
const TAPE_STEP_PX = 46 // one 15° mark

const ago = (ms) => {
  if (!ms) return 'no report time'
  const s = Math.max(0, Math.round((Date.now() - Number(ms)) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`
}
const distanceText = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : m < 20_000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`)

/**
 * The ship in 3D, full screen: its model on a moving sea with the real coast around it, the ships
 * nearby, and a follow camera you can swing round it. Everything shown is the live data: the
 * ship moves at its reported speed and course, the land is real elevation and imagery, the sun
 * is where it really is over the ship (or pick a time of day).
 *
 * ship: the selected ship in the map's shape (+ optional length, beam in metres); nearby: other
 * ships in the same shape; onPickShip(mmsi): another ship was clicked; onClose.
 */
function Ship3DView({ ship, nearby = [], onClose, onPickShip, initialCamera = 'chase', initialTime = 'live' }) {
  const canvasRef = useRef(null)
  const sceneRef = useRef(null)
  const [error, setError] = useState(null)
  const [hud, setHud] = useState(null)
  const [progress, setProgress] = useState({ loaded: 0, total: 1, land: 0 })
  const [camera, setCamera] = useState(initialCamera)
  const [time, setTime] = useState(initialTime)
  const [, tick] = useState(0)
  const pickRef = useRef(onPickShip)
  pickRef.current = onPickShip
  const shipRef = useRef(ship)
  shipRef.current = ship

  // One engine for as long as the view is open.
  useEffect(() => {
    const canvas = canvasRef.current
    let scene
    try {
      scene = new ShipScene(canvas, {
        ship: shipRef.current,
        onHud: setHud,
        onProgress: setProgress,
        onPick: (mmsi) => pickRef.current?.(mmsi),
      })
    } catch (err) {
      setError(err?.message || 'This browser could not start 3D graphics (WebGL).')
      return
    }
    sceneRef.current = scene
    scene.setCamera(initialCamera)
    scene.setTime(initialTime)
    const fit = () => scene.resize(canvas.clientWidth, canvas.clientHeight)
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(canvas)
    const lost = (e) => {
      e.preventDefault()
      setError('The graphics context was lost. Close the 3D view and open it again.')
    }
    canvas.addEventListener('webglcontextlost', lost)
    return () => {
      observer.disconnect()
      canvas.removeEventListener('webglcontextlost', lost)
      scene.dispose()
      sceneRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- created once; later changes go through the effects below
  }, [])

  useEffect(() => {
    sceneRef.current?.setShip(ship)
  }, [ship])
  useEffect(() => {
    sceneRef.current?.setNearby(nearby)
  }, [nearby, ship.mmsi])
  useEffect(() => {
    sceneRef.current?.setCamera(camera)
  }, [camera])
  useEffect(() => {
    sceneRef.current?.setTime(time)
  }, [time])

  // Keys: Esc closes, 1-4 pick a camera, C steps through them, T steps through the times of day.
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest?.('input, textarea, select')) return
      if (e.key === 'Escape') onClose()
      else if (e.key >= '1' && e.key <= '4') setCamera(CAMERA_MODES[Number(e.key) - 1])
      else if (e.key === 'c' || e.key === 'C') setCamera((m) => CAMERA_MODES[(CAMERA_MODES.indexOf(m) + 1) % CAMERA_MODES.length])
      else if (e.key === 't' || e.key === 'T') setTime((m) => TIME_MODES[(TIME_MODES.indexOf(m) + 1) % TIME_MODES.length])
    }
    window.addEventListener('keydown', onKey)
    const timer = setInterval(() => tick((n) => n + 1), 5000) // "12s ago" keeps counting
    return () => {
      window.removeEventListener('keydown', onKey)
      clearInterval(timer)
    }
  }, [onClose])

  const name = ship.track_name?.trim() || `MMSI ${ship.mmsi}`
  const speed = Number(ship.speed_over_ground) || 0
  const loading = progress.loaded < progress.total
  const bearing = hud?.viewBearing ?? 0
  const night = hud ? hud.sunElevation < -4 : false

  return createPortal(
    <div className="s3d" role="dialog" aria-label={`3D view of ${name}`}>
      <canvas ref={canvasRef} className="s3d-canvas" />

      {error ? (
        <div className="s3d-error">
          <strong>3D view unavailable</strong>
          <p>{error}</p>
          <button type="button" onClick={onClose}>
            Back to the map
          </button>
        </div>
      ) : (
        <>
          <div className="s3d-vignette" aria-hidden="true" />

          <header className="s3d-card s3d-id">
            <span className="s3d-live">
              <i aria-hidden="true" /> LIVE
            </span>
            <h2>{name}</h2>
            <p>
              {ship.type || 'Vessel'} · MMSI {ship.mmsi}
            </p>
            <p className="s3d-dim">
              Last report {ago(ship.sensor_timestamp)}
              {ship.length ? ` · ${Math.round(ship.length)} × ${Math.round(ship.beam || 0)} m` : ''}
            </p>
          </header>

          <div className="s3d-compass" aria-label={`Looking ${compassPoint(bearing)}, ${Math.round(bearing)} degrees`}>
            <div className="s3d-tape" style={{ transform: `translateX(${-(bearing / 15) * TAPE_STEP_PX}px)` }}>
              {[...TAPE, ...TAPE, ...TAPE].map((label, i) => (
                <span key={i} className={Number.isNaN(Number(label)) ? 'major' : ''}>
                  {label}
                </span>
              ))}
            </div>
            <span className="s3d-needle" aria-hidden="true" />
            <output>{String(Math.round(bearing) % 360).padStart(3, '0')}°</output>
          </div>

          <button type="button" className="s3d-close" onClick={onClose} aria-label="Close the 3D view">
            <span aria-hidden="true">✕</span> Map <kbd>Esc</kbd>
          </button>

          <section className="s3d-card s3d-nav" aria-label="Navigation data">
            <div className="s3d-speed">
              <strong>{speed.toFixed(1)}</strong>
              <span>knots</span>
            </div>
            <dl>
              <div>
                <dt>Course</dt>
                <dd>{Math.round(Number(ship.course_over_ground) || 0)}°</dd>
              </div>
              <div>
                <dt>Heading</dt>
                <dd>{hud ? `${Math.round(hud.heading)}° ${compassPoint(hud.heading)}` : '–'}</dd>
              </div>
              <div>
                <dt>Position</dt>
                <dd>
                  {hud ? toDMS(hud.lat, true, 0) : '–'}
                  <br />
                  {hud ? toDMS(hud.lon, false, 0) : ''}
                </dd>
              </div>
              <div>
                <dt>Nearest land</dt>
                <dd>{hud?.land ? `${distanceText(hud.land.distance)} ${compassPoint(hud.land.bearing)}` : loading ? '…' : 'none within 50 km'}</dd>
              </div>
              <div>
                <dt>Ships nearby</dt>
                <dd>{hud?.nearby ?? 0}</dd>
              </div>
            </dl>
          </section>

          <div className="s3d-controls">
            <div className="s3d-group" role="group" aria-label="Camera">
              {CAMERA_MODES.map((id, i) => (
                <button key={id} type="button" className={camera === id ? 'active' : ''} aria-pressed={camera === id} onClick={() => setCamera(id)}>
                  <kbd>{i + 1}</kbd> {CAMERAS[id]}
                </button>
              ))}
            </div>
            <div className="s3d-group" role="group" aria-label="Time of day">
              {TIME_MODES.map((id) => (
                <button key={id} type="button" className={time === id ? 'active' : ''} aria-pressed={time === id} onClick={() => setTime(id)}>
                  {TIMES[id]}
                </button>
              ))}
            </div>
          </div>

          <p className="s3d-hint">
            {camera === 'bridge' ? 'Drag to look round · scroll to zoom' : camera === 'top' ? 'Scroll to zoom · north is up' : 'Drag to swing the camera · scroll to zoom'}
            {hud?.nearby ? ' · click another ship to follow it' : ''}
            {time === 'live' && night ? ' · it is night where this ship is: try Day' : ''}
          </p>
          {loading && (
            <p className="s3d-loading" role="status">
              Loading the coast… {progress.loaded}/{progress.total}
            </p>
          )}
          <p className="s3d-credit">Imagery © Esri and its sources · Elevation: Mapzen terrain tiles (AWS Open Data) · Ship models are drawn from AIS type and size</p>
        </>
      )}
    </div>,
    document.body,
  )
}

export default Ship3DView
