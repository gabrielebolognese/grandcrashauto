import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { PARTICLE_KINDS, type ParticleKind } from '../../terrain/biomes/types';

/**
 * W03 · Ambient biome particles: golden pollen in the violet forest, spores under giant mushrooms, ash and embers on
 * the volcano, sprinkles over candy land, fireflies at night… ONE camera-centred instanced quad cloud (600 / 1,500 /
 * 3,000 by quality weatherLevel), positions computed in the vertex shader from per-instance seeds wrapped into a box
 * around the camera in ABSOLUTE space (+ uOrigin: no jumps on origin shifts, no CPU per-frame work), drifting with
 * uWind. Kind + colour come from the camera biome's `particles`; switching biomes fades one kind out, the next in.
 */

interface KindLook {
  size: number;
  fall: number; // m/s (+ down)
  wind: number; // × wind
  wobble: number; // m
  stretch: [number, number];
  glow: number; // 0 plain … 1 bright (bloom)
  twinkle: number;
  color: number;
  spin: number;
}

const LOOKS: Record<ParticleKind, KindLook> = {
  pollen: { size: 0.14, fall: -0.05, wind: 0.45, wobble: 1.2, stretch: [1, 1], glow: 0.35, twinkle: 0.4, color: 0xffe08a, spin: 0 },
  spores: { size: 0.2, fall: -0.18, wind: 0.25, wobble: 1.6, stretch: [1, 1], glow: 0.5, twinkle: 0.6, color: 0xb8f0ff, spin: 0 },
  ash: { size: 0.16, fall: 0.6, wind: 0.6, wobble: 0.6, stretch: [1, 0.8], glow: 0, twinkle: 0, color: 0x6a625c, spin: 0.5 },
  embers: { size: 0.12, fall: -1.4, wind: 0.5, wobble: 0.9, stretch: [1, 1.6], glow: 1, twinkle: 0.8, color: 0xff7a2a, spin: 0 },
  snow: { size: 0.12, fall: 1.1, wind: 0.7, wobble: 0.8, stretch: [1, 1], glow: 0.05, twinkle: 0, color: 0xffffff, spin: 0 },
  sprinkles: { size: 0.2, fall: 0.9, wind: 0.4, wobble: 0.5, stretch: [0.45, 1.6], glow: 0.25, twinkle: 0, color: 0xff9ad5, spin: 2.5 },
  fireflies: { size: 0.16, fall: 0, wind: 0.15, wobble: 2.4, stretch: [1, 1], glow: 1, twinkle: 1, color: 0xd8ff7a, spin: 0 },
  sparks: { size: 0.08, fall: -2.2, wind: 0.3, wobble: 0.4, stretch: [0.6, 2.4], glow: 1, twinkle: 0.9, color: 0x9ff0ff, spin: 0 },
  leaves: { size: 0.32, fall: 0.7, wind: 0.8, wobble: 1.8, stretch: [1, 0.6], glow: 0, twinkle: 0, color: 0xd88a3a, spin: 1.6 },
  dust: { size: 0.22, fall: 0.05, wind: 0.9, wobble: 0.7, stretch: [1, 1], glow: 0, twinkle: 0, color: 0xd8c4a0, spin: 0 },
};

export interface ParticleWant {
  kind: ParticleKind;
  density: number;
  color?: number;
  nightOnly?: boolean;
}

const MAX = 3000;

export class AmbientParticles {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private mat: THREE.ShaderMaterial;
  private cur: ParticleWant | null = null;
  private amount = 0; // 0..1 fade of the current kind
  private level = 1;

