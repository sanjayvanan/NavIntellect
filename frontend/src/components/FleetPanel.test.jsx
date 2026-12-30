// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fleetApi = vi.hoisted(() => ({ list: vi.fn(), add: vi.fn(), edit: vi.fn(), remove: vi.fn() }))
vi.mock('../services/fleet', () => ({ fleetApi }))
const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../services/api', () => ({ apiFetch }))
const map = vi.hoisted(() => ({ fitBounds: vi.fn() }))
vi.mock('react-leaflet', () => ({ useMap: () => map }))

import fleetReducer from '../store/fleetSlice'
import shipReducer from '../store/shipSlice'
import FleetPanel from './FleetPanel'
import FleetToggle from './FleetToggle'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ship = (mmsi, o = {}) => ({
  mmsi, uuid: `u${mmsi}`, track_name: `SHIP ${mmsi}`, type: 'Cargo', latitude: 10, longitude: 70, speed_over_ground: 12.3,
  course_over_ground: 90, true_heading: 90, sensor_timestamp: Date.now() - 60_000, message_type__id: 1, destination: null,
  label: null, notes: null, status: 'underway', open_alerts: 0, watch_events: 0, ...o,
})
const FLEET = [ship(111111111, { label: 'Flagship', open_alerts: 2 }), ship(222222222, { status: 'no_position', latitude: null, longitude: null, sensor_timestamp: null })]

let root
let host
let store
const render = async (ui) => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<Provider store={store}>{ui}</Provider>))
}
const click = (el) => act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })))
const type = (el, value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
const button = (text) => [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === text)

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  store = configureStore({ reducer: { fleet: fleetReducer, ships: shipReducer } })
  fleetApi.list.mockResolvedValue({ limit: 200, vessels: FLEET })
  window.handleShipSelect = vi.fn()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.clearAllMocks()
  delete window.handleShipSelect
})

describe('FleetPanel', () => {
  it('lists the fleet with status counts and opens a ship on the map', async () => {
    await render(<FleetPanel theme="light" style={{}} onClose={() => {}} />)
    expect(host.querySelector('.ti-total strong').textContent).toBe('2')
    expect(host.querySelector('.ti-total').textContent).toContain('1 need attention')
    const rows = [...host.querySelectorAll('.fleet-row')]
    expect(rows.map((r) => r.querySelector('.ti-name').firstChild.textContent)).toEqual(['Flagship', 'SHIP 222222222'])
    expect(rows[0].textContent).toContain('SHIP 111111111 · Cargo · 111111111') // the real name under the user's label
    expect(rows[0].querySelector('.fleet-badge.alert').textContent).toBe('2')
    expect(rows[1].disabled).toBe(true) // not heard yet: nothing to show on the map

    await click(rows[0])
    expect(window.handleShipSelect).toHaveBeenCalledWith(expect.objectContaining({ mmsi: 111111111 }))
    expect(store.getState().ships.data.map((s) => s.mmsi)).toEqual([111111111])

    await click(button('Show all'))
    expect(map.fitBounds).toHaveBeenCalledTimes(1)
  })

  it('filters by status', async () => {
    await render(<FleetPanel theme="light" style={{}} onClose={() => {}} />)
    await click([...host.querySelectorAll('.fleet-chips button')].find((b) => b.textContent.includes('Not heard')))
    expect([...host.querySelectorAll('.fleet-row')]).toHaveLength(1)
    expect(host.querySelector('.fleet-row').textContent).toContain('SHIP 222222222')
  })

  it('renames a ship and removes one', async () => {
    fleetApi.edit.mockResolvedValue({ ...FLEET[1], label: 'Tug two', notes: 'spare' })
    fleetApi.remove.mockResolvedValue(null)
    await render(<FleetPanel theme="light" style={{}} onClose={() => {}} />)
    await click(host.querySelectorAll('.fleet-edit')[1])
    await type(host.querySelector('.fleet-editor input'), '  Tug two ')
    await click(button('Save'))
    expect(fleetApi.edit).toHaveBeenCalledWith(222222222, { label: 'Tug two', notes: null })
    expect(host.querySelector('.fleet-editor')).toBeNull()
    expect(host.textContent).toContain('Tug two')

    await click(host.querySelectorAll('.fleet-edit')[0])
    await click(button('Remove from fleet'))
    expect(fleetApi.remove).toHaveBeenCalledWith(111111111)
    expect(host.querySelectorAll('.fleet-row')).toHaveLength(1)
  })

  it('finds a ship by search and adds it; a full MMSI not heard yet can be added too', async () => {
    apiFetch.mockResolvedValue([{ ...ship(333333333), last_seen: Date.now() }, { ...ship(111111111) }])
    fleetApi.add.mockResolvedValue(ship(333333333))
    await render(<FleetPanel theme="light" style={{}} onClose={() => {}} />)
    const input = host.querySelector('.fleet-add input')
    await type(input, 'ship')
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(apiFetch.mock.calls[0][0]).toBe('/api/vessels?q=ship&limit=8')
    const results = [...host.querySelectorAll('.fleet-results li')]
    expect(results[1].textContent).toContain('In fleet') // already mine: no Add button
    await click(results[0].querySelector('button'))
    expect(fleetApi.add).toHaveBeenCalledWith({ mmsi: 333333333 })
    expect(host.querySelectorAll('.fleet-row')).toHaveLength(3)

    apiFetch.mockResolvedValue([])
    await type(input, '444444444')
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(host.querySelector('.fleet-results').textContent).toContain('MMSI 444444444')
  })

  it('explains an empty fleet', async () => {
    fleetApi.list.mockResolvedValue({ limit: 200, vessels: [] })
    await render(<FleetPanel theme="light" style={{}} onClose={() => {}} />)
    expect(host.textContent).toContain('No ships in your fleet yet.')
  })
})

describe('FleetToggle (ship details)', () => {
  it('adds the ship to the fleet, then offers to remove it', async () => {
    fleetApi.add.mockResolvedValue(ship(555555555))
    fleetApi.remove.mockResolvedValue(null)
    await render(<FleetToggle mmsi={555555555} />)
    expect(host.querySelector('button').textContent).toBe('☆ Add to my fleet')
    await click(host.querySelector('button'))
    expect(fleetApi.add).toHaveBeenCalledWith({ mmsi: 555555555 })
    expect(host.querySelector('button').textContent).toBe('★ In my fleet')
    await click(host.querySelector('button'))
    expect(fleetApi.remove).toHaveBeenCalledWith(555555555)
    expect(host.querySelector('button').textContent).toBe('☆ Add to my fleet')
  })

  it('shows why a ship could not be added', async () => {
    fleetApi.add.mockRejectedValue(new Error('Your fleet can hold at most 200 ships. Remove one first.'))
    await render(<FleetToggle mmsi={555555555} />)
    await click(host.querySelector('button'))
    expect(host.textContent).toContain('at most 200 ships')
  })
})
