import { describe, expect, it } from 'vitest'
import { GLIDE_MAX_MS, GLIDE_MIN_MS, glideDuration, glideProgress } from './shipMotion'

describe('ship motion', () => {
  it('slides over the real time between two reports, within bounds', () => {
    expect(glideDuration(6000)).toBe(6000)
    expect(glideDuration(100)).toBe(GLIDE_MIN_MS)
    expect(glideDuration(10 * 60_000)).toBe(GLIDE_MAX_MS)
    expect(glideDuration(0)).toBe(GLIDE_MIN_MS)
    expect(glideDuration(NaN)).toBe(GLIDE_MIN_MS)
  })

  it('moves at a steady speed and stops at the report', () => {
    expect(glideProgress(1000, 4000, 1000)).toBe(0)
    expect(glideProgress(1000, 4000, 3000)).toBe(0.5)
    expect(glideProgress(1000, 4000, 9000)).toBe(1)
    expect(glideProgress(1000, 4000, 0)).toBe(0)
  })
})
