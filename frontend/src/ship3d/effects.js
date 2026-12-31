import * as THREE from 'three'

/** Small moving things that make the scene feel alive: wakes, funnel smoke, gulls, lights, labels. */

let softDot = null
/** A soft round sprite texture (smoke puffs, lights). */
export function dotTexture() {
  if (softDot) return softDot
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32)
  grad.addColorStop(0, 'rgba(255,255,255,1)')
  grad.addColorStop(0.35, 'rgba(255,255,255,0.55)')
  grad.addColorStop(1, 'rgba(255,255,255,0)')
  g.fillStyle = grad
  g.fillRect(0, 0, 64, 64)
  softDot = new THREE.CanvasTexture(c)
  return softDot
}

const wakeVertex = /* glsl */ `
  attribute vec3 aWake; // x: across (-1 port edge .. 1 starboard edge), y: half-width here in metres, z: strength
  varying vec3 vWake;
  varying vec3 vWorld;
  void main() {
    vWake = aWake;
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`
const wakeFragment = /* glsl */ `
  uniform float uTime;
  uniform float uBrightness;
  uniform float uBow;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  varying vec3 vWake;
  varying vec3 vWorld;
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
  }
  void main() {
    float across = abs(vWake.x);
    // Churned water down the middle, breaking up into streaks; a thin bright line along each edge.
    vec2 q = vWorld.xz * 0.22;
    float foam = noise(q + uTime * 0.25) * 0.6 + noise(q * 3.1 - uTime * 0.4) * 0.4;
    float core = (1.0 - smoothstep(0.0, 0.75, across)) * smoothstep(0.28, 0.72, foam + vWake.z * 0.35);
    float edge = smoothstep(0.7, 0.9, across) * (1.0 - smoothstep(0.9, 1.0, across)) * (0.45 + 0.55 * noise(q * 2.0 + 5.0));
    float alpha = clamp((core * 0.7 + edge * 0.5) * vWake.z, 0.0, 1.0);
    if (uBow > 0.5) {
      // The bow wave: only its two crests, a few metres of broken foam each, opening astern in a V.
      float inward = (1.0 - across) * vWake.y;
      float band = 1.6 + vWake.y * 0.05;
      float crest = smoothstep(0.0, band * 0.45, inward) * (1.0 - smoothstep(band * 0.45, band, inward));
      float broken = smoothstep(0.3, 0.62, foam + vWake.z * 0.45);
      alpha = clamp(crest * broken * vWake.z * 0.65, 0.0, 1.0);
    }
    vec3 color = vec3(0.93, 0.97, 1.0) * uBrightness;
    float dist = length(cameraPosition - vWorld);
    float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    gl_FragColor = vec4(mix(color, uFogColor, clamp(fog, 0.0, 1.0)), alpha * (1.0 - fog));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

/**
 * The foam a ship leaves behind: a ribbon along where its stern has been, spreading and fading
 * with age. Call seed() once so a ship under way has a wake from the first frame.
 * { bow: true } makes the other half of a real wake: the two wave crests that leave the bow and
 * open astern at the angle every ship's wake has (about 19.5 degrees each side).
 */
export class Wake {
  constructor(scene, beam, length, { bow = false } = {}) {
    this.bow = bow
    this.max = 110
    this.life = Math.min(170, 45 + length * 0.5) * (bow ? 0.32 : 1) // seconds a piece of foam lasts
    this.spacing = Math.max(3, length * 0.1)
    this.beam = beam
    this.points = [] // newest first: { x, z, born }
    const geometry = new THREE.BufferGeometry()
    this.positions = new Float32Array(this.max * 2 * 3)
    this.wake = new Float32Array(this.max * 2 * 3)
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3))
    geometry.setAttribute('aWake', new THREE.BufferAttribute(this.wake, 3))
    const index = []
    for (let i = 0; i < this.max - 1; i++) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2)
    geometry.setIndex(index)
    this.uniforms = { uTime: { value: 0 }, uBrightness: { value: 1 }, uBow: { value: bow ? 1 : 0 }, uFogColor: { value: new THREE.Color() }, uFogDensity: { value: 0 } }
    this.mesh = new THREE.Mesh(
      geometry,
      new THREE.ShaderMaterial({ uniforms: this.uniforms, vertexShader: wakeVertex, fragmentShader: wakeFragment, transparent: true, depthWrite: false, side: THREE.DoubleSide }),
    )
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = 2
    this.mesh.layers.set(1) // not mirrored in the water
    this.scene = scene
    scene.add(this.mesh)
  }

  /** A wake for a ship that has been steaming on this course: points back along it. */
  seed(x, z, dirX, dirZ, speed, now) {
    this.points = []
    if (speed < 0.3) return
    const n = Math.min(this.max - 2, Math.floor((this.life * speed) / this.spacing))
    for (let i = 0; i <= n; i++) {
      const d = i * this.spacing
      this.points.push({ x: x - dirX * d, z: z - dirZ * d, born: now - d / speed })
    }
  }

  /** (x, z): the stern (or bow) now. strength 0..1: how much foam (by speed). fog: the scene's fog. speed: m/s. */
  update(x, z, now, strength, brightness, fog, speed = 0) {
    const head = this.points[0]
    if (!head || Math.hypot(head.x - x, head.z - z) > this.spacing) {
      this.points.unshift({ x, z, born: now })
      if (this.points.length > this.max - 2) this.points.length = this.max - 2
    }
    while (this.points.length && now - this.points[this.points.length - 1].born > this.life) this.points.pop()
    // The ribbon starts at the stern itself, then follows the stored points.
    const pts = [{ x, z, born: now }, ...this.points]
    const n = Math.min(this.max, pts.length)
    const P = this.positions
    const W = this.wake
    for (let i = 0; i < n; i++) {
      const p = pts[i]
      const q = pts[Math.min(n - 1, i + 1)]
      const o = pts[Math.max(0, i - 1)]
      let tx = o.x - q.x
      let tz = o.z - q.z
      const len = Math.hypot(tx, tz) || 1
      tx /= len
      tz /= len
      const age = Math.max(0, now - p.born)
      const k = age / this.life
      // Astern: starts at the stern's width and spreads, quickly at first. From the bow: a V.
      const half = this.bow ? 0.4 + Math.max(speed, 1.5) * age * 0.354 : this.beam * (0.4 + 0.95 * Math.sqrt(k))
      const s = strength * Math.pow(1 - k, this.bow ? 3.2 : 2.3) * (i === n - 1 ? 0 : 1)
      const a = i * 6
      P[a] = p.x - tz * half
      P[a + 1] = 0.1
      P[a + 2] = p.z + tx * half
      P[a + 3] = p.x + tz * half
      P[a + 4] = 0.1
      P[a + 5] = p.z - tx * half
      W[a] = -1
      W[a + 1] = half
      W[a + 2] = s
      W[a + 3] = 1
      W[a + 4] = half
      W[a + 5] = s
    }
    const geometry = this.mesh.geometry
    geometry.setDrawRange(0, Math.max(0, (n - 1) * 6))
    geometry.attributes.position.needsUpdate = true
    geometry.attributes.aWake.needsUpdate = true
    this.uniforms.uTime.value = now
    this.uniforms.uBrightness.value = 0.1 + 0.9 * brightness * brightness
    this.uniforms.uFogColor.value.copy(fog.color)
    this.uniforms.uFogDensity.value = fog.density
  }

  dispose() {
    this.scene.remove(this.mesh)
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
  }
}

/** Funnel smoke: puffs that rise, drift down-wind and thin out, left behind as the ship moves on. */
export class Smoke {
  constructor(scene, count = 26) {
    this.scene = scene
    this.puffs = []
    this.clock = 0
    for (let i = 0; i < count; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: 0x55595d, transparent: true, opacity: 0, depthWrite: false }))
      sprite.visible = false
      sprite.layers.set(1)
      scene.add(sprite)
      this.puffs.push({ sprite, age: 0, life: 0, vx: 0, vy: 0, vz: 0, size: 1 })
    }
    this.next = 0
  }

  /** origin: THREE.Vector3 (funnel top, world); rate: puffs per second; size: metres. */
  update(dt, origin, rate, size, brightness) {
    this.clock += dt * rate
    while (this.clock >= 1) {
      this.clock -= 1
      const p = this.puffs[this.next]
      this.next = (this.next + 1) % this.puffs.length
      p.age = 0
      p.life = 7 + Math.random() * 5
      p.size = size * (0.8 + Math.random() * 0.5)
      p.vx = 1.6 + Math.random() * 0.8 // a light breeze from the west
      p.vy = 2.2 + Math.random() * 1.2
      p.vz = (Math.random() - 0.5) * 0.8
      p.sprite.position.copy(origin)
      p.sprite.visible = true
    }
    for (const p of this.puffs) {
      if (!p.sprite.visible) continue
      p.age += dt
      const k = p.age / p.life
      if (k >= 1) {
        p.sprite.visible = false
        continue
      }
      p.sprite.position.x += p.vx * dt
      p.sprite.position.y += p.vy * dt * (1 - k * 0.6)
      p.sprite.position.z += p.vz * dt
      const s = p.size * (1 + k * 4.5)
      p.sprite.scale.set(s, s, 1)
      p.sprite.material.opacity = 0.42 * Math.sin(Math.min(1, k * 6) * Math.PI * 0.5) * (1 - k) * (0.45 + 0.55 * brightness)
    }
  }

  dispose() {
    for (const p of this.puffs) {
      this.scene.remove(p.sprite)
      p.sprite.material.dispose()
    }
  }
}

/** A few gulls wheeling round the ship. */
export class Gulls {
  constructor(scene, count = 7) {
    this.scene = scene
    this.group = new THREE.Group()
    scene.add(this.group)
    const wing = new THREE.BufferGeometry()
    wing.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, -0.16, 0, 0, 0.2, 0.75, 0, 0.04], 3))
    wing.computeVertexNormals()
    this.geometry = wing
    this.material = new THREE.MeshBasicMaterial({ color: 0xf4f4f0, side: THREE.DoubleSide })
    this.birds = []
    for (let i = 0; i < count; i++) {
      const bird = new THREE.Group()
      const right = new THREE.Mesh(wing, this.material)
      const left = new THREE.Mesh(wing, this.material)
      left.scale.x = -1
      bird.add(right, left)
      this.group.add(bird)
      this.birds.push({ bird, right, left, radius: 35 + Math.random() * 110, height: 22 + Math.random() * 45, speed: (0.12 + Math.random() * 0.12) * (i % 2 ? 1 : -1), phase: Math.random() * 6.28, flap: 5 + Math.random() * 3 })
    }
    this.centre = new THREE.Vector3()
  }

  update(t, dt, shipPos, scale, brightness) {
    // The flock drifts after the ship rather than being bolted to it.
    this.centre.lerp(shipPos, 1 - Math.exp(-dt * 0.4))
    this.group.visible = brightness > 0.25 // gulls roost at night
    this.material.color.setScalar(0.25 + 0.75 * brightness)
    for (const b of this.birds) {
      const a = b.phase + t * b.speed
      const r = b.radius * scale
      b.bird.position.set(this.centre.x + Math.cos(a) * r, b.height * scale + Math.sin(t * 0.6 + b.phase) * 4, this.centre.z + Math.sin(a) * r)
      b.bird.rotation.y = -a - (b.speed > 0 ? Math.PI : 0)
      b.bird.rotation.z = (b.speed > 0 ? 1 : -1) * 0.35
      const flap = Math.sin(t * b.flap + b.phase) * 0.55
      b.right.rotation.z = flap
      b.left.rotation.z = -flap
      b.bird.scale.setScalar(1.5)
    }
  }

  dispose() {
    this.scene.remove(this.group)
    this.geometry.dispose()
    this.material.dispose()
  }
}

/** A name tag that stays the same size on screen (other ships in the scene). */
export function makeLabel(text, sub) {
  const c = document.createElement('canvas')
  c.width = 512
  c.height = 128
  const g = c.getContext('2d')
  g.font = '600 40px "IBM Plex Sans", system-ui, sans-serif'
  const w = Math.min(492, Math.max(g.measureText(text).width, sub ? g.measureText(sub).width * 0.7 : 0) + 44)
  g.fillStyle = 'rgba(6, 18, 30, 0.72)'
  g.beginPath()
  g.roundRect((512 - w) / 2, 14, w, sub ? 100 : 64, 14)
  g.fill()
  g.strokeStyle = 'rgba(22, 197, 216, 0.85)'
  g.lineWidth = 2
  g.stroke()
  g.textAlign = 'center'
  g.fillStyle = '#ffffff'
  g.fillText(text, 256, 60, 470)
  if (sub) {
    g.font = '400 28px "IBM Plex Mono", ui-monospace, monospace'
    g.fillStyle = '#8fe6f1'
    g.fillText(sub, 256, 98, 470)
  }
  const texture = new THREE.CanvasTexture(c)
  texture.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false }))
  sprite.scale.set(0.2, 0.05, 1)
  sprite.center.set(0.5, 0)
  sprite.renderOrder = 10
  sprite.layers.set(1)
  return sprite
}

/** Stars for the night sky: points on a big dome that moves with the camera. */
export function makeStars() {
  const n = 900
  const pos = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const u = Math.random()
    const a = Math.random() * Math.PI * 2
    const y = 0.04 + u * 0.96
    const r = Math.sqrt(1 - y * y)
    pos.set([Math.cos(a) * r * 9000, y * 9000, Math.sin(a) * r * 9000], i * 3)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  const stars = new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0xffffff, size: 2.2, sizeAttenuation: false, transparent: true, opacity: 0, depthWrite: false, fog: false }))
  stars.frustumCulled = false
  stars.renderOrder = -1.5
  stars.layers.set(1)
  return stars
}
