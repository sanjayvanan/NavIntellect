import * as THREE from 'three'
import { Sky } from 'three/examples/jsm/objects/Sky.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import { KNOT_MS, bearingOf, headingVector, makeProjection, sunPosition } from './geo'
import { Terrain } from './terrain'
import { PortStructures } from './port'
import { Ruler } from './measure'
import { createWater, swellHeight } from './water'
import { buildShip, disposeShip, shipKind, shipSize } from './shipModels'
import { Gulls, Smoke, Wake, dotTexture, makeLabel, makeStars } from './effects'

/**
 * The 3D ship view's engine: sky, sea, real land, the ship and the ships around it, and a
 * game-style follow camera. Plain three.js, no React: Ship3DView owns one of these per open view,
 * feeds it live positions (setShip / setNearby) and gets HUD numbers back (onHud).
 */

export const CAMERA_MODES = ['chase', 'orbit', 'bridge', 'top']
export const TIME_MODES = ['live', 'day', 'sunset', 'night']

const NEARBY_RANGE_M = 25_000
const NEARBY_MAX = 40
/** A ship is moved along its course from its last report for at most this long. */
const MAX_COAST_S = 600
const DEG = Math.PI / 180

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
const lerpAngle = (a, b, k) => a + ((((b - a) % 360) + 540) % 360 - 180) * k

/** Lighting for a sun elevation (degrees): night, dusk, golden hour and day, blended. */
const LOOKS = [
  { at: -12, sun: 0x8fa8d8, sunI: 0.9, hemiSky: 0x3a4f78, hemiGround: 0x0a1018, hemiI: 0.75, fog: 0x0b1626, horizon: 0x243c60, zenith: 0x0a1424, deep: 0x04101e, shallow: 0x123448, exposure: 0.7, glint: 0.75, stars: 1 },
  { at: -2, sun: 0xff9a5c, sunI: 0.5, hemiSky: 0x5b6d92, hemiGround: 0x1a1a22, hemiI: 0.95, fog: 0x6d6a80, horizon: 0xd98f6a, zenith: 0x27395e, deep: 0x06182a, shallow: 0x215063, exposure: 0.62, glint: 0.7, stars: 0.25 },
  { at: 6, sun: 0xffb877, sunI: 2.2, hemiSky: 0x9fb4d6, hemiGround: 0x3a3a40, hemiI: 0.9, fog: 0xd8b9a0, horizon: 0xf0c9a2, zenith: 0x4f79b5, deep: 0x06263b, shallow: 0x1d6474, exposure: 0.56, glint: 1.1, stars: 0 },
  { at: 28, sun: 0xfff1d6, sunI: 3.6, hemiSky: 0xb4d0ff, hemiGround: 0x4a5f62, hemiI: 0.5, fog: 0xc3d8e8, horizon: 0xc2dcee, zenith: 0x2f6fbb, deep: 0x04263f, shallow: 0x177487, exposure: 0.5, glint: 1.05, stars: 0 },
]
const NUMERIC = ['sunI', 'hemiI', 'exposure', 'glint', 'stars']
const COLOURS = ['sun', 'hemiSky', 'hemiGround', 'fog', 'horizon', 'zenith', 'deep', 'shallow']

function lookFor(elevation) {
  let i = 0
  while (i < LOOKS.length - 2 && elevation > LOOKS[i + 1].at) i++
  const a = LOOKS[i]
  const b = LOOKS[i + 1]
  const k = smooth(a.at, b.at, elevation)
  const out = { daylight: smooth(-6, 10, elevation) }
  for (const key of NUMERIC) out[key] = a[key] + (b[key] - a[key]) * k
  for (const key of COLOURS) out[key] = new THREE.Color(a[key]).lerp(new THREE.Color(b[key]), k)
  return out
}

/** One ship in the scene: its model, where it is going, its wake, lights and (for others) a name tag. */
class Vessel {
  constructor(engine, data, { main }) {
    this.engine = engine
    this.main = main
    this.mmsi = data.mmsi
    this.pos = new THREE.Vector3()
    this.heading = 0
    this.modelKey = null
    this.root = new THREE.Group() // position and heading
    this.tilt = new THREE.Group() // pitch, roll and heave on the swell
    this.root.add(this.tilt)
    engine.scene.add(this.root)
    this.lightSprites = []
    this.first = true
    this.setData(data)
  }

  setData(d) {
    this.data = d
    const kind = shipKind(d.type)
    const size = shipSize(kind, d.length, d.beam)
    const key = `${kind}|${Math.round(size.length)}|${Math.round(size.beam)}|${this.main ? d.track_name?.trim() || '' : ''}`
    if (key !== this.modelKey) this.buildModel(d, key)
    const [x, z] = this.engine.projection.toScene(d.latitude, d.longitude)
    this.report = { x, z, at: Number(d.sensor_timestamp) || Date.now() }
    this.speed = Math.max(0, Math.min(60, Number(d.speed_over_ground) || 0)) * KNOT_MS
    this.course = Number(d.course_over_ground) || 0
    // AIS sends 511 for "no heading"; the API then gives the course. Stopped ships keep their heading.
    const hdg = Number(d.true_heading)
    this.targetHeading = Number.isFinite(hdg) && hdg >= 0 && hdg < 360 ? hdg : this.course
    if (this.first) {
      this.heading = this.targetHeading
      const t = this.target(Date.now())
      this.pos.set(t.x, 0, t.z)
      const [dx, dz] = headingVector(this.course)
      const stern = this.model.userData.length * 0.46
      const [hx, hz] = headingVector(this.heading)
      this.wake.seed(t.x - hx * stern, t.z - hz * stern, dx, dz, this.speed, this.engine.time)
      this.bowWake.seed(t.x + hx * stern, t.z + hz * stern, dx, dz, this.speed, this.engine.time)
      this.first = false
    }
    if (!this.main && this.labelText !== this.labelFor(d)) this.makeLabel(d)
  }

