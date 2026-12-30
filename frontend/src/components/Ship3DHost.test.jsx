// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../services/api', () => ({ apiFetch }))
// The real view needs WebGL; here it only shows what it was given.
const seen = vi.hoisted(() => ({ props: null }))
vi.mock('../ship3d/Ship3DView', () => ({
  default: (props) => {
    seen.props = props
    return (
      <div data-testid="view">
        {props.ship.track_name} {props.ship.length}x{props.ship.beam} near:{props.nearby.map((s) => s.mmsi).join(',')}
      </div>
    )
  },
}))

import shipReducer, { fetchShips, openShip3d, setSelectedShip } from '../store/shipSlice'
import Ship3DHost from './Ship3DHost'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ship = (mmsi, lat, lon, o = {}) => ({ mmsi, track_name: `SHIP ${mmsi}`, type: 'Cargo', latitude: lat, longitude: lon, speed_over_ground: 10, course_over_ground: 90, true_heading: 90, sensor_timestamp: Date.now(), ...o })

let root
let host
let store
const flush = () => act(async () => new Promise((r) => setTimeout(r, 20)))

beforeEach(async () => {
  store = configureStore({ reducer: { ships: shipReducer }, middleware: (d) => d({ serializableCheck: false }) })
  store.dispatch(fetchShips.pending('r', {}))
  store.dispatch(fetchShips.fulfilled([ship(1, 10, 70), ship(2, 10.05, 70.02), ship(3, 40, 10)], 'r', {}))
  apiFetch.mockImplementation(async (path) => {
    if (path.startsWith('/api/vessels/')) return { static: { dim_a: 150, dim_b: 40, dim_c: 15, dim_d: 17 } }
    return [ship(2, 10.05, 70.02, { speed_over_ground: 1 }), ship(4, 9.9, 70.1), ship(1, 10, 70)]
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root.render(
      <Provider store={store}>
        <Ship3DHost />
      </Provider>,
    ),
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  seen.props = null
  vi.clearAllMocks()
})

describe('Ship3DHost', () => {
  it('shows nothing until a ship is opened in 3D', () => {
    expect(host.textContent).toBe('')
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it("opens the ship with its real size and the ships around it, preferring the live map's copy", async () => {
    await act(async () => store.dispatch(openShip3d(1)))
    await flush()
    await flush()
    expect(host.textContent).toContain('SHIP 1 190x32')
    // 2 and 4 come from the area request; 3 is on the other side of the world.
    expect(seen.props.nearby.map((s) => s.mmsi).sort()).toEqual([1, 2, 4])
    expect(seen.props.nearby.find((s) => s.mmsi === 2).speed_over_ground).toBe(10) // the map's copy
    const area = apiFetch.mock.calls.map((c) => c[0]).find((p) => p.startsWith('/api/ships/trackList'))
    expect(decodeURIComponent(area)).toContain('bbox=69.700,9.700,70.300,10.300')
  })

  it('follows another ship picked in the scene, and closes', async () => {
    await act(async () => store.dispatch(openShip3d(1)))
    await flush()
    await flush()
    await act(async () => seen.props.onPickShip(4))
    await flush()
    expect(store.getState().ships.view3d).toBe(4)
    expect(store.getState().ships.selectedShip.mmsi).toBe(4)
    expect(host.textContent).toContain('SHIP 4')
    await act(async () => seen.props.onClose())
    expect(host.textContent).toBe('')
    expect(store.getState().ships.view3d).toBeNull()
  })

  it('keeps showing a ship that has left the loaded map area', async () => {
    await act(async () => {
      store.dispatch(setSelectedShip(ship(1, 10, 70)))
      store.dispatch(openShip3d(1))
    })
    await flush()
    await act(async () => {
      store.dispatch(fetchShips.pending('r2', {}))
      store.dispatch(fetchShips.fulfilled([ship(3, 40, 10)], 'r2', {}))
      store.dispatch(setSelectedShip(null))
    })
    expect(host.textContent).toContain('SHIP 1')
  })
})
