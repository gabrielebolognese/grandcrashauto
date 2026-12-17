import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { HandSound } from './Sound';

/** What the hand reads of a D02 lot (citydamage/lots LotRec), duck-typed: no hard import of T3's internals. */
interface LotLike {
  ax: number;
  az: number;
  y: number;
  w: number;
  d: number;
  yaw: number;
  cos: number;
  sin: number;
  top: number;
  nSlabs: number;
  slabY: ArrayLike<number>;
  ruined: boolean;
  live: LiveLike | null;
  wall: number;
}

/** What the hand drives of a D02 LiveBuilding (the same entry points D03's toppler uses). */
interface LiveLike {
  gen: number;
  toppling: boolean;
  collapsing: boolean;
  stackBoxes(k: number, max: number, out: Float64Array): number;
  startTopple(k: number, t: number): void;
  setExternalBlock(Q: THREE.Quaternion, T: THREE.Vector3): void;
  cancelTopple(): void;
  shatterTopple(dirX: number, dirZ: number, speed: number, maxPieces: number): void;
}

interface CityDamageLike {
  clock?: number;
  lotOf?(set: string, id: number): LotLike | null;
  activate(set: string, lotId: number): boolean;
  forEachSection(center: THREE.Vector3, radius: number, fn: (set: string, lotId: number, s: unknown, i: number, live: boolean) => void): void;
}

/** A crown the fist can close on (LOCAL). */
export interface CrownCand {
  set: string;
  lot: number;
  /** LOCAL roof centre (the dive target). */
  readonly top: THREE.Vector3;
  height: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const boxes = new Float64Array(4 * 6);
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _t = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 };
const _bq = { x: 0, y: 0, z: 0, w: 1 };
const _bv = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };

/** Minimum building height (m) whose crown the hand can twist off. */
const MIN_H = 28;
/** Seconds of the twist (the hand turns it, grinding, before it breaks free). */
export const TWIST_S = 0.85;

/**
 * T2-N04-b · the crown twist-off. Close the fist on the top of a D02 building: its top 15 % (whole slabs) becomes ONE
 * block driven through the same entry points D03's toppler uses (`LiveBuilding.startTopple(k)` + `setExternalBlock`),
 * carried by a proxy cuboid body (the hand's grip holds it like any body). The real facade chunks ride the proxy's pose
 * every frame; when it lands (or settles) the block shatters (`shatterTopple`: flying facade pieces, the stump counts as
 * a collapse). One crown at a time. Without D02 (no `ctx.cityDamage`) nothing is found and the grab falls back.
 */
export class CrownTwist {
  private b: LiveLike | null = null;
  private gen = -1;
  private body: RAPIER_T.RigidBody | null = null;
  /** Rest centre of the block (LOCAL) and its rest rotation. */
  private readonly c0 = new THREE.Vector3();
  private readonly q0 = new THREE.Quaternion();
  private readonly qExt = new THREE.Quaternion();
  private readonly tExt = new THREE.Vector3();
  readonly half = new THREE.Vector3();
  /** Seconds since the twist began (−1 = no crown). */
  t = -1;
  /** 1 or −1: which way the fist turns it. */
  dir = 1;
  held = false;
  private free = 0;
  private slow = 0;
  private readonly prevV = new THREE.Vector3();
  name = 'the tower';
  private popped = false;

  constructor(private readonly ctx: GameContext, private readonly sound: HandSound) {}

  private cd(): CityDamageLike | null {
    return (this.ctx.cityDamage as unknown as CityDamageLike | undefined) ?? null;
  }

  /** The fist is still turning it free. */
  get twisting(): boolean {
    return this.body !== null && this.held && !this.popped;
  }

  get active(): boolean {
    return this.body !== null;
  }

  get handle(): number {
    return this.body ? this.body.handle : -1;
  }

  get mass(): number {
    return this.body ? Math.max(1, this.body.mass()) : 1;
  }

  /** Rest centre (LOCAL, live: read only). */
  get rest(): THREE.Vector3 {
    return this.c0;
  }

