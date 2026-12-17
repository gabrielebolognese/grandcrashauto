import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { TOLL, tollFan, tollHalfAt, tollKind, tollPointAt, type TollGate, type TollPt } from '../../highway/net/tollgate';
import { laneStart, laneWOf, type EdgeRoute } from '../../highway/net/route';
import { cfg } from '../../highway/net/lattice';
import { GeoB } from '../works/geo';
import type { DestructibleHandle } from '../damage/types';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import type { Lane, Road } from '../traffic/Lanes';
import { F_ALIVE } from '../traffic/TrafficSim';
import { TOLLCFG } from './config';
import { TC, type TollKit } from './kit';
import type { ReceiptKind } from './Receipt';

/**
 * T5-N08 · one toll plaza near the player: the fanned pavement + islands + paint (one merged mesh), 48 booths, 48
 * barrier arms, 48 LED lane signals (instanced), the canopy / columns / LED rods / toll tower / footbridge (one
 * instanced unit-box mesh with instance colours), colliders (ctx.colliders, streamed), D01 targets (booths, columns,
 * storeys, footbridge, arms), the R04 booth roads (one per open fan booth, knot roads between the plaza's two cuts)
 * with cash stops, and every way it breaks: arms snapped by cars, booths bursting, the canopy's hinged / travelling
 * fold, the tower pancaking.
 * Frame: `root` at the gate centre (ABSOLUTE cx, 0, cz → LOCAL); geometry is root-local with ABSOLUTE heights.
 */

export interface PlazaHooks {
  count(kind: ReceiptKind, n: number, at: THREE.Vector3): void;
  /** the canopy started folding (travelling) */
  fold(): void;
}

const NB = TOLL.booths;
const ROWS = 3;
const ROW_DS = 14;
const DEPTH = 36;
const LED_DS = 16;
const LED_Y = 7.4;
const ARM_DS = 4;
const BRIDGE_DS = 26;
const BRIDGE_Y = 8.5;
const STOREY_H = 4;
const STOREYS = 7;
const TOWER_W = 13;

const _p: TollPt = { x: 0, y: 0, z: 0, tx: 0, tz: 1, bank: 0 };
const _p2: TollPt = { x: 0, y: 0, z: 0, tx: 0, tz: 1, bank: 0 };
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _s = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _bx = new THREE.Vector3();
const _by = new THREE.Vector3();
const _bz = new THREE.Vector3();
const _hitP = new THREE.Vector3();
const _armP = new THREE.Vector3();
const _armV = new THREE.Vector3();
const _armW = new THREE.Vector3();
const _e = new THREE.Euler();
const _col = new THREE.Color();
const _tagP = new THREE.Vector3();

/** One canopy panel (2 pieces between two column lines, or 1 cantilever piece). */
interface Panel {
  lineA: number;
  lineB: number;
  /** parts indices (pieces, glow strips, LED rods) */
  parts: number[];
  leds: number[];
  /** 0 standing, 1 falling, 2 down */
  st: number;
  mode: 'hinge' | 'flat';
  h: THREE.Vector3;
  axisSign: number;
  ang: number;
  angV: number;
  angEnd: number;
  dy: number;
  vy: number;
  dyEnd: number;
  tilt: number;
  delay: number;
  /** footprint (|l| range on its side via signed l, s range) */
  l0: number;
  l1: number;
  colId: number;
  pendingCol: boolean;
  T: THREE.Matrix4;
}

interface BoothLane {
  road: Road | null;
  lane: Lane | null;
  /** lane progress of the arm / the stop */
  pArm: number;
  cash: boolean;
  st: number;
  t: number;
  car: number;
  seed: number;
  closed: number[];
  idle: number;
}

export class Plaza {
  readonly root = new THREE.Group();
  ready = false;
  private static: THREE.Mesh | null = null;
  booths: THREE.InstancedMesh | null = null;
  arms: THREE.InstancedMesh | null = null;
  parts: THREE.InstancedMesh | null = null;
  leds: THREE.InstancedMesh | null = null;
  private ledAttr: THREE.InstancedBufferAttribute | null = null;
  private ledState = new Float32Array(NB * 2);
  private ledBase = new Float32Array(NB * 2);
  private ledDead = new Uint8Array(NB * 2);
  private ledRest: THREE.Matrix4[] = [];
  // booths / arms (index b = sd·NB + q, sd 0 = σ+, 1 = σ−)
  boothDown = new Uint8Array(NB * 2);
  armDown = new Uint8Array(NB * 2);
  private armAng = new Float32Array(NB * 2);
  private armTgt = new Float32Array(NB * 2);
  private armHinge: THREE.Vector3[] = [];
  private armReach = new Float32Array(NB * 2);
  private armYaw = new Float32Array(NB * 2);
  /** arm line: station + lateral span (signed l, lo < hi) for the crossing test */
  private armLo = new Float32Array(NB * 2);
  private armHi = new Float32Array(NB * 2);
  private armS = new Float32Array(NB * 2);
  private boothRest: THREE.Matrix4[] = [];
  private boothCol: (RAPIER.Collider | null)[] = new Array(NB * 2).fill(null);
  private hBooth: (DestructibleHandle | null)[] = [];
  private hArm: (DestructibleHandle | null)[] = [];
  private hCol: (DestructibleHandle | null)[] = [];
  private hStorey: (DestructibleHandle | null)[] = [];
  private hBridge: (DestructibleHandle | null)[] = [];
  // canopy
  private lines: number[] = [];
  private lineFailed: Uint8Array = new Uint8Array(0);
  colDown: Uint8Array = new Uint8Array(0);
  private colAng = new Float32Array(0);
  private colDir = new Float32Array(0);
  private colPart: number[] = [];
  private colCollider: (RAPIER.Collider | null)[] = [];
  panels: Panel[] = [];
  private partRest: THREE.Matrix4[] = [];
  private partsDirty = false;
  folding = false;
  /** seconds of smoke over the canopy (burning tankers): the LED signals flicker */
  smoke = 0;
  private foldQueue: { p: number; t: number }[] = [];
  // tower + footbridge
  private storeyPart: number[] = [];
  storeyDown: Uint8Array = new Uint8Array(STOREYS);
  private storeyY = new Float32Array(STOREYS + 2);
  private storeyV = new Float32Array(STOREYS + 2);
  private storeyBase = new Float32Array(STOREYS + 2);
  private storeyCol: (RAPIER.Collider | null)[] = [];
  towerDown = false;
  private bridgePart: number[] = [];
  bridgeDown: Uint8Array = new Uint8Array(0);
  private bridgeY = new Float32Array(0);
  private bridgeV = new Float32Array(0);
  // colliders
  private colIds: number[] = [];
  // traffic
  private boothLanes: (BoothLane | null)[] = new Array(NB * 2).fill(null);
  private roadsAdded = false;
  private roadsT = 0;
  private serviceT = 0;
  // player crossing
  private prevS = NaN;
  private prevL = NaN;
  /** frame: tangent / lateral unit (+l) */
  private tx: number;
  private tz: number;
  private ox = 0;
  private oz = 0;
  private flickerT = 0;
  readonly stats = { arms: 0, booths: 0, columns: 0, panels: 0, storeys: 0, leds: 0, served: 0 };

  constructor(private ctx: GameContext, readonly g: TollGate, readonly r: EdgeRoute, private kit: TollKit, private hooks: PlazaHooks) {
    this.tx = g.tx;
    this.tz = g.tz;
    const o = ctx.origin.offset;
    this.root.position.set(g.cx - o.x, 0, g.cz - o.z);
    this.root.name = `tollgate.${g.id}`;
    this.root.userData.owner = 'tollgate';
  }

  // ───────────────────────────── frame helpers ─────────────────────────────
  /** Root-local point at station s, lateral l, height h over the road surface. */
  private loc(s: number, l: number, h: number, out: THREE.Vector3): THREE.Vector3 {
    tollPointAt(this.r, s, l, _p);
    return out.set(_p.x - this.g.cx, _p.y + h, _p.z - this.g.cz);
  }
  private locA(s: number, l: number, h: number): number[] {
    tollPointAt(this.r, s, l, _p);
    return [_p.x - this.g.cx, _p.y + h, _p.z - this.g.cz];
  }
  private yawAt(s: number): number {
    tollPointAt(this.r, s, 0, _p2);
    return Math.atan2(_p2.tx, _p2.tz);
  }
  /** Signed |l| of side sd. */
  private sig(sd: number): number {
    return sd === 0 ? 1 : -1;
  }
  private roofH(l: number): number {
    return 16 + 5 * (0.5 + 0.5 * Math.cos((2 * Math.PI * l) / 92));
  }

  // ───────────────────────────── build ─────────────────────────────
  *buildJob(): Generator<void, void> {
    const o = this.ctx.origin.offset;
    this.root.position.set(this.g.cx - o.x, 0, this.g.cz - o.z);
    this.ctx.engine.scene.add(this.root);
    this.root.visible = false;
    yield* this.buildStatic();
    yield;
    this.buildBooths();
    yield;
    this.buildParts();
    yield;
    this.buildLeds();
    yield;
    this.addColliders();
    yield;
    this.registerDamage();
    this.ready = true;
    this.root.visible = true;
  }