  constructor() {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const seeds = new Float32Array(MAX * 4);
    let s = 0x2f6b9a1;
    const rnd = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = 0; i < MAX * 4; i++) seeds[i] = rnd();
    g.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    g.instanceCount = 0;
    this.geo = g;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'env.ambientParticles',
      transparent: true,
      depthWrite: false,
      fog: false,
      uniforms: {
        uTime: G.uTime,
        uWind: G.uWind,
        // the floating origin wrapped to the box on the CPU (doubles): the field is box-periodic, and float32 `cam + origin`
        // would quantize to 6 cm at 700 km (the ×10 rings) and make near particles jitter
        uOrigin: { value: new THREE.Vector3() },
        uNight: G.uNight,
        uCam: { value: new THREE.Vector3() },
        uBox: { value: CONFIG.terrain.biomes.particles.box },
        uSize: { value: 0.15 },
        uFall: { value: 0 },
        uWindK: { value: 0.5 },
        uWobble: { value: 1 },
        uStretch: { value: new THREE.Vector2(1, 1) },
        uGlow: { value: 0 },
        uTwinkle: { value: 0 },
        uSpin: { value: 0 },
        uSprinkle: { value: 0 },
        uColor: { value: new THREE.Color(1, 1, 1) },
        uFade: { value: 0 },
      },
      vertexShader: /* glsl */ `
uniform float uTime;
uniform vec3 uWind;
uniform vec3 uOrigin;
uniform vec3 uCam;
uniform float uBox;
uniform float uSize;
uniform float uFall;
uniform float uWindK;
uniform float uWobble;
uniform vec2 uStretch;
uniform float uSpin;
uniform float uTwinkle;
attribute vec4 aSeed;
varying vec2 vUv;
varying float vA;
varying float vSeed;
void main() {
  float t = uTime;
  vec3 camAbs = uCam + uOrigin;
  vec3 drift = uWind * uWindK * t - vec3(0.0, uFall * t, 0.0);
  vec3 wob = vec3(sin(t * (0.6 + aSeed.w) + aSeed.x * 40.0), sin(t * (0.5 + aSeed.x) + aSeed.y * 31.0) * 0.6, cos(t * (0.7 + aSeed.y) + aSeed.z * 27.0)) * uWobble;
  vec3 p = aSeed.xyz * uBox + drift + wob;
  // wrap into the box around the camera, in ABSOLUTE space (stable while the camera moves)
  vec3 rel = mod(p - camAbs + uBox * 0.5, uBox) - uBox * 0.5;
  vec3 world = uCam + rel;
  vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float ang = uSpin * t * (aSeed.w - 0.5) * 2.0 + aSeed.x * 6.28;
  vec2 q = position.xy * uStretch;
  q = vec2(q.x * cos(ang) - q.y * sin(ang), q.x * sin(ang) + q.y * cos(ang));
  float s = uSize * (0.6 + 0.8 * aSeed.w);
  world += (right * q.x + up * q.y) * s;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  float r = max(abs(rel.x), max(abs(rel.y), abs(rel.z))) / uBox;
  vA = (1.0 - smoothstep(0.32, 0.5, r)) * (1.0 - uTwinkle * 0.5 * (1.0 + sin(t * (2.0 + 3.0 * aSeed.z) + aSeed.y * 50.0)));
  vUv = position.xy + 0.5;
  vSeed = aSeed.z;
}`,
      fragmentShader: /* glsl */ `
uniform vec3 uColor;
uniform float uGlow;
uniform float uFade;
uniform float uSprinkle;
varying vec2 vUv;
varying float vA;
varying float vSeed;
void main() {
  vec2 d = vUv - 0.5;
  float a = smoothstep(0.5, 0.15, length(d)) * vA * uFade;
  if (a < 0.01) discard;
  vec3 c = uColor;
  if (uSprinkle > 0.5) {
    // candy sprinkles: a few cheerful colours by seed
    float k = floor(vSeed * 5.0);
    c = k < 1.0 ? vec3(1.0, 0.35, 0.6) : k < 2.0 ? vec3(0.45, 0.85, 1.0) : k < 3.0 ? vec3(1.0, 0.9, 0.35) : k < 4.0 ? vec3(0.55, 1.0, 0.6) : vec3(0.85, 0.6, 1.0);
  }
  gl_FragColor = vec4(c * (1.0 + uGlow * 2.5), a);
}`,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'env.ambientParticles.warmup';
    this.mesh.userData.warmup = true; // compiled at warm-up (hidden until a biome asks for particles)
    this.mesh.userData.noOriginShift = true; // placed at the camera every frame
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.visible = false;
  }

  /** weatherLevel 0 / 1 / 2 (quality): 600 / 1,500 / 3,000 particles at density 1. */
  setLevel(level: number): void {
    this.level = Math.max(0, Math.min(2, Math.round(level)));
  }

  /**
   * want = the camera biome's particles (null = none), weight = how much that biome dominates (0..1), night 0..1.
   * cam = the camera (LOCAL position).
   */
  update(cam: THREE.Camera, realDt: number, want: ParticleWant | null, weight: number, night: number): void {
    const same = !!want && !!this.cur && want.kind === this.cur.kind && want.color === this.cur.color;
    const target = want && same ? Math.max(0, Math.min(1, weight)) : 0;
    // fade toward the target; a different kind fades out first, then swaps in
    const rate = realDt * 0.8;
    this.amount += Math.max(-rate, Math.min(rate, target - this.amount));
    if (!same && this.amount <= 0.001) {
      this.cur = want ? { ...want } : null;
      if (this.cur) this.applyKind(this.cur);
    }
    const cur = this.cur;
    const counts = CONFIG.terrain.biomes.particles.count;
    const n = cur ? Math.min(MAX, Math.round((counts[this.level] ?? 1500) * Math.max(0, Math.min(1.5, cur.density)))) : 0;
    const fade = this.amount * (cur?.nightOnly ? Math.max(0, Math.min(1, (night - 0.25) / 0.4)) : 1);
    const on = n > 0 && fade > 0.01;
    this.mesh.visible = on;
    if (!on) return;
    this.geo.instanceCount = n;
    const U = this.mat.uniforms;
    U.uFade.value = fade;
    U.uBox.value = CONFIG.terrain.biomes.particles.box;
    (U.uCam.value as THREE.Vector3).copy(cam.position);
    const o = GLOBAL_UNIFORMS.uOrigin.value;
    const B = U.uBox.value as number;
    (U.uOrigin.value as THREE.Vector3).set(o.x - Math.floor(o.x / B) * B, 0, o.z - Math.floor(o.z / B) * B);
    this.mesh.position.set(0, 0, 0);
  }

  /** T2-N02 PiP: centre the particle box on this camera (the inset's, then the main one's again). */
  follow(cam: THREE.Camera): void {
    (this.mat.uniforms.uCam.value as THREE.Vector3).copy(cam.position);
  }

  private applyKind(w: ParticleWant): void {
    const L = LOOKS[w.kind] ?? LOOKS.pollen;
    const U = this.mat.uniforms;
    U.uSize.value = L.size;
    U.uFall.value = L.fall;
    U.uWindK.value = L.wind;
    U.uWobble.value = L.wobble;
    (U.uStretch.value as THREE.Vector2).set(L.stretch[0], L.stretch[1]);
    U.uGlow.value = L.glow;
    U.uTwinkle.value = L.twinkle;
    U.uSpin.value = L.spin;
    U.uSprinkle.value = w.kind === 'sprinkles' && w.color === undefined ? 1 : 0;
    (U.uColor.value as THREE.Color).set(w.color ?? L.color);
  }

  /** Kinds known to the shader (validation in `biome` output). */
  static kinds(): readonly string[] {
    return PARTICLE_KINDS;
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}
