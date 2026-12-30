import * as THREE from 'three'

/**
 * Ship models, built from the ship's AIS type and size (no model files to download). Every ship
 * gets a proper hull (pointed bow, sheer, red below the waterline) at its real length and beam,
 * and a superstructure for its kind: container stacks and a bridge aft for cargo ships, pipes
 * and a red deck for tankers, rows of lit windows for passenger ships, and so on.
 *
 * A model is a Group with the bow towards -Z, the waterline at y = 0 and midships at the origin.
 * `userData` carries what the scene animates: { radar, funnelTop, bridgeEye, lights, length, beam, height }.
 */

/** Kind of model for an AIS type label ("Cargo", "Tanker", "Pleasure Craft", ...). */
export function shipKind(typeLabel) {
  const t = String(typeLabel || '').toLowerCase()
  if (t.includes('tanker')) return 'tanker'
  if (t.includes('cargo')) return 'cargo'
  if (t.includes('passenger')) return 'passenger'
  if (t.includes('fishing')) return 'fishing'
  if (t.includes('tug') || t.includes('towing') || t.includes('pilot') || t.includes('tender') || t.includes('dredg') || t.includes('diving') || t.includes('pollution')) return 'tug'
  if (t.includes('sailing')) return 'sailing'
  if (t.includes('pleasure')) return 'yacht'
  if (t.includes('high speed')) return 'fast'
  if (t.includes('military') || t.includes('law') || t.includes('rescue')) return 'patrol'
  return 'generic'
}

/** Typical size per kind, used when the ship has not reported its dimensions. [length, beam] in metres. */
const TYPICAL = {
  cargo: [185, 29],
  tanker: [228, 36],
  passenger: [240, 32],
  fishing: [27, 8],
  tug: [31, 10.5],
  sailing: [15, 4.6],
  yacht: [24, 6],
  fast: [42, 11],
  patrol: [95, 13.5],
  generic: [70, 13],
}

/** Real dimensions when reported and plausible, else typical ones for the kind. */
export function shipSize(kind, length, beam) {
  const [tl, tb] = TYPICAL[kind] ?? TYPICAL.generic
  const L = length >= 6 && length <= 460 ? length : tl
  // A beam that does not fit the length (AIS dimensions are often entered wrongly) is replaced
  // by the usual proportion for the kind.
  const B = beam >= 2 && beam <= 70 && beam < L * 0.5 && beam > L * 0.06 ? beam : Math.max(2.5, L * (tb / tl))
  return { length: L, beam: B }
}

// Deterministic "random" per ship, so a ship looks the same every time it is opened.
function rng(seed) {
  let s = (seed >>> 0) || 1
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) ^ Math.imul(s ^ (s >>> 13), 3266489909)) >>> 0
    s ^= s >>> 16
    return (s >>> 0) / 4294967296
  }
}

const mat = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.72, metalness: 0.08, ...o })
const M = {
  white: mat(0xf1f3f2),
  offWhite: mat(0xdcdfdc),
  steel: mat(0x8e969c, { metalness: 0.35, roughness: 0.55 }),
  dark: mat(0x23272b),
  deckGrey: mat(0x8b949b, { roughness: 0.9 }),
  deckGreen: mat(0x3f8a66, { roughness: 0.9 }),
  deckRed: mat(0xa8503c, { roughness: 0.9 }),
  wood: mat(0x9c7448, { roughness: 0.85 }),
  orange: mat(0xe8641b),
  yellow: mat(0xe2b93b),
  funnelBlue: mat(0x1c4f82),
  funnelRed: mat(0xa82a22),
  black: mat(0x101214),
  glass: mat(0x1a2a36, { roughness: 0.15, metalness: 0.6 }),
  sail: new THREE.MeshStandardMaterial({ color: 0xf6f4ec, roughness: 0.9, side: THREE.DoubleSide }),
}
const CONTAINER_COLORS = [0x9b2d20, 0x1d4e89, 0x2e7d5b, 0xd9822b, 0x6b6f76, 0xc9c5b8, 0x2b6f8f, 0x7a3b69, 0xb8a13a]
const HULL_COLORS = {
  cargo: [0x2c4560, 0x3a4048, 0x9a2d26, 0x2f649a, 0x2c6b52],
  tanker: [0x9a2d26, 0x3a4048, 0x2c4560, 0x3b5a45],
  passenger: [0xf2f4f3, 0xf2f4f3, 0x1b2c4d],
  fishing: [0x1e5d8c, 0x2b7a5b, 0xb23a2e, 0x24364b],
  tug: [0x3a4048, 0x2c4560, 0x9a2d26],
  sailing: [0xf2f4f3, 0x1b2c4d],
  yacht: [0xf5f6f4, 0xf5f6f4, 0x1a2230],
  fast: [0xf2f4f3, 0x1d4e89],
  patrol: [0x7c858c, 0x6f7a80],
  generic: [0x3c4c5c, 0x2c4560, 0x4f6152],
}

