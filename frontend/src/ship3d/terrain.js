import * as THREE from 'three'
import { latToTileY, lonToTileX, tileXToLon, tileYToLat } from './geo'

/**
 * Real land around the ship: satellite imagery draped over real elevation, from public map tiles.
 * Two rings are loaded: a sharp one close to the ship and a coarse one out to the horizon. The
 * sea is not drawn here (the ocean surface covers everything at or below sea level).
 */

const IMAGERY = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`
// "Terrarium" elevation tiles (AWS Open Data): height in metres = R * 256 + G + B / 256 - 32768.
const ELEVATION = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`

/** Tile zoom, how many tiles each way from the centre tile, and the grid size of each tile. */
const LEVELS = [
  { name: 'near', z: 14, radius: 2, segments: 48 },
  { name: 'far', z: 11, radius: 2, segments: 64 },
]
/** Hills are drawn a little taller than life: from a ship's height they otherwise look flat. */
export const RELIEF = 1.6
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
/** Float32Array(256 * 256) of heights in metres for one elevation tile. */
async function loadElevation(z, x, y) {
  const img = await loadImage(ELEVATION(z, x, y))
  scratch ??= Object.assign(document.createElement('canvas'), { width: ELEV_SIZE, height: ELEV_SIZE })
  const ctx = scratch.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(img, 0, 0, ELEV_SIZE, ELEV_SIZE)
  const px = ctx.getImageData(0, 0, ELEV_SIZE, ELEV_SIZE).data
  const out = new Float32Array(ELEV_SIZE * ELEV_SIZE)
  for (let i = 0; i < out.length; i++) out[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768
  return out
}

const landY = (h) => (h > 0.5 ? h * RELIEF + 0.6 : SEA_FLOOR)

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
    // The coarse ring is not drawn where the sharp ring lies over it (west, north, east, south).
    this.hole = { value: new THREE.Vector4(1, 1, -1, -1) }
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
    try {
      const [heights, image] = await Promise.all([loadElevation(level.z, x, y), loadImage(IMAGERY(level.z, x, y))])
      if (this.disposed || this.tiles.get(key) !== tile) return
      tile.heights = heights
      tile.hasLand = heights.some((h) => h > 0.5)
      // West/east edges in scene metres (north/south come per row from the Mercator latitude).
      const [west] = this.projection.toScene(0, tileXToLon(x, level.z))
      const [east] = this.projection.toScene(0, tileXToLon(x + 1, level.z))
      tile.bounds = { west, east, north: this.projection.toScene(tileYToLat(y, level.z), 0)[1], south: this.projection.toScene(tileYToLat(y + 1, level.z), 0)[1] }
      if (tile.hasLand) {
        const texture = new THREE.Texture(image)
        texture.colorSpace = THREE.SRGBColorSpace
        texture.anisotropy = this.maxAnisotropy
        texture.needsUpdate = true
        tile.mesh = new THREE.Mesh(this.buildGeometry(level, y, tile), this.makeMaterial(texture, li === 1))
        this.group.add(tile.mesh)
      }
      tile.state = 'ready'
    } catch {
      // A missing tile (open ocean has none at some zooms, or the network failed): just sea there.
      if (this.tiles.get(key) === tile) tile.state = 'failed'
    }
    this.report()
  }

  makeMaterial(map, cutHole) {
    const material = new THREE.MeshLambertMaterial({ map })
    if (!cutHole) return material
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uHole = this.hole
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

  /** Once the whole sharp ring has arrived, the coarse ring stops drawing underneath it. */
  updateHole() {
    let west = Infinity
    let north = Infinity
    let east = -Infinity
    let south = -Infinity
    let complete = true
    let any = false
    for (const t of this.tiles.values()) {
      if (t.li !== 0) continue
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
    if (any && complete) this.hole.value.set(west, north, east, south)
    else this.hole.value.set(1, 1, -1, -1)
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
      const row = Math.min(ELEV_SIZE - 1, Math.round(v * (ELEV_SIZE - 1)))
      for (let i = -1; i <= n + 1; i++) {
        const s = Math.min(n, Math.max(0, i)) / n
        const col = Math.min(ELEV_SIZE - 1, Math.round(s * (ELEV_SIZE - 1)))
        const skirt = i < 0 || i > n || j < 0 || j > n
        positions[p++] = west + (east - west) * s
        positions[p++] = landY(tile.heights[row * ELEV_SIZE + col]) - (skirt ? SKIRT : 0)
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
    this.updateHole()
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
      const col = Math.min(ELEV_SIZE - 1, Math.max(0, Math.round(((x - b.west) / (b.east - b.west)) * (ELEV_SIZE - 1))))
      const row = Math.min(ELEV_SIZE - 1, Math.max(0, Math.round(((z - b.north) / (b.south - b.north)) * (ELEV_SIZE - 1))))
      return t.heights[row * ELEV_SIZE + col]
    }
    return null
  }

  /** Height of the drawn ground (0 over the sea) at a scene point: keeps the camera above the hills. */
  groundY(x, z) {
    const h = this.sample(0, x, z) ?? this.sample(1, x, z)
    return h != null && h > 0.5 ? h * RELIEF + 0.6 : 0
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
            if (t.heights[row * ELEV_SIZE + col] <= 0.5) continue
            const px = b.west + ((b.east - b.west) * col) / (ELEV_SIZE - 1)
            const d = (px - x) ** 2 + (pz - z) ** 2
            if (!best || d < best.d) best = { d, dx: px - x, dz: pz - z }
          }
        }
      }
    }
    scan(1, 2)
    scan(0, 2)
    return best ? { distance: Math.sqrt(best.d), dx: best.dx, dz: best.dz } : null
  }

  dispose() {
    this.disposed = true
    for (const key of [...this.tiles.keys()]) this.drop(key)
    this.scene.remove(this.group)
  }
}
