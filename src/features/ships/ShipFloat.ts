import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { SHIP_DRIVE, SHIPS_CFG } from './config';
import type { ShipTemplate } from './models/template';
import { Flooding, type FloodSea } from './sink/Flooding';
import '../../terrain/api';
import '../../world/env/api';

/**
 * A free ship body's hydrostatics (SH02 core, used for held → released ships, dropped / thrown ships, split pieces,
 * holed ships and beaching rams). One dynamic Rapier body per ship / piece; every fixed step the forces of up to 20
 * hull stations are summed in JS and applied as ONE impulse + ONE torque impulse:
 *  - buoyancy per station: K × immersed section volume × (1 − flooded share), K = the ship's weight over its design
 *    displacement (exact draft), applied on the centreline at the centre-of-mass height (+ an LCB correction so the
 *    design waterline is level); the wave height is sampled per station (env.waveHeightAt, ~0.3 µs);
 *  - roll righting −m g GZ(φ) (1 − (φ/70°)²) (capsizes beyond 70°), heave / pitch / roll / yaw damping;
 *  - drag per hull axis (long / lateral / vertical) in the water;
 *  - analytic ground contact (keel + both deck edges per station vs world.groundHeightAt, sampled 5× along the hull
 *    at 10–20 Hz): penalty spring + damping + friction, so a ship lands, beaches, rests on its side anywhere (no
 *    heightfield collider needed far from the player);
 *  - SH03 flooding (sink/Flooding.ts): port / starboard compartments per hull section, holes (Torricelli), downflooding
 *    over the deck, progressive spill over the bulkhead crests, × sinkSpeed; the water is WEIGHT at each compartment
 *    centroid (one side → list, the bow → trim) and its free surface lowers GM (half-flooded wide compartments
 *    loll / capsize past 70°); the righting arm is wall-sided GZ = sin φ (GM_eff + ½ BM tan² φ);
 *  - thrust (ramming) along the hull while the stern is wet.
 * Physics mass is capped (40 kt): every force is scaled by physMass / mass, so accelerations are exact.
 * Allocation-free per step.
 */

const WI = newWaterInfo();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0 };
const NS = 5;

export interface PieceSpec {
  /** part indices of this body (null = the whole ship) */
  parts: number[] | null;
  /** root-space z range of its hull stations */
  z0: number;
  z1: number;
  /** root-space z of torn ends (split): the station there floods through the open face */
  open: number[];
}

/** Rotation matrix of a quaternion (row-major m[0..8]); column j = the body's axis j in world. */
function rotm(x: number, y: number, z: number, w: number, m: Float64Array): void {
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  m[0] = 1 - (yy + zz);
  m[1] = xy - wz;
  m[2] = xz + wy;
  m[3] = xy + wz;
  m[4] = 1 - (xx + zz);
  m[5] = yz - wx;
  m[6] = xz - wy;
  m[7] = yz + wx;
  m[8] = 1 - (xx + yy);
}

const R = new Float64Array(9);
// per-step force / torque accumulators and the c.o.m. (module scope: no closures per step)
let FX = 0, FY = 0, FZ = 0, QX = 0, QY = 0, QZ = 0, CX = 0, CY = 0, CZ = 0;
/** A force (N, physics mass) at a world point, summed into this step's impulse (also used by ShipDynamics). */
export function addF(px: number, py: number, pz: number, Fx: number, Fy: number, Fz: number): void {
  FX += Fx;
  FY += Fy;
  FZ += Fz;
  const rx = px - CX, ry = py - CY, rz = pz - CZ;
  QX += ry * Fz - rz * Fy;
  QY += rz * Fx - rx * Fz;
  QZ += rx * Fy - ry * Fx;
}
/** A pure torque (N·m, physics mass), summed into this step's torque impulse. */
export function addQ(x: number, y: number, z: number): void {
  QX += x;
  QY += y;
  QZ += z;
}

/**
 * What a step hands to a drive (ShipDynamics): the body state (LOCAL), the rotation matrix (row-major; column 0 = port
 * +X, 1 = up, 2 = bow), the world c.o.m., physics mass, wet share. ONE reused object (read it inside apply()).
 */
export interface FloatStep {
  tx: number;
  ty: number;
  tz: number;
  vx: number;
  vy: number;
  vz: number;
  wx: number;
  wy: number;
  wz: number;
  cx: number;
  cy: number;
  cz: number;
  R: Float64Array;
  M: number;
  dt: number;
  /** min(1, immersed share of the design displacement) */
  wetC: number;
}
const STEP: FloatStep = { tx: 0, ty: 0, tz: 0, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0, cx: 0, cy: 0, cz: 0, R, M: 1, dt: 0, wetC: 0 };

/** SH02: a driven hull adds its own forces (thrust, hull resistance, rudder, lateral resistance, planing, anchor). */
export interface FloatDrive {
  apply(f: ShipFloat, s: FloatStep): void;
}