// One texture of lit/unlit windows, shared: the colour map makes windows dark by day, the
// emissive map makes some of them glow at night.
let windowTextures = null
function windowMaps() {
  if (windowTextures) return windowTextures
  const draw = (lit) => {
    const c = document.createElement('canvas')
    c.width = 256
    c.height = 64
    const g = c.getContext('2d')
    g.fillStyle = lit ? '#000' : '#eef0ee'
    g.fillRect(0, 0, 256, 64)
    const r = rng(7)
    for (let i = 0; i < 16; i++) {
      const on = r() > 0.35
      g.fillStyle = lit ? (on ? '#ffd58a' : '#000') : '#20303c'
      g.fillRect(i * 16 + 3, 18, 10, 26)
    }
    const t = new THREE.CanvasTexture(c)
    t.wrapS = t.wrapT = THREE.RepeatWrapping
    t.colorSpace = lit ? THREE.NoColorSpace : THREE.SRGBColorSpace
    return t
  }
  windowTextures = { map: draw(false), emissive: draw(true) }
  return windowTextures
}

/** A superstructure block whose long sides show rows of windows. */
function windowBlock(width, height, depth, decks, perMetre = 0.42) {
  const { map, emissive } = windowMaps()
  const side = (len) => {
    const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, map: map.clone(), emissiveMap: emissive.clone(), emissive: 0xffffff, emissiveIntensity: 0 })
    for (const t of [m.map, m.emissiveMap]) {
      t.repeat.set(Math.max(1, Math.round((len * perMetre) / 16)), decks)
      t.needsUpdate = true
    }
    m.userData.windows = true
    return m
  }
  const long = side(depth)
  const short = side(width)
  // Box faces: +x, -x, +y, -y, +z, -z
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), [long, long, M.white, M.white, short, short])
  mesh.userData.windowMaterials = [long, short]
  return mesh
}

function add(parent, geometry, material, x, y, z, o = {}) {
  const mesh = new THREE.Mesh(geometry, material)
  mesh.position.set(x, y, z)
  if (o.rx) mesh.rotation.x = o.rx
  if (o.ry) mesh.rotation.y = o.ry
  if (o.rz) mesh.rotation.z = o.rz
  parent.add(mesh)
  return mesh
}
const box = (w, h, d) => new THREE.BoxGeometry(w, h, d)
const cyl = (r1, r2, h, seg = 14) => new THREE.CylinderGeometry(r1, r2, h, seg)

/**
 * The hull: `stations` cross-sections from stern to bow. Width tapers to a point at the bow and
 * a little at the stern; the deck rises towards the bow (sheer); below the waterline it is red.
 * Returns { hull, deck, widthAt(t), deckAt(t) } with t = 0 at the stern, 1 at the bow.
 */