  labelFor(d) {
    return `${d.track_name?.trim() || `MMSI ${d.mmsi}`}|${Number(d.speed_over_ground || 0).toFixed(1)}`
  }

  makeLabel(d) {
    if (this.label) {
      this.root.remove(this.label)
      this.label.material.map.dispose()
      this.label.material.dispose()
    }
    this.labelText = this.labelFor(d)
    this.label = makeLabel(d.track_name?.trim() || `MMSI ${d.mmsi}`, `${d.type || 'Vessel'} · ${Number(d.speed_over_ground || 0).toFixed(1)} kn`)
    this.label.position.y = this.model.userData.height + 6
    this.label.visible = this.engine.showLabels
    this.root.add(this.label)
  }

  buildModel(d, key) {
    if (this.model) {
      this.tilt.remove(this.model)
      disposeShip(this.model)
      this.wake.dispose()
      this.bowWake.dispose()
      for (const s of this.lightSprites) s.material.dispose()
    }
    this.modelKey = key
    this.model = buildShip({ type: d.type, length: d.length, beam: d.beam, mmsi: d.mmsi, name: d.track_name, detail: this.main })
    this.tilt.add(this.model)
    const u = this.model.userData
    this.wake = new Wake(this.engine.scene, u.beam, u.length)
    this.bowWake = new Wake(this.engine.scene, u.beam, u.length, { bow: true })
    this.first = true
    this.lightSprites = u.lights.map(([x, y, z, colour]) => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: colour, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: false }))
      s.position.set(x, y, z)
      s.scale.setScalar(0.012)
      this.model.add(s)
      return s
    })
    if (this.label) this.label.position.y = u.height + 6
  }

  /** Where the ship should be now: its last report carried along its course. */
  target(nowMs) {
    const age = Math.min(MAX_COAST_S, Math.max(0, (nowMs - this.report.at) / 1000))
    const [dx, dz] = headingVector(this.course)
    const d = this.speed >= 0.25 ? this.speed * age : 0
    return { x: this.report.x + dx * d, z: this.report.z + dz * d }
  }

  update(dt, t, nowMs, look) {
    const u = this.model.userData
    const goal = this.target(nowMs)
    // Ease towards it: a new report that disagrees with the estimate is absorbed over a second or two.
    const k = 1 - Math.exp(-dt * 1.4)
    this.pos.x += (goal.x - this.pos.x) * k
    this.pos.z += (goal.z - this.pos.z) * k
    this.heading = lerpAngle(this.heading, this.targetHeading, 1 - Math.exp(-dt * 0.8))
    const [hx, hz] = headingVector(this.heading)
    this.root.position.set(this.pos.x, 0, this.pos.z)
    this.root.rotation.y = -this.heading * DEG

    // Ride the swell: small ships move a lot, big ones hardly at all.
    const chop = this.engine.chop
    const response = Math.min(1, Math.max(0.12, 45 / u.length))
    const half = u.length * 0.35
    const bow = swellHeight(this.pos.x + hx * half, this.pos.z + hz * half, t, chop)
    const stern = swellHeight(this.pos.x - hx * half, this.pos.z - hz * half, t, chop)
    const port = swellHeight(this.pos.x + hz * u.beam * 0.5, this.pos.z - hx * u.beam * 0.5, t, chop)
    const star = swellHeight(this.pos.x - hz * u.beam * 0.5, this.pos.z + hx * u.beam * 0.5, t, chop)
    // The sea is drawn flat, so a boat that rose and fell with the full swell would lift clear of it.
    this.tilt.position.y = ((bow + stern) / 2) * response * 0.22
    this.tilt.rotation.x = Math.atan2((bow - stern) * response, half * 2)
    this.tilt.rotation.z = Math.atan2((port - star) * response * 2.2, u.beam) + Math.sin(t * 0.5 + this.mmsi) * 0.012 * response
    if (u.radar) u.radar.rotation.y = t * 2.4
    if (u.sails) for (const s of u.sails) s.rotation.y = Math.sin(t * 0.7) * 0.02

    const strength = smooth(0.4, 6, this.speed)
    this.wake.update(this.pos.x - hx * u.length * 0.46, this.pos.z - hz * u.length * 0.46, t, strength, look.daylight, this.engine.scene.fog)
    this.bowWake.update(this.pos.x + hx * u.length * 0.47, this.pos.z + hz * u.length * 0.47, t, strength, look.daylight, this.engine.scene.fog, this.speed)

    // Lights and lit windows come on as it gets dark.
    const dark = 1 - look.daylight
    for (const s of this.lightSprites) s.material.opacity = dark
    for (const m of u.windows) m.emissiveIntensity = dark * 2.6
    u.rails.color.setHex(0xdfe4e6).multiplyScalar(0.12 + 0.88 * look.daylight) // rails are unlit lines: dim them by hand
  }

  dispose() {
    this.engine.scene.remove(this.root)
    disposeShip(this.model)
    this.wake.dispose()
    this.bowWake.dispose()
    for (const s of this.lightSprites) s.material.dispose()
    if (this.label) {
      this.label.material.map.dispose()
      this.label.material.dispose()
    }
  }
}

