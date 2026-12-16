import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import type { AshPuffs } from './AshPuffs';
import { EC } from './config';
import type { VolcanoRec } from './types';
import { newWaterInfo } from '../../terrain/gen/water';
import { groundAbs } from './volcanoes';

/**
 * E01-b · the island surprise: a paroxysm (or `eruption flank`) drops the volcano's sea-facing flank into the sea.
 * The head scarp cracks (dust jets, a crack, the director lines up on the shore), then a 400 m wide slab of rock
 * chunks lets go: it rides the old flank surface (sampled before W06 cuts the scar under it), accelerates down the
 * slope (g·(sinθ − μcosθ), μ grows toward the back so the slab stretches), breaks up and tumbles, spreads sideways,
 * and pours into the sea: giant splashes, a spray dome, the water dipping where it went in (O01 dip), a glowing
 * steaming hot spot, then the tsunami leaves (`onWave`: E04 when it lands, else the local ring) and the debris
 * deposit pokes out of the sea as new hummocky islets (W06 mounds). The bare scar glows and steams for a minute.
 * Everything ABSOLUTE (no origin bookkeeping); ONE instanced draw (custom rock shader with the terrain's far squash
 * + haze), visible only while a slide runs.
 */

const CAP = 112;
const NPMAX = 160;

export const ROCK_VS = /* glsl */ `
attribute vec4 aRock; // albedo rgb, heat
varying vec3 vN;
varying vec3 vObj;
varying vec4 vRock;
varying float vDist;
varying float vY;
${FAR_SQUASH_PARS}
void main() {
  mat4 im = mat4(1.0);
  #ifdef USE_INSTANCING
    im = instanceMatrix;
  #endif
  vec4 wp = modelMatrix * im * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(im) * normal);
  vObj = position;
  vRock = aRock;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  vY = wp.y;
  gl_Position = projectionMatrix * farSquash(mv);
}`;

export const ROCK_FS = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uTime;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vN;
varying vec3 vObj;
varying vec4 vRock;
varying float vDist;
varying float vY;
${HAZE_AMOUNT_PARS}
float h3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float vn(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h3(i), h3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 0.0)), h3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(h3(i + vec3(0.0, 0.0, 1.0)), h3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 1.0)), h3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
void main() {
  vec3 n = normalize(vN);
  float day = 1.0 - 0.85 * uNight;
  float lam = max(0.0, dot(n, uSunDir)) * day;
  vec3 amb = mix(vec3(0.26, 0.24, 0.32), vec3(0.52, 0.56, 0.7), 0.5 + 0.5 * n.y) * (0.3 + 0.7 * day);
  float grain = vn(vObj * 3.1 + vRock.rgb * 7.0) * 0.5 + vn(vObj * 9.0) * 0.25;
  vec3 col = vRock.rgb * (0.78 + 0.44 * grain) * (amb + uSunColor * lam * 1.05);
  float heat = vRock.w;
  if (heat > 0.01) {
    // the slab's hot interior: glowing cracks that pulse (stronger at night)
    float k = vn(vObj * 2.4 + 5.0) * 0.65 + vn(vObj * 5.7 - 3.0) * 0.35;
    float crack = 1.0 - smoothstep(0.02, 0.085, abs(k - 0.52));
    float pulse = 0.8 + 0.2 * sin(uTime * 5.0 + k * 19.0);
    col += vec3(1.0, 0.33, 0.07) * crack * pulse * heat * (0.6 + 2.0 * uNight);
  }
  float hz = hazeAmount(vDist, cameraPosition.y, vY, uFogFar);
  col = mix(col, uFogColor, hz);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/** A lumpy block, radius ≈ 1 (scaled per chunk into a slab piece), flat-shaded facets (80 triangles). */
export function blockGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, 1);
  const pos = g.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    // squarer than a sphere (a broken block), deterministic jitter per direction
    const k = 1 + 0.16 * Math.sin(v.x * 7.1 + v.y * 3.3) * Math.cos(v.z * 5.7 - v.x * 2.1);
    const sq = (c: number) => Math.sign(c) * Math.pow(Math.abs(c), 0.7);
    pos.setXYZ(i, sq(v.x) * k, sq(v.y) * k * 0.9, sq(v.z) * k);
  }
  g.computeVertexNormals();
  return g;
}

/** Basalt, ash grey, red scoria, pale hydrothermal clay (linear RGB). */
const PALETTE = [
  [0.13, 0.12, 0.115],
  [0.2, 0.185, 0.175],
  [0.33, 0.31, 0.29],
  [0.3, 0.16, 0.11],
  [0.46, 0.42, 0.35],
];

interface Chunk {
  on: boolean;
  /** Lateral position (× width, −0.5 … 0.5) and distance along the slide line from the crater (m). */
  u: number;
  s: number;
  s0: number;
  v: number;
  mu: number;
  /** Half extents (m) and centre height above the (old) surface. */
  hx: number;
  hy: number;
  hz: number;
  lift: number;
  yaw: number;
  ang: number;
  spin: number;
  /** Seconds in the water (−1 = dry). */
  wet: number;
  r: number;
  g: number;
  b: number;
  heat: number;
  steamAcc: number;
}