/** A drag acceleration that cannot reverse the velocity within one step. */
export function clampA(a: number, v: number, dt: number): number {
  return Math.abs(a) * dt > Math.abs(v) ? -v / dt : a;
}

/** T7-N08 · buoyancy multiplier of the sea at a LOCAL point (Wildcat's boiling sea: gas-filled water = 0.55), null = 1. */
export const FLOAT_HOOKS: { aerated: ((x: number, z: number) => number) | null } = { aerated: null };

export class ShipFloat implements FloodSea {
  /** stations (root space) */
  readonly n: number;
  readonly z: Float32Array;
  readonly keel: Float32Array;
  readonly deck: Float32Array;
  readonly hb: Float32Array;
  /** full section volume (m³) and its design-immersed volume */
  readonly vol: Float32Array;
  readonly vol0: Float32Array;
  /** flooded share 0..1 per station (mean of its port / starboard compartments: bubbles, beam, HUD) */
  readonly flood: Float32Array;
  /** SH03: the watertight compartments of this body */
  readonly fl: Flooding;
  /** SH03 pieces: +1 = the torn end is at the bow side (a stern piece), −1 = at the stern side (a bow piece), 0 = whole */
  readonly openEnd: number;
  /** SH03 stern sequence (big stern pieces): seconds since the break, when the hang ends (s) */
  seqT = 0;
  hangEnd = 0;
  /** the stern sequence's phase: 0 none · 1 falls back · 2 rises · 3 hangs · 4 slides under */
  phase = 0;
  /** structure mass per station (kg, real): the hull beam's weight curve */
  readonly wm: Float32Array;
  /** transverse metacentric radius BM (m, design waterline) and the deck-edge immersion angle (rad) */
  readonly BM: number;
  readonly phiDeck: number;
  /** effective GM after the free-surface loss (m), last step */
  gmEff = 0;
  /** stations whose whole section is under water (0..1), last step */
  awash = 0;
  /** last immersed share per station */
  readonly imm: Float32Array;
  /** N per m³ of immersed volume (real mass), LCB correction (m) */
  readonly K: number;
  readonly dz: number;
  /** this body's real mass (kg), physics mass (kg), scale = phys / real */
  readonly massKg: number;
  readonly physMass: number;
  readonly s: number;
  /** root-space centre of mass, principal inertia (physics mass, root axes) */
  readonly com = new THREE.Vector3();
  readonly inertia = new THREE.Vector3();
  readonly L: number;
  readonly B: number;
  readonly T: number;
  readonly GM: number;
  readonly H: number;
  /** lowest keel point of this body (root y) */
  readonly keelMin: number;
  /** design-immersed volume of this body (m³) */
  readonly V0: number;
  readonly vTop: number;
  readonly a0: number;
  /** ground + still-water level at NS points along the body (root z) */
  private readonly sz = new Float32Array(NS);
  private readonly sg = new Float32Array(NS);
  private readonly sl = new Float32Array(NS);
  private sampleT = 0;
  // ── outputs of the last step (read by Ships for fx / state) ──
  /** immersed share of the design displacement (1 = afloat at its marks) */
  submerged = 0;
  /** stations touching the ground / sea floor (0..1) */
  grounded = 0;
  /** deepest ground penetration (m) and the LOCAL point of it */
  pen = 0;
  readonly contact = new THREE.Vector3();
  /** horizontal speed (m/s), roll / pitch (rad) */
  speed = 0;
  roll = 0;
  pitch = 0;
  /** water surface at the centre (NaN = dry), the body's top below it (m, > 0 = under) */
  surface = NaN;
  under = 0;
  floodFrac = 0;
  holes = 0;
  /** upright + afloat + slow for this long (s) */
  settleT = 0;
  /** ramming thrust (× a0) and the seconds it keeps pushing after the bow grounds */
  thrust = 0;
  pushT = 0;
  /** SH02: a driven hull (player / autopilot): its own long / lateral / yaw hydrodynamics replace the drift drags */
  drive: FloatDrive | null = null;
  /** hydrostatic pitch stiffness about the c.o.m. (N·m/rad) and heave stiffness (N/m), physics mass */
  readonly kPitch: number;
  readonly kHeave: number;
  /** root-space y of the design waterline (template) */
  readonly wl: number;
  /** hardest new ground contact since the last read (m/s down) and where (LOCAL) — Ships consumes it */
  impactV = 0;
  readonly impactP = new THREE.Vector3();
  /** the hull's bow axis in world (for the record / wakes) */
  readonly fwd = new THREE.Vector3(0, 0, 1);
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();