function buildHull(L, B, freeboard, draft, color, { bow = 0.2, stern = 0.1, sheer = 0.18, transom = 0.78, fine = 1.5 } = {}) {
  const stations = 28
  const widthAt = (t) => {
    if (t > 1 - bow) {
      const u = Math.min(1, (t - (1 - bow)) / bow)
      return (B / 2) * Math.max(0.015, Math.pow(Math.max(0, 1 - Math.pow(u, fine)), 0.85))
    }
    if (t < stern) {
      const u = 1 - t / stern
      return (B / 2) * (1 - (1 - transom) * u * u)
    }
    return B / 2
  }
  const deckAt = (t) => {
    const u = Math.max(0, (t - (1 - bow * 1.6)) / (bow * 1.6))
    const a = Math.max(0, (0.08 - t) / 0.08)
    return freeboard * (1 + sheer * u * u + sheer * 0.25 * a * a)
  }
  const hullColor = new THREE.Color(color)
  const red = new THREE.Color(0x7a211b)
  const boot = new THREE.Color(0xe9ebe8)
  // Section from the keel up (x as a share of the half-width, y in metres).
  const section = (t) => {
    const w = widthAt(t)
    const d = deckAt(t)
    const bowLift = t > 1 - bow ? Math.pow((t - (1 - bow)) / bow, 3) * draft * 0.55 : 0
    const sternLift = t < stern ? Math.pow(1 - t / stern, 2) * draft * 0.7 : 0
    const keel = -draft + bowLift + sternLift
    return [
      [0.0, keel, red],
      [w * 0.62, keel * 0.97, red],
      [w * 0.95, keel * 0.45, red],
      [w * 1.0, -0.02, red],
      [w * 1.0, 0.0, boot],
      [w * 1.0, Math.min(0.5, d * 0.12), boot],
      [w * 1.0, Math.min(0.5, d * 0.12) + 0.01, hullColor],
      [w * 1.0, d, hullColor],
    ]
  }
  const per = 8
  const positions = []
  const colors = []
  const index = []
  for (let s = 0; s <= stations; s++) {
    const t = s / stations
    const z = L / 2 - t * L
    const sec = section(t)
    for (const side of [1, -1]) {
      for (const [x, y, c] of sec) {
        positions.push(x * side, y, z)
        colors.push(c.r, c.g, c.b)
      }
    }
  }
  const ring = per * 2
  for (let s = 0; s < stations; s++) {
    for (const [side, off] of [[1, 0], [-1, per]]) {
      for (let k = 0; k < per - 1; k++) {
        const a = s * ring + off + k
        const b = a + 1
        const c = a + ring
        const d = c + 1
        if (side === 1) index.push(a, c, b, b, c, d)
        else index.push(a, b, c, b, d, c)
      }
    }
  }
  // Transom (flat stern): a fan over the first station.
  const base = positions.length / 3
  const sec0 = section(0)
  for (const side of [1, -1]) for (const [x, y, c] of sec0) (positions.push(x * side, y, L / 2), colors.push(c.r, c.g, c.b))
  for (let k = 0; k < per - 1; k++) {
    index.push(base + k, base + k + 1, base + per + k)
    index.push(base + k + 1, base + per + k + 1, base + per + k)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  const hull = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.12, side: THREE.DoubleSide }))

  // Deck: a strip between the two deck edges, a touch below the hull's top so the sides read as bulwarks.
  const dp = []
  const di = []
  for (let s = 0; s <= stations; s++) {
    const t = s / stations
    const z = L / 2 - t * L
    const w = widthAt(t) * 0.985
    const y = deckAt(t) - Math.min(0.9, freeboard * 0.12)
    dp.push(w, y, z, -w, y, z)
    if (s < stations) {
      const a = s * 2
      di.push(a, a + 1, a + 2, a + 1, a + 3, a + 2)
    }
  }
  const dg = new THREE.BufferGeometry()
  dg.setAttribute('position', new THREE.Float32BufferAttribute(dp, 3))
  dg.setIndex(di)
  dg.computeVertexNormals()
  const deck = new THREE.Mesh(dg, M.deckGrey)
  return { hull, deck, widthAt, deckAt }
}

/** A funnel with a coloured band; returns its top (where the smoke comes out), in model coordinates. */
function addFunnel(g, x, y, z, r, h, material = M.funnelBlue) {
  const f = add(g, cyl(r * 0.85, r, h, 16), material, x, y + h / 2, z)
  f.scale.z = 1.5
  add(g, cyl(r * 0.87, r * 0.87, h * 0.16, 16), M.black, x, y + h * 0.93, z).scale.z = 1.5
  return new THREE.Vector3(x, y + h, z)
}

function addMast(g, x, y, z, h, { radar = false } = {}) {
  add(g, cyl(h * 0.012 + 0.05, h * 0.02 + 0.08, h, 8), M.offWhite, x, y + h / 2, z)
  add(g, box(h * 0.42, h * 0.02 + 0.05, h * 0.02 + 0.05), M.offWhite, x, y + h * 0.78, z)
  if (!radar) return null
  const bar = add(g, box(h * 0.36, h * 0.03 + 0.05, h * 0.05 + 0.06), M.white, x, y + h * 0.55, z)
  return bar
}

function addCrane(g, x, y, z, h, reach, towards) {
  add(g, cyl(h * 0.05, h * 0.07, h, 10), M.yellow, x, y + h / 2, z)
  const jib = add(g, box(h * 0.06, h * 0.06, reach), M.yellow, x, y + h * 0.95, z + (towards * reach) / 2)
  jib.rotation.x = towards * 0.28
}

/** Bridge block with windows, wings and a wheelhouse on top. Returns the helmsman's eye position. */
function addBridge(g, z, deckY, width, decks, depth) {
  const h = decks * 2.9
  const house = windowBlock(width, h, depth, decks)
  house.position.set(0, deckY + h / 2, z)
  g.add(house)
  const wheel = add(g, box(width * 1.12, 2.7, depth * 0.62), M.white, 0, deckY + h + 1.35, z - depth * 0.12)
  add(g, box(width * 1.13, 1.0, depth * 0.63), M.glass, 0, deckY + h + 1.75, z - depth * 0.12)
  void wheel
  return { top: deckY + h + 2.7, eye: new THREE.Vector3(0, deckY + h + 1.9, z - depth * 0.45), windows: house.userData.windowMaterials }
}

