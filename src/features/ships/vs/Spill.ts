import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { len2 } from '../../../core/math';
import { setUpdateRange } from '../../../core/nogc';
import { G, groups, RAPIER } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import { newWaterInfo, type WaterInfo } from '../../../terrain/gen/water';
import { applyBuoyancy } from '../../water/buoyancy';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { ShipRec, ShipsSystem } from '../Ships';
import type { ShipRail } from '../ShipRail';
import '../sink/events';
import { Ducks } from './Ducks';

/** The hold boxes (template `CargoSlot` hx / hy / hz): a 40 ft box, 2.4 × 2.58 × 12.16 m. */
const HX = 1.2;
const HY = 1.29;
const HZ = 6.08;
const VOL = 8 * HX * HY * HZ;
/** physical boxes (Rapier bodies; quality caps the live ones) and ballistic overflow boxes (no body) */
const POOL = 60;
const FALL = 72;
const CAP = POOL + FALL;
const DEG = 180 / Math.PI;

/** buoyancy sample points (LOCAL to the box, at mid-height: applyBuoyancy spans ± 1.3 m around each) */
const PTS = [new THREE.Vector3(HX * 0.6, 0, HZ * 0.7), new THREE.Vector3(-HX * 0.6, 0, HZ * 0.7), new THREE.Vector3(HX * 0.6, 0, -HZ * 0.7), new THREE.Vector3(-HX * 0.6, 0, -HZ * 0.7)];
const BOPTS = { float: 1, drag: 0.9, angDrag: 1.1, density: 1025, info: undefined as WaterInfo | undefined };

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
/** the extra push of a box going over (callers fill it; `launch` never writes it) */
const _k = new THREE.Vector3();
const _s = new THREE.Vector3(HX, HY, HZ);
const _rv = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _wv = { x: 0, z: 0 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/** Why a box left: torn off at a break, slid off a heeling deck, floated off a deck going under, a command. */
export type SpillKind = 'split' | 'list' | 'float' | 'cmd';

interface Loose {
  /** 0 free slot · 1 a pool body · 2 falling / floating without a body */
  mode: 0 | 1 | 2;
  body: RAPIER_T.RigidBody | null;
  col: RAPIER_T.Collider | null;
  /** LOCAL pose (interpolation: prev → cur) */
  readonly p: THREE.Vector3;
  readonly pp: THREE.Vector3;
  readonly q: THREE.Quaternion;
  readonly pq: THREE.Quaternion;
  /** ballistic velocity / spin (mode 2) */
  readonly v: THREE.Vector3;
  readonly w: THREE.Vector3;
  /** still-water level (LOCAL y), age, when it has leaked enough to go under, how long it floats (mode 2) */
  lvl: number;
  t: number;
  sinkAt: number;
  /** seconds left without colliding with WORLD (it starts inside the ship's stack collider) */
  ghost: number;
  /** the hull it came from (the ghost check) */
  src: ShipRec | null;
  wet: boolean;
  /** cached water lookup (refreshed every ~0.5 s) */
  readonly info: WaterInfo;
  infoT: number;
  massT: number;
  /** full of rubber ducks: it bursts when it hits the sea (SH05 Ducks) */
  duck: boolean;
}

function newLoose(): Loose {
  return {
    mode: 0, body: null, col: null, p: new THREE.Vector3(), pp: new THREE.Vector3(), q: new THREE.Quaternion(), pq: new THREE.Quaternion(),
    v: new THREE.Vector3(), w: new THREE.Vector3(), lvl: 0, t: 0, sinkAt: 60, ghost: 0, src: null, wet: false, info: newWaterInfo(), infoT: 0, massT: 10,
    duck: false,
  };
}

/**
 * SH03-b / SH05 slice C · loose containers. A container hold torn open by a break, a deck heeling past 20°, or a deck
 * going under sends its boxes over the side. Each box hides in its hold's InstancedMesh (`visual.dropBox`) and
 * reappears here, in ONE InstancedMesh on the factory's container geometry + material (the hold boxes' program: no new
 * shader): up to 60 / 30 / 16 (high / medium / phone) as pooled Rapier boxes (4–28 t in 75 m³: they float high on four
 * buoyancy points — O01's applyBuoyancy, waves included — drift with the wind, leak and sink after 30–300 s; SH03's
 * whirlpools pull them like every floating body), the rest as ballistic boxes that tumble, splash, bob a few seconds and
 * go under. A body starts inside the ship's stack collider: it ignores WORLD until it is clear of its hull.
 */
export class Spill {
  readonly stats = { spilled: 0, physical: 0, ballistic: 0, splashed: 0, sunk: 0 };
  /** SH05: the rubber-duck containers */
  readonly ducks: Ducks;
  private readonly phys: Loose[] = [];
  private readonly fall: Loose[] = [];
  private mesh: THREE.InstancedMesh | null = null;
  private gGhost = 0;
  private gFull = 0;
  /** world gravity → real gravity for the bodies */
  private gs = 1;
  private tick = 0;
  private splashT = 0;
  private colorDirty = false;
  private perf = -1;
  private scanT = 0;
  /** boxes owed by a heeling deck, per hull (fractional accumulation) */
  private readonly owed = new Map<string, number>();

  constructor(private ctx: GameContext, private sys: ShipsSystem) {
    this.ducks = new Ducks(ctx);
  }

  init(geo: THREE.BufferGeometry, mat: THREE.Material): void {
    const ctx = this.ctx;
    this.perf = ctx.perf.id('ships.spill');
    try {
      this.ducks.init();
    } catch (err) {
      console.warn('[ships] ducks init failed', err);
    }
    const mesh = new THREE.InstancedMesh(geo, mat, CAP);
    mesh.name = 'ships.looseBoxes';
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.userData.noOriginShift = true; // matrices come from LOCAL poses every frame
    mesh.userData.owner = 'ships';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3).fill(0.6), 3);
    for (let i = 0; i < CAP; i++) mesh.setMatrixAt(i, ZERO);
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.gGhost = groups(G.DEBRIS, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
    this.gFull = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
    const w = ctx.physics.world;
    const gy = Math.abs(w.gravity.y) || 9.81;
    this.gs = SHIPS_CFG.gravity / gy;
    for (let i = 0; i < POOL; i++) {
      const L = newLoose();
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(0, -7000 - i * 12, 0).setGravityScale(this.gs).setLinearDamping(0.02).setAngularDamping(0.05).setCanSleep(true).setEnabled(false),
      );
      const col = w.createCollider(RAPIER.ColliderDesc.cuboid(HX, HY, HZ).setMass(12000).setFriction(0.55).setRestitution(0.08).setCollisionGroups(this.gGhost), body);
      ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
      L.body = body;
      L.col = col;
      this.phys.push(L);
    }
    for (let i = 0; i < FALL; i++) this.fall.push(newLoose());
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    for (const L of this.phys) {
      if (L.body) {
        try {
          w.removeRigidBody(L.body);
        } catch {
          /* gone */
        }
      }
      L.body = null;
      L.col = null;
      L.mode = 0;
    }
    for (const L of this.fall) L.mode = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.mesh = null;
    this.ducks.dispose();
  }

  /** Physical boxes allowed by quality (phones / low 16, medium 30, high 60). */
  private limit(): number {
    const q = this.ctx.quality;
    if (q.isMobile || q.level === 'low') return 16;
    return q.level === 'medium' ? 30 : POOL;
  }

  /** Boxes floating now (bodies + ballistic ones still up). */
  get floating(): number {
    let n = 0;
    for (const L of this.phys) if (L.mode === 1) n++;
    for (const L of this.fall) if (L.mode === 2) n++;
    return n;
  }

  // ─────────────────────────────── spilling ───────────────────────────────

  /**
   * A break at root z `zCut` (Ships.split → SinkSystem.onSplit): the bay either side of the tear empties into the gap,
   * top tiers first (each piece's own visual shows its holds).
   */
  onSplit(a: ShipRec, b: ShipRec, zCut: number): void {
    if (!this.mesh) return;
    const phone = this.ctx.quality.isMobile;
    const per = phone ? SHIPS_CFG.spillSplitPhone : SHIPS_CFG.spillSplit;
    let n = 0;
    for (const r of [a, b]) n += this.tear(r, zCut, per);
    if (n > 0) this.announce(a, n);
  }

  private tear(r: ShipRec, zCut: number, max: number): number {
    const rail = r.rail;
    if (!rail || !rail.visual.holds.length) return 0;
    const vis = rail.visual;
    const tpl = rail.tpl;
    const reach = SHIPS_CFG.spillReach;
    // candidates: aboard boxes of this piece's holds within reach of the cut, top tiers and nearest the tear first
    const cand: number[] = [];
    const score: number[] = [];
    for (let h = 0; h < vis.holds.length; h++) {
      const hold = vis.holds[h];
      if (!rail.partIdx.includes(hold.part)) continue;
      const t = tpl.cargo[h];
      if (!t) continue;
      for (let i = 0; i < hold.mesh.count; i++) {
        const dz = Math.abs(t.matrices[i * 16 + 14] - zCut);
        if (dz > reach || !vis.hasBox(h, i)) continue;
        cand.push(h * 100000 + i);
        score.push(t.tiers[i] * 10 - dz + Math.random() * 3);
      }
    }
    if (!cand.length) return 0;
    const order = cand.map((_, k) => k).sort((x, y) => score[y] - score[x]);
    let n = 0;
    for (let k = 0; k < order.length && n < max; k++) {
      const id = cand[order[k]];
      const h = Math.floor(id / 100000);
      const i = id - h * 100000;
      const t = tpl.cargo[h];
      const bz = t.matrices[i * 16 + 14];
      const bx = t.matrices[i * 16 + 12];
      // into the gap (toward the cut), outward a little, up off the stack, tumbling
      const toward = Math.sign(zCut - bz) || 1;
      _k.set((bx >= 0 ? 1 : -1) * (0.5 + Math.random() * 2.5), 1 + Math.random() * 2.5, toward * (2 + Math.random() * 3));
      if (this.launch(r, h, i, 'split', _k)) n++;
    }
    return n;
  }

  /** `ship spill [n]` / the god menu: n boxes off the nearest stacks over the low side (or to port). */
  spillN(r: ShipRec, n: number): number {
    const rail = r.rail;
    if (!rail || !rail.visual.holds.length) return 0;
    const f = rail.float;
    const side = f && Math.abs(f.roll) > 0.02 ? (f.roll > 0 ? -1 : 1) : 1;
    const got = this.pickLow(r, rail, side, 0, Math.min(40, Math.max(1, n)), 'cmd');
    if (got > 0) this.announce(r, got);
    return got;
  }

  /**
   * SH05: an impact / blast at root-space point `at`: up to n boxes within `reach` m (top tiers and nearest first) are
   * thrown off, outward from the hit (3–10 m/s, the closer the harder) with a hop. Returns how many went.
   */
  spillNear(r: ShipRec, at: THREE.Vector3, reach: number, n: number): number {
    const rail = r.rail;
    if (!rail || !rail.visual.holds.length) return 0;
    const vis = rail.visual;
    const tpl = rail.tpl;
    const R2 = reach * reach;
    const best: number[] = [];
    const bestS: number[] = [];
    n = Math.min(40, Math.max(1, n));
    for (let h = 0; h < vis.holds.length; h++) {
      const hold = vis.holds[h];
      if (!rail.partIdx.includes(hold.part)) continue;
      const t = tpl.cargo[h];
      if (!t) continue;
      for (let i = hold.mesh.count - 1; i >= 0; i--) {
        if (!vis.hasBox(h, i)) continue;
        const dx = t.matrices[i * 16 + 12] - at.x;
        const dy = t.matrices[i * 16 + 13] - at.y;
        const dz = t.matrices[i * 16 + 14] - at.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > R2) continue;
        const s = t.tiers[i] * 4 - Math.sqrt(d2) / reach * 6 + Math.random();
        if (best.length < n) {
          best.push(h * 100000 + i);
          bestS.push(s);
        } else {
          let lo = 0;
          for (let k = 1; k < bestS.length; k++) if (bestS[k] < bestS[lo]) lo = k;
          if (s > bestS[lo]) {
            best[lo] = h * 100000 + i;
            bestS[lo] = s;
          }
        }
      }
    }
    let got = 0;
    for (const id of best) {
      const h = Math.floor(id / 100000);
      const i = id - h * 100000;
      const t = tpl.cargo[h];
      const dx = t.matrices[i * 16 + 12] - at.x;
      const dz = t.matrices[i * 16 + 14] - at.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      const k = 3 + 7 * Math.max(0, 1 - d / reach);
      if (d > 0.5) _k.set((dx / d) * k, 1 + Math.random() * 3, (dz / d) * k * 0.6);
      else _k.set((Math.random() - 0.5) * k, 2 + Math.random() * 3, (Math.random() - 0.5) * k);
      if (this.launch(r, h, i, 'cmd', _k)) got++;
    }
    if (got > 0) this.announce(r, got);
    return got;
  }

  /** The top-tier boxes nearest the low side / end go (heel, trim); returns how many left. */
  private pickLow(r: ShipRec, rail: ShipRail, side: number, end: number, n: number, kind: SpillKind): number {
    const vis = rail.visual;
    const tpl = rail.tpl;
    const spec = SHIP_SPECS[r.type];
    const best: number[] = [];
    const bestS: number[] = [];
    for (let h = 0; h < vis.holds.length; h++) {
      const hold = vis.holds[h];
      if (!rail.partIdx.includes(hold.part)) continue;
      const t = tpl.cargo[h];
      if (!t) continue;
      for (let i = hold.mesh.count - 1; i >= 0; i--) {
        if (!vis.hasBox(h, i)) continue;
        const x = t.matrices[i * 16 + 12];
        const z = t.matrices[i * 16 + 14];
        // the top tiers go first (a box under others stays), the low side / end before the high one
        const s = t.tiers[i] * 6 + (side * x) / (spec.B * 0.5) * 3 + (end * z) / (spec.L * 0.5) * 3 + Math.random() * 0.8;
        if (best.length < n) {
          best.push(h * 100000 + i);
          bestS.push(s);
        } else {
          let lo = 0;
          for (let k = 1; k < bestS.length; k++) if (bestS[k] < bestS[lo]) lo = k;
          if (s > bestS[lo]) {
            best[lo] = h * 100000 + i;
            bestS[lo] = s;
          }
        }
      }
    }
    let got = 0;
    for (const id of best) {
      const h = Math.floor(id / 100000);
      const i = id - h * 100000;
      // sliding off: outward over the low side (or along the low end), a hop, rolling about the long axis
      if (end !== 0 && side === 0) _k.set((Math.random() - 0.5) * 2, 0.5 + Math.random(), end * (1.5 + Math.random() * 2));
      else _k.set(side * (1.5 + Math.random() * 2.5), 0.4 + Math.random() * 1.2, (Math.random() - 0.5) * 1.5);
      if (this.launch(r, h, i, kind, _k)) got++;
    }
    return got;
  }

  /**
   * Called by SinkSystem for container hulls in free mode (4 Hz scan): past spillListDeg of heel / trim the top boxes on
   * the low side slide off (more the steeper), and boxes on a deck that is going under float off.
   */
  scan(r: ShipRec, dt: number): void {
    const rail = r.rail;
    const f = rail?.float;
    if (!rail || !f || !this.mesh || !rail.visual.holds.length) return;
    const C = SHIPS_CFG;
    const list = f.roll * DEG;
    const trim = -f.pitch * DEG;
    const ang = Math.max(Math.abs(list), Math.abs(trim));
    let got = 0;
    if (ang > C.spillListDeg) {
      const rate = C.spillRate * Math.min(2.5, (ang - C.spillListDeg) / 15 + 0.3);
      const owed = (this.owed.get(r.id) ?? 0) + rate * dt;
      const n = Math.floor(owed);
      this.owed.set(r.id, owed - n);
      if (n > 0) {
        // the low side: roll > 0 = heeled to starboard (−X) — see ShipFloat.roll; the low end: trim > 0 = bow down (+Z)
        const side = Math.abs(list) >= Math.abs(trim) ? (list > 0 ? -1 : 1) : 0;
        const end = Math.abs(trim) > Math.abs(list) ? (trim > 0 ? 1 : -1) : 0;
        got += this.pickLow(r, rail, side, end, Math.min(6, n), 'list');
      }
    }
    // a deck going under: its boxes float off (a few per scan, the deepest first)
    got += this.floatOff(r, rail, 4);
    if (got > 0) this.announce(r, got);
  }

  private floatOff(r: ShipRec, rail: ShipRail, max: number): number {
    const vis = rail.visual;
    const tpl = rail.tpl;
    const env = this.ctx.env;
    let got = 0;
    for (let h = 0; h < vis.holds.length && got < max; h++) {
      const hold = vis.holds[h];
      if (!rail.partIdx.includes(hold.part)) continue;
      const t = tpl.cargo[h];
      if (!t || !hold.mesh.count) continue;
      // a few random boxes of this hold per scan (cheap), lowest tier first wins when under
      for (let k = 0; k < 6 && got < max; k++) {
        const i = (Math.random() * hold.mesh.count) | 0;
        if (!vis.hasBox(h, i)) continue;
        rail.toWorld(_p.set(t.matrices[i * 16 + 12], t.matrices[i * 16 + 13], t.matrices[i * 16 + 14]), _w);
        const surf = r.level + (env.waveHeightAt?.(_w.x, _w.z, r.level) ?? 0);
        if (_w.y - HY * 0.5 > surf) continue;
        _k.set((Math.random() - 0.5) * 1.2, 0.6 + Math.random() * 0.8, (Math.random() - 0.5) * 1.2);
        if (this.launch(r, h, i, 'float', _k)) got++;
      }
    }
    return got;
  }

  private announce(r: ShipRec, n: number): void {
    const rail = r.rail;
    if (rail) rail.toWorld(_p.set(0, rail.tpl.deckY, 0), _w);
    else _w.set(0, r.level, 0);
    this.ctx.events.emit('containerSpill', { shipId: r.id, position: _w, count: n, floating: this.floating });
  }

  /**
   * Box i of hold h of `r` goes over the side with an extra velocity `kick` (ship frame: x port, y up, z bow) on top of
   * the hull's own motion at that point. A pool body near the camera, else a ballistic box, else just a splash.
   * `duck` = it is full of rubber ducks (else 1 in 1 / duckChance is).
   */
  launch(r: ShipRec, h: number, i: number, kind: SpillKind, kick: THREE.Vector3, duck = false): boolean {
    const rail = r.rail;
    const mesh = this.mesh;
    if (!rail || !mesh) return false;
    const vis = rail.visual;
    const t = rail.tpl.cargo[h];
    if (!t || !vis.dropBox(h, i)) return false;
    this.stats.spilled++;
    // its LOCAL pose: the hull's pose × the box's root-space place (hold boxes stand square: yaw 0)
    const o = i * 16;
    _p.set(t.matrices[o + 12], t.matrices[o + 13], t.matrices[o + 14]);
    const com = rail.float?.com;
    // the hull's velocity at the box: v + ω × r (dynamic hulls, r from the centre of mass), the rail velocity on the rails
    const body = rail.body;
    if (body && body.isDynamic()) {
      const lv = body.linvel(_rv);
      _v.set(lv.x, lv.y, lv.z);
      const av = body.angvel(_rv);
      _w.set(_p.x - (com?.x ?? 0), _p.y - (com?.y ?? 0), _p.z - (com?.z ?? 0)).applyQuaternion(rail.curQ);
      _v.x += av.y * _w.z - av.z * _w.y;
      _v.y += av.z * _w.x - av.x * _w.z;
      _v.z += av.x * _w.y - av.y * _w.x;
    } else _v.copy(rail.vel);
    _w.copy(kick).applyQuaternion(rail.curQ);
    _v.add(_w);
    rail.toWorld(_p, _w); // _w = LOCAL position now
    const pos = _w;
    const cam = this.ctx.engine.camera.position;
    const near = cam.distanceTo(pos) < SHIPS_CFG.spillBodyReach;
    let L: Loose | null = null;
    let slot = -1;
    if (near) {
      const lim = this.limit();
      let live = 0;
      for (let k = 0; k < POOL; k++) if (this.phys[k].mode === 1) live++;
      if (live < lim) {
        for (let k = 0; k < POOL; k++) {
          if (this.phys[k].mode === 0) {
            L = this.phys[k];
            slot = k;
            break;
          }
        }
      }
    }
    const massT = 4 + Math.random() * Math.random() * 24;
    if (L && L.body && L.col) {
      const b = L.body;
      L.mode = 1;
      b.setEnabled(true);
      L.col.setMass(massT * 1000);
      L.col.setCollisionGroups(this.gGhost);
      b.setTranslation(pos, true);
      _q.copy(rail.curQ);
      b.setRotation(_q, true);
      b.setLinvel(_v, true);
      // tumbling: a roll about the long axis (side falls) or a pitch (end falls) + a little yaw
      _p.set(kick.z !== 0 && Math.abs(kick.z) > Math.abs(kick.x) ? Math.sign(kick.z) * (0.6 + Math.random()) : 0, (Math.random() - 0.5) * 0.4, Math.abs(kick.x) >= Math.abs(kick.z) ? -Math.sign(kick.x) * (0.8 + Math.random() * 1.4) : 0).applyQuaternion(rail.curQ);
      b.setAngvel(_p, true);
      b.wakeUp();
      this.stats.physical++;
    } else {
      for (let k = 0; k < FALL; k++) {
        if (this.fall[k].mode === 0) {
          L = this.fall[k];
          slot = POOL + k;
          break;
        }
      }
      if (!L) {
        // beyond every slot: it just goes in with a splash (≤ 7 a second; a box already under water just goes)
        if (kind !== 'float' && this.splashT <= 0) {
          this.splashT = 0.15;
          this.splash(pos.x, r.level, pos.z, 3);
        }
        return true;
      }
      L.mode = 2;
      L.v.copy(_v);
      L.w.set((Math.random() - 0.5) * 2.2, (Math.random() - 0.5) * 0.6, (Math.random() - 0.5) * 1.4);
      this.stats.ballistic++;
    }
    L.p.copy(pos);
    L.pp.copy(pos);
    L.q.copy(rail.curQ);
    L.pq.copy(rail.curQ);
    L.lvl = r.level;
    L.t = 0;
    L.wet = false;
    L.ghost = kind === 'float' ? 0.4 : 1.1;
    L.src = r;
    L.infoT = 0;
    L.massT = massT;
    L.duck = duck || Math.random() < SHIPS_CFG.duckChance;
    L.sinkAt = L.mode === 1 ? SHIPS_CFG.boxSinkMin + Math.random() * (SHIPS_CFG.boxSinkMax - SHIPS_CFG.boxSinkMin) : 5 + Math.random() * 9;
    // its colour (the hold's box colour)
    const ic = mesh.instanceColor!;
    const ca = ic.array as Float32Array;
    ca[slot * 3] = t.colors[i * 3];
    ca[slot * 3 + 1] = t.colors[i * 3 + 1];
    ca[slot * 3 + 2] = t.colors[i * 3 + 2];
    this.colorDirty = true;
    return true;
  }

  private splash(x: number, y: number, z: number, size: number): void {
    this.stats.splashed++;
    try {
      this.ctx.fx.splash?.({ position: _p.set(x, y, z), velocity: _v.set(0, 4 + size, 0), size });
    } catch {
      /* fx gone */
    }
  }

  // ─────────────────────────────── simulation ───────────────────────────────

  /** Fixed step: buoyancy (four points, waves), wind leeway, the ghost → solid switch. */
  fixedUpdate(dt: number): void {
    if (!this.mesh) return;
    const ctx = this.ctx;
    const wind = ctx.env.wind;
    const cam = ctx.engine.camera.position;
    this.tick = (this.tick + 1) & 0xffff;
    for (let k = 0; k < POOL; k++) {
      const L = this.phys[k];
      if (L.mode !== 1 || !L.body) continue;
      const b = L.body;
      L.t += dt;
      const t = b.translation(_rv);
      // ghost: no WORLD contacts until it is clear of its hull (it was inside the stack collider)
      if (L.ghost > 0) {
        L.ghost -= dt;
        if (L.ghost <= 0) {
          if (L.t < 6 && this.inside(L.src, t)) L.ghost = 0.5;
          else L.col?.setCollisionGroups(this.gFull);
        }
      }
      // leaking: full buoyancy until 20 s before it goes, then down to a sliver (it sinks slowly)
      const leak = L.t < L.sinkAt - 20 ? 1 : Math.max(0.12, 1 - (L.t - (L.sinkAt - 20)) / 20);
      L.infoT -= dt;
      if (L.infoT <= 0) {
        L.infoT = 0.5;
        ctx.terrain?.waterInfo?.(t.x, t.z, L.info);
      }
      // far boxes: every other step (twice the dt)
      const far = (t.x - cam.x) * (t.x - cam.x) + (t.z - cam.z) * (t.z - cam.z) > 400 * 400;
      if (far && ((k + this.tick) & 1) === 1) continue;
      const step = far ? dt * 2 : dt;
      BOPTS.float = leak;
      BOPTS.info = L.info.kind === 'none' ? undefined : L.info;
      const res = applyBuoyancy(b, PTS, VOL, step, BOPTS);
      BOPTS.info = undefined;
      if (res.submerged > 0.02) {
        if (!L.wet && L.duck) {
          // a duck container bursts open as it hits the sea
          _p.set(t.x, t.y, t.z);
          const lv = b.linvel(_rv);
          _v.set(lv.x, lv.y, lv.z);
          this.ducks.burst(_p, Number.isFinite(res.level) ? res.level : L.lvl, _v);
          this.free(L, k);
          continue;
        }
        L.wet = true;
        // wind leeway: a box drifts at ~3 % of the wind, plus the whirlpools' current is applied by Whirlpool itself
        if (wind) {
          const lv = b.linvel(_rv);
          const m = b.mass();
          const k2 = 1 - Math.exp(-0.25 * step * res.submerged);
          _imp.x = (wind.x * SHIPS_CFG.boxLeeway - lv.x) * k2 * m * 0.5;
          _imp.y = 0;
          _imp.z = (wind.z * SHIPS_CFG.boxLeeway - lv.z) * k2 * m * 0.5;
          b.applyImpulse(_imp, true);
        }
      }
    }
  }

  /** Is a LOCAL point inside the hull it came from (its box + the stacks over it)? */
  private inside(r: ShipRec | null, t: { x: number; y: number; z: number }): boolean {
    const rail = r?.rail;
    if (!r || r.dead || !rail) return false;
    const spec = SHIP_SPECS[r.type];
    rail.frame(_p.set(t.x, t.y, t.z), _w);
    const tpl = rail.tpl;
    const z0 = rail.piece ? Math.max(tpl.sternZ, rail.piece.z0) : tpl.sternZ;
    const z1 = rail.piece ? Math.min(tpl.bowZ, rail.piece.z1) : tpl.bowZ;
    return Math.abs(_w.x) < spec.B * 0.5 + HX && _w.y < tpl.deckY + 18 && _w.y > tpl.deckY - spec.T * 2 - 6 && _w.z > z0 - HZ && _w.z < z1 + HZ;
  }

  /** After the physics step: interpolation samples of the bodies. */
  postStep(): void {
    for (let k = 0; k < POOL; k++) {
      const L = this.phys[k];
      if (L.mode !== 1 || !L.body) continue;
      L.pp.copy(L.p);
      L.pq.copy(L.q);
      const t = L.body.translation(_rv);
      const r = L.body.rotation(_rr);
      L.p.set(t.x, t.y, t.z);
      L.q.set(r.x, r.y, r.z, r.w);
    }
  }

  /** Per frame (game dt): ballistic boxes, lifetimes, the continuous spill scan, the instances. */
  update(dt: number, alpha: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const ctx = this.ctx;
    ctx.perf.begin(this.perf);
    if (this.splashT > 0) this.splashT -= dt;
    // the scan: container hulls heeling / going under (4 Hz)
    this.scanT -= dt;
    if (this.scanT <= 0) {
      const step = 0.25 - this.scanT;
      this.scanT = 0.25;
      for (const r of this.sys.recs) {
        if (r.dead || r.type !== 'container' || !r.rail || r.rail.mode !== 'free') continue;
        this.scan(r, step);
      }
    }
    const cam = ctx.engine.camera.position;
    const env = ctx.env;
    let hi = 0;
    const arr = mesh.instanceMatrix.array as Float32Array;
    for (let k = 0; k < POOL; k++) {
      const L = this.phys[k];
      if (L.mode !== 1) continue;
      // under for good / long gone / far away → back to the pool
      const deep = L.p.y < L.lvl - 8 - HY;
      if (deep || L.t > L.sinkAt + 60 || len2(L.p.x - cam.x, L.p.z - cam.z) > SHIPS_CFG.spillBodyReach * 2.2 || !L.body) {
        if (deep) this.stats.sunk++;
        this.free(L, k);
        continue;
      }
      _p.lerpVectors(L.pp, L.p, alpha);
      _q.slerpQuaternions(L.pq, L.q, alpha);
      _m.compose(_p, _q, _s);
      _m.toArray(arr, k * 16);
      hi = k + 1;
    }
    for (let k = 0; k < FALL; k++) {
      const L = this.fall[k];
      if (L.mode !== 2) continue;
      if (!this.stepFall(L, dt, env)) {
        this.free(L, POOL + k);
        continue;
      }
      _m.compose(L.p, L.q, _s);
      _m.toArray(arr, (POOL + k) * 16);
      hi = POOL + k + 1;
    }
    mesh.count = hi;
    mesh.visible = hi > 0;
    if (hi > 0) setUpdateRange(mesh.instanceMatrix, hi * 16);
    if (this.colorDirty && mesh.instanceColor) {
      this.colorDirty = false;
      setUpdateRange(mesh.instanceColor, CAP * 3);
    }
    // the ducks part around the boat you drive
    const pr = this.sys.player.rec;
    const prail = pr?.rail;
    if (pr && prail) this.ducks.push.set(prail.curP.x, prail.curP.z, Math.min(60, Math.max(3, SHIP_SPECS[pr.type].L * 0.45)), 1);
    else this.ducks.push.w = 0;
    this.ducks.update(dt);
    ctx.perf.end(this.perf);
  }

  /**
   * `ship ducks`: the top box of the nearest box ship is a duck container and goes over the side (it bursts when it
   * hits the sea); no box ship (or no boxes) → a duck container bursts on the water `ahead` m in front of the camera.
   */
  forceDuck(r: ShipRec | null, ahead = 45): string {
    const rail = r?.rail;
    if (r && rail && rail.visual.holds.length) {
      const vis = rail.visual;
      const tpl = rail.tpl;
      let bh = -1;
      let bi = -1;
      let bt = -1;
      for (let h = 0; h < vis.holds.length; h++) {
        const hold = vis.holds[h];
        if (!rail.partIdx.includes(hold.part)) continue;
        const t = tpl.cargo[h];
        if (!t) continue;
        for (let i = hold.mesh.count - 1; i >= 0; i--) {
          if (t.tiers[i] <= bt || !vis.hasBox(h, i)) continue;
          bt = t.tiers[i];
          bh = h;
          bi = i;
        }
      }
      if (bh >= 0) {
        const x = tpl.cargo[bh].matrices[bi * 16 + 12];
        _k.set((x >= 0 ? 1 : -1) * 3, 2.5, 0);
        if (this.launch(r, bh, bi, 'cmd', _k, true)) {
          this.announce(r, 1);
          return `🦆 #${r.id}: a duck container goes over the side…`;
        }
      }
    }
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_w);
    _w.y = 0;
    if (_w.lengthSq() < 1e-6) _w.set(0, 0, -1);
    _w.normalize();
    _p.copy(cam.position).addScaledVector(_w, ahead);
    const info = this.ctx.terrain?.waterInfo?.(_p.x, _p.z);
    if (!info || info.kind === 'none' || !Number.isFinite(info.level)) return 'error: no water ahead (look at the sea, or stand near a container ship)';
    _p.y = info.level;
    this.ducks.burst(_p, info.level, null);
    return `🦆 ${this.ducks.alive} rubber ducks on the water ${Math.round(ahead)} m ahead`;
  }

  /** A ballistic box: tumbles down, splashes, bobs, settles level, then goes under. false = done. */
  private stepFall(L: Loose, dt: number, env: GameContext['env']): boolean {
    L.t += dt;
    const g = SHIPS_CFG.gravity;
    const surf = L.lvl + (env.waveHeightAt?.(L.p.x, L.p.z, L.lvl) ?? 0);
    if (!L.wet) {
      L.v.y -= g * dt;
      L.p.addScaledVector(L.v, dt);
      // spin (world ω): q ← q + ½ ω q dt
      const wl = L.w.length();
      if (wl > 1e-4) {
        _q2.setFromAxisAngle(_w.copy(L.w).multiplyScalar(1 / wl), wl * dt);
        L.q.premultiply(_q2);
      }
      if (L.p.y - HY < surf) {
        if (L.duck) {
          // a duck container bursts open as it hits the sea
          this.ducks.burst(_p.set(L.p.x, surf, L.p.z), L.lvl, L.v);
          return false;
        }
        L.wet = true;
        const sp = Math.min(30, Math.abs(L.v.y) + 0.3 * len2(L.v.x, L.v.z));
        if (sp > 3) this.splash(L.p.x, surf, L.p.z, Math.min(6, 1.5 + sp * 0.25));
        L.v.multiplyScalar(0.25);
        L.v.y = Math.min(0, L.v.y);
        L.t = 0;
      }
      return L.p.y > L.lvl - 60;
    }
    // afloat: rides high, levels out, drifts with its momentum; sinks after sinkAt
    const sinking = L.t > L.sinkAt;
    const target = sinking ? L.lvl - 10 : surf + HY * 0.55;
    const vy = sinking ? -0.7 : Math.max(-2, Math.min(2, (target - L.p.y) * 2.5));
    L.p.y += vy * dt;
    L.v.multiplyScalar(Math.exp(-0.8 * dt));
    L.p.x += L.v.x * dt;
    L.p.z += L.v.z * dt;
    // settle flat on the water (keep its heading)
    _w.set(0, 0, 1).applyQuaternion(L.q);
    const yaw = Math.atan2(_w.x, _w.z);
    _q2.setFromAxisAngle(_v.set(0, 1, 0), yaw);
    L.q.slerp(_q2, 1 - Math.exp(-1.6 * dt));
    return L.p.y > L.lvl - 9;
  }

  private free(L: Loose, slot: number): void {
    if (L.mode === 1 && L.body) {
      const b = L.body;
      b.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.setAngvel({ x: 0, y: 0, z: 0 }, false);
      b.setTranslation({ x: 0, y: -7000 - slot * 12, z: 0 }, false);
      L.col?.setCollisionGroups(this.gGhost);
      b.setEnabled(false);
    }
    L.mode = 0;
    L.src = null;
    if (this.mesh) {
      const arr = this.mesh.instanceMatrix.array as Float32Array;
      arr.fill(0, slot * 16, slot * 16 + 16);
    }
  }

  /** R / dispose: every loose box goes. */
  clear(): void {
    for (let k = 0; k < POOL; k++) if (this.phys[k].mode !== 0) this.free(this.phys[k], k);
    for (let k = 0; k < FALL; k++) if (this.fall[k].mode !== 0) this.free(this.fall[k], POOL + k);
    this.owed.clear();
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
    this.ducks.clear();
  }

  /** Floating origin: cached LOCAL poses of the boxes (bodies are shifted by core) and the duck flotillas. */
  shift(dx: number, dz: number): void {
    for (const L of this.phys) {
      if (L.mode === 0) continue;
      L.p.x -= dx;
      L.p.z -= dz;
      L.pp.x -= dx;
      L.pp.z -= dz;
    }
    for (const L of this.fall) {
      if (L.mode === 0) continue;
      L.p.x -= dx;
      L.p.z -= dz;
    }
    this.ducks.shift(dx, dz);
  }

  info(): { floating: number; bodies: number; spilled: number; physical: number; ballistic: number; splashed: number; sunk: number; ducks: number; duckBursts: number } {
    let bodies = 0;
    for (const L of this.phys) if (L.mode === 1) bodies++;
    return { floating: this.floating, bodies, ...this.stats, ducks: this.ducks.alive, duckBursts: this.ducks.stats.bursts };
  }
}
