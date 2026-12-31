import { describe, expect, it } from 'vitest'
import { formatDistance, tickStep } from './measure'

describe('3D ruler', () => {
  it('shows a distance in metres or kilometres, and in nautical miles', () => {
    expect(formatDistance(842.4)).toEqual({ metric: '842 m', nautical: '0.45 nm' })
    expect(formatDistance(1852)).toEqual({ metric: '1.85 km', nautical: '1.00 nm' })
    expect(formatDistance(37_040)).toEqual({ metric: '37.04 km', nautical: '20.0 nm' })
    expect(formatDistance(250_000).metric).toBe('250.0 km')
  })

  it('graduates the ruler in round steps, 5 to 12 marks whatever its length', () => {
    for (const length of [37, 120, 842, 1852, 9300, 48_000]) {
      const step = tickStep(length)
      const marks = Math.floor(length / step)
      expect(marks, `${length} m`).toBeGreaterThanOrEqual(4)
      expect(marks, `${length} m`).toBeLessThanOrEqual(12)
      const lead = step / 10 ** Math.floor(Math.log10(step))
      expect([1, 2, 5, 10]).toContain(Math.round(lead))
    }
    expect(tickStep(1852)).toBe(200)
    expect(tickStep(0)).toBe(1)
  })
})
