import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import { ringAt } from '../../terrain/gen/field';

/**
 * F18 · Bioluminescent seas (T7, moved from T3). At night some seas (and every Neon Realm lake) glow where they are
 * disturbed:
 *  - BiolumField: a camera-centred R8 excitation map (256² over 1,024 m; Low 128² over 768 m) recentred in 64 m steps
 *    (the data shifts with it), CPU stamps (wakes, splashes, expanding rings), exponential decay τ 4 s, uploaded each
 *    frame it changed (64 KB High / 16 KB Low). The ocean shader reads it (BIOLUM_UNIFORMS) and adds
 *    emission = colour × uBiolum × (0.55·foam + 2.2·excite + 0.35·caps) × sparkle + rain twinkles + the leviathan.
 *  - Stamps: the player's plane skimming < 3 m (every 4 m, wingspan wide), a car / boat / anything in the water,
 *    `waterEntry` splashes, water crashes (`planeImpact`), explosions at the surface (a ring at 25 m/s for 3 s),
 *    lightning strikes on water (80 m ring), and the open `waterDisturb` event other features may emit.
 *  - Glowing droplets on splashes (ONE instanced draw, GPU ballistic, ≤ 400), fish schools (ONE instanced draw, motion
 *    in the vertex shader, fleeing the camera / your plane), and the leviathan (an analytic 60 m outline in the ocean
 *    shader, every 4–8 min over deep glowing water, diving with a swirl when something big hits the water on it).
 */

declare module '../../core/events' {
  interface GameEvents {
    /** F18: something stirred the water at a LOCAL point (boats' wakes, anything): radius m, strength 0..1. */
    waterDisturb: { position: THREE.Vector3; radius: number; strength: number };
  }
}

export const BIOLUM_UNIFORMS = {
  uBioTex: { value: null as THREE.Texture | null },
  /** LOCAL min x, min z, 1 / size, size (m). */
  uBioBounds: { value: new THREE.Vector4(0, 0, 1 / 1024, 1024) },
  uBiolum: { value: 0 },
  uBioColor: { value: new THREE.Color(0x3fe0ff) },
  /** Leviathan: LOCAL x, z, heading (rad), intensity 0..1. */
  uLevi: { value: new THREE.Vector4() },
  /** Fish flee point (LOCAL xyz) + radius. */
  uBioFlee: { value: new THREE.Vector4(0, 0, 0, 40) },
};

/** GLSL for the ocean fragment shader (after GLSL_ENV_PARS): bioEmission(xz, foam, caps, depth) → linear rgb. */
export const GLSL_BIOLUM = /* glsl */ `
uniform sampler2D uBioTex;
uniform vec4 uBioBounds;
uniform float uBiolum;
uniform vec3 uBioColor;
uniform vec4 uLevi;
uniform float uRain;
float bioHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float bioNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(bioHash(i), bioHash(i + vec2(1.0, 0.0)), u.x), mix(bioHash(i + vec2(0.0, 1.0)), bioHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
// the leviathan: a 60 m whale outline (signed distance of a tapered body + a fluke), glowing along its edge
float leviathan(vec2 xz) {
  if (uLevi.w <= 0.001) return 0.0;
  vec2 d = xz - uLevi.xy;
  float c = cos(uLevi.z), s = sin(uLevi.z);
  vec2 p = vec2(d.x * s + d.y * c, d.x * c - d.y * s); // p.x along the heading, p.y across
  p.y += sin(p.x * 0.08 - uTime * 0.9) * 2.0 * smoothstep(-5.0, -30.0, p.x);
  float L = 30.0;
  float t = clamp(p.x / L, -1.0, 1.0);
  float w = 7.5 * sqrt(max(0.0, 1.0 - t * t)) * (t > 0.0 ? 1.0 - 0.35 * t : 1.0 + 0.1 * t);
  float body = max(abs(p.y) - w, abs(p.x) - L);
  vec2 q = vec2(p.x + L + 4.0, abs(p.y));
  float fluke = max(abs(q.x) - 3.5 + q.y * 0.35, q.y - 11.0);
  float sdf = min(body, fluke);
  float edge = 1.0 - smoothstep(0.0, 2.2, abs(sdf));
  float fill = (1.0 - smoothstep(-4.0, 0.0, sdf)) * 0.18;
  float pulse = 0.75 + 0.25 * sin(uTime * 1.3 + p.x * 0.05);
  return (edge + fill) * pulse * uLevi.w;
}
vec3 bioEmission(vec2 xz, float foam, float caps, float depth) {
  if (uBiolum <= 0.001) return vec3(0.0);
  vec2 uv = (xz - uBioBounds.xy) * uBioBounds.z;
  float ex = 0.0;
  if (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) ex = texture2D(uBioTex, uv).r;
  vec2 a = xz + uOrigin.xz;
  float sparkle = 0.6 + 0.4 * bioNoise(a * 0.7 + uTime * 0.8);
  float tw = 0.0;
  if (uRain > 0.01) {
    vec2 cell = floor(a * 0.5);
    float h = bioHash(cell + floor(uTime * 7.0 + bioHash(cell) * 7.0));
    tw = step(1.0 - uRain * 0.05, h) * 1.5;
  }
  float k = 0.55 * foam + 2.2 * ex * ex + 0.35 * caps + tw;
  k *= sparkle;
  k += leviathan(xz) * 1.6 * smoothstep(2.0, 12.0, depth);
  return uBioColor * k * uBiolum;
}
`;

