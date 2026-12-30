import { describe, expect, it } from 'vitest'
import { shipKind, shipSize } from './shipModels'

describe('3D ship models', () => {
  it('picks a model for every AIS type label', () => {
    expect(shipKind('Cargo')).toBe('cargo')
    expect(shipKind('Tanker')).toBe('tanker')
    expect(shipKind('Passenger')).toBe('passenger')
    expect(shipKind('Fishing')).toBe('fishing')
    expect(shipKind('Tug')).toBe('tug')
    expect(shipKind('Pilot Vessel')).toBe('tug')
    expect(shipKind('Sailing')).toBe('sailing')
    expect(shipKind('Pleasure Craft')).toBe('yacht')
    expect(shipKind('High Speed Craft')).toBe('fast')
    expect(shipKind('Law Enforcement')).toBe('patrol')
    expect(shipKind('Search and Rescue')).toBe('patrol')
    expect(shipKind('Vessel')).toBe('generic')
    expect(shipKind(null)).toBe('generic')
  })

  it("uses the ship's reported size when it is plausible", () => {
    expect(shipSize('cargo', 294, 32)).toEqual({ length: 294, beam: 32 })
    expect(shipSize('fishing', 24, 7)).toEqual({ length: 24, beam: 7 })
  })

  it('falls back to a typical size for the kind when the size is missing or nonsense', () => {
    expect(shipSize('tanker', 0, 0)).toEqual({ length: 228, beam: 36 })
    expect(shipSize('tanker', undefined, undefined)).toEqual({ length: 228, beam: 36 })
    expect(shipSize('cargo', 900, 30).length).toBe(185) // longer than any ship afloat
    // A real length with a beam that cannot be right keeps the length and the usual proportion.
    const s = shipSize('cargo', 120, 90)
    expect(s.length).toBe(120)
    expect(s.beam).toBeCloseTo((120 * 29) / 185)
    expect(shipSize('sailing', 12, 0).beam).toBeGreaterThan(2.4)
  })
})
