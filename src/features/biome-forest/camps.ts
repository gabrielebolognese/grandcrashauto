import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { CorridorSet } from '../../terrain/gen/carve';
import { campSite, campSiteSteps, campToWorld, FOREST_SITES, peekCamp, type CampSite } from '../../terrain/gen/forestSites';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { LOG, PILE_COUNT, pileLayout } from '../../terrain/models/logGeo';
import { BeamGeo } from '../../terrain/models/lookoutGeo';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import type { Logs } from './logs';

/**
 * B03 · logging camps (sites: src/terrain/gen/forestSites.ts, 1 per 4 km on 5–15° forest slopes, the chute pointing at
 * the road below when there is one). Camp space: +Z = downhill. Three log piles of 40 stacked up the slope above a
 * 14 m wide skidway of log rails on trestles (66 m down the hill), a yellow loader crane beside the piles, two wooden
 * sheds, cut stumps around the sawdust yard. Built within `camp.buildR` (one merged mesh per camp, the piles in the
 * logs' static InstancedMesh); colliders and D01 targets within `camp.bodyR` of the focus.
 * TIMBER SLIDE: a hit on the piles or the skidway (rocket, crash, plane, `timber`) releases up to 60 logs (pile 0, then
 * the next ones from the top) as rolling bodies (logs.ts) down the skidway onto the road. Sheds and the crane collapse
 * when destroyed. Everything persists until a world restore. ABSOLUTE sites, LOCAL scene / bodies.
 */

/** Camp-space layout (m). */
export const CAMP = {
  /** Pile centres along camp z (pile 0 = nearest the skidway). */
  piles: [0, -10, -20],
  chuteZ0: 5,
  chuteStep: 6,
  chuteHalfW: 7,
  crane: [-11, -6] as [number, number],
  sheds: [
    [-25, -14, 0],
    [24, -8, Math.PI / 2],
  ] as [number, number, number][],
};

interface CampState {
  /** Logs taken off the top of each pile. */
  released: number[];
  sheds: boolean[];
  crane: boolean;
}

interface Camp {
  site: CampSite;
  key: string;
  mesh: THREE.Mesh | null;
  /** Deck heights (ABSOLUTE) of the skidway samples, and the ground under them. */
  deck: number[];
  ground: number[];
  body: RAPIER_T.RigidBody | null;
  pileCols: (RAPIER_T.Collider | null)[];
  dmg: DestructibleHandle | null;
  shedDmg: (DestructibleHandle | null)[];
  craneDmg: DestructibleHandle | null;
  corr: CorridorSet | null;
  /** Ground samples (camp-space key → ABSOLUTE y). */
  gcache: Map<number, number>;
  lastSeen: number;
}

const INFO = newInfo();
const LAYOUT: number[] = [];
pileLayout(LAYOUT);
const _xz = [0, 0];
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _h = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const X = new THREE.Vector3(1, 0, 0);

const WOOD = 0x9b6a44;
const WOOD_DARK = 0x7a5232;
const ROOF = 0x4f5f52;
const RAIL = 0x8a5a36;
const YELLOW = 0xe0b43a;
const STEEL = 0x4a4d52;
const CUT = 0xd8b27a;

export class Camps {
  private camps = new Map<string, Camp>();
  private state = new Map<string, CampState>();
  private scanT = 0;
  private frame = 0;
  private pendingUnreg: DestructibleHandle[] = [];
  readonly stats = { loaded: 0, slides: 0, sheds: 0, cranes: 0 };

  constructor(private ctx: GameContext, private mat: THREE.Material, private logs: Logs) {}

  private st(key: string): CampState {
    let s = this.state.get(key);
    if (!s) {
      s = { released: [0, 0, 0], sheds: [false, false], crane: false };
      this.state.set(key, s);
    }
    return s;
  }

  /** Ground (ABSOLUTE y) at a camp-space point: the natural terrain + road carving (what the scatter stands on). */
  private ground(c: Camp, lx: number, lz: number): number {
    const key = Math.round(lx * 10) * 100000 + Math.round(lz * 10);
    const have = c.gcache.get(key);
    if (have !== undefined) return have;
    campToWorld(c.site, lx, lz, _xz);
    let h = sampleTerrain(_xz[0], _xz[1], INFO);
    if (c.corr && !c.corr.empty && INFO.flat >= 0) h = c.corr.carve(h, _xz[0], _xz[1]);
    if (c.gcache.size < 4096) c.gcache.set(key, h);
    return h;
  }