  /**
   * The tallest standing D02 lot whose roof is under the palm (x, z) within r, roof within `above` m under `palmY`
   * (or anywhere when `above` is Infinity: commands). False when there is none / no D02.
   */
  find(x: number, z: number, palmY: number, r: number, above: number, out: CrownCand): boolean {
    const cd = this.cd();
    if (!cd?.lotOf || this.body) return false;
    const o = this.ctx.origin.offset;
    let best = -Infinity;
    let found = false;
    _v.set(x, palmY, z);
    cd.forEachSection(_v, r, (set, id) => {
      const lot = cd.lotOf!(set, id);
      if (!lot || lot.ruined || lot.top < MIN_H || lot.nSlabs < 4) return;
      if (lot.live && (lot.live.collapsing || lot.live.toppling)) return;
      const lx = lot.ax - o.x;
      const lz = lot.az - o.z;
      const roof = lot.y + lot.top;
      if (Number.isFinite(above) && (roof > palmY + 6 || palmY - roof > above)) return;
      // the palm over the footprint (a little slack): nearest-centre bias among equals
      const dx = x - lx;
      const dz = z - lz;
      const ux = Math.abs(dx * lot.cos - dz * lot.sin);
      const uz = Math.abs(dx * lot.sin + dz * lot.cos);
      if (Number.isFinite(above) && (ux > lot.w * 0.5 + Math.min(10, r * 0.25) || uz > lot.d * 0.5 + Math.min(10, r * 0.25))) return;
      const score = Number.isFinite(above) ? roof - (ux + uz) * 0.2 : -(dx * dx + dz * dz) + lot.top * 40;
      if (score <= best) return;
      best = score;
      found = true;
      out.set = set;
      out.lot = id;
      out.top.set(lx, roof, lz);
      out.height = lot.top;
    });
    return found;
  }

