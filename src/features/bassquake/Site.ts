import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import { G, groups, RAPIER } from '../../core/Physics';
import { GeoBuilder, mat, h01 } from './geo';

/**
 * T8-N11 · the festival site. ONE root group (a scene child: core's floating origin shifts it) whose local frame is
 * x = lateral, z = toward the stage, y = up from the window's mean ground. Everything of the festival lives in that
 * frame (structures, the crowd's agents, the show), so nothing here needs an originShift handler.
 *  - static merged mesh (deck, ramps, scaffold, gate, FOH tent, delay-tower scaffolds, flag poles): 1 draw
 *  - truss arch (instanced segments, 2 arches + cross members): 1 draw
 *  - speaker towers (6 line arrays hanging from the arch + 2 delay arrays): 1 draw
 *  - front barrier (30 × 4 m panels): 1 draw · food trucks (8): 1 draw · pyro tanks (8): 1 draw · DJ booth: 1 draw
 *  - flags + gate banner (canvas texture, cloth wave in the vertex shader): 1 draw
 * Static colliders (deck + 2 ramps) through the collider streamer.
 */

export const DECK_Z = 110;
export const DECK_BACK = 138;
export const DECK_H = 4;
export const DECK_HALF = 36;
export const BARRIER_Z = 94;
export const BARRIER_HALF = 60;
export const RAMP_X0 = 24;
export const RAMP_X1 = 34;
export const RAMP_Z0 = 95;
export const ARCH_X = 38;
export const ARCH_Z = 111;
export const ARCH_Z2 = 116;
export const SCREEN_Z = 132;
export const SCREEN_W = 40;
export const SCREEN_H = 18;
export const SCREEN_Y = DECK_H + 3;
export const BOOTH_Z = 124;
export const CROWD_FRONT = 91;
export const CROWD_BACK = -158;
export const GATE_Z = -178;
export const FOH_Z = -55;
export const DELAY_X = 70;
export const DELAY_Z = -40;

/** Arch height (site y) at lateral x. */
export function archY(x: number): number {
  const k = Math.min(1, Math.abs(x) / ARCH_X);
  return 24 + 8 * (1 - k * k);
}

export const TOWER_X = [-34, -28.5, -23, 23, 28.5, 34];
export const TANK_X = [-22, -17, -12, -8, 8, 12, 17, 22];
/** Ramp centres: both wings + the runway in the middle (straight from the gate to the booth and the wall). */
export const RAMP_CX = [-(RAMP_X0 + RAMP_X1) / 2, 0, (RAMP_X0 + RAMP_X1) / 2];
export const TRUCK_POS: [number, number][] = [
  [-118, -95], [-118, -45], [-118, 5], [-118, 55], [118, -95], [118, -45], [118, 5], [118, 55],
];
const TRUCK_COLORS = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xffb38a, 0xff5fa2, 0x8fd0ec];

const HC = 8;
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _m4 = new THREE.Matrix4();

/** One instanced part (truss segment / tower / fence / truck / tank): its rest matrix and live state. */
export interface Piece {
  rest: THREE.Matrix4;
  /** Site-local position of the pivot / centre. */
  x: number;
  y: number;
  z: number;
  /** 0 standing · 1 animating (swing / fall) · 2 down (rubble) · 3 gone. */
  state: number;
  t: number;
  /** Fall: velocity + spin (site frame) and the accumulated rotation. */
  vx: number;
  vy: number;
  vz: number;
  ax: number;
  az: number;
  rx: number;
  rz: number;
  /** Extra per piece (truss: side −1 / 0 / 1; tower: swing phase). */
  side: number;
}

function piece(rest: THREE.Matrix4, side = 0): Piece {
  const p = new THREE.Vector3().setFromMatrixPosition(rest);
  return { rest, x: p.x, y: p.y, z: p.z, state: 0, t: 0, vx: 0, vy: 0, vz: 0, ax: 0, az: 0, rx: 0, rz: 0, side };
}

export class Site {
  readonly root = new THREE.Group();
  yaw = 0;
  cos = 1;
  sin = 0;
  y0 = 0;
  // lazy height grid (site-local, x ∈ [−HX, HX], z ∈ [−HZ, HZ])
  private hn = 0;
  private hm = 0;
  private h = new Float32Array(0);
  private hx0 = -220;
  private hz0 = -220;

