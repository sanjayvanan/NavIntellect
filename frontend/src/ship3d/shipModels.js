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

const mat = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.62, metalness: 0.08, ...o })
const clamp01 = (x) => Math.min(1, Math.max(0, x))
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

// ---------------------------------------------------------------- painted surfaces
// Every surface texture is drawn here on a canvas the first time a ship is built: steel plating
// with seams, rust and draft marks for hulls, corrugated sides and doors for containers, rows of
// framed windows for deckhouses, worn paint and planking for decks.

function canvasOf(w, h) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return [c, c.getContext('2d')]
}
function textureOf(canvas, { colour = true, anisotropy = 8 } = {}) {
  const t = new THREE.CanvasTexture(canvas)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.colorSpace = colour ? THREE.SRGBColorSpace : THREE.NoColorSpace
  t.anisotropy = anisotropy
  return t
}
/** Fine speckle over a canvas, so no painted surface is perfectly flat. */
function mottle(g, w, h, r, n, strength) {
  for (let i = 0; i < n; i++) {
    g.fillStyle = `rgba(${r() > 0.5 ? '255,255,255' : '0,0,0'},${r() * strength})`
    g.fillRect(r() * w, r() * h, 1 + r() * 5, 1 + r() * 3)
  }
}

const hullTextures = new Map()
/**
 * A hull side, stern (left) to bow: the waterline is a quarter of the way up. Anti-fouling red
 * shows above the water (a ship that is not fully loaded), then the hull colour in plates.
 */
function hullTexture(hex) {
  const cached = hullTextures.get(hex)
  if (cached) return cached
  const W = 2048
  const H = 256
  const [c, g] = canvasOf(W, H)
  const colour = new THREE.Color(hex)
  const css = `#${colour.getHexString()}`
  const light = colour.getHSL({}).l > 0.6
  const wl = H * 0.75
  const r = rng(hex + 17)
  g.fillStyle = css
  g.fillRect(0, 0, W, H)
  // Strakes of plating, the butts staggered like brickwork, each plate a slightly different tone.
  const strake = wl / 5
  for (let s = 0; s < 5; s++) {
    for (let x = (s % 2) * 26 - 26; x < W; x += 52) {
      g.fillStyle = `rgba(${r() > 0.5 ? '255,255,255' : '0,0,0'},${r() * 0.022})`
      g.fillRect(x, s * strake, 52, strake)
      g.fillStyle = 'rgba(0,0,0,0.07)'
      g.fillRect(x, s * strake, 1, strake)
      g.fillStyle = 'rgba(255,255,255,0.05)'
      g.fillRect(x + 1, s * strake, 1, strake)
    }
    g.fillStyle = 'rgba(0,0,0,0.08)'
    g.fillRect(0, s * strake, W, 1)
    g.fillStyle = 'rgba(255,255,255,0.06)'
    g.fillRect(0, s * strake + 1, W, 1)
  }
  // Anti-fouling, its top edge a little worn.
  const boot = wl - wl * 0.14
  g.fillStyle = '#7c241c'
  g.fillRect(0, boot, W, H - boot)
  g.fillStyle = css
  for (let i = 0; i < 500; i++) g.fillRect(r() * W, boot, 2 + r() * 9, r() * 2.2)
  // Rust weeping from the scuppers and from scrapes on the side.
  for (let i = 0; i < 110; i++) {
    const x = r() * W
    const y = r() < 0.65 ? 2 + r() * 5 : r() * wl * 0.6
    const len = 12 + r() * 80
    const grad = g.createLinearGradient(0, y, 0, y + len)
    grad.addColorStop(0, `rgba(122,62,26,${(light ? 0.34 : 0.26) * (0.4 + r() * 0.6)})`)
    grad.addColorStop(1, 'rgba(122,62,26,0)')
    g.fillStyle = grad
    g.fillRect(x, y, 1.5 + r() * 3.5, len)
  }
  // The long stain under the anchor.
  const stain = g.createLinearGradient(0, wl * 0.4, 0, wl)
  stain.addColorStop(0, 'rgba(110,55,24,0.5)')
  stain.addColorStop(1, 'rgba(110,55,24,0)')
  g.fillStyle = stain
  g.fillRect(W * 0.92 - 5, wl * 0.4, 10, wl * 0.6)
  // Scuffs from fenders and tugs along the middle body.
  for (let i = 0; i < 60; i++) {
    g.fillStyle = `rgba(${light ? '40,40,40' : '225,225,225'},${0.03 + r() * 0.06})`
    g.fillRect(W * (0.2 + r() * 0.6), wl * (0.25 + r() * 0.5), 20 + r() * 90, 1 + r() * 2)
  }
  // Slime and a salt line where the sea washes the side.
  const slime = g.createLinearGradient(0, wl - 16, 0, wl + 2)
  slime.addColorStop(0, 'rgba(28,44,34,0)')
  slime.addColorStop(1, 'rgba(28,44,34,0.55)')
  g.fillStyle = slime
  g.fillRect(0, wl - 16, W, 18)
  g.fillStyle = 'rgba(255,255,255,0.16)'
  g.fillRect(0, wl - 18, W, 1.5)
  // Draft marks at the stern, amidships (with the load line disc) and the bow.
  g.fillStyle = 'rgba(255,255,255,0.9)'
  for (const u of [0.035, 0.5, 0.958]) for (let k = 0; k < 9; k++) g.fillRect(u * W, wl - 5 - k * 8, 5, 2)
  g.strokeStyle = 'rgba(255,255,255,0.9)'
  g.lineWidth = 1.5
  g.beginPath()
  g.arc(W * 0.5 + 18, wl - 24, 5, 0, Math.PI * 2)
  g.moveTo(W * 0.5 + 10, wl - 24)
  g.lineTo(W * 0.5 + 26, wl - 24)
  g.stroke()
  g.fillStyle = 'rgba(0,0,0,0.25)'
  g.fillRect(0, 0, W, 2)
  mottle(g, W, H, r, 6000, 0.035)
  const t = textureOf(c)
  hullTextures.set(hex, t)
  return t
}

/** Painted steel deck (tinted by the material's colour): plates, wear and old stains. */
function deckTexture() {
  const [c, g] = canvasOf(256, 256)
  const r = rng(31)
  g.fillStyle = '#d9d9d9'
  g.fillRect(0, 0, 256, 256)
  for (let i = 0; i < 14; i++) {
    const x = r() * 256
    const y = r() * 256
    const rad = 14 + r() * 40
    const grad = g.createRadialGradient(x, y, 0, x, y, rad)
    grad.addColorStop(0, `rgba(${r() > 0.6 ? '110,70,40' : '0,0,0'},${0.06 + r() * 0.1})`)
    grad.addColorStop(1, 'rgba(0,0,0,0)')
    g.fillStyle = grad
    g.fillRect(x - rad, y - rad, rad * 2, rad * 2)
  }
  g.fillStyle = 'rgba(0,0,0,0.16)'
  for (const p of [0, 128]) (g.fillRect(p, 0, 1.5, 256), g.fillRect(0, p, 256, 1.5))
  mottle(g, 256, 256, r, 2200, 0.07)
  return textureOf(c)
}