const DROP_VERT = /* glsl */ `
uniform float uTime;
attribute vec3 aOrigin;
attribute vec4 aVel; // velocity xyz, t0
varying float vA;
void main() {
  float t = uTime - aVel.w;
  if (t < 0.0 || t > 2.2) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vA = 0.0; return; }
  vec3 p = aOrigin + aVel.xyz * t + vec3(0.0, -4.9 * t * t, 0.0);
  vA = (1.0 - t / 2.2) * step(aOrigin.y - 0.5, p.y);
  vec4 mv = viewMatrix * vec4(p, 1.0);
  mv.xy += position.xy * 0.7;
  gl_Position = projectionMatrix * mv;
}
`;
const DROP_FRAG = /* glsl */ `
uniform vec3 uBioColor;
varying float vA;
void main() {
  if (vA <= 0.01) discard;
  gl_FragColor = vec4(uBioColor * 2.5 * vA, 1.0);
}
`;

const FISH_VERT = /* glsl */ `
uniform float uTime;
uniform vec4 uSchools[3]; // LOCAL x, z, radius, on (0..1)
uniform float uLevel;
uniform vec4 uBioFlee;
attribute vec4 aFish; // school, phase, radius frac, depth
varying float vA;
void main() {
  int s = int(aFish.x);
  vec4 S = s == 0 ? uSchools[0] : s == 1 ? uSchools[1] : uSchools[2];
  if (S.w <= 0.001) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vA = 0.0; return; }
  float sp = 0.35 + 0.15 * fract(aFish.y * 7.3);
  float ang = aFish.y * 6.2831853 + uTime * sp;
  float r = S.z * (0.25 + 0.75 * aFish.z) + 4.0 * sin(uTime * 0.7 + aFish.y * 40.0);
  vec2 xz = S.xy + vec2(cos(ang), sin(ang)) * r + vec2(sin(uTime * 0.5 + aFish.y * 13.0), cos(uTime * 0.43 + aFish.y * 17.0)) * 6.0;
  vec2 fd = xz - uBioFlee.xy;
  float fl = length(fd);
  if (fl < uBioFlee.w * 2.0) xz += fd / max(fl, 0.5) * (uBioFlee.w * 2.0 - fl) * 0.9;
  vec3 p = vec3(xz.x, uLevel - 0.6 - aFish.w * 2.5, xz.y);
  vA = S.w * (0.55 + 0.45 * sin(uTime * 3.0 + aFish.y * 50.0));
  vec4 mv = viewMatrix * vec4(p, 1.0);
  mv.xy += position.xy * 0.55;
  gl_Position = projectionMatrix * mv;
}
`;
const FISH_FRAG = /* glsl */ `
uniform vec3 uBioColor;
varying float vA;
void main() {
  if (vA <= 0.01) discard;
  gl_FragColor = vec4(uBioColor * vec3(0.8, 1.1, 1.0) * 1.8 * vA, 1.0);
}
`;

