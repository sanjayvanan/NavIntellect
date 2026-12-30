import { useEffect, useRef } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { useMap } from 'react-leaflet'
import L from 'leaflet'
import { fleetName, fleetReset, loadFleet, selectFleet } from '../store/fleetSlice'
import { upsertShips } from '../store/shipSlice'

const REFRESH_MS = 30_000
const RING = { radius: 13, color: '#16C5D8', weight: 2.5, fillColor: '#16C5D8', fillOpacity: 0.1 }

/**
 * My fleet on the map: loads the signed-in user's fleet (and keeps it fresh), and rings each fleet
 * ship so it stands out among thousands of others, also when the map is zoomed out and shows only
 * a sample of the ships. Clicking a ring opens the ship.
 */
function FleetLayer() {
  const dispatch = useDispatch()
  const map = useMap()
  const userId = useSelector((state) => state.auth.user?.id ?? null)
  const fleet = useSelector(selectFleet)
  const show = useSelector((state) => state.fleet.showOnMap)
  const ships = useSelector((state) => state.ships.data)

  // The fleet belongs to the user: reload it when the user changes, then refresh while visible.
  useEffect(() => {
    dispatch(fleetReset())
    if (!userId) return
    let request = dispatch(loadFleet())
    const refresh = () => {
      if (document.hidden) return
      request.abort()
      request = dispatch(loadFleet())
    }
    const timer = setInterval(refresh, REFRESH_MS)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      request.abort()
    }
  }, [dispatch, userId])

  const groupRef = useRef(null)
  const ringsRef = useRef(new Map()) // mmsi -> { ring, ship }
  useEffect(() => {
    if (!map.getPane('fleet')) {
      const pane = map.createPane('fleet')
      pane.style.zIndex = 440 // just under the ship arrows (450), which let clicks through
    }
    const group = L.layerGroup().addTo(map)
    const rings = ringsRef.current
    groupRef.current = group
    return () => {
      map.removeLayer(group)
      rings.clear()
      groupRef.current = null
    }
  }, [map])

  // One ring per fleet ship with a position, at its newest known position (the live map's when
  // the ship is loaded there, else the fleet list's). Rings are moved, not recreated.
  useEffect(() => {
    const group = groupRef.current
    if (!group) return
    const rings = ringsRef.current
    const wanted = new Map()
    if (show && fleet.length) {
      const mine = new Map(fleet.map((s) => [s.mmsi, s]))
      const live = new Map()
      for (const s of ships) if (mine.has(s.mmsi)) live.set(s.mmsi, s)
      for (const s of fleet) {
        const at = live.get(s.mmsi) ?? s
        if (at.latitude != null && at.longitude != null) wanted.set(s.mmsi, { ...s, ...at, label: s.label })
      }
    }
    for (const [mmsi, entry] of rings) {
      if (wanted.has(mmsi)) continue
      group.removeLayer(entry.ring)
      rings.delete(mmsi)
    }
    for (const [mmsi, ship] of wanted) {
      let entry = rings.get(mmsi)
      if (!entry) {
        const ring = L.circleMarker([ship.latitude, ship.longitude], { ...RING, pane: 'fleet', className: 'fleet-ring', bubblingMouseEvents: false })
        entry = { ring, ship }
        ring.bindTooltip('', { direction: 'top', offset: [0, -12], className: 'ship-hover-tooltip' })
        ring.on('click', () => {
          const s = entry.ship
          dispatch(upsertShips([s])) // on the map even when the zoomed-out sample left it out
          window.handleShipSelect?.(s)
        })
        ring.addTo(group)
        rings.set(mmsi, entry)
      } else {
        const cur = entry.ring.getLatLng()
        if (cur.lat !== ship.latitude || cur.lng !== ship.longitude) entry.ring.setLatLng([ship.latitude, ship.longitude])
      }
      entry.ship = ship
      const text = `★ ${fleetName(ship)} · my fleet`
      if (entry.text !== text) {
        entry.ring.setTooltipContent(text)
        entry.text = text
      }
    }
  }, [fleet, ships, show, dispatch])

  return null
}

export default FleetLayer