  staticMesh: THREE.Mesh | null = null;
  truss: THREE.InstancedMesh | null = null;
  towers: THREE.InstancedMesh | null = null;
  fences: THREE.InstancedMesh | null = null;
  trucks: THREE.InstancedMesh | null = null;
  tanks: THREE.InstancedMesh | null = null;
  booth: THREE.Mesh | null = null;
  flags: THREE.Mesh | null = null;
  private flagMat: THREE.MeshLambertMaterial | null = null;
  private flagTex: THREE.CanvasTexture | null = null;
  private flagU = { uTT: { value: 0 }, uWind: { value: 1 } };
  private ownMats: THREE.Material[] = [];
  private geos: THREE.BufferGeometry[] = [];

  readonly trussP: Piece[] = [];
  readonly towerP: Piece[] = [];
  readonly fenceP: Piece[] = [];
  readonly truckP: Piece[] = [];
  readonly tankP: Piece[] = [];
  boothDown = false;
  private colIds: number[] = [];
  built = false;

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'bassquake.site';
    this.root.userData.owner = 'bassquake';
  }

  // ─────────────────────────────── frame ───────────────────────────────

  /** World (LOCAL) x / z of a site point. */
  wx(lx: number, lz: number): number {
    return this.root.position.x + lx * this.cos + lz * this.sin;
  }
  wz(lx: number, lz: number): number {
    return this.root.position.z - lx * this.sin + lz * this.cos;
  }
  /** Site x / z of a LOCAL world point. */
  sx(x: number, z: number): number {
    const dx = x - this.root.position.x, dz = z - this.root.position.z;
    return dx * this.cos - dz * this.sin;
  }
  sz(x: number, z: number): number {
    const dx = x - this.root.position.x, dz = z - this.root.position.z;
    return dx * this.sin + dz * this.cos;
  }
  /** Site point → LOCAL world vector. */
  toWorld(lx: number, ly: number, lz: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.wx(lx, lz), this.y0 + ly, this.wz(lx, lz));
  }
  /** Site direction → world direction (no translation). */
  dirToWorld(dx: number, dz: number, out: THREE.Vector3, dy = 0): THREE.Vector3 {
    return out.set(dx * this.cos + dz * this.sin, dy, -dx * this.sin + dz * this.cos);
  }

  private raw(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : this.y0;
    } catch {
      return this.y0;
    }
  }
  private wet(x: number, z: number): boolean {
    try {
      return !!this.ctx.world.isDeepWater?.(x, z);
    } catch {
      return false;
    }
  }

  /**
   * Pick the flattest 400 m window within ~1 km of (x, z) for the site, the stage end toward (ax, az) (the crowd faces
   * it). Sets the root frame. false = all water.
   */
  place(x: number, z: number, ax: number, az: number, W: number, D: number): boolean {
    const l = Math.sqrt(ax * ax + az * az) || 1;
    ax /= l;
    az /= l;
    const px = az, pz = -ax; // site +x in world
    let best = Infinity, bx = x, bz = z, by = 0;
    for (const r of [0, 150, 300, 450]) {
      const n = r === 0 ? 1 : 10;
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        const qx = x + Math.cos(a) * r, qz = z + Math.sin(a) * r;
        let s = 0, s2 = 0, c = 0, wet = 0;
        for (let i = 0; i <= 6; i++) {
          for (let j = 0; j <= 4; j++) {
            const u = (i / 6 - 0.5) * D, v = (j / 4 - 0.5) * W;
            const wx = qx + ax * u + px * v, wz = qz + az * u + pz * v;
            if (this.wet(wx, wz)) wet++;
            const g = this.raw(wx, wz);
            s += g;
            s2 += g * g;
            c++;
          }
        }
        const mean = s / c;
        const sd = Math.sqrt(Math.max(0, s2 / c - mean * mean));
        const score = sd + wet * 30 + r * 0.004;
        if (score < best) {
          best = score;
          bx = qx;
          bz = qz;
          by = mean;
        }
      }
      if (best < 1.2) break;
    }
    if (best > 25 * 25) return false;
    this.yaw = Math.atan2(ax, az);
    this.cos = Math.cos(this.yaw);
    this.sin = Math.sin(this.yaw);
    this.y0 = by;
    this.root.position.set(bx, by, bz);
    this.root.rotation.set(0, this.yaw, 0);
    this.root.updateMatrixWorld(true);
    this.hn = Math.ceil(440 / HC) + 1;
    this.hm = Math.ceil(440 / HC) + 1;
    this.h = new Float32Array(this.hn * this.hm).fill(NaN);
    return true;
  }

  private hAt(i: number, j: number): number {
    if (i < 0) i = 0;
    else if (i >= this.hn) i = this.hn - 1;
    if (j < 0) j = 0;
    else if (j >= this.hm) j = this.hm - 1;
    const k = j * this.hn + i;
    let v = this.h[k];
    if (v !== v) {
      const lx = this.hx0 + i * HC, lz = this.hz0 + j * HC;
      v = this.raw(this.wx(lx, lz), this.wz(lx, lz)) - this.y0;
      // the field is levelled a little toward the mean (the festival crew graded it)
      v *= 0.85;
      this.h[k] = v;
    }
    return v;
  }

  /** Ground height in site y at site (lx, lz). */
  ground(lx: number, lz: number): number {
    const fx = (lx - this.hx0) / HC, fz = (lz - this.hz0) / HC;
    if (fx < 0 || fz < 0 || fx >= this.hn - 1 || fz >= this.hm - 1) return 0;
    const i = fx | 0, j = fz | 0;
    const tx = fx - i, tz = fz - j;
    const a = this.hAt(i, j), b = this.hAt(i + 1, j), c = this.hAt(i, j + 1), d = this.hAt(i + 1, j + 1);
    return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
  }

  // ─────────────────────────────── build ───────────────────────────────

  build(): void {
    if (this.built) return;
    this.built = true;
    const ctx = this.ctx;
    const vc = libMaterial('vc.flat', ctx);
    // ── static merged ──
    const B = new GeoBuilder();
    // deck (buried skirt), front LED strip, stairs at the back
    B.box(0, (DECK_H - 3) / 2, (DECK_Z + DECK_BACK) / 2, DECK_HALF * 2, DECK_H + 3, DECK_BACK - DECK_Z, 0x2b2d36);
    B.box(0, DECK_H + 0.02, (DECK_Z + DECK_BACK) / 2, DECK_HALF * 2 - 0.4, 0.06, DECK_BACK - DECK_Z - 0.4, 0x3a3d48);
    B.box(0, DECK_H - 0.25, DECK_Z - 0.05, DECK_HALF * 2, 0.3, 0.1, 0xff5fa2);
    B.box(0, 1.2, DECK_Z - 0.05, DECK_HALF * 2, 0.14, 0.1, 0x5cc8d6);
    // ramps at the wings (drivable)
    for (const cx of RAMP_CX) {
      const L = Math.sqrt((DECK_Z - RAMP_Z0) ** 2 + DECK_H * DECK_H);
      const pitch = -Math.atan2(DECK_H, DECK_Z - RAMP_Z0);
      const M = mat(cx, DECK_H / 2 - 0.2, (DECK_Z + RAMP_Z0) / 2, 0, pitch);
      B.box(0, 0, 0, RAMP_X1 - RAMP_X0, 0.4, L, 0x4a4d57, M);
      B.box((RAMP_X1 - RAMP_X0) / 2 - 0.15, 0.3, 0, 0.3, 0.3, L, 0xffe39a, M);
      B.box(-(RAMP_X1 - RAMP_X0) / 2 + 0.15, 0.3, 0, 0.3, 0.3, L, 0xffe39a, M);
    }
    // the scaffold behind the LED wall + wings
    B.box(0, (DECK_H + SCREEN_Y + SCREEN_H + 2) / 2, SCREEN_Z + 2.5, SCREEN_W + 6, SCREEN_Y + SCREEN_H + 2 - DECK_H, 1.2, 0x1d1e25);
    for (let i = -4; i <= 4; i++) B.box(i * 5.6, (DECK_H + SCREEN_Y + SCREEN_H + 3) / 2, SCREEN_Z + 1.7, 0.25, SCREEN_Y + SCREEN_H + 3 - DECK_H, 0.25, 0x8a8f9c);
    for (const s of [-1, 1]) {
      B.box(s * (SCREEN_W / 2 + 7), DECK_H + 7, SCREEN_Z, 10, 14, 1, 0x1d1e25);
      B.box(s * (SCREEN_W / 2 + 7), DECK_H + 14.2, SCREEN_Z - 0.55, 10, 0.3, 0.1, 0xff7a6b);
    }
    // monitor wedges + risers on the deck
    for (const x of [-9, -5, 5, 9]) B.box(x, DECK_H + 0.35, DECK_Z + 2, 1.2, 0.7, 0.9, 0x15161b);
    B.box(0, DECK_H + 0.4, BOOTH_Z + 2.5, 14, 0.8, 7, 0x2f3240);
    // delay towers (scaffold + roof)
    for (const s of [-1, 1]) {
      const x = s * DELAY_X;
      for (const [dx, dz] of [[-1.2, -1.2], [1.2, -1.2], [-1.2, 1.2], [1.2, 1.2]]) B.box(x + dx, 7, DELAY_Z + dz, 0.22, 14, 0.22, 0x9aa0ad);
      for (let y = 2; y < 14; y += 3) {
        B.box(x, y, DELAY_Z - 1.2, 2.4, 0.12, 0.12, 0x9aa0ad);
        B.box(x, y, DELAY_Z + 1.2, 2.4, 0.12, 0.12, 0x9aa0ad);
        B.strut(x - 1.2, y, DELAY_Z - 1.2, x + 1.2, y + 3, DELAY_Z - 1.2, 0.08, 0x9aa0ad);
      }
      B.box(x, 14.2, DELAY_Z, 3.2, 0.3, 3.2, 0x2b2d36);
    }
    // FOH tent (mixing desk) mid-field
    B.box(0, 0.6, FOH_Z, 8, 1.2, 6, 0x2b2d36);
    for (const [dx, dz] of [[-4.5, -3.5], [4.5, -3.5], [-4.5, 3.5], [4.5, 3.5]]) B.box(dx, 2.2, FOH_Z + dz, 0.15, 4.4, 0.15, 0xcfd3da);
    B.quad([-5, 4.4, FOH_Z - 4], [5, 4.4, FOH_Z - 4], [5, 5.6, FOH_Z], [-5, 5.6, FOH_Z], 0xfff4e0, true);
    B.quad([-5, 5.6, FOH_Z], [5, 5.6, FOH_Z], [5, 4.4, FOH_Z + 4], [-5, 4.4, FOH_Z + 4], 0xfff4e0, true);
    B.box(0, 1.3, FOH_Z + 1, 5, 0.2, 2, 0x5cc8d6);
    // the gate arch at the back (banner hangs in the flags mesh)
    for (const s of [-1, 1]) {
      B.box(s * 14, 6.5, GATE_Z, 2.2, 13, 2.2, 0xff7a6b);
      B.box(s * 14, 13.4, GATE_Z, 3, 0.8, 3, 0xffe39a);
      B.box(s * 30, 1.2, GATE_Z, 30, 2.4, 0.15, 0xb8a6e8);
    }
    B.box(0, 12.2, GATE_Z, 30, 1.2, 1.4, 0x2b2d36);
    // flag poles
    for (const s of [-1, 1]) B.prism(s * 126, 0, 20, 0.25, 26, 6, 0xd9d2c5);
    // stage lighting towers at the deck corners
    for (const s of [-1, 1]) {
      B.box(s * (ARCH_X + 4), 15, DECK_Z + 4, 1.6, 30, 1.6, 0x23252d);
      B.box(s * (ARCH_X + 4), 30.5, DECK_Z + 4, 2.4, 1, 2.4, 0x5cc8d6);
    }
    const sg = B.build();
    this.geos.push(sg);
    this.staticMesh = new THREE.Mesh(sg, vc);
    this.staticMesh.castShadow = true;
    this.staticMesh.receiveShadow = true;
    this.staticMesh.name = 'bassquake.static';
    this.root.add(this.staticMesh);

    // ── truss arch: square truss segment 2.5 m along +Y ──
    const T = new GeoBuilder();
    const tw = 0.36;
    for (const [cx, cz] of [[-tw, -tw], [tw, -tw], [-tw, tw], [tw, tw]]) T.box(cx, 0, cz, 0.09, 2.5, 0.09, 0xd7dbe2);
    for (const s of [-1, 1]) {
      T.strut(-tw, -1.25, s * tw, tw, 1.25, s * tw, 0.05, 0xd7dbe2);
      T.strut(s * tw, -1.25, -tw, s * tw, 1.25, tw, 0.05, 0xd7dbe2);
    }
    const tg = T.build();
    this.geos.push(tg);
    const segs: { M: THREE.Matrix4; side: number }[] = [];
    const seg = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, side: number) => {
      const L = Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2 + (bz - az) ** 2);
      const n = Math.max(1, Math.round(L / 2.5));
      for (let i = 0; i < n; i++) {
        const t0 = i / n, t1 = (i + 1) / n;
        const x0 = ax + (bx - ax) * t0, y0 = ay + (by - ay) * t0, z0 = az + (bz - az) * t0;
        const x1 = ax + (bx - ax) * t1, y1 = ay + (by - ay) * t1, z1 = az + (bz - az) * t1;
        _v.set(x1 - x0, y1 - y0, z1 - z0);
        const len = _v.length();
        _v.multiplyScalar(1 / len);
        _q.setFromUnitVectors(new THREE.Vector3(0, 1, 0), _v);
        const M = new THREE.Matrix4().compose(new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), _q.clone(), new THREE.Vector3(1, len / 2.5, 1));
        segs.push({ M, side });
      }
    };
    for (const z of [ARCH_Z, ARCH_Z2]) {
      seg(-ARCH_X, -1, z, -ARCH_X, 24, z, -1);
      seg(ARCH_X, -1, z, ARCH_X, 24, z, 1);
      const N = 24;
      for (let i = 0; i < N; i++) {
        const x0 = -ARCH_X + (i / N) * ARCH_X * 2, x1 = -ARCH_X + ((i + 1) / N) * ARCH_X * 2;
        seg(x0, archY(x0), z, x1, archY(x1), z, 0);
      }
    }
    for (let i = 0; i <= 8; i++) {
      const x = -ARCH_X + (i / 8) * ARCH_X * 2;
      const y = i === 0 || i === 8 ? 24 : archY(x);
      seg(x, y, ARCH_Z, x, y, ARCH_Z2, i === 0 ? -1 : i === 8 ? 1 : 0);
    }
    this.truss = new THREE.InstancedMesh(tg, vc, segs.length);
    this.truss.name = 'bassquake.truss';
    for (let i = 0; i < segs.length; i++) {
      this.truss.setMatrixAt(i, segs[i].M);
      this.trussP.push(piece(segs[i].M, segs[i].side));
    }
    this.truss.castShadow = true;
    this.root.add(this.truss);

    // ── speaker towers: pivot at the hang point, chains, bumper, 12 cabinets in a J ──
    const S = new GeoBuilder();
    S.box(-0.5, -1, 0, 0.06, 2, 0.06, 0x8a8f9c).box(0.5, -1, 0, 0.06, 2, 0.06, 0x8a8f9c);
    S.box(0, -2.1, 0, 1.6, 0.2, 1.1, 0x15161b);
    let y = -2.2, tilt = 0, zc = 0;
    for (let i = 0; i < 12; i++) {
      tilt += i < 6 ? 0.01 : 0.05;
      const M = mat(0, y - 0.55, zc, 0, tilt);
      S.box(0, 0, 0, 1.4, 1.05, 0.95, 0x22242b, M);
      S.box(0, 0, -0.49, 1.3, 0.9, 0.04, 0x0d0e11, M);
      S.box(0, 0.42, -0.5, 1.3, 0.06, 0.03, 0x5cc8d6, M);
      y -= 1.08 * Math.cos(tilt);
      zc -= 1.08 * Math.sin(tilt) * 0.5;
    }
    const spg = S.build();
    this.geos.push(spg);
    this.towers = new THREE.InstancedMesh(spg, vc, 8);
    this.towers.name = 'bassquake.towers';
    for (let i = 0; i < 6; i++) {
      const x = TOWER_X[i];
      const M = mat(x, archY(x) - 0.3, ARCH_Z - 0.8, 0);
      this.towers.setMatrixAt(i, M);
      this.towerP.push(piece(M, i < 3 ? -1 : 1));
    }
    for (let k = 0; k < 2; k++) {
      const s = k === 0 ? -1 : 1;
      const M = new THREE.Matrix4().compose(_v.set(s * DELAY_X, 14, DELAY_Z - 1), _q.identity(), new THREE.Vector3(0.75, 0.75, 0.75));
      this.towers.setMatrixAt(6 + k, M);
      this.towerP.push(piece(M.clone(), 2));
    }
    this.towers.castShadow = true;
    this.root.add(this.towers);

    // ── barrier panels (4 m, pivot at the base on the crowd side) ──
    const F = new GeoBuilder();
    F.box(0, 0.05, 0.35, 4, 0.1, 0.8, 0x6a6f7c);
    F.box(0, 0.6, 0, 3.96, 1.1, 0.05, 0xb9bec8);
    F.box(0, 1.17, 0, 4, 0.08, 0.08, 0xdfe3ea);
    for (const x of [-1.95, 1.95]) F.box(x, 0.6, 0, 0.08, 1.2, 0.08, 0xdfe3ea);
    F.box(0, 0.75, -0.03, 3.2, 0.35, 0.03, 0xff5fa2);
    const fg = F.build();
    this.geos.push(fg);
    const nF = Math.round((BARRIER_HALF * 2) / 4);
    this.fences = new THREE.InstancedMesh(fg, vc, nF);
    this.fences.name = 'bassquake.fences';
    for (let i = 0; i < nF; i++) {
      const x = -BARRIER_HALF + 2 + i * 4;
      const M = mat(x, this.ground(x, BARRIER_Z), BARRIER_Z);
      this.fences.setMatrixAt(i, M);
      this.fenceP.push(piece(M));
    }
    this.root.add(this.fences);

    // ── food trucks (instance colour = the body) ──
    const K = new GeoBuilder();
    K.box(0, 1.9, -0.3, 2.5, 2.6, 5.4, 0xffffff);
    K.box(0, 1.5, 3.0, 2.4, 1.8, 1.5, 0xffffff);
    K.box(0, 2.0, 3.72, 2.0, 0.8, 0.05, 0x24303a);
    K.box(1.26, 2.2, -0.3, 0.04, 1.1, 3.6, 0x2b2d36);
    K.box(1.26, 2.2, -0.3, 0.05, 0.12, 3.8, 0xfff4e0);
    K.quad([1.26, 2.85, -2.2], [1.26, 2.85, 1.6], [2.5, 2.6, 1.6], [2.5, 2.6, -2.2], 0xfff4e0, true);
    K.box(0, 3.4, -0.3, 1.6, 0.5, 2.6, 0xfff4e0);
    for (const [wx, wz] of [[1.1, 2.6], [-1.1, 2.6], [1.1, -2.2], [-1.1, -2.2]]) K.box(wx, 0.45, wz, 0.32, 0.9, 0.9, 0x15161b);
    const kg = K.build();
    this.geos.push(kg);
    this.trucks = new THREE.InstancedMesh(kg, libMaterial('vc.flat', ctx), TRUCK_POS.length);
    this.trucks.name = 'bassquake.trucks';
    const col = new THREE.Color();
    for (let i = 0; i < TRUCK_POS.length; i++) {
      const [x, z] = TRUCK_POS[i];
      // the serving hatch (+x side) faces the field
      const M = mat(x, this.ground(x, z), z, x < 0 ? 0 : Math.PI);
      this.trucks.setMatrixAt(i, M);
      this.trucks.setColorAt(i, col.setHex(TRUCK_COLORS[i % TRUCK_COLORS.length]));
      this.truckP.push(piece(M));
    }
    this.trucks.castShadow = true;
    this.root.add(this.trucks);

    // ── pyro tanks on the deck lip ──
    const P = new GeoBuilder();
    P.prism(0, 0, 0, 0.45, 1.1, 8, 0xd8402f);
    P.prism(0, 1.1, 0, 0.2, 0.35, 6, 0x2b2d36);
    P.box(0, 0.55, -0.46, 0.5, 0.25, 0.02, 0xffe39a);
    const pg = P.build();
    this.geos.push(pg);
    this.tanks = new THREE.InstancedMesh(pg, vc, TANK_X.length);
    this.tanks.name = 'bassquake.tanks';
    for (let i = 0; i < TANK_X.length; i++) {
      const M = mat(TANK_X[i], DECK_H, DECK_Z + 0.8);
      this.tanks.setMatrixAt(i, M);
      this.tankP.push(piece(M));
    }
    this.root.add(this.tanks);

    // ── DJ booth ──
    const D = new GeoBuilder();
    D.box(0, 0.6, 0, 6, 1.2, 1.6, 0x15161b);
    D.box(0, 0.7, -0.81, 5.8, 0.9, 0.02, 0xff5fa2);
    D.box(0, 1.25, 0, 5, 0.1, 1.2, 0x2b2d36);
    for (const x of [-1.8, 1.8]) D.prism(x, 1.3, 0.1, 0.4, 0.05, 10, 0x0d0e11);
    D.box(0, 1.32, 0.1, 1.2, 0.06, 0.6, 0x5cc8d6);
    const dg = D.build();
    this.geos.push(dg);
    this.booth = new THREE.Mesh(dg, vc);
    this.booth.name = 'bassquake.booth';
    this.booth.position.set(0, DECK_H + 0.8, BOOTH_Z);
    this.booth.castShadow = true;
    this.root.add(this.booth);

    // ── flags + gate banner (canvas: top = the banner, bottom = the flag) ──
    this.buildFlags();
    this.colliders();
    for (const m of [this.truss, this.towers, this.fences, this.trucks, this.tanks]) m?.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }

  private buildFlags(): void {
    const cv = document.createElement('canvas');
    cv.width = 512;
    cv.height = 256;
    const g = cv.getContext('2d');
    if (g) {
      // banner
      const gr = g.createLinearGradient(0, 0, 512, 0);
      gr.addColorStop(0, '#ff5fa2');
      gr.addColorStop(0.5, '#b8a6e8');
      gr.addColorStop(1, '#5cc8d6');
      g.fillStyle = gr;
      g.fillRect(0, 0, 512, 128);
      g.fillStyle = '#15161b';
      g.font = '900 78px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('BASSQUAKE', 256, 62);
      g.fillStyle = '#fff4e0';
      g.fillText('BASSQUAKE', 252, 58);
      // flag: diagonal stripes + a bolt
      const cols = ['#ff7a6b', '#ffe39a', '#5cc8d6', '#b8a6e8'];
      for (let i = -8; i < 16; i++) {
        g.fillStyle = cols[((i % 4) + 4) % 4];
        g.beginPath();
        g.moveTo(i * 40, 128);
        g.lineTo(i * 40 + 40, 128);
        g.lineTo(i * 40 + 168, 256);
        g.lineTo(i * 40 + 128, 256);
        g.fill();
      }
      g.fillStyle = '#15161b';
      g.beginPath();
      g.moveTo(280, 140);
      g.lineTo(220, 200);
      g.lineTo(258, 200);
      g.lineTo(232, 250);
      g.lineTo(300, 182);
      g.lineTo(262, 182);
      g.fill();
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.flagTex = tex;
    const pos: number[] = [], nor: number[] = [], uv: number[] = [], wav: number[] = [];
    const grid = (ox: number, oy: number, oz: number, w: number, h: number, v0: number, v1: number, wave: number, nx: number, ny: number) => {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const corner = (a: number, b: number) => {
            const u = a / nx, v = b / ny;
            pos.push(ox + u * w, oy + v * h, oz);
            nor.push(0, 0, -1);
            uv.push(w < 0 ? 1 - u : u, v0 + (v1 - v0) * v);
            wav.push(wave * u);
          };
          corner(i, j);
          corner(i + 1, j);
          corner(i + 1, j + 1);
          corner(i, j);
          corner(i + 1, j + 1);
          corner(i, j + 1);
        }
      }
    };
    grid(-14, 9.3, GATE_Z - 0.75, 28, 2.6, 0.5, 1, 0.08, 8, 2);
    grid(-126, 19, 20, 9, 5.5, 0, 0.5, 1, 8, 4);
    grid(126, 19, 20, -9, 5.5, 0, 0.5, 1, 8, 4);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('aWave', new THREE.Float32BufferAttribute(wav, 1));
    geo.computeBoundingSphere();
    this.geos.push(geo);
    const m = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide });
    m.name = 'bassquake-flag';
    const U = this.flagU;
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aWave;\nuniform float uTT;\nuniform float uWind;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
  float wv = aWave * uWind;
  transformed.z += wv * (sin(uTT * 3.1 + transformed.x * 0.6 + transformed.y * 0.3) * 0.9 + sin(uTT * 5.3 + transformed.x * 1.3) * 0.35);
  transformed.y -= wv * 0.25 * abs(sin(uTT * 2.0 + transformed.x * 0.4));`);
    };
    m.customProgramCacheKey = () => 'bassquake-flag-v1';
    this.flagMat = m;
    this.ownMats.push(m);
    this.flags = new THREE.Mesh(geo, m);
    this.flags.name = 'bassquake.flags';
    this.flags.frustumCulled = false;
    this.root.add(this.flags);
  }

  /** Deck + ramps: streamed static colliders, built in the CURRENT frame (the root shifts with the origin). */
  private colliders(): void {
    const ctx = this.ctx;
    const cs = ctx.colliders;
    if (!cs) return;
    const r = Math.max(DECK_BACK, 160);
    const cx = this.root.position.x, cz = this.root.position.z;
    const aabb = { minX: cx - r, minY: this.y0 - 6, minZ: cz - r, maxX: cx + r, maxY: this.y0 + 40, maxZ: cz + r };
    const self = this;
    this.colIds.push(cs.addStaticLocal('bassquake', aabb, () => self.buildColliders()));
  }

  private buildColliders(): RAPIER_T.Collider[] {
    const ctx = this.ctx;
    const out: RAPIER_T.Collider[] = [];
    const world = ctx.physics.world;
    const make = (lx: number, ly: number, lz: number, hx: number, hy: number, hz: number, pitch: number) => {
      const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz);
      const p = this.toWorld(lx, ly, lz, _v);
      desc.setTranslation(p.x, p.y, p.z);
      _q.setFromEuler(new THREE.Euler(pitch, this.yaw, 0, 'YXZ'));
      desc.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
      desc.setCollisionGroups(groups(G.WORLD, G.ALL));
      desc.setFriction(0.9);
      const c = world.createCollider(desc);
      ctx.physics.tag(c, { kind: 'ground', material: 'concrete' });
      out.push(c);
    };
    make(0, (DECK_H - 4) / 2, (DECK_Z + DECK_BACK) / 2, DECK_HALF, (DECK_H + 4) / 2, (DECK_BACK - DECK_Z) / 2, 0);
    for (const cx of RAMP_CX) {
      const L = Math.sqrt((DECK_Z - RAMP_Z0) ** 2 + DECK_H * DECK_H);
      const pitch = -Math.atan2(DECK_H, DECK_Z - RAMP_Z0);
      // a 0.4 m slab whose top surface is the ramp: centre 0.2 m under the surface
      const nx = 0, ny = Math.cos(pitch), nz = Math.sin(pitch);
      make(cx + nx, DECK_H / 2 - 0.2 * ny - 0.02, (DECK_Z + RAMP_Z0) / 2 + 0.2 * nz, (RAMP_X1 - RAMP_X0) / 2, 0.2, L / 2 + 0.3, pitch);
    }
    return out;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(t: number, wind: number): void {
    this.flagU.uTT.value = t;
    this.flagU.uWind.value = wind;
  }

  /** Re-upload instanced matrices of one mesh after a piece changed. */
  commit(m: THREE.InstancedMesh | null): void {
    if (m) m.instanceMatrix.needsUpdate = true;
  }

  /** Compose a piece's live matrix (rest rotated about its pivot by rx / rz, translated) into m at i. */
  writePiece(m: THREE.InstancedMesh, i: number, p: Piece, dx: number, dy: number, dz: number): void {
    _m4.makeRotationFromEuler(_eul.set(p.rx, 0, p.rz));
    _m4.premultiply(_t4.makeTranslation(p.x + dx, p.y + dy, p.z + dz));
    _t4.makeTranslation(-p.x, -p.y, -p.z);
    _m4.multiply(_t4).multiply(p.rest);
    m.setMatrixAt(i, _m4);
  }

  hide(m: THREE.InstancedMesh, i: number): void {
    _m4.makeScale(0, 0, 0);
    m.setMatrixAt(i, _m4);
  }

  materials(): THREE.Material[] {
    return this.flagMat ? [this.flagMat] : [];
  }

  dispose(): void {
    const cs = this.ctx.colliders;
    for (const id of this.colIds) cs?.remove(id);
    this.colIds.length = 0;
    this.root.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    for (const m of this.ownMats) m.dispose();
    this.ownMats.length = 0;
    this.flagTex?.dispose();
    this.flagTex = null;
    for (const m of [this.truss, this.towers, this.fences, this.trucks, this.tanks]) m?.dispose();
    this.root.clear();
    this.truss = this.towers = this.fences = this.trucks = this.tanks = null;
    this.staticMesh = this.booth = this.flags = null;
    this.flagMat = null;
    this.trussP.length = 0;
    this.towerP.length = 0;
    this.fenceP.length = 0;
    this.truckP.length = 0;
    this.tankP.length = 0;
    this.boothDown = false;
    this.built = false;
  }
}

const _eul = new THREE.Euler();
const _t4 = new THREE.Matrix4();
export { h01, _s as UNIT_SCALE };