export class ShipScene {
  /**
   * canvas: the <canvas> to draw on. ship: the selected ship (map shape, plus optional length/beam).
   * onHud(numbers) about 5 times a second; onProgress({ loaded, total, land }) as land arrives;
   * onPick(mmsi) when another ship is clicked.
   */
  constructor(canvas, { ship, onHud, onProgress, onPick }) {
    this.onHud = onHud
    this.onPick = onPick
    this.canvas = canvas
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFShadowMap
    this.renderer.shadowMap.autoUpdate = false // once a frame, not once per render (see frame)
    // Nothing below the waterline is drawn: the sea is painted first and everything else on top.
    this.renderer.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0.35)]

    this.scene = new THREE.Scene()
    this.scene.fog = new THREE.FogExp2(0xbfd6e8, 0.000022)
    this.camera = new THREE.PerspectiveCamera(48, 1, 1.5, 220_000)
    this.camera.layers.enable(1) // layer 1: things that are not mirrored in the water (the sea itself, sky, wakes, labels)
    this.time = 0
    this.projection = makeProjection(ship.latitude, ship.longitude)
    this.chop = 1
    this.showLabels = true

    this.sky = new Sky()
    this.sky.scale.setScalar(100_000)
    this.sky.renderOrder = -2
    // Sunlit cloud is many times brighter than anything else in the picture; left alone, the glow
    // pass would smear it over the whole view. The sky stops just under the level that glows.
    this.sky.material.fragmentShader = this.sky.material.fragmentShader.replace('gl_FragColor = vec4( texColor, 1.0 );', 'gl_FragColor = vec4( min( texColor, vec3( 2.6 ) ), 1.0 );')
    this.sky.layers.set(1)
    this.sky.material.uniforms.mieCoefficient.value = 0.01
    this.sky.material.uniforms.mieDirectionalG.value = 0.82
    this.scene.add(this.sky)
    // The same sky, without the sun's disc, lights the ships (see updateEnvironment).
    this.pmrem = new THREE.PMREMGenerator(this.renderer)
    this.envScene = new THREE.Scene()
    this.envSky = new Sky()
    this.envSky.scale.setScalar(1000)
    this.envSky.material.uniforms.showSunDisc.value = 0
    this.envScene.add(this.envSky)
    this.envElevation = null
    this.stars = makeStars()
    this.scene.add(this.stars)

    const water = createWater()
    this.water = water
    water.mesh.renderOrder = -1
    water.mesh.material.depthWrite = false
    water.mesh.material.depthTest = false
    water.mesh.layers.set(1)
    this.scene.add(water.mesh)
    // The mirror image in the water: the scene seen from under the surface, at half size.
    this.reflTarget = new THREE.WebGLRenderTarget(512, 512, { type: THREE.HalfFloatType })
    this.reflCamera = new THREE.PerspectiveCamera()
    water.uniforms.uReflection.value = this.reflTarget.texture
    // The ship's shadow on the sea.
    this.shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.ShadowMaterial({ opacity: 0.4, depthWrite: false }))
    this.shadowCatcher.receiveShadow = true
    this.shadowCatcher.renderOrder = 1
    this.shadowCatcher.layers.set(1)
    this.scene.add(this.shadowCatcher)
    // Drawn through a composer: smooth edges, and a soft glow round the sun's glitter and lights at night.
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2())
    this.composer = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4 }))
    this.composer.addPass(new RenderPass(this.scene, this.camera))
    this.bloom = new UnrealBloomPass(size.clone(), 0.22, 0.55, 3)
    this.composer.addPass(this.bloom)
    this.composer.addPass(new OutputPass())

    this.sun = new THREE.DirectionalLight(0xffffff, 3)
    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(2048, 2048)
    this.sun.shadow.bias = -0.0004
    this.sun.shadow.normalBias = 0.4
    this.scene.add(this.sun, this.sun.target)
    this.hemi = new THREE.HemisphereLight(0xbcd6ff, 0x3d5866, 1)
    this.scene.add(this.hemi)
    this.sunDir = new THREE.Vector3(0, 1, 0)

    this.terrain = new Terrain(this.scene, this.projection, { onProgress, maxAnisotropy: Math.min(8, this.renderer.capabilities.getMaxAnisotropy()) })
    this.terrain.update(ship.latitude, ship.longitude)
    this.port = new PortStructures(this.scene, this.projection, this.terrain)

    this.main = new Vessel(this, ship, { main: true })
    this.others = new Map()
    this.smoke = new Smoke(this.scene)
    this.gulls = new Gulls(this.scene)
    this.gulls.centre.copy(this.main.pos)

    // Camera: `azimuth` is the bearing from the ship to the camera (in chase mode, relative to astern).
    const L = this.main.model.userData.length
    this.cam = { mode: 'chase', azimuth: 22, pitch: 13, distance: this.defaultDistance(), look: new THREE.Vector3(), pos: new THREE.Vector3(), idle: 10, snap: true, yaw: 0, tilt: 0 }
    this.cam.minDistance = L * 0.4 + 6
    this.timeMode = 'live'
    this.look = lookFor(30)
    this.applyTime()

    this.ruler = new Ruler(this.scene)
    this.measuring = false
    this.pointers = new Map()
    this.dragged = 0
    this.bind()
    this.lastFrame = performance.now()
    this.hudAt = 0
    this.slowAt = 0
    this.land = null
    this.frame = this.frame.bind(this)
    this.raf = requestAnimationFrame(this.frame)
  }

  defaultDistance() {
    const u = this.main.model.userData
    return u.length * 1.7 + 45
  }

  // ---------------------------------------------------------------- input

  bind() {
    const el = this.canvas
    const down = (e) => {
      el.setPointerCapture?.(e.pointerId)
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      this.dragged = 0
      this.pinch = this.pointers.size === 2 ? this.pinchSpan() : null
    }
    const move = (e) => {
      const p = this.pointers.get(e.pointerId)
      // Measuring, first end placed: the ruler follows the pointer until the second click.
      if (!p && this.measuring && this.ruler.ends.length === 1) this.ruler.hover = this.pointAt(e.clientX, e.clientY)
      if (!p) return
      const dx = e.clientX - p.x
      const dy = e.clientY - p.y
      p.x = e.clientX
      p.y = e.clientY
      this.cam.idle = 0
      if (this.pointers.size === 2 && this.pinch) {
        const span = this.pinchSpan()
        this.zoom(this.pinch / span)
        this.pinch = span
        return
      }
      this.dragged += Math.abs(dx) + Math.abs(dy)
      if (this.cam.mode === 'bridge') {
        this.cam.yaw = Math.max(-170, Math.min(170, this.cam.yaw + dx * 0.25))
        this.cam.tilt = Math.max(-35, Math.min(50, this.cam.tilt - dy * 0.2))
      } else if (this.cam.mode !== 'top') {
        this.cam.azimuth += dx * 0.3 // the scene follows the hand: drag right and the ship turns right
        this.cam.pitch = Math.max(1.5, Math.min(86, this.cam.pitch + dy * 0.22))
      }
    }
    const up = (e) => {
      const had = this.pointers.delete(e.pointerId)
      this.pinch = null
      if (had && this.dragged < 6 && this.pointers.size === 0) {
        if (this.measuring) {
          const point = this.pointAt(e.clientX, e.clientY)
          if (point) this.ruler.add(point)
        } else this.pick(e.clientX, e.clientY)
      }
    }
    const wheel = (e) => {
      e.preventDefault()
      this.cam.idle = 0
      this.zoom(Math.exp(e.deltaY * 0.0012))
    }
    el.addEventListener('pointerdown', down)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
    el.addEventListener('wheel', wheel, { passive: false })
    this.unbind = () => {
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      el.removeEventListener('wheel', wheel)
    }
  }

  pinchSpan() {
    const [a, b] = [...this.pointers.values()]
    return Math.hypot(a.x - b.x, a.y - b.y) || 1
  }

  zoom(factor) {
    if (this.cam.mode === 'bridge') {
      this.camera.fov = Math.max(18, Math.min(70, this.camera.fov * factor))
      this.camera.updateProjectionMatrix()
      return
    }
    this.cam.distance = Math.max(this.cam.minDistance, Math.min(14_000, this.cam.distance * factor))
  }

  /** The ship under a screen point (within `reach` pixels of its hull, bow to stern), nearest first. */
  vesselAt(clientX, clientY, reach, withMain = false) {
    const rect = this.canvas.getBoundingClientRect()
    const toScreen = (x, y, z) => {
      const v = new THREE.Vector3(x, y, z).project(this.camera)
      return v.z > 1 ? null : [rect.left + ((v.x + 1) / 2) * rect.width, rect.top + ((1 - v.y) / 2) * rect.height]
    }
    let best = null
    for (const o of withMain ? [this.main, ...this.others.values()] : this.others.values()) {
      const u = o.model.userData
      const [hx, hz] = headingVector(o.heading)
      const bow = toScreen(o.pos.x + hx * u.length * 0.5, u.height * 0.4, o.pos.z + hz * u.length * 0.5)
      const stern = toScreen(o.pos.x - hx * u.length * 0.5, u.height * 0.4, o.pos.z - hz * u.length * 0.5)
      if (!bow || !stern) continue
      // Distance from the pointer to the bow-stern line on screen.
      const ex = stern[0] - bow[0]
      const ey = stern[1] - bow[1]
      const k = Math.min(1, Math.max(0, ((clientX - bow[0]) * ex + (clientY - bow[1]) * ey) / (ex * ex + ey * ey || 1)))
      const d = Math.hypot(bow[0] + ex * k - clientX, bow[1] + ey * k - clientY)
      if (d < reach && (!best || d < best.d)) best = { d, vessel: o }
    }
    return best?.vessel ?? null
  }

  /**
   * What a screen point is on, for the ruler: a ship (the end then stays on it), else the ground
   * or the sea under the pointer. Null when the pointer is on the sky.
   */
  pointAt(clientX, clientY) {
    const vessel = this.vesselAt(clientX, clientY, 30, true)
    if (vessel) return { vessel, name: vessel.data.track_name?.trim() || `MMSI ${vessel.mmsi}`, x: vessel.pos.x, y: 2, z: vessel.pos.z }
    const rect = this.canvas.getBoundingClientRect()
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1)
    const ray = new THREE.Raycaster()
    ray.setFromCamera(ndc, this.camera)
    const { origin, direction } = ray.ray
    if (direction.y >= -1e-4) return null
    // Walk down the ray until it meets the ground (hills first, then the sea at height 0).
    const reach = Math.min(80_000, -origin.y / direction.y)
    const p = new THREE.Vector3()
    let last = 0
    for (let i = 1; i <= 160; i++) {
      const d = (reach * i) / 160
      p.copy(origin).addScaledVector(direction, d)
      const ground = this.terrain.groundY(p.x, p.z)
      if (p.y <= ground) {
        // Halve the last step a few times for a precise landing.
        let lo = last
        let hi = d
        for (let k = 0; k < 12; k++) {
          const mid = (lo + hi) / 2
          p.copy(origin).addScaledVector(direction, mid)
          if (p.y <= this.terrain.groundY(p.x, p.z)) hi = mid
          else lo = mid
        }
        p.copy(origin).addScaledVector(direction, hi)
        return { x: p.x, y: this.terrain.groundY(p.x, p.z), z: p.z }
      }
      last = d
    }
    p.copy(origin).addScaledVector(direction, reach)
    return { x: p.x, y: 0, z: p.z }
  }

  /** Turns the ruler on or off (off also removes the measurement). */
  setMeasuring(on) {
    this.measuring = Boolean(on)
    if (!this.measuring) this.ruler.clear()
    this.canvas.style.cursor = this.measuring ? 'crosshair' : ''
  }

  clearMeasurement() {
    this.ruler.clear()
  }

  /** A click (not a drag) on another ship selects it. */
  pick(clientX, clientY) {
    if (!this.onPick) return
    const rect = this.canvas.getBoundingClientRect()
    const v = new THREE.Vector3()
    let best = null
    for (const o of this.others.values()) {
      v.set(o.pos.x, o.model.userData.height * 0.5, o.pos.z).project(this.camera)
      if (v.z > 1) continue
      const d = Math.hypot(rect.left + ((v.x + 1) / 2) * rect.width - clientX, rect.top + ((1 - v.y) / 2) * rect.height - clientY)
      if (d < 44 && (!best || d < best.d)) best = { d, mmsi: o.mmsi }
    }
    if (best) this.onPick(best.mmsi)
  }

  // ---------------------------------------------------------------- data in

  /** The selected ship's latest data (same ship: it moves; another ship: the view goes to it). */
  setShip(ship) {
    if (ship.mmsi !== this.main.mmsi) {
      // Another ship was picked: it becomes the centre; the old one stays in the scene as a neighbour.
      const other = this.others.get(ship.mmsi)
      if (other) {
        other.dispose()
        this.others.delete(ship.mmsi)
      }
      this.releaseRuler(this.main)
      if (other) this.releaseRuler(other)
      this.main.dispose()
      this.main = new Vessel(this, ship, { main: true })
      this.cam.distance = this.defaultDistance()
      this.cam.minDistance = this.main.model.userData.length * 0.4 + 6
      this.cam.azimuth = this.cam.mode === 'chase' ? 22 : this.cam.azimuth
      this.land = null
      return
    }
    this.main.setData(ship)
    this.cam.minDistance = this.main.model.userData.length * 0.4 + 6
  }

  /** A ship is leaving the scene: a ruler end on it stays where the ship was. */
  releaseRuler(vessel) {
    this.ruler.ends = this.ruler.ends.map((e) => (e.vessel === vessel ? { x: vessel.pos.x, y: 2, z: vessel.pos.z, name: e.name } : e))
  }

  /** Ships around the selected one (map shape). The nearest ones in range are shown. */
  setNearby(ships) {
    const [mx, mz] = [this.main.pos.x, this.main.pos.z]
    const near = []
    for (const s of ships) {
      if (s.mmsi === this.main.mmsi || s.latitude == null || s.longitude == null) continue
      const [x, z] = this.projection.toScene(s.latitude, s.longitude)
      const d = Math.hypot(x - mx, z - mz)
      if (d < NEARBY_RANGE_M) near.push({ s, d })
    }
    near.sort((a, b) => a.d - b.d)
    const keep = new Map(near.slice(0, NEARBY_MAX).map(({ s }) => [s.mmsi, s]))
    for (const [mmsi, v] of this.others) {
      if (keep.has(mmsi)) continue
      this.releaseRuler(v)
      v.dispose()
      this.others.delete(mmsi)
    }
    for (const [mmsi, s] of keep) {
      const v = this.others.get(mmsi)
      if (v) {
        if (v.data !== s) v.setData(s)
      } else this.others.set(mmsi, new Vessel(this, s, { main: false }))
    }
  }

  setCamera(mode) {
    if (!CAMERA_MODES.includes(mode) || mode === this.cam.mode) return
    const from = this.cam.mode
    this.cam.mode = mode
    this.cam.idle = 10
    if (mode === 'chase') {
      // Keep looking from where the free camera was, then drift round astern.
      if (from === 'orbit') this.cam.azimuth = this.cam.azimuth - (this.main.heading + 180)
      else this.cam.azimuth = 22
      this.cam.pitch = Math.min(this.cam.pitch, 35)
    } else if (mode === 'orbit' && from === 'chase') {
      this.cam.azimuth = this.main.heading + 180 + this.cam.azimuth
    } else if (mode === 'bridge') {
      this.cam.yaw = 0
      this.cam.tilt = 0
    }
    if (mode !== 'bridge') {
      this.camera.fov = 48
      this.camera.updateProjectionMatrix()
    }
    this.camera.near = mode === 'bridge' ? 0.4 : 1.5
    this.camera.updateProjectionMatrix()
  }

  setTime(mode) {
    if (!TIME_MODES.includes(mode)) return
    this.timeMode = mode
    this.applyTime()
  }

  /** Sun, sky, fog and water colours for the chosen time of day (live = the real sun where the ship is). */
  applyTime() {
    const geo = this.projection.toGeo(this.main.pos.x, this.main.pos.z)
    let sun
    if (this.timeMode === 'live') sun = sunPosition(new Date(), geo.lat, geo.lon)
    else if (this.timeMode === 'day') sun = { elevation: 34, azimuth: 128 } // mid-morning: light with some shape to it
    else if (this.timeMode === 'sunset') sun = { elevation: 3.5, azimuth: 262 }
    else sun = { elevation: -24, azimuth: 300 }
    this.sunInfo = sun
    const look = lookFor(sun.elevation)
    this.look = look
    // At night the light comes from a moon, well up in the sky.
    const lit = sun.elevation > -3 ? sun : { elevation: 38, azimuth: sun.azimuth + 150 }
    const el = Math.max(2, lit.elevation) * DEG
    const [sx, sz] = headingVector(lit.azimuth)
    this.sunDir.set(sx * Math.cos(el), Math.sin(el), sz * Math.cos(el)).normalize()
    // The sky itself uses the true sun (below the horizon at night, so it goes dark).
    const trueEl = sun.elevation * DEG
    const [tx, tz] = headingVector(sun.azimuth)
    const u = this.sky.material.uniforms
    u.sunPosition.value.set(tx * Math.cos(trueEl), Math.sin(trueEl), tz * Math.cos(trueEl))
    u.rayleigh.value = 1.2 + 2.2 * (1 - smooth(2, 25, sun.elevation))
    this.updateEnvironment(sun.elevation, look)
    this.sun.color.copy(look.sun)
    this.sun.intensity = look.sunI
    this.hemi.color.copy(look.hemiSky)
    this.hemi.groundColor.copy(look.hemiGround)
    this.hemi.intensity = look.hemiI
    this.scene.fog.color.copy(look.fog)
    this.renderer.toneMappingExposure = look.exposure
    this.stars.material.opacity = look.stars * 0.9
    const w = this.water.uniforms
    w.uSunDir.value.copy(this.sunDir)
    w.uSunColor.value.copy(look.sun).multiplyScalar(look.glint)
    w.uDeep.value.copy(look.deep)
    w.uShallow.value.copy(look.shallow)
    w.uSkyHorizon.value.copy(look.horizon)
    w.uSkyZenith.value.copy(look.zenith)
    w.uFogColor.value.copy(look.fog)
    w.uFogDensity.value = this.scene.fog.density
    w.uReflStrength.value = 0.35 + 0.6 * look.daylight // by night there is little light to mirror
    // A low sun throws the shadow further than the shadow map reaches: it fades out before it would be cut off.
    this.shadowCatcher.material.opacity = (0.16 + 0.26 * look.daylight) * smooth(5, 20, lit.elevation)
    // By day only the sun's glitter glows; after dark, lit windows and lamps do.
    const night = 1 - smooth(0, 0.3, look.daylight)
    this.bloom.strength = 0.22 + 0.2 * night
    this.bloom.threshold = 3 - 1.75 * night
  }

  /** Re-bakes the sky into the ships' environment light when the sun has moved enough to matter. */
  updateEnvironment(elevation, look) {
    if (this.envElevation != null && Math.abs(elevation - this.envElevation) < 0.75 && this.envMode === this.timeMode) return
    this.envElevation = elevation
    this.envMode = this.timeMode
    const from = this.sky.material.uniforms
    const to = this.envSky.material.uniforms
    for (const k of ['rayleigh', 'mieCoefficient', 'mieDirectionalG']) to[k].value = from[k].value
    to.sunPosition.value.copy(from.sunPosition.value)
    const clip = this.renderer.clippingPlanes
    this.renderer.clippingPlanes = []
    const target = this.pmrem.fromScene(this.envScene, 0, 1, 2000)
    this.renderer.clippingPlanes = clip
    this.envTarget?.dispose()
    this.envTarget = target
    this.scene.environment = target.texture
    // The sky shader is very bright by day and nearly black at night: keep its share steady.
    this.scene.environmentIntensity = 0.5 - 0.04 * look.daylight
  }

  resize(width, height) {
    if (!width || !height) return
    this.renderer.setSize(width, height, false)
    this.composer.setPixelRatio(this.renderer.getPixelRatio())
    this.composer.setSize(width, height)
    const ratio = this.renderer.getPixelRatio() * 0.5
    this.reflTarget.setSize(Math.max(2, Math.round(width * ratio)), Math.max(2, Math.round(height * ratio)))
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  // ---------------------------------------------------------------- every frame

  frame() {
    this.raf = requestAnimationFrame(this.frame)
    const nowFrame = performance.now()
    const dt = Math.min(0.1, (nowFrame - this.lastFrame) / 1000)
    this.lastFrame = nowFrame
    this.time += dt
    const t = this.time
    const now = Date.now()
    const look = this.look

    this.main.update(dt, t, now, look)
    for (const v of this.others.values()) v.update(dt, t, now, look)

    const ship = this.main
    const u = ship.model.userData
    if (u.funnelTop) {
      const top = u.funnelTop.clone()
      ship.model.localToWorld(top)
      const working = smooth(0.3, 8, ship.speed)
      this.smoke.update(dt, top, 0.6 + working * 2.4, Math.max(1.2, u.beam * 0.16), look.daylight)
    }
    this.gulls.update(t, dt, ship.pos, Math.max(1, u.length / 90), look.daylight)
    this.port.animate(t, look.daylight)

    this.updateCamera(dt)
    const reading = this.ruler.update(this.camera)

    // The sea, the sky and the stars travel with the camera; the sun's shadow box with the ship.
    const cp = this.camera.position
    this.water.mesh.position.set(cp.x, 0, cp.z)
    this.water.uniforms.uTime.value = t
    this.sky.position.copy(cp)
    this.sky.material.uniforms.time.value = t * 4 // clouds drift, slowly, as real ones do
    this.stars.position.copy(cp)
    const reach = Math.max(60, u.length * 0.75)
    const sc = this.sun.shadow.camera
    if (sc.right !== reach) {
      sc.left = -reach
      sc.right = reach
      sc.top = reach
      sc.bottom = -reach
      sc.near = 1
      sc.far = reach * 6
      sc.updateProjectionMatrix()
    }
    this.sun.target.position.copy(ship.pos)
    this.sun.position.copy(ship.pos).addScaledVector(this.sunDir, reach * 3)

    this.shadowCatcher.position.set(ship.pos.x, 0.42, ship.pos.z)
    this.shadowCatcher.scale.set(reach * 2.4, 1, reach * 2.4)

    this.renderer.shadowMap.needsUpdate = true
    this.renderReflection()
    this.composer.render(dt)

    if (t - this.slowAt > 1.5) {
      this.slowAt = t
      const geo = this.projection.toGeo(ship.pos.x, ship.pos.z)
      this.terrain.update(geo.lat, geo.lon)
      this.port.update(ship.pos.x, ship.pos.z)
      this.land = this.terrain.nearestLand(ship.pos.x, ship.pos.z)
      if (this.timeMode === 'live') this.applyTime()
    }
    if (this.onHud && t - this.hudAt > 0.2) {
      this.hudAt = t
      const geo = this.projection.toGeo(ship.pos.x, ship.pos.z)
      const dir = new THREE.Vector3()
      this.camera.getWorldDirection(dir)
      this.onHud({
        lat: geo.lat,
        lon: geo.lon,
        heading: (ship.heading + 360) % 360,
        viewBearing: bearingOf(dir.x, dir.z),
        land: this.land ? { distance: this.land.distance, bearing: bearingOf(this.land.dx, this.land.dz) } : null,
        nearby: this.others.size,
        ships: this.nearbyList(),
        port: this.port.counts,
        measure: this.measuring ? { ends: this.ruler.ends.length, ...(reading ?? {}) } : null,
        sunElevation: this.sunInfo.elevation,
        cameraMode: this.cam.mode,
      })
    }
  }

  /**
   * Draws what the water mirrors: the scene (layer 0 only: ships, land, port) from a camera that
   * is the real one reflected in the sea's surface. The water shader then looks each pixel up in it.
   */
  renderReflection() {
    const cam = this.camera
    const v = this.reflCamera
    cam.updateMatrixWorld()
    const rot = new THREE.Matrix4().extractRotation(cam.matrixWorld)
    const at = new THREE.Vector3(0, 0, -1).applyMatrix4(rot).add(cam.position)
    v.position.set(cam.position.x, -cam.position.y, cam.position.z)
    v.up.set(0, 1, 0).applyMatrix4(rot)
    v.up.y = -v.up.y
    v.lookAt(at.x, -at.y, at.z)
    v.near = cam.near
    v.far = cam.far
    v.updateMatrixWorld()
    v.projectionMatrix.copy(cam.projectionMatrix)
    v.projectionMatrixInverse.copy(cam.projectionMatrixInverse)
    this.water.uniforms.uReflMatrix.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(v.projectionMatrix).multiply(v.matrixWorldInverse)
    const r = this.renderer
    r.setRenderTarget(this.reflTarget)
    r.setClearAlpha(0)
    r.clear()
    r.render(this.scene, v)
    r.setClearAlpha(1)
    r.setRenderTarget(null)
  }

  /** The ships in the scene, nearest first, for the list in the HUD: range and bearing from the selected ship. */
  nearbyList() {
    const me = this.main.pos
    return [...this.others.values()]
      .map((o) => ({
        mmsi: o.mmsi,
        name: o.data.track_name?.trim() || `MMSI ${o.mmsi}`,
        type: o.data.type || 'Vessel',
        speed: Number(o.data.speed_over_ground) || 0,
        distance: Math.hypot(o.pos.x - me.x, o.pos.z - me.z),
        bearing: bearingOf(o.pos.x - me.x, o.pos.z - me.z),
      }))
      .sort((a, b) => a.distance - b.distance)
  }

  /** Shows or hides the name tags over the other ships. */
  setLabels(on) {
    this.showLabels = Boolean(on)
    for (const v of this.others.values()) if (v.label) v.label.visible = this.showLabels
  }

  /** Back to the view the camera mode starts with. */
  resetView() {
    const c = this.cam
    c.distance = this.defaultDistance()
    c.pitch = 13
    c.azimuth = c.mode === 'chase' ? 22 : this.main.heading + 202
    c.yaw = 0
    c.tilt = 0
    c.idle = 10
    this.camera.fov = 48
    this.camera.updateProjectionMatrix()
  }

  /** Swings the camera by keyboard: degrees round the ship and up or down. */
  nudge(dAzimuth, dPitch) {
    const c = this.cam
    c.idle = 0
    if (c.mode === 'bridge') {
      c.yaw = Math.max(-170, Math.min(170, c.yaw - dAzimuth))
      c.tilt = Math.max(-35, Math.min(50, c.tilt + dPitch))
    } else if (c.mode !== 'top') {
      c.azimuth += dAzimuth
      c.pitch = Math.max(1.5, Math.min(86, c.pitch + dPitch))
    }
  }

  updateCamera(dt) {
    const c = this.cam
    const ship = this.main
    const u = ship.model.userData
    c.idle += dt
    const target = new THREE.Vector3(ship.pos.x, u.height * 0.42 + ship.tilt.position.y, ship.pos.z)
    let want
    let up = null

    if (c.mode === 'bridge') {
      const eye = u.bridgeEye.clone()
      ship.model.localToWorld(eye)
      const [fx, fz] = headingVector(ship.heading + c.yaw)
      const p = c.tilt * DEG
      this.camera.position.copy(eye)
      this.camera.up.set(0, 1, 0)
      this.camera.lookAt(eye.x + fx * Math.cos(p) * 100, eye.y + Math.sin(p) * 100 - 2, eye.z + fz * Math.cos(p) * 100)
      c.snap = true
      return
    }
    if (c.mode === 'top') {
      want = new THREE.Vector3(ship.pos.x, Math.max(u.length * 1.2, c.distance * 1.5), ship.pos.z + 0.01)
      up = new THREE.Vector3(0, 0, -1) // north at the top of the screen
    } else {
      let azimuth = c.azimuth
      if (c.mode === 'chase') {
        // Like a driving game: left alone while the ship is under way, the camera swings back astern.
        if (c.idle > 3.5 && ship.speed > 0.4) c.azimuth = lerpAngle(c.azimuth, 22, 1 - Math.exp(-dt * 0.7))
        azimuth = ship.heading + 180 + c.azimuth
      } else if (c.idle > 6) {
        c.azimuth += dt * 2.2 // a slow turn round the ship when nobody is steering the camera
        azimuth = c.azimuth
      }
      const p = c.pitch * DEG
      const [ax, az] = headingVector(azimuth)
      want = new THREE.Vector3(target.x + ax * Math.cos(p) * c.distance, target.y + Math.sin(p) * c.distance, target.z + az * Math.cos(p) * c.distance)
    }
    // Never under the sea or inside a hill.
    want.y = Math.max(want.y, this.terrain.groundY(want.x, want.z) + 6, 2.5)

    if (c.snap) {
      c.pos.copy(want)
      c.look.copy(target)
      c.snap = false
    } else {
      c.pos.lerp(want, 1 - Math.exp(-dt * 7))
      c.look.lerp(target, 1 - Math.exp(-dt * 9))
    }
    this.camera.position.copy(c.pos)
    this.camera.up.copy(up ?? new THREE.Vector3(0, 1, 0))
    this.camera.lookAt(c.look)
  }

  dispose() {
    cancelAnimationFrame(this.raf)
    this.unbind()
    this.main.dispose()
    for (const v of this.others.values()) v.dispose()
    this.others.clear()
    this.smoke.dispose()
    this.gulls.dispose()
    this.ruler.dispose()
    this.port.dispose()
    this.terrain.dispose()
    this.water.mesh.geometry.dispose()
    this.water.mesh.material.dispose()
    this.reflTarget.dispose()
    this.shadowCatcher.geometry.dispose()
    this.shadowCatcher.material.dispose()
    this.composer.dispose()
    this.bloom.dispose()
    this.stars.geometry.dispose()
    this.stars.material.dispose()
    this.sun.shadow.map?.dispose()
    this.envTarget?.dispose()
    this.envSky.dispose?.()
    this.pmrem.dispose()
    this.sky.dispose?.()
    this.renderer.dispose()
  }
}