const DROPS = 400;
const FISH = 600;

export interface BiolumHost {
  /** Active water body level (m) and whether the camera is over / near it (the ocean grid shows it). */
  readonly waterLevel: number;
  readonly waterId: string;
  readonly waterKind: 'sea' | 'lake';
  readonly night: number;
  readonly qLevel: number;
  /** Ground height (LOCAL) for the "is it water here" test. */
  ground(x: number, z: number): number;
}

interface Ring {
  x: number;
  z: number;
  t: number;
  life: number;
  speed: number;
  k: number;
}

export class Biolum {
  readonly dropMesh: THREE.Mesh;
  readonly fishMesh: THREE.Mesh;
  private res = 256;
  private size = 1024;
  private data: Float32Array;
  private bytes: Uint8Array;
  private tex: THREE.DataTexture;
  private ox = 0;
  private oz = 0;
  private dirty = true;
  private any = false;
  private frame = 0;
  private rings: Ring[] = [];
  private dOrigin: THREE.InstancedBufferAttribute;
  private dVel: THREE.InstancedBufferAttribute;
  private dNext = 0;
  private dropMat: THREE.ShaderMaterial;
  private fishMat: THREE.ShaderMaterial;
  private schools: THREE.Vector4[] = [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()];
  private schoolT = 0;
  private lastWake = new THREE.Vector3(NaN, 0, 0);
  private leviT = 240;
  private leviLife = 0;
  private leviDive = 0;
  private leviHead = 0;
  private offs: (() => void)[] = [];
  private v = new THREE.Vector3();
  /** 0 off, 1 auto, 2 always (CONFIG.env.ocean.biolum). */
  mode = CONFIG.env.ocean.biolum;
  /** Colour override: null = default / neon district. */
  color: THREE.Color | null = null;
  readonly stats = { stamps: 0, rings: 0, leviathans: 0, intensity: 0 };

