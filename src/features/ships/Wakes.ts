import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { SHIP_SPECS } from './config';
import type { ShipRec } from './Ships';
import '../../world/env/api';

/**
 * SH02 · ribbon wakes: every moving near ship (yours first, then the nearest) leaves a ring buffer of stern points
 * (ABSOLUTE, so the floating origin never touches them) and ONE mesh draws them all as curved Kelvin wakes: the two
 * arms spread at 19.47° from the path (bright foam lines along the ribbon's edges), a churned centre band from the
 * props that narrows with age, foam noise from absolute coordinates, a fade over 30–90 s (by hull length), the ribbon
 * riding the live swell (one wave sample per point). A bow-wave sheet scaled by speed at each stem. Quality: 48 / 32 /
 * 24 points, 8 / 6 / 4 ships. 1 draw, ≤ ~800 triangles.
 */

const TAN_KELVIN = Math.tan((19.47 * Math.PI) / 180);
const MAX_SHIPS = 8;
const MAX_PTS = 48;
const VERTS_PER = MAX_PTS * 2 + 4;
const IDX_PER = (MAX_PTS - 1) * 6 + 6;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

interface Slot {
  rec: ShipRec | null;
  id: string;
  n: number;
  head: number;
  px: Float64Array;
  pz: Float64Array;
  py: Float32Array;
  t: Float32Array;
  sp: Float32Array;
  lastT: number;
  seen: number;
}

const VERT = /* glsl */ `
attribute vec4 aW; // x across −1..1 · y age 0..1 (bow sheet: −1 − along) · z centre band share · w speed 0..1
uniform vec3 uOrigin;
varying vec4 vW;
varying vec2 vAbs;
varying float vD;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vAbs = wp.xz + uOrigin.xz;
  vec4 mv = viewMatrix * wp;
  vD = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
  vW = aW;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec4 vW;
varying vec2 vAbs;
varying float vD;
float rbHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
float rbNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rbHash(i), rbHash(i + vec2(1.0, 0.0)), f.x), mix(rbHash(i + vec2(0.0, 1.0)), rbHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float ax = abs(vW.x);
  float sp = vW.w;
  if (sp < 0.02) discard;
  float n = rbNoise(vAbs * 0.22 + vec2(uTime * 0.25, -uTime * 0.18)) * 0.6 + rbNoise(vAbs * 0.9 - vec2(uTime * 0.6, uTime * 0.4)) * 0.4;
  float a;
  if (vW.y < 0.0) {
    // bow-wave sheet: white at the stem, two crests peeling back
    float along = -vW.y - 1.0;
    float crest = smoothstep(0.55, 0.92, ax) * (1.0 - smoothstep(0.92, 1.0, ax));
    float stem = (1.0 - smoothstep(0.0, 0.35, along)) * (1.0 - smoothstep(0.0, 0.8, ax));
    a = max(crest * (1.0 - along * 0.85), stem) * (0.55 + 0.45 * n) * sp;
  } else {
    float age = vW.y;
    // Kelvin arms: bright foam lines along both edges, a churned centre band (prop wash) that narrows with age
    float edge = smoothstep(0.7, 0.96, ax) * (1.0 - smoothstep(0.96, 1.0, ax));
    float band = max(0.06, vW.z * (1.0 - age * 0.6));
    float wash = 1.0 - smoothstep(band * 0.5, band, ax);
    float cusp = smoothstep(0.35, 0.95, ax) * 0.25 * rbNoise(vAbs * 0.6);
    float foam = max(edge * (0.5 + 0.5 * n) * (1.0 - age * 0.5), wash * (0.4 + 0.75 * n)) + cusp * (1.0 - age);
    float fade = (1.0 - smoothstep(0.45, 1.0, age));
    a = foam * fade * sp;
  }
  a *= 1.0 - smoothstep(4000.0, 9000.0, vD);
  if (a < 0.01) discard;
  vec3 col = mix(vec3(0.93, 0.97, 1.0), vec3(0.3, 0.36, 0.45), smoothstep(0.3, 0.9, uNight));
  gl_FragColor = vec4(col, min(1.0, a) * 0.85);
}
`;