  constructor(private readonly ctx: GameContext, readonly tpl: ShipTemplate, piece: PieceSpec | null) {
    const spec = tpl.spec;
    const C = SHIPS_CFG;
    const h = tpl.hull;
    const wl = tpl.waterlineY;
    const N = h.z.length;
    // whole-ship station areas: A = 2 hb cb dz; design draft T_i = clamp(wl − keel)
    const A = new Float64Array(N);
    let V0all = 0;
    let zB = 0;
    for (let i = 0; i < N; i++) {
      const za = i > 0 ? h.z[i - 1] : h.z[i];
      const zb = i < N - 1 ? h.z[i + 1] : h.z[i];
      const dzi = Math.max(0.05, (zb - za) / 2);
      A[i] = Math.max(0, 2 * h.halfBreadth[i] * Math.max(0.3, h.cb[i]) * dzi);
      const Hi = Math.max(0.1, h.deckY[i] - h.keelY[i]);
      const Ti = Math.max(0, Math.min(Hi, wl - h.keelY[i]));
      V0all += A[i] * Ti;
      zB += A[i] * Ti * h.z[i];
    }
    if (V0all <= 1e-6) V0all = (spec.L * spec.B * spec.T * 0.6) || 1;
    zB = V0all > 0 ? zB / V0all : 0;
    const shipKg = spec.displacement * 1000;
    const g = C.gravity;
    this.K = (shipKg * g) / V0all;
    // whole-ship mass centre from the parts → LCB correction (the design waterline floats level)
    let mAll = 0;
    let zG = 0;
    for (const p of tpl.parts) {
      mAll += p.mass;
      zG += p.mass * p.com.z;
    }
    zG = mAll > 0 ? zG / mAll : 0;
    this.dz = zG - zB;
    // this body's parts → mass, com, inertia (box + parallel axis)
    const parts = piece?.parts ?? tpl.parts.map((p) => p.index);
    let m = 0;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const k of parts) {
      const p = tpl.parts[k];
      if (!p) continue;
      m += p.mass;
      cx += p.mass * p.com.x;
      cy += p.mass * p.com.y;
      cz += p.mass * p.com.z;
    }
    if (m <= 0) {
      m = shipKg;
      cx = cy = cz = 0;
    } else {
      cx /= m;
      cy /= m;
      cz /= m;
    }
    this.massKg = m;
    this.physMass = Math.min(m, C.physMassCapT * 1000);
    this.s = this.physMass / m;
    this.com.set(cx, cy, cz);
    let ixx = 0;
    let iyy = 0;
    let izz = 0;
    for (const k of parts) {
      const p = tpl.parts[k];
      if (!p) continue;
      const hx = p.halfExtents.x, hy = p.halfExtents.y, hz = p.halfExtents.z;
      const dx = p.boxCenter.x - cx, dy = p.boxCenter.y - cy, dzc = p.boxCenter.z - cz;
      ixx += p.mass * ((hy * hy + hz * hz) / 3 + dy * dy + dzc * dzc);
      iyy += p.mass * ((hx * hx + hz * hz) / 3 + dx * dx + dzc * dzc);
      izz += p.mass * ((hx * hx + hy * hy) / 3 + dx * dx + dy * dy);
    }
    const sI = this.s;
    this.inertia.set(Math.max(1, ixx * sI), Math.max(1, iyy * sI), Math.max(1, izz * sI));
    // this body's stations → ≤ C.stations bins
    const z0 = piece ? piece.z0 : -Infinity;
    const z1 = piece ? piece.z1 : Infinity;
    const idx: number[] = [];
    for (let i = 0; i < N; i++) if (h.z[i] >= z0 && h.z[i] < z1) idx.push(i);
    if (!idx.length) {
      // a sliver: the nearest station
      let best = 0;
      let bd = Infinity;
      const zc = Number.isFinite(z0) && Number.isFinite(z1) ? (z0 + z1) / 2 : 0;
      for (let i = 0; i < N; i++) {
        const d = Math.abs(h.z[i] - zc);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      idx.push(best);
    }
    const nb = Math.max(1, Math.min(Math.max(2, C.stations | 0), idx.length));
    this.n = nb;
    this.z = new Float32Array(nb);
    this.keel = new Float32Array(nb);
    this.deck = new Float32Array(nb);
    this.hb = new Float32Array(nb);
    this.vol = new Float32Array(nb);
    this.vol0 = new Float32Array(nb);
    this.flood = new Float32Array(nb);
    this.imm = new Float32Array(nb);
    this.wm = new Float32Array(nb);
    let V0 = 0;
    let keelMin = Infinity;
    let deckMax = -Infinity;
    for (let b = 0; b < nb; b++) {
      const i0 = Math.floor((b * idx.length) / nb);
      const i1 = Math.max(i0 + 1, Math.floor(((b + 1) * idx.length) / nb));
      let aw = 0;
      let zs = 0;
      let ks = 0;
      let ds = 0;
      let hs = 0;
      let vs = 0;
      let v0 = 0;
      for (let j = i0; j < i1; j++) {
        const i = idx[j];
        const w = A[i] + 1e-6;
        const Hi = Math.max(0.1, h.deckY[i] - h.keelY[i]);
        aw += w;
        zs += w * h.z[i];
        ks += w * h.keelY[i];
        ds += w * h.deckY[i];
        hs += w * h.halfBreadth[i];
        vs += A[i] * Hi;
        v0 += A[i] * Math.max(0, Math.min(Hi, wl - h.keelY[i]));
        keelMin = Math.min(keelMin, h.keelY[i]);
        deckMax = Math.max(deckMax, h.deckY[i]);
      }
      this.z[b] = zs / aw;
      this.keel[b] = ks / aw;
      this.deck[b] = ds / aw;
      this.hb[b] = Math.max(0.2, hs / aw);
      this.vol[b] = Math.max(0.01, vs);
      this.vol0[b] = v0;
      V0 += v0;
    }
    this.V0 = Math.max(1e-3, V0);
    // hydrostatic stiffness: a bin's buoyancy grows K·ΣA per metre of immersion (A = its waterplane share)
    let kH = 0;
    let kP = 0;
    for (let b = 0; b < nb; b++) {
      const aw = this.vol[b] / Math.max(0.1, this.deck[b] - this.keel[b]);
      const zz = this.z[b] + this.dz - cz;
      kH += this.K * aw;
      kP += this.K * aw * zz * zz;
    }
    this.kHeave = kH * this.s;
    this.kPitch = kP * this.s;
    this.wl = wl;
    this.L = Math.max(1, (piece ? Math.min(z1, tpl.bowZ) - Math.max(z0, tpl.sternZ) : spec.L) || spec.L);
    this.B = spec.B;
    this.T = Math.max(0.2, spec.T);
    this.H = Math.max(1, deckMax - keelMin);
    this.keelMin = Number.isFinite(keelMin) ? keelMin : -spec.T;
    const dsp = SHIPS_CFG.types?.[tpl.type]?.drive ?? SHIP_DRIVE[tpl.type];
    this.GM = dsp?.GM ?? 1;
    this.vTop = spec.topSpeed / 3.6;
    this.a0 = (0.9 * this.vTop) / Math.max(2, dsp?.a ?? 60);
    // SH03: compartments (port / starboard per hull section); torn ends flood through the open face
    this.fl = new Flooding(tpl, this, parts, !!piece);
    if (piece) for (const zo of piece.open) this.fl.openFace(zo, C.openFace);
    {
      let oe = 0;
      if (piece && piece.open.length) {
        const zc = (this.z[0] + this.z[nb - 1]) / 2;
        for (const zo of piece.open) oe += zo > zc ? 1 : -1;
      }
      this.openEnd = Math.sign(oe);
      if (this.openEnd > 0 && spec.L >= C.sternSeqMinL) {
        this.phase = 1;
        this.hangEnd = C.sternFallS + C.sternRiseS + C.hangMinS + Math.random() * (C.hangMaxS - C.hangMinS);
        this.fl.openK = 0.12;
      }
    }
    // structure weight curve: every part's mass over the stations under it (the hull beam)
    {
      const lo = (b: number) => (b > 0 ? (this.z[b - 1] + this.z[b]) / 2 : this.z[b] - (nb > 1 ? (this.z[1] - this.z[0]) / 2 : 1));
      const hi = (b: number) => (b < nb - 1 ? (this.z[b] + this.z[b + 1]) / 2 : this.z[b] + (nb > 1 ? (this.z[nb - 1] - this.z[nb - 2]) / 2 : 1));
      for (const k of parts) {
        const p = tpl.parts[k];
        if (!p) continue;
        let wsum = 0;
        for (let b = 0; b < nb; b++) wsum += Math.max(0, Math.min(p.z1, hi(b)) - Math.max(p.z0, lo(b)));
        if (wsum <= 1e-6) {
          let best = 0;
          let bd = Infinity;
          for (let b = 0; b < nb; b++) {
            const d = Math.abs(this.z[b] - p.boxCenter.z);
            if (d < bd) {
              bd = d;
              best = b;
            }
          }
          this.wm[best] += p.mass;
          continue;
        }
        for (let b = 0; b < nb; b++) {
          const ov = Math.max(0, Math.min(p.z1, hi(b)) - Math.max(p.z0, lo(b)));
          if (ov > 0) this.wm[b] += (p.mass * ov) / wsum;
        }
      }
      // transverse BM = I_wp / ∇ (design waterline, the whole ship's stations) and the deck-edge angle at midships
      let Iwp = 0;
      for (let i = 0; i < N; i++) {
        const za = i > 0 ? h.z[i - 1] : h.z[i];
        const zb = i < N - 1 ? h.z[i + 1] : h.z[i];
        const dzi = Math.max(0.05, (zb - za) / 2);
        const b2 = 2 * h.halfBreadth[i];
        Iwp += (b2 * b2 * b2 * dzi) / 12;
      }
      this.BM = Math.max(0.2, Math.min(60, Iwp / Math.max(1e-3, V0all)));
      const mid = h.z.length >> 1;
      const fb = Math.max(0.2, (h.deckY[mid] ?? wl + 1) - wl);
      this.phiDeck = Math.atan2(fb, Math.max(0.3, h.halfBreadth[mid] ?? spec.B / 2));
    }
    // sample points along the body
    const zA = Math.max(tpl.sternZ, z0 === -Infinity ? tpl.sternZ : z0);
    const zZ = Math.min(tpl.bowZ, z1 === Infinity ? tpl.bowZ : z1);
    for (let k = 0; k < NS; k++) this.sz[k] = zA + ((zZ - zA) * k) / (NS - 1);
    this.sg.fill(-1e9);
    this.sl.fill(NaN);
  }