export interface SlideStatus {
  phase: string;
  volcano: string;
  chunks: number;
  inWater: number;
  frontSpeed: number;
  frontRun: number;
  waveA0: number;
  islets: number;
  reason: string;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _v = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const rr = (a: number, b: number): number => a + Math.random() * (b - a);

export class FlankSlide {
  readonly mesh: THREE.InstancedMesh;
  private geo: THREE.BufferGeometry;
  private mat: THREE.ShaderMaterial;
  private aRock: THREE.InstancedBufferAttribute;
  phase: 'idle' | 'plan' | 'armed' | 'slide' | 'settle' = 'idle';
  private rec: VolcanoRec | null = null;
  private reason = '';
  /** Seconds since start() (game time) / since the slab let go. */
  private t = 0;
  private tGo = 0;
  /** ABSOLUTE crater, unit slide direction (XZ), unit across (right of it). */
  private ox = 0;
  private oz = 0;
  private dx = 0;
  private dz = 1;
  private qx = 1;
  private qz = 0;
  private W = 400;
  private T = 70;
  /** Head scarp, shoreline, end of the sampled profile (m from the crater along the line). */
  private s0 = 0;
  private sShore = 0;
  private sEnd = 0;
  private step = 30;
  private np = 0;
  /** Old surface heights: 3 lines (u = −0.5, 0, +0.5) × np samples from s0 − step. */
  private prof = new Float32Array(3 * NPMAX);
  private level = 0;
  private chunks: Chunk[] = [];
  private n = 0;
  private entered = 0;
  private firstWet = -1;
  private entryX = 0;
  private entryZ = 0;
  private entryN = 0;
  private entryV = 0;
  private waveDone = false;
  private waveA0 = 0;
  private isletsAt = -1;
  private islets = 0;
  private crackDone = false;
  private splashT = 0;
  private bigSplashes = 0;
  private dustAcc = 0;
  private dipSlot = -1;
  private dipT = -1;
  private jobGen = 0;
  private hintX = 0;
  private hintZ = 0;
  private quick = false;
  private frontV = 0;
  private frontRun = 0;
  /** The sea took the slab: the tsunami source (ABSOLUTE entry, A0 m, water level). */
  onWave: ((ax: number, az: number, A0: number, level: number) => void) | null = null;
  /** The first chunks hit the water (ABSOLUTE): pumice rafts, F03… */
  onEntry: ((ax: number, az: number) => void) | null = null;
  private wi = newWaterInfo();

