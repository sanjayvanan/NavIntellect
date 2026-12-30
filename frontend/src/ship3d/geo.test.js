import { describe, expect, it } from 'vitest'
import { bearingOf, compassPoint, headingVector, latToTileY, lonToTileX, makeProjection, sunPosition, tileXToLon, tileYToLat } from './geo'

describe('3D view geography', () => {
  it('puts north at -Z and east at +X, in metres', () => {
    const p = makeProjection(10, 75)
    const [x, z] = p.toScene(10.01, 75)
    expect(x).toBeCloseTo(0)
    expect(z).toBeCloseTo(-1105.4, 0)
    const [x2] = p.toScene(10, 75.01)
    expect(x2).toBeCloseTo(1113.2 * Math.cos((10 * Math.PI) / 180), 0)
    const back = p.toGeo(...p.toScene(10.2, 75.3))
    expect(back.lat).toBeCloseTo(10.2)
    expect(back.lon).toBeCloseTo(75.3)
  })

  it('handles a ship next to the antimeridian', () => {
    const p = makeProjection(0, 179.99)
    expect(p.toScene(0, -179.99)[0]).toBeCloseTo(0.02 * 111_320, 0)
  })

  it('converts headings and bearings consistently', () => {
    expect(headingVector(0)).toEqual([0, -1])
    const [x, z] = headingVector(90)
    expect(x).toBeCloseTo(1)
    expect(z).toBeCloseTo(0)
    expect(bearingOf(...headingVector(137))).toBeCloseTo(137)
    expect(compassPoint(44)).toBe('NE')
    expect(compassPoint(350)).toBe('N')
  })

  it('round-trips Web Mercator tiles', () => {
    expect(Math.floor(lonToTileX(72.82, 12))).toBe(2876)
    expect(tileXToLon(lonToTileX(72.82, 12), 12)).toBeCloseTo(72.82)
    expect(tileYToLat(latToTileY(18.95, 12), 12)).toBeCloseTo(18.95)
  })

  it('finds the sun: high at local noon, down at local midnight, east in the morning', () => {
    const noon = sunPosition(new Date('2026-03-20T12:00:00Z'), 0, 0)
    expect(noon.elevation).toBeGreaterThan(85)
    expect(sunPosition(new Date('2026-03-20T00:00:00Z'), 0, 0).elevation).toBeLessThan(-80)
    const morning = sunPosition(new Date('2026-06-21T02:30:00Z'), 19, 72.8) // 08:00 in Mumbai
    expect(morning.elevation).toBeGreaterThan(15)
    expect(morning.elevation).toBeLessThan(40)
    expect(morning.azimuth).toBeGreaterThan(50)
    expect(morning.azimuth).toBeLessThan(100)
  })
})
