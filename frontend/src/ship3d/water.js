import * as THREE from 'three'

/**
 * The sea: one large surface that follows the camera, shaded per pixel. Waves are a sum of moving
 * ripples of several sizes (so there is detail from the ship's side out to the horizon), lit by
 * the sun and reflecting the sky more at grazing angles, like real water; ships and the coast are
 * mirrored in it from a second, upside-down render of the scene (see ShipScene.renderReflection).
 */

const vertexShader = /* glsl */ `
  varying vec3 vWorld;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

const fragmentShader = /* glsl */ `
  precision highp float;
  uniform float uTime;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uDeep;
  uniform vec3 uShallow;
  uniform vec3 uSkyHorizon;
  uniform vec3 uSkyZenith;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uChop;
  uniform sampler2D uReflection;
  uniform mat4 uReflMatrix;
  uniform float uReflStrength;
  varying vec3 vWorld;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
  }

  // Slope of one long travelling swell: direction d, wavelength l (m), speed s (m/s), height a.
  vec2 swell(vec2 p, vec2 d, float l, float s, float a) {
    float k = 6.2831853 / l;
    return d * (a * k * cos(dot(d, p) * k + uTime * s * k));
  }

  // Height of the wind chop: layers of drifting noise from 60 m down to half a metre. px is the
  // size of a pixel on the water in metres: a layer finer than a few pixels is left out (it could
  // only show as flicker), so the sea stays calm-looking and clean out to the horizon.
  float chop(vec2 p, float px) {
    float h = 0.0;
    float l = 60.0;
    vec2 drift = vec2(1.0, 0.4);
    for (int i = 0; i < 7; i++) {
      float seen = 1.0 - smoothstep(l * 0.1, l * 0.38, px);
      if (seen > 0.0) h += seen * l * 0.03 * noise(p / l * 2.2 + drift * uTime * (0.9 / sqrt(l)) * 2.2 + float(i) * 13.7);
      l *= 0.47;
      drift = vec2(-drift.y, drift.x) * 1.07 + 0.21;
    }
    return h;
  }

  void main() {
    vec3 toEye = cameraPosition - vWorld;
    float dist = length(toEye);
    vec3 view = toEye / dist;
    vec2 p = vWorld.xz;

    float px = max(length(dFdx(p)), length(dFdy(p)));
    float nearFade = 1.0 - smoothstep(150.0, 1200.0, dist);
    vec2 slope = swell(p, normalize(vec2(1.0, 0.35)), 190.0, 9.0, 0.9) + swell(p, normalize(vec2(0.55, 1.0)), 97.0, 7.0, 0.4);
    float e = max(0.12, px * 0.6);
    float h0 = chop(p, px);
    slope += vec2(chop(p + vec2(e, 0.0), px) - h0, chop(p + vec2(0.0, e), px) - h0) / e;
    slope *= uChop;
    vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));

    float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(n, view), 0.0), 5.0);
    vec3 r = reflect(-view, n);
    r.y = abs(r.y);
    vec3 sky = mix(uSkyHorizon, uSkyZenith, pow(clamp(r.y, 0.0, 1.0), 0.45));
    // What stands on the water (ships, the coast) mirrored in it, broken up by the waves.
    vec4 rc = uReflMatrix * vec4(vWorld.x, 0.0, vWorld.z, 1.0);
    if (rc.w > 0.0) {
      vec2 wobble = clamp(slope, -1.2, 1.2) * vec2(0.03, 0.075) + vec2(0.0, 0.012 * (noise(p * 0.9 + uTime * 0.7) - 0.5));
      vec4 mirrored = texture2D(uReflection, rc.xy / rc.w + wobble);
      sky = mix(sky, mirrored.rgb, mirrored.a * uReflStrength);
    }
    // Sun glitter: a tight highlight plus a soft wide one.
    float sunAmount = max(dot(r, uSunDir), 0.0);
    vec3 glint = uSunColor * (pow(sunAmount, 420.0) * 6.0 + pow(sunAmount, 28.0) * 0.28);

    // Body colour: greener where the surface faces the light, darker in the troughs.
    float facing = clamp(dot(n, uSunDir) * 0.5 + 0.5, 0.0, 1.0);
    vec3 body = mix(uDeep, uShallow, 0.18 + 0.4 * facing * facing);
    // Whitecaps on the steepest crests, close in.
    float crest = smoothstep(0.34, 0.5, length(slope)) * nearFade * noise(p * 0.8 + uTime * 0.6);
    vec3 color = mix(body, sky, clamp(fresnel, 0.0, 1.0)) + glint;
    color = mix(color, vec3(0.92, 0.96, 1.0) * (0.35 + 0.65 * length(uSunColor) * 0.6), crest * 0.55);

    float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    gl_FragColor = vec4(mix(color, uFogColor, clamp(fog, 0.0, 1.0)), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

export function createWater() {
  const uniforms = {
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color(1, 1, 1) },
    uDeep: { value: new THREE.Color(0x06263b) },
    uShallow: { value: new THREE.Color(0x1b6e7d) },
    uSkyHorizon: { value: new THREE.Color(0xbfd8ea) },
    uSkyZenith: { value: new THREE.Color(0x4f86c2) },
    uFogColor: { value: new THREE.Color(0xbfd8ea) },
    uFogDensity: { value: 0.00002 },
    uChop: { value: 1 },
    uReflection: { value: null },
    uReflMatrix: { value: new THREE.Matrix4() },
    uReflStrength: { value: 0 },
  }
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader })
  const geometry = new THREE.CircleGeometry(160_000, 96)
  geometry.rotateX(-Math.PI / 2)
  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'water'
  mesh.frustumCulled = false
  return { mesh, uniforms }
}

/**
 * The same swell the shader draws, as a height in metres: ships ride it (heave, pitch, roll).
 * Only the two long waves matter at a ship's scale.
 */
export function swellHeight(x, z, t, chop = 1) {
  const wave = (dx, dz, l, s, a) => {
    const len = Math.hypot(dx, dz)
    const k = (2 * Math.PI) / l
    return a * Math.sin(((dx * x + dz * z) / len) * k + t * s * k)
  }
  return chop * (wave(1, 0.35, 190, 9, 1.1) + wave(0.55, 1, 97, 7, 0.55))
}