  constructor(private ctx: GameContext, private host: BiolumHost) {
    this.data = new Float32Array(256 * 256);
    this.bytes = new Uint8Array(256 * 256);
    this.tex = new THREE.DataTexture(this.bytes, 256, 256, THREE.RedFormat, THREE.UnsignedByteType);
    this.tex.magFilter = THREE.LinearFilter;
    this.tex.minFilter = THREE.LinearFilter;
    this.tex.needsUpdate = true;
    BIOLUM_UNIFORMS.uBioTex.value = this.tex;
    // droplets
    const quad = new THREE.PlaneGeometry(1, 1);
    const dg = new THREE.InstancedBufferGeometry();
    dg.index = quad.index;
    dg.setAttribute('position', quad.getAttribute('position'));
    this.dOrigin = new THREE.InstancedBufferAttribute(new Float32Array(DROPS * 3), 3);
    this.dVel = new THREE.InstancedBufferAttribute(new Float32Array(DROPS * 4).fill(-1e6), 4);
    this.dOrigin.setUsage(THREE.DynamicDrawUsage);
    this.dVel.setUsage(THREE.DynamicDrawUsage);
    dg.setAttribute('aOrigin', this.dOrigin);
    dg.setAttribute('aVel', this.dVel);
    dg.instanceCount = DROPS;
    this.dropMat = new THREE.ShaderMaterial({ name: 'env.bioDrops', uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uBioColor: BIOLUM_UNIFORMS.uBioColor }, vertexShader: DROP_VERT, fragmentShader: DROP_FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    this.dropMesh = new THREE.Mesh(dg, this.dropMat);
    this.dropMesh.name = 'env.bioDrops';
    // fish
    const fg = new THREE.InstancedBufferGeometry();
    fg.index = quad.index;
    fg.setAttribute('position', quad.getAttribute('position'));
    const fa = new Float32Array(FISH * 4);
    for (let i = 0; i < FISH; i++) {
      fa[i * 4] = i % 3;
      fa[i * 4 + 1] = Math.random();
      fa[i * 4 + 2] = Math.sqrt(Math.random());
      fa[i * 4 + 3] = Math.random();
    }
    fg.setAttribute('aFish', new THREE.InstancedBufferAttribute(fa, 4));
    fg.instanceCount = FISH;
    this.fishMat = new THREE.ShaderMaterial({
      name: 'env.bioFish',
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uSchools: { value: this.schools }, uLevel: { value: 0 }, uBioFlee: BIOLUM_UNIFORMS.uBioFlee, uBioColor: BIOLUM_UNIFORMS.uBioColor },
      vertexShader: FISH_VERT,
      fragmentShader: FISH_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.fishMesh = new THREE.Mesh(fg, this.fishMat);
    this.fishMesh.name = 'env.bioFish';
    for (const m of [this.dropMesh, this.fishMesh]) {
      m.userData.owner = 'env';
      m.userData.noOriginShift = true;
      m.frustumCulled = false;
      m.visible = false;
      m.renderOrder = 4;
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        // the field stays aligned: its LOCAL bounds move with the world
        this.ox -= delta.x;
        this.oz -= delta.z;
        for (const r of this.rings) {
          r.x -= delta.x;
          r.z -= delta.z;
        }
        for (const s of this.schools) {
          s.x -= delta.x;
          s.y -= delta.z;
        }
        this.lastWake.x -= delta.x;
        this.lastWake.z -= delta.z;
        const L = BIOLUM_UNIFORMS.uLevi.value;
        L.x -= delta.x;
        L.y -= delta.z;
        // the droplets live a second or two: let them jump
      }),
      ev.on('waterEntry', (e) => {
        const m = Math.max(1, e.mass);
        const r = Math.min(40, 2 + Math.cbrt(m) * 0.9);
        this.splash(e.position, r, Math.min(1, 0.4 + e.velocity.length() / 40), e.velocity.length() > 15 && m > 400);
      }),
      ev.on('planeImpact', (e) => {
        if (e.replay || e.surface !== 'water') return;
        this.splash(e.position, 30, 1, true);
        this.ring(e.position.x, e.position.z, 6, 25, 1);
        this.leviathanHit(e.position, e.energy);
      }),
      ev.on('explosion', (e) => {
        if (Math.abs(e.position.y - this.host.waterLevel) > Math.max(6, e.radius)) return;
        this.ring(e.position.x, e.position.z, 3, 25, 1);
        this.splash(e.position, Math.min(40, e.radius), 1, true);
      }),
      ev.on('waterDisturb', (e) => this.stamp(e.position.x, e.position.z, e.radius, e.strength)),
      // lightning striking the sea: an 80 m ring (25 m/s for 3.2 s) + a flash of droplets
      ev.on('lightning', (e) => {
        if (Math.abs(e.position.y - this.host.waterLevel) > 3) return;
        this.ring(e.position.x, e.position.z, 3.2, 25, 1);
        this.splash(e.position, 14, 1, true);
      }),
      // D01 hits that reached the water (shots, blasts, beams): a glow stamp sized by the hit
      ev.on('damage.hit', (e) => {
        if (e.surface !== 'water') return;
        const p = e.input.position;
        const r = Math.min(30, Math.max(2, e.input.radius));
        this.stamp(p.x, p.z, r, Math.min(1, 0.45 + e.input.impulse * 0.002));
        if (r >= 8) this.ring(p.x, p.z, 2, 25, 0.8);
      }),
    );
  }