  /** Ground / water samples are stale (carried far, teleported): resample on the next step. */
  resetSamples(): void {
    this.sampleT = 0;
  }

  /** Still-water level under the middle of the body (NaN = dry). */
  level(): number {
    const v = this.sl[NS >> 1];
    if (v === v) return v;
    for (let k = 0; k < NS; k++) if (this.sl[k] === this.sl[k]) return this.sl[k];
    return NaN;
  }

  /** Rapier mass properties of the body (root frame = body frame). */
  applyMass(body: RAPIER_T.RigidBody): void {
    body.setAdditionalMassProperties(
      this.physMass,
      { x: this.com.x, y: this.com.y, z: this.com.z },
      { x: this.inertia.x, y: this.inertia.y, z: this.inertia.z },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
  }

  /** Hole at a root-space z on the centreline, low in the hull (m²): both sides of that section flood. */
  addHole(zRoot: number, area: number): number {
    const c = this.fl.pairAt(zRoot);
    if (c < 0) return -1;
    const y = this.fl.keel[c] + (this.fl.deck[c] - this.fl.keel[c]) * 0.15;
    return this.fl.addHole(0, y, zRoot, Math.max(0, area));
  }

  /**
   * SH03: a hole at a root-space point (m²): its compartment by section (z) and side (x); y sets its head. A big tear
   * whose radius reaches the design waterline extends below it (a 10 m² hole 1 m above the water still floods).
   */
  addHoleAt(x: number, y: number, z: number, area: number): number {
    const a = Math.max(0, area);
    const r = Math.sqrt(a / Math.PI);
    const yy = y - this.wl < r ? Math.min(y, this.wl - 0.3 * r) : y;
    return this.fl.addHole(x, yy, z, a);
  }

  /** Copy the flooding of another float (split: the compartments that stay). */
  inheritFlood(o: ShipFloat): void {
    this.fl.inherit(o.fl);
  }

  /** FloodSea: still level along the body (lerp of the samples) + the live wave height at a world x / z. NaN = dry. */
  seaAt(zRoot: number, wx: number, wz: number): number {
    const lvl = this.lerpS(this.sl, zRoot);
    if (lvl !== lvl) return NaN;
    const env = this.ctx.env;
    return lvl + (env.waveHeightAt ? env.waveHeightAt(wx, wz, lvl) : 0);
  }

  /** FloodSea: the still level at a root z (NaN = dry). */
  stillAt(zRoot: number): number {
    return this.lerpS(this.sl, zRoot);
  }

  /** Dry and sealed again (R / refloat). */
  repairFlood(): void {
    this.fl.clear();
    this.flood.fill(0);
    this.floodFrac = 0;
    this.holes = 0;
  }

  /**
   * One water query per sample: still level (NaN = dry) + the live ground under it (terrain incl. the seabed, the
   * city / airport flats). Not world.groundHeightAt: that returns highway decks, so a bridge would be "ground".
   */
  private resample(ox: number, oz: number, tx: number, tz: number): void {
    const terr = this.ctx.terrain;
    for (let k = 0; k < NS; k++) {
      const z = this.sz[k];
      const x = tx + R[2] * z;
      const zz = tz + R[8] * z;
      const I = terr?.waterInfo ? terr.waterInfo(x, zz, WI) : waterInfoAbs(x + ox, zz + oz, WI);
      this.sg[k] = Number.isFinite(I.ground) ? I.ground : -1e9;
      this.sl[k] = I.kind === 'none' ? NaN : I.level;
    }
  }

  private lerpS(arr: Float32Array, z: number): number {
    const sz = this.sz;
    if (z <= sz[0]) return arr[0];
    if (z >= sz[NS - 1]) return arr[NS - 1];
    for (let k = 1; k < NS; k++) {
      if (z <= sz[k]) {
        const a = arr[k - 1];
        const b = arr[k];
        const u = (z - sz[k - 1]) / Math.max(1e-3, sz[k] - sz[k - 1]);
        // a dry sample next to a wet one: the wet level (the hull straddles the shoreline)
        if (a !== a) return b;
        if (b !== b) return a;
        return a + (b - a) * u;
      }
    }
    return arr[NS - 1];
  }

  /** Fixed step: sum the forces, apply one impulse + one torque impulse. */
  step(body: RAPIER_T.RigidBody, dt: number): void {
    const ctx = this.ctx;
    const C = SHIPS_CFG;
    const g = C.gravity;
    const t = body.translation(_t);
    const q = body.rotation(_r);
    rotm(q.x, q.y, q.z, q.w, R);
    const lv = body.linvel(_lv);
    const av = body.angvel(_av);
    const tx = t.x, ty = t.y, tz = t.z;
    const vx = lv.x, vy = lv.y, vz = lv.z;
    const wx = av.x, wy = av.y, wz = av.z;
    // centre of mass (world)
    const c = this.com;
    const cwx = tx + R[0] * c.x + R[1] * c.y + R[2] * c.z;
    const cwy = ty + R[3] * c.x + R[4] * c.y + R[5] * c.z;
    const cwz = tz + R[6] * c.x + R[7] * c.y + R[8] * c.z;
    this.pos.set(tx, ty, tz);
    this.vel.set(vx, vy, vz);
    this.fwd.set(R[2], R[5], R[8]);
    const hsp = Math.sqrt(vx * vx + vz * vz);
    this.speed = hsp;
    this.sampleT -= dt;
    if (this.sampleT <= 0) {
      const off = ctx.origin.offset;
      this.resample(off.x, off.z, tx, tz);
      this.sampleT = 1 / Math.max(1, C.sampleHz * (hsp > 12 || Math.abs(vy) > 8 ? 2 : 1));
    }
    const ps = this.s;
    const M = this.physMass;
    FX = FY = FZ = QX = QY = QZ = 0;
    CX = cwx;
    CY = cwy;
    CZ = cwz;
    const env = ctx.env;
    const n = this.n;
    let immV = 0;
    let gnd = 0;
    let maxPen = 0;
    let awash = 0;
    const r10 = Math.abs(R[3]);
    const r11 = R[4];
    const kSpring = g / (C.groundSink * n);
    const cDamp = 2 * C.groundZeta * Math.sqrt(kSpring);
    const mu = C.frictionSand;
    let surf = NaN;
    let topY = -Infinity;
    const cy = c.y;
    const aer = FLOAT_HOOKS.aerated ? FLOAT_HOOKS.aerated(tx, tz) : 1;
    for (let i = 0; i < n; i++) {
      const zi = this.z[i];
      const zf = zi + this.dz;
      // centreline at the c.o.m. height (force point: no spurious roll torque; GM does the roll)
      const px = tx + R[1] * cy + R[2] * zf;
      const py = ty + R[4] * cy + R[5] * zf;
      const pz = tz + R[7] * cy + R[8] * zf;
      // the section's world-y range (4 corners: ±hb at keel / deck)
      const base = ty + R[5] * zi;
      const yk = r11 * this.keel[i];
      const yd = r11 * this.deck[i];
      const hx = r10 * this.hb[i];
      const ylo = base + Math.min(yk, yd) - hx;
      const yhi = base + Math.max(yk, yd) + hx;
      if (yhi > topY) topY = yhi;
      const lvl = this.lerpS(this.sl, zi);
      let f = 0;
      if (lvl === lvl) {
        const ws = lvl + (env.waveHeightAt ? env.waveHeightAt(px, pz, lvl) : 0);
        if (i === (n >> 1)) surf = ws;
        f = Math.max(0, Math.min(1, (ws - ylo) / Math.max(0.05, yhi - ylo)));
        if (f > 0) {
          // the whole hull shell displaces water (SH03: flood water is weight in its compartments, not lost buoyancy)
          const vimm = f * this.vol[i];
          immV += vimm;
          addF(px, py, pz, 0, this.K * vimm * ps * aer, 0);
          if (f > 0.999) awash++;
        }
      }
      this.imm[i] = f;
      // ground: keel centre + both deck edges
      const gy = this.lerpS(this.sg, zi);
      for (let k = 0; k < 3; k++) {
        const lx = k === 0 ? 0 : k === 1 ? this.hb[i] : -this.hb[i];
        const ly = k === 0 ? this.keel[i] : this.deck[i];
        const wy0 = ty + R[3] * lx + R[4] * ly + R[5] * zi;
        const pen = gy - wy0;
        if (pen <= 0) continue;
        const wx0 = tx + R[0] * lx + R[1] * ly + R[2] * zi;
        const wz0 = tz + R[6] * lx + R[7] * ly + R[8] * zi;
        // point velocity v + ω × r
        const rx = wx0 - cwx, ry = wy0 - cwy, rz = wz0 - cwz;
        const pvx = vx + wy * rz - wz * ry;
        const pvy = vy + wz * rx - wx * rz;
        const pvz = vz + wx * ry - wy * rx;
        const pe = Math.min(pen, 20);
        const an = kSpring * pe * (1 + pe * 0.5) - cDamp * pvy * (pvy < 0 ? 1 : 0.3);
        if (pen < 1.2 && -pvy > this.impactV) {
          this.impactV = -pvy;
          this.impactP.set(wx0, gy, wz0);
        }
        if (an <= 0) continue;
        const Fn = M * an;
        const vh = Math.sqrt(pvx * pvx + pvz * pvz);
        let Ffx = 0;
        let Ffz = 0;
        if (vh > 1e-3) {
          const Ff = Math.min(mu * Fn, (M * vh) / (dt * 3 * n));
          Ffx = (-pvx / vh) * Ff;
          Ffz = (-pvz / vh) * Ff;
        }
        addF(wx0, wy0, wz0, Ffx, Fn, Ffz);
        if (k === 0) gnd++;
        if (pen > maxPen) {
          maxPen = pen;
          this.contact.set(wx0, gy, wz0);
        }
      }
    }
    this.surface = surf;
    this.under = surf === surf ? surf - topY : -Infinity;
    // ── SH03: compartments flood (holes, downflooding, over the bulkheads); the water is weight at each centroid ──
    const fl = this.fl;
    fl.step(this, R, tx, ty, tz, dt, g, this.flood);
    for (let c = 0; c < fl.nc; c++) {
      const w = fl.water[c];
      if (w <= 0) continue;
      // at the c.o.m. height like the buoyancy (GM does the stability; a low point would act as a pendulum keel)
      const lx = fl.side[c] * fl.hb[c] * 0.5;
      const ly = cy;
      const lz = fl.zc[c];
      addF(tx + R[0] * lx + R[1] * ly + R[2] * lz, ty + R[3] * lx + R[4] * ly + R[5] * lz, tz + R[6] * lx + R[7] * ly + R[8] * lz, 0, -this.K * w * ps, 0);
    }
    this.submerged = immV / this.V0;
    this.grounded = gnd / n;
    this.pen = maxPen;
    this.floodFrac = fl.waterAll / fl.capAll;
    this.holes = fl.holed;
    this.awash = awash / n;
    this.gmEff = this.GM - (C.freeSurfaceK * fl.fsI) / Math.max(1, this.V0);
    // ── hull axes ──
    const fwx = R[2], fwy = R[5], fwz = R[8];
    const upx = R[1], upy = R[4], upz = R[7];
    const rtx = R[0], rty = R[3], rtz = R[6];
    const wet = Math.min(1.2, this.submerged);
    const wetC = Math.min(1, wet);
    // ── roll righting (GZ) ──
    const uLen2 = 1 - fwy * fwy;
    let roll = 0;
    if (uLen2 > 0.02 && wetC > 0) {
      const ul = Math.sqrt(uLen2);
      const ux = (-fwx * fwy) / ul, uy = uLen2 / ul, uz = (-fwz * fwy) / ul;
      const cosP = ux * upx + uy * upy + uz * upz;
      // u × up · fwd
      const cxp = uy * upz - uz * upy, cyp = uz * upx - ux * upz, czp = ux * upy - uy * upx;
      const sinP = cxp * fwx + cyp * fwy + czp * fwz;
      roll = Math.atan2(sinP, cosP);
      const pc = (C.capsizeDeg * Math.PI) / 180;
      // wall-sided GZ with the free-surface loss: a negative GM lolls to an angle instead of flopping over
      const ar = Math.min(Math.abs(roll), this.phiDeck);
      const ta = Math.tan(ar);
      const gz = Math.sin(roll) * (this.gmEff + 0.5 * this.BM * ta * ta) * (1 - (roll / pc) * (roll / pc));
      const tau = -M * g * gz * wetC * ul * (1 - 0.85 * this.awash);
      QX += tau * fwx;
      QY += tau * fwy;
      QZ += tau * fwz;
    }
    this.roll = roll;
    this.pitch = Math.asin(Math.max(-1, Math.min(1, fwy)));
    // ── drag in the water (at the c.o.m.) ──
    const driven = !!this.drive;
    if (wet > 0.01) {
      const vl = vx * fwx + vy * fwy + vz * fwz;
      const vt = vx * rtx + vy * rty + vz * rtz;
      const vu = vx * upx + vy * upy + vz * upz;
      // a driven hull brings its own long (R(v)) / lateral (at mid-draft) / yaw hydrodynamics
      const al = driven ? 0 : clampA(-(C.dragLong1 * vl + (C.dragLongK / this.L) * vl * Math.abs(vl)) * wetC, vl, dt);
      const at = driven ? 0 : clampA(-(C.dragLat1 * vt + (C.dragLatK / this.L) * vt * Math.abs(vt)) * wetC, vt, dt);
      const cu = 2 * C.zetaHeave * Math.sqrt(g / this.T);
      const au = clampA(-(cu * vu + (C.dragVertK / this.T) * vu * Math.abs(vu)) * wetC, vu, dt);
      FX += M * (al * fwx + at * rtx + au * upx);
      FY += M * (al * fwy + at * rty + au * upy);
      FZ += M * (al * fwz + at * rtz + au * upz);
      // angular damping per hull axis: roll (fwd), pitch (right), yaw (up)
      const I = this.inertia;
      const wr = wx * fwx + wy * fwy + wz * fwz;
      const wp = wx * rtx + wy * rty + wz * rtz;
      const wyw = wx * upx + wy * upy + wz * upz;
      const wnRoll = Math.sqrt((M * g * Math.max(0.05, this.GM)) / I.z);
      const wnPitch = Math.sqrt(g / this.T) * 1.4;
      const aR = clampA(-(2 * C.zetaRoll * wnRoll * wr + 0.4 * wr * Math.abs(wr)) * wetC, wr, dt);
      const aP = clampA(-(2 * C.zetaHeave * wnPitch * wp + 0.8 * wp * Math.abs(wp)) * wetC, wp, dt);
      const aY = driven ? 0 : clampA(-(0.25 * wyw + 1.2 * wyw * Math.abs(wyw)) * wetC, wyw, dt);
      QX += I.z * aR * fwx + I.x * aP * rtx + I.y * aY * upx;
      QY += I.z * aR * fwy + I.x * aP * rty + I.y * aY * upy;
      QZ += I.z * aR * fwz + I.x * aP * rtz + I.y * aY * upz;
    }
    // ── SH03 pieces. A big stern piece plays the Titanic: it FALLS BACK onto the sea (the break opens slowly), FILLS
    // through the break and RISES toward vertical, HANGS there (trapped air: it sinks no faster than hangSink), then
    // SLIDES UNDER. A bow piece that is under planes away nose down at ~40°. ──
    if (this.phase > 0) {
      this.seqT += dt;
      const t = this.seqT;
      const fall = C.sternFallS;
      const rise = C.sternRiseS;
      let tgt = NaN;
      if (t < fall) {
        this.phase = 1;
        tgt = 0;
      } else if (t < fall + rise) {
        this.phase = 2;
        this.fl.openK = 1;
        tgt = (-C.sternDeg * Math.PI) / 180 * Math.min(1, (t - fall) / rise);
      } else if (t < this.hangEnd) {
        this.phase = 3;
        tgt = (-C.sternDeg * Math.PI) / 180;
      } else this.phase = 4;
      if (tgt === tgt && this.under < 0 && wet > 0.02) {
        const err = tgt - this.pitch;
        const I = this.inertia;
        const wp = wx * rtx + wy * rty + wz * rtz;
        const ap2 = (err * 0.5 + wp * 1.4) * Math.min(1, wetC * 2);
        QX -= I.x * ap2 * rtx;
        QY -= I.x * ap2 * rty;
        QZ -= I.x * ap2 * rtz;
      }
      if (this.phase <= 3 && this.under < 2) {
        // the air in the stern holds her up: no faster than hangSink down (the rise sinks the open end, not the hull)
        const vmin = this.phase === 3 ? -C.hangSink : this.phase === 2 ? -C.hangSink * 2 : -C.hangSink * 4;
        if (vy < vmin) FY += (M * (vmin - vy)) / dt * 0.5;
      }
    }
    if (this.openEnd !== 0 && wet > 0.05) {
      if (this.openEnd < 0 && this.under > 0) {
        // pitch toward −diveDeg (the bow end down) about the hull's right axis
        const tgt = (-C.diveDeg * Math.PI) / 180;
        const err = tgt - this.pitch;
        const I = this.inertia;
        const wp = wx * rtx + wy * rty + wz * rtz;
        // ω about +X (port) dips the bow: d(pitch)/dt = −ω·X, so the pitch acceleration wanted maps to −X torque
        const ap2 = (err * 0.6 + wp * 1.2) * wetC;
        QX -= I.x * ap2 * rtx;
        QY -= I.x * ap2 * rty;
        QZ -= I.x * ap2 * rtz;
      }
    }
    // ── ramming thrust (props wet: the stern station in the water) ──
    if (this.thrust > 0 && this.imm[0] > 0.2) {
      const a = this.a0 * this.thrust * (1 - Math.min(1, Math.max(0, (this.speed - this.vTop * C.ramSpeed) / 3)));
      FX += M * a * fwx;
      FZ += M * a * fwz;
    }
    // ── SH02: the drive (thrust, hull resistance, rudder, lateral resistance at mid-draft, planing, anchor) ──
    if (this.drive) {
      const S = STEP;
      S.tx = tx;
      S.ty = ty;
      S.tz = tz;
      S.vx = vx;
      S.vy = vy;
      S.vz = vz;
      S.wx = wx;
      S.wy = wy;
      S.wz = wz;
      S.cx = cwx;
      S.cy = cwy;
      S.cz = cwz;
      S.M = M;
      S.dt = dt;
      S.wetC = wetC;
      this.drive.apply(this, S);
    }
    // settle detector: afloat, upright, slow, dry inside
    const upright = Math.abs(roll) < 0.17 && Math.abs(this.pitch) < 0.09;
    const slow = hsp < 2.5 && Math.abs(vy) < 0.8 && Math.abs(wx) + Math.abs(wy) + Math.abs(wz) < 0.12;
    if (upright && slow && this.submerged > 0.5 && this.grounded === 0 && this.holes === 0 && this.floodFrac < 0.02) this.settleT += dt;
    else this.settleT = 0;
    // one impulse + one torque impulse
    _imp.x = FX * dt;
    _imp.y = FY * dt;
    _imp.z = FZ * dt;
    _tq.x = QX * dt;
    _tq.y = QY * dt;
    _tq.z = QZ * dt;
    body.applyImpulse(_imp, true);
    body.applyTorqueImpulse(_tq, true);
  }
}
