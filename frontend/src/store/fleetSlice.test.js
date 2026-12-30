import { describe, expect, it } from 'vitest'
import reducer, { addFleetShip, editFleetShip, fleetName, fleetReset, loadFleet, removeFleetShip, selectFleetMmsis, selectFleetSummary } from './fleetSlice'

const ship = (mmsi, o = {}) => ({ mmsi, track_name: `SHIP ${mmsi}`, label: null, status: 'underway', open_alerts: 0, watch_events: 0, ...o })
const loaded = (vessels) => reducer(undefined, loadFleet.fulfilled({ limit: 200, vessels }, 'r'))

describe('fleetSlice', () => {
  it('names a ship by its label, then its name, then its MMSI', () => {
    expect(fleetName(ship(1, { label: 'Flagship' }))).toBe('Flagship')
    expect(fleetName(ship(2))).toBe('SHIP 2')
    expect(fleetName({ mmsi: 3, track_name: '  ' })).toBe('MMSI 3')
  })

  it('keeps the list sorted by the shown name when ships are added or renamed', () => {
    let state = loaded([ship(1, { track_name: 'BRAVO' }), ship(2, { track_name: 'DELTA' })])
    state = reducer(state, addFleetShip.fulfilled(ship(3, { track_name: 'CHARLIE' }), 'r', {}))
    expect(state.items.map((s) => s.mmsi)).toEqual([1, 3, 2])
    state = reducer(state, editFleetShip.fulfilled(ship(2, { track_name: 'DELTA', label: 'alpha one' }), 'r', {}))
    expect(state.items.map((s) => s.mmsi)).toEqual([2, 1, 3])
    state = reducer(state, removeFleetShip.fulfilled(1, 'r', 1))
    expect([...selectFleetMmsis({ fleet: state })]).toEqual([2, 3])
  })

  it('counts ships by status and those needing attention', () => {
    const state = loaded([ship(1), ship(2, { status: 'stopped', open_alerts: 2 }), ship(3, { status: 'silent', watch_events: 1 }), ship(4, { status: 'no_position' })])
    expect(selectFleetSummary({ fleet: state })).toEqual({ total: 4, underway: 1, stopped: 1, silent: 1, no_position: 1, alerts: 2 })
  })

  it('keeps the list when a refresh fails, and forgets it on sign-out', () => {
    let state = loaded([ship(1)])
    state = reducer(state, loadFleet.rejected(new Error('offline'), 'r'))
    expect(state.status).toBe('ready')
    expect(state.items).toHaveLength(1)
    expect(state.error).toBe('offline')
    state = reducer(state, fleetReset())
    expect(state.items).toEqual([])
    expect(state.status).toBe('idle')
  })
})
