import * as THREE from 'three'
import { bearingOf } from './geo'


/**
 * The ruler of the 3D view: click two points (the sea, the land, or a ship) and the exact
 * distance and bearing between them are drawn as a graduated line with a label. An end put on a
 * ship stays on that ship, so the reading keeps changing as the ships move.
 */

export const METRES_PER_NM = 1852

/** "842 m", "1.24 km" and the same in nautical miles: { metric, nautical }. */
export function formatDistance(m) {
  const metric = m < 1000 ? `${Math.round(m)} m` : m < 100_000 ? `${(m / 1000).toFixed(2)} km` : `${(m / 1000).toFixed(1)} km`
  const nm = m / METRES_PER_NM
  return { metric, nautical: `${nm < 10 ? nm.toFixed(2) : nm.toFixed(1)} nm` }
}

/** A round step (1, 2 or 5 times a power of ten) that puts 5 to 12 marks on a ruler `length` long. */
export function tickStep(length) {
  if (!(length > 0)) return 1
  const rough = length / 8
  const power = 10 ** Math.floor(Math.log10(rough))
  const n = rough / power
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * power
}

const COLOUR = 0xffd24a
const EDGE = 0x0b1a26 // dark edge round the line, so it reads on bright water and on dark land alike

let ringTexture = null
/** An end marker: a yellow ring with a dark edge and a white centre. */
function endTexture() {
  if (ringTexture) return ringTexture
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')
  g.beginPath()
  g.arc(32, 32, 24, 0, Math.PI * 2)
  g.fillStyle = '#0b1a26'
  g.fill()
  g.beginPath()
  g.arc(32, 32, 19, 0, Math.PI * 2)
  g.fillStyle = '#ffd24a'
  g.fill()
  g.beginPath()
  g.arc(32, 32, 8, 0, Math.PI * 2)
  g.fillStyle = '#ffffff'
  g.fill()
  ringTexture = new THREE.CanvasTexture(c)
  ringTexture.colorSpace = THREE.SRGBColorSpace
  return ringTexture
}

/** The distance, as a small pill that sits on the middle of the ruler. */
function makePill(text) {
  const c = document.createElement('canvas')
  c.width = 384
  c.height = 96
  const g = c.getContext('2d')
  g.font = '600 46px "Saira", "IBM Plex Sans", system-ui, sans-serif'
  const w = Math.min(372, g.measureText(text).width + 52)
  g.beginPath()
  g.roundRect((384 - w) / 2, 12, w, 72, 36)
  g.fillStyle = 'rgba(8, 20, 32, 0.9)'
  g.fill()
  g.lineWidth = 3
  g.strokeStyle = '#ffd24a'
  g.stroke()
  g.fillStyle = '#ffffff'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(text, 192, 50, 330)
  const texture = new THREE.CanvasTexture(c)
  texture.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, sizeAttenuation: false, depthTest: false, depthWrite: false, transparent: true }))
  sprite.scale.set(0.168, 0.042, 1)
  sprite.center.set(0.5, -0.25) // just above the line
  return sprite
}
const MAX_TICKS = 64
// Half of one screen pixel as a fraction of the view's height (a 900-pixel-high view), times the distance.
const PIXEL = 2 / 900
const V1 = new THREE.Vector3()
const V2 = new THREE.Vector3()
const P1 = new THREE.Vector3()
const P2 = new THREE.Vector3()
const P3 = new THREE.Vector3()
const P4 = new THREE.Vector3()
const overlay = { depthTest: false, depthWrite: false, transparent: true }

