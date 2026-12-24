import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { WATER_COLORS } from '../../world/env/waterColors';
import type { WaterRingOpts } from './types';

/** Ring slots (the shader's uniform arrays). Quality caps how many are used (low 2 · medium 4 · high 8). */
export const RING_MAX = 8;
const SEG = 64;
/** Radial rows across one ring, in half widths (asymmetric: the front is steeper, see profile()). */
const ROWS = [-2.4, -1.1, -0.35, 0, 0.35, 1.0, 2.0];
const NR = ROWS.length;
/** FR-0026: bearings per ring centre on which the distance to the bank is measured (every 2nd segment). */
const BEAR = 32;
/** Water lookups per frame for all rings together (~10 µs each; a new ring near the shore needs a few hundred). */
const PROBES = 64;
const COS = new Float32Array(BEAR);
const SIN = new Float32Array(BEAR);
for (let i = 0; i < BEAR; i++) {
  COS[i] = Math.cos((i / BEAR) * Math.PI * 2);
  SIN[i] = Math.sin((i / BEAR) * Math.PI * 2);
}

/** Is there water (of about this level) at a LOCAL point? */
export type WetTest = (x: number, z: number, level: number) => boolean;

const VERT = /* glsl */ `
uniform vec4 uRA[${RING_MAX}]; // centre x, centre z (fx root space), water y, birth time
uniform vec4 uRB[${RING_MAX}]; // amplitude, width, speed, life (amplitude 0 = free slot)
uniform vec4 uRC[${RING_MAX}]; // r0, kind (0 wave, 1 hole), hole radius, bank site
uniform vec4 uRM[${(RING_MAX * BEAR) / 4}]; // FR-0026: per site, metres of open water on each bearing
uniform float uT;
attribute vec2 aIdx; // ring, segment
varying vec2 vBank; // radius here, radius of the bank on this bearing
float bank(int site, int j) {
  vec4 v = uRM[site * ${BEAR / 4} + j / 4];
  int c = j - (j / 4) * 4;
  return c == 0 ? v.x : c == 1 ? v.y : c == 2 ? v.z : v.w;
}
varying vec3 vN;
varying vec3 vW;
varying vec4 vInfo; // t (row in widths), crest height A, kind, height here
#include <fog_pars_vertex>
void main() {
  int i = int(aIdx.x + 0.5);
  vec4 A = uRA[i];
  vec4 B = uRB[i];
  vec4 C = uRC[i];
  float age = uT - A.w;
  if (B.x <= 0.0 || age < 0.0 || age > B.w) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }
  float ca = position.x;
  float sa = position.z;
  float t = position.y;
  float R, w, amp, h, dh;
  if (C.y > 0.5) {
    // a hole punched in the sea: opens, holds, collapses
    float oc = smoothstep(0.0, 0.8, age) * (1.0 - smoothstep(B.w - 1.6, B.w, age));
    R = max(0.5, C.z * oc);
    w = R / 2.4;
    amp = C.z * 0.06 * oc;
    float u = (t - 0.6) * 2.0;
    h = amp * exp(-u * u);
    dh = h * (-4.0 * u) / w;
  } else {
    float x = age / B.w;
    float fade = pow(1.0 - x, 1.5) * smoothstep(0.0, 0.25, age);
    R = C.x + B.z * age;
    w = B.y * (1.0 + 0.08 * age);
    amp = B.x * fade * sqrt((C.x + B.y) / (R + B.y));
    float k = t > 0.0 ? 1.3 : 1.0;
    float tt = t * k;
    h = amp * exp(-tt * tt);
    dh = h * (-2.0 * tt * k) / w;
  }
  float rr = max(0.0, R + t * w);
  int seg = int(aIdx.y + 0.5);
  int j0 = (seg / 2) % ${BEAR};
  int j1 = (seg % 2 == 1) ? (j0 + 1) % ${BEAR} : j0;
  int site = int(C.w + 0.5);
  vBank = vec2(rr, min(bank(site, j0), bank(site, j1)));
  vec4 wp = modelMatrix * vec4(A.x + ca * rr, A.z, A.y + sa * rr, 1.0);
  float dist = length(cameraPosition - wp.xyz);
  wp.y += h + (C.y > 0.5 ? 0.5 : 0.06) + 0.0015 * dist;
  vN = normalize(vec3(-ca * dh, 1.0, -sa * dh));
  vW = wp.xyz;
  vInfo = vec4(t, amp, C.y, h);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const FRAG = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uDeep;
uniform vec3 uMid;
uniform float uTime;
uniform float uFoam;
varying vec3 vN;
varying vec3 vW;
varying vec4 vInfo;
varying vec2 vBank;
#include <fog_pars_fragment>
float h21(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float vn2(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec3 n = normalize(vN);
  vec3 V = normalize(cameraPosition - vW);
  vec3 L = normalize(uSunDir);
  float diff = max(dot(n, L), 0.0);
  float day = 1.0 - 0.78 * uNight;
  float t = vInfo.x;
  float amp = vInfo.y;
  float h = vInfo.w;
  vec3 sky = vec3(0.72, 0.85, 0.95) * day;
  vec3 col;
  float a;
  // foam noise in world space (moves with the water, not the ring)
  float nz = vn2(vW.xz * 0.35 + uTime * 0.6) * 0.6 + vn2(vW.xz * 1.3 - uTime * 0.9) * 0.4;
  if (vInfo.z > 0.5) {
    // the hole: a dark funnel (shaded by how far down the wall), a foaming rim
    float wall = smoothstep(-2.4, 0.4, t);
    col = mix(vec3(0.004, 0.02, 0.035), uDeep * 0.55, wall * wall) * (0.6 + 0.4 * diff) * day;
    float rim = smoothstep(0.15, 0.9, h / max(0.5, amp)) * (0.55 + 0.45 * nz);
    col = mix(col, vec3(0.93, 0.96, 0.98) * (0.45 + 0.55 * diff * uSunColor) * day, rim);
    a = t < 0.6 ? 1.0 : clamp(h / max(0.3, amp * 0.35), 0.0, 1.0);
  } else {
    vec3 base = mix(uDeep, uMid, 0.35 + 0.65 * clamp(n.y * 1.2 - 0.2 + diff * 0.3, 0.0, 1.0));
    col = base * (0.38 + 0.62 * diff * uSunColor) * day;
    float fres = pow(1.0 - max(dot(n, V), 0.0), 4.0);
    col = mix(col, sky, clamp(fres * 0.65, 0.0, 0.65));
    vec3 Rf = reflect(-L, n);
    col += uSunColor * pow(max(dot(Rf, V), 0.0), 90.0) * 1.6 * day;
    // crest foam: where the wave is steep and high (big waves only)
    float steep = clamp(amp * 4.0 / max(1.0, 6.0 + abs(t) * 4.0), 0.0, 1.0);
    float crest = exp(-t * t * 3.0) * steep * uFoam;
    float foam = smoothstep(0.25, 0.75, crest * (0.55 + 0.75 * nz));
    col = mix(col, vec3(0.95, 0.97, 1.0) * (0.5 + 0.5 * diff * uSunColor) * day, foam);
    a = clamp(h / max(0.05, 0.32 * amp), 0.0, 1.0);
    a = max(a * 0.92, foam);
    // T7 hook (FR-0013): a crest rolling under a low camera must not cover the frame
    a *= smoothstep(3.0, 24.0, distance(cameraPosition, vW));
  }
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogF = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    col = mix(col, fogColor, fogF);
  #endif
  // FR-0026: the wave dies at the bank, never on the lawn behind it
  a *= 1.0 - smoothstep(vBank.y - clamp(vBank.y * 0.25, 0.5, 4.0), vBank.y, vBank.x);
  if (a < 0.01) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * F09 ring waves: ONE mesh with up to 8 rings (64 segments × 6 radial strips), every ring a travelling Gaussian bump
 * computed in the vertex shader from (age, speed, amplitude, width); crest foam, normal tilt for the sun, alpha only
 * where the water rises (the flat edges vanish into the sea). Also the nuke's hole (kind 1). Lives in the fx root
 * (core shifts the root on origin moves; centres are stored in root space). Hidden when no ring lives: 0 draw calls.
 */
export class WaterRings {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly A: THREE.Vector4[] = [];
  private readonly B: THREE.Vector4[] = [];
  private readonly C: THREE.Vector4[] = [];
  /** FR-0026 bank sites (one per centre, shared by the rings of one impact): open water found so far per bearing (m). */
  private readonly M: THREE.Vector4[] = [];
  private readonly open = new Float32Array(RING_MAX * BEAR);
  /** 1 = the bank was found there (`open` is final). */
  private readonly shut = new Uint8Array(RING_MAX * BEAR);
  private probeHead = 0;
  /** Usable slots (quality). */
  max = 4;
  /** Rings alive at the last update. */
  live = 0;
  private warm = 0;
  private now = 0;

  constructor(private readonly root: THREE.Object3D, private readonly wet: WetTest) {
    for (let i = 0; i < (RING_MAX * BEAR) / 4; i++) this.M.push(new THREE.Vector4());
    for (let i = 0; i < RING_MAX; i++) {
      this.A.push(new THREE.Vector4());
      this.B.push(new THREE.Vector4());
      this.C.push(new THREE.Vector4());
    }
    const cols = SEG + 1;
    const nV = RING_MAX * cols * NR;
    const pos = new Float32Array(nV * 3);
    const idxA = new Float32Array(nV * 2);
    let v = 0;
    for (let r = 0; r < RING_MAX; r++) {
      for (let k = 0; k < cols; k++) {
        const a = (k / SEG) * Math.PI * 2;
        for (let j = 0; j < NR; j++) {
          pos[v * 3] = Math.cos(a);
          pos[v * 3 + 1] = ROWS[j];
          pos[v * 3 + 2] = Math.sin(a);
          idxA[v * 2] = r;
          idxA[v * 2 + 1] = k;
          v++;
        }
      }
    }
    const idx = new Uint16Array(RING_MAX * SEG * (NR - 1) * 6);
    let o = 0;
    for (let r = 0; r < RING_MAX; r++) {
      const base = r * cols * NR;
      for (let k = 0; k < SEG; k++) {
        for (let j = 0; j < NR - 1; j++) {
          const a0 = base + k * NR + j;
          const a1 = a0 + 1;
          const b0 = a0 + NR;
          const b1 = b0 + 1;
          idx[o++] = a0;
          idx[o++] = b0;
          idx[o++] = a1;
          idx[o++] = a1;
          idx[o++] = b0;
          idx[o++] = b1;
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aIdx', new THREE.BufferAttribute(idxA, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      name: 'waterfx-rings',
      uniforms: {
        uRA: { value: this.A },
        uRB: { value: this.B },
        uRC: { value: this.C },
        uRM: { value: this.M },
        uT: { value: 0 },
        uTime: GLOBAL_UNIFORMS.uTime,
        uSunDir: GLOBAL_UNIFORMS.uSunDir,
        uSunColor: GLOBAL_UNIFORMS.uSunColor,
        uNight: GLOBAL_UNIFORMS.uNight,
        uDeep: { value: WATER_COLORS.deep },
        uMid: { value: WATER_COLORS.mid },
        uFoam: { value: 1 },
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo, this.mat);
    mesh.name = 'waterfx-rings';
    mesh.frustumCulled = false;
    mesh.renderOrder = 8; // under the particle pools: spray draws over the wave
    mesh.castShadow = mesh.receiveShadow = false;
    mesh.visible = false;
    mesh.userData.warmup = true;
    mesh.userData.owner = 'waterfx';
    this.mesh = mesh;
  }

  /** Draw the (empty) mesh for a few frames so its program exists before the first ring. */
  warmup(frames: number): void {
    this.warm = Math.max(this.warm, frames);
  }

  setFoam(k: number): void {
    this.mat.uniforms.uFoam.value = k;
  }

  /** Crest height a slot would have now (importance when a new ring needs a slot). */
  private ampNow(i: number): number {
    const B = this.B[i];
    if (B.x <= 0) return 0;
    const age = this.now - this.A[i].w;
    if (age > B.w) return 0;
    if (this.C[i].y > 0.5) return 1e6; // a live hole is never evicted by a ring
    if (age < 0) return B.x;
    const R = this.C[i].x + B.z * age;
    return B.x * Math.pow(1 - age / B.w, 1.5) * Math.sqrt((this.C[i].x + B.y) / (R + B.y));
  }

  /** A ring wave (LOCAL centre). False when every usable slot holds a bigger ring. */
  add(o: WaterRingOpts, now: number): boolean {
    this.now = now;
    const rp = this.root.position;
    const x = o.x - rp.x;
    const z = o.z - rp.z;
    const t0 = now + (o.delay ?? 0);
    // the same impact twice (blast splash + event): keep one ring, the bigger
    for (let i = 0; i < this.max; i++) {
      const A = this.A[i];
      const B = this.B[i];
      if (B.x <= 0 || this.C[i].y > 0.5) continue;
      const dt = t0 - A.w;
      if (dt < -0.05 || dt > 0.35) continue;
      const dx = A.x - x;
      const dz = A.y - z;
      if (dx * dx + dz * dz > Math.max(25, B.y * B.y * 4)) continue;
      if (o.amp > B.x) {
        B.set(o.amp, Math.max(B.y, o.width), Math.max(B.z, o.speed), Math.max(B.w, o.life));
        this.C[i].x = Math.max(this.C[i].x, o.r0 ?? 0);
      }
      return true;
    }
    let best = -1;
    let low = Infinity;
    for (let i = 0; i < this.max; i++) {
      const a = this.ampNow(i);
      if (a < low) {
        low = a;
        best = i;
      }
    }
    if (best < 0 || (low > 0 && low >= o.amp)) return false;
    this.A[best].set(x, z, o.waterY, t0);
    this.B[best].set(Math.max(0.01, o.amp), Math.max(0.5, o.width), Math.max(0, o.speed), Math.max(0.5, o.life));
    this.C[best].set(Math.max(0, o.r0 ?? 0), 0, 0, this.site(best, x, z));
    return true;
  }

  /** The nuke's hole in the sea (LOCAL centre): opens, holds `life` s, collapses. Takes any slot. */
  hole(x: number, z: number, waterY: number, radius: number, life: number, now: number): void {
    this.now = now;
    let best = 0;
    let low = Infinity;
    for (let i = 0; i < this.max; i++) {
      const a = this.C[i].y > 0.5 && this.B[i].x > 0 && now - this.A[i].w < this.B[i].w ? Infinity : this.ampNow(i);
      if (a < low) {
        low = a;
        best = i;
      }
    }
    const rp = this.root.position;
    this.A[best].set(x - rp.x, z - rp.z, waterY, now);
    this.B[best].set(1, 1, 0, life);
    this.C[best].set(0, 1, radius, this.site(best, x - rp.x, z - rp.z));
  }

  /** Per frame (fx clock). */
  update(now: number): void {
    this.now = now;
    let n = 0;
    for (let i = 0; i < RING_MAX; i++) {
      const B = this.B[i];
      if (B.x <= 0) continue;
      if (i >= this.max || now - this.A[i].w > B.w) {
        B.x = 0;
        continue;
      }
      n++;
    }
    this.live = n;
    if (n > 0) this.probeBanks();
    this.mat.uniforms.uT.value = now;
    this.mesh.visible = n > 0 || this.warm > 0;
    if (this.warm > 0) this.warm--;
  }

  /**
   * Ring height (m) and its rate (m/s) at a LOCAL point — what floating things ride (closed form, no allocation).
   * Holes count as a dip of their rim profile only.
   */
  waveAt(x: number, z: number, out: { h: number; dhdt: number }): { h: number; dhdt: number } {
    out.h = 0;
    out.dhdt = 0;
    if (this.live <= 0) return out;
    const rp = this.root.position;
    const px = x - rp.x;
    const pz = z - rp.z;
    for (let i = 0; i < this.max; i++) {
      const B = this.B[i];
      if (B.x <= 0 || this.C[i].y > 0.5) continue;
      const A = this.A[i];
      const age = this.now - A.w;
      if (age < 0 || age > B.w) continue;
      const d = Math.sqrt((px - A.x) * (px - A.x) + (pz - A.y) * (pz - A.y));
      if (d > this.openAt(i, px - A.x, pz - A.y)) continue; // behind the bank: no wave
      const h0 = this.profile(i, d, age);
      if (h0 === 0 && this.profile(i, d, age + 0.1) === 0) continue;
      out.h += h0;
      out.dhdt += (this.profile(i, d, age + 0.05) - h0) / 0.05;
    }
    return out;
  }

  /** CPU mirror of the vertex shader's wave profile (kind 0). */
  private profile(i: number, d: number, age: number): number {
    const B = this.B[i];
    const C = this.C[i];
    if (age < 0 || age > B.w) return 0;
    const x = age / B.w;
    const s = Math.min(1, Math.max(0, age / 0.25));
    const fade = Math.pow(1 - x, 1.5) * s * s * (3 - 2 * s);
    const R = C.x + B.z * age;
    const w = B.y * (1 + 0.08 * age);
    const t = (d - R) / w;
    if (t < -3 || t > 3) return 0;
    const tt = t > 0 ? t * 1.3 : t;
    return B.x * fade * Math.sqrt((C.x + B.y) / (R + B.y)) * Math.exp(-tt * tt);
  }

  // ─────────────────────────────── FR-0026: banks ───────────────────────────────

  /** The bank site of a new ring in `slot` (root-space centre): a live ring's with the same centre, else a fresh one. */
  private site(slot: number, x: number, z: number): number {
    let used = 0;
    for (let i = 0; i < RING_MAX; i++) {
      if (i === slot || this.B[i].x <= 0) continue;
      const A = this.A[i];
      const s = this.C[i].w;
      if (Math.abs(A.x - x) < 0.5 && Math.abs(A.y - z) < 0.5 && Math.abs(A.z - this.A[slot].z) < 0.5) return s;
      used |= 1 << s;
    }
    let s = 0;
    while (s < RING_MAX - 1 && used & (1 << s)) s++;
    this.open.fill(0, s * BEAR, (s + 1) * BEAR);
    this.shut.fill(0, s * BEAR, (s + 1) * BEAR);
    for (let k = 0; k < BEAR / 4; k++) this.M[(s * BEAR) / 4 + k].set(0, 0, 0, 0);
    return s;
  }

  /** Feel outwards ahead of every ring, a few lookups per frame: what is not known to be water yet is not drawn. */
  private probeBanks(): void {
    let left = PROBES;
    const rp = this.root.position;
    this.probeHead = (this.probeHead + 1) % RING_MAX;
    for (let n = 0; n < RING_MAX && left > 0; n++) {
      const i = (this.probeHead + n) % RING_MAX;
      const B = this.B[i];
      if (B.x <= 0) continue;
      const A = this.A[i];
      const C = this.C[i];
      const age = Math.min(B.w, Math.max(0, this.now - A.w) + 0.5);
      // the outer edge half a second from now
      const need = C.y > 0.5 ? C.z * 1.9 : C.x + B.z * age + 2 * B.y * (1 + 0.08 * age);
      const s0 = C.w * BEAR;
      const cx = A.x + rp.x, cz = A.y + rp.z;
      let more = true;
      while (more && left > 0) {
        more = false;
        for (let k = 0; k < BEAR && left > 0; k++) {
          const at = s0 + k;
          if (this.shut[at] || this.open[at] >= need) continue;
          let lo = this.open[at];
          let hi = lo + Math.min(8, Math.max(1.5, lo * 0.15));
          left--;
          if (this.wet(cx + COS[k] * hi, cz + SIN[k] * hi, A.z)) {
            lo = hi;
            more = true;
          } else {
            for (let b = 0; b < 4; b++) {
              const mid = (lo + hi) / 2;
              left--;
              if (this.wet(cx + COS[k] * mid, cz + SIN[k] * mid, A.z)) lo = mid;
              else hi = mid;
            }
            this.shut[at] = 1;
          }
          this.open[at] = lo;
          this.M[at >> 2].setComponent(at & 3, lo);
        }
      }
    }
  }

  /** Open water (m) from ring i's centre toward (dx, dz), as far as it is known. */
  private openAt(i: number, dx: number, dz: number): number {
    const k = Math.round((Math.atan2(dz, dx) / (Math.PI * 2)) * BEAR + BEAR) % BEAR;
    return this.open[this.C[i].w * BEAR + k];
  }

  /** Distance (m) from ring i's centre to its bank toward (dx, dz); Infinity while only water was found. */
  bankAt(i: number, dx: number, dz: number): number {
    const k = Math.round((Math.atan2(dz, dx) / (Math.PI * 2)) * BEAR + BEAR) % BEAR;
    const at = this.C[i].w * BEAR + k;
    return this.shut[at] ? this.open[at] : Infinity;
  }

  /** Front radius (m) and LOCAL centre of a live ring (for shore checks); false when the slot is empty. */
  ring(i: number, out: { x: number; z: number; y: number; r: number; amp: number; age: number }): boolean {
    const B = this.B[i];
    if (i >= this.max || B.x <= 0 || this.C[i].y > 0.5) return false;
    const A = this.A[i];
    const age = this.now - A.w;
    if (age < 0 || age > B.w) return false;
    const rp = this.root.position;
    out.x = A.x + rp.x;
    out.z = A.y + rp.z;
    out.y = A.z;
    out.r = this.C[i].x + B.z * age;
    out.amp = this.ampNow(i);
    out.age = age;
    return true;
  }

  clear(): void {
    for (let i = 0; i < RING_MAX; i++) this.B[i].x = 0;
    this.live = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
