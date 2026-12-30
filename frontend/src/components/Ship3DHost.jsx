import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { apiFetch } from '../services/api'
import { closeShip3d, openShip3d, setSelectedShip, upsertShips } from '../store/shipSlice'

// three.js and the 3D scene are only downloaded when a 3D view is first opened.
const Ship3DView = lazy(() => import('../ship3d/Ship3DView'))

const AROUND_DEG = 0.3 // ships within about 30 km are asked for
const AROUND_EVERY_MS = 20_000

/**
 * Opens the full-screen 3D view for the ship chosen with "View in 3D" (state.ships.view3d) and
 * keeps it fed: the ship's live position from the map's data, its real size from its profile,
 * and the ships around it. Clicking another ship in the scene selects that ship.
 */
function Ship3DHost() {
  const dispatch = useDispatch()
  const mmsi = useSelector((state) => state.ships.view3d)
  const ships = useSelector((state) => state.ships.data)
  const selected = useSelector((state) => state.ships.selectedShip)
  const [size, setSize] = useState(null) // { mmsi, length, beam }
  const [around, setAround] = useState([])
  const lastRef = useRef(null)

  // The newest known state of the ship: the live map's copy, else the one it was opened with.
  const live = mmsi == null ? null : ships.find((s) => s.mmsi === mmsi) ?? (selected?.mmsi === mmsi ? selected : null) ?? around.find((s) => s.mmsi === mmsi) ?? null
  if (live && live.latitude != null) lastRef.current = live
  if (mmsi == null) lastRef.current = null
  const current = lastRef.current?.mmsi === mmsi ? lastRef.current : null

  // Real length and beam (AIS dimensions), when the ship has reported them.
  useEffect(() => {
    if (mmsi == null) return
    const controller = new AbortController()
    apiFetch(`/api/vessels/${mmsi}`, { signal: controller.signal })
      .then((v) => {
        const s = v.static ?? {}
        setSize({ mmsi, length: (s.dim_a || 0) + (s.dim_b || 0), beam: (s.dim_c || 0) + (s.dim_d || 0) })
      })
      .catch(() => {}) // unknown size: the model uses a typical one for the ship's type
    return () => controller.abort()
  }, [mmsi])

  // Ships around it, also those the map has not loaded (it may be zoomed elsewhere).
  const at = current ? `${current.latitude.toFixed(1)},${current.longitude.toFixed(1)}` : null
  useEffect(() => {
    if (!at) return
    const [lat, lon] = at.split(',').map(Number)
    const controller = new AbortController()
    const load = () => {
      const bbox = [lon - AROUND_DEG, Math.max(-90, lat - AROUND_DEG), lon + AROUND_DEG, Math.min(90, lat + AROUND_DEG)].map((n) => n.toFixed(3)).join(',')
      apiFetch(`/api/ships/trackList?${new URLSearchParams({ hours: '2', bbox, zoom: '12', limit: '300' })}`, { signal: controller.signal })
        .then(setAround)
        .catch(() => {})
    }
    load()
    const timer = setInterval(load, AROUND_EVERY_MS)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [at])

  // Neighbours: the area's ships, with the live map's fresher copy where it has one.
  const nearby = useMemo(() => {
    if (mmsi == null) return []
    const fresh = new Map(ships.map((s) => [s.mmsi, s]))
    const seen = new Set()
    const out = []
    for (const s of around) {
      seen.add(s.mmsi)
      out.push(fresh.get(s.mmsi) ?? s)
    }
    if (current) {
      for (const s of ships) {
        if (seen.has(s.mmsi) || s.latitude == null) continue
        if (Math.abs(s.latitude - current.latitude) < AROUND_DEG && Math.abs(s.longitude - current.longitude) < AROUND_DEG * 1.5) out.push(s)
      }
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `at` stands for the ship's rough position
  }, [around, ships, mmsi, at])

  const ship = useMemo(
    () => (current ? { ...current, length: size?.mmsi === current.mmsi ? size.length : 0, beam: size?.mmsi === current.mmsi ? size.beam : 0 } : null),
    [current, size],
  )

  const close = useCallback(() => dispatch(closeShip3d()), [dispatch])
  const pick = useCallback(
    (other) => {
      const s = nearby.find((n) => n.mmsi === other)
      if (!s) return
      dispatch(upsertShips([s]))
      dispatch(setSelectedShip(s))
      dispatch(openShip3d(s.mmsi))
    },
    [dispatch, nearby],
  )

  if (!ship) return null
  return (
    <Suspense fallback={<div className="s3d-opening">Opening the 3D view…</div>}>
      <Ship3DView ship={ship} nearby={nearby} onClose={close} onPickShip={pick} />
    </Suspense>
  )
}

export default Ship3DHost