/** Windlass and bollards on the forecastle, mooring winches and a free-fall lifeboat on the poop. */
function addDeckGear(g, c, { lifeboat = true } = {}) {
  const { L, B, deckAt, widthAt } = c
  const fy = deckAt(0.93)
  add(g, box(B * 0.34, 1.1, 2.2), M.steel, 0, fy + 0.55, -L * 0.43)
  for (const s of [1, -1]) {
    add(g, cyl(0.7, 0.7, 1.6, 10), M.dark, s * B * 0.16, fy + 0.8, -L * 0.43, { rz: Math.PI / 2 })
    add(g, cyl(0.28, 0.32, 0.9, 8), M.dark, s * widthAt(0.9) * 0.7, fy + 0.45, -L * 0.4)
  }
  const ay = deckAt(0.03)
  for (const s of [1, -1]) {
    add(g, cyl(0.6, 0.6, 1.8, 10), M.steel, s * B * 0.24, ay + 0.75, L * 0.465, { rz: Math.PI / 2 })
    add(g, cyl(0.28, 0.32, 0.9, 8), M.dark, s * B * 0.36, ay + 0.45, L * 0.485)
  }
  add(g, box(B * 0.5, 2.6, L * 0.035), M.offWhite, 0, ay + 1.3, L * 0.435)
  if (lifeboat) {
    // Free-fall lifeboat on its ramp, nose down over the stern.
    add(g, box(2.2, 0.3, 11), M.steel, B * 0.2, ay + 4.2, L * 0.462, { rx: -0.5 })
    const boat = add(g, new THREE.CapsuleGeometry(1.3, 6, 4, 10), M.orange, B * 0.2, ay + 5.4, L * 0.458, { rx: Math.PI / 2 - 0.5 })
    boat.scale.x = 0.85
    for (const z of [L * 0.44, L * 0.48]) add(g, box(0.3, 4.4, 0.3), M.steel, B * 0.2, ay + 2.2, z)
  }
}