  // ─────────────────────────────── streaming ───────────────────────────────

  /** Every frame: (re)scan the camps around the camera (≤ 1 new lattice cell per frame), build / drop them. */
  update(dt: number, cam: THREE.Vector3, focus: THREE.Vector3, active: boolean): void {
    this.frame++;
    while (this.pendingUnreg.length) this.pendingUnreg.pop()!.unregister();
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      if (active || this.camps.size) this.scan(cam);
    }
    const bodyR = CFG.camp.bodyR;
    const off = this.ctx.origin.offset;
    for (const c of this.camps.values()) {
      const dx = c.site.x - off.x - focus.x;
      const dz = c.site.z - off.z - focus.z;
      const near = dx * dx + dz * dz < bodyR * bodyR;
      if (near && !c.body) this.addBodies(c);
      else if (!near && c.body && dx * dx + dz * dz > (bodyR + 100) * (bodyR + 100)) this.removeBodies(c);
    }
  }

  private scan(cam: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    const ax = cam.x + off.x;
    const az = cam.z + off.z;
    const R = CFG.camp.buildR;
    const L = FOREST_SITES.camp.cell;
    let computed = 0;
    for (let j = Math.floor((az - R) / L); j <= Math.floor((az + R) / L); j++) {
      for (let i = Math.floor((ax - R) / L); i <= Math.floor((ax + R) / L); i++) {
        let s = peekCamp(i, j);
        if (s === undefined) {
          if (computed >= 1) continue; // one new cell per scan: no hitch
          computed++;
          s = campSite(i, j, seedOf());
        }
        if (!s) continue;
        const dx = s.x - ax;
        const dz = s.z - az;
        if (dx * dx + dz * dz > R * R) continue;
        const c = this.camps.get(s.key);
        if (c) c.lastSeen = this.frame;
        else this.load(s);
      }
    }
    if (computed) this.scanT = 0; // more cells to compute: next frame
    for (const c of this.camps.values()) {
      if (c.lastSeen === this.frame) continue;
      const dx = c.site.x - ax;
      const dz = c.site.z - az;
      if (dx * dx + dz * dz > (R + 250) * (R + 250)) this.unload(c);
    }
    this.stats.loaded = this.camps.size;
  }

  /** Every camp site within `radius` m of an ABSOLUTE point (synchronous: commands), nearest first. */
  sitesNear(ax: number, az: number, radius: number): CampSite[] {
    const g = this.sitesSteps(ax, az, radius);
    for (;;) {
      const r = g.next();
      if (r.done) return r.value;
    }
  }

  /** `sitesNear` as steps (ASK-T1-mxr31ek4, lazy places): yields after every cold lattice cell it had to compute. */
  *sitesSteps(ax: number, az: number, radius: number): Generator<void, CampSite[], void> {
    const L = FOREST_SITES.camp.cell;
    const out: CampSite[] = [];
    for (let j = Math.floor((az - radius) / L); j <= Math.floor((az + radius) / L); j++) {
      for (let i = Math.floor((ax - radius) / L); i <= Math.floor((ax + radius) / L); i++) {
        const s = yield* campSiteSteps(i, j, seedOf()); // memoized: no yields when warm
        if (!s) continue;
        const dx = s.x - ax;
        const dz = s.z - az;
        if (dx * dx + dz * dz <= radius * radius) out.push(s);
      }
    }
    out.sort((a, b) => (a.x - ax) ** 2 + (a.z - az) ** 2 - ((b.x - ax) ** 2 + (b.z - az) ** 2));
    return out;
  }

  /** A loaded camp (built near the camera) by key. */
  loaded(key: string): boolean {
    return this.camps.has(key);
  }

  /** Built, with its colliders, and the terrain colliders under the piles and the skidway's foot streamed in. */
  ready(key: string): boolean {
    const c = this.camps.get(key);
    if (!c || !c.body) return false;
    const off = this.ctx.origin.offset;
    for (const lz of [CAMP.piles[0], CAMP.chuteZ0 + FOREST_SITES.camp.chuteLen + 10]) {
      campToWorld(c.site, 0, lz, _xz);
      _p.set(_xz[0] - off.x, c.site.y + 60, _xz[1] - off.z);
      const hit = this.ctx.physics.raycast(_p, DOWN, 400, groups(G.ALL, G.WORLD), c.body);
      if (!hit) return false;
    }
    return true;
  }

  private load(s: CampSite): void {
    const c: Camp = { site: s, key: s.key, mesh: null, deck: [], ground: [], body: null, pileCols: [null, null, null], dmg: null, shedDmg: [null, null], craneDmg: null, corr: null, gcache: new Map(), lastSeen: this.frame };
    const R = FOREST_SITES.camp.clear + FOREST_SITES.camp.chuteStart + FOREST_SITES.camp.chuteLen + 20;
    c.corr = CorridorSet.forRect(s.x - R, s.z - R, s.x + R, s.z + R);
    // the skidway profile: a straight run of log rails from the yard down to the foot, raised over the bumps
    const N = Math.round(FOREST_SITES.camp.chuteLen / CAMP.chuteStep);
    for (let k = 0; k <= N; k++) {
      const z = CAMP.chuteZ0 + k * CAMP.chuteStep;
      const g = Math.max(this.ground(c, -6, z), this.ground(c, 0, z), this.ground(c, 6, z));
      c.ground.push(g);
    }
    // the top meets the yard flush (rail tops at the ground: logs roll straight on), the foot just above the ground
    const g0 = this.ground(c, 0, CAMP.chuteZ0);
    const d0 = g0 - 0.2;
    const dN = c.ground[N] + 0.3;
    for (let k = 0; k <= N; k++) c.deck.push(k === 0 ? d0 : Math.max(d0 + ((dN - d0) * k) / N, c.ground[k] + 0.3));
    this.camps.set(s.key, c);
    this.buildMesh(c);
    this.setPiles(c);
  }

  private unload(c: Camp): void {
    this.removeBodies(c);
    c.mesh?.removeFromParent();
    c.mesh?.geometry.dispose();
    c.mesh = null;
    for (let p = 0; p < 3; p++) this.logs.setGroup(`${c.key}#${p}`, null);
    this.camps.delete(c.key);
  }

  // ─────────────────────────────── geometry ───────────────────────────────

  private buildMesh(c: Camp): void {
    const ctx = this.ctx;
    const S = this.st(c.key);
    const g = new BeamGeo();
    const y0 = c.site.y;
    const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y - y0, z);
    // skidway: four log rails down the slope on sleepers and trestles, guard rails on both sides
    const N = c.deck.length - 1;
    const W = CAMP.chuteHalfW;
    for (let k = 0; k <= N; k++) {
      const z = CAMP.chuteZ0 + k * CAMP.chuteStep;
      const d = c.deck[k];
      g.beam(V(-W - 0.4, d - 0.45, z), V(W + 0.4, d - 0.45, z), 0.42, WOOD_DARK);
      for (const x of [-W + 0.3, W - 0.3]) {
        const gy = this.ground(c, x, z);
        if (d - 0.6 - gy > 0.4) g.beam(V(x, gy - 0.3, z), V(x, d - 0.62, z), 0.36, WOOD_DARK);
      }
      if (k === N) continue;
      const z1 = z + CAMP.chuteStep;
      const d1 = c.deck[k + 1];
      for (const x of [-6, -2, 2, 6]) g.beam(V(x, d, z), V(x, d1, z1), 0.5, RAIL);
      for (const x of [-W - 0.2, W + 0.2]) g.beam(V(x, d + 0.55, z), V(x, d1 + 0.55, z1), 0.3, WOOD);
    }
    // sheds (10 × 6 m board walls, green metal gable roofs)
    for (let i = 0; i < CAMP.sheds.length; i++) {
      if (S.sheds[i]) continue;
      const [sx, sz, syaw] = CAMP.sheds[i];
      this.shed(c, g, sx, sz, syaw);
    }
    // loader crane: a platform, the cab, a lattice mast, the boom over the piles, a grapple on its cable
    if (!S.crane) {
      const [cx, cz] = CAMP.crane;
      const gy = this.ground(c, cx, cz);
      g.box(cx - 1.7, gy - 0.6 - y0, cz - 1.7, cx + 1.7, gy + 0.9 - y0, cz + 1.7, STEEL);
      g.box(cx - 1.1, gy + 0.9 - y0, cz - 0.4, cx + 1.1, gy + 3.3 - y0, cz + 2.0, YELLOW);
      g.box(cx - 1.0, gy + 2.2 - y0, cz + 2.0, cx + 1.0, gy + 3.1 - y0, cz + 2.05, 0x2f3a44);
      const top = V(cx, gy + 17.5, cz - 0.6);
      g.beam(V(cx, gy + 0.9, cz - 0.6), top, 0.8, YELLOW);
      for (let k = 0; k < 6; k++) g.beam(V(cx - 0.42, gy + 1.5 + k * 2.6, cz - 0.6), V(cx + 0.42, gy + 2.8 + k * 2.6, cz - 0.6), 0.12, STEEL);
      const tip = V(0.5, gy + 13.5, -4);
      g.beam(top, tip, 0.6, YELLOW);
      g.beam(V(cx, gy + 17.5, cz - 0.6), V(cx + 2.2, gy + 9.5, cz - 1.2), 0.25, STEEL); // stay
      g.beam(tip, V(0.5, gy + 7.4, -4), 0.06, STEEL);
      g.box(-0.5, gy + 6.4 - y0, -5.2, 1.5, gy + 7.4 - y0, -2.8, STEEL);
    }
    // cut stumps around the yard
    for (let k = 0; k < 9; k++) {
      const a = k * 2.399 + 0.3;
      const r = 30 + 9 * ((k * 0.618) % 1);
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r - 8;
      if (Math.abs(x) < W + 3 && z > 0) continue; // not on the skidway
      const gy = this.ground(c, x, z);
      g.box(x - 0.45, gy - 0.4 - y0, z - 0.45, x + 0.45, gy + 0.55 - y0, z + 0.45, WOOD_DARK, CUT);
    }
    const geo = g.build();
    if (c.mesh) {
      c.mesh.geometry.dispose();
      c.mesh.geometry = geo;
    } else {
      const m = new THREE.Mesh(geo, this.mat);
      m.name = `forest.camp.${c.key}`;
      m.castShadow = true;
      m.receiveShadow = true;
      m.userData.perfOwner = 'forest';
      const off = ctx.origin.offset;
      m.position.set(c.site.x - off.x, y0, c.site.z - off.z); // top-level: core shifts it with the world
      m.rotation.y = c.site.yaw;
      ctx.engine.scene.add(m);
      c.mesh = m;
    }
  }

  private shed(c: Camp, g: BeamGeo, sx: number, sz: number, syaw: number): void {
    const y0 = c.site.y;
    const co = Math.cos(syaw);
    const si = Math.sin(syaw);
    // footprint corners in camp space → the lowest / highest ground under the shed
    let lo = 1e9;
    let hi = -1e9;
    for (const [ux, uz] of [[-5, -3], [5, -3], [5, 3], [-5, 3], [0, 0]]) {
      const gy = this.ground(c, sx + ux * co + uz * si, sz - ux * si + uz * co);
      lo = Math.min(lo, gy);
      hi = Math.max(hi, gy);
    }
    const floor = hi + 0.15;
    const top = floor + 3.4;
    const P = (ux: number, y: number, uz: number) => new THREE.Vector3(sx + ux * co + uz * si, y - y0, sz - ux * si + uz * co);
    // walls (four quads each side, both faces of a box)
    const c4 = [P(-5, lo - 0.3, -3), P(5, lo - 0.3, -3), P(5, lo - 0.3, 3), P(-5, lo - 0.3, 3)];
    const t4 = [P(-5, top, -3), P(5, top, -3), P(5, top, 3), P(-5, top, 3)];
    for (let k = 0; k < 4; k++) {
      const j = (k + 1) % 4;
      g.quad(c4[j], c4[k], t4[k], t4[j], k % 2 ? WOOD_DARK : WOOD);
    }
    // door on the +uz side
    g.quad(P(-1.2, floor, 3.03), P(1.2, floor, 3.03), P(1.2, floor + 2.6, 3.03), P(-1.2, floor + 2.6, 3.03), 0x4a3424);
    // gable roof along ux, eaves overhanging
    const ridge = top + 1.9;
    const e0 = P(-5.5, top - 0.1, -3.6), e1 = P(5.5, top - 0.1, -3.6), e2 = P(5.5, top - 0.1, 3.6), e3 = P(-5.5, top - 0.1, 3.6);
    const r0 = P(-5.5, ridge, 0), r1 = P(5.5, ridge, 0);
    g.quad(e1, e0, r0, r1, ROOF);
    g.quad(e3, e2, r1, r0, ROOF, 0.92);
    g.quad(e0, e1, r1, r0, ROOF, 0.5); // undersides
    g.quad(e2, e3, r0, r1, ROOF, 0.5);
    g.tri(P(5, top, 3), P(5, top, -3), P(5, ridge - 0.1, 0), WOOD);
    g.tri(P(-5, top, -3), P(-5, top, 3), P(-5, ridge - 0.1, 0), WOOD);
  }

  // ─────────────────────────────── piles ───────────────────────────────

  /** The remaining logs of pile p (ABSOLUTE poses, bottom row first) into a fresh array (7 floats per log). */
  private pilePoses(c: Camp, p: number): Float64Array | null {
    const S = this.st(c.key);
    const n = PILE_COUNT - S.released[p];
    if (n <= 0) return null;
    const out = new Float64Array(n * 7);
    _q.setFromAxisAngle(UP, c.site.yaw);
    const zc = CAMP.piles[p];
    for (let i = 0; i < n; i++) {
      const y = LAYOUT[i * 2];
      const z = zc + LAYOUT[i * 2 + 1];
      const gy = this.ground(c, 0, z);
      campToWorld(c.site, 0, z, _xz);
      out[i * 7] = _xz[0];
      out[i * 7 + 1] = gy - 0.12 + y;
      out[i * 7 + 2] = _xz[1];
      out[i * 7 + 3] = _q.x;
      out[i * 7 + 4] = _q.y;
      out[i * 7 + 5] = _q.z;
      out[i * 7 + 6] = _q.w;
    }
    return out;
  }

  private setPiles(c: Camp): void {
    for (let p = 0; p < 3; p++) this.logs.setGroup(`${c.key}#${p}`, this.pilePoses(c, p));
  }

  /**
   * TIMBER SLIDE: up to the pool's free room of logs roll off the piles (pile 0 first, then the next piles from the
   * top) down the skidway. Returns the count released (0 = the piles are empty or the pool is busy).
   */
  release(key: string): number {
    const c = this.camps.get(key);
    if (!c) return 0;
    const S = this.st(c.key);
    let room = this.logs.room();
    if (room <= 0) return 0;
    const C = CFG.logs;
    let n = 0;
    _q.setFromAxisAngle(UP, c.site.yaw);
    const fx = Math.sin(c.site.yaw);
    const fz = Math.cos(c.site.yaw);
    for (let p = 0; p < 3 && room > 0; p++) {
      const poses = this.pilePoses(c, p);
      if (!poses) continue;
      const have = poses.length / 7;
      const take = Math.min(have, room);
      // from the top of the pile: the last entries
      for (let i = have - 1; i >= have - take; i--) {
        const k = 0.75 + 0.5 * Math.random();
        const v = C.kick * k * (1 + 0.15 * p);
        const side = (Math.random() - 0.5) * C.spread;
        // a slight skew per log: they fan out as they roll
        _q2.setFromAxisAngle(UP, (Math.random() - 0.5) * 0.12).multiply(_q);
        if (!this.logs.queue(poses[i * 7], poses[i * 7 + 1] + 0.05, poses[i * 7 + 2], _q2, fx * v + fz * side, fz * v - fx * side, v / LOG.radius)) break;
        S.released[p]++;
        n++;
        room--;
      }
    }
    if (!n) return 0;
    this.setPiles(c);
    if (c.body) this.pileColliders(c);
    this.stats.slides++;
    // the moment: a creak and a dust burst at the piles, a short slow-mo when the camera is close
    const off = this.ctx.origin.offset;
    campToWorld(c.site, 0, -6, _xz);
    _p.set(_xz[0] - off.x, c.site.y + 3, _xz[1] - off.z);
    this.ctx.fx.dust(_p, 3.2, 0xc9a774);
    campToWorld(c.site, 0, CAMP.chuteZ0 + 6, _xz);
    this.ctx.fx.dust(_v.set(_xz[0] - off.x, c.deck[1] + 1, _xz[1] - off.z), 2.2, 0xb89a70);
    const cam = this.ctx.engine.camera.position;
    if ((cam.x - _p.x) ** 2 + (cam.z - _p.z) ** 2 < 450 * 450) this.ctx.game.slowMo(0.45, 1.1);
    this.ctx.events.emit('toast', { text: `🪵 TIMBER! ${n} logs thundering down the hill` });
    return n;
  }

  // ─────────────────────────────── bodies + D01 ───────────────────────────────

  private addBodies(c: Camp): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const w = ctx.physics.world;
    _q.setFromAxisAngle(UP, c.site.yaw);
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(c.site.x - off.x, c.site.y, c.site.z - off.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }),
    );
    c.body = body;
    const y0 = c.site.y;
    const box = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, rot: THREE.Quaternion | null, mat: 'wood' | 'metal') => {
      const d = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy - y0, cz).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL));
      if (rot) d.setRotation({ x: rot.x, y: rot.y, z: rot.z, w: rot.w });
      const col = w.createCollider(d, body);
      ctx.physics.tag(col, { kind: 'staticProp', material: mat });
      return col;
    };
    // skidway floor + guard rails, one inclined box per segment
    const N = c.deck.length - 1;
    for (let k = 0; k < N; k++) {
      const z0 = CAMP.chuteZ0 + k * CAMP.chuteStep;
      const dz = CAMP.chuteStep;
      const dy = c.deck[k + 1] - c.deck[k];
      const len = Math.sqrt(dz * dz + dy * dy);
      _q2.setFromAxisAngle(X, -Math.atan2(dy, dz));
      const cy = (c.deck[k] + c.deck[k + 1]) / 2;
      box(0, cy, z0 + dz / 2, CAMP.chuteHalfW, 0.25, len / 2, _q2, 'wood'); // top = the rails' top
      box(-CAMP.chuteHalfW - 0.25, cy + 0.45, z0 + dz / 2, 0.2, 0.5, len / 2, _q2, 'wood');
      box(CAMP.chuteHalfW + 0.25, cy + 0.45, z0 + dz / 2, 0.2, 0.5, len / 2, _q2, 'wood');
    }
    const S = this.st(c.key);
    for (let i = 0; i < CAMP.sheds.length; i++) {
      if (S.sheds[i]) continue;
      const [sx, sz, syaw] = CAMP.sheds[i];
      const gy = this.ground(c, sx, sz);
      _q2.setFromAxisAngle(UP, syaw);
      box(sx, gy + 1.8, sz, 5, 2.2, 3, _q2, 'wood');
    }
    if (!S.crane) {
      const [cx, cz] = CAMP.crane;
      const gy = this.ground(c, cx, cz);
      box(cx, gy + 1.6, cz, 1.7, 1.7, 1.7, null, 'metal');
      box(cx, gy + 9.5, cz - 0.6, 0.4, 8, 0.4, null, 'metal');
    }
    this.pileColliders(c);
    this.register(c);
  }

  /** One box per pile, as tall as what is left of it. */
  private pileColliders(c: Camp): void {
    const ctx = this.ctx;
    const body = c.body;
    if (!body) return;
    const S = this.st(c.key);
    const y0 = c.site.y;
    for (let p = 0; p < 3; p++) {
      const old = c.pileCols[p];
      if (old) ctx.physics.removeCollider(old);
      c.pileCols[p] = null;
      const n = PILE_COUNT - S.released[p];
      if (n <= 0) continue;
      const topY = LAYOUT[(n - 1) * 2] + LOG.radius;
      const zc = CAMP.piles[p];
      const gy = this.ground(c, 0, zc);
      const d = RAPIER.ColliderDesc.cuboid(LOG.length / 2, topY / 2 + 0.3, 3.9).setTranslation(0, gy + topY / 2 - 0.3 - y0, zc).setFriction(0.7).setCollisionGroups(groups(G.WORLD, G.ALL));
      const col = ctx.physics.world.createCollider(d, body);
      ctx.physics.tag(col, { kind: 'staticProp', material: 'wood' });
      c.pileCols[p] = col;
    }
  }

  private removeBodies(c: Camp): void {
    if (c.body) this.ctx.physics.removeBody(c.body);
    c.body = null;
    c.pileCols = [null, null, null];
    for (const h of [c.dmg, c.craneDmg, ...c.shedDmg]) if (h) this.pendingUnreg.push(h);
    c.dmg = null;
    c.craneDmg = null;
    c.shedDmg = [null, null];
  }

  /** D01 targets: the piles + skidway (a hit releases the logs), the sheds, the crane. */
  private register(c: Camp): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const off = this.ctx.origin.offset;
    const local = (lx: number, ly: number, lz: number) => {
      campToWorld(c.site, lx, lz, _xz);
      return new THREE.Vector3(_xz[0] - off.x, ly, _xz[1] - off.z);
    };
    const key = c.key;
    c.dmg = dmg.register({
      kind: 'structure',
      material: 'wood',
      center: local(0, c.site.y + 2, 18),
      half: new THREE.Vector3(8, 6, 30),
      yaw: c.site.yaw,
      hp: Math.max(1, CFG.camp.pileHp),
      noTarget: false,
      onHit: (_h: DestructibleHandle, hit: DamageHit) => {
        if (hit.input.source === 'forest.logs') return; // our own rolling logs don't re-trigger the piles
        if (hit.amount >= 0.25 * CFG.camp.pileHp || hit.input.kind === 'explosion' || hit.input.kind === 'beam') this.queueRelease(key);
      },
      onDestroyed: () => this.queueRelease(key),
    });
    const S = this.st(key);
    for (let i = 0; i < CAMP.sheds.length; i++) {
      if (S.sheds[i]) continue;
      const [sx, sz, syaw] = CAMP.sheds[i];
      c.shedDmg[i] = dmg.register({
        kind: 'building',
        material: 'wood',
        center: local(sx, this.ground(c, sx, sz) + 2, sz),
        half: new THREE.Vector3(5, 2.4, 3),
        yaw: c.site.yaw + syaw,
        hp: 140,
        onHit: () => {},
        onDestroyed: (_h, hit) => this.queueBreak(key, i, hit),
      });
    }
    if (!S.crane) {
      const [cx, cz] = CAMP.crane;
      c.craneDmg = dmg.register({
        kind: 'structure',
        material: 'metal',
        center: local(cx, this.ground(c, cx, cz) + 8, cz),
        half: new THREE.Vector3(2, 9, 2),
        yaw: c.site.yaw,
        hp: 220,
        onHit: () => {},
        onDestroyed: (_h, hit) => this.queueBreak(key, 9, hit),
      });
    }
  }

  // D01 callbacks only queue: the work (bodies, meshes, D01 unregister) runs in update
  private releases: string[] = [];
  private breaks: { key: string; what: number; dx: number; dz: number }[] = [];
  private queueRelease(key: string): void {
    if (!this.releases.includes(key)) this.releases.push(key);
  }
  private queueBreak(key: string, what: number, hit: DamageHit | null): void {
    this.breaks.push({ key, what, dx: hit?.dir.x ?? 0, dz: hit?.dir.z ?? 0 });
  }

  /** After update: queued releases and collapses (outside the D01 callbacks). */
  flush(): void {
    while (this.releases.length) this.release(this.releases.pop()!);
    while (this.breaks.length) {
      const b = this.breaks.pop()!;
      const c = this.camps.get(b.key);
      if (!c) continue;
      const S = this.st(b.key);
      if (b.what === 9) {
        if (S.crane) continue;
        S.crane = true;
        this.stats.cranes++;
        this.craneFall(c, b.dx, b.dz);
      } else {
        if (S.sheds[b.what]) continue;
        S.sheds[b.what] = true;
        this.stats.sheds++;
        this.shedFall(c, b.what);
      }
      this.buildMesh(c);
      if (c.body) {
        this.removeBodies(c);
        this.addBodies(c);
      }
    }
  }

  private shedFall(c: Camp, i: number): void {
    const dmg = this.ctx.damage;
    const off = this.ctx.origin.offset;
    const [sx, sz] = CAMP.sheds[i];
    campToWorld(c.site, sx, sz, _xz);
    const gy = this.ground(c, sx, sz);
    _p.set(_xz[0] - off.x, gy + 1.5, _xz[1] - off.z);
    this.ctx.fx.dust(_p, 2.6, 0x9b8466);
    if (!dmg) return;
    dmg.debris.burst(_p, { count: 18, size: 0.9, look: 'wood', color: WOOD, velocity: _v.set(0, 5, 0), speed: 8 });
    dmg.debris.burst(_h.copy(_p).setY(gy + 3.6), { count: 6, size: 1.4, look: 'metal', color: ROOF, velocity: _v.set(0, 7, 0), speed: 6 });
    dmg.rubble.addPile({ center: _p.setY(gy), halfX: 5, halfZ: 3, height: 1.4, yaw: c.site.yaw + CAMP.sheds[i][2], look: 'wood', color: WOOD, smoke: 0.4 });
  }

  private craneFall(c: Camp, dx: number, dz: number): void {
    const dmg = this.ctx.damage;
    const off = this.ctx.origin.offset;
    const [cx, cz] = CAMP.crane;
    campToWorld(c.site, cx, cz, _xz);
    const gy = this.ground(c, cx, cz);
    let l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1e-3) {
      const a = Math.random() * Math.PI * 2;
      dx = Math.cos(a);
      dz = Math.sin(a);
      l = 1;
    }
    dx /= l;
    dz /= l;
    _p.set(_xz[0] - off.x, gy + 9, _xz[1] - off.z);
    this.ctx.fx.sparks(_p, UP, 1.4);
    this.ctx.fx.dust(_h.copy(_p).setY(gy + 1), 2.2, 0x9a8466);
    if (!dmg) return;
    // the mast topples away from the hit, the boom swings off it
    _e.set(0, Math.atan2(dx, dz), 0);
    _q.setFromEuler(_e);
    _v.set(dx * 3, 1, dz * 3);
    _w.set(dz * 1.1, 0, -dx * 1.1);
    dmg.debris.spawn({ position: _p, quaternion: _q, half: _h.set(0.45, 8.5, 0.45), shape: 'box', look: 'metal', color: YELLOW, velocity: _v, angular: _w, life: 30 });
    _v.set(dx * 5, 4, dz * 5);
    _w.set(Math.random() - 0.5, 1.5, Math.random() - 0.5);
    dmg.debris.spawn({ position: _p.setY(gy + 15), quaternion: _q, half: _h.set(0.35, 0.35, 6), shape: 'box', look: 'metal', color: YELLOW, velocity: _v, angular: _w, life: 30 });
    dmg.debris.burst(_p.setY(gy + 2), { count: 10, size: 0.7, look: 'metal', color: STEEL, velocity: _v.set(0, 4, 0), speed: 7 });
  }

  /** The skidway's foot (ABSOLUTE x/z, deck y) and the downhill heading (deg, 0 = north) of a camp site. */
  footOf(s: CampSite): { x: number; y: number; z: number; heading: number } {
    const L = CAMP.chuteZ0 + FOREST_SITES.camp.chuteLen;
    campToWorld(s, 0, L, _xz);
    const h = sampleTerrain(_xz[0], _xz[1], INFO);
    const heading = (((Math.atan2(Math.sin(s.yaw), -Math.cos(s.yaw)) * 180) / Math.PI) + 360) % 360;
    return { x: _xz[0], y: h, z: _xz[1], heading };
  }

  /** World restore: full piles, sheds and cranes back on every camp (loaded ones rebuilt now). */
  restore(): void {
    this.state.clear();
    for (const c of this.camps.values()) {
      this.buildMesh(c);
      this.setPiles(c);
      if (c.body) {
        this.removeBodies(c);
        this.addBodies(c);
      }
    }
  }

  /** Released / built state for `forest` and gca.json. */
  summary(): { camps: number; released: number } {
    let released = 0;
    for (const s of this.state.values()) released += s.released[0] + s.released[1] + s.released[2];
    return { camps: this.camps.size, released };
  }

  dispose(): void {
    for (const c of [...this.camps.values()]) this.unload(c);
    while (this.pendingUnreg.length) this.pendingUnreg.pop()!.unregister();
    this.state.clear();
  }
}

/** The world seed (sites are deterministic from it). */
function seedOf(): number {
  return CONFIG.game.seed;
}