  private get intensityNow(): number {
    return BIOLUM_UNIFORMS.uBiolum.value;
  }

  setQuality(level: number): void {
    const res = level === 0 ? 128 : 256;
    const size = level === 0 ? 768 : 1024;
    if (res !== this.res) {
      this.res = res;
      this.data = new Float32Array(res * res);
      this.bytes = new Uint8Array(res * res);
      this.tex.dispose();
      this.tex = new THREE.DataTexture(this.bytes, res, res, THREE.RedFormat, THREE.UnsignedByteType);
      this.tex.magFilter = THREE.LinearFilter;
      this.tex.minFilter = THREE.LinearFilter;
      this.tex.needsUpdate = true;
      BIOLUM_UNIFORMS.uBioTex.value = this.tex;
    }
    this.size = size;
  }

  // ─────────────────────────────── stamps ───────────────────────────────

  /** Add excitation in a disc (LOCAL x z, radius m, strength 0..1). */
  stamp(x: number, z: number, r: number, k: number): void {
    if (this.intensityNow <= 0.001) return;
    const res = this.res;
    const cell = this.size / res;
    const cx = (x - this.ox) / cell;
    const cz = (z - this.oz) / cell;
    const rc = Math.max(0.8, r / cell);
    const i0 = Math.max(0, Math.floor(cx - rc));
    const i1 = Math.min(res - 1, Math.ceil(cx + rc));
    const j0 = Math.max(0, Math.floor(cz - rc));
    const j1 = Math.min(res - 1, Math.ceil(cz + rc));
    if (i0 > i1 || j0 > j1) return;
    const d = this.data;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const dx = i - cx;
        const dz = j - cz;
        const q = (dx * dx + dz * dz) / (rc * rc);
        if (q >= 1) continue;
        const v = k * (1 - q);
        const idx = j * res + i;
        if (v > d[idx]) d[idx] = v;
      }
    this.dirty = true;
    this.any = true;
    this.stats.stamps++;
  }

  /** An annulus expanding at `speed` m/s for `life` s (LOCAL centre). */
  ring(x: number, z: number, life: number, speed: number, k: number): void {
    if (this.intensityNow <= 0.001) return;
    if (this.rings.length >= 8) this.rings.shift();
    this.rings.push({ x, z, t: 0, life, speed, k });
    this.stats.rings++;
  }

  /** A splash: excitation + glowing droplets thrown up. */
  splash(p: THREE.Vector3, r: number, k: number, big = false): void {
    if (this.intensityNow <= 0.001) return;
    this.stamp(p.x, p.z, r, k);
    const n = Math.min(big ? 120 : 30, Math.ceil(r * (big ? 6 : 3)));
    const t0 = GLOBAL_UNIFORMS.uTime.value;
    const lvl = this.host.waterLevel;
    for (let i = 0; i < n; i++) {
      const j = this.dNext;
      this.dNext = (this.dNext + 1) % DROPS;
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * r * 0.6;
      const up = (big ? 10 : 5) + Math.random() * (big ? 18 : 8);
      const out = 2 + Math.random() * (big ? 9 : 4);
      this.dOrigin.setXYZ(j, p.x + Math.cos(a) * rr, lvl + 0.2, p.z + Math.sin(a) * rr);
      this.dVel.setXYZW(j, Math.cos(a) * out, up, Math.sin(a) * out, t0 + Math.random() * 0.15);
    }
    this.dOrigin.needsUpdate = true;
    this.dVel.needsUpdate = true;
    this.dropMesh.visible = true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, realDt: number): void {
    const h = this.host;
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    // where / how much
    const w = this.weight();
    const night = THREE.MathUtils.smoothstep(h.night, 0.4, 0.8);
    const neon = this.neon();
    const target = this.mode === 0 ? 0 : neon > 0.5 ? 1 : w * night;
    const cur = BIOLUM_UNIFORMS.uBiolum.value;
    BIOLUM_UNIFORMS.uBiolum.value = cur + (target - cur) * (1 - Math.exp(-realDt * 0.8));
    this.stats.intensity = BIOLUM_UNIFORMS.uBiolum.value;
    const col = BIOLUM_UNIFORMS.uBioColor.value;
    if (this.color) col.copy(this.color);
    else if (neon > 0.5) {
      // Neon Realm lakes glow in their district colours: pink, toxic green, cyan (by lake)
      let hsh = 0;
      for (let i = 0; i < h.waterId.length; i++) hsh = (hsh * 31 + h.waterId.charCodeAt(i)) | 0;
      const k = Math.abs(hsh) % 3;
      col.setHex(k === 0 ? 0xff3fb0 : k === 1 ? 0x7dff3f : 0x3fe8ff);
    }
    else col.setHex(CONFIG.env.ocean.biolumColor);
    const on = BIOLUM_UNIFORMS.uBiolum.value > 0.003;
    this.fishMesh.visible = on && h.qLevel >= 1;
    if (!on) {
      this.dropMesh.visible = false;
      BIOLUM_UNIFORMS.uLevi.value.w = 0;
      return;
    }
    // recentre in 64 m steps (shift the data)
    const half = this.size / 2;
    const snap = 64;
    const nx = Math.floor((cam.x - half) / snap) * snap;
    const nz = Math.floor((cam.z - half) / snap) * snap;
    if (nx !== this.ox || nz !== this.oz) this.recentre(nx, nz);
    const B = BIOLUM_UNIFORMS.uBioBounds.value;
    B.set(this.ox, this.oz, 1 / this.size, this.size);
    // wakes: the player in / skimming the water
    this.wakes();
    // rings
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.t += dt;
      if (r.t >= r.life) {
        this.rings.splice(i, 1);
        continue;
      }
      this.annulus(r.x, r.z, r.t * r.speed, 6, r.k * (1 - r.t / r.life));
    }
    // decay: every frame on High, every 2nd frame with 2·dt on Medium / Low
    this.frame++;
    const every = h.qLevel >= 2 ? 1 : 2;
    if (this.any && this.frame % every === 0) this.decay(dt * every);
    if (this.dirty) {
      this.dirty = false;
      const d = this.data;
      const b = this.bytes;
      for (let i = 0; i < d.length; i++) b[i] = d[i] >= 1 ? 255 : (d[i] * 255) | 0;
      this.tex.needsUpdate = true;
    }
    this.fishAndLeviathan(dt, realDt, cam);
  }

  /** Sea weight here: 35 % of the seas of rings 1–3 (deterministic per 8 km cell), lakes in those cells too; forced = 1. */
  private weight(): number {
    if (this.mode === 2) return 1;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const ax = cam.x + o.x;
    const az = cam.z + o.z;
    const ring = ringAt(ax, az);
    if (ring < 1 || ring > 3) return 0;
    const ci = Math.floor(ax / 8000);
    const cj = Math.floor(az / 8000);
    return hash2(CONFIG.game.seed, ci, cj, 18) < 0.35 ? 1 : 0;
  }

  private neonT = 0;
  private neonW = 0;
  private neon(): number {
    this.neonT -= 1;
    if (this.neonT <= 0) {
      this.neonT = 60;
      try {
        this.neonW = this.host.waterKind === 'lake' ? (this.ctx.terrain?.biomeWeightNear?.('neon', 1) ?? 0) : 0;
      } catch {
        this.neonW = 0;
      }
    }
    return this.neonW;
  }

  private recentre(nx: number, nz: number): void {
    const res = this.res;
    const cell = this.size / res;
    const di = Math.round((nx - this.ox) / cell);
    const dj = Math.round((nz - this.oz) / cell);
    const d = this.data;
    if (Math.abs(di) >= res || Math.abs(dj) >= res) d.fill(0);
    else if (di || dj) {
      // copy in an order that never reads a cell already overwritten
      const jStart = dj >= 0 ? 0 : res - 1;
      const jStep = dj >= 0 ? 1 : -1;
      const iStart = di >= 0 ? 0 : res - 1;
      const iStep = di >= 0 ? 1 : -1;
      for (let j = jStart; j >= 0 && j < res; j += jStep) {
        const sj = j + dj;
        for (let i = iStart; i >= 0 && i < res; i += iStep) {
          const si = i + di;
          d[j * res + i] = si >= 0 && si < res && sj >= 0 && sj < res ? d[sj * res + si] : 0;
        }
      }
    }
    this.ox = nx;
    this.oz = nz;
    this.dirty = true;
  }

  private decay(dt: number): void {
    const k = Math.exp(-dt / 4);
    const d = this.data;
    let any = false;
    for (let i = 0; i < d.length; i++) {
      const v = d[i];
      if (v <= 0) continue;
      const nv = v * k - 0.0015;
      d[i] = nv > 0 ? nv : 0;
      any = true;
    }
    this.any = any;
    this.dirty = true;
  }

  private annulus(x: number, z: number, r: number, wdt: number, k: number): void {
    const res = this.res;
    const cell = this.size / res;
    const cx = (x - this.ox) / cell;
    const cz = (z - this.oz) / cell;
    const rc = r / cell;
    const wc = Math.max(1, wdt / cell);
    const R = rc + wc;
    const i0 = Math.max(0, Math.floor(cx - R));
    const i1 = Math.min(res - 1, Math.ceil(cx + R));
    const j0 = Math.max(0, Math.floor(cz - R));
    const j1 = Math.min(res - 1, Math.ceil(cz + R));
    const d = this.data;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const dd = Math.sqrt((i - cx) * (i - cx) + (j - cz) * (j - cz));
        const q = Math.abs(dd - rc) / wc;
        if (q >= 1) continue;
        const v = k * (1 - q);
        const idx = j * res + i;
        if (v > d[idx]) d[idx] = v;
      }
    this.dirty = true;
    this.any = true;
  }

  /** The player's plane skimming (< 3 m) / anything the player drives in the water: a stamp every 4 m. */
  private wakes(): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus;
    if (!f) return;
    const lvl = this.host.waterLevel;
    const plane = ctx.game.mode === 'plane';
    const st = ctx.planes?.state as { altitudeAgl?: number; type?: string } | undefined;
    const near = plane ? f.y - lvl < 3.5 : Math.abs(f.y - lvl) < 2.5;
    if (!near || this.host.ground(f.x, f.z) > lvl - 0.4) {
      this.lastWake.x = NaN;
      return;
    }
    if (this.lastWake.x === this.lastWake.x && this.lastWake.distanceToSquared(f) < 16) return;
    const span = plane ? (st?.type === 'jumbo' ? 64 : st?.type === 'airliner' ? 36 : st?.type === 'bizjet' ? 18 : 12) : 4;
    // fill the gap from the last stamp in 4 m steps
    if (this.lastWake.x === this.lastWake.x) {
      const L = Math.sqrt(this.lastWake.distanceToSquared(f));
      const steps = Math.min(40, Math.floor(L / 4));
      for (let s = 1; s <= steps; s++) {
        this.v.lerpVectors(this.lastWake, f, s / (steps + 1));
        this.stamp(this.v.x, this.v.z, span * 0.5, 0.8);
      }
    }
    this.stamp(f.x, f.z, span * 0.5, 0.85);
    this.lastWake.copy(f);
  }

  private fishAndLeviathan(dt: number, realDt: number, cam: THREE.Vector3): void {
    const h = this.host;
    this.fishMat.uniforms.uLevel.value = h.waterLevel;
    const flee = BIOLUM_UNIFORMS.uBioFlee.value;
    const f = this.ctx.control?.active?.focus ?? cam;
    flee.set(f.x, f.z, 0, Math.abs(f.y - h.waterLevel) < 60 ? 40 : 0);
    // schools: 2 (Medium) / 3 (High) placed around the camera over water, re-placed when left behind
    const n = h.qLevel >= 2 ? 3 : h.qLevel >= 1 ? 2 : 0;
    this.schoolT -= realDt;
    for (let i = 0; i < 3; i++) {
      const S = this.schools[i];
      if (i >= n) {
        S.w = 0;
        continue;
      }
      const far = (S.x - cam.x) ** 2 + (S.y - cam.z) ** 2 > 380 * 380;
      if ((S.w <= 0 || far) && this.schoolT <= 0) {
        this.schoolT = 0.5;
        const a = Math.random() * Math.PI * 2;
        const d = 80 + Math.random() * 180;
        const x = cam.x + Math.cos(a) * d;
        const z = cam.z + Math.sin(a) * d;
        if (h.ground(x, z) < h.waterLevel - 3) S.set(x, z, 18 + Math.random() * 22, 1);
        else S.w = 0;
      }
    }
    // the leviathan: every 4–8 min over deep glowing water within 1 km, 40 s
    const L = BIOLUM_UNIFORMS.uLevi.value;
    if (this.leviLife > 0) {
      this.leviLife -= dt;
      const sp = this.leviDive > 0 ? 6 : 2.2;
      this.leviHead += Math.sin(this.leviLife * 0.13) * 0.012 * dt;
      L.x += Math.sin(this.leviHead) * sp * dt;
      L.y += Math.cos(this.leviHead) * sp * dt;
      L.z = this.leviHead;
      const fade = Math.min(1, (40 - this.leviLife) / 4, this.leviLife / 4);
      if (this.leviDive > 0) {
        this.leviDive -= dt;
        L.w = Math.max(0, fade * (this.leviDive / 3));
        if (this.leviDive <= 0) this.leviLife = 0;
      } else L.w = fade;
      if (this.leviLife <= 0) L.w = 0;
    } else {
      L.w = 0;
      this.leviT -= dt;
      if (this.leviT <= 0) {
        this.leviT = 240 + Math.random() * 240;
        this.spawnLeviathan(false);
      }
    }
  }

  /** A leviathan glides under the surface near the camera now (deep water within 1 km). Returns false when none fits. */
  spawnLeviathan(force: boolean): boolean {
    const h = this.host;
    const cam = this.ctx.engine.camera.position;
    for (let k = 0; k < 8; k++) {
      const a = Math.random() * Math.PI * 2;
      const d = force ? 60 + Math.random() * 120 : 150 + Math.random() * 800;
      const x = cam.x + Math.cos(a) * d;
      const z = cam.z + Math.sin(a) * d;
      if (h.ground(x, z) > h.waterLevel - 15) continue;
      const L = BIOLUM_UNIFORMS.uLevi.value;
      this.leviHead = Math.atan2(cam.x - x, cam.z - z) + (Math.random() - 0.5) * 1.2;
      L.set(x, z, this.leviHead, 0);
      this.leviLife = 40;
      this.leviDive = 0;
      this.stats.leviathans++;
      return true;
    }
    return false;
  }

  /** Something big hit the water: on top of the leviathan → it dives with a glow swirl. */
  private leviathanHit(p: THREE.Vector3, energy: number): void {
    const L = BIOLUM_UNIFORMS.uLevi.value;
    if (this.leviLife <= 0 || this.leviDive > 0 || L.w < 0.2) return;
    if ((p.x - L.x) ** 2 + (p.z - L.y) ** 2 > 80 * 80 || energy < 1e6) return;
    this.leviDive = 3;
    for (let i = 0; i < 3; i++) this.ring(L.x, L.y, 3 + i, 12 + i * 6, 1);
  }

  get leviathanOn(): boolean {
    return this.leviLife > 0;
  }

  get schoolsOn(): number {
    let n = 0;
    for (const s of this.schools) if (s.w > 0) n++;
    return this.fishMesh.visible ? n : 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.tex.dispose();
    this.dropMesh.geometry.dispose();
    this.fishMesh.geometry.dispose();
    this.dropMat.dispose();
    this.fishMat.dispose();
  }
}