const KINDS = {
  cargo(g, c) {
    const { L, B, deckAt, widthAt, r } = c
    const bz = L * 0.36
    // Tall enough to see over the cargo, as on the real thing.
    const bridge = addBridge(g, bz, deckAt(0.14), B * 0.86, L > 150 ? 8 : 6, L * 0.07)
    c.eye = bridge.eye
    c.windows.push(...bridge.windows)
    c.funnelTop = addFunnel(g, 0, deckAt(0.08), bz + L * 0.07, B * 0.085, B * 0.55, r() > 0.5 ? M.funnelBlue : M.funnelRed)
    c.radar = addMast(g, 0, bridge.top, bz - L * 0.01, 9, { radar: true })
    addMast(g, 0, deckAt(0.97), -L * 0.455, 11)
    addDeckGear(g, c)
    if (L > 150 || r() > 0.5) {
      // Container ship: bays of boxes, drawn as one instanced mesh.
      const len = 12.2
      const wid = 2.44
      const hgt = 2.6
      const from = -L * 0.4
      const to = bz - L * 0.065
      const bays = Math.floor((to - from) / (len + 1.1))
      const boxes = []
      for (let b = 0; b < bays; b++) {
        const z = from + (b + 0.5) * (len + 1.1)
        const t = 0.5 - z / L
        const across = Math.max(1, Math.floor((widthAt(t) * 2 * 0.94) / (wid + 0.06)))
        const high = 2 + Math.floor(r() * 4)
        if (r() < 0.07) continue // an empty bay
        for (let a = 0; a < across; a++) {
          const tiers = Math.max(1, high - (r() < 0.25 ? 1 : 0))
          for (let k = 0; k < tiers; k++) boxes.push([(a - (across - 1) / 2) * (wid + 0.06), deckAt(t) + hgt / 2 + k * hgt, z, CONTAINER_COLORS[Math.floor(r() * CONTAINER_COLORS.length)]])
        }
      }
      const inst = new THREE.InstancedMesh(box(wid, hgt * 0.97, len), mat(0xffffff, { roughness: 0.8 }), boxes.length)
      const m4 = new THREE.Matrix4()
      const col = new THREE.Color()
      boxes.forEach(([x, y, z, hex], i) => {
        inst.setMatrixAt(i, m4.makeTranslation(x, y, z))
        inst.setColorAt(i, col.setHex(hex))
      })
      inst.instanceMatrix.needsUpdate = true
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true
      g.add(inst)
    } else {
      // Bulk carrier / general cargo: hatch covers and deck cranes.
      const holds = Math.max(3, Math.round(L / 32))
      const from = -L * 0.38
      const span = bz - L * 0.07 - from
      for (let h = 0; h < holds; h++) {
        const z = from + ((h + 0.5) * span) / holds
        const t = 0.5 - z / L
        add(g, box(widthAt(t) * 1.25, 1.5, (span / holds) * 0.72), M.deckRed, 0, deckAt(t) + 0.75, z)
        if (h < holds - 1 && L > 90) addCrane(g, 0, deckAt(t), z + span / holds / 2, 15, (span / holds) * 0.42, h % 2 ? 1 : -1)
      }
    }
  },

  tanker(g, c) {
    const { L, B, deckAt, r } = c
    c.deck.material = r() > 0.5 ? M.deckRed : M.deckGreen
    const bz = L * 0.38
    const bridge = addBridge(g, bz, deckAt(0.12), B * 0.72, 5, L * 0.055)
    c.eye = bridge.eye
    c.windows.push(...bridge.windows)
    c.funnelTop = addFunnel(g, 0, deckAt(0.07), bz + L * 0.055, B * 0.075, B * 0.5, M.funnelRed)
    c.radar = addMast(g, 0, bridge.top, bz, 8, { radar: true })
    addMast(g, 0, deckAt(0.97), -L * 0.45, 9)
    addDeckGear(g, c)
    const y = deckAt(0.5)
    // Cargo lines along the centre, the catwalk above them, and the manifold amidships.
    for (const x of [-1.1, 0, 1.1]) add(g, cyl(0.42, 0.42, L * 0.7, 8), M.steel, x * B * 0.045, y + 1.3, -L * 0.03, { rx: Math.PI / 2 })
    add(g, box(1.6, 0.25, L * 0.72), M.deckGrey, B * 0.16, y + 2.6, -L * 0.03)
    for (let i = 0; i < 9; i++) add(g, box(0.25, 2.6, 0.25), M.deckGrey, B * 0.16, y + 1.3, -L * 0.37 + i * L * 0.085)
    for (const z of [-L * 0.06, 0, L * 0.06]) add(g, cyl(0.5, 0.5, B * 0.92, 8), M.steel, 0, y + 1.9, z, { rz: Math.PI / 2 })
    add(g, box(B * 0.3, 2.4, L * 0.045), M.offWhite, 0, y + 1.2, -L * 0.13)
    addCrane(g, -B * 0.22, y, 0, 11, L * 0.05, 1)
    for (let i = 0; i < 6; i++) add(g, box(B * 0.12, 0.9, B * 0.12), M.deckGrey, (i % 2 ? 1 : -1) * B * 0.3, y + 0.45, -L * 0.34 + i * L * 0.1)
  },

  passenger(g, c) {
    const { L, B, deckAt, r } = c
    c.deck.material = M.wood
    const y = deckAt(0.5)
    const big = L > 120
    const decks = big ? 7 : L > 60 ? 4 : 2
    const len = L * (big ? 0.7 : 0.6)
    const z = L * 0.04
    const house = windowBlock(B * 0.94, decks * 2.8, len, decks, 0.5)
    house.position.set(0, y + (decks * 2.8) / 2, z)
    g.add(house)
    c.windows.push(...house.userData.windowMaterials)
    // Upper decks step in, forward and aft.
    const upper = windowBlock(B * 0.8, 2 * 2.8, len * 0.78, 2, 0.5)
    upper.position.set(0, y + decks * 2.8 + 2.8, z + len * 0.03)
    g.add(upper)
    c.windows.push(...upper.userData.windowMaterials)
    const top = y + decks * 2.8 + 5.6
    add(g, box(B * 0.84, 2.6, len * 0.1), M.white, 0, top - 1.4, z - len * 0.42)
    add(g, box(B * 0.86, 1.0, len * 0.101), M.glass, 0, top - 1.0, z - len * 0.42)
    c.eye = new THREE.Vector3(0, top - 0.9, z - len * 0.47)
    c.funnelTop = addFunnel(g, 0, top, z + len * 0.18, B * 0.1, B * 0.42, r() > 0.5 ? M.funnelBlue : M.funnelRed)
    c.radar = addMast(g, 0, top, z - len * 0.3, 8, { radar: true })
    if (big) {
      // Lifeboats along both sides.
      const n = Math.floor(len / 14)
      for (let i = 0; i < n; i++) {
        for (const s of [1, -1]) {
          const lb = add(g, new THREE.CapsuleGeometry(1.25, 6, 4, 8), M.orange, s * B * 0.5, y + 2.8 * 2.2, z - len * 0.4 + (i + 0.5) * (len * 0.8 / n))
          lb.rotation.x = Math.PI / 2
        }
      }
    }
  },

  fishing(g, c) {
    const { L, B, deckAt } = c
    c.deck.material = M.deckGreen
    const y = deckAt(0.6)
    const wz = -L * 0.18
    add(g, box(B * 0.62, 2.5, L * 0.2), M.white, 0, y + 1.25, wz)
    add(g, box(B * 0.63, 0.9, L * 0.201), M.glass, 0, y + 1.75, wz)
    add(g, box(B * 0.5, 2.2, L * 0.13), M.white, 0, y + 3.6, wz - L * 0.02)
    add(g, box(B * 0.51, 0.85, L * 0.131), M.glass, 0, y + 3.95, wz - L * 0.02)
    c.eye = new THREE.Vector3(0, y + 3.9, wz - L * 0.07)
    c.funnelTop = addFunnel(g, B * 0.18, y + 4.6, wz + L * 0.05, 0.28, 1.6, M.black)
    c.radar = addMast(g, 0, y + 4.7, wz - L * 0.01, L * 0.18, { radar: true })
    // Aft gantry with booms, a net drum and a few fish boxes.
    const gz = L * 0.3
    for (const s of [1, -1]) add(g, cyl(0.16, 0.2, L * 0.28, 8), M.orange, s * B * 0.36, y + L * 0.14, gz)
    add(g, box(B * 0.76, 0.3, 0.3), M.orange, 0, y + L * 0.275, gz)
    for (const s of [1, -1]) add(g, cyl(0.1, 0.12, L * 0.36, 6), M.orange, s * B * 0.55, y + L * 0.18, gz - L * 0.02, { rz: s * -0.75 })
    add(g, cyl(0.9, 0.9, B * 0.5, 14), M.steel, 0, y + 1.1, L * 0.16, { rz: Math.PI / 2 })
    for (let i = 0; i < 4; i++) add(g, box(1.1, 0.7, 1.4), i % 2 ? M.yellow : M.funnelBlue, (i - 1.5) * 1.25, y + 0.35, L * 0.04)
  },

  tug(g, c) {
    const { L, B, deckAt } = c
    const y = deckAt(0.6)
    const wz = -L * 0.12
    add(g, box(B * 0.66, 2.6, L * 0.3), M.white, 0, y + 1.3, wz)
    add(g, box(B * 0.56, 2.5, L * 0.2), M.orange, 0, y + 3.85, wz - L * 0.02)
    add(g, box(B * 0.57, 1.0, L * 0.201), M.glass, 0, y + 4.3, wz - L * 0.02)
    c.eye = new THREE.Vector3(0, y + 4.3, wz - L * 0.1)
    c.funnelTop = addFunnel(g, B * 0.2, y + 2.6, wz + L * 0.2, 0.42, 3.4, M.black)
    addFunnel(g, -B * 0.2, y + 2.6, wz + L * 0.2, 0.42, 3.4, M.black)
    c.radar = addMast(g, 0, y + 5.1, wz, L * 0.2, { radar: true })
    // Towing winch aft and rubber fenders round the bow.
    add(g, cyl(0.85, 0.85, B * 0.36, 14), M.steel, 0, y + 0.95, L * 0.2, { rz: Math.PI / 2 })
    add(g, box(0.5, 1.5, 0.5), M.dark, 0, y + 0.75, L * 0.34)
    for (let i = 0; i < 7; i++) {
      const t = 0.72 + i * 0.04
      const w = c.widthAt(t)
      for (const s of [1, -1]) add(g, new THREE.TorusGeometry(0.55, 0.24, 6, 10), M.black, s * (w + 0.15), c.deckAt(t) * 0.55, L / 2 - t * L, { ry: Math.PI / 2 })
    }
  },

  sailing(g, c) {
    const { L, B, deckAt } = c
    c.deck.material = M.wood
    const y = deckAt(0.5)
    add(g, box(B * 0.5, 0.75, L * 0.34), M.white, 0, y + 0.37, L * 0.02)
    c.eye = new THREE.Vector3(0, y + 1.7, L * 0.3)
    const mh = L * 1.25
    const mz = -L * 0.08
    add(g, cyl(0.07, 0.1, mh, 8), M.offWhite, 0, y + mh / 2, mz)
    add(g, cyl(0.06, 0.06, L * 0.42, 6), M.offWhite, 0, y + 1.5, mz + L * 0.21, { rx: Math.PI / 2 })
    const tri = (pts) => {
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pts.flat(), 3))
      geo.computeVertexNormals()
      return geo
    }
    // Mainsail and jib, set a little to one side as if on a reach.
    const main = add(g, tri([[0, y + 1.7, mz + 0.15], [0, y + mh * 0.97, mz + 0.1], [0.9, y + 1.7, mz + L * 0.4]]), M.sail, 0, 0, 0)
    const jib = add(g, tri([[0, y + 1.0, -L * 0.46], [0, y + mh * 0.88, mz - 0.1], [0.7, y + 1.2, mz - 0.25]]), M.sail, 0, 0, 0)
    c.sails = [main, jib]
  },

  yacht(g, c) {
    const { L, B, deckAt } = c
    c.deck.material = M.wood
    const y = deckAt(0.5)
    add(g, box(B * 0.7, 1.9, L * 0.46), M.white, 0, y + 0.95, L * 0.02)
    add(g, box(B * 0.71, 0.75, L * 0.461), M.glass, 0, y + 1.25, L * 0.02)
    add(g, box(B * 0.54, 1.6, L * 0.24), M.white, 0, y + 2.7, -L * 0.02)
    add(g, box(B * 0.55, 0.7, L * 0.241), M.glass, 0, y + 2.95, -L * 0.02)
    c.eye = new THREE.Vector3(0, y + 2.9, -L * 0.12)
    c.radar = addMast(g, 0, y + 3.5, L * 0.03, L * 0.13, { radar: true })
  },

  fast(g, c) {
    const { L, B, deckAt } = c
    const y = deckAt(0.5)
    const house = windowBlock(B * 0.9, 5.6, L * 0.62, 2, 0.5)
    house.position.set(0, y + 2.8, L * 0.04)
    g.add(house)
    c.windows.push(...house.userData.windowMaterials)
    add(g, box(B * 0.6, 2.2, L * 0.14), M.white, 0, y + 6.7, -L * 0.2)
    add(g, box(B * 0.61, 0.95, L * 0.141), M.glass, 0, y + 7.0, -L * 0.2)
    c.eye = new THREE.Vector3(0, y + 7.0, -L * 0.26)
    c.radar = addMast(g, 0, y + 7.8, -L * 0.14, 5, { radar: true })
    c.funnelTop = addFunnel(g, 0, y + 5.6, L * 0.28, 0.6, 2.4, M.funnelBlue)
  },

  patrol(g, c) {
    const { L, B, deckAt } = c
    const y = deckAt(0.5)
    const grey = M.steel
    add(g, box(B * 0.78, 3.2, L * 0.36), grey, 0, y + 1.6, L * 0.0)
    add(g, box(B * 0.62, 3.0, L * 0.18), grey, 0, y + 4.7, -L * 0.08)
    add(g, box(B * 0.63, 1.0, L * 0.181), M.glass, 0, y + 5.4, -L * 0.08)
    c.eye = new THREE.Vector3(0, y + 5.4, -L * 0.16)
    c.radar = addMast(g, 0, y + 6.2, -L * 0.04, L * 0.14, { radar: true })
    c.funnelTop = addFunnel(g, 0, y + 3.2, L * 0.1, B * 0.09, 4.2, grey)
    // Forward gun and a boat deck aft.
    add(g, cyl(B * 0.14, B * 0.16, 1.6, 12), grey, 0, y + 0.8, -L * 0.28)
    add(g, cyl(0.16, 0.16, L * 0.07, 8), M.dark, 0, y + 1.3, -L * 0.33, { rx: Math.PI / 2 })
    const boat = add(g, new THREE.CapsuleGeometry(0.9, 4.5, 4, 8), M.orange, B * 0.24, y + 1.2, L * 0.28)
    boat.rotation.x = Math.PI / 2
  },

  generic(g, c) {
    const { L, B, deckAt } = c
    const bz = L * 0.3
    const bridge = addBridge(g, bz, deckAt(0.2), B * 0.78, 3, L * 0.12)
    c.eye = bridge.eye
    c.windows.push(...bridge.windows)
    c.funnelTop = addFunnel(g, 0, deckAt(0.12), bz + L * 0.1, B * 0.09, B * 0.5)
    c.radar = addMast(g, 0, bridge.top, bz, 6, { radar: true })
    addDeckGear(g, c, { lifeboat: L > 60 })
    add(g, box(B * 0.6, 1.2, L * 0.34), M.deckRed, 0, deckAt(0.6) + 0.6, -L * 0.12)
    if (L > 45) addCrane(g, 0, deckAt(0.75), -L * 0.32, Math.min(12, L * 0.16), L * 0.14, 1)
  },
}

