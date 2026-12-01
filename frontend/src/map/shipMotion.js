// Smooth ship movement on the map, using reported positions only.
//
// AIS reports arrive every few seconds to minutes; drawn only at each report, ships jump. So when
// a new report comes in, the arrow slides from where it is drawn to the new reported position,
// over the real time between the two reports (capped). The arrow is therefore always on the line
// between two positions the ship actually reported, at most GLIDE_MAX_MS behind the latest one.
//
// Nothing is predicted: a ship that stops reporting stops where it was last heard. (Projecting
// ships along their course drew them across quays and land near ports, and kept "dark" ships
// moving, which is exactly what an operator must not be shown.)

/** Shortest and longest slide to a new report. */
export const GLIDE_MIN_MS = 800
export const GLIDE_MAX_MS = 15_000
/** Moves longer than this (normalised Mercator units; about 6 km) are bad or spoofed fixes: jump, don't slide. */
export const MAX_GLIDE_NORM = 0.00015

/** How long to slide to a new report that came `gapMs` after the previous one. */
export function glideDuration(gapMs) {
  if (!(gapMs > 0)) return GLIDE_MIN_MS
  return Math.min(GLIDE_MAX_MS, Math.max(GLIDE_MIN_MS, gapMs))
}

/** Fraction of a slide done at `now` (0..1). Linear, so a ship moves at a steady speed. */
export function glideProgress(t0, durationMs, now) {
  if (!(durationMs > 0)) return 1
  return Math.min(1, Math.max(0, (now - t0) / durationMs))
}
