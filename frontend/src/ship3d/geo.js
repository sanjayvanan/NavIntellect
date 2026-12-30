/**
 * Geography for the 3D ship view. The scene is a flat local map in metres around an anchor point
 * (where the ship was when the view opened): +X east, -Z north, +Y up. Accurate to well under a
 * ship's length across the few tens of kilometres the view shows.
 */

export const M_PER_DEG_LAT = 110_540
export const KNOT_MS = 0.514444

export function makeProjection(lat0, lon0) {
  const mPerDegLon = 111_320 * Math.cos((lat0 * Math.PI) / 180)
  return {
    lat0,
    lon0,
    /** [x, z] in metres for a position. */
    toScene: (lat, lon) => {
      let dLon = lon - lon0
      if (dLon > 180) dLon -= 360
      else if (dLon < -180) dLon += 360
      return [dLon * mPerDegLon, -(lat - lat0) * M_PER_DEG_LAT]
    },
    toGeo: (x, z) => ({ lat: lat0 - z / M_PER_DEG_LAT, lon: lon0 + x / mPerDegLon }),
  }
}

// ---- Web Mercator tiles ----
export const lonToTileX = (lon, z) => ((lon + 180) / 360) * 2 ** z
export const latToTileY = (lat, z) => {
  const r = (Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z
}
export const tileXToLon = (x, z) => (x / 2 ** z) * 360 - 180
export const tileYToLat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI

/** Heading/course in degrees (clockwise from north) -> unit vector [x, z] in the scene. */
export const headingVector = (deg) => {
  const r = (deg * Math.PI) / 180
  return [Math.sin(r), -Math.cos(r)]
}

/** Bearing in degrees (0 = north) of scene offset (dx, dz). */
export const bearingOf = (dx, dz) => ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
export const compassPoint = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8]

/**
 * Where the sun is for a place and time: { elevation, azimuth } in degrees (azimuth clockwise
 * from north). The usual low-precision formulas, good to about a degree: plenty for lighting.
 */
export function sunPosition(date, lat, lon) {
  const rad = Math.PI / 180
  const dayMs = 86_400_000
  const start = Date.UTC(date.getUTCFullYear(), 0, 0)
  const dayOfYear = (date.getTime() - start) / dayMs
  const hours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600
  const g = (2 * Math.PI * (dayOfYear - 1 + (hours - 12) / 24)) / 365
  const decl =
    0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g)
  const eqTime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g))
  const solarMinutes = hours * 60 + eqTime + 4 * lon
  const hourAngle = (solarMinutes / 4 - 180) * rad
  const la = lat * rad
  const cosZenith = Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(hourAngle)
  const zenith = Math.acos(Math.max(-1, Math.min(1, cosZenith)))
  const elevation = 90 - zenith / rad
  const az = Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle) * Math.sin(la) - Math.tan(decl) * Math.cos(la)) / rad + 180
  return { elevation, azimuth: ((az % 360) + 360) % 360 }
}
