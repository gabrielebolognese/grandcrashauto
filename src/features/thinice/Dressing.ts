import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import type { CharacterHandle } from '../characters/types';
import '../characters/types';
import '../ragdolls/types';
import type { DestructibleHandle } from '../damage/types';
import { ICE } from './config';
import { BROKEN, type Sheet } from './Sheet';
import { Rink } from './Rink';
import { PondBasin } from './Pond';
import { RINK_HL } from './shader';

/**
 * T6-N05 · what lives on a sheet: the ice road (orange marker poles + white plough banks along the chord), the
 * ice-fishing huts (instanced, each a D01 'prop': a blast or a broken tile sinks it) and skaters (C01 characters
 * circling gently; their tile cracks open → a C03 ragdoll into the water). 3 draws per sheet (+ the characters' pool).
 * Every mesh is a child of the sheet group (anchor-relative), so the floating origin carries it.
 */

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler();
const _hv = new THREE.Vector3();
const _hc = new THREE.Vector3();
const _ct = { x: 0, y: 0, z: 0 };
const _cv = { x: 0, y: 0, z: 0 };

function colored(g: THREE.BufferGeometry, r: number, gg: number, b: number): THREE.BufferGeometry {
  const n = g.attributes.position.count;
  const c = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    c[i * 3] = r;
    c[i * 3 + 1] = gg;
    c[i * 3 + 2] = b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  if (g.index) {
    const ng = g.toNonIndexed();
    g.dispose();
    return ng;
  }
  return g;
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let n = 0;
  for (const p of parts) n += p.attributes.position.count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  let o = 0;
  for (const p of parts) {
    pos.set(p.attributes.position.array as Float32Array, o * 3);
    nor.set(p.attributes.normal.array as Float32Array, o * 3);
    col.set(p.attributes.color.array as Float32Array, o * 3);
    o += p.attributes.position.count;
    p.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

let poleGeo: THREE.BufferGeometry | null = null;
let bankGeo: THREE.BufferGeometry | null = null;
let hutGeo: THREE.BufferGeometry | null = null;

function geos(): void {
  if (poleGeo) return;
  const shaft = colored(new THREE.CylinderGeometry(0.05, 0.06, 2.2, 5).translate(0, 1.1, 0), 1.0, 0.42, 0.1);
  const band = colored(new THREE.CylinderGeometry(0.075, 0.075, 0.3, 5).translate(0, 1.85, 0), 1, 1, 1);
  const flag = colored(new THREE.BoxGeometry(0.02, 0.28, 0.42).translate(0, 2.05, 0.22), 1.0, 0.3, 0.12);
  poleGeo = merge([shaft, band, flag]);
  const b1 = colored(new THREE.BoxGeometry(1.6, 0.7, 6.4, 1, 1, 1).translate(0, 0.25, 0), 0.94, 0.97, 1.0);
  const b2 = colored(new THREE.BoxGeometry(0.9, 0.5, 5.2).translate(0.2, 0.7, 0.3), 0.97, 0.99, 1.0);
  bankGeo = merge([b1, b2]);
  const walls = colored(new THREE.BoxGeometry(2.4, 2.1, 3).translate(0, 1.05, 0), 1, 1, 1);
  const roof = new THREE.CylinderGeometry(1.75, 1.75, 3.3, 3, 1).rotateZ(Math.PI / 2).rotateX(0).scale(1, 0.55, 1);
  roof.rotateY(Math.PI / 2);
  roof.rotateZ(0);
  const r = colored(roof.translate(0, 2.55, 0), 0.32, 0.25, 0.22);
  const door = colored(new THREE.BoxGeometry(0.9, 1.6, 0.06).translate(0, 0.85, 1.52), 0.25, 0.18, 0.12);
  const pipe = colored(new THREE.CylinderGeometry(0.09, 0.09, 1.1, 5).translate(0.7, 3.0, -0.6), 0.2, 0.2, 0.22);
  const skids = colored(new THREE.BoxGeometry(2.8, 0.15, 0.25).translate(0, 0.07, 1.1), 0.3, 0.28, 0.26);
  const skids2 = colored(new THREE.BoxGeometry(2.8, 0.15, 0.25).translate(0, 0.07, -1.1), 0.3, 0.28, 0.26);
  hutGeo = merge([walls, r, door, pipe, skids, skids2]);
}

const HUT_COLORS = [0xd8463a, 0x3a78c9, 0xf0c23a, 0x5aa05a, 0xe07b2f, 0x8a5bc4, 0xe8e2d0];

interface Hut {
  slot: number;
  tile: number;
  x: number; // anchor-relative
  z: number;
  yaw: number;
  sunk: number; // -1 = standing, else seconds sinking
  d01: DestructibleHandle | null;
}

interface Skater {
  h: CharacterHandle;
  tile: number;
  cx: number; // anchor-relative circle centre
  cz: number;
  r: number;
  w: number;
  a: number;
  gone: boolean;
}

export class Dressing {
  private poles: THREE.InstancedMesh | null = null;
  private banks: THREE.InstancedMesh | null = null;
  private hutMesh: THREE.InstancedMesh | null = null;
  readonly huts: Hut[] = [];
  readonly skaters: Skater[] = [];
  /** T6-N05-b: the hockey rink (lakes and ponds; null when no 72 × 42 m of interior ice fits). */
  rink: Rink | null = null;
  private basin: PondBasin | null = null;

  constructor(private ctx: GameContext, private sheet: Sheet) {}

  /** Find room for the rink: interior ice, 50–150 m off the ice road (seen on arrival), never across it. */
  private placeRink(): void {
    const sh = this.sheet;
    if (!ICE.rink || sh.kind === 'sea') return;
    const T = sh.tileSize;
    const r = sh.road;
    const roadTheta = r ? Math.atan2(-(r.bz - r.az), r.bx - r.ax) : 0;
    const thetas = [roadTheta, roadTheta + Math.PI / 2, 0, Math.PI / 4];
    if (sh.pond) {
      const c = sh.seedAbs;
      if (Rink.fits(sh, c.x, c.z, 0)) this.rink = new Rink(this.ctx, sh, c.x, c.z, 0);
      return;
    }
    const cand: { k: number; score: number }[] = [];
    for (let k = 0; k < sh.n; k++) {
      if (sh.shore[k] < 0.25) continue;
      const ax = sh.ax0 + (sh.ti[k] + 0.5) * T;
      const az = sh.az0 + (sh.tj[k] + 0.5) * T;
      const rd = sh.roadDist(ax, az);
      if (rd < RINK_HL + ICE.roadHalf + 10) continue;
      cand.push({ k, score: Number.isFinite(rd) ? Math.abs(rd - 85) : -sh.shore[k] * 100 });
    }
    cand.sort((a, b) => a.score - b.score);
    for (let c = 0; c < Math.min(90, cand.length); c++) {
      const k = cand[c].k;
      const ax = sh.ax0 + (sh.ti[k] + 0.5) * T;
      const az = sh.az0 + (sh.tj[k] + 0.5) * T;
      for (const th of thetas) {
        if (!Rink.fits(sh, ax, az, th)) continue;
        this.rink = new Rink(this.ctx, sh, ax, az, th);
        return;
      }
    }
  }

  build(): void {
    geos();
    const sh = this.sheet;
    const g = sh.group;
    const mat = libMaterial('vc.flat', this.ctx);
    const rng = Rng.from(CONFIG.game.seed, sh.id, 1717);
    // ── the ice road
    const r = sh.road;
    if (r) {
      const dx = r.bx - r.ax;
      const dz = r.bz - r.az;
      const L = Math.sqrt(dx * dx + dz * dz);
      const ux = dx / L;
      const uz = dz / L;
      const yaw = Math.atan2(ux, uz);
      const side = ICE.roadHalf + 1.2;
      const nP = Math.max(2, Math.floor(L / ICE.poleEvery));
      const nB = Math.max(2, Math.floor(L / 7));
      this.poles = new THREE.InstancedMesh(poleGeo!, mat, nP * 2);
      this.banks = new THREE.InstancedMesh(bankGeo!, mat, nB * 2);
      let ip = 0;
      let ib = 0;
      _q.setFromEuler(_e.set(0, yaw, 0));
      for (let k = 0; k < nP; k++) {
        const t = (k + 0.5) / nP;
        for (const sgn of [-1, 1]) {
          const ax = r.ax + dx * t - uz * side * sgn;
          const az = r.az + dz * t + ux * side * sgn;
          if (sh.tileAtAbs(ax, az) < 0) continue;
          _m.compose(_p.set(ax - sh.ax0, 0, az - sh.az0), _q, _s.set(1, 1, 1));
          this.poles.setMatrixAt(ip++, _m);
        }
      }
      for (let k = 0; k < nB; k++) {
        const t = (k + 0.5) / nB;
        for (const sgn of [-1, 1]) {
          const off = side + 2.4 + rng.next() * 0.8;
          const ax = r.ax + dx * t - uz * off * sgn;
          const az = r.az + dz * t + ux * off * sgn;
          if (sh.tileAtAbs(ax, az) < 0) continue;
          const sc = 0.7 + rng.next() * 0.6;
          _q.setFromEuler(_e.set(0, yaw + (rng.next() - 0.5) * 0.12, 0));
          _m.compose(_p.set(ax - sh.ax0, -0.05, az - sh.az0), _q, _s.set(sc, sc * (0.8 + rng.next() * 0.5), 1));
          this.banks.setMatrixAt(ib++, _m);
        }
      }
      this.poles.count = ip;
      this.banks.count = ib;
      for (const m of [this.poles, this.banks]) {
        m.userData.owner = 'thinice';
        m.frustumCulled = false;
        m.receiveShadow = true;
        g.add(m);
      }
      this.poles.castShadow = true;
    }
    // ── a spawned pond's dark water, basin wall and snow berm
    if (sh.pond) {
      this.basin = new PondBasin(this.ctx, sh);
      this.basin.build();
    }
    // ── the hockey rink
    this.placeRink();
    try {
      this.rink?.build();
    } catch (e) {
      console.warn('[thinice] rink', e);
      this.rink?.dispose();
      this.rink = null;
    }
    // ── huts (off the road, not on the shore rim)
    const area = sh.n * sh.tileSize * sh.tileSize;
    const nH = Math.round(Math.max(6, Math.min(20, area / 40000)) * (ICE.huts / 12));
    if (nH > 0 && !sh.pond) {
      this.hutMesh = new THREE.InstancedMesh(hutGeo!, mat, nH);
      this.hutMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(nH * 3), 3);
      let made = 0;
      for (let tries = 0; tries < nH * 12 && made < nH; tries++) {
        const k = Math.floor(rng.next() * sh.n);
        if (sh.shore[k] < 0.15) continue;
        const ax = sh.ax0 + (sh.ti[k] + rng.next()) * sh.tileSize;
        const az = sh.az0 + (sh.tj[k] + rng.next()) * sh.tileSize;
        if (sh.roadDist(ax, az) < ICE.roadHalf + 14) continue;
        if (this.rink?.covers(ax, az, 10)) continue;
        const yaw = rng.next() * Math.PI * 2;
        const x = ax - sh.ax0;
        const z = az - sh.az0;
        _q.setFromEuler(_e.set(0, yaw, 0));
        _m.compose(_p.set(x, 0, z), _q, _s.set(1, 1, 1));
        this.hutMesh.setMatrixAt(made, _m);
        this.hutMesh.setColorAt(made, _c.setHex(HUT_COLORS[Math.floor(rng.next() * HUT_COLORS.length)]));
        const hut: Hut = { slot: made, tile: k, x, z, yaw, sunk: -1, d01: null };
        this.huts.push(hut);
        this.registerHut(hut);
        made++;
      }
      this.hutMesh.count = made;
      this.hutMesh.userData.owner = 'thinice';
      this.hutMesh.castShadow = true;
      this.hutMesh.receiveShadow = true;
      this.hutMesh.frustumCulled = false;
      g.add(this.hutMesh);
    }
  }

  private registerHut(h: Hut): void {
    const d = this.ctx.damage;
    if (!d) return;
    const o = this.ctx.origin.offset;
    const sh = this.sheet;
    _hc.set(sh.ax0 + h.x - o.x, sh.top + 1.2, sh.az0 + h.z - o.z);
    h.d01 = d.register({
      kind: 'prop', material: 'wood', center: _hc, half: _hv.set(1.3, 1.4, 1.6), yaw: h.yaw, hp: 40,
      onHit: () => {},
      onDestroyed: () => this.sinkHut(h, true),
    });
  }

  /** Skaters: C01 characters circling near the middle (≤ ICE.skaters). */
  addSkaters(n: number): number {
    const chars = this.ctx.characters;
    const sh = this.sheet;
    if (!chars || !sh.ready) return 0;
    const rng = Rng.from(CONFIG.game.seed, sh.id, 2323, this.skaters.length);
    let made = 0;
    const max = Math.min(12, ICE.skaters + 4);
    for (let tries = 0; tries < n * 10 && made < n && this.skaters.length < max; tries++) {
      const k = Math.floor(rng.next() * sh.n);
      if (sh.shore[k] < 0.2 || sh.state[k] === BROKEN) continue;
      const cx = (sh.ti[k] + 0.5) * sh.tileSize;
      const cz = (sh.tj[k] + 0.5) * sh.tileSize;
      if (sh.roadDist(sh.ax0 + cx, sh.az0 + cz) < ICE.roadHalf + 8) continue;
      if (this.rink?.covers(sh.ax0 + cx, sh.az0 + cz, 14)) continue;
      let h: CharacterHandle;
      try {
        h = chars.create({ seed: (rng.next() * 1e9) >>> 0 });
      } catch {
        return made;
      }
      h.play('walk', 0.2, 0.55);
      this.skaters.push({ h, tile: k, cx, cz, r: 4 + rng.next() * 7, w: (0.25 + rng.next() * 0.3) * (rng.next() < 0.5 ? -1 : 1), a: rng.next() * 6.28, gone: false });
      made++;
    }
    return made;
  }

  /** Per frame: skaters glide, huts sink when their tile goes. */
  update(dt: number): void {
    const sh = this.sheet;
    this.rink?.update(dt);
    const o = this.ctx.origin.offset;
    const bx = sh.ax0 - o.x;
    const bz = sh.az0 - o.z;
    // the player's car mows skaters down (T6-N05-b)
    let car = false;
    const veh = this.ctx.vehicle;
    const cb = veh?.active && this.skaters.length ? veh.chassis : null;
    if (cb && (this.ctx.game.mode ?? 'car') === 'car') {
      const ct = cb.translation(_ct as RAPIER.Vector);
      const cv = cb.linvel(_cv as RAPIER.Vector);
      car = cv.x * cv.x + cv.z * cv.z > 9 && Math.abs(ct.y - sh.top) < 3;
    }
    for (const s of this.skaters) {
      if (s.gone) continue;
      s.a += s.w * dt;
      const x = s.cx + Math.cos(s.a) * s.r;
      const z = s.cz + Math.sin(s.a) * s.r;
      const k = sh.tileAtAbs(sh.ax0 + x, sh.az0 + z);
      if (k < 0 || sh.state[k] === BROKEN || sh.crack[k] > 0.6 || sh.thawing) {
        this.fall(s, bx + x, bz + z);
        continue;
      }
      if (car && (bx + x - _ct.x) ** 2 + (bz + z - _ct.z) ** 2 < 2.4 * 2.4) {
        this.fall(s, bx + x, bz + z, _cv.x * 0.9, Math.max(3, _cv.y + 4), _cv.z * 0.9);
        continue;
      }
      // tangent heading + a skater's lean into the turn
      const yaw = Math.atan2(-Math.sin(s.a) * s.w, Math.cos(s.a) * s.w);
      s.h.setPose(bx + x, sh.top, bz + z, yaw);
    }
    for (const h of this.huts) {
      if (h.sunk < 0) {
        if (sh.state[h.tile] === BROKEN || sh.thawing) this.sinkHut(h, false);
        continue;
      }
      if (h.sunk > 6 || !this.hutMesh) continue;
      h.sunk += dt;
      const k = Math.min(1, h.sunk / 5);
      _q.setFromEuler(_e.set(k * 0.6, h.yaw, k * 0.35));
      _m.compose(_p.set(h.x, -k * k * 4.2, h.z), _q, _s.setScalar(h.sunk > 5.5 ? 0 : 1));
      this.hutMesh.setMatrixAt(h.slot, _m);
      this.hutMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private fall(s: Skater, x: number, z: number, vx = Math.cos(s.a) * 2, vy = 2.5, vz = Math.sin(s.a) * 2): void {
    s.gone = true;
    const rd = this.ctx.ragdolls;
    const yaw = s.a;
    s.h.dispose();
    rd?.launch({ from: { x, y: this.sheet.top, z, yaw }, velocity: { x: vx, y: vy, z: vz }, conscious: true });
  }

  private sinkHut(h: Hut, blown: boolean): void {
    if (h.sunk >= 0) return;
    h.sunk = 0;
    const o = this.ctx.origin.offset;
    const sh = this.sheet;
    _p.set(sh.ax0 + h.x - o.x, sh.top + 1, sh.az0 + h.z - o.z);
    if (blown) this.ctx.damage?.debris.burst(_p, { count: 8, size: 0.5, look: 'wood', speed: 9 });
    this.ctx.fx.splash?.({ position: _p.setY(sh.level), velocity: _hv.set(0, 4, 0), size: 3 });
  }

  /** A blast near the skaters throws them (LOCAL centre). */
  blast(x: number, z: number, r: number): void {
    const sh = this.sheet;
    this.rink?.blast(x, z, r);
    const o = this.ctx.origin.offset;
    for (const s of this.skaters) {
      if (s.gone) continue;
      const sx = sh.ax0 + s.cx + Math.cos(s.a) * s.r - o.x;
      const sz = sh.az0 + s.cz + Math.sin(s.a) * s.r - o.z;
      if ((sx - x) ** 2 + (sz - z) ** 2 < r * r) this.fall(s, sx, sz);
    }
  }

  get liveSkaters(): number {
    let n = 0;
    for (const s of this.skaters) if (!s.gone) n++;
    return n;
  }

  dispose(): void {
    this.rink?.dispose();
    this.rink = null;
    this.basin?.dispose();
    this.basin = null;
    for (const s of this.skaters) if (!s.gone) s.h.dispose();
    this.skaters.length = 0;
    for (const h of this.huts) h.d01?.unregister();
    this.huts.length = 0;
    for (const m of [this.poles, this.banks, this.hutMesh]) {
      if (!m) continue;
      m.removeFromParent();
      m.dispose();
    }
    this.poles = this.banks = this.hutMesh = null;
  }
}