/** Laid wooden planking, the planks running fore and aft. */
function plankTexture() {
  const [c, g] = canvasOf(256, 256)
  const r = rng(47)
  for (let x = 0; x < 256; x += 16) {
    const tone = 205 + Math.floor(r() * 40)
    g.fillStyle = `rgb(${tone},${tone - 18},${tone - 48})`
    g.fillRect(x, 0, 16, 256)
    g.fillStyle = 'rgba(40,25,10,0.5)'
    g.fillRect(x, 0, 1.2, 256)
    g.fillRect(x, r() * 256, 16, 1.2)
  }
  mottle(g, 256, 256, r, 1500, 0.05)
  return textureOf(c)
}

/** Container side (white, tinted per box): corrugations, rails, corner posts, a line's lettering, grime. */
function containerTextures() {
  const r = rng(5)
  const W = 512
  const H = 128
  const [side, g] = canvasOf(W, H)
  const [bump, b] = canvasOf(W, H)
  const [top, tg] = canvasOf(W, H)
  const ridges = (ctx, shade) => {
    for (let x = 0; x < W; x += 16) {
      const grad = ctx.createLinearGradient(x, 0, x + 16, 0)
      for (const [at, v] of shade) grad.addColorStop(at, `rgb(${v},${v},${v})`)
      ctx.fillStyle = grad
      ctx.fillRect(x, 0, 16, H)
    }
  }
  ridges(g, [[0, 150], [0.25, 205], [0.5, 214], [0.75, 190], [1, 150]])
  ridges(tg, [[0, 160], [0.5, 205], [1, 160]])
  ridges(b, [[0, 40], [0.3, 215], [0.7, 215], [1, 40]])
  // Lettering in the upper half: brighter than the body, so it shows in a lighter shade of the box's colour.
  g.fillStyle = 'rgba(255,255,255,0.92)'
  g.font = '900 38px "Arial Black", Arial, sans-serif'
  g.textBaseline = 'middle'
  g.fillText('OCEANIC', 34, 46)
  g.font = '700 13px Arial, sans-serif'
  g.fillText('LINE · 45G1', 36, 76)
  g.fillRect(398, 22, 74, 26)
  // Top and bottom rails and the corner posts are flat steel.
  for (const [ctx, v] of [[g, 178], [b, 215]]) {
    ctx.fillStyle = `rgb(${v},${v},${v})`
    ctx.fillRect(0, 0, W, 8)
    ctx.fillRect(0, H - 9, W, 9)
    ctx.fillRect(0, 0, 7, H)
    ctx.fillRect(W - 7, 0, 7, H)
  }
  g.fillStyle = 'rgba(0,0,0,0.3)'
  g.fillRect(0, 8, W, 1.5)
  g.fillRect(0, H - 10, W, 1.5)
  for (let i = 0; i < 46; i++) {
    const x = r() * W
    const len = 20 + r() * 90
    const grad = g.createLinearGradient(0, 8, 0, 8 + len)
    grad.addColorStop(0, `rgba(60,35,20,${0.12 + r() * 0.2})`)
    grad.addColorStop(1, 'rgba(60,35,20,0)')
    g.fillStyle = grad
    g.fillRect(x, 8, 2 + r() * 5, len)
  }
  mottle(g, W, H, r, 1400, 0.06)
  mottle(tg, W, H, r, 1400, 0.09)
  // The door end: two leaves, four lock rods with their handles, hinges.
  const [end, eg] = canvasOf(128, 128)
  const [endBump, eb] = canvasOf(128, 128)
  eg.fillStyle = '#c9c9c9'
  eg.fillRect(0, 0, 128, 128)
  eb.fillStyle = '#808080'
  eb.fillRect(0, 0, 128, 128)
  eg.fillStyle = '#9b9b9b'
  eb.fillStyle = '#d0d0d0'
  for (const ctx of [eg, eb]) {
    ctx.fillRect(0, 0, 128, 7)
    ctx.fillRect(0, 119, 128, 9)
    ctx.fillRect(0, 0, 6, 128)
    ctx.fillRect(122, 0, 6, 128)
  }
  eg.fillStyle = 'rgba(0,0,0,0.45)'
  eg.fillRect(63, 7, 2, 112)
  for (const x of [22, 46, 82, 106]) {
    eg.fillStyle = '#e9e9e9'
    eg.fillRect(x - 1.5, 9, 3, 108)
    eg.fillStyle = 'rgba(0,0,0,0.4)'
    eg.fillRect(x + 1.5, 9, 1, 108)
    eg.fillRect(x - 7, 74, 12, 3)
    eb.fillStyle = '#ffffff'
    eb.fillRect(x - 1.5, 9, 3, 108)
  }
  eg.fillStyle = 'rgba(0,0,0,0.22)'
  for (const y of [22, 62, 102]) (eg.fillRect(6, y, 5, 4), eg.fillRect(117, y, 5, 4))
  mottle(eg, 128, 128, r, 500, 0.07)
  const topTexture = textureOf(top)
  topTexture.center.set(0.5, 0.5)
  topTexture.rotation = Math.PI / 2
  topTexture.repeat.set(1.4, 1)
  const sideTexture = textureOf(side)
  const bumpTexture = textureOf(bump, { colour: false })
  return { side: sideTexture, bump: bumpTexture, top: topTexture, end: textureOf(end), endBump: textureOf(endBump, { colour: false }) }
}