  /** Close the fist: the top 15 % of the lot becomes the held block. Returns the proxy body or null. */
  take(c: CrownCand): RAPIER_T.RigidBody | null {
    const { ctx } = this;
    const cd = this.cd();
    if (!cd?.lotOf || this.body) return null;
    if (!cd.activate(c.set, c.lot)) return null;
    const lot = cd.lotOf(c.set, c.lot);
    const b = lot?.live;
    if (!lot || !b || b.collapsing || b.toppling) return null;
    const ns = lot.nSlabs;
    const cut = lot.top * 0.85;
    let k = ns - 1;
    for (let j = 1; j < ns; j++) {
      if (lot.slabY[j] >= cut) {
        k = j;
        break;
      }
    }
    k = Math.max(1, Math.min(ns - 1, k));
    const nb = b.stackBoxes(k, 4, boxes);
    if (!nb) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < nb; i++) {
      const q = i * 6;
      x0 = Math.min(x0, boxes[q]);
      x1 = Math.max(x1, boxes[q + 1]);
      y0 = Math.min(y0, boxes[q + 2]);
      y1 = Math.max(y1, boxes[q + 3]);
      z0 = Math.min(z0, boxes[q + 4]);
      z1 = Math.max(z1, boxes[q + 5]);
    }
    if (!(x1 > x0 && y1 > y0 && z1 > z0)) return null;
    const o = ctx.origin.offset;
    const lx = (x0 + x1) / 2;
    const lz = (z0 + z1) / 2;
    const hx = (x1 - x0) / 2;
    const hy = (y1 - y0) / 2;
    const hz = (z1 - z0) / 2;
    // lot frame → LOCAL (D03 buildingTopple's mapping: world = (c lx + s lz, −s lx + c lz))
    const cxL = lot.ax - o.x;
    const czL = lot.az - o.z;
    const cs = lot.cos;
    const sn = lot.sin;
    this.c0.set(cxL + cs * lx + sn * lz, (y0 + y1) / 2, czL - sn * lx + cs * lz);
    this.q0.setFromAxisAngle(UP, lot.yaw);
    this.half.set(hx, hy, hz);
    // the proxy: one cuboid (slightly inside the facade), heavy (capped at the hand's 5000 t), CCD
    const world = ctx.physics.world;
    const vol = 8 * hx * hy * hz;
    const mass = Math.min(5e6, Math.max(2e4, vol * 160));
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(this.c0.x, this.c0.y, this.c0.z)
      .setRotation({ x: this.q0.x, y: this.q0.y, z: this.q0.z, w: this.q0.w })
      .setCcdEnabled(true)
      .setLinearDamping(0.05)
      .setAngularDamping(0.4);
    const body = world.createRigidBody(desc);
    const cdesc = RAPIER.ColliderDesc.cuboid(hx * 0.94, hy * 0.94, hz * 0.94)
      .setDensity(mass / Math.max(1, vol * 0.83))
      .setFriction(0.8)
      .setRestitution(0.05)
      // no WORLD while it is twisted free (the stump under it): the full filter once it pops
      .setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.WORLD));
    const col = world.createCollider(cdesc, body);
    ctx.physics.tag(col, { kind: 'debris', material: 'concrete' });
    ctx.physicsBudget.track(body, { owner: 'godhand', priority: Infinity });
    b.startTopple(k, typeof cd.clock === 'number' ? cd.clock : 0);
    this.b = b;
    this.gen = b.gen;
    this.body = body;
    this.t = 0;
    this.dir = Math.random() < 0.5 ? 1 : -1;
    this.held = true;
    this.free = 0;
    this.slow = 0;
    this.popped = false;
    this.prevV.set(0, 0, 0);
    this.name = lot.top >= 150 ? 'the skyscraper' : lot.top >= 70 ? 'the tower' : 'the building';
    this.cutFx(1);
    this.sound.grind(TWIST_S + 0.15);
    return body;
  }

  /** Dust + grit ring round the cut line (k = intensity). */
  private cutFx(k: number): void {
    const { ctx } = this;
    const h = this.half;
    const y = this.c0.y - h.y;
    const r = Math.max(h.x, h.z);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + 0.4;
      _v.set(this.c0.x + Math.cos(a) * r, y, this.c0.z + Math.sin(a) * r);
      ctx.fx.dust(_v, Math.min(3, 0.8 + (r / 20) * k));
    }
    _v.set(this.c0.x, y, this.c0.z);
    ctx.damage?.debris.burst(_v, { count: Math.round(8 + 10 * k), size: Math.max(0.6, r * 0.06), look: 'concrete', speed: 10 + 8 * k });
    ctx.glass?.shatterAt(_v, r * 1.6);
  }

  /** Twist step (fixed 60 Hz) while the twist runs: hold the block over its stump, turning and rising. */
  twist(dt: number): boolean {
    const b = this.body;
    if (!b || !this.alive()) return false;
    this.t += dt;
    const k = Math.min(1, this.t / TWIST_S);
    const e = k * k * (3 - 2 * k);
    // rise a little (grinding up its own threads) and turn about the vertical
    const lift = this.half.y * 0.25 * e;
    const tp = b.translation(_bt);
    const v = b.linvel(_bv);
    const w = 14;
    const m = Math.max(1, b.mass());
    _rv.x = (w * w * (this.c0.x - tp.x) - 2 * w * v.x) * m * dt;
    _rv.y = (w * w * (this.c0.y + lift - tp.y) - 2 * w * v.y) * m * dt;
    _rv.z = (w * w * (this.c0.z - tp.z) - 2 * w * v.z) * m * dt;
    b.applyImpulse(_rv, true);
    _rv.x = 0;
    _rv.y = this.dir * (0.6 + 2.4 * e);
    _rv.z = 0;
    b.setAngvel(_rv, true);
    // grit spills off the cut while it turns
    if (Math.floor((this.t - dt) / 0.2) !== Math.floor(this.t / 0.2)) {
      const h = this.half;
      const a = this.t * 7;
      _v.set(this.c0.x + Math.cos(a) * h.x, this.c0.y - h.y + lift, this.c0.z + Math.sin(a) * h.z);
      this.ctx.damage?.debris.burst(_v, { count: 3, size: Math.max(0.5, h.x * 0.05), look: 'concrete', speed: 6 });
    }
    if (k >= 1 && !this.popped) {
      this.popped = true;
      this.pop();
      return false;
    }
    return true;
  }

  /** It breaks free: crack, a burst at the cut, the full collision filter. */
  private pop(): void {
    const { ctx } = this;
    const b = this.body;
    if (b && b.numColliders()) b.collider(0).setCollisionGroups(groups(G.DEBRIS, G.ALL));
    this.cutFx(1.6);
    this.sound.crack();
    ctx.features.slowmo?.hitStop(0.1);
    ctx.events.emit('toast', { text: `👑 you twisted the top off ${this.name}`, ms: 2200 });
    ctx.events.emit('vibrate', { pattern: [40, 30, 60] });
  }

  /** Let go (a throw or a drop): watch for the landing. */
  release(): void {
    this.held = false;
    this.free = 0;
    this.slow = 0;
    if (!this.popped) this.popped = true;
    const b = this.body;
    if (b) {
      if (b.numColliders()) b.collider(0).setCollisionGroups(groups(G.DEBRIS, G.ALL));
      const v = b.linvel(_bv);
      this.prevV.set(v.x, v.y, v.z);
    }
  }

  private alive(): boolean {
    const b = this.b;
    return !!b && b.gen === this.gen && b.toppling;
  }

  /** Fixed step after release: a hard stop = the landing (shatter), settled / too long = it crumbles where it is. */
  fixed(dt: number): void {
    const body = this.body;
    if (!body) return;
    if (!this.alive()) {
      this.removeBody();
      return;
    }
    if (this.held) return;
    this.free += dt;
    const v = body.linvel(_bv);
    const pre = this.prevV.length();
    const dv = Math.sqrt((v.x - this.prevV.x) ** 2 + (v.y - this.prevV.y) ** 2 + (v.z - this.prevV.z) ** 2);
    const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    this.slow = sp < 2 ? this.slow + dt : 0;
    if ((this.free > 0.1 && dv > Math.max(8, pre * 0.3)) || this.slow > 0.5 || this.free > 14) {
      this.land(pre);
      return;
    }
    this.prevV.set(v.x, v.y, v.z);
  }

  /** The block hits: the facade shatters into flying pieces, a crush and a ring where it came down. */
  private land(speed: number): void {
    const { ctx } = this;
    const body = this.body!;
    const b = this.b!;
    const p = body.translation(_bt);
    _t.set(p.x, p.y, p.z);
    this.frame();
    let dx = this.prevV.x;
    let dz = this.prevV.z;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l > 1e-3) {
      dx /= l;
      dz /= l;
    } else {
      dx = 1;
      dz = 0;
    }
    try {
      b.shatterTopple(dx, dz, Math.min(60, 8 + speed * 0.3), ctx.quality.isMobile ? 16 : 36);
    } catch {
      b.cancelTopple();
    }
    const r = Math.max(this.half.x, this.half.z);
    const hard = Math.min(1, speed / 60);
    ctx.damage?.apply({ position: _t, radius: r * 1.6, impulse: 10 + hard * 30, damage: 300 + hard * 900, kind: 'crush', source: 'godhand.crown', push: true });
    ctx.features.shockwave?.spawn({ position: _t, tier: r > 25 ? 'medium' : 'small', reach: 60 + r * 4, source: 'godhand.crown', pure: true, strength: 0.5 + hard });
    ctx.physics.applyRadialImpulse(_t, r * 2.5, 6 + hard * 12, G.PROP | G.PARKED | G.DEBRIS | G.PLAYER | G.NPC, 0.5);
    ctx.npcs.ragdollBlast?.(_t, r * 2, 10 + hard * 8);
    ctx.fx.dust(_t, 3);
    _v.set(_t.x + dx * r, _t.y, _t.z + dz * r);
    ctx.fx.dust(_v, 3);
    this.sound.thump(1);
    ctx.events.emit('vibrate', { pattern: [60, 30, 40] });
    this.removeBody();
  }

  /** Every frame: the block's chunks follow the proxy (x' = R·x + T with R = q·q0⁻¹, T = p − R·c0). */
  frame(): void {
    const body = this.body;
    if (!body || !this.alive()) return;
    const p = body.translation(_bt);
    const r = body.rotation(_bq);
    _qi.copy(this.q0).invert();
    this.qExt.set(r.x, r.y, r.z, r.w).multiply(_qi);
    _v.copy(this.c0).applyQuaternion(this.qExt);
    this.tExt.set(p.x - _v.x, p.y - _v.y, p.z - _v.z);
    this.b!.setExternalBlock(this.qExt, this.tExt);
  }

  /** Yaw (rad) the block has turned so far about the vertical (the hand turns with it). */
  yawTurned(): number {
    const body = this.body;
    if (!body) return 0;
    const r = body.rotation(_bq);
    _q.set(r.x, r.y, r.z, r.w).multiply(_qi.copy(this.q0).invert());
    return 2 * Math.atan2(_q.y, _q.w);
  }

  onShift(dx: number, dz: number): void {
    this.c0.x -= dx;
    this.c0.z -= dz;
  }

  private removeBody(): void {
    const body = this.body;
    this.body = null;
    this.t = -1;
    this.held = false;
    if (this.b && this.alive()) this.b.cancelTopple();
    this.b = null;
    if (!body) return;
    const world = this.ctx.physics.world;
    try {
      this.ctx.physicsBudget.untrack(body);
      if (world.getRigidBody(body.handle)) world.removeRigidBody(body);
    } catch {
      /* already gone */
    }
  }

  /** Cleanup / unload: the block is just gone (D02 counts nothing). */
  clear(): void {
    this.removeBody();
  }
}