const HULL_SHAPE = {
  cargo: { freeboard: (L) => 5 + L * 0.022, draft: (L) => 3 + L * 0.03, o: { bow: 0.17, stern: 0.08 } },
  tanker: { freeboard: (L) => 3.2 + L * 0.012, draft: (L) => 4 + L * 0.036, o: { bow: 0.13, stern: 0.08, fine: 2.0, sheer: 0.3 } },
  passenger: { freeboard: (L) => 4 + L * 0.03, draft: (L) => 2.5 + L * 0.02, o: { bow: 0.24, stern: 0.1, fine: 1.3 } },
  fishing: { freeboard: (L) => 1.2 + L * 0.04, draft: (L) => 1 + L * 0.06, o: { bow: 0.3, stern: 0.14, sheer: 0.55 } },
  tug: { freeboard: (L) => 1.2 + L * 0.03, draft: (L) => 1.5 + L * 0.07, o: { bow: 0.3, stern: 0.2, sheer: 0.45, fine: 2.2, transom: 0.7 } },
  sailing: { freeboard: (L) => 0.6 + L * 0.045, draft: (L) => 0.5 + L * 0.06, o: { bow: 0.42, stern: 0.2, fine: 1.2, transom: 0.55, sheer: 0.2 } },
  yacht: { freeboard: (L) => 0.9 + L * 0.045, draft: (L) => 0.5 + L * 0.04, o: { bow: 0.38, stern: 0.1, fine: 1.2 } },
  fast: { freeboard: (L) => 1.5 + L * 0.04, draft: (L) => 0.8 + L * 0.03, o: { bow: 0.32, stern: 0.06, fine: 1.3 } },
  patrol: { freeboard: (L) => 2 + L * 0.03, draft: (L) => 1.5 + L * 0.03, o: { bow: 0.34, stern: 0.08, fine: 1.2, sheer: 0.3 } },
  generic: { freeboard: (L) => 2 + L * 0.03, draft: (L) => 1.5 + L * 0.04, o: { bow: 0.22, stern: 0.1 } },
}

