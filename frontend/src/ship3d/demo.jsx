/* eslint-disable react-refresh/only-export-components -- a development page, not part of the app */
// Development preview of the 3D ship view (open /ship3d-demo.html while `npm run dev` runs).
// No sign-in or backend needed: a ship and its neighbours are made up here and sail on their own.
// ?lat=&lon=&type=&len=&beam=&hdg=&sog=&cam=&time=
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Ship3DView from './Ship3DView'

const q = new URLSearchParams(location.search)
const num = (k, d) => (q.has(k) ? Number(q.get(k)) : d)
// Default: off the container terminals of Nhava Sheva (Mumbai), so the port structures show.
const lat = num('lat', 18.9545)
const lon = num('lon', 72.9385)
const hdg = num('hdg', 40)
const sog = num('sog', 12.5)
const t0 = Date.now()

const make = (mmsi, name, type, dLat, dLon, speed, course) => ({
  mmsi, uuid: String(mmsi), track_name: name, type, latitude: lat + dLat, longitude: lon + dLon,
  speed_over_ground: speed, course_over_ground: course, true_heading: course, sensor_timestamp: t0, message_type__id: 1,
})
const SHIP = { ...make(419001234, q.get('name') || 'MV ARABIAN STAR', q.get('type') || 'Cargo', 0, 0, sog, hdg), length: num('len', 0), beam: num('beam', 0) }
const OTHERS = [
  make(538002211, 'PACIFIC VOYAGER', 'Tanker', 0.012, 0.018, 9.2, 215),
  make(232004455, 'SEA PRINCESS', 'Passenger', -0.02, 0.012, 16, 10),
  make(419887766, 'JAL SHAKTI', 'Tug', 0.004, -0.006, 6.5, 80),
  make(419112233, 'MATSYA 7', 'Fishing', -0.007, -0.011, 4.1, 300),
  make(419445566, 'ICGS VIGIL', 'Law Enforcement', 0.02, -0.02, 18, 140),
  make(235009988, 'WINDSONG', 'Sailing', -0.003, 0.007, 5.2, 250),
  make(419778899, 'BLUE MARLIN', 'Pleasure Craft', 0.008, 0.004, 0, 120),
  make(477123456, 'ORIENT BULK', 'Cargo', -0.03, -0.03, 11, 60),
]

function Demo() {
  const [ship, setShip] = useState(SHIP)
  const [open, setOpen] = useState(true)
  // A new "report" every 20 s, as the live feed would send (the view sails the ship in between).
  useEffect(() => {
    const timer = setInterval(() => {
      setShip((s) => {
        const dt = (Date.now() - s.sensor_timestamp) / 1000
        const d = (s.speed_over_ground * 0.514444 * dt) / 110540
        const r = (s.course_over_ground * Math.PI) / 180
        return { ...s, latitude: s.latitude + Math.cos(r) * d, longitude: s.longitude + (Math.sin(r) * d) / Math.cos((s.latitude * Math.PI) / 180), sensor_timestamp: Date.now() }
      })
    }, 20_000)
    return () => clearInterval(timer)
  }, [])
  if (!open) {
    return (
      <button type="button" style={{ margin: 40, padding: 12 }} onClick={() => setOpen(true)}>
        Open the 3D view
      </button>
    )
  }
  return (
    <Ship3DView
      ship={ship}
      nearby={OTHERS}
      initialCamera={q.get('cam') || 'chase'}
      initialTime={q.get('time') || 'auto'}
      onClose={() => setOpen(false)}
      onPickShip={(mmsi) => setShip({ ...OTHERS.find((o) => o.mmsi === mmsi), sensor_timestamp: Date.now() })}
    />
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Demo />
  </StrictMode>,
)