  constructor(private ctx: GameContext, private puffs: AshPuffs) {
    this.geo = blockGeometry();
    this.aRock = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('aRock', this.aRock);
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'eruption.slide',
      vertexShader: ROCK_VS,
      fragmentShader: ROCK_FS,
      uniforms: {
        uSunDir: G.uSunDir,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
        uTime: G.uTime,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
    });
    const m = (this.mesh = new THREE.InstancedMesh(this.geo, this.mat, CAP));
    m.name = 'eruption.slide';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.frustumCulled = false;
    m.count = 0;
    m.visible = false;
    m.userData.noOriginShift = true;
    for (let i = 0; i < CAP; i++) {
      this.chunks.push({ on: false, u: 0, s: 0, s0: 0, v: 0, mu: 0, hx: 1, hy: 1, hz: 1, lift: 0, yaw: 0, ang: 0, spin: 0, wet: -1, r: 0.2, g: 0.2, b: 0.2, heat: 0, steamAcc: 0 });
    }
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: this.geo }]);
  }

  get active(): boolean {
    return this.phase !== 'idle';
  }

  /**
   * Plan a flank collapse on `rec` (the sea-facing flank; toward the hint / the camera when several face the sea).
   * quick = command (crack at once, go in 2 s). Returns false when another slide is still sliding.
   */
  start(rec: VolcanoRec, hintX = 0, hintZ = 0, quick = false): boolean {
    if (this.phase === 'plan' || this.phase === 'armed' || this.phase === 'slide') return false;
    this.hideAll();
    this.rec = rec;
    this.reason = '';
    this.phase = 'plan';
    this.t = 0;
    this.quick = quick;
    this.hintX = hintX;
    this.hintZ = hintZ;
    this.crackDone = false;
    this.waveDone = false;
    this.waveA0 = 0;
    this.firstWet = -1;
    this.entered = 0;
    this.entryN = 0;
    this.entryX = this.entryZ = 0;
    this.entryV = 0;
    this.isletsAt = -1;
    this.islets = 0;
    this.bigSplashes = 0;
    this.frontV = this.frontRun = 0;
    const gen = ++this.jobGen;
    const it = this.plan(gen);
    this.ctx.tasks.enqueue('eruption', () => {
      if (gen !== this.jobGen) return true;
      try {
        return !!it.next().done;
      } catch (err) {
        reportError('[eruption] flank plan failed', err);
        this.phase = 'idle';
        this.reason = 'plan failed';
        return true;
      }
    });
    return true;
  }

  /** Open water depth (m) at an ABSOLUTE point: seas and lakes only (a river is no place for a slab). */
  private seaDepth(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const I = this.ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, this.wi);
      return I && (I.kind === 'sea' || I.kind === 'lake') ? Math.max(0, I.depth) : 0;
    } catch {
      return 0;
    }
  }

  /** Sliced: pick the flank (16 azimuths: nearest water, on the hint's / camera's side), find the shore, sample the old surface. */
  private *plan(gen: number): Generator<void, void, void> {
    const ctx = this.ctx;
    const rec = this.rec;
    if (!rec) return;
    const R = rec.coneR;
    const reach = EC.slide.seaReach * R;
    let hx = this.hintX, hz = this.hintZ;
    const hint = hx * hx + hz * hz > 0.25;
    if (!hint) {
      const off = ctx.origin.offset;
      const c = ctx.engine.camera.position;
      hx = c.x + off.x - rec.ax;
      hz = c.z + off.z - rec.az;
      const l = Math.sqrt(hx * hx + hz * hz);
      if (l > 1) {
        hx /= l;
        hz /= l;
      } else hx = hz = 0;
    }
    let bx = 0, bz = 0, bShore = -1, bScore = Infinity;
    const N = 16;
    const s1 = Math.max(0.25 * R, rec.craterR * 1.2);
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2;
      const ux = Math.sin(a), uz = Math.cos(a);
      let shore = -1;
      let probes = 0;
      for (let s = s1; s <= reach; s += 90) {
        if (this.seaDepth(rec.ax + ux * s, rec.az + uz * s) > 1.5) {
          shore = s;
          break;
        }
        if (++probes % 24 === 0) yield;
      }
      yield;
      if (gen !== this.jobGen) return;
      if (shore < 0) continue;
      // open water beyond it (not a pond on the flank): ≥ 10 m deep within 600 m
      if (this.seaDepth(rec.ax + ux * (shore + 350), rec.az + uz * (shore + 350)) < 10 && this.seaDepth(rec.ax + ux * (shore + 600), rec.az + uz * (shore + 600)) < 10) continue;
      const toward = ux * hx + uz * hz;
      const score = shore / R - (hint ? 3 : 0.7) * toward;
      if (score < bScore) {
        bScore = score;
        bx = ux;
        bz = uz;
        bShore = shore;
      }
    }
    if (bShore < 0) {
      this.phase = 'idle';
      this.reason = 'no sea within reach of the flanks';
      return;
    }
    // refine the shoreline (± 6 m)
    let lo = Math.max(s1 - 90, bShore - 90), hi = bShore;
    for (let i = 0; i < 4; i++) {
      const m = (lo + hi) * 0.5;
      if (this.seaDepth(rec.ax + bx * m, rec.az + bz * m) > 1.5) hi = m;
      else lo = m;
    }
    const shore = hi;
    this.ox = rec.ax;
    this.oz = rec.az;
    this.dx = bx;
    this.dz = bz;
    // across = right of the slide direction (a rotation about the across axis by +θ tips the front down)
    this.qx = bz;
    this.qz = -bx;
    const sc = Math.max(0.75, Math.min(1.35, Math.sqrt(R / 1500)));
    this.W = EC.slide.width * sc;
    this.T = EC.slide.thick * sc;
    let s0 = Math.max(rec.craterR * 1.1, 0.3 * R);
    s0 = Math.max(60, Math.min(s0, shore - 300));
    this.s0 = s0;
    this.sShore = shore;
    const end = shore + Math.min(1600, 0.9 * R + 400);
    let step = 30;
    if ((end - s0) / step + 2 > NPMAX) step = (end - s0) / (NPMAX - 2);
    this.step = step;
    this.np = Math.min(NPMAX, Math.ceil((end - s0) / step) + 2);
    this.sEnd = s0 - step + (this.np - 1) * step;
    // the old surface along three lines (left, centre, right), from one step behind the head scarp
    let probes = 0;
    for (let line = 0; line < 3; line++) {
      const u = (line - 1) * 0.5 * this.W;
      for (let i = 0; i < this.np; i++) {
        const s = s0 - step + i * step;
        this.prof[line * NPMAX + i] = groundAbs(ctx, this.ox + this.dx * s + this.qx * u, this.oz + this.dz * s + this.qz * u);
        if (++probes % 16 === 0) {
          yield;
          if (gen !== this.jobGen) return;
        }
      }
    }
    // the water level at the toe (sea 0, or a big lake's level)
    const off = ctx.origin.offset;
    const tx = this.ox + this.dx * (shore + 80), tz = this.oz + this.dz * (shore + 80);
    const I = ctx.terrain?.waterInfo?.(tx - off.x, tz - off.z);
    this.level = I && I.kind !== 'none' && Number.isFinite(I.level) ? I.level : 0;
    this.phase = 'armed';
  }

  /** Old surface height (m) at distance s along the line, lateral u (× width). */
  private h(s: number, u: number): number {
    const f = Math.max(0, Math.min(this.np - 1.001, (s - (this.s0 - this.step)) / this.step));
    const i = f | 0;
    const t = f - i;
    const P = this.prof;
    const c = P[NPMAX + i] + (P[NPMAX + i + 1] - P[NPMAX + i]) * t;
    const uc = Math.max(-0.5, Math.min(0.5, u));
    const side = uc >= 0 ? 2 : 0;
    const e = P[side * NPMAX + i] + (P[side * NPMAX + i + 1] - P[side * NPMAX + i]) * t;
    return c + (e - c) * Math.abs(uc) * 2;
  }

  status(): SlideStatus {
    let live = 0, wet = 0;
    for (let i = 0; i < this.n; i++) {
      const c = this.chunks[i];
      if (!c.on) continue;
      live++;
      if (c.wet >= 0) wet++;
    }
    return {
      phase: this.phase,
      volcano: this.rec?.name ?? '',
      chunks: live,
      inWater: wet,
      frontSpeed: Math.round(this.frontV),
      frontRun: Math.round(this.frontRun),
      waveA0: Math.round(this.waveA0),
      islets: this.islets,
      reason: this.reason,
    };
  }

  update(dt: number): void {
    if (this.phase === 'idle') return;
    if (dt <= 0) return;
    this.t += dt;
    const crackAt = this.quick ? 0.3 : EC.slide.crackAt;
    const goAt = this.quick ? 2.2 : EC.slide.goAt;
    if (this.phase === 'plan') return;
    if (this.phase === 'armed') {
      if (!this.crackDone && this.t >= crackAt) this.crack(goAt - crackAt);
      if (this.t >= goAt) this.go();
      return;
    }
    this.simulate(dt);
  }

  // ── the head scarp splits ──
  private crack(lead: number): void {
    this.crackDone = true;
    const ctx = this.ctx;
    const rec = this.rec;
    if (!rec) return;
    const off = ctx.origin.offset;
    const hx = this.ox + this.dx * this.s0, hz = this.oz + this.dz * this.s0;
    const n = Math.round(10 * this.q());
    for (let k = 0; k < n; k++) {
      const u = (k / Math.max(1, n - 1) - 0.5) * this.W * 1.1;
      const x = hx + this.qx * u, z = hz + this.qz * u;
      const y = this.h(this.s0, u / this.W);
      this.puffs.puff(x - off.x, y + 20, z - off.z, this.dx * 4, rr(18, 34), this.dz * 4, rr(50, 110), 5, rr(10, 16), 0.75, 0.5, 0.25, 0.4, 1.2, 0.5);
    }
    _p.set(hx - off.x, this.h(this.s0, 0), hz - off.z);
    ctx.events.emit('wonders.sfx', { kind: 'crack', position: _p.clone(), size: 1400 });
    const d = this.camDist(hx, hz);
    if (d < 12000) ctx.cameraRig.shake(0.35 * (1 - d / 12000) + 0.1, 1.2);
    ctx.events.emit('toast', { text: `⚠ The flank of ${rec.name} is splitting off`, ms: 2400 });
    ctx.events.emit('eruption.flank', { id: rec.id, phase: 'crack', position: _p.clone(), amplitude: 0 });
    // the director lines up on the shore where the slab will hit the sea
    const sx = this.ox + this.dx * this.sShore, sz = this.oz + this.dz * this.sShore;
    const L = Math.max(200, this.sShore - this.s0);
    const a = 9.81 * EC.slide.gK * 0.35;
    const tSea = Math.sqrt((2 * L) / a);
    try {
      ctx.director?.request({ position: new THREE.Vector3(sx - off.x, this.level + 40, sz - off.z), kind: 'flank', prefer: 'wide', duration: 6, predictedAt: lead + tSea, radius: this.W * 2.5, score: 9 });
    } catch (err) {
      reportError('[eruption] director.request failed', err);
    }
  }

  // ── the slab lets go ──
  private go(): void {
    const ctx = this.ctx;
    const rec = this.rec;
    if (!rec) {
      this.phase = 'idle';
      return;
    }
    if (!this.crackDone) this.crack(0);
    this.phase = 'slide';
    this.tGo = this.t;
    const W = this.W, T = this.T;
    const L = Math.max(150, this.sShore - this.s0);
    // the scar: a W06 channel under the whole slab + the amphitheatre at its head (the slab rides the OLD surface)
    const T6 = ctx.terrain;
    if (T6?.addModifier) {
      const src = `eruption:${rec.id}:flank`;
      try {
        T6.addModifier({ kind: 'trench', ax: this.ox + this.dx * (this.s0 + W * 0.3), az: this.oz + this.dz * (this.s0 + W * 0.3), dirX: this.dx, dirZ: this.dz, len: Math.max(50, L - W * 0.3 + 60), r: W * 0.5, depth: T * 0.85, rim: 0, source: src });
        T6.addModifier({ kind: 'crater', ax: this.ox + this.dx * (this.s0 + W * 0.22), az: this.oz + this.dz * (this.s0 + W * 0.22), r: W * 0.56, depth: T * 0.9, rim: 0, source: src });
      } catch (err) {
        reportError('[eruption] flank scar failed', err);
      }
    }
    // chunks: a grid across × along (+ a smaller top layer), sizes from the grid spacing
    const low = ctx.quality.isMobile || ctx.quality.level === 'low';
    const nA = low ? Math.max(3, Math.round(EC.slide.across * 0.6)) : EC.slide.across;
    const nL = low ? Math.max(5, Math.round(EC.slide.along * 0.6)) : EC.slide.along;
    const ds = L / nL, du = 1 / nA;
    this.n = 0;
    const [mu0, mu1] = EC.slide.mu;
    const place = (u: number, s: number, hx: number, hy: number, hz: number, lift: number): void => {
      if (this.n >= CAP) return;
      const c = this.chunks[this.n++];
      c.on = true;
      c.u = u;
      c.s = c.s0 = s;
      c.v = 0;
      const back = 1 - (s - this.s0) / L; // 1 at the head scarp, 0 at the toe
      c.mu = mu0 + (mu1 - mu0) * (0.25 * Math.random() + 0.75 * back);
      c.hx = hx;
      c.hy = hy;
      c.hz = hz;
      c.lift = lift;
      c.yaw = Math.atan2(this.dx, this.dz) + rr(-0.25, 0.25);
      c.ang = 0;
      c.spin = 0;
      c.wet = -1;
      const p = PALETTE[Math.random() < 0.45 ? (Math.random() * 2) | 0 : 2 + ((Math.random() * 3) | 0)];
      const j = rr(0.85, 1.12);
      c.r = p[0] * j;
      c.g = p[1] * j;
      c.b = p[2] * j;
      // the upper slab is the volcano's hot interior: glowing cracks
      c.heat = Math.max(0, 1 - (s - this.s0) / (0.5 * L)) * rr(0.5, 1.25);
      c.steamAcc = 0;
    };
    for (let j = 0; j < nL; j++) {
      for (let i = 0; i < nA; i++) {
        const u = -0.5 + (i + 0.5 + rr(-0.18, 0.18)) * du;
        const s = this.s0 + (j + 0.5 + rr(-0.2, 0.2)) * ds;
        const hy = T * rr(0.42, 0.62);
        place(u, s, W * du * rr(0.55, 0.72), hy, ds * rr(0.55, 0.72), hy * 0.55);
      }
    }
    const top = Math.round((nA * nL) / 5);
    for (let k = 0; k < top; k++) {
      const u = rr(-0.42, 0.42);
      const s = this.s0 + rr(0.05, 0.9) * L;
      const hy = T * rr(0.25, 0.4);
      place(u, s, W * du * rr(0.35, 0.5), hy, ds * rr(0.35, 0.5), T * 0.62 + hy * 0.6);
    }
    // the slab breaks away: dust curtains along both edges, a long roar, the ground groans
    const off = ctx.origin.offset;
    const q = this.q();
    const nd = Math.round(12 * q);
    for (let k = 0; k < nd; k++) {
      const side = k & 1 ? 0.55 : -0.55;
      const s = this.s0 + rr(0, 1) * L;
      const x = this.ox + this.dx * s + this.qx * side * W, z = this.oz + this.dz * s + this.qz * side * W;
      this.puffs.puff(x - off.x, this.h(s, side) + 30, z - off.z, this.qx * side * 16, rr(6, 14), this.qz * side * 16, rr(80, 150), 6, rr(14, 22), 0.7, 0.48, 0, 0.35, 0.8, 0.6);
    }
    const mx = this.ox + this.dx * (this.s0 + L * 0.5), mz = this.oz + this.dz * (this.s0 + L * 0.5);
    _p.set(mx - off.x, this.h(this.s0 + L * 0.5, 0), mz - off.z);
    const d = this.camDist(mx, mz);
    if (d < 25000) ctx.events.emit('meteors.sfx', { kind: 'roar', position: _p.clone(), seconds: 14, gain: Math.max(0.25, 1 - d / 25000), big: 1, radius: 300 });
    ctx.events.emit('wonders.sfx', { kind: 'groan', position: _p.clone(), size: 2400 });
    if (d < 14000) ctx.cameraRig.shake(0.45 * (1 - d / 14000) + 0.1, 2);
    ctx.events.emit('eruption.flank', { id: rec.id, phase: 'slide', position: _p.clone(), amplitude: 0 });
    ctx.events.emit('toast', { text: `⛰️ The flank of ${rec.name} slides into the sea`, ms: 2600 });
    this.mesh.visible = true;
  }

  private simulate(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const g = 9.81 * EC.slide.gK;
    const L = Math.max(150, this.sShore - this.s0);
    const since = this.t - this.tGo;
    // settle: whatever is left shrinks away (stopped boulders on the scar, the deposit under the water)
    const settleAt = 75;
    const shrink = since > settleAt ? Math.max(0, 1 - (since - settleAt) / 6) : 1;
    if (shrink <= 0) for (let i = 0; i < this.n; i++) this.chunks[i].on = false;
    let live = 0;
    let fv = 0, frun = 0;
    let k = 0;
    for (let i = 0; i < this.n; i++) {
      const c = this.chunks[i];
      if (!c.on) continue;
      // the slope under it (centre line), downhill positive
      const sp = c.u * (1 + 0.55 * Math.min(1, (c.s - c.s0) / L));
      const ue = Math.max(-0.85, Math.min(0.85, sp));
      const y0 = this.h(c.s, ue), y1 = this.h(c.s + 20, ue);
      const slope = (y0 - y1) / 20;
      const inv = 1 / Math.sqrt(1 + slope * slope);
      const sin = slope * inv, cos = inv;
      if (c.wet < 0) {
        const a = g * (sin - c.mu * cos);
        c.v = Math.max(0, c.v + a * dt);
      } else {
        c.wet += dt;
        const a = 9.81 * 0.5 * (sin - c.mu * cos) - 0.0035 * c.v * c.v;
        c.v = Math.max(0, c.v + a * dt);
      }
      c.s += c.v * dt;
      const travel = c.s - c.s0;
      if (c.s >= this.sEnd || c.wet > 30) {
        c.on = false;
        continue;
      }
      // breakup: the blocks start to tumble once the slab is moving
      if (travel > 35) {
        const want = (c.v / Math.max(10, c.hy * 2.2)) * 0.45;
        c.spin += (want - c.spin) * Math.min(1, dt * 1.5);
        c.ang += c.spin * dt;
      }
      const ground = this.h(c.s, ue);
      const bounce = travel > 60 ? Math.abs(Math.sin(travel / (c.hz * 2.4 + 6))) * c.hy * 0.3 * Math.min(1, travel / 160) : 0;
      // inside the scar the slab sits sunk into the channel cut under it (no gap below the blocks); past the end of
      // the channel (the toe, the seabed) it rides on the old surface again
      const embed = this.T * 0.6 * Math.max(0, Math.min(1, (this.sShore + 60 - c.s) / 180));
      let y = ground + c.lift - embed + bounce;
      if (c.wet > 0) y -= c.wet * 1.5; // settles into the seabed / sinks out of sight
      const x = this.ox + this.dx * c.s + this.qx * ue * this.W;
      const z = this.oz + this.dz * c.s + this.qz * ue * this.W;
      // it enters the sea once it moves past the old shoreline (not merely because it sits low in the scar)
      if (c.wet < 0 && c.v > 4 && ground < this.level + 2) {
        c.wet = 0;
        this.enterWater(c, x, z);
      }
      if (c.wet >= 0 && y + c.hy < this.level - 6) {
        c.on = false;
        continue;
      }
      if (c.v > fv) fv = c.v;
      if (travel > frun) frun = travel;
      // steam off hot rock in the water, dust off the dry ones
      if (c.heat > 0.05) c.heat *= Math.exp(-dt / (c.wet >= 0 ? 6 : 45));
      if (c.wet >= 0 && c.wet < 6 && c.heat > 0.15) {
        c.steamAcc += dt * 1.6 * this.q();
        if (c.steamAcc >= 1) {
          c.steamAcc = 0;
          this.puffs.puff(x - off.x, this.level + 10, z - off.z, rr(-3, 3), rr(10, 18), rr(-3, 3), rr(60, 120), 6, rr(10, 16), 0.6, 0.03, 0, 0.3, 1.6, 0.6);
        }
      }
      // the instance: yaw + slope pitch + tumble about the across axis, scaled into a slab piece
      _q.setFromAxisAngle(UP, c.yaw);
      _ax.set(this.qx, 0, this.qz);
      _qa.setFromAxisAngle(_ax, Math.atan(slope) + c.ang);
      _q.premultiply(_qa);
      _p.set(x - off.x, y, z - off.z);
      _s.set(c.hx * shrink, c.hy * shrink, c.hz * shrink);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(k, _m);
      const A = this.aRock.array as Float32Array;
      A[k * 4] = c.r;
      A[k * 4 + 1] = c.g;
      A[k * 4 + 2] = c.b;
      A[k * 4 + 3] = c.heat;
      k++;
      live++;
    }
    this.frontV = fv;
    this.frontRun = frun;
    // dust behind the moving slab (brown-grey curtains off the scar)
    if (since < 20 && fv > 8) {
      this.dustAcc += dt * 3 * this.q();
      while (this.dustAcc >= 1) {
        this.dustAcc -= 1;
        const i = (Math.random() * this.n) | 0;
        const c = this.chunks[i];
        if (!c?.on || c.wet >= 0) continue;
        const ue = c.u * (1 + 0.55 * Math.min(1, (c.s - c.s0) / L));
        const x = this.ox + this.dx * c.s + this.qx * ue * this.W, z = this.oz + this.dz * c.s + this.qz * ue * this.W;
        this.puffs.puff(x - off.x, this.h(c.s, ue) + c.hy, z - off.z, this.dx * c.v * 0.3, rr(4, 10), this.dz * c.v * 0.3, rr(60, 120), 7, rr(12, 20), 0.65, 0.5, 0, 0.45, 0.6, 0.5);
      }
    }
    // the bare scar: a hot glow at the head + steam rising out of it
    if (since < EC.slide.scarGlow) {
      const k2 = 1 - since / EC.slide.scarGlow;
      const hx = this.ox + this.dx * (this.s0 + 60), hz = this.oz + this.dz * (this.s0 + 60);
      const hy = this.h(this.s0 + 60, 0) - this.T * 0.9;
      this.puffs.glow(hx - off.x, hy + 25, hz - off.z, this.W * 0.75, 1.4 * k2, 0.85);
      if (Math.random() < dt * 1.4 * this.q()) {
        const s = this.s0 + rr(0, 0.6) * L;
        const u = rr(-0.3, 0.3);
        const x = this.ox + this.dx * s + this.qx * u * this.W, z = this.oz + this.dz * s + this.qz * u * this.W;
        this.puffs.puff(x - off.x, this.h(s, u) - this.T * 0.8 + 20, z - off.z, 0, rr(6, 12), 0, rr(50, 100), 5, rr(10, 16), 0.5, 0.06, 0.4 * k2, 0.3, 1.4, 0.8);
      }
    }
    // the water dip where the slab went in recovers
    if (this.dipT >= 0) {
      this.dipT += dt;
      if (this.dipT > 6) this.clearDip();
    }
    // the tsunami leaves once enough of the slab is in (or 1.2 s after the first splash)
    if (!this.waveDone && this.firstWet >= 0 && (this.entered >= Math.max(3, this.n * 0.3) || this.t - this.firstWet > 1.2)) this.launchWave();
    if (this.isletsAt >= 0 && this.t >= this.isletsAt) {
      this.isletsAt = -1;
      this.makeIslets();
    }
    const I = this.mesh;
    I.count = k;
    I.visible = k > 0;
    if (k > 0) {
      I.instanceMatrix.needsUpdate = true;
      this.aRock.needsUpdate = true;
    }
    if (live === 0 && (this.waveDone || since > 30)) {
      if (!this.waveDone && this.firstWet >= 0) this.launchWave();
      this.phase = 'idle';
      I.visible = false;
      I.count = 0;
      if (this.isletsAt >= 0) {
        this.isletsAt = -1;
        this.makeIslets();
      }
    } else if (this.phase === 'slide' && since > 25) this.phase = 'settle';
  }

  private enterWater(c: Chunk, x: number, z: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.entered++;
    this.entryX += x;
    this.entryZ += z;
    this.entryN++;
    if (c.v > this.entryV) this.entryV = c.v;
    const lx = x - off.x, lz = z - off.z;
    const first = this.firstWet < 0;
    if (first) {
      this.firstWet = this.t;
      this.onEntry?.(x, z);
      const env = ctx.env;
      // the sea is shoved aside: a dip where the slab went in, a glowing steaming hot spot
      try {
        this.dipSlot = env.setWaterDip?.(lx + this.dx * 120, lz + this.dz * 120, this.W * 1.3, 14, 1) ?? -1;
        this.dipT = 0;
        env.addHotSpot?.(lx + this.dx * 80, lz + this.dz * 80, this.W * 0.7, 40);
      } catch (err) {
        reportError('[eruption] water dip failed', err);
      }
      _p.set(lx, this.level, lz);
      ctx.events.emit('wonders.sfx', { kind: 'land', position: _p.clone(), size: 3200 });
      ctx.events.emit('eruption.flank', { id: this.rec?.id ?? '', phase: 'splash', position: _p.clone(), amplitude: 0 });
      const d = this.camDist(x, z);
      if (d < 12000) ctx.cameraRig.shake(0.5 * (1 - d / 12000) + 0.12, 1.8);
      if (d < 8000) ctx.game.slowMo(0.45, 1.4);
    }
    // splashes: the first blocks throw giant ones, then one every 0.12 s at most
    if (this.t - this.splashT < 0.12 && !first) return;
    this.splashT = this.t;
    const big = this.bigSplashes < 7;
    this.bigSplashes++;
    const v = Math.max(20, c.v);
    _v.set(this.dx * v * 0.6, -v * 0.35, this.dz * v * 0.6);
    _p.set(lx, this.level, lz);
    try {
      ctx.fx.splash?.({ position: _p, velocity: _v, size: big ? Math.max(24, Math.min(55, c.hx * 1.3)) : Math.max(10, Math.min(30, c.hx)) });
    } catch (err) {
      reportError('[eruption] splash failed', err);
    }
    // the spray dome (white, falls back) + mist drifting off
    const n = big ? Math.round(4 * this.q()) + 1 : 1;
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const out = rr(10, 32);
      this.puffs.puff(lx + Math.cos(a) * c.hx, this.level + 15, lz + Math.sin(a) * c.hx, this.dx * v * 0.25 + Math.cos(a) * out, rr(30, 62) * (big ? 1 : 0.6), this.dz * v * 0.25 + Math.sin(a) * out, rr(80, 170) * (big ? 1 : 0.6), 9, rr(12, 19), 0.82, 0.03, 0, 0.45, -4.5, 0.25);
    }
    if (c.heat > 0.2) this.puffs.puff(lx, this.level + 30, lz, rr(-2, 2), rr(12, 22), rr(-2, 2), rr(90, 160), 8, rr(14, 22), 0.6, 0.02, 0.2, 0.3, 1.5, 0.6);
  }

  private launchWave(): void {
    this.waveDone = true;
    const rec = this.rec;
    if (!rec) return;
    const n = Math.max(1, this.entryN);
    // the source sits a little offshore of where the slab went in
    const ax = this.entryX / n + this.dx * 150, az = this.entryZ / n + this.dz * 150;
    const [a0, a1] = EC.slide.A0;
    const A0 = Math.max(a0, Math.min(a1, EC.slide.aK * Math.max(30, this.entryV) * (this.W / 400)));
    this.waveA0 = A0;
    try {
      this.onWave?.(ax, az, A0, this.level);
    } catch (err) {
      reportError('[eruption] tsunami launch failed', err);
    }
    const off = this.ctx.origin.offset;
    _p.set(ax - off.x, this.level, az - off.z);
    this.ctx.events.emit('eruption.flank', { id: rec.id, phase: 'wave', position: _p.clone(), amplitude: A0 });
    this.ctx.events.emit('toast', { text: `🌊 TSUNAMI: ${Math.round(A0)} m wave racing away from ${rec.name}`, ms: 3000 });
    this.isletsAt = this.t + 3;
  }

  /** The debris deposit pokes out of the sea: hummocky islets (W06 mounds) beyond the toe, steaming. */
  private makeIslets(): void {
    const ctx = this.ctx;
    const T6 = ctx.terrain;
    const rec = this.rec;
    if (!T6?.addModifier || !rec) return;
    const off = ctx.origin.offset;
    const [r0, r1] = EC.slide.isletR;
    const [h0, h1] = EC.slide.isletH;
    for (let k = 0; k < EC.slide.islets; k++) {
      const s = this.sShore + rr(200, 260 + 260 * k);
      const u = rr(-0.75, 0.75) * this.W;
      const x = this.ox + this.dx * s + this.qx * u, z = this.oz + this.dz * s + this.qz * u;
      const depth = this.seaDepth(x, z);
      if (depth <= 0.5 || depth > 140) continue;
      try {
        T6.addModifier({ kind: 'mound', ax: x, az: z, r: rr(r0, r1), depth: depth + rr(h0, h1), source: `eruption:${rec.id}:islet`, shade: 1 });
      } catch (err) {
        reportError('[eruption] islet failed', err);
        continue;
      }
      this.islets++;
      for (let j = 0; j < 3; j++) this.puffs.puff(x - off.x + rr(-60, 60), this.level + 20, z - off.z + rr(-60, 60), rr(-2, 2), rr(8, 14), rr(-2, 2), rr(70, 130), 5, rr(12, 18), 0.55, 0.05, 0.2, 0.3, 1.3, 0.8);
    }
    if (this.islets) {
      _p.set(this.ox + this.dx * this.sShore - off.x, this.level, this.oz + this.dz * this.sShore - off.z);
      ctx.events.emit('eruption.flank', { id: rec.id, phase: 'islets', position: _p.clone(), amplitude: 0 });
      ctx.events.emit('toast', { text: `🏝️ ${this.islets} new islet${this.islets > 1 ? 's' : ''} rose where the flank came to rest`, ms: 2400 });
    }
  }

  private clearDip(): void {
    if (this.dipSlot >= 0) {
      try {
        this.ctx.env.setWaterDip?.(0, 0, 0, 0, this.dipSlot);
      } catch {
        /* env */
      }
    }
    this.dipSlot = -1;
    this.dipT = -1;
  }

  private q(): number {
    const Q = this.ctx.quality;
    return Math.max(0.3, Math.min(1, Q.current?.particleScale ?? 1)) * (Q.isMobile ? 0.6 : 1);
  }

  private camDist(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    return Math.sqrt((c.x + off.x - ax) ** 2 + (c.z + off.z - az) ** 2);
  }

  private hideAll(): void {
    for (const c of this.chunks) c.on = false;
    this.n = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.clearDip();
  }

  /** Restore / stop: no slide, nothing drawn (W06 scars go with the world restore). */
  clear(): void {
    this.jobGen++;
    this.hideAll();
    this.phase = 'idle';
    this.rec = null;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}