/**
 * Builds a ship. { type: AIS type label, length, beam (metres, 0/undefined = unknown), mmsi }.
 * `detail: false` skips shadows (ships in the distance).
 */
export function buildShip({ type, length, beam, mmsi = 1, detail = true }) {
  const kind = shipKind(type)
  const { length: L, beam: B } = shipSize(kind, length, beam)
  const r = rng(mmsi)
  const shape = HULL_SHAPE[kind]
  const palette = HULL_COLORS[kind]
  const { hull, deck, widthAt, deckAt } = buildHull(L, B, shape.freeboard(L), shape.draft(L), palette[Math.floor(r() * palette.length)], shape.o)
  const g = new THREE.Group()
  g.add(hull, deck)
  const c = { L, B, r, deck, widthAt, deckAt, windows: [], eye: null, funnelTop: null, radar: null, sails: null }
  KINDS[kind](g, c)

  // Navigation lights: red to port, green to starboard, white at the masthead and the stern.
  const top = new THREE.Box3().setFromObject(g).max.y
  const lights = [
    [-widthAt(0.45) - 0.2, deckAt(0.45) + 1.5, L * 0.05, 0xff2b2b],
    [widthAt(0.45) + 0.2, deckAt(0.45) + 1.5, L * 0.05, 0x2bff62],
    [0, top + 0.4, c.eye ? c.eye.z : 0, 0xffffff],
    [0, deckAt(0.02) + 1.2, L * 0.49, 0xffffff],
  ]
  g.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = detail
      o.receiveShadow = detail
    }
  })
  g.userData = {
    kind,
    length: L,
    beam: B,
    height: top,
    draft: shape.draft(L),
    radar: c.radar,
    funnelTop: c.funnelTop,
    bridgeEye: c.eye ?? new THREE.Vector3(0, top * 0.8, 0),
    windows: c.windows,
    sails: c.sails,
    lights,
  }
  return g
}

/** Frees a ship model's own geometry and window textures (shared materials are kept). */
export function disposeShip(group) {
  const shared = new Set(Object.values(M))
  group.traverse((o) => {
    if (!o.isMesh) return
    o.geometry.dispose()
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (shared.has(m)) continue
      m.map?.dispose()
      m.emissiveMap?.dispose()
      m.dispose()
    }
  })
}