// Deckhouse walls: the colour map is one deck of eight framed windows, the surface map makes the
// glass glossy, and the emissive map (four decks by sixteen windows, so no two rows match) lights
// some of them at night.
let windowTextures = null
function windowMaps() {
  if (windowTextures) return windowTextures
  const r = rng(7)
  const [c, g] = canvasOf(512, 128)
  const [s, sg] = canvasOf(512, 128)
  const [e, eg] = canvasOf(1024, 512)
  g.fillStyle = '#eceeed'
  g.fillRect(0, 0, 512, 128)
  sg.fillStyle = 'rgb(0,160,0)' // green: roughness, blue: metalness
  sg.fillRect(0, 0, 512, 128)
  eg.fillStyle = '#000'
  eg.fillRect(0, 0, 1024, 512)
  for (let i = 0; i < 70; i++) {
    g.fillStyle = `rgba(105,85,65,${0.02 + r() * 0.06})`
    g.fillRect(r() * 512, 0, 1 + r() * 3, 30 + r() * 98)
  }
  // The shadow of the deck above, and the scuffed foot of the wall.
  const shade = g.createLinearGradient(0, 0, 0, 20)
  shade.addColorStop(0, 'rgba(10,20,30,0.42)')
  shade.addColorStop(1, 'rgba(10,20,30,0)')
  g.fillStyle = shade
  g.fillRect(0, 0, 512, 20)
  g.fillStyle = 'rgba(0,0,0,0.14)'
  g.fillRect(0, 121, 512, 7)
  for (let i = 0; i < 8; i++) {
    const x = i * 64 + 15
    g.fillStyle = '#a9b1b6'
    g.beginPath()
    g.roundRect(x - 2.5, 37.5, 39, 47, 5)
    g.fill()
    const glass = g.createLinearGradient(0, 40, 0, 82)
    glass.addColorStop(0, '#3a5266')
    glass.addColorStop(1, '#0e1922')
    g.fillStyle = glass
    g.beginPath()
    g.roundRect(x, 40, 34, 42, 3)
    g.fill()
    g.fillStyle = 'rgba(255,255,255,0.10)'
    g.beginPath()
    g.moveTo(x + 4, 80)
    g.lineTo(x + 20, 42)
    g.lineTo(x + 30, 42)
    g.lineTo(x + 14, 80)
    g.fill()
    // A rust dribble from the corner of some frames.
    if (r() > 0.55) {
      const drip = g.createLinearGradient(0, 84, 0, 118)
      drip.addColorStop(0, 'rgba(125,66,28,0.4)')
      drip.addColorStop(1, 'rgba(125,66,28,0)')
      g.fillStyle = drip
      g.fillRect(x + (r() > 0.5 ? 1 : 31), 84, 2, 34)
    }
    sg.fillStyle = 'rgb(0,22,150)'
    sg.fillRect(x, 40, 34, 42)
  }
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 16; col++) {
      if (r() < 0.42) continue
      eg.fillStyle = r() > 0.3 ? `rgba(255,207,135,${0.55 + r() * 0.45})` : `rgba(235,240,255,${0.5 + r() * 0.4})`
      eg.fillRect(col * 64 + 15, row * 128 + 40, 34, 42)
    }
  }
  windowTextures = { map: textureOf(c), surface: textureOf(s, { colour: false }), emissive: textureOf(e, { colour: false }) }
  return windowTextures
}

let M = null
/** The shared materials, made (with their textures) when the first ship is built. */
function materials() {
  if (M) return M
  const deck = deckTexture()
  const ct = containerTextures()
  M = {
    white: mat(0xf1f3f2, { roughness: 0.5 }),
    offWhite: mat(0xd9dcda, { roughness: 0.55 }),
    steel: mat(0x8e969c, { metalness: 0.45, roughness: 0.5 }),
    dark: mat(0x23272b),
    deckGrey: mat(0x8b949b, { roughness: 0.92, map: deck }),
    deckGreen: mat(0x3f8a66, { roughness: 0.92, map: deck }),
    deckRed: mat(0xa8503c, { roughness: 0.92, map: deck }),
    hatch: mat(0x74483a, { roughness: 0.8, map: deck }),
    wood: mat(0xc49a66, { roughness: 0.82, map: plankTexture() }),
    orange: mat(0xe8641b, { roughness: 0.5 }),
    yellow: mat(0xe2b93b, { roughness: 0.55 }),
    funnelBlue: mat(0x1c4f82, { roughness: 0.5 }),
    funnelRed: mat(0xa82a22, { roughness: 0.5 }),
    black: mat(0x101214),
    glass: mat(0x16242f, { roughness: 0.06, metalness: 0.75 }),
    sail: new THREE.MeshStandardMaterial({ color: 0xf6f4ec, roughness: 0.9, side: THREE.DoubleSide }),
    boxSide: mat(0xffffff, { roughness: 0.66, metalness: 0.12, map: ct.side, bumpMap: ct.bump, bumpScale: 1.6 }),
    boxTop: mat(0xffffff, { roughness: 0.75, metalness: 0.12, map: ct.top }),
    boxEnd: mat(0xffffff, { roughness: 0.66, metalness: 0.12, map: ct.end, bumpMap: ct.endBump, bumpScale: 1.2 }),
  }
  return M
}
const CONTAINER_COLORS = [0xa83324, 0xa83324, 0x2258a0, 0x2258a0, 0x2f8563, 0xd47a24, 0x7b828a, 0xcfcabb, 0x2f7699, 0x94382f, 0xb09a3a, 0x3b4a60, 0xe0e2e0, 0x1f6f78]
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

/** A deckhouse block whose sides show rows of framed windows, one row per deck. */
function windowBlock(width, height, depth, decks) {
  const { map, surface, emissive } = windowMaps()
  const side = (len) => {
    const across = Math.max(1, Math.round(len / 17)) // eight windows every 17 m or so
    const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1, map: map.clone(), roughnessMap: surface.clone(), emissiveMap: emissive.clone(), emissive: 0xffffff, emissiveIntensity: 0 })
    m.metalnessMap = m.roughnessMap
    m.map.repeat.set(across, decks)
    m.roughnessMap.repeat.set(across, decks)
    m.emissiveMap.repeat.set(across / 2, decks / 4)
    m.emissiveMap.offset.set((len * 0.37) % 1, 0) // a different run of lit windows on each wall
    for (const t of [m.map, m.roughnessMap, m.emissiveMap]) t.needsUpdate = true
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

/** Guard rails round a rectangle of deck: top rail, mid rail and stanchions, as line segments into `pts`. */
function railLoop(pts, x0, x1, z0, z1, y, h = 1.05) {
  const corners = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]
  for (let i = 0; i < 4; i++) {
    const [ax, az] = corners[i]
    const [bx, bz] = corners[(i + 1) % 4]
    pts.push(ax, y + h, az, bx, y + h, bz, ax, y + h * 0.5, az, bx, y + h * 0.5, bz)
    const n = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / 2.2))
    for (let k = 0; k < n; k++) {
      const px = ax + ((bx - ax) * k) / n
      const pz = az + ((bz - az) * k) / n
      pts.push(px, y, pz, px, y + h, pz)
    }
  }
}

