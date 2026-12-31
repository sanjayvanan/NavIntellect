import * as THREE from 'three'
import { latToTileY, lonToTileX, tileXToLon, tileYToLat } from './geo'

/**
 * Real land around the ship: satellite imagery draped over real elevation, from public map tiles.
 * Three rings are loaded: a very sharp one right round the ship (so a port's quays, sheds and
 * roads can be made out), a sharp one for the nearby coast, and a coarse one out to the horizon.
 * The sea is not drawn here (the ocean surface covers everything at or below sea level).
 */

const IMAGERY = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`
// "Terrarium" elevation tiles (AWS Open Data): height in metres = R * 256 + G + B / 256 - 32768.
const ELEVATION = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`

/** Tile zoom, how many tiles each way from the centre tile, and the grid size of each tile. */
const LEVELS = [
  { name: 'close', z: 16, radius: 3, segments: 40 },
  { name: 'near', z: 14, radius: 2, segments: 72 },
  { name: 'far', z: 11, radius: 2, segments: 64 },
]
/** Elevation tiles stop at this zoom; sharper imagery tiles read a part of one. */
const MAX_ELEVATION_ZOOM = 14
/**
 * Ground at or below this many metres counts as sea. Elevation data is noisy by a metre or two
 * over water and tidal flats, and drawing those as land puts shelves of "land" where the picture
 * shows water. Quays and piers come from the map data instead (port.js).
 */
export const SEA_LEVEL_M = 2.4
/** Hills are drawn a little taller than life: from a ship's height they otherwise look flat. */
export const RELIEF = 1.2
const SEA_FLOOR = -5 // where sea-level and below-sea vertices are put (hidden under the ocean)
const SKIRT = 120 // hides the hairline gaps between neighbouring tiles
const ELEV_SIZE = 256

const loadImage = (url) =>
  new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`tile failed: ${url}`))
    img.src = url
  })