export class Ruler {
  constructor(scene) {
    this.scene = scene
    this.group = new THREE.Group()
    this.group.name = 'ruler'
    this.group.renderOrder = 20
    scene.add(this.group)
    this.ends = [] // up to two of { x, y, z, vessel? }
    this.hover = null // where the second end would go, before it is clicked
    // The line and its marks are flat strips turned to face the camera, a steady few pixels wide
    // however far away they are (a plain 1-pixel line disappears against the sea).
    const strips = (count, color) => {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 12), 3))
      const index = []
      for (let i = 0; i < count; i++) index.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 1, i * 4 + 3, i * 4 + 2)
      g.setIndex(index)
      return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, ...overlay }))
    }
    // Each is drawn twice: a wider dark strip underneath, the yellow one on top.
    this.lineEdge = strips(1, EDGE)
    this.tickEdges = strips(MAX_TICKS, EDGE)
    this.line = strips(1, COLOUR)
    this.ticks = strips(MAX_TICKS, COLOUR)
    this.dots = [0, 1].map(() => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: endTexture(), sizeAttenuation: false, ...overlay }))
      s.scale.setScalar(0.02)
      return s
    })
    this.parts = [this.lineEdge, this.tickEdges, this.line, this.ticks, ...this.dots]
    this.parts.forEach((o, i) => {
      o.frustumCulled = false
      o.renderOrder = i < 2 ? 19 : i < 4 ? 20 : 21
      o.visible = false
      this.group.add(o)
    })
    this.label = null
    this.labelText = ''
    this.reading = null
  }

  /** Adds an end. A third click starts a new measurement from that point. */
  add(point) {
    if (this.ends.length >= 2) this.ends = []
    this.ends.push(point)
    this.hover = null
  }

  clear() {
    this.ends = []
    this.hover = null
    this.reading = null
  }

  /** Where an end is now (an end on a ship moves with it). */
  position(end) {
    if (end.vessel) return { x: end.vessel.pos.x, y: Math.max(2, end.vessel.model.userData.height * 0.35), z: end.vessel.pos.z }
    return end
  }

  /** One strip from p to q, `half` wide each side, facing the camera. */
  strip(attr, i, p, q, half, eye) {
    const dir = V1.subVectors(q, p)
    const side = V2.subVectors(eye, p).cross(dir)
    if (side.lengthSq() < 1e-9) side.set(0, 1, 0)
    side.normalize().multiplyScalar(half)
    attr.setXYZ(i * 4, p.x + side.x, p.y + side.y, p.z + side.z)
    attr.setXYZ(i * 4 + 1, p.x - side.x, p.y - side.y, p.z - side.z)
    attr.setXYZ(i * 4 + 2, q.x + side.x, q.y + side.y, q.z + side.z)
    attr.setXYZ(i * 4 + 3, q.x - side.x, q.y - side.y, q.z - side.z)
  }

  /** Call every frame: redraws the ruler and returns the reading, or null when there is none. */
  update(camera) {
    const a = this.ends[0] ? this.position(this.ends[0]) : null
    const b = this.ends[1] ? this.position(this.ends[1]) : this.hover
    this.dots[0].visible = Boolean(a)
    if (a) this.dots[0].position.set(a.x, a.y + 0.5, a.z)
    const drawn = Boolean(a && b)
    this.line.visible = this.ticks.visible = this.lineEdge.visible = this.tickEdges.visible = this.dots[1].visible = drawn
    if (this.label) this.label.visible = drawn
    if (!drawn) {
      this.reading = null
      return null
    }
    this.dots[1].position.set(b.x, b.y + 0.5, b.z)
    const eye = camera.position
    const A = P1.set(a.x, a.y + 0.5, a.z)
    const B = P2.set(b.x, b.y + 0.5, b.z)
    // About 3 pixels wide at each end, whatever the distance from the camera.
    const px = (p) => Math.max(0.05, p.distanceTo(eye) * PIXEL * Math.tan((camera.fov * Math.PI) / 360))
    const lineHalf = (px(A) + px(B)) * 0.6
    for (const [mesh, k] of [[this.line, 1], [this.lineEdge, 1.9]]) {
      this.strip(mesh.geometry.attributes.position, 0, A, B, lineHalf * k, eye)
      mesh.geometry.attributes.position.needsUpdate = true
    }
    // Still being placed: lighter, so it is plain that the second click has not been made.
    const fixed = this.ends.length === 2
    this.line.material.opacity = this.ticks.material.opacity = fixed ? 1 : 0.6
    this.lineEdge.material.opacity = this.tickEdges.material.opacity = fixed ? 0.85 : 0.35

    // Distance over the ground (heights do not count: this is a chart ruler, not a tape).
    const dx = b.x - a.x
    const dz = b.z - a.z
    const distance = Math.hypot(dx, dz)
    const bearing = bearingOf(dx, dz)

    // Graduations: a stroke across the line at every round step, longer at every fifth.
    const step = tickStep(distance)
    const t = this.ticks.geometry.attributes.position
    const te = this.tickEdges.geometry.attributes.position
    const nx = distance ? -dz / distance : 0
    const nz = distance ? dx / distance : 0
    let n = 0
    for (let d = step; d < distance && n < MAX_TICKS; d += step, n++) {
      const k = d / distance
      const x = a.x + dx * k
      const y = a.y + (b.y - a.y) * k + 0.5
      const z = a.z + dz * k
      const w = px(P3.set(x, y, z))
      const half = w * (Math.round(d / step) % 5 === 0 ? 10 : 5.5)
      this.strip(t, n, P3.set(x + nx * half, y, z + nz * half), P4.set(x - nx * half, y, z - nz * half), w * 0.9, eye)
      this.strip(te, n, P3.set(x + nx * (half + w), y, z + nz * (half + w)), P4.set(x - nx * (half + w), y, z - nz * (half + w)), w * 1.9, eye)
    }
    this.ticks.geometry.setDrawRange(0, n * 6)
    this.tickEdges.geometry.setDrawRange(0, n * 6)
    t.needsUpdate = true
    te.needsUpdate = true

    const title = formatDistance(distance).metric
    if (title !== this.labelText) {
      this.labelText = title
      if (this.label) {
        this.group.remove(this.label)
        this.label.material.map.dispose()
        this.label.material.dispose()
      }
      this.label = makePill(title)
      this.label.renderOrder = 22
      this.group.add(this.label)
    }
    this.label.position.set((a.x + b.x) / 2, (a.y + b.y) / 2 + 0.5, (a.z + b.z) / 2)
    this.reading = { distance, bearing, step, fixed, from: this.ends[0].name ?? null, to: this.ends[1]?.name ?? null }
    return this.reading
  }

  dispose() {
    this.scene.remove(this.group)
    for (const o of [this.line, this.ticks, this.lineEdge, this.tickEdges]) {
      o.geometry.dispose()
      o.material.dispose()
    }
    for (const d of this.dots) d.material.dispose()
    if (this.label) {
      this.label.material.map.dispose()
      this.label.material.dispose()
    }
  }
}
