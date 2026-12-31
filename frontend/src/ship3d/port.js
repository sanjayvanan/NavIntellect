import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { dotTexture } from './effects'

/**
 * What stands on the land near the ship, from OpenStreetMap: buildings at their real footprints
 * and heights, piers, quays and breakwaters, storage tanks, harbour cranes, lighthouses, chimneys
 * and masts. Satellite imagery alone is a flat picture; this is what makes a port look like one.
 *
 * Inside areas mapped as a port, the things the map does not list one by one are filled in to
 * look the part: container stacks in the open yards, gantry cranes along the water's edge where
 * none are mapped, and floodlight masts. Those are illustrative, not a survey of the port.
 *
 * Data: © OpenStreetMap contributors (ODbL), asked from the public Overpass service once per
 * area. If the service is busy or down, the view simply has no structures.
 */

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter']
/** Structures are loaded for this far round the ship, and again after it has sailed this far. */
const REACH_M = 3500
const REFETCH_M = 2200
const MAX_BUILDINGS = 5000
const MAX_CRANES = 60
const MAX_YARD_CONTAINERS = 7000
const MAX_MASTS = 70
const BOX = { length: 12.2, width: 2.44, height: 2.6 }
const BOX_COLOURS = [0x9b2d20, 0x1d4e89, 0x2e7d5b, 0xc9772b, 0x6b6f76, 0xbdb8aa, 0x2b6f8f, 0x7a3b69, 0xa8923a, 0x8a3a2e]
const LEVEL_M = 3.2

const cache = new Map() // rounded "lat,lon" -> Promise<elements[]>

function query(lat, lon) {
  const dLat = REACH_M / 110_540
  const dLon = REACH_M / (111_320 * Math.cos((lat * Math.PI) / 180))
  const box = `${(lat - dLat).toFixed(4)},${(lon - dLon).toFixed(4)},${(lat + dLat).toFixed(4)},${(lon + dLon).toFixed(4)}`
  return `[out:json][timeout:25];(
    way["building"](${box});
    way["man_made"~"^(pier|quay|breakwater|groyne|storage_tank|silo|crane|chimney|tower|mast|lighthouse|water_tower)$"](${box});
    node["man_made"~"^(crane|storage_tank|silo|chimney|tower|mast|lighthouse|water_tower)$"](${box});
    way["landuse"~"^(port|harbour)$"](${box});
    way["industrial"~"^(port|container_terminal)$"](${box});
  );out geom tags ${MAX_BUILDINGS + 1500};`
}

async function fetchStructures(lat, lon, signal) {
  const body = new URLSearchParams({ data: query(lat, lon) })
  let lastError
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, { method: 'POST', body, signal })
      if (!res.ok) throw new Error(`map data service answered ${res.status}`)
      return (await res.json()).elements ?? []
    } catch (err) {
      if (signal?.aborted) throw err
      lastError = err
    }
  }
  throw lastError
}

const num = (v) => {
  const n = parseFloat(v)
  return Number.isFinite(n) ? n : null
}

// A steady "random" per object, so a building keeps its colour and height between visits.
const hash = (id) => {
  let h = (Number(id) || 1) >>> 0
  h = Math.imul(h ^ (h >>> 16), 2246822507)
  h = Math.imul(h ^ (h >>> 13), 3266489909)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const WALLS = [0xc9c2b4, 0xbdb5a6, 0xaea798, 0xd2cbbf, 0xa59e93, 0xb8ad9b, 0xc4b9a8, 0x989288, 0xb7a58f, 0x9fa6a8]
const ROOFS = [0x7d7f82, 0x8a7f76, 0x6f7a84, 0x93897c, 0x67707a, 0x7f8a93, 0x9a5a48, 0x80705e]
const SHEDS = [0x9fb3c4, 0xb7bcc0, 0x8ea4b8, 0xc9cdd0, 0x7f95a8, 0xa8b0a2]

function buildingHeight(tags, area, r) {
  const h = num(tags.height) ?? num(tags['building:height'])
  if (h) return Math.min(300, Math.max(2.5, h))
  const levels = num(tags['building:levels'])
  if (levels) return Math.min(300, Math.max(1, levels) * LEVEL_M + 1)
  const kind = tags.building
  if (/warehouse|industrial|hangar|shed|storage|manufacture|service/.test(kind)) return 8 + r * 6
  if (/apartments|residential|hotel|office|commercial|dormitory/.test(kind)) return 12 + r * 26
  if (/house|detached|hut|cabin|garage|roof|kiosk/.test(kind)) return 3.5 + r * 3
  // Unknown kind: big footprints are usually sheds, small ones low buildings.
  return area > 1500 ? 8 + r * 7 : area > 300 ? 6 + r * 14 : 4 + r * 8
}

/** Area of a closed ring of [x, z] points (always positive). */
const ringArea = (pts) => {
  let a = 0
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1]
  return Math.abs(a) / 2
}
const centroid = (pts) => {
  let x = 0
  let z = 0
  for (const p of pts) {
    x += p[0]
    z += p[1]
  }
  return [x / pts.length, z / pts.length]
}

