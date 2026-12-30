import { describe, expect, it } from 'vitest'
import reducer, { closeShip3d, fetchShips, filterShipsByType, openShip3d, setSelectedShip, upsertShips } from './shipSlice'

const ship = (mmsi, extra = {}) => ({ mmsi, track_name: `S${mmsi}`, type: 'Cargo', speed_over_ground: 5, ...extra })
const loaded = (ships) => {
  const s = reducer(undefined, fetchShips.pending('r1', {}))
  return reducer(s, fetchShips.fulfilled(ships, 'r1', {}))
}

describe('upsertShips', () => {
  it('updates and adds ships, keeping order, untouched objects and cell_count', () => {
    const before = loaded([ship(1, { cell_count: 7 }), ship(2)])
    const s = reducer(before, upsertShips([ship(1, { speed_over_ground: 9 }), ship(3)]))
    expect(s.data.map((x) => x.mmsi)).toEqual([1, 2, 3])
    expect(s.data[0]).toMatchObject({ speed_over_ground: 9, cell_count: 7 })
    expect(s.data[1]).toBe(before.data[1])
    expect(s.filteredShips).toHaveLength(3)
  })

  it('addNew: false only refreshes, and changes nothing when no shown ship is updated', () => {
    const before = loaded([ship(1)])
    expect(reducer(before, upsertShips({ ships: [ship(2)], addNew: false }))).toBe(before)
  })

  it('keeps the active filters, and the last of duplicate updates', () => {
    let s = reducer(loaded([ship(1), ship(2, { type: 'Tanker' })]), filterShipsByType('Tanker'))
    s = reducer(s, upsertShips([ship(3), ship(4, { type: 'Tanker' }), ship(4, { type: 'Tanker', speed_over_ground: 8 })]))
    expect(s.filteredShips.map((x) => x.mmsi)).toEqual([2, 4])
    expect(s.filteredShips[1].speed_over_ground).toBe(8)
  })
})

describe('3D view', () => {
  it('opens for a ship and stays open when the map selection changes', () => {
    let s = reducer(loaded([ship(1), ship(2)]), openShip3d(1))
    expect(s.view3d).toBe(1)
    s = reducer(s, setSelectedShip(null)) // the popup on the map was closed
    expect(s.view3d).toBe(1)
    s = reducer(s, openShip3d(2)) // another ship was clicked in the scene
    expect(s.view3d).toBe(2)
    expect(reducer(s, closeShip3d()).view3d).toBeNull()
  })
})
