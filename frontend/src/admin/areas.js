// Boxes on the map used by the admin dashboard (AI watch areas, live feed areas).

/** Ready-made boxes: [[south, west], [north, east]] in degrees. */
export const AREA_PRESETS = [
  { label: 'India coast', box: [[5, 65], [24, 90]] },
  { label: 'India west coast', box: [[14, 68.5], [24, 74.5]] },
  { label: 'Mumbai approaches', box: [[17.5, 71], [20, 73.5]] },
  { label: 'Singapore Strait', box: [[0.5, 102.5], [2.5, 105.5]] },
  { label: 'Strait of Hormuz', box: [[24.5, 54], [27.5, 58]] },
  { label: 'English Channel', box: [[49, -3], [51.5, 2.5]] },
]

/** Square degrees of one box (a 10° x 10° box is 100): how AIS sources measure a subscription. */
export const boxArea = ([[a, b], [c, d]]) => Math.abs((Number(a) || 0) - (Number(c) || 0)) * Math.abs((Number(b) || 0) - (Number(d) || 0))
export const totalArea = (areas) => Math.round(areas.reduce((n, box) => n + boxArea(box), 0) * 10) / 10