/** A prism over a footprint ([x, z] ring) from y0 up to y1, with roof and walls coloured apart. */
function prism(pts, y0, y1, wall, roof) {
  const shape = new THREE.Shape(pts.map(([x, z]) => new THREE.Vector2(x, -z)))
  const g = new THREE.ExtrudeGeometry(shape, { depth: y1 - y0, bevelEnabled: false })
  g.rotateX(-Math.PI / 2)
  g.translate(0, y0, 0)
  const plain = g.toNonIndexed()
  g.dispose()
  plain.deleteAttribute('uv')
  const normal = plain.attributes.normal
  const colors = new Float32Array(normal.count * 3)
  const cw = new THREE.Color(wall)
  const cr = new THREE.Color(roof)
  for (let i = 0; i < normal.count; i++) {
    const up = normal.getY(i) > 0.5
    // Walls get a little darker towards the ground, which reads as depth from a distance.
    const c = up ? cr : cw
    const shade = up ? 1 : 0.82 + 0.18 * Math.min(1, (plain.attributes.position.getY(i) - y0) / Math.max(1, y1 - y0))
    colors[i * 3] = c.r * shade
    colors[i * 3 + 1] = c.g * shade
    colors[i * 3 + 2] = c.b * shade
  }
  plain.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  return plain
}

/** A line of [x, z] points widened into a closed ring `width` metres across. */
function widen(pts, width) {
  const left = []
  const right = []
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)]
    const b = pts[Math.min(pts.length - 1, i + 1)]
    let tx = b[0] - a[0]
    let tz = b[1] - a[1]
    const len = Math.hypot(tx, tz) || 1
    tx /= len
    tz /= len
    left.push([pts[i][0] - tz * (width / 2), pts[i][1] + tx * (width / 2)])
    right.push([pts[i][0] + tz * (width / 2), pts[i][1] - tx * (width / 2)])
  }
  return [...left, ...right.reverse()]
}

/** Whether [x, z] is inside a ring of [x, z] points. */
function inside(ring, x, z) {
  let hit = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i]
    const [xj, zj] = ring[j]
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit
  }
  return hit
}

const steel = (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.3 })
let craneParts = null
/** A ship-to-shore gantry crane: two portal legs, the machinery house, and the boom out over the water. */
function craneGeometry() {
  if (craneParts) return craneParts
  const parts = []
  const box = (w, h, d, x, y, z) => {
    const g = new THREE.BoxGeometry(w, h, d)
    g.translate(x, y, z)
    parts.push(g)
  }
  for (const x of [-12, 12]) for (const z of [-9, 9]) box(1.6, 46, 1.6, x, 23, z) // legs
  for (const z of [-9, 9]) box(26, 1.8, 1.8, 0, 14, z) // sill beams
  for (const x of [-12, 12]) box(1.6, 1.6, 20, x, 40, 0)
  box(4, 3.2, 96, 0, 47, -22) // the boom and its back reach
  box(9, 6, 12, 0, 51, 12) // machinery house
  box(1.2, 26, 1.2, 0, 60, -4) // the A-frame mast
  box(0.5, 0.5, 52, 0, 60, -30) // the stay to the boom tip
  box(3.5, 3, 4, 0, 44, -40) // the operator's cab
  craneParts = mergeGeometries(parts.map((g) => g.toNonIndexed()))
  for (const g of parts) g.dispose()
  return craneParts
}