export class WakeRibbons {
  private readonly geo = new THREE.BufferGeometry();
  private readonly pos: Float32Array;
  private readonly aw: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly awAttr: THREE.BufferAttribute;
  private readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly slots: Slot[] = [];
  private readonly byId = new Map<string, Slot>();
  private time = 0;
  private cand: ShipRec[] = [];
  /** points per ship / ships at this quality */
  private P = MAX_PTS;
  private maxShips = MAX_SHIPS;
  drawn = 0;
  private sMine: ShipRec | null = null;
  private readonly sCam = new THREE.Vector3();
  /** yours first, then nearest to the camera (one comparator for the whole session: no per-frame closure) */
  private readonly cmp = (a: ShipRec, b: ShipRec): number => {
    const m = this.sMine;
    if (a === m) return -1;
    if (b === m) return 1;
    return distSq(a, this.sCam) - distSq(b, this.sCam);
  };

  constructor(private ctx: GameContext) {
    this.pos = new Float32Array(MAX_SHIPS * VERTS_PER * 3);
    this.aw = new Float32Array(MAX_SHIPS * VERTS_PER * 4);
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.awAttr = new THREE.BufferAttribute(this.aw, 4).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', this.posAttr);
    this.geo.setAttribute('aW', this.awAttr);
    // static index: per draw slot a strip of quads along the ribbon + the bow quad
    const idx = new Uint16Array(MAX_SHIPS * IDX_PER);
    let k = 0;
    for (let s = 0; s < MAX_SHIPS; s++) {
      const b = s * VERTS_PER;
      for (let i = 0; i < MAX_PTS - 1; i++) {
        const a0 = b + i * 2;
        idx[k++] = a0;
        idx[k++] = a0 + 1;
        idx[k++] = a0 + 2;
        idx[k++] = a0 + 1;
        idx[k++] = a0 + 3;
        idx[k++] = a0 + 2;
      }
      const q = b + MAX_PTS * 2;
      idx[k++] = q;
      idx[k++] = q + 1;
      idx[k++] = q + 2;
      idx[k++] = q + 1;
      idx[k++] = q + 3;
      idx[k++] = q + 2;
    }
    this.geo.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geo.setDrawRange(0, 0);
    this.material = new THREE.ShaderMaterial({
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uOrigin: GLOBAL_UNIFORMS.uOrigin },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.material.name = 'ships.wakeRibbon';
    const m = new THREE.Mesh(this.geo, this.material);
    m.name = 'ships:wakeRibbons';
    m.frustumCulled = false;
    m.renderOrder = 2;
    m.userData.noOriginShift = true;
    m.userData.owner = 'ships';
    this.mesh = m;
    for (let i = 0; i < MAX_SHIPS; i++) {
      this.slots.push({
        rec: null, id: '', n: 0, head: 0, px: new Float64Array(MAX_PTS), pz: new Float64Array(MAX_PTS), py: new Float32Array(MAX_PTS),
        t: new Float32Array(MAX_PTS), sp: new Float32Array(MAX_PTS), lastT: -1e9, seen: 0,
      });
    }
    ctx.engine.scene.add(m);
    try {
      warmMaterials(ctx, [{ material: this.material, geometry: this.geo }]);
    } catch (err) {
      console.warn('[ships] wake warm-up failed', err);
    }
  }

  /** Is this ship drawn by a ribbon (SH01's straight V wake skips it)? */
  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** Every frame: pick the ships, record their sterns, rebuild the ribbons. */
  update(dt: number, recs: readonly ShipRec[], mine: ShipRec | null, on: boolean): void {
    const ctx = this.ctx;
    this.time += dt;
    const lvl = ctx.quality.level;
    const phone = ctx.quality.isMobile;
    this.P = lvl === 'low' || phone ? 24 : lvl === 'high' ? 48 : 32;
    this.maxShips = lvl === 'low' || phone ? 4 : lvl === 'high' ? 8 : 6;
    if (!on) {
      for (const s of this.slots) this.free(s);
      this.geo.setDrawRange(0, 0);
      this.mesh.visible = false;
      this.drawn = 0;
      return;
    }
    // ── candidates: real ships moving (or still trailing a fresh wake), yours first, then nearest to the camera ──
    const cam = ctx.engine.camera.position;
    const c = this.cand;
    c.length = 0;
    for (const r of recs) {
      const rail = r.rail;
      if (r.dead || !rail) continue;
      const moving = r.v > 0.6;
      if (!moving) {
        // a stopped ship keeps its slot only while its wake is still fading
        const sl = this.byId.get(r.id);
        if (!sl || this.time - sl.lastT > 95) continue;
      }
      const f = rail.float;
      if (rail.mode === 'free' && f && (f.submerged < 0.25 || f.under > -1)) continue;
      c.push(r);
    }
    this.sMine = mine;
    this.sCam.copy(cam);
    c.sort(this.cmp);
    const want = Math.min(this.maxShips, c.length);
    // release slots whose ship is gone / not wanted
    for (const s of this.slots) {
      if (!s.rec) continue;
      let keep = false;
      for (let i = 0; i < want; i++) if (c[i] === s.rec) keep = true;
      if (!keep) this.free(s);
    }
    for (let i = 0; i < want; i++) {
      const r = c[i];
      if (this.byId.has(r.id)) continue;
      let s: Slot | null = null;
      for (const x of this.slots) if (!x.rec) {
        s = x;
        break;
      }
      if (!s) break;
      s.rec = r;
      s.id = r.id;
      s.n = 0;
      s.head = 0;
      s.lastT = -1e9;
      this.byId.set(r.id, s);
    }
    // ── record + build ──
    const off = ctx.origin.offset;
    const env = ctx.env;
    let k = 0;
    for (const s of this.slots) {
      const r = s.rec;
      const rail = r?.rail;
      if (!r || !rail) continue;
      const spec = SHIP_SPECS[r.type];
      const tpl = rail.tpl;
      const fade = Math.max(30, Math.min(90, 30 + spec.L * 0.2));
      const P = this.P;
      const every = fade / (P - 1);
      rail.toWorld(_v.set(0, tpl.waterlineY, tpl.sternZ), _w);
      const ax = _w.x + off.x;
      const az = _w.z + off.z;
      const spN = Math.min(1, r.v / Math.max(1, spec.topSpeed / 3.6)) * 0.85 + (r.v > 0.6 ? 0.15 : 0);
      if (s.n === 0) {
        s.n = 1;
        s.head = 0;
        this.put(s, 0, ax, az, r.level, spN);
        s.lastT = this.time;
      } else {
        const hx = s.px[s.head];
        const hz = s.pz[s.head];
        // the previous fixed point (head − 1) decides when a new one is laid
        const prev = (s.head - 1 + MAX_PTS) % MAX_PTS;
        const moved = s.n > 1 ? (ax - s.px[prev]) ** 2 + (az - s.pz[prev]) ** 2 : (ax - hx) ** 2 + (az - hz) ** 2;
        if (this.time - s.lastT >= every && moved > 1) {
          s.head = (s.head + 1) % MAX_PTS;
          s.n = Math.min(P, s.n + 1);
          s.lastT = this.time;
        }
        this.put(s, s.head, ax, az, r.level, spN);
      }
      if (s.n < 2) continue;
      this.build(k, s, off.x, off.z, spec.B, spec.L, fade, env, rail, r.v);
      k++;
    }
    this.drawn = k;
    this.geo.setDrawRange(0, k * IDX_PER);
    this.mesh.visible = k > 0;
    if (k > 0) {
      this.posAttr.needsUpdate = true;
      this.awAttr.needsUpdate = true;
    }
  }

  private put(s: Slot, i: number, ax: number, az: number, level: number, sp: number): void {
    s.px[i] = ax;
    s.pz[i] = az;
    s.py[i] = level;
    s.t[i] = this.time;
    s.sp[i] = sp;
  }

  private build(k: number, s: Slot, ox: number, oz: number, B: number, L: number, fade: number, env: GameContext['env'], rail: NonNullable<ShipRec['rail']>, v: number): void {
    const P = this.P;
    const n = Math.min(s.n, P);
    const pos = this.pos;
    const aw = this.aw;
    const base = k * VERTS_PER;
    const cam = this.ctx.engine.camera.position;
    let along = 0;
    const maxW = Math.min(L * 3 + 80, 900);
    let lastV = base;
    for (let j = 0; j < MAX_PTS; j++) {
      const vi = base + j * 2;
      if (j >= n) {
        // collapse the unused tail onto the last point (zero-area quads)
        for (let e = 0; e < 2; e++) {
          const d = (vi + e) * 3;
          const sIdx = (lastV + e) * 3;
          pos[d] = pos[sIdx];
          pos[d + 1] = pos[sIdx + 1];
          pos[d + 2] = pos[sIdx + 2];
          const a = (vi + e) * 4;
          aw[a] = e ? 1 : -1;
          aw[a + 1] = 1;
          aw[a + 2] = 0;
          aw[a + 3] = 0;
        }
        continue;
      }
      const i = (s.head - j + MAX_PTS) % MAX_PTS;
      const x = s.px[i] - ox;
      const z = s.pz[i] - oz;
      // tangent from the neighbours (newer → older)
      const iN = j > 0 ? (i + 1) % MAX_PTS : i;
      const iO = j < n - 1 ? (i - 1 + MAX_PTS) % MAX_PTS : i;
      let tx = s.px[iN] - s.px[iO];
      let tz = s.pz[iN] - s.pz[iO];
      const tl = Math.sqrt(tx * tx + tz * tz);
      if (tl > 1e-4) {
        tx /= tl;
        tz /= tl;
      } else {
        tx = 0;
        tz = 1;
      }
      if (j > 0) {
        const iP = (i + 1) % MAX_PTS;
        along += Math.sqrt((s.px[iP] - s.px[i]) ** 2 + (s.pz[iP] - s.pz[i]) ** 2);
      }
      const hw = Math.min(maxW, B * 0.5 + TAN_KELVIN * along);
      const nx = -tz;
      const nz = tx;
      // ride the swell near the camera (one sample per point)
      let y = s.py[i] + 0.12;
      if (env.waveHeightAt && (x - cam.x) ** 2 + (z - cam.z) ** 2 < 2.5e6) y += env.waveHeightAt(x, z, s.py[i]);
      const age = Math.min(1, (this.time - s.t[i]) / fade);
      const band = Math.min(1, (B * 0.75) / Math.max(1, hw));
      for (let e = 0; e < 2; e++) {
        const sg = e ? 1 : -1;
        const d = (vi + e) * 3;
        pos[d] = x + nx * hw * sg;
        pos[d + 1] = y;
        pos[d + 2] = z + nz * hw * sg;
        const a = (vi + e) * 4;
        aw[a] = sg;
        aw[a + 1] = age;
        aw[a + 2] = band;
        aw[a + 3] = s.sp[i];
      }
      lastV = vi;
    }
    // bow-wave sheet: from the stem back along the hull, spreading out
    const q = base + MAX_PTS * 2;
    const tpl = rail.tpl;
    const spN = Math.min(1, v / Math.max(1, (SHIP_SPECS[tpl.type].topSpeed / 3.6) * 0.6));
    const back = Math.max(3, L * 0.32);
    for (let e = 0; e < 4; e++) {
      const front = e < 2;
      const sg = e % 2 ? 1 : -1;
      const z = front ? tpl.bowZ + Math.max(0.5, B * 0.05) : tpl.bowZ - back;
      const half = front ? B * 0.12 : B * 0.5 + back * 0.42;
      rail.toWorld(_v.set(half * sg, tpl.waterlineY, z), _w);
      const d = (q + e) * 3;
      pos[d] = _w.x;
      pos[d + 1] = s.py[s.head] + 0.18;
      pos[d + 2] = _w.z;
      const a = (q + e) * 4;
      aw[a] = sg;
      aw[a + 1] = front ? -1 : -2;
      aw[a + 2] = 0;
      aw[a + 3] = spN;
    }
  }

  private free(s: Slot): void {
    if (s.rec) this.byId.delete(s.id);
    s.rec = null;
    s.id = '';
    s.n = 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
    this.byId.clear();
  }
}

function distSq(r: ShipRec, cam: THREE.Vector3): number {
  const p = r.rail?.visual.root.position;
  return p ? (p.x - cam.x) ** 2 + (p.z - cam.z) ** 2 : 1e18;
}