/**
 * The hull: cross-sections from stern to bow, skinned and painted (see hullTexture). The deck
 * tapers to a point at the bow and rounds in at the stern; the waterline is finer than the deck
 * at both ends, so the bow flares and the stern tucks under; the stem rakes forward and the
 * transom leans aft. The deck rises towards the bow (sheer), with a raised forecastle (`fc`
 * metres) on ships that have one.
 * Returns { hull, deck, railPts, widthAt(t), deckAt(t), sideAt(t, s), sternRake } with t = 0 at
 * the stern, 1 at the bow, and s = 0 at the waterline, 1 at the top of the side.
 */
function buildHull(L, B, freeboard, draft, color, { bow = 0.2, stern = 0.1, sheer = 0.18, transom = 0.78, fine = 1.5, fc = 0, rake = 0.45 } = {}) {
  const stations = 76
  const widthAt = (t) => {
    if (t > 1 - bow) {
      const u = Math.min(1, (t - (1 - bow)) / bow)
      return (B / 2) * Math.max(0.012, Math.pow(Math.max(0, 1 - Math.pow(u, fine)), 0.85))
    }
    if (t < stern) {
      const u = 1 - t / stern
      return (B / 2) * (1 - (1 - transom) * u * u)
    }
    return B / 2
  }
  // The waterline: sharper at the bow (flare above it), tucked in under the stern.
  const waterAt = (t) => {
    if (t > 1 - bow * 1.25) {
      const u = Math.min(1, (t - (1 - bow * 1.25)) / (bow * 1.2))
      return Math.min(widthAt(t), (B / 2) * Math.max(0.006, Math.pow(Math.max(0, 1 - Math.pow(u, fine * 0.8)), 1.25)))
    }
    if (t < stern * 1.6) {
      const u = 1 - t / (stern * 1.6)
      return widthAt(t) * (1 - 0.3 * u * u)
    }
    return B / 2
  }
  const deckAt = (t) => {
    const u = Math.max(0, (t - (1 - bow * 1.6)) / (bow * 1.6))
    const a = Math.max(0, (0.08 - t) / 0.08)
    return freeboard * (1 + sheer * u * u + sheer * 0.25 * a * a) + fc * smooth(0.862, 0.886, t)
  }
  const topMax = Math.max(deckAt(1), deckAt(0))
  const rakeLen = rake * deckAt(1)
  const sternRake = 0.2 * deckAt(0)
  /** How far aft (+) a point at height fraction s sits from its station: the rake of stem and transom. */
  const shiftAt = (t, s) => (rakeLen * smooth(1 - bow * 1.3, 1, t) - sternRake * (1 - smooth(0, stern, t))) * (1 - s)
  const sideAt = (t, s) => {
    const ww = waterAt(t)
    return ww + (widthAt(t) - ww) * Math.pow(s, t > 0.5 ? 1.5 : 0.7)
  }
  const UNDER = 5
  const ABOVE = 8
  const per = UNDER + ABOVE
  // Section from the keel up: [half-width, height, texture v, shift aft].
  const section = (t) => {
    const ww = waterAt(t)
    const d = deckAt(t)
    const bowU = clamp01((t - (1 - bow)) / bow)
    const sternU = clamp01(1 - t / (stern * 1.6))
    const keel = -draft + Math.pow(bowU, 3) * draft * 0.5 + sternU * sternU * draft * 0.85
    const e = 0.4 + 0.6 * Math.max(bowU, sternU) // a square bilge amidships, a V at the ends
    const out = []
    for (let i = 0; i < UNDER; i++) {
      const a = (i / (UNDER - 1)) * (Math.PI / 2)
      const down = i === UNDER - 1 ? 0 : Math.pow(Math.cos(a), e)
      out.push([ww * Math.pow(Math.sin(a), e), keel * down, 0.25 * (1 - down), shiftAt(t, 0)])
    }
    for (let j = 1; j <= ABOVE; j++) {
      const s = j / ABOVE
      out.push([sideAt(t, s), d * s, 0.25 + (0.75 * d * s) / topMax, shiftAt(t, s)])
    }
    return out
  }
  const positions = []
  const uvs = []
  const index = []
  for (let s = 0; s <= stations; s++) {
    const t = s / stations
    const z = L / 2 - t * L
    const sec = section(t)
    for (const side of [1, -1]) {
      for (const [x, y, v, dz] of sec) {
        positions.push(x * side, y, z + dz)
        uvs.push(t, v)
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
  // Transom (the flat of the stern): a strip between the two sides of the first station.
  const base = positions.length / 3
  const sec0 = section(0)
  for (const side of [1, -1]) {
    for (const [x, y, v, dz] of sec0) {
      positions.push(x * side, y, L / 2 + dz)
      uvs.push(0.012 + (x * side) / (L * 2), v)
    }
  }
  for (let k = 0; k < per - 1; k++) {
    index.push(base + k, base + k + 1, base + per + k)
    index.push(base + k + 1, base + per + k + 1, base + per + k)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  const hull = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ map: hullTexture(color), roughness: 0.5, metalness: 0.2, side: THREE.DoubleSide }))
  hull.userData.sharedMap = true

  // Deck: a strip between the two deck edges, a touch below the hull's top so the sides read as bulwarks.
  const drop = Math.min(0.9, freeboard * 0.12)
  const dp = []
  const du = []
  const di = []
  for (let s = 0; s <= stations; s++) {
    const t = s / stations
    const z = L / 2 - t * L
    const w = widthAt(t) * 0.985
    const y = deckAt(t) - drop
    dp.push(w, y, z, -w, y, z)
    du.push(w / 9, z / 9, -w / 9, z / 9)
    if (s < stations) {
      const a = s * 2
      di.push(a, a + 2, a + 1, a + 1, a + 2, a + 3) // wound to face up: seen from above, the deck must hide the inside of the hull
    }
  }
  const dg = new THREE.BufferGeometry()
  dg.setAttribute('position', new THREE.Float32BufferAttribute(dp, 3))
  dg.setAttribute('uv', new THREE.Float32BufferAttribute(du, 2))
  dg.setIndex(di)
  dg.computeVertexNormals()
  const deck = new THREE.Mesh(dg, M.deckGrey)

  // Guard rails round the deck edge: a top rail, a mid rail and stanchions.
  const rp = []
  const railH = Math.min(1.15, 0.5 + L * 0.006)
  const steps = Math.max(24, Math.min(160, Math.round(L / 2.4)))
  const edge = (t, side, h) => [widthAt(t) * 0.975 * side, deckAt(t) + h, L / 2 - t * L]
  for (const side of [1, -1]) {
    for (let i = 0; i < steps; i++) {
      const t0 = 0.004 + (i / steps) * 0.99
      const t1 = 0.004 + ((i + 1) / steps) * 0.99
      rp.push(...edge(t0, side, railH), ...edge(t1, side, railH))
      rp.push(...edge(t0, side, railH * 0.5), ...edge(t1, side, railH * 0.5))
      rp.push(...edge(t0, side, 0), ...edge(t0, side, railH))
    }
  }
  // Across the stern.
  rp.push(...edge(0.004, 1, railH), ...edge(0.004, -1, railH), ...edge(0.004, 1, railH * 0.5), ...edge(0.004, -1, railH * 0.5))
  return { hull, deck, railPts: rp, widthAt, deckAt, sideAt, shiftAt, sternRake, drop }
}

/** The ship's name as paint on the hull: white (or dark, on a light hull) letters on a see-through plate. */
function namePlate(text, hullColor, height) {
  const c = document.createElement('canvas')
  c.width = 1024
  c.height = 128
  const g = c.getContext('2d')
  g.font = '700 92px "Saira", "Arial Narrow", Arial, sans-serif'
  const w = Math.min(1000, g.measureText(text).width)
  const light = new THREE.Color(hullColor).getHSL({}).l > 0.6
  g.fillStyle = light ? '#1b2530' : '#f3f5f4'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(text, 512, 68, 1000)
  const texture = new THREE.CanvasTexture(c)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = 4
  const width = (height * w) / 92
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry((width * 1024) / w, (height * 128) / 92),
    new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
  )
  mesh.userData.namePlate = true
  return mesh
}