let scratch = null
const elevationCache = new Map() // "z/x/y" -> Promise<Float32Array>; neighbouring sharp tiles share one
/** Float32Array(256 * 256) of heights in metres for one elevation tile. */
function loadElevation(z, x, y) {
  const key = `${z}/${x}/${y}`
  let hit = elevationCache.get(key)
  if (!hit) {
    hit = loadImage(ELEVATION(z, x, y)).then((img) => {
      scratch ??= Object.assign(document.createElement('canvas'), { width: ELEV_SIZE, height: ELEV_SIZE })
      const ctx = scratch.getContext('2d', { willReadFrequently: true })
      ctx.drawImage(img, 0, 0, ELEV_SIZE, ELEV_SIZE)
      const px = ctx.getImageData(0, 0, ELEV_SIZE, ELEV_SIZE).data
      const out = new Float32Array(ELEV_SIZE * ELEV_SIZE)
      for (let i = 0; i < out.length; i++) out[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768
      return z >= 13 ? smooth(smooth(out)) : out
    })
    elevationCache.set(key, hit)
    if (elevationCache.size > 160) elevationCache.delete(elevationCache.keys().next().value)
    hit.catch(() => elevationCache.delete(key))
  }
  return hit
}

/**
 * A 9 x 9 box blur. The elevation behind these tiles is stepped in blocks of about 90 m; blurred,
 * the shoreline and the slopes become curves instead of staircases.
 */
function smooth(src) {
  const R = 4
  const tmp = new Float32Array(src.length)
  const out = new Float32Array(src.length)
  for (let pass = 0; pass < 2; pass++) {
    const from = pass ? tmp : src
    const to = pass ? out : tmp
    const stride = pass ? ELEV_SIZE : 1
    const other = pass ? 1 : ELEV_SIZE
    for (let a = 0; a < ELEV_SIZE; a++) {
      let sum = 0
      let n = 0
      for (let k = 0; k <= R; k++) {
        sum += from[a * other + k * stride]
        n++
      }
      for (let b = 0; b < ELEV_SIZE; b++) {
        to[a * other + b * stride] = sum / n
        const add = b + R + 1
        const drop = b - R
        if (add < ELEV_SIZE) {
          sum += from[a * other + add * stride]
          n++
        }
        if (drop >= 0) {
          sum -= from[a * other + drop * stride]
          n--
        }
      }
    }
  }
  return out
}

/** Height at a fractional pixel of an elevation tile, blended from the four pixels round it. */
function heightAt(heights, px, py) {
  const x = Math.min(ELEV_SIZE - 1, Math.max(0, px))
  const y = Math.min(ELEV_SIZE - 1, Math.max(0, py))
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(ELEV_SIZE - 1, x0 + 1)
  const y1 = Math.min(ELEV_SIZE - 1, y0 + 1)
  const fx = x - x0
  const fy = y - y0
  const a = heights[y0 * ELEV_SIZE + x0] * (1 - fx) + heights[y0 * ELEV_SIZE + x1] * fx
  const b = heights[y1 * ELEV_SIZE + x0] * (1 - fx) + heights[y1 * ELEV_SIZE + x1] * fx
  return a * (1 - fy) + b * fy
}

const isLand = (h) => h > SEA_LEVEL_M
// Continuous through the shoreline (no jump between a "land" and a "sea" corner of the grid), so
// the water's edge is where the ground really reaches sea level: a smooth line, not grid steps.
const landY = (h) => (isLand(h) ? (h - SEA_LEVEL_M) * RELIEF + 0.4 : Math.max(SEA_FLOOR, 0.4 + (h - SEA_LEVEL_M) * 4))

export class Terrain {
  /** projection: makeProjection(); onProgress({ loaded, total, land }) as tiles arrive. */
  constructor(scene, projection, { onProgress, maxAnisotropy = 4 } = {}) {
    this.scene = scene
    this.projection = projection
    this.onProgress = onProgress
    this.maxAnisotropy = maxAnisotropy
    this.group = new THREE.Group()
    this.group.name = 'terrain'
    scene.add(this.group)
    this.tiles = new Map() // "level/z/x/y" -> { level, x, y, mesh?, heights?, bounds, state }
    // A ring is not drawn where the next sharper ring lies over it (west, north, east, south).
    this.holes = LEVELS.map(() => ({ value: new THREE.Vector4(1, 1, -1, -1) }))
    this.disposed = false
    this.centre = LEVELS.map(() => null)
  }

  /** Loads the tiles around a position and drops those left far behind. Cheap to call often. */
  update(lat, lon) {
    LEVELS.forEach((level, li) => {
      const n = 2 ** level.z
      const cx = Math.floor(lonToTileX(lon, level.z))
      const cy = Math.floor(latToTileY(lat, level.z))
      const c = this.centre[li]
      if (c && c.x === cx && c.y === cy) return
      this.centre[li] = { x: cx, y: cy }
      const wanted = new Set()
      for (let dy = -level.radius; dy <= level.radius; dy++) {
        for (let dx = -level.radius; dx <= level.radius; dx++) {
          const y = cy + dy
          if (y < 0 || y >= n) continue
          const x = (((cx + dx) % n) + n) % n
          const key = `${li}/${x}/${y}`
          wanted.add(key)
          if (!this.tiles.has(key)) this.load(li, x, y, key)
        }
      }
      for (const [key, tile] of this.tiles) {
        if (tile.li === li && !wanted.has(key)) this.drop(key)
      }
    })
    this.report()
  }

  async load(li, x, y, key) {
    const level = LEVELS[li]
    const tile = { li, x, y, state: 'loading', mesh: null, heights: null }
    this.tiles.set(key, tile)
    // The part of the elevation tile this imagery tile covers: all of it, or a square inside it.
    const up = Math.max(0, level.z - MAX_ELEVATION_ZOOM)
    const span = (ELEV_SIZE - 1) / 2 ** up
    tile.elev = { x0: (x % 2 ** up) * span, y0: (y % 2 ** up) * span, span }
    try {
      const [heights, image] = await Promise.all([loadElevation(level.z - up, x >> up, y >> up), loadImage(IMAGERY(level.z, x, y))])
      if (this.disposed || this.tiles.get(key) !== tile) return
      tile.heights = heights
      tile.hasLand = false
      for (let j = 0; j <= 8 && !tile.hasLand; j++) for (let i = 0; i <= 8; i++) if (heightAt(heights, tile.elev.x0 + (i / 8) * span, tile.elev.y0 + (j / 8) * span) > SEA_LEVEL_M) tile.hasLand = true
      if (!tile.hasLand && !up) tile.hasLand = heights.some(isLand)
      // West/east edges in scene metres (north/south come per row from the Mercator latitude).
      const [west] = this.projection.toScene(0, tileXToLon(x, level.z))
      const [east] = this.projection.toScene(0, tileXToLon(x + 1, level.z))
      tile.bounds = { west, east, north: this.projection.toScene(tileYToLat(y, level.z), 0)[1], south: this.projection.toScene(tileYToLat(y + 1, level.z), 0)[1] }
      if (tile.hasLand) {
        const texture = new THREE.Texture(image)
        texture.colorSpace = THREE.SRGBColorSpace
        texture.anisotropy = this.maxAnisotropy
        texture.needsUpdate = true
        tile.mesh = new THREE.Mesh(this.buildGeometry(level, y, tile), this.makeMaterial(texture, li))
        this.group.add(tile.mesh)
      }
      tile.state = 'ready'
    } catch {
      // A missing tile (open ocean has none at some zooms, or the network failed): just sea there.
      if (this.tiles.get(key) === tile) tile.state = 'failed'
    }
    this.report()
  }

  makeMaterial(map, li) {
    const material = new THREE.MeshLambertMaterial({ map })
    if (li === 0) return material
    const hole = this.holes[li]
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uHole = hole
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vHoleXZ;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvHoleXZ = (modelMatrix * vec4(transformed, 1.0)).xz;')
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec4 uHole;\nvarying vec2 vHoleXZ;')
        .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vHoleXZ.x > uHole.x && vHoleXZ.x < uHole.z && vHoleXZ.y > uHole.y && vHoleXZ.y < uHole.w) discard;')
    }
    material.customProgramCacheKey = () => 'terrain-hole'
    return material
  }

  /** Once a whole ring has arrived, the next coarser ring stops drawing underneath it. */
  updateHoles() {
    for (let li = 1; li < LEVELS.length; li++) {
      let west = Infinity
      let north = Infinity
      let east = -Infinity
      let south = -Infinity
      let complete = true
      let any = false
      for (const t of this.tiles.values()) {
        if (t.li !== li - 1) continue
        any = true
        if (t.state !== 'ready') {
          complete = false
          break
        }
        west = Math.min(west, t.bounds.west)
        east = Math.max(east, t.bounds.east)
        north = Math.min(north, t.bounds.north)
        south = Math.max(south, t.bounds.south)
      }
      if (any && complete) this.holes[li].value.set(west, north, east, south)
      else this.holes[li].value.set(1, 1, -1, -1)
    }
  }

  /** A grid over the tile, pushed up by the elevation, with a skirt hanging from its edges. */
  buildGeometry(level, tileY, tile) {
    const n = level.segments
    const side = n + 3 // one extra ring each side: the skirt
    const positions = new Float32Array(side * side * 3)
    const uvs = new Float32Array(side * side * 2)
    const { west, east } = tile.bounds
    let p = 0
    let u = 0
    for (let j = -1; j <= n + 1; j++) {
      const v = Math.min(n, Math.max(0, j)) / n
      const [, z] = this.projection.toScene(tileYToLat(tileY + v, level.z), 0)
      for (let i = -1; i <= n + 1; i++) {
        const s = Math.min(n, Math.max(0, i)) / n
        const skirt = i < 0 || i > n || j < 0 || j > n
        positions[p++] = west + (east - west) * s
        positions[p++] = landY(heightAt(tile.heights, tile.elev.x0 + s * tile.elev.span, tile.elev.y0 + v * tile.elev.span)) - (skirt ? SKIRT : 0)
        positions[p++] = z
        uvs[u++] = s
        uvs[u++] = 1 - v
      }
    }
    const index = []
    for (let j = 0; j < side - 1; j++) {
      for (let i = 0; i < side - 1; i++) {
        const a = j * side + i
        index.push(a, a + side, a + 1, a + 1, a + side, a + side + 1)
      }
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geometry.setIndex(index)
    geometry.computeVertexNormals()
    return geometry
  }

  drop(key) {
    const tile = this.tiles.get(key)
    if (!tile) return
    this.tiles.delete(key)
    if (tile.mesh) {
      this.group.remove(tile.mesh)
      tile.mesh.geometry.dispose()
      tile.mesh.material.map?.dispose()
      tile.mesh.material.dispose()
    }
  }

  report() {
    this.updateHoles()
    if (!this.onProgress) return
    let loaded = 0
    let land = 0
    for (const t of this.tiles.values()) {
      if (t.state !== 'loading') loaded++
      if (t.hasLand) land++
    }
    this.onProgress({ loaded, total: this.tiles.size, land })
  }

  /** Raw height in metres from one ring at a scene point, or null where that ring has no data. */
  sample(li, x, z) {
    for (const t of this.tiles.values()) {
      if (t.li !== li || !t.heights) continue
      const b = t.bounds
      if (x < b.west || x > b.east || z < b.north || z > b.south) continue
      return heightAt(t.heights, t.elev.x0 + ((x - b.west) / (b.east - b.west)) * t.elev.span, t.elev.y0 + ((z - b.north) / (b.south - b.north)) * t.elev.span)
    }
    return null
  }

  /** Height of the drawn ground (0 over the sea) at a scene point: keeps the camera above the hills. */
  groundY(x, z) {
    const h = this.sample(0, x, z) ?? this.sample(1, x, z) ?? this.sample(2, x, z)
    return h != null && isLand(h) ? landY(h) : 0
  }

  /** True once the sharp rings round the ship have arrived (port structures are placed on them). */
  get nearReady() {
    let any = false
    for (const t of this.tiles.values()) {
      if (t.li > 1) continue
      if (t.state === 'loading') return false
      any = true
    }
    return any
  }

  /**
   * The nearest land to a scene point: { distance (m), dx, dz } or null when none is loaded within
   * reach. Scans the coarse ring, then the sharp ring near the ship for small islands and piers.
   */
  nearestLand(x, z) {
    let best = null
    const scan = (li, step) => {
      for (const t of this.tiles.values()) {
        if (t.li !== li || !t.hasLand) continue
        const b = t.bounds
        for (let row = 0; row < ELEV_SIZE; row += step) {
          const pz = b.north + ((b.south - b.north) * row) / (ELEV_SIZE - 1)
          for (let col = 0; col < ELEV_SIZE; col += step) {
            if (!isLand(t.heights[row * ELEV_SIZE + col])) continue
            const px = b.west + ((b.east - b.west) * col) / (ELEV_SIZE - 1)
            const d = (px - x) ** 2 + (pz - z) ** 2
            if (!best || d < best.d) best = { d, dx: px - x, dz: pz - z }
          }
        }
      }
    }
    scan(2, 2)
    scan(1, 2)
    return best ? { distance: Math.sqrt(best.d), dx: best.dx, dz: best.dz } : null
  }

  dispose() {
    this.disposed = true
    for (const key of [...this.tiles.keys()]) this.drop(key)
    this.scene.remove(this.group)
  }
}