export class PortStructures {
  /** terrain: for the ground height under each structure. onStatus(text | null) for the HUD. */
  constructor(scene, projection, terrain, { onStatus } = {}) {
    this.scene = scene
    this.projection = projection
    this.terrain = terrain
    this.onStatus = onStatus
    this.group = new THREE.Group()
    this.group.name = 'port'
    scene.add(this.group)
    this.loadedAt = null // scene [x, z] the structures were loaded for
    this.pending = null
    this.abort = null
    this.disposed = false
    this.lamps = []
    this.counts = { buildings: 0, cranes: 0, piers: 0, tanks: 0, containers: 0 }
    this.materials = {
      solid: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.02 }),
      crane: steel(0xd8442e),
      box: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0.1 }),
      mast: steel(0xb9bec2),
    }
  }

  /** Call often with the ship's scene position: loads the structures round it when needed. */
  update(x, z) {
    if (this.disposed || this.pending || !this.terrain.nearReady) return
    if (this.loadedAt && Math.hypot(x - this.loadedAt[0], z - this.loadedAt[1]) < REFETCH_M) return
    if (this.failedAt && performance.now() - this.failedAt < 60_000) return
    const geo = this.projection.toGeo(x, z)
    const key = `${geo.lat.toFixed(2)},${geo.lon.toFixed(2)}`
    this.abort = new AbortController()
    let request = cache.get(key)
    if (!request) {
      request = fetchStructures(geo.lat, geo.lon, this.abort.signal)
      cache.set(key, request)
      request.catch(() => cache.delete(key))
    }
    this.pending = request
      .then((elements) => {
        if (this.disposed) return
        this.build(elements)
        this.loadedAt = [x, z]
        this.failedAt = null
        this.onStatus?.(null)
      })
      .catch(() => {
        // No structures this time (service busy, offline): the land is still there; try again later.
        this.failedAt = performance.now()
      })
      .finally(() => {
        this.pending = null
      })
  }

  clear() {
    for (const child of [...this.group.children]) {
      this.group.remove(child)
      child.geometry?.dispose()
      if (child.isSprite) child.material.dispose()
    }
    this.lamps = []
  }

  build(elements) {
    this.clear()
    const solids = []
    const cranes = []
    const toRing = (el) => (el.geometry ?? []).map((p) => this.projection.toScene(p.lat, p.lon))
    const ground = (x, z) => this.terrain.groundY(x, z)
    const counts = { buildings: 0, cranes: 0, piers: 0, tanks: 0, containers: 0 }
    const yards = [] // rings of areas mapped as a port
    const taken = [] // [minX, minZ, maxX, maxZ] of buildings and tanks: nothing is stacked on them
    const bounds = (pts) => {
      let a = Infinity
      let b = Infinity
      let c = -Infinity
      let d = -Infinity
      for (const [x, z] of pts) {
        a = Math.min(a, x)
        b = Math.min(b, z)
        c = Math.max(c, x)
        d = Math.max(d, z)
      }
      return [a - 6, b - 6, c + 6, d + 6]
    }

    for (const el of elements) {
      const tags = el.tags ?? {}
      const made = tags.man_made
      if (el.type === 'node') {
        const [x, z] = this.projection.toScene(el.lat, el.lon)
        this.addPoint(made, tags, x, z, el.id, solids, cranes, counts)
        continue
      }
      let pts = toRing(el)
      if (pts.length < 2) continue
      const closed = pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 0.5
      if (closed) pts = pts.slice(0, -1)
      const r = hash(el.id)

      if (!tags.building && !made && closed && (/^(port|harbour)$/.test(tags.landuse ?? '') || /^(port|container_terminal)$/.test(tags.industrial ?? ''))) {
        if (ringArea(pts) > 4000) yards.push(pts)
        continue
      }
      if (tags.building) {
        if (!closed || counts.buildings >= MAX_BUILDINGS) continue
        const area = ringArea(pts)
        if (area < 12 || area > 400_000) continue
        const [cx, cz] = centroid(pts)
        const base = ground(cx, cz)
        const height = buildingHeight(tags, area, r)
        const shed = /warehouse|industrial|hangar|shed|storage/.test(tags.building) || area > 2500
        const wall = shed ? SHEDS[Math.floor(r * SHEDS.length)] : WALLS[Math.floor(r * WALLS.length)]
        const roof = shed ? SHEDS[Math.floor(hash(el.id + 7) * SHEDS.length)] : ROOFS[Math.floor(hash(el.id + 3) * ROOFS.length)]
        // Starts below the ground so it never floats on a slope or over the edge of a quay.
        solids.push(prism(pts, Math.min(base, 1) - 4, Math.max(base, 1.5) + height, wall, roof))
        taken.push(bounds(pts))
        counts.buildings++
      } else if (made === 'pier' || made === 'quay' || tags.waterway === 'dock') {
        if (tags.waterway === 'dock') continue // a basin of water, not a structure
        const ring = closed ? pts : widen(pts, num(tags.width) ?? (made === 'quay' ? 14 : 7))
        if (ringArea(ring) < 8) continue
        solids.push(prism(ring, -6, 2.6, 0x8f8f89, 0xb4b3ab))
        counts.piers++
      } else if (made === 'breakwater' || made === 'groyne') {
        const ring = closed ? pts : widen(pts, num(tags.width) ?? 12)
        if (ringArea(ring) < 8) continue
        solids.push(prism(ring, -6, 3.2, 0x5f5c56, 0x77736b))
        counts.piers++
      } else if (made === 'storage_tank' || made === 'silo') {
        if (!closed) continue
        const [cx, cz] = centroid(pts)
        const radius = Math.sqrt(ringArea(pts) / Math.PI)
        if (radius < 2 || radius > 70) continue
        const height = num(tags.height) ?? (made === 'silo' ? Math.max(14, radius * 2.4) : Math.min(22, 8 + radius * 0.5))
        solids.push(this.cylinder(cx, cz, radius, ground(cx, cz), height, made === 'silo' ? 0xcfcac0 : r > 0.5 ? 0xeceeef : 0xd5d9dc))
        taken.push(bounds(pts))
        counts.tanks++
      } else if (made === 'crane') {
        const [cx, cz] = centroid(pts)
        // Along its rail if it was drawn as a line; the boom is set towards the water below.
        const along = pts.length > 1 ? Math.atan2(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]) : null
        cranes.push({ x: cx, z: cz, along, r })
      } else if (made) {
        const [cx, cz] = centroid(pts)
        this.addPoint(made, tags, cx, cz, el.id, solids, cranes, counts)
      }
    }

    if (solids.length) {
      const merged = mergeGeometries(solids)
      for (const g of solids) g.dispose()
      if (merged) {
        const mesh = new THREE.Mesh(merged, this.materials.solid)
        mesh.castShadow = false
        mesh.receiveShadow = true
        this.group.add(mesh)
      }
    }
    // A port with no cranes mapped still gets them along its water's edge.
    if (!cranes.length) for (const ring of yards) this.quayCranes(ring, cranes)
    this.addCranes(cranes.slice(0, MAX_CRANES), counts)
    this.addYards(yards, taken, counts)
    this.counts = counts
  }

  cylinder(x, z, radius, base, height, color, top = radius) {
    const g = new THREE.CylinderGeometry(top, radius, height + 4, 20).toNonIndexed()
    g.translate(x, base - 4 + (height + 4) / 2, z)
    g.deleteAttribute('uv')
    const c = new THREE.Color(color)
    const colors = new Float32Array(g.attributes.position.count * 3)
    for (let i = 0; i < colors.length; i += 3) {
      const roof = g.attributes.normal.getY(i / 3) > 0.5 ? 0.86 : 1
      colors[i] = c.r * roof
      colors[i + 1] = c.g * roof
      colors[i + 2] = c.b * roof
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    return g
  }

  /** Structures mapped as a single point (or treated as one). */
  addPoint(made, tags, x, z, id, solids, cranes, counts) {
    const base = this.terrain.groundY(x, z)
    const r = hash(id)
    if (made === 'crane') cranes.push({ x, z, along: null, r })
    else if (made === 'storage_tank') {
      solids.push(this.cylinder(x, z, 9 + r * 8, base, 12 + r * 6, 0xe6e9ea))
      counts.tanks++
    } else if (made === 'silo') solids.push(this.cylinder(x, z, 5, base, 22, 0xcfcac0))
    else if (made === 'chimney') solids.push(this.cylinder(x, z, 2.6, base, num(tags.height) ?? 70, 0xb9b0a6, 1.7))
    else if (made === 'water_tower') solids.push(this.cylinder(x, z, 2.2, base, 22, 0xc8ccd0, 5))
    else if (made === 'tower' || made === 'mast') solids.push(this.cylinder(x, z, 1.4, base, num(tags.height) ?? 45, 0xc94b3d, 0.5))
    else if (made === 'lighthouse') {
      const h = num(tags.height) ?? 28
      solids.push(this.cylinder(x, z, 3.2, base, h, 0xf2f0ea, 2.2))
      solids.push(this.cylinder(x, z, 2.6, base + h, 3, 0xb3271f, 2.4))
      const lamp = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: 0xfff1b8, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: false }))
      lamp.position.set(x, base + h + 1.5, z)
      lamp.scale.setScalar(0.03)
      lamp.userData.phase = r * 8
      this.group.add(lamp)
      this.lamps.push(lamp)
    }
  }

  /** Gantry cranes, all drawn from one geometry, each with its boom out towards the nearest water. */
  addCranes(cranes, counts) {
    if (!cranes.length) return
    const mesh = new THREE.InstancedMesh(craneGeometry(), this.materials.crane, cranes.length)
    const m = new THREE.Matrix4()
    const q = new THREE.Quaternion()
    const up = new THREE.Vector3(0, 1, 0)
    const scale = new THREE.Vector3(1, 1, 1)
    cranes.forEach((c, i) => {
      // Try the two directions across the rail (or eight round the compass) and pick the wettest.
      const options = c.along != null ? [c.along + Math.PI / 2, c.along - Math.PI / 2] : Array.from({ length: 8 }, (_, k) => (k * Math.PI) / 4)
      let best = options[0]
      let bestWater = -1
      for (const a of options) {
        let water = 0
        for (const d of [25, 45, 70]) if (this.terrain.groundY(c.x + Math.sin(a) * d, c.z - Math.cos(a) * d) === 0) water++
        if (water > bestWater) {
          bestWater = water
          best = a
        }
      }
      q.setFromAxisAngle(up, -best)
      m.compose(new THREE.Vector3(c.x, Math.max(2.6, this.terrain.groundY(c.x, c.z)), c.z), q, scale)
      mesh.setMatrixAt(i, m)
    })
    mesh.instanceMatrix.needsUpdate = true
    mesh.castShadow = false
    this.group.add(mesh)
    counts.cranes = cranes.length
  }

  /** Gantry cranes along the edges of a port area that have water just outside them. */
  quayCranes(ring, cranes) {
    const g = (x, z) => this.terrain.groundY(x, z)
    let placed = 0
    for (let i = 0; i < ring.length && placed < 14; i++) {
      const a = ring[i]
      const b = ring[(i + 1) % ring.length]
      const len = Math.hypot(b[0] - a[0], b[1] - a[1])
      if (len < 120) continue
      const tx = (b[0] - a[0]) / len
      const tz = (b[1] - a[1]) / len
      for (const side of [1, -1]) {
        // The outward side of this edge, if it is water there and land just inside.
        const nx = -tz * side
        const nz = tx * side
        for (let d = 60; d < len - 40 && placed < 14; d += 105) {
          const x = a[0] + tx * d
          const z = a[1] + tz * d
          if (g(x + nx * 45, z + nz * 45) !== 0 || g(x + nx * 75, z + nz * 75) !== 0 || g(x - nx * 20, z - nz * 20) === 0) continue
          cranes.push({ x: x - nx * 16, z: z - nz * 16, along: Math.atan2(tx, tz), r: hash(i * 131 + d) })
          placed++
        }
      }
    }
  }

  /** Container stacks and floodlight masts in the open ground of the port areas. */
  addYards(yards, taken, counts) {
    if (!yards.length) return
    const g = (x, z) => this.terrain.groundY(x, z)
    const free = (x, z) => {
      for (const [a, b, c, d] of taken) if (x > a && x < c && z > b && z < d) return false
      return true
    }
    const boxes = []
    const masts = []
    for (const ring of yards) {
      // Stacks run along the yard's longest side.
      let dir = 0
      let longest = 0
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]
        const b = ring[(i + 1) % ring.length]
        const len = Math.hypot(b[0] - a[0], b[1] - a[1])
        if (len > longest) {
          longest = len
          dir = Math.atan2(b[1] - a[1], b[0] - a[0])
        }
      }
      const ux = Math.cos(dir)
      const uz = Math.sin(dir)
      let u0 = Infinity
      let u1 = -Infinity
      let v0 = Infinity
      let v1 = -Infinity
      for (const [x, z] of ring) {
        const u = x * ux + z * uz
        const v = -x * uz + z * ux
        u0 = Math.min(u0, u)
        u1 = Math.max(u1, u)
        v0 = Math.min(v0, v)
        v1 = Math.max(v1, v)
      }
      const at = (u, v) => [u * ux - v * uz, u * uz + v * ux]
      // Blocks of 6 rows, a lane between blocks; runs of 9 boxes, a road between runs.
      const lane = 6 * (BOX.width + 0.2) + 16
      const run = 9 * (BOX.length + 0.6) + 22
      for (let v = v0 + 30; v < v1 - 30 && boxes.length < MAX_YARD_CONTAINERS; v += lane) {
        for (let u = u0 + 30; u < u1 - 30 && boxes.length < MAX_YARD_CONTAINERS; u += run) {
          const block = hash(Math.round(u) * 7919 + Math.round(v))
          if (block < 0.22) continue // an empty block: every yard has some
          const [bx, bz] = at(u + run / 2, v + lane / 2)
          if (!inside(ring, bx, bz) || g(bx, bz) === 0 || !free(bx, bz)) continue
          for (let row = 0; row < 6; row++) {
            for (let slot = 0; slot < 9; slot++) {
              const [x, z] = at(u + slot * (BOX.length + 0.6) + BOX.length / 2, v + row * (BOX.width + 0.2))
              const r = hash(Math.round(x * 3) * 31 + Math.round(z * 3))
              const tiers = Math.floor(r * 5.4 * (0.5 + block)) // 0 to 5 high
              if (!tiers || !inside(ring, x, z) || !free(x, z)) continue
              const y = g(x, z)
              if (y === 0) continue
              for (let k = 0; k < Math.min(5, tiers); k++) boxes.push([x, y + BOX.height / 2 + k * BOX.height, z, BOX_COLOURS[Math.floor(hash(r * 1e6 + k) * BOX_COLOURS.length)]])
            }
          }
        }
      }
      for (let v = v0 + 80; v < v1 - 40 && masts.length < MAX_MASTS; v += 170) {
        for (let u = u0 + 80; u < u1 - 40 && masts.length < MAX_MASTS; u += 170) {
          const [x, z] = at(u, v)
          if (inside(ring, x, z) && g(x, z) !== 0 && free(x, z)) masts.push([x, g(x, z), z])
        }
      }
    }
    const m = new THREE.Matrix4()
    if (boxes.length) {
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(BOX.length, BOX.height * 0.97, BOX.width), this.materials.box, boxes.length)
      const colour = new THREE.Color()
      boxes.forEach(([x, y, z, hex], i) => {
        m.makeRotationY(-this.yardDirection(yards, x, z))
        m.setPosition(x, y, z)
        mesh.setMatrixAt(i, m)
        mesh.setColorAt(i, colour.setHex(hex))
      })
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      this.group.add(mesh)
      counts.containers = boxes.length
    }
    if (masts.length) {
      const mesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.35, 0.6, 34, 6), this.materials.mast, masts.length)
      masts.forEach(([x, y, z], i) => {
        m.makeTranslation(x, y + 17, z)
        mesh.setMatrixAt(i, m)
        const lamp = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: 0xffe2a8, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: false }))
        lamp.position.set(x, y + 35, z)
        lamp.scale.setScalar(0.014)
        lamp.userData.steady = true
        this.group.add(lamp)
        this.lamps.push(lamp)
      })
      mesh.instanceMatrix.needsUpdate = true
      this.group.add(mesh)
    }
  }

  /** The direction (radians) of the yard a point is in: its longest side. */
  yardDirection(yards, x, z) {
    for (const ring of yards) {
      if (!inside(ring, x, z)) continue
      let dir = 0
      let longest = 0
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]
        const b = ring[(i + 1) % ring.length]
        const len = Math.hypot(b[0] - a[0], b[1] - a[1])
        if (len > longest) {
          longest = len
          dir = Math.atan2(b[1] - a[1], b[0] - a[0])
        }
      }
      return dir
    }
    return 0
  }

  /** Lighthouses flash and yard floodlights glow at night. daylight: 0 (night) .. 1 (day). */
  animate(t, daylight) {
    for (const lamp of this.lamps) {
      const flash = lamp.userData.steady ? 0.9 : Math.max(0, Math.sin(t * 1.6 + lamp.userData.phase)) ** 6
      lamp.material.opacity = (1 - daylight) * flash
    }
  }

  dispose() {
    this.disposed = true
    this.abort?.abort()
    this.clear()
    this.scene.remove(this.group)
    for (const m of Object.values(this.materials)) m.dispose()
  }
}