/** A funnel with a coloured band; returns its top (where the smoke comes out), in model coordinates. */
function addFunnel(g, x, y, z, r, h, material = M.funnelBlue) {
  const f = add(g, cyl(r * 0.82, r, h, 18), material, x, y + h / 2, z)
  f.scale.z = 1.55
  add(g, cyl(r * 0.84, r * 0.86, h * 0.13, 18), M.white, x, y + h * 0.68, z).scale.z = 1.55 // the company band
  add(g, cyl(r * 0.85, r * 0.83, h * 0.14, 18), M.black, x, y + h * 0.93, z).scale.z = 1.55
  for (const dz of [-0.45, 0.35]) add(g, cyl(r * 0.2, r * 0.2, h * 0.16, 8), M.dark, x, y + h * 1.06, z + dz * r)
  return new THREE.Vector3(x, y + h * 1.14, z)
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

/**
 * The accommodation block: a deck of cabins per level, each with its walkway and guard rail
 * standing proud of the wall, then the wheelhouse with its band of glass, wings out to the ship's
 * sides, and the compass deck above with its domes and aerials. Returns the helmsman's eye position.
 */
function addBridge(g, c, z, deckY, width, decks, depth, beam = width) {
  const H = 2.9
  const h = decks * H
  const house = windowBlock(width, h, depth, decks)
  house.position.set(0, deckY + h / 2, z)
  g.add(house)
  for (let d = 1; d <= decks; d++) {
    const y = deckY + d * H
    const out = d === decks ? 0.35 : 1.0
    add(g, box(width + out * 2, 0.18, depth + out * 2), M.offWhite, 0, y, z)
    if (d < decks) railLoop(c.rails, -width / 2 - out, width / 2 + out, z - depth / 2 - out, z + depth / 2 + out, y + 0.09)
  }
  // An outside stair zig-zagging up the after end.
  for (let d = 0; d < decks - 1; d++) {
    const side = d % 2 ? 1 : -1
    const stair = add(g, box(H * 1.5, 0.12, 0.85), M.steel, side * width * 0.22, deckY + (d + 0.5) * H, z + depth / 2 + 0.6)
    stair.rotation.z = side * 0.72
  }
  const top = deckY + h
  const wz = z - depth * 0.14
  const wd = depth * 0.64
  add(g, box(width, H, wd), M.white, 0, top + H / 2, wz)
  add(g, box(width * 1.012, 1.2, wd * 1.02), M.glass, 0, top + 1.85, wz)
  // Window mullions across the front of the wheelhouse.
  const panes = Math.max(5, Math.round(width / 1.6))
  for (let i = 0; i <= panes; i++) add(g, box(0.12, 1.2, 0.1), M.white, (i / panes - 0.5) * width, top + 1.85, wz - wd * 0.51 - 0.03)
  // Bridge wings out to the full beam, with their own windscreens.
  const wing = beam * 1.06
  add(g, box(wing, 0.22, wd * 0.5), M.offWhite, 0, top + 0.11, wz - wd * 0.2)
  for (const s of [1, -1]) {
    add(g, box(0.2, 1.2, wd * 0.5), M.white, (s * wing) / 2, top + 0.8, wz - wd * 0.2)
    add(g, box((wing - width) / 2, 1.2, 0.16), M.white, s * (width / 2 + (wing - width) / 4), top + 0.8, wz - wd * 0.45)
    add(g, box((wing - width) / 2, 1.2, 0.16), M.white, s * (width / 2 + (wing - width) / 4), top + 0.8, wz + wd * 0.05)
  }
  // Compass deck: its roof overhangs, with a rail, satellite domes and whip aerials.
  const roof = top + H
  add(g, box(width * 1.06, 0.22, wd * 1.1), M.offWhite, 0, roof + 0.11, wz)
  railLoop(c.rails, -width * 0.5, width * 0.5, wz - wd * 0.5, wz + wd * 0.5, roof + 0.22)
  for (const s of [1, -1]) {
    add(g, cyl(0.3, 0.4, 0.9, 10), M.offWhite, s * width * 0.3, roof + 0.65, wz + wd * 0.18)
    add(g, new THREE.SphereGeometry(0.85, 14, 10), M.white, s * width * 0.3, roof + 1.7, wz + wd * 0.18)
    add(g, cyl(0.035, 0.05, 6, 5), M.dark, s * width * 0.42, roof + 3.1, wz - wd * 0.3)
  }
  return { top: roof + 0.22, eye: new THREE.Vector3(0, top + 1.95, wz - wd * 0.52 - 0.35), windows: house.userData.windowMaterials }
}

/**
 * A small deckhouse or wheelhouse: walls, a band of windows divided by mullions, and a roof that
 * overhangs. `glass` is the share of the wall height that is window. Base at y.
 */
function addCabin(g, c, width, height, depth, y, z, { body = M.white, roof = M.offWhite, glass = 0.4, rail = false } = {}) {
  add(g, box(width, height, depth), body, 0, y + height / 2, z)
  const gh = height * glass
  const gy = y + height * 0.66
  add(g, box(width * 1.012, gh, depth * 1.012), M.glass, 0, gy, z)
  const post = Math.max(0.06, width * 0.022)
  const frame = (x, dz) => add(g, box(post, gh, post), body, x, gy, z + dz)
  const nx = Math.max(2, Math.round(width / 1.1))
  const nz = Math.max(2, Math.round(depth / 1.3))
  for (let i = 0; i <= nx; i++) for (const s of [1, -1]) frame((i / nx - 0.5) * width * 1.014, (s * depth * 1.014) / 2)
  for (let i = 1; i < nz; i++) for (const s of [1, -1]) frame((s * width * 1.014) / 2, (i / nz - 0.5) * depth * 1.014)
  const over = Math.min(0.5, width * 0.07)
  add(g, box(width + over * 2, Math.max(0.08, height * 0.05), depth + over * 2), roof, 0, y + height, z)
  if (rail) railLoop(c.rails, -width / 2 - over, width / 2 + over, z - depth / 2 - over, z + depth / 2 + over, y + height + 0.05, Math.min(1.05, height * 0.4))
}

/** Walkway slabs and rails round each deck of a long deckhouse (passenger ships, ferries). */
function addDeckEdges(g, c, width, depth, y0, decks, z, H = 2.8, out = 0.9) {
  for (let d = 1; d <= decks; d++) {
    add(g, box(width + out * 2, 0.16, depth + out * 2), M.offWhite, 0, y0 + d * H, z)
    railLoop(c.rails, -width / 2 - out, width / 2 + out, z - depth / 2 - out, z + depth / 2 + out, y0 + d * H + 0.08)
  }
}

/** Bays of containers on their hatch covers, with lashing bridges between the bays. Two instanced meshes: 40 ft and 20 ft boxes. */
function addContainers(g, c, from, to) {
  const { L, widthAt, deckAt, drop, r } = c
  const len = 12.19
  const short = 6.04
  const wid = 2.44
  const hgt = 2.59
  const pitch = len + 1.5
  const bays = Math.floor((to - from) / pitch)
  const start = to - bays * pitch // the bays end hard against the deckhouse
  const forty = []
  const twenty = []
  for (let b = 0; b < bays; b++) {
    const z = start + (b + 0.5) * pitch
    const t = 0.5 - z / L
    const half = Math.min(widthAt(t - 6.2 / L), widthAt(t + 6.2 / L)) * 0.95
    const across = Math.max(1, Math.floor((half * 2) / (wid + 0.08)))
    const y0 = deckAt(t) - drop
    add(g, box(across * (wid + 0.08) + 0.5, 1.2, len + 0.7), M.hatch, 0, y0 + 0.6, z)
    if (b < bays - 1) {
      // Lashing bridge: a frame across the ship in the gap abaft this bay.
      const zb = z + pitch / 2
      const bh = hgt * 2 + 1.2
      for (const s of [1, -1, 0.33, -0.33]) add(g, box(0.3, bh, 0.45), M.steel, s * half, y0 + bh / 2, zb)
      for (const k of [0.5, 1]) add(g, box(half * 2, 0.22, 0.9), M.steel, 0, y0 + bh * k, zb)
    }
    if (r() < 0.06) continue // an empty bay
    const high = 2 + Math.floor(r() * 4)
    const pairs = r() < 0.3
    for (let a = 0; a < across; a++) {
      const tiers = Math.max(1, high - (r() < 0.25 ? 1 : 0))
      const x = (a - (across - 1) / 2) * (wid + 0.08)
      for (let k = 0; k < tiers; k++) {
        const y = y0 + 1.2 + hgt / 2 + k * hgt
        const colour = () => CONTAINER_COLORS[Math.floor(r() * CONTAINER_COLORS.length)]
        if (pairs) twenty.push([x, y, z - short / 2 - 0.05, colour()], [x, y, z + short / 2 + 0.05, colour()])
        else forty.push([x, y, z, colour()])
      }
    }
  }
  const stack = (list, geometry) => {
    if (!list.length) return
    const inst = new THREE.InstancedMesh(geometry, [M.boxSide, M.boxSide, M.boxTop, M.boxTop, M.boxEnd, M.boxEnd], list.length)
    const m4 = new THREE.Matrix4()
    const col = new THREE.Color()
    list.forEach(([x, y, z, hex], i) => {
      inst.setMatrixAt(i, m4.makeTranslation(x, y, z))
      inst.setColorAt(i, col.setHex(hex))
    })
    inst.instanceMatrix.needsUpdate = true
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true
    g.add(inst)
  }
  stack(forty, box(wid, hgt * 0.985, len))
  // A 20-footer shows half the length of the same paint: half the corrugations, half the lettering.
  const half = box(wid, hgt * 0.985, short)
  const uv = half.attributes.uv
  for (let i = 0; i < 8; i++) uv.setX(i, uv.getX(i) * 0.5)
  for (let i = 8; i < 16; i++) uv.setY(i, uv.getY(i) * 0.5)
  stack(twenty, half)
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
    const bridge = addBridge(g, c, bz, deckAt(0.14) - c.drop, B * 0.8, L > 150 ? 8 : 6, L * 0.07, B)
    c.eye = bridge.eye
    c.windows.push(...bridge.windows)
    c.funnelTop = addFunnel(g, 0, deckAt(0.08), bz + L * 0.07, B * 0.085, B * 0.55, r() > 0.5 ? M.funnelBlue : M.funnelRed)
    c.radar = addMast(g, 0, bridge.top, bz - L * 0.01, 9, { radar: true })
    addMast(g, 0, deckAt(0.97), -L * 0.455, 11)
    addDeckGear(g, c)
    if (L > 150 || r() > 0.5) {
      addContainers(g, c, -L * 0.352, bz - L * 0.045)
    } else {
      // Bulk carrier / general cargo: hatch covers and deck cranes.
      const holds = Math.max(3, Math.round(L / 32))
      const from = -L * 0.35
      const span = bz - L * 0.07 - from
      for (let h = 0; h < holds; h++) {
        const z = from + ((h + 0.5) * span) / holds
        const t = 0.5 - z / L
        add(g, box(widthAt(t) * 1.25, 1.5, (span / holds) * 0.72), M.hatch, 0, deckAt(t) + 0.75, z)
        if (h < holds - 1 && L > 90) addCrane(g, 0, deckAt(t), z + span / holds / 2, 15, (span / holds) * 0.42, h % 2 ? 1 : -1)
      }
    }
  },

  tanker(g, c) {
    const { L, B, deckAt, r } = c
    c.deck.material = r() > 0.5 ? M.deckRed : M.deckGreen
    const bz = L * 0.38
    const bridge = addBridge(g, c, bz, deckAt(0.12) - c.drop, B * 0.72, 5, L * 0.055, B)
    c.eye = bridge.eye
    c.windows.push(...bridge.windows)
    c.funnelTop = addFunnel(g, 0, deckAt(0.07), bz + L * 0.055, B * 0.075, B * 0.5, M.funnelRed)
    c.radar = addMast(g, 0, bridge.top, bz, 8, { radar: true })
    addMast(g, 0, deckAt(0.97), -L * 0.45, 9)
    addDeckGear(g, c)
    const y = deckAt(0.5)
    // Cargo lines along the centre, the catwalk above them, and the manifold amidships.
    for (const x of [-1.1, 0, 1.1]) add(g, cyl(0.42, 0.42, L * 0.66, 8), M.steel, x * B * 0.045, y + 1.3, -L * 0.02, { rx: Math.PI / 2 })
    add(g, box(1.6, 0.25, L * 0.68), M.deckGrey, B * 0.16, y + 2.6, -L * 0.01)
    railLoop(c.rails, B * 0.16 - 0.8, B * 0.16 + 0.8, -L * 0.35, L * 0.33, y + 2.72)
    for (let i = 0; i < 9; i++) add(g, box(0.25, 2.6, 0.25), M.deckGrey, B * 0.16, y + 1.3, -L * 0.345 + i * L * 0.083)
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
    const house = windowBlock(B * 0.94, decks * 2.8, len, decks)
    house.position.set(0, y + (decks * 2.8) / 2, z)
    g.add(house)
    c.windows.push(...house.userData.windowMaterials)
    addDeckEdges(g, c, B * 0.94, len, y, decks, z, 2.8, 0.5)
    // Upper decks step in, forward and aft.
    const upper = windowBlock(B * 0.8, 2 * 2.8, len * 0.78, 2)
    upper.position.set(0, y + decks * 2.8 + 2.8, z + len * 0.03)
    g.add(upper)
    c.windows.push(...upper.userData.windowMaterials)
    addDeckEdges(g, c, B * 0.8, len * 0.78, y + decks * 2.8, 2, z + len * 0.03, 2.8, 0.7)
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
    addCabin(g, c, B * 0.62, 2.5, L * 0.2, y, wz, { glass: 0.26, rail: true })
    addCabin(g, c, B * 0.5, 2.2, L * 0.13, y + 2.5, wz - L * 0.02)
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
    addCabin(g, c, B * 0.66, 2.6, L * 0.3, y, wz, { glass: 0.24, rail: true })
    addCabin(g, c, B * 0.56, 2.5, L * 0.2, y + 2.6, wz - L * 0.02, { roof: M.orange, glass: 0.44 })
    c.eye = new THREE.Vector3(0, y + 4.3, wz - L * 0.1)
    c.funnelTop = addFunnel(g, B * 0.2, y + 2.6, wz + L * 0.2, 0.42, 3.4, M.black)
    addFunnel(g, -B * 0.2, y + 2.6, wz + L * 0.2, 0.42, 3.4, M.black)
    c.radar = addMast(g, 0, y + 5.1, wz, L * 0.2, { radar: true })
    // Towing winch aft and rubber fenders round the bow.
    add(g, cyl(0.85, 0.85, B * 0.36, 14), M.steel, 0, y + 0.95, L * 0.2, { rz: Math.PI / 2 })
    add(g, box(0.5, 1.5, 0.5), M.dark, 0, y + 0.75, L * 0.34)
    for (let i = 0; i < 7; i++) {
      const t = 0.72 + i * 0.04
      const w = c.sideAt(t, 0.55)
      for (const s of [1, -1]) add(g, new THREE.TorusGeometry(0.55, 0.24, 6, 10), M.black, s * (w + 0.15), c.deckAt(t) * 0.55, L / 2 - t * L + c.shiftAt(t, 0.55), { ry: Math.PI / 2 })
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
    addCabin(g, c, B * 0.7, 1.9, L * 0.46, y, L * 0.02, { glass: 0.38 })
    addCabin(g, c, B * 0.54, 1.6, L * 0.24, y + 1.9, -L * 0.02, { glass: 0.44 })
    c.eye = new THREE.Vector3(0, y + 2.9, -L * 0.12)
    c.radar = addMast(g, 0, y + 3.5, L * 0.03, L * 0.13, { radar: true })
  },

  fast(g, c) {
    const { L, B, deckAt } = c
    const y = deckAt(0.5)
    const house = windowBlock(B * 0.9, 5.6, L * 0.62, 2)
    house.position.set(0, y + 2.8, L * 0.04)
    g.add(house)
    c.windows.push(...house.userData.windowMaterials)
    addCabin(g, c, B * 0.6, 2.2, L * 0.14, y + 5.6, -L * 0.2, { glass: 0.44 })
    c.eye = new THREE.Vector3(0, y + 7.0, -L * 0.26)
    c.radar = addMast(g, 0, y + 7.8, -L * 0.14, 5, { radar: true })
    c.funnelTop = addFunnel(g, 0, y + 5.6, L * 0.28, 0.6, 2.4, M.funnelBlue)
  },

  patrol(g, c) {
    const { L, B, deckAt } = c
    const y = deckAt(0.5)
    const grey = M.steel
    add(g, box(B * 0.78, 3.2, L * 0.36), grey, 0, y + 1.6, L * 0.0)
    addCabin(g, c, B * 0.62, 3.0, L * 0.18, y + 3.2, -L * 0.08, { body: grey, roof: grey, glass: 0.34 })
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
    const bridge = addBridge(g, c, bz, deckAt(0.2) - c.drop, B * 0.78, 3, L * 0.12, B)
    c.eye = bridge.eye
    c.windows.push(...bridge.windows)
    c.funnelTop = addFunnel(g, 0, deckAt(0.12), bz + L * 0.1, B * 0.09, B * 0.5)
    c.radar = addMast(g, 0, bridge.top, bz, 6, { radar: true })
    addDeckGear(g, c, { lifeboat: L > 60 })
    add(g, box(B * 0.6, 1.2, L * 0.34), M.hatch, 0, deckAt(0.6) + 0.6, -L * 0.12)
    if (L > 45) addCrane(g, 0, deckAt(0.75), -L * 0.32, Math.min(12, L * 0.16), L * 0.14, 1)
  },
}

const HULL_SHAPE = {
  cargo: { freeboard: (L) => 5 + L * 0.022, draft: (L) => 3 + L * 0.03, o: { bow: 0.17, stern: 0.08 }, fc: (L) => (L > 80 ? 2.7 : 0) },
  tanker: { freeboard: (L) => 3.2 + L * 0.012, draft: (L) => 4 + L * 0.036, o: { bow: 0.13, stern: 0.08, fine: 2.0, sheer: 0.3 }, fc: () => 2.5 },
  passenger: { freeboard: (L) => 4 + L * 0.03, draft: (L) => 2.5 + L * 0.02, o: { bow: 0.24, stern: 0.1, fine: 1.3 } },
  fishing: { freeboard: (L) => 1.2 + L * 0.04, draft: (L) => 1 + L * 0.06, o: { bow: 0.3, stern: 0.14, sheer: 0.55 } },
  tug: { freeboard: (L) => 1.2 + L * 0.03, draft: (L) => 1.5 + L * 0.07, o: { bow: 0.3, stern: 0.2, sheer: 0.45, fine: 2.2, transom: 0.7 } },
  sailing: { freeboard: (L) => 0.6 + L * 0.045, draft: (L) => 0.5 + L * 0.06, o: { bow: 0.42, stern: 0.2, fine: 1.2, transom: 0.55, sheer: 0.2 } },
  yacht: { freeboard: (L) => 0.9 + L * 0.045, draft: (L) => 0.5 + L * 0.04, o: { bow: 0.38, stern: 0.1, fine: 1.2 } },
  fast: { freeboard: (L) => 1.5 + L * 0.04, draft: (L) => 0.8 + L * 0.03, o: { bow: 0.32, stern: 0.06, fine: 1.3 } },
  patrol: { freeboard: (L) => 2 + L * 0.03, draft: (L) => 1.5 + L * 0.03, o: { bow: 0.34, stern: 0.08, fine: 1.2, sheer: 0.3 } },
  generic: { freeboard: (L) => 2 + L * 0.03, draft: (L) => 1.5 + L * 0.04, o: { bow: 0.22, stern: 0.1 }, fc: (L) => (L > 50 ? 2 : 0) },
}

/**
 * Builds a ship. { type: AIS type label, length, beam (metres, 0/undefined = unknown), mmsi, name }.
 * `detail: false` skips shadows (ships in the distance).
 */
export function buildShip({ type, length, beam, mmsi = 1, name = '', detail = true }) {
  materials()
  const kind = shipKind(type)
  const { length: L, beam: B } = shipSize(kind, length, beam)
  const r = rng(mmsi)
  const shape = HULL_SHAPE[kind]
  const palette = HULL_COLORS[kind]
  const hullColor = palette[Math.floor(r() * palette.length)]
  const fc = shape.fc?.(L) ?? 0
  const { hull, deck, railPts, widthAt, deckAt, sideAt, shiftAt, sternRake, drop } = buildHull(L, B, shape.freeboard(L), shape.draft(L), hullColor, { ...shape.o, fc })
  const g = new THREE.Group()
  g.add(hull, deck)
  const c = { L, B, r, deck, drop, widthAt, deckAt, sideAt, shiftAt, rails: railPts, windows: [], eye: null, funnelTop: null, radar: null, sails: null }
  KINDS[kind](g, c)
  // The break of the forecastle: the bulkhead between the main deck and the raised deck forward.
  if (fc) add(g, box(widthAt(0.872) * 1.95, fc + 0.2, 0.4), M.offWhite, 0, deckAt(0.85) - drop + fc / 2, L / 2 - 0.872 * L)

  const rg = new THREE.BufferGeometry()
  rg.setAttribute('position', new THREE.Float32BufferAttribute(railPts, 3))
  const rails = new THREE.LineSegments(rg, new THREE.LineBasicMaterial({ color: 0xdfe4e6, transparent: true, opacity: 0.8 }))
  g.add(rails)

  // Anchors in their hawse pipes, either side of the bow.
  if (L > 30) {
    for (const s of [1, -1]) {
      const a = add(g, box(0.5, L * 0.012 + 1, L * 0.008 + 0.8), M.dark, s * (sideAt(0.92, 0.6) + 0.1), deckAt(0.92) * 0.6, L / 2 - 0.92 * L + shiftAt(0.92, 0.6))
      a.rotation.z = s * -0.12
    }
  }
  // The name, painted on both bows and across the stern (as the law of the sea has it).
  const label = /^MMSI \d+$/i.test(String(name || '').trim()) ? '' : String(name || '').trim().toUpperCase().slice(0, 24)
  if (label && detail) {
    const fb = shape.freeboard(L)
    const tall = Math.min(fb * 0.2, Math.max(0.45, L * 0.009))
    const t = Math.min(0.84, 1 - (shape.o.bow ?? 0.2) - 0.06) // on the flat of the side, just abaft the flare
    const dz = 0.01
    const slope = (sideAt(t + dz, 0.8) - sideAt(t - dz, 0.8)) / (2 * dz * L) // how fast the side closes towards the bow
    for (const s of [1, -1]) {
      const plate = namePlate(label, hullColor, tall)
      plate.position.set(s * (sideAt(t, 0.8) + 0.14), deckAt(t) * 0.8, L / 2 - t * L + shiftAt(t, 0.8))
      plate.rotation.y = s * (Math.PI / 2 - Math.atan(slope)) // the side closes towards the bow, so the plate turns to face forward a little
      g.add(plate)
    }
    const aft = namePlate(label, hullColor, tall * 0.85)
    aft.position.set(0, deckAt(0) * 0.74, L / 2 - sternRake * 0.26 + 0.12)
    aft.rotation.x = Math.atan(sternRake / deckAt(0))
    g.add(aft)
  }

  // Navigation lights: red to port, green to starboard, white at the masthead and the stern.
  const top = new THREE.Box3().setFromObject(g).max.y
  const lights = [
    [-widthAt(0.45) - 0.2, deckAt(0.45) + 1.5, L * 0.05, 0xff2b2b],
    [widthAt(0.45) + 0.2, deckAt(0.45) + 1.5, L * 0.05, 0x2bff62],
    [0, top + 0.4, c.eye ? c.eye.z : 0, 0xffffff],
    [0, deckAt(0.02) + 1.2, L * 0.49, 0xffffff],
  ]
  g.traverse((o) => {
    if (o.isMesh && !o.userData.namePlate) {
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
    rails: rails.material,
    lights,
  }
  return g
}

/** Frees a ship model's own geometry and window textures (shared materials are kept). */
export function disposeShip(group) {
  const shared = new Set(Object.values(M ?? {}))
  group.traverse((o) => {
    if (!o.isMesh && !o.isLineSegments) return
    o.geometry.dispose()
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (shared.has(m)) continue
      if (!o.userData.sharedMap) m.map?.dispose()
      m.roughnessMap?.dispose()
      m.emissiveMap?.dispose()
      m.dispose()
    }
  })
}