  private *buildStatic(): Generator<void, void> {
    const g = this.g, b = new GeoB();
    const T = TOLL;
    const C = cfg();
    const laneW = laneWOf(this.r.cls), a0 = laneStart(this.r.cls);
    const e = a0 + g.K * laneW; // carriageway edge line
    const step = 10;
    const asph: readonly number[] = [0.24, 0.245, 0.265];
    // fanned pavement both sides (outside the carriageway's paved edge)
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      for (let s = g.s0; s < g.s1 - 1e-3; s += step) {
        const s2 = Math.min(g.s1, s + step);
        const wa = tollHalfAt(g, s, σ), wb = tollHalfAt(g, s2, σ);
        if (wa - g.a2 < 0.05 && wb - g.a2 < 0.05) continue;
        b.quad(this.locA(s, σ * g.a2, 0.025), this.locA(s, σ * wa, 0.025), this.locA(s2, σ * wb, 0.025), this.locA(s2, σ * g.a2, 0.025), asph);
        // edge line + apron kerb
        b.quad(this.locA(s, σ * (wa - 0.6), 0.04), this.locA(s, σ * (wa - 0.35), 0.04), this.locA(s2, σ * (wb - 0.35), 0.04), this.locA(s2, σ * (wb - 0.6), 0.04), TC.paint);
        b.quad(this.locA(s, σ * wa, 0.0), this.locA(s, σ * wa, 0.2), this.locA(s2, σ * wb, 0.2), this.locA(s2, σ * wb, 0.0), TC.kerb);
        b.quad(this.locA(s, σ * wa, 0.2), this.locA(s, σ * (wa + 0.35), 0.2), this.locA(s2, σ * (wb + 0.35), 0.2), this.locA(s2, σ * wb, 0.2), TC.kerb);
        // the old outer shoulder line goes on as a dashed booth-lane divider where the fan opens
        const f = tollFan(g, (s + s2) / 2, σ);
        if (f > 0.1 && Math.floor(s / 6) % 2 === 0) b.quad(this.locA(s, σ * (g.a2 - 2.9), 0.035), this.locA(s, σ * (g.a2 - 2.75), 0.035), this.locA(s2, σ * (g.a2 - 2.75), 0.035), this.locA(s2, σ * (g.a2 - 2.9), 0.035), TC.paint);
      }
      yield;
      // booth lane dividers on the fan (they follow the fan out to each island nose)
      const nose0 = g.bc - 18, nose1 = g.bc + 18;
      for (let q = g.K; q < NB; q++) {
        for (let s = g.s0; s < g.s1 - 1e-3; s += 6) {
          if (s > nose0 - 2 && s < nose1 + 2) continue;
          if (Math.floor(s / 6) % 2) continue;
          const s2 = Math.min(g.s1, s + 4);
          const fa = tollFan(g, s, σ), fb = tollFan(g, s2, σ);
          if (fa < 0.12 || fb < 0.12) continue;
          const la = e + (g.isl[q] - e) * fa, lb = e + (g.isl[q] - e) * fb;
          b.quad(this.locA(s, σ * (la - 0.08), 0.035), this.locA(s, σ * (la + 0.08), 0.035), this.locA(s2, σ * (lb + 0.08), 0.035), this.locA(s2, σ * (lb - 0.08), 0.035), TC.paint);
        }
      }
      // islands (kerbed concrete) with yellow noses, arm posts, stop lines, rumble strips
      for (let q = 0; q < NB; q++) {
        const lc = σ * g.isl[q], hw = g.islW[q] / 2;
        this.slab(b, nose0, nose1, lc - hw, lc + hw, 0.22, TC.concrete, TC.kerb);
        this.slab(b, nose0 - 2.5, nose0, lc - hw * 0.8, lc + hw * 0.8, 0.24, TC.yellow, TC.black);
        this.slab(b, nose1, nose1 + 2.5, lc - hw * 0.8, lc + hw * 0.8, 0.24, TC.yellow, TC.black);
        // arm post on the island's inner edge, downstream of the booth
        const sa = g.bc + σ * ARM_DS;
        const lp = σ * (g.isl[q] - hw + 0.2);
        this.slab(b, sa - 0.15, sa + 0.15, lp - 0.15, lp + 0.15, 1.15, TC.steel, TC.yellow);
        // stop line across lane q
        const lo = q === 0 ? C.medianHalf + 0.3 : g.isl[q - 1] + g.islW[q - 1] / 2;
        const li = g.isl[q] - hw;
        b.quad(this.locA(sa + σ * 1.2, σ * lo, 0.035), this.locA(sa + σ * 1.2, σ * li, 0.035), this.locA(sa + σ * 1.6, σ * li, 0.035), this.locA(sa + σ * 1.6, σ * lo, 0.035), TC.paint);
      }
      // rumble strips across every lane before the booths
      for (let k = 0; k < 4; k++) {
        const s = σ > 0 ? g.b0 - 26 - k * 5 : g.b1 + 26 + k * 5;
        const w = tollHalfAt(g, s, σ) - 0.8;
        b.quad(this.locA(s, σ * (C.medianHalf + 0.5), 0.035), this.locA(s, σ * w, 0.035), this.locA(s + 0.45, σ * w, 0.035), this.locA(s + 0.45, σ * (C.medianHalf + 0.5), 0.035), TC.paint);
      }
      yield;
    }
    // column plinths
    this.makeLines();
    for (const l of this.lines) for (let rI = 0; rI < ROWS; rI++) {
      const s = g.bc + (rI - 1) * ROW_DS;
      this.slab(b, s - 1, s + 1, l - 1, l + 1, 0.6, TC.concrete, TC.kerb);
    }
    // the staff car park + the tower plinth (tower side)
    {
      const σ = g.towerSide;
      const l0 = g.half + 8, l1 = g.towerL + 30;
      for (let s = g.bc - 36; s < g.bc + 36; s += 12) {
        const s2 = s + 12;
        b.quad(this.locA(s, σ * l0, 0.03), this.locA(s, σ * l1, 0.03), this.locA(s2, σ * l1, 0.03), this.locA(s2, σ * l0, 0.03), asph);
      }
      for (let k = 0; k < 11; k++) {
        const s = g.bc + 14 + k * 0; // (bays along the lot edge)
        const l = l0 + 6 + k * 3;
        b.quad(this.locA(s, σ * l, 0.045), this.locA(s, σ * (l + 0.12), 0.045), this.locA(s + 5.5, σ * (l + 0.12), 0.045), this.locA(s + 5.5, σ * l, 0.045), TC.paint);
      }
      const tl = g.towerL;
      this.slab(b, g.towerS - TOWER_W / 2 - 2, g.towerS + TOWER_W / 2 + 2, σ * tl - TOWER_W / 2 - 2, σ * tl + TOWER_W / 2 + 2, 0.4, TC.concrete, TC.kerb);
      // footbridge piers (on every 5th island, both sides) — static, the deck segments can fall
      for (const sd of [0, 1]) {
        const σ2 = this.sig(sd);
        for (let q = 4; q < NB; q += 5) {
          const l = σ2 * g.isl[q];
          this.slab(b, g.bc + BRIDGE_DS - 0.5, g.bc + BRIDGE_DS + 0.5, l - 0.5, l + 0.5, BRIDGE_Y - 0.6, TC.cream, TC.cream);
        }
      }
    }
    void T;
    const geo = b.geometry();
    const m = new THREE.Mesh(geo, this.kit.mat);
    m.receiveShadow = true;
    m.castShadow = false;
    m.name = 'tollgate.static';
    this.root.add(m);
    this.static = m;
  }

  /** A box along the road from station s0 to s1, lateral l0 … l1 (signed), height h (top colour, side colour). */
  private slab(b: GeoB, s0: number, s1: number, l0: number, l1: number, h: number, top: readonly number[], side: readonly number[]): void {
    const A0 = this.locA(s0, l0, 0), A1 = this.locA(s0, l1, 0), B1 = this.locA(s1, l1, 0), B0 = this.locA(s1, l0, 0);
    const up = (p: number[]) => [p[0], p[1] + h, p[2]];
    b.quad(up(A0), up(A1), up(B1), up(B0), top);
    b.quad(A0, A1, up(A1), up(A0), side);
    b.quad(B0, B1, up(B1), up(B0), side);
    b.quad(A0, B0, up(B0), up(A0), side);
    b.quad(A1, B1, up(B1), up(A1), side);
  }

  private makeLines(): void {
    if (this.lines.length) return;
    const g = this.g;
    const K = g.K;
    const qs = [0, K, K + 5, K + 10, K + 15, NB - 1];
    const L: number[] = [];
    for (let k = qs.length - 1; k >= 0; k--) L.push(-g.isl[qs[k]]);
    for (const q of qs) L.push(g.isl[q]);
    this.lines = L;
    this.lineFailed = new Uint8Array(L.length);
  }

  private boothMatrix(sd: number, q: number, out: THREE.Matrix4): THREE.Matrix4 {
    const g = this.g, σ = this.sig(sd);
    this.loc(g.bc, σ * g.isl[q], 0.22, _v);
    _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.yawAt(g.bc) + (σ < 0 ? Math.PI : 0));
    _s.set(Math.max(0.8, g.islW[q] - 0.25), 1, 1);
    return out.compose(_v, _q, _s);
  }

  private buildBooths(): void {
    const g = this.g, k = this.kit;
    const C = cfg();
    const booths = new THREE.InstancedMesh(k.booth, k.mat, NB * 2);
    const arms = new THREE.InstancedMesh(k.arm, k.mat, NB * 2);
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      for (let q = 0; q < NB; q++) {
        const b = sd * NB + q;
        const M = this.boothMatrix(sd, q, new THREE.Matrix4());
        this.boothRest[b] = M;
        booths.setMatrixAt(b, M);
        // arm: hinge on the island's inner edge, across lane q toward the median
        const sa = g.bc + σ * ARM_DS;
        const hw = g.islW[q] / 2;
        const li = g.isl[q] - hw;
        const lo = q === 0 ? C.medianHalf + 0.3 : g.isl[q - 1] + g.islW[q - 1] / 2;
        const hinge = this.loc(sa, σ * (li + 0.05), 1.05, new THREE.Vector3());
        this.armHinge[b] = hinge;
        this.armReach[b] = Math.max(1.5, li - lo - 0.25);
        // +x of the arm points toward the median (−σ·lateral): lateral unit = (−tz, 0, tx)
        tollPointAt(this.r, sa, 0, _p2);
        const dx = σ * _p2.tz, dz = -σ * _p2.tx;
        this.armYaw[b] = Math.atan2(-dz, dx);
        // the crossing test runs in the gate's tangent frame (exact on a curve): project the hinge into it
        const hs = g.bc + hinge.x * this.tx + hinge.z * this.tz, hl = hinge.x * -this.tz + hinge.z * this.tx;
        const reach = this.armReach[b];
        this.armS[b] = hs;
        this.armLo[b] = σ > 0 ? hl - reach : hl;
        this.armHi[b] = σ > 0 ? hl : hl + reach;
        this.armMatrix(b);
        arms.setMatrixAt(b, _m);
      }
    }
    for (const m of [booths, arms]) {
      m.castShadow = !!this.ctx.quality.current.shadows;
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.userData.owner = 'tollgate';
      this.root.add(m);
    }
    booths.name = 'tollgate.booths';
    arms.name = 'tollgate.arms';
    this.booths = booths;
    this.arms = arms;
  }

  private armMatrix(b: number): THREE.Matrix4 {
    _e.set(0, this.armYaw[b], this.armAng[b] * 1.4, 'YXZ');
    _q.setFromEuler(_e);
    _s.set(this.armDown[b] ? 0 : this.armReach[b], this.armDown[b] ? 0 : 1, this.armDown[b] ? 0 : 1);
    return _m.compose(this.armHinge[b], _q, _s);
  }

  /** Box part matrix from two root-local points along its width axis (a → b), depth along the route tangent. */
  private partBox(a: THREE.Vector3, bb: THREE.Vector3, depth: number, thick: number, out: THREE.Matrix4): THREE.Matrix4 {
    _bx.subVectors(bb, a);
    const w = _bx.length();
    _bx.multiplyScalar(1 / Math.max(1e-6, w));
    _bz.set(this.tx, 0, this.tz);
    _by.crossVectors(_bz, _bx).normalize();
    _bz.crossVectors(_bx, _by).normalize();
    out.makeBasis(_bx, _by, _bz);
    out.scale(_s.set(w, thick, depth));
    _v.addVectors(a, bb).multiplyScalar(0.5).addScaledVector(_by, -thick / 2);
    out.setPosition(_v);
    return out;
  }

  private buildParts(): void {
    const g = this.g, k = this.kit;
    this.makeLines();
    const L = this.lines;
    const nL = L.length;
    const M: THREE.Matrix4[] = [];
    const cols: number[] = [];
    const add = (m: THREE.Matrix4, c: readonly number[]) => {
      M.push(m);
      cols.push(c[0], c[1], c[2]);
      return M.length - 1;
    };
    const yRoad = (l: number) => {
      tollPointAt(this.r, g.bc, l, _p);
      return _p.y;
    };
    // columns (line j, row r) = index j·3 + r
    this.colDown = new Uint8Array(nL * ROWS);
    this.colAng = new Float32Array(nL * ROWS);
    this.colDir = new Float32Array(nL * ROWS);
    for (let j = 0; j < nL; j++) {
      const top = yRoad(L[j]) + this.roofH(L[j]) - 0.6;
      for (let rI = 0; rI < ROWS; rI++) {
        const s = g.bc + (rI - 1) * ROW_DS;
        this.loc(s, L[j], 0.6, _v);
        const m = new THREE.Matrix4().compose(_v, _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.yawAt(s)), _s.set(1.3, top - _v.y, 1.3));
        this.colPart.push(add(m, [0.97, 0.96, 0.93]));
        this.colDir[j * ROWS + rI] = (j < nL / 2 ? -1 : 1) * (0.6 + ((j * 7 + rI * 3) % 5) * 0.1);
      }
    }
    // panels: cantilever 0, inner 1 … nL−1, cantilever nL
    const P: Panel[] = [];
    const mkPanel = (lineA: number, lineB: number, l0: number, l1: number): Panel => ({
      lineA, lineB, parts: [], leds: [], st: 0, mode: 'flat', h: new THREE.Vector3(), axisSign: 1, ang: 0, angV: 0, angEnd: 0, dy: 0, vy: 0, dyEnd: 0,
      tilt: 0, delay: 0, l0, l1, colId: -1, pendingCol: false, T: new THREE.Matrix4(),
    });
    const roofPt = (l: number, h: number, out: THREE.Vector3) => this.loc(g.bc, l, h, out);
    const pieces = (pn: Panel, la: number, ha: number, lb: number, hb: number) => {
      const A = roofPt(la, ha, new THREE.Vector3()), B = roofPt(lb, hb, new THREE.Vector3());
      pn.parts.push(add(this.partBox(A, B, DEPTH, 1.1, new THREE.Matrix4()), [0.96, 0.96, 0.95]));
      // light strip under it (glows at night)
      const A2 = A.clone().lerp(B, 0.3).addScaledVector(THREE.Object3D.DEFAULT_UP, -1.15), B2 = A.clone().lerp(B, 0.7).addScaledVector(THREE.Object3D.DEFAULT_UP, -1.15);
      pn.parts.push(add(this.partBox(A2, B2, DEPTH - 4, 0.12, new THREE.Matrix4()), TC.glow));
    };
    const cant = 22;
    {
      const pn = mkPanel(0, 0, L[0] - cant, L[0]);
      pieces(pn, L[0] - cant, this.roofH(L[0]) - 2.5, L[0], this.roofH(L[0]));
      P.push(pn);
    }
    for (let j = 0; j + 1 < nL; j++) {
      const la = L[j], lb = L[j + 1], lm = (la + lb) / 2;
      const pn = mkPanel(j, j + 1, la, lb);
      pieces(pn, la, this.roofH(la), lm, this.roofH(lm));
      pieces(pn, lm, this.roofH(lm), lb, this.roofH(lb));
      P.push(pn);
    }
    {
      const pn = mkPanel(nL - 1, nL - 1, L[nL - 1], L[nL - 1] + cant);
      pieces(pn, L[nL - 1], this.roofH(L[nL - 1]), L[nL - 1] + cant, this.roofH(L[nL - 1]) - 2.5);
      P.push(pn);
    }
    this.panels = P;
    // LED rods (LED top → roof) belong to the panel above the lane
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      for (let q = 0; q < NB; q++) {
        const b = sd * NB + q;
        const l = σ * g.lat[q];
        const s = g.bc - σ * LED_DS;
        const pi = this.panelAt(l);
        const top = yRoad(l) + this.roofH(l) - 1.1;
        this.loc(s, l, LED_Y, _v);
        const m = new THREE.Matrix4().compose(_v, _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.yawAt(s)), _s.set(0.14, Math.max(0.5, top - _v.y), 0.14));
        const idx = add(m, TC.steel);
        if (pi >= 0) {
          P[pi].parts.push(idx);
          P[pi].leds.push(b);
        }
      }
    }
    // toll tower: 7 storeys (the top one glazed) + a roof cap, and the footbridge segments
    {
      const σ = g.towerSide;
      this.loc(g.towerS, σ * g.towerL, 0.4, _v);
      const y0 = _v.y;
      const yaw = this.yawAt(g.towerS);
      for (let k2 = 0; k2 < STOREYS; k2++) {
        const top = k2 === STOREYS - 1;
        const m = new THREE.Matrix4().compose(_v2.set(_v.x, y0 + k2 * STOREY_H, _v.z), _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yaw), _s.set(top ? TOWER_W + 1 : TOWER_W, STOREY_H - 0.15, top ? TOWER_W + 1 : TOWER_W));
        this.storeyPart.push(add(m, top ? TC.glow : k2 % 2 ? [0.95, 0.9, 0.8] : [0.93, 0.62, 0.55]));
        this.storeyBase[k2] = y0 + k2 * STOREY_H;
        this.storeyY[k2] = this.storeyBase[k2];
      }
      const m = new THREE.Matrix4().compose(_v2.set(_v.x, y0 + STOREYS * STOREY_H, _v.z), _q, _s.set(TOWER_W + 2, 0.8, TOWER_W + 2));
      this.storeyPart.push(add(m, TC.coral));
      this.storeyBase[STOREYS] = y0 + STOREYS * STOREY_H;
      this.storeyY[STOREYS] = this.storeyBase[STOREYS];
      // footbridge: from the tower across every lane to the far apron
      const lA = σ * (g.towerL - TOWER_W / 2), lB = -σ * (g.half + 2);
      const n = Math.max(4, Math.round(Math.abs(lB - lA) / 30));
      this.bridgeDown = new Uint8Array(n);
      this.bridgeY = new Float32Array(n);
      this.bridgeV = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const la = lA + ((lB - lA) * i) / n, lb = lA + ((lB - lA) * (i + 1)) / n;
        const A = this.loc(g.bc + BRIDGE_DS, la, BRIDGE_Y, new THREE.Vector3()), B = this.loc(g.bc + BRIDGE_DS, lb, BRIDGE_Y, new THREE.Vector3());
        this.bridgePart.push(add(this.partBox(A, B, 3.2, 1.6, new THREE.Matrix4()), i % 2 ? [0.95, 0.9, 0.8] : [0.36, 0.75, 0.68]));
      }
    }
    const mesh = new THREE.InstancedMesh(k.block, k.mat, M.length);
    for (let i = 0; i < M.length; i++) {
      mesh.setMatrixAt(i, M[i]);
      mesh.setColorAt(i, _col.setRGB(cols[i * 3], cols[i * 3 + 1], cols[i * 3 + 2]));
    }
    this.partRest = M;
    mesh.castShadow = !!this.ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.name = 'tollgate.canopy';
    mesh.userData.owner = 'tollgate';
    this.root.add(mesh);
    this.parts = mesh;
  }

  /** Panel index under signed lateral l (−1 = none). */
  private panelAt(l: number): number {
    for (let i = 0; i < this.panels.length; i++) {
      const p = this.panels[i];
      if (l >= Math.min(p.l0, p.l1) && l <= Math.max(p.l0, p.l1)) return i;
    }
    return -1;
  }

  private buildLeds(): void {
    const g = this.g;
    const m = new THREE.InstancedMesh(this.kit.ledBox.clone(), this.kit.led, NB * 2);
    const attr = new THREE.InstancedBufferAttribute(this.ledState, 1);
    attr.setUsage(THREE.DynamicDrawUsage);
    m.geometry.setAttribute('aLed', attr);
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      for (let q = 0; q < NB; q++) {
        const b = sd * NB + q;
        const s = g.bc - σ * LED_DS;
        this.loc(s, σ * g.lat[q], LED_Y, _v);
        const M = new THREE.Matrix4().compose(_v, _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.yawAt(s) + (σ < 0 ? Math.PI : 0)), _s.set(1, 1, 1));
        this.ledRest[b] = M;
        m.setMatrixAt(b, M);
        const kd = tollKind(g, σ, q);
        this.ledBase[b] = kd === 0 ? 1 : kd === 1 ? 3 : 2;
        this.ledState[b] = this.ledBase[b];
      }
    }
    m.frustumCulled = false;
    m.name = 'tollgate.leds';
    m.userData.owner = 'tollgate';
    this.root.add(m);
    this.leds = m;
    this.ledAttr = attr;
  }

  // ───────────────────────────── colliders ─────────────────────────────
  private addColliders(): void {
    const ctx = this.ctx, g = this.g, cs = ctx.colliders;
    const grp = groups(G.WORLD);
    const id = g.id;
    // fanned pavement: one trimesh per side per 120 m
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      for (let s0 = g.s0; s0 < g.s1 - 1; s0 += 120) {
        const s1 = Math.min(g.s1, s0 + 120);
        const box = this.aabb(s0, s1, σ * (g.a2 - 1), σ * (tollHalfAt(g, (s0 + s1) / 2, σ) + 40), -5, 10);
        this.colIds.push(cs.addStatic('tollgate', box, () => {
          const o = ctx.origin.offset;
          const vs: number[] = [], ix: number[] = [];
          let n = 0;
          for (let s = s0; s <= s1 + 1e-3; s += 10) {
            const w = tollHalfAt(g, s, σ);
            tollPointAt(this.r, s, σ * (g.a2 - 0.3), _p);
            vs.push(_p.x - o.x, _p.y + 0.02, _p.z - o.z);
            tollPointAt(this.r, s, σ * (w + 0.3), _p);
            vs.push(_p.x - o.x, _p.y + 0.02, _p.z - o.z);
            if (n > 0) {
              const a = 2 * (n - 1);
              ix.push(a, a + 1, a + 3, a, a + 3, a + 2);
            }
            n++;
          }
          if (ix.length < 3) return [];
          const c = ctx.physics.world.createCollider(RAPIER.ColliderDesc.trimesh(new Float32Array(vs), new Uint32Array(ix)).setCollisionGroups(grp).setFriction(1));
          ctx.physics.tag(c, { kind: 'road', material: 'asphalt' });
          return [c];
        }));
      }
    }
    // islands (low kerbs) + booths, per side per 6 lanes
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      for (let q0 = 0; q0 < NB; q0 += 6) {
        const q1 = Math.min(NB, q0 + 6);
        const box = this.aabb(g.bc - 20, g.bc + 20, σ * (g.isl[q0] - 2), σ * (g.isl[q1 - 1] + 2), -2, 6);
        this.colIds.push(cs.addStatic('tollgate', box, () => {
          const out: RAPIER.Collider[] = [];
          const w = ctx.physics.world, o = ctx.origin.offset;
          const yaw = this.yawAt(g.bc);
          _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yaw);
          for (let q = q0; q < q1; q++) {
            const b = sd * NB + q;
            tollPointAt(this.r, g.bc, σ * g.isl[q], _p);
            const isl = w.createCollider(RAPIER.ColliderDesc.cuboid(g.islW[q] / 2, 0.11, 18).setTranslation(_p.x - o.x, _p.y + 0.11, _p.z - o.z).setRotation(_q).setCollisionGroups(grp));
            ctx.physics.tag(isl, { kind: 'staticProp', material: 'concrete', data: { toll: id, island: b } });
            out.push(isl);
            const bw = Math.max(0.8, g.islW[q] - 0.25) / 2;
            const c = w.createCollider(RAPIER.ColliderDesc.cuboid(bw, 1.35, 1.7).setTranslation(_p.x - o.x, _p.y + 0.22 + 1.35, _p.z - o.z).setRotation(_q).setCollisionGroups(grp));
            ctx.physics.tag(c, { kind: 'building', material: 'glass', data: { toll: id, booth: b } });
            if (this.boothDown[b]) c.setEnabled(false);
            this.boothCol[b] = c;
            out.push(c);
          }
          return out;
        }));
      }
    }
    // columns (one entry per line)
    const L = this.lines;
    this.colCollider = new Array(L.length * ROWS).fill(null);
    for (let j = 0; j < L.length; j++) {
      const box = this.aabb(g.bc - ROW_DS - 2, g.bc + ROW_DS + 2, L[j] - 2, L[j] + 2, -2, 30);
      this.colIds.push(cs.addStatic('tollgate', box, () => {
        const out: RAPIER.Collider[] = [];
        const w = ctx.physics.world, o = ctx.origin.offset;
        for (let rI = 0; rI < ROWS; rI++) {
          const c = j * ROWS + rI;
          const s = g.bc + (rI - 1) * ROW_DS;
          tollPointAt(this.r, s, L[j], _p);
          const h = this.roofH(L[j]) / 2;
          _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, Math.atan2(_p.tx, _p.tz));
          const col = w.createCollider(RAPIER.ColliderDesc.cuboid(0.65, h, 0.65).setTranslation(_p.x - o.x, _p.y + h, _p.z - o.z).setRotation(_q).setCollisionGroups(grp));
          ctx.physics.tag(col, { kind: 'building', material: 'concrete', data: { toll: id, column: c } });
          if (this.colDown[c]) col.setEnabled(false);
          this.colCollider[c] = col;
          out.push(col);
        }
        return out;
      }));
    }
    // tower storeys
    {
      const σ = g.towerSide;
      tollPointAt(this.r, g.towerS, σ * g.towerL, _p2);
      const tx = _p2.x, tz = _p2.z, ty = _p2.y + 0.4;
      const yaw = Math.atan2(_p2.tx, _p2.tz);
      this.storeyCol = new Array(STOREYS).fill(null);
      this.colIds.push(cs.addStatic('tollgate', { minX: tx - 12, minZ: tz - 12, maxX: tx + 12, maxZ: tz + 12, minY: ty - 2, maxY: ty + 40 }, () => {
        const out: RAPIER.Collider[] = [];
        const w = ctx.physics.world, o = ctx.origin.offset;
        _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yaw);
        for (let k = 0; k < STOREYS; k++) {
          const c = w.createCollider(RAPIER.ColliderDesc.cuboid(TOWER_W / 2, STOREY_H / 2, TOWER_W / 2).setTranslation(tx - o.x, ty + k * STOREY_H + STOREY_H / 2, tz - o.z).setRotation(_q).setCollisionGroups(grp));
          ctx.physics.tag(c, { kind: 'building', material: 'concrete', data: { toll: id, storey: k } });
          if (this.storeyDown[k] || this.towerDown) c.setEnabled(false);
          this.storeyCol[k] = c;
          out.push(c);
        }
        return out;
      }));
    }
  }

  /** ABSOLUTE aabb of a station / signed-lateral window. */
  private aabb(s0: number, s1: number, l0: number, l1: number, y0: number, y1: number): { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number } {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, my = 0;
    for (const s of [s0, (s0 + s1) / 2, s1]) for (const l of [l0, l1]) {
      tollPointAt(this.r, s, l, _p);
      minX = Math.min(minX, _p.x);
      maxX = Math.max(maxX, _p.x);
      minZ = Math.min(minZ, _p.z);
      maxZ = Math.max(maxZ, _p.z);
      my = _p.y;
    }
    return { minX, minZ, maxX, maxZ, minY: my + y0, maxY: my + y1 };
  }

  // ───────────────────────────── D01 ─────────────────────────────
  private registerDamage(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const g = this.g, rp = this.root.position;
    const toScene = (v: THREE.Vector3) => v.add(rp);
    for (let b = 0; b < NB * 2; b++) {
      const sd = b < NB ? 0 : 1, q = b % NB, σ = this.sig(sd);
      this.loc(g.bc, σ * g.isl[q], 1.6, _v);
      toScene(_v);
      const bb = b;
      this.hBooth[b] = D.register({
        kind: 'structure', material: 'glass', center: _v, half: new THREE.Vector3(Math.max(0.5, g.islW[q] / 2), 1.4, 1.8), yaw: this.yawAt(g.bc), hp: TOLLCFG.boothHp,
        onHit: () => {
          /* the booth wobbles: nothing to draw */
        },
        onDestroyed: (_h, hit) => this.breakBooth(bb, hit?.dir ?? null),
        onRestore: () => this.restoreBooth(bb),
      });
      // arm (hp 25): blasts snap them too
      this.loc(g.bc + σ * ARM_DS, σ * (g.isl[q] - g.islW[q] / 2 - this.armReach[b] / 2), 1.05, _v);
      toScene(_v);
      this.hArm[b] = D.register({
        kind: 'prop', material: 'metal', center: _v, radius: this.armReach[b] / 2, hp: 25, noTarget: true,
        onHit: () => {
          /* nothing */
        },
        onDestroyed: () => this.breakArm(bb, null, 0),
        onRestore: () => this.restoreArm(bb),
      });
    }
    // columns
    const L = this.lines;
    for (let j = 0; j < L.length; j++) for (let rI = 0; rI < ROWS; rI++) {
      const c = j * ROWS + rI;
      const s = g.bc + (rI - 1) * ROW_DS;
      const hh = this.roofH(L[j]) / 2;
      this.loc(s, L[j], hh, _v);
      toScene(_v);
      this.hCol[c] = D.register({
        kind: 'structure', material: 'concrete', center: _v, half: new THREE.Vector3(0.7, hh, 0.7), yaw: this.yawAt(s), hp: TOLLCFG.columnHp,
        onHit: () => {
          /* nothing */
        },
        onDestroyed: () => this.columnDown(c, true),
        onRestore: () => {
          /* the whole plaza restores at once (restoreAll hook) */
        },
      });
    }
    // tower storeys
    {
      const σ = g.towerSide;
      for (let k = 0; k < STOREYS; k++) {
        this.loc(g.towerS, σ * g.towerL, 0.4 + k * STOREY_H + STOREY_H / 2, _v);
        toScene(_v);
        const kk = k;
        this.hStorey[k] = D.register({
          kind: 'building', material: 'concrete', center: _v, half: new THREE.Vector3(TOWER_W / 2, STOREY_H / 2, TOWER_W / 2), yaw: this.yawAt(g.towerS), hp: TOLLCFG.storeyHp,
          onHit: () => {
            /* nothing */
          },
          onDestroyed: () => this.storeyLost(kk),
          onRestore: () => {
            /* restoreAll hook */
          },
        });
      }
    }
    // footbridge segments
    for (let i = 0; i < this.bridgePart.length; i++) {
      _v.setFromMatrixPosition(this.partRest[this.bridgePart[i]]);
      toScene(_v);
      const ii = i;
      this.hBridge[i] = D.register({
        kind: 'structure', material: 'concrete', center: _v, radius: 14, hp: 600, noTarget: true,
        onHit: () => {
          /* nothing */
        },
        onDestroyed: () => this.bridgeFall(ii),
        onRestore: () => {
          /* restoreAll hook */
        },
      });
    }
  }

  // ───────────────────────────── R04 booth roads ─────────────────────────────
  private traffic(): TrafficSystem | null {
    const t = this.ctx.features.traffic as unknown as TrafficSystem | undefined;
    return t?.net && t.sim ? t : null;
  }

  /** One single-lane knot road per open fan booth (between the plaza's two cuts), cash stops, ETC lanes. */
  private addRoads(): void {
    const tr = this.traffic();
    if (!tr) return;
    const g = this.g, net = tr.net;
    const knot = `toll:${g.id}`;
    const laneW = laneWOf(this.r.cls), a0 = laneStart(this.r.cls);
    const latK = a0 + (g.K - 0.5) * laneW;
    const DS = 4;
    for (const sd of [0, 1]) {
      const σ = this.sig(sd);
      const sIn = σ > 0 ? g.s0 : g.s1, sOut = σ > 0 ? g.s1 : g.s0;
      const n = Math.max(2, Math.round(Math.abs(sOut - sIn) / DS));
      const ds = Math.abs(sOut - sIn) / n;
      for (let q = g.K; q < NB; q++) {
        const kd = tollKind(g, σ, q);
        if (kd === 2) continue;
        const X = new Float64Array(n + 1), Y = new Float64Array(n + 1), Z = new Float64Array(n + 1);
        for (let i = 0; i <= n; i++) {
          const s = sIn + σ * i * ds;
          const f = tollFan(g, s, σ);
          const l = σ * (latK + (g.lat[q] - latK) * f);
          tollPointAt(this.r, s, l, _p);
          X[i] = _p.x;
          Y[i] = _p.y + 0.05;
          Z[i] = _p.z;
        }
        const key = `${knot}.${sd}.${q}`;
        const ca = `toll:${g.id}:${σ > 0 ? 'a' : 'b'}`, cb = `toll:${g.id}:${σ > 0 ? 'b' : 'a'}`;
        const road = net.addKnotRoad(key, knot, X, Y, Z, n, ds, 1, 40 / 3.6, ca, cb, σ === g.out ? 1.6 : 0.4);
        const b = sd * NB + q;
        if (!road) continue;
        const lane = road.lanes[0] ?? null;
        const pArm = Math.abs(g.bc + σ * ARM_DS - sIn);
        const closed = [pArm, pArm + 1.5];
        this.boothLanes[b] = { road, lane, pArm, cash: kd === 1, st: 0, t: 0, car: -1, seed: 0, closed, idle: 0 };
        if (lane && kd === 1) lane.closures = closed;
      }
      // carriageway ETC booths: the plaza piece's lanes
      const piece = this.pieceRoad(net);
      if (piece) for (let q = 0; q < g.K; q++) {
        const lane = net.lane(piece, σ, q);
        if (!lane) continue;
        const sA = g.bc + σ * ARM_DS;
        const rel = sA - piece.sOff;
        const pArm = σ > 0 ? rel : piece.L - rel;
        this.boothLanes[sd * NB + q] = { road: piece, lane, pArm, cash: false, st: 0, t: 0, car: -1, seed: 0, closed: [], idle: 0 };
      }
    }
    this.roadsAdded = true;
    this.pieceJ = this.pieceRoad(net)?.jA ?? null;
  }
  private pieceJ: unknown = null;

  /** The R04 piece of this route between the plaza's two cuts (null while traffic has not registered the route). */
  private pieceRoad(net: TrafficSystem['net']): Road | null {
    const ja = `ktoll:${this.g.id}:a`, jb = `ktoll:${this.g.id}:b`;
    for (let k = 0; k < 24; k++) {
      const r = net.roadByKey(`h:${this.g.key}#${k}`);
      if (!r) {
        if (k > 0) break;
        continue;
      }
      if (r.alive && r.jA?.key === ja && r.jB?.key === jb) return r;
    }
    return null;
  }

  private removeRoads(): void {
    const tr = this.traffic();
    try {
      tr?.net.removeKnotRoads(`toll:${this.g.id}`);
    } catch {
      /* traffic gone */
    }
    this.boothLanes.fill(null);
    this.roadsAdded = false;
  }

  /** Booth service (10 Hz): cash lanes stop the first car 4–9 s, then the arm lifts; ETC lanes lift for each car. */
  private service(dt: number): void {
    const tr = this.traffic();
    if (!tr) return;
    const sim = tr.sim;
    const C = TOLLCFG;
    for (let b = 0; b < NB * 2; b++) {
      const bl = this.boothLanes[b];
      if (!bl || !bl.lane || !bl.road?.alive) continue;
      const lane = bl.lane;
      // first car before the arm (lane ids are sorted by progress)
      let lead = -1;
      for (let k = lane.n - 1; k >= 0; k--) {
        const i = lane.ids[k];
        if (sim.p[i] - sim.halfL[i] < bl.pArm + 0.5) {
          lead = i;
          break;
        }
      }
      if (!bl.cash) {
        // ETC: lift while a car is within 30 m upstream or under the arm
        const near = lead >= 0 && bl.pArm - sim.p[lead] < 30;
        let under = false;
        for (let k = 0; k < lane.n; k++) {
          const i = lane.ids[k];
          if (Math.abs(sim.p[i] - bl.pArm) < sim.halfL[i] + 2) under = true;
        }
        if (near || under) bl.idle = 0;
        else bl.idle += dt;
        if (!this.armDown[b]) this.armTgt[b] = bl.idle < 1.2 ? 1 : 0;
        continue;
      }
      if (bl.st === 0) {
        if (!this.armDown[b]) this.armTgt[b] = 0;
        if (this.boothDown[b] || this.armDown[b]) {
          // a smashed booth waves everyone through
          lane.closures = [];
          bl.st = 3;
          continue;
        }
        if (lead >= 0 && bl.pArm - (sim.p[lead] + sim.halfL[lead]) < 3 && sim.v[lead] < 0.6) {
          bl.st = 1;
          bl.t = C.serviceMin + Math.random() * (C.serviceMax - C.serviceMin);
          bl.car = lead;
          bl.seed = sim.seed[lead];
        }
      } else if (bl.st === 1) {
        bl.t -= dt;
        if (!(sim.flags[bl.car] & F_ALIVE) || sim.seed[bl.car] !== bl.seed) bl.st = 0;
        else if (bl.t <= 0) {
          bl.st = 2;
          lane.closures = [];
          this.armTgt[b] = 1;
          this.stats.served++;
        }
      } else if (bl.st === 2) {
        const i = bl.car;
        const gone = !(sim.flags[i] & F_ALIVE) || sim.seed[i] !== bl.seed || sim.lane[i] !== lane.id || sim.p[i] - sim.halfL[i] > bl.pArm + 3;
        if (gone) {
          bl.st = 0;
          lane.closures = bl.closed;
          this.armTgt[b] = 0;
        }
      }
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, rdt: number): void {
    if (!this.ready) return;
    this.flickerT += rdt;
    // booth roads once R04 is up (and again if its network was rebuilt)
    this.roadsT -= rdt;
    if (this.roadsT <= 0) {
      this.roadsT = 2;
      const tr = this.traffic();
      // (re)link when R04 rebuilt the route: the plaza piece's junction must be the one our booth roads start at
      const piece = tr ? this.pieceRoad(tr.net) : null;
      const stale = !!piece && this.pieceJ !== piece.jA;
      if (tr && (!this.roadsAdded || stale || !this.boothLanes.some((bl) => bl?.road?.alive))) {
        this.removeRoads();
        this.addRoads();
      }
    }
    this.serviceT -= dt;
    if (this.serviceT <= 0) {
      const st = 0.1 - this.serviceT;
      this.serviceT = 0.1;
      try {
        this.service(st);
      } catch (err) {
        reportError('[tollgate] booth service failed', err);
      }
    }
    this.player();
    // arms
    let armsDirty = false;
    for (let b = 0; b < NB * 2; b++) {
      if (this.armDown[b]) continue;
      const a = this.armAng[b], t = this.armTgt[b];
      if (a === t) continue;
      const na = a < t ? Math.min(t, a + dt * 1.6) : Math.max(t, a - dt * 1.1);
      this.armAng[b] = na;
      this.arms!.setMatrixAt(b, this.armMatrix(b));
      armsDirty = true;
    }
    if (armsDirty) this.arms!.instanceMatrix.needsUpdate = true;
    this.canopy(dt);
    this.tower(dt);
    if (this.partsDirty) {
      this.parts!.instanceMatrix.needsUpdate = true;
      this.partsDirty = false;
    }
    // LEDs: flicker while the canopy is broken / smoke
    let ledDirty = false;
    const broken = this.folding || this.stats.columns > 0 || this.smoke > 0;
    if (this.smoke > 0) this.smoke -= rdt;
    for (let b = 0; b < NB * 2; b++) {
      const v = this.ledDead[b] ? 0 : this.ledBase[b] + (broken ? 4 : 0);
      if (this.ledState[b] !== v) {
        this.ledState[b] = v;
        ledDirty = true;
      }
    }
    if (ledDirty && this.ledAttr) this.ledAttr.needsUpdate = true;
  }

  /** Arms the player crosses at speed snap (diagonal runs take many per frame). */
  private player(): void {
    const ctx = this.ctx;
    const veh = ctx.vehicle;
    if (!veh?.active || !veh.object || ctx.game.mode !== 'car') {
      this.prevS = NaN;
      return;
    }
    const p = veh.object.position, rp = this.root.position;
    const dx = p.x - rp.x, dz = p.z - rp.z;
    const s = this.g.bc + dx * this.tx + dz * this.tz;
    const l = dx * -this.tz + dz * this.tx;
    const ps = this.prevS, pl = this.prevL;
    this.prevS = s;
    this.prevL = l;
    if (ps !== ps || Math.abs(s - this.g.bc) > 40 || Math.abs(l) > this.g.half + 10) return;
    const v = veh.state.velocity;
    const sp = Math.sqrt(v.x * v.x + v.z * v.z);
    if (sp < TOLLCFG.armBreakV) return;
    for (let b = 0; b < NB * 2; b++) {
      if (this.armDown[b] || this.armAng[b] > 0.6) continue;
      const sa = this.armS[b];
      if ((ps - sa) * (s - sa) > 0) continue;
      const u = Math.abs(s - ps) > 1e-6 ? (sa - ps) / (s - ps) : 0;
      const lc = pl + (l - pl) * u;
      if (lc < this.armLo[b] - 1 || lc > this.armHi[b] + 1) continue;
      this.breakArm(b, v, sp);
    }
  }

  // ───────────────────────────── breaking ─────────────────────────────
  breakArm(b: number, vel: THREE.Vector3 | null, speed: number): void {
    if (this.armDown[b]) return;
    this.armDown[b] = 1;
    const ctx = this.ctx;
    // the pole flies off, spinning (DebrisPool)
    _q.setFromEuler(_e.set(0, this.armYaw[b], 0, 'YXZ'));
    _armP.set(this.armReach[b] / 2, -0.06, 0).applyQuaternion(_q).add(this.armHinge[b]).add(this.root.position);
    _armV.set(0, 0, 0);
    if (vel) _armV.copy(vel).multiplyScalar(0.85);
    _armV.y += 4 + Math.min(14, speed * 0.25) + Math.random() * 3;
    _armW.set((Math.random() - 0.5) * 18, (Math.random() - 0.5) * 24, (Math.random() - 0.5) * 18);
    try {
      ctx.damage?.debris.spawn({ position: _armP, quaternion: _q, half: _v2.set(this.armReach[b] / 2, 0.06, 0.06), shape: 'box', look: 'paint', color: 0xf5c518, velocity: _armV, angular: _armW, mass: 14, life: 14, collide: 'world', settle: 'fade' });
    } catch (err) {
      reportError('[tollgate] arm debris failed', err);
    }
    this.arms!.setMatrixAt(b, this.armMatrix(b));
    this.arms!.instanceMatrix.needsUpdate = true;
    this.stats.arms++;
    this.hArm[b]?.kill(undefined, { silent: true });
    this.hooks.count('arm', 1, _armP);
  }

  private restoreArm(b: number): void {
    if (!this.armDown[b]) return;
    this.armDown[b] = 0;
    this.armAng[b] = 0;
    this.arms?.setMatrixAt(b, this.armMatrix(b));
    if (this.arms) this.arms.instanceMatrix.needsUpdate = true;
  }

  breakBooth(b: number, dir: THREE.Vector3 | null): void {
    if (this.boothDown[b] || !this.booths) return;
    this.boothDown[b] = 1;
    const ctx = this.ctx;
    _m.copy(this.boothRest[b]);
    _hitP.setFromMatrixPosition(_m).add(this.root.position);
    _hitP.y += 1.6;
    _m2.makeScale(0, 0, 0);
    this.booths.setMatrixAt(b, _m2);
    this.booths.instanceMatrix.needsUpdate = true;
    const c = this.boothCol[b];
    if (c && ctx.physics.world.colliders.contains(c.handle)) c.setEnabled(false);
    try {
      // the glass goes in sheets, the roof band flips off, a small pop (no fire)
      ctx.glass?.shardBurst(_hitP, 2.2, 0x9fd6e0, dir ? _v.copy(dir).multiplyScalar(6) : undefined);
      ctx.fx.glassShards(_hitP, 26);
      ctx.events.emit('glassBreak', { position: _hitP, shattered: true });
      ctx.fx.dust(_hitP, 0.7);
      const D = ctx.damage;
      if (D) {
        _armV.set((Math.random() - 0.5) * 4, 9 + Math.random() * 4, (Math.random() - 0.5) * 4);
        if (dir) _armV.addScaledVector(dir, 5);
        _armW.set((Math.random() - 0.5) * 10, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 10);
        _v.copy(_hitP);
        _v.y += 1;
        D.debris.spawn({ position: _v, half: _v2.set(0.75, 0.24, 1.95), shape: 'slab', look: 'paint', color: 0xff7a6b, velocity: _armV, angular: _armW, mass: 120, life: 20, collide: 'world', settle: 'rubble' });
        D.debris.burst(_hitP, { count: 6, size: 0.5, look: 'paint', color: 0xf5e6c8, speed: 7 });
      }
    } catch (err) {
      reportError('[tollgate] booth burst failed', err);
    }
    this.stats.booths++;
    this.hooks.count('booth', 1, _hitP);
    // its arm goes with it
    if (!this.armDown[b]) this.breakArm(b, null, 6);
  }

  private restoreBooth(b: number): void {
    if (!this.boothDown[b] || !this.booths) return;
    this.boothDown[b] = 0;
    this.booths.setMatrixAt(b, this.boothRest[b]);
    this.booths.instanceMatrix.needsUpdate = true;
    const c = this.boothCol[b];
    if (c && this.ctx.physics.world.colliders.contains(c.handle)) c.setEnabled(true);
    const bl = this.boothLanes[b];
    if (bl && bl.cash && bl.lane) {
      bl.st = 0;
      bl.lane.closures = bl.closed;
    }
  }

  /** Column c lost (D01 or dragged down by the fold): it topples; its line fails → the panels next to it hinge down. */
  columnDown(c: number, count: boolean): void {
    if (this.colDown[c]) return;
    this.colDown[c] = 1;
    this.colAng[c] = 0.0001;
    const col = this.colCollider[c];
    if (col && this.ctx.physics.world.colliders.contains(col.handle)) col.setEnabled(false);
    this.hCol[c]?.kill(undefined, { silent: true });
    _v.setFromMatrixPosition(this.partRest[this.colPart[c]]).add(this.root.position);
    if (count) {
      this.stats.columns++;
      this.hooks.count('column', 1, _v);
    }
    try {
      this.ctx.fx.dust(_v, 1.2);
    } catch {
      /* fx not ready */
    }
    const j = Math.floor(c / ROWS);
    if (!this.lineFailed[j]) {
      this.lineFailed[j] = 1;
      this.lineFails(j);
    }
  }

  private lineFails(j: number): void {
    const P = this.panels;
    const nL = this.lines.length;
    // travelling fold: two failed lines next to each other
    if ((j > 0 && this.lineFailed[j - 1]) || (j + 1 < nL && this.lineFailed[j + 1])) {
      this.startFold(j);
      return;
    }
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.st !== 0 || (p.lineA !== j && p.lineB !== j)) continue;
      const other = p.lineA === j ? p.lineB : p.lineA;
      if (other !== j && !this.lineFailed[other]) this.dropPanel(i, 'hinge', other, 0);
      else this.dropPanel(i, 'flat', -1, 0);
    }
  }

  /** The travelling fold from line j: every standing panel goes flat, one after another outward (foldPace s apart). */
  startFold(j: number): void {
    if (this.folding) return;
    this.folding = true;
    const P = this.panels;
    let start = 0, best = Infinity;
    for (let i = 0; i < P.length; i++) {
      const d = Math.abs((P[i].lineA + P[i].lineB) / 2 - j);
      if (d < best) {
        best = d;
        start = i;
      }
    }
    for (let i = 0; i < P.length; i++) if (P[i].st === 0) this.foldQueue.push({ p: i, t: Math.abs(i - start) * TOLLCFG.foldPace });
    this.foldQueue.sort((a, b) => a.t - b.t);
    this.hooks.fold();
    _v.copy(this.root.position);
    this.hooks.count('canopy', 1, _v);
  }

  private dropPanel(i: number, mode: 'hinge' | 'flat', hingeLine: number, delay: number): void {
    const p = this.panels[i];
    if (p.st !== 0) return;
    p.st = 1;
    p.mode = mode;
    p.delay = delay;
    p.ang = 0;
    p.angV = 0;
    p.dy = 0;
    p.vy = 0;
    p.tilt = (Math.random() - 0.5) * 0.12;
    const g = this.g;
    if (mode === 'hinge') {
      const L = this.lines[hingeLine];
      this.loc(g.bc, L, this.roofH(L), p.h);
      // the free end: the panel's far side
      const lf = Math.abs(p.l0 - L) > Math.abs(p.l1 - L) ? p.l0 : p.l1;
      this.loc(g.bc, lf, this.roofH(lf), _v);
      _ax.set(this.tx, 0, this.tz);
      _v2.subVectors(_v, p.h);
      // y of (axis × v): positive = a positive angle lifts the free end
      const up = _ax.z * _v2.x - _ax.x * _v2.z;
      p.axisSign = up > 0 ? -1 : 1;
      const w = len2(_v2.x, _v2.z) || 1;
      tollPointAt(this.r, g.bc, lf, _p);
      const drop = p.h.y - (_p.y + 1.4);
      const a0 = Math.atan2(_v2.y, w);
      p.angEnd = Math.min(1.5, Math.max(0.1, Math.asin(Math.max(-1, Math.min(1, drop / len2(w, _v2.y)))) + a0));
    } else {
      const lm = (p.l0 + p.l1) / 2;
      this.loc(g.bc, lm, this.roofH(lm), p.h);
      const yTop = Math.min(this.roofH(p.l0), this.roofH(p.l1));
      p.dyEnd = -(yTop - 1.3);
    }
    this.stats.panels++;
    this.loc(g.bc, (p.l0 + p.l1) / 2, 12, _v).add(this.root.position);
    this.hooks.count('panel', 1, _v);
    for (const b of p.leds) if (!this.ledDead[b]) {
      this.ledDead[b] = 1;
      this.stats.leds++;
      this.hooks.count('led', 1, _v);
    }
  }

  private canopy(dt: number): void {
    // the travelling fold queue
    if (this.foldQueue.length) {
      for (const f of this.foldQueue) f.t -= dt;
      while (this.foldQueue.length && this.foldQueue[0].t <= 0) {
        const f = this.foldQueue.shift()!;
        const p = this.panels[f.p];
        if (p.st === 0) {
          this.dropPanel(f.p, 'flat', -1, 0);
          // its columns come down with it
          for (const j of [p.lineA, p.lineB]) for (let rI = 0; rI < ROWS; rI++) if (!this.colDown[j * ROWS + rI]) this.columnDownQuiet(j * ROWS + rI);
        }
      }
    }
    const P = this.panels;
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.st !== 1) continue;
      if (p.delay > 0) {
        p.delay -= dt;
        continue;
      }
      let landed = false;
      if (p.mode === 'hinge') {
        p.angV += dt * 2.4;
        p.ang += p.angV * dt;
        if (p.ang >= p.angEnd) {
          p.ang = p.angEnd;
          landed = true;
        }
        _ax.set(this.tx, 0, this.tz);
        _q.setFromAxisAngle(_ax, p.ang * p.axisSign);
        p.T.makeTranslation(p.h.x, p.h.y, p.h.z).multiply(_m.makeRotationFromQuaternion(_q)).multiply(_m2.makeTranslation(-p.h.x, -p.h.y, -p.h.z));
      } else {
        p.vy -= 9.81 * dt;
        p.dy += p.vy * dt;
        if (p.dy <= p.dyEnd) {
          p.dy = p.dyEnd;
          landed = true;
        }
        const k = Math.min(1, p.dy / Math.min(-1, p.dyEnd));
        _ax.set(this.tx, 0, this.tz);
        _q.setFromAxisAngle(_ax, p.tilt * k);
        // tilt about the panel's own centre, then the drop
        p.T.makeTranslation(p.h.x, p.h.y + p.dy, p.h.z).multiply(_m.makeRotationFromQuaternion(_q)).multiply(_m2.makeTranslation(-p.h.x, -p.h.y, -p.h.z));
      }
      for (const pi of p.parts) {
        _m.multiplyMatrices(p.T, this.partRest[pi]);
        this.parts!.setMatrixAt(pi, _m);
      }
      // the LEDs under it ride down with it (dark)
      for (const b of p.leds) {
        _m.multiplyMatrices(p.T, this.ledRest[b]);
        this.leds!.setMatrixAt(b, _m);
      }
      if (p.leds.length) this.leds!.instanceMatrix.needsUpdate = true;
      this.partsDirty = true;
      if (landed) this.panelLanded(i);
    }
    // toppling columns
    for (let c = 0; c < this.colDown.length; c++) {
      const a = this.colAng[c];
      if (!this.colDown[c] || a <= 0 || a >= 1.45) continue;
      const na = Math.min(1.45, a + dt * (0.4 + a * 3));
      this.colAng[c] = na;
      const pi = this.colPart[c];
      _m.copy(this.partRest[pi]);
      _v.setFromMatrixPosition(_m);
      _ax.set(this.tx, 0, this.tz);
      _q.setFromAxisAngle(_ax, na * this.colDir[c]);
      _m2.makeRotationFromQuaternion(_q);
      _m.setPosition(0, 0, 0);
      _m.premultiply(_m2).setPosition(_v);
      this.parts!.setMatrixAt(pi, _m);
      this.partsDirty = true;
      if (na >= 1.45) {
        _v.add(this.root.position);
        try {
          this.ctx.fx.dust(_v, 1.6);
        } catch {
          /* fx not ready */
        }
      }
    }
  }

  private columnDownQuiet(c: number): void {
    if (this.colDown[c]) return;
    this.colDown[c] = 1;
    this.colAng[c] = 0.0001;
    const col = this.colCollider[c];
    if (col && this.ctx.physics.world.colliders.contains(col.handle)) col.setEnabled(false);
    this.hCol[c]?.kill(undefined, { silent: true });
    this.stats.columns++;
    _v.setFromMatrixPosition(this.partRest[this.colPart[c]]).add(this.root.position);
    this.hooks.count('column', 1, _v);
    this.lineFailed[Math.floor(c / ROWS)] = 1;
  }

  /** A panel came down: crush the traffic under it, dust along its edge, shake, then a slope / lid collider. */
  private panelLanded(i: number): void {
    const p = this.panels[i];
    p.st = 2;
    const ctx = this.ctx, g = this.g;
    const lm = (p.l0 + p.l1) / 2;
    this.loc(g.bc, lm, 1, _v).add(this.root.position);
    try {
      ctx.fx.dust(_v, 2.2);
      for (const k of [-0.4, 0.4]) {
        this.loc(g.bc + k * DEPTH, lm, 1, _v2).add(this.root.position);
        ctx.fx.dust(_v2, 1.6);
      }
      const cam = ctx.engine.camera.position;
      const d = cam.distanceTo(_v);
      if (d < 500) ctx.cameraRig.shake(0.45 * (1 - d / 500), 0.6);
    } catch {
      /* fx not ready */
    }
    // crush the cars under the footprint
    const tr = this.traffic();
    if (tr) {
      const sim = tr.sim, o = ctx.origin.offset;
      const lo = Math.min(p.l0, p.l1), hi = Math.max(p.l0, p.l1);
      for (let c = 0; c < sim.cap; c++) {
        if (!(sim.flags[c] & F_ALIVE) || sim.crushed[c]) continue;
        const dx = sim.x[c] - g.cx, dz = sim.z[c] - g.cz;
        const ds = dx * this.tx + dz * this.tz, dl = dx * -this.tz + dz * this.tx;
        if (Math.abs(ds) > DEPTH / 2 || dl < lo || dl > hi) continue;
        if (tr.crushIndex(c)) {
          _tagP.set(sim.x[c] - o.x, sim.y[c], sim.z[c] - o.z);
          this.hooks.count('car', 1, _tagP);
        }
      }
    }
    // the player under it takes the hit
    const veh = ctx.vehicle;
    if (veh?.active && veh.object) {
      const vp = veh.object.position, rp = this.root.position;
      const dx = vp.x - rp.x, dz = vp.z - rp.z;
      const ds = dx * this.tx + dz * this.tz, dl = dx * -this.tz + dz * this.tx;
      if (Math.abs(ds) < DEPTH / 2 + 1 && dl > Math.min(p.l0, p.l1) - 1 && dl < Math.max(p.l0, p.l1) + 1)
        ctx.damage?.apply({ position: vp, radius: 4, impulse: 30, kind: 'crush', source: 'tollgate.canopy', damage: 80, push: false });
    }
    this.panelCollider(i);
  }

  private panelCollider(i: number): void {
    const p = this.panels[i];
    const ctx = this.ctx, g = this.g;
    const grp = groups(G.WORLD);
    // (parts = [piece, light strip] × 2 for an inner panel, × 1 for a cantilever, then the LED rods)
    const pieces = p.lineA !== p.lineB ? [p.parts[0], p.parts[2]] : [p.parts[0]];
    const box = this.aabb(g.bc - DEPTH / 2, g.bc + DEPTH / 2, Math.min(p.l0, p.l1) - 2, Math.max(p.l0, p.l1) + 2, -2, 25);
    p.colId = ctx.colliders.addStatic('tollgate', box, () => {
      const out: RAPIER.Collider[] = [];
      const w = ctx.physics.world, rp = this.root.position;
      for (const pi of pieces) {
        _m.multiplyMatrices(p.T, this.partRest[pi]);
        _m.decompose(_v, _q, _s);
        // unit box y ∈ [0, 1]: its centre is +0.5 up the local y axis
        _v2.set(0, 0.5 * _s.y, 0).applyQuaternion(_q);
        const c = w.createCollider(
          RAPIER.ColliderDesc.cuboid(_s.x / 2, _s.y / 2, _s.z / 2)
            .setTranslation(_v.x + _v2.x + rp.x, _v.y + _v2.y, _v.z + _v2.z + rp.z)
            .setRotation(_q)
            .setCollisionGroups(grp),
        );
        ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { toll: g.id, panel: i } });
        out.push(c);
      }
      return out;
    });
    this.colIds.push(p.colId);
  }

  // ───────────────────────────── tower + footbridge ─────────────────────────────
  private storeyLost(k: number): void {
    if (this.storeyDown[k] || this.towerDown) return;
    this.storeyDown[k] = 1;
    const ctx = this.ctx;
    this.stats.storeys++;
    _v.setFromMatrixPosition(this.partRest[this.storeyPart[k]]).add(this.root.position);
    _v.y += STOREY_H / 2;
    this.hooks.count('storey', 1, _v);
    const pi = this.storeyPart[k];
    this.parts!.setMatrixAt(pi, _m.makeScale(0, 0, 0));
    this.partsDirty = true;
    const c = this.storeyCol[k];
    if (c && ctx.physics.world.colliders.contains(c.handle)) c.setEnabled(false);
    try {
      ctx.damage?.debris.burst(_v, { count: 10, size: 1.4, look: 'concrete', speed: 9 });
      ctx.fx.dust(_v, 2);
      ctx.glass?.shatterAt(_v, 12);
    } catch {
      /* fx not ready */
    }
    let lost = 0;
    for (let i = 0; i < STOREYS; i++) lost += this.storeyDown[i];
    // three storeys gone: the whole tower pancakes
    if (lost >= 3) {
      this.towerDown = true;
      for (let i = 0; i < STOREYS; i++) if (!this.storeyDown[i]) {
        this.storeyDown[i] = 1;
        this.stats.storeys++;
        this.hStorey[i]?.kill(undefined, { silent: true });
        const sc = this.storeyCol[i];
        if (sc && ctx.physics.world.colliders.contains(sc.handle)) sc.setEnabled(false);
      }
      this.hooks.count('tower', 1, _v);
      try {
        _v.setFromMatrixPosition(this.partRest[this.storeyPart[0]]).add(this.root.position);
        ctx.damage?.rubble.addPile({ center: _v, halfX: TOWER_W / 2 + 3, halfZ: TOWER_W / 2 + 3, height: 6, look: 'concrete', smoke: 1 });
        ctx.fx.dust(_v, 3);
        ctx.events.emit('toast', { text: '🏢 THE TOLL TOWER IS DOWN', ms: 2200 });
      } catch {
        /* fx not ready */
      }
      // the footbridge end at the tower goes with it
      if (this.bridgeDown.length) this.bridgeFall(0);
    }
  }

  private tower(dt: number): void {
    // storeys above a lost one drop onto what is left below (pancake), hidden ones stay hidden
    let base = this.storeyBase[0];
    for (let k = 0; k <= STOREYS; k++) {
      const down = k < STOREYS ? this.storeyDown[k] || this.towerDown : this.towerDown;
      if (down) {
        if (k === STOREYS && this.storeyY[k] > -1e8) {
          this.parts!.setMatrixAt(this.storeyPart[k], _m.makeScale(0, 0, 0));
          this.storeyY[k] = -1e9;
          this.partsDirty = true;
        }
        continue;
      }
      const target = base;
      if (this.storeyY[k] > target + 1e-3) {
        this.storeyV[k] -= 9.81 * dt;
        this.storeyY[k] = Math.max(target, this.storeyY[k] + this.storeyV[k] * dt);
        if (this.storeyY[k] <= target) {
          this.storeyV[k] = 0;
          _v.setFromMatrixPosition(this.partRest[this.storeyPart[k]]).add(this.root.position);
          _v.y = target;
          try {
            this.ctx.fx.dust(_v, 1.4);
          } catch {
            /* fx */
          }
        }
        _m.copy(this.partRest[this.storeyPart[k]]);
        _m.elements[13] += this.storeyY[k] - this.storeyBase[k];
        this.parts!.setMatrixAt(this.storeyPart[k], _m);
        this.partsDirty = true;
      }
      base = this.storeyY[k] + STOREY_H;
    }
    // falling footbridge segments
    for (let i = 0; i < this.bridgeDown.length; i++) {
      if (this.bridgeDown[i] !== 1) continue;
      this.bridgeV[i] -= 9.81 * dt;
      this.bridgeY[i] += this.bridgeV[i] * dt;
      const end = -(BRIDGE_Y - 0.8);
      if (this.bridgeY[i] <= end) {
        this.bridgeY[i] = end;
        this.bridgeDown[i] = 2;
        _v.setFromMatrixPosition(this.partRest[this.bridgePart[i]]).add(this.root.position);
        _v.y += end;
        try {
          this.ctx.fx.dust(_v, 1.8);
          this.ctx.damage?.apply({ position: _v, radius: 15, impulse: 20, kind: 'crush', source: 'tollgate.footbridge', push: true });
          this.ctx.features.traffic?.blast(_v, 12, 1.2);
        } catch {
          /* fx */
        }
      }
      _m.copy(this.partRest[this.bridgePart[i]]);
      _m.elements[13] += this.bridgeY[i];
      this.parts!.setMatrixAt(this.bridgePart[i], _m);
      this.partsDirty = true;
    }
  }

  bridgeFall(i: number): void {
    if (i < 0 || i >= this.bridgeDown.length || this.bridgeDown[i]) return;
    this.bridgeDown[i] = 1;
    this.bridgeV[i] = 0;
    this.hBridge[i]?.kill(undefined, { silent: true });
    // a segment pulls its neighbours along a beat later
    setTimeout(() => {
      if (this.ready) {
        if (i + 1 < this.bridgeDown.length && Math.random() < 0.7) this.bridgeFall(i + 1);
        if (i > 0 && Math.random() < 0.5) this.bridgeFall(i - 1);
      }
    }, 350 + Math.random() * 400);
  }

  // ───────────────────────────── commands ─────────────────────────────
  /** `toll fold`: knock out the three columns of two neighbouring lines near the middle. */
  fold(): number {
    const nL = this.lines.length;
    const j = Math.floor(nL / 2) - 1;
    let n = 0;
    for (const jj of [j, j + 1]) {
      const c = jj * ROWS + 1;
      if (!this.colDown[c]) {
        this.hCol[c]?.kill();
        if (!this.colDown[c]) this.columnDown(c, true);
        n++;
      }
    }
    return n;
  }

  /** `toll crash`: smash n booths around the middle of the outbound side (from a gate crasher volley). */
  smashBooths(n: number): number {
    let k = 0;
    for (let i = 0; i < NB * 2 && k < n; i++) {
      const b = this.g.out > 0 ? i : (i + NB) % (NB * 2);
      if (this.boothDown[b]) continue;
      this.hBooth[b]?.kill();
      if (!this.boothDown[b]) this.breakBooth(b, null);
      k++;
    }
    return k;
  }

  /** Local (scene) point of a booth / the canopy middle / the tower for targets and cameras. */
  pointOf(what: 'plaza' | 'tower' | 'canopy', out: THREE.Vector3): THREE.Vector3 {
    const g = this.g;
    if (what === 'tower') this.loc(g.towerS, g.towerSide * g.towerL, 10, out);
    else if (what === 'canopy') this.loc(g.bc, 0, 18, out);
    else this.loc(g.bc, 0, 1, out);
    return out.add(this.root.position);
  }

  /** Full restore (D01 restoreAll / `toll reset`): booths, arms, canopy, columns, tower, footbridge. */
  restore(): void {
    if (!this.ready) return;
    for (let b = 0; b < NB * 2; b++) {
      this.restoreBooth(b);
      this.restoreArm(b);
      this.hBooth[b]?.restore();
      this.hArm[b]?.restore();
      this.ledDead[b] = 0;
      this.leds?.setMatrixAt(b, this.ledRest[b]);
    }
    if (this.leds) this.leds.instanceMatrix.needsUpdate = true;
    this.colDown.fill(0);
    this.colAng.fill(0);
    this.lineFailed.fill(0);
    this.folding = false;
    this.foldQueue.length = 0;
    for (const h of this.hCol) h?.restore();
    for (const h of this.hStorey) h?.restore();
    for (const h of this.hBridge) h?.restore();
    for (const p of this.panels) {
      p.st = 0;
      if (p.colId >= 0) {
        this.ctx.colliders.remove(p.colId);
        const k = this.colIds.indexOf(p.colId);
        if (k >= 0) this.colIds.splice(k, 1);
        p.colId = -1;
      }
    }
    for (let i = 0; i < this.partRest.length; i++) this.parts?.setMatrixAt(i, this.partRest[i]);
    this.partsDirty = true;
    this.storeyDown.fill(0);
    this.towerDown = false;
    for (let k = 0; k <= STOREYS; k++) {
      this.storeyY[k] = this.storeyBase[k];
      this.storeyV[k] = 0;
    }
    this.bridgeDown.fill(0);
    this.bridgeY.fill(0);
    this.bridgeV.fill(0);
    const w = this.ctx.physics.world;
    for (const c of [...this.colCollider, ...this.storeyCol]) if (c && w.colliders.contains(c.handle)) c.setEnabled(true);
    Object.assign(this.stats, { arms: 0, booths: 0, columns: 0, panels: 0, storeys: 0, leds: 0 });
  }

  setVisible(on: boolean): void {
    this.root.visible = on && this.ready;
  }

  dispose(): void {
    this.ready = false;
    this.removeRoads();
    for (const id of this.colIds) this.ctx.colliders.remove(id);
    this.colIds.length = 0;
    for (const list of [this.hBooth, this.hArm, this.hCol, this.hStorey, this.hBridge]) {
      for (const h of list) h?.unregister();
      list.length = 0;
    }
    this.root.removeFromParent();
    this.static?.geometry.dispose();
    this.leds?.geometry.dispose();
    for (const m of [this.booths, this.arms, this.parts, this.leds]) m?.dispose();
  }
}
