import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { addUpdateRange, setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { KIT } from './config';
import type { KitLooks } from './shapes';
import type { KitSound } from './sound';

/** Piece kinds = one InstancedMesh each (one draw call per kind for every prefab in the world). */
export const P_DOMINO = 0;
export const P_PIN = 1;
export const P_BARREL = 2;
export const P_BARRELX = 3;
export const P_CRATE = 4;
export const P_COW = 5;
export const PIECE_KINDS = 6;
const KIND_NAMES = ['domino', 'pin', 'barrel', 'barrel.x', 'crate', 'cow'];

/** What a prefab builder asks for: pose in the prefab frame (y up from the placement point), size, mass, look. */
export interface PieceSpec {
  kind: number;
  ox: number;
  oy: number;
  oz: number;
  yaw: number;
  sx: number;
  sy: number;
  sz: number;
  mass: number;
  color: number;
  /** Domino pip face (0..3). */
  tile?: number;
}

export interface Piece {
  kind: number;
  slot: number;
  group: PieceGroup;
  ox: number;
  oy: number;
  oz: number;
  lq: THREE.Quaternion;
  sx: number;
  sy: number;
  sz: number;
  mass: number;
  r: number;
  g: number;
  b: number;
  tile: number;
  body: RAPIER.RigidBody | null;
  /** First collider handle (bit-cast f64: plain number), -1 none. */
  col: number;
  pp: THREE.Vector3;
  pq: THREE.Quaternion;
  cp: THREE.Vector3;
  cq: THREE.Quaternion;
  awake: boolean;
  dirty: boolean;
  dead: boolean;
  queued: boolean;
  fell: boolean;
  dmg: DestructibleHandle | null;
  /** Crates: seconds of fuse left (−1 = not lit). */
  fuse: number;
  blink: number;
  clackT: number;
  /** Fired ammo: real seconds left before it is recycled (−1 = scenery). */
  life: number;
  /** The tip / bowl assist ran (first outside hit). */
  assisted: boolean;
  /** Physics step it was last seen awake / it sits in the awake list. */
  seen: number;
  inList: boolean;
  ccd: boolean;
  /** Launch velocity for fired ammo (set on the body when it is made). */
  vx: number;
  vy: number;
  vz: number;
}

/** The pieces of one prefab: its frame (LOCAL placement point + rotation), frozen state, counters. */
export interface PieceGroup {
  pieces: Piece[];
  live: number;
  fallen: number;
  gp: THREE.Vector3;
  gq: THREE.Quaternion;
  frozen: boolean;
  shifted: number;
  /** Rest bounds in the frame (min / max corners). */
  bmin: THREE.Vector3;
  bmax: THREE.Vector3;
  /** Crate blast radius / fuse (s) of this prefab. */
  blastR: number;
  fuseS: number;
  /** A piece went off / was removed (cannon ammo bookkeeping). */
  onGone?(p: Piece): void;
}

interface Pool {
  kind: number;
  mesh: THREE.InstancedMesh;
  list: Piece[];
  cap: number;
  lo: number;
  hi: number;
  colors: boolean;
  tiles: THREE.InstancedBufferAttribute | null;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const _half = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _rt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _rr = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const _rz = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _cm = new THREE.Matrix4();
const _corner = new THREE.Vector3();

/**
 * G08 · Every dynamic contraption piece (dominoes, pins, barrels, explosive crates, cannon cows) lives here: ONE
 * InstancedMesh per kind, swap-removed slots, a Rapier body per piece only while its prefab is live. Frozen (G06
 * BUILD) = instances only, no bodies; going live queues the bodies, made asleep at the instance transforms
 * ≤ `bodiesPerFrame` (50) and ≤ `buildMs` per frame. Awake bodies are interpolated (pp/pq → cp/cq); asleep ones cost
 * nothing. Pieces are members of PROP | DEBRIS (D01 blasts push them, cars hit them). Explosive barrels register with
 * D01 (their blasts chain through D01's secondaries), crates register with D01 hp 50: damage or a hard hit lights the
 * fuse (blinking, beeping) and they go off through F01's `fx.blast` (D01 apply inside).
 */
export class Pieces {
  private pools: Pool[] = [];
  private byCol = new Map<number, Piece>();
  /** Body handle → piece (the awake pass visits Rapier's active bodies only). */
  private byBody = new Map<number, Piece>();
  private awakeList: Piece[] = [];
  private stepN = 0;
  private cosFall = 0.77;
  private queue: Piece[] = [];
  private qHead = 0;
  private lit: Piece[] = [];
  /** Tip / bowl assists queued by contact events (applied after the step, never inside the drain). */
  private assistQ: Piece[] = [];
  private assistCol: number[] = [];
  private goneQ: Piece[] = [];
  private shiftN = 0;
  private sweepT = 0;
  private clock = 0;
  private offs: (() => void)[] = [];
  /** Live pieces in every pool. */
  count = 0;
  awake = 0;
  made = 0;
  blasts = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly looks: KitLooks,
    private readonly sound: KitSound,
  ) {}

  /** Pieces allowed at once on this device. */
  cap(): number {
    return this.ctx.quality.isMobile ? KIT.capPhone : KIT.capDesktop;
  }

  init(): void {
    const { ctx, looks } = this;
    const cap = Math.max(KIT.capPhone, KIT.capDesktop);
    const defs: [THREE.BufferGeometry, THREE.MeshStandardMaterial][] = [
      [looks.dominoGeo, looks.dominoMat],
      [looks.pinGeo, looks.pinMat],
      [looks.barrelGeo, looks.barrelMat],
      [looks.barrelGeo, looks.barrelXMat],
      [looks.crateGeo, looks.crateMat],
      [looks.cowGeo, looks.cowMat],
    ];
    const warm: Parameters<typeof warmMaterials>[1] = [];
    for (let k = 0; k < PIECE_KINDS; k++) {
      const [geo0, mat] = defs[k];
      const n = k === P_COW ? 64 : k === P_CRATE ? 256 : cap;
      // the domino carries its own instanced pip-face attribute (a geometry of its own)
      const geo = k === P_DOMINO ? geo0.clone() : geo0;
      let tiles: THREE.InstancedBufferAttribute | null = null;
      if (k === P_DOMINO) {
        tiles = new THREE.InstancedBufferAttribute(new Float32Array(n), 1);
        tiles.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute('aTile', tiles);
      }
      const mesh = new THREE.InstancedMesh(geo, mat, n);
      mesh.name = `kit.${KIND_NAMES[k]}`;
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false; // instances move: the bounding sphere would be stale
      mesh.castShadow = !!ctx.quality.current.shadows;
      mesh.receiveShadow = true;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, _c.setRGB(1, 1, 1));
      mesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.noOriginShift = true; // LOCAL instance matrices: the data is shifted in onShift()
      mesh.userData.owner = 'contraptions';
      ctx.engine.scene.add(mesh);
      this.pools.push({ kind: k, mesh, list: [], cap: n, lo: Infinity, hi: -1, colors: false, tiles });
      warm.push({ material: mat, instanced: 'color', shadow: true, geometry: geo });
    }
    warmMaterials(ctx, warm);
    this.offs.push(
      ctx.events.on('contact', (e) => {
        const a = this.byCol.get(e.h1);
        const b = this.byCol.get(e.h2);
        if (a) this.onForce(a, e.force, e.h2, b);
        if (b) this.onForce(b, e.force, e.h1, a);
      }),
      ctx.events.on('originShift', ({ delta }) => this.onShift(delta)),
      ctx.events.on('qualityChanged', () => {
        for (const p of this.pools) p.mesh.castShadow = !!ctx.quality.current.shadows;
      }),
    );
  }

  /** Free slots of a kind (and the device cap). */
  room(kind: number): number {
    const pool = this.pools[kind];
    if (!pool) return 0;
    return Math.max(0, Math.min(pool.cap - pool.list.length, this.cap() - this.count));
  }

  // ─────────────────────────────── groups ───────────────────────────────
  newGroup(p: THREE.Vector3, q: THREE.Quaternion): PieceGroup {
    return {
      pieces: [], live: 0, fallen: 0, gp: p.clone(), gq: q.clone(), frozen: false, shifted: this.shiftN,
      bmin: new THREE.Vector3(Infinity, Infinity, Infinity), bmax: new THREE.Vector3(-Infinity, -Infinity, -Infinity),
      blastR: 18, fuseS: 1.5,
    };
  }

  /** Add a piece to a group (instance now; a body later if the group is live). null = no room. */
  add(g: PieceGroup, s: PieceSpec): Piece | null {
    const pool = this.pools[s.kind];
    if (!pool || pool.list.length >= pool.cap || this.count >= this.cap()) return null;
    _c.setHex(s.color);
    const lq = new THREE.Quaternion().setFromAxisAngle(_up, s.yaw);
    const p: Piece = {
      kind: s.kind, slot: pool.list.length, group: g, ox: s.ox, oy: s.oy, oz: s.oz, lq, sx: s.sx, sy: s.sy, sz: s.sz, mass: s.mass,
      r: _c.r, g: _c.g, b: _c.b, tile: s.tile ?? 0, body: null, col: -1,
      pp: new THREE.Vector3(), pq: new THREE.Quaternion(), cp: new THREE.Vector3(), cq: new THREE.Quaternion(),
      awake: false, dirty: true, dead: false, queued: false, fell: false, dmg: null, fuse: -1, blink: 0, clackT: 0, life: -1, ccd: false,
      assisted: false, seen: -1, inList: false, vx: 0, vy: 0, vz: 0,
    };
    this.restPose(p);
    pool.list.push(p);
    pool.mesh.count = pool.list.length;
    pool.mesh.visible = true;
    this.writeColor(pool, p);
    const ic = pool.mesh.instanceColor;
    if (ic) {
      ic.clearUpdateRanges();
      ic.needsUpdate = true;
    }
    if (pool.tiles) {
      pool.tiles.setX(p.slot, p.tile);
      pool.tiles.needsUpdate = true;
    }
    // the matrix now (an add after this frame's update must not render the slot's stale matrix)
    this.writeMatrix(pool, p, p.cp, p.cq);
    addUpdateRange(pool.mesh.instanceMatrix, p.slot * 16, 16);
    g.pieces.push(p);
    g.live++;
    this.count++;
    // rest bounds in the frame (rotated half extents)
    const c = Math.abs(Math.cos(s.yaw));
    const sn = Math.abs(Math.sin(s.yaw));
    halfOf(s.kind, s.sx, s.sy, s.sz, _half);
    const hx = _half.x * c + _half.z * sn;
    const hz = _half.x * sn + _half.z * c;
    const hy = _half.y;
    g.bmin.set(Math.min(g.bmin.x, s.ox - hx), Math.min(g.bmin.y, s.oy - hy), Math.min(g.bmin.z, s.oz - hz));
    g.bmax.set(Math.max(g.bmax.x, s.ox + hx), Math.max(g.bmax.y, s.oy + hy), Math.max(g.bmax.z, s.oz + hz));
    if (!g.frozen) this.enqueue(p);
    return p;
  }

  /** The piece back at its rest pose in the group frame (cp = pp). */
  private restPose(p: Piece): void {
    const g = p.group;
    p.cp.set(p.ox, p.oy, p.oz).applyQuaternion(g.gq).add(g.gp);
    p.cq.copy(g.gq).multiply(p.lq);
    p.pp.copy(p.cp);
    p.pq.copy(p.cq);
    p.dirty = true;
  }

  /** BUILD (frozen: bodies gone, pieces back at rest) / PLAY (bodies queued, asleep). */
  setFrozen(g: PieceGroup, on: boolean): void {
    if (g.frozen === on) return;
    g.frozen = on;
    for (const p of g.pieces) {
      if (p.dead) continue;
      if (on) {
        this.dropBody(p);
        p.fuse = -1;
        p.fell = false;
        p.assisted = false;
        this.restPose(p);
      } else this.enqueue(p);
    }
    if (on) g.fallen = 0;
  }

  /** Move the whole group rigidly (editor drags): frozen pieces follow, live ones restart at rest. */
  setPose(g: PieceGroup, pos: THREE.Vector3, q: THREE.Quaternion): void {
    g.gp.copy(pos);
    g.gq.copy(q);
    for (const p of g.pieces) {
      if (p.dead) continue;
      this.restPose(p);
      const b = p.body;
      if (b && b.isValid()) {
        b.setTranslation(p.cp, false);
        b.setRotation(p.cq, false);
        b.setLinvel(_rz, false);
        b.setAngvel(_rz, false);
        b.sleep();
      }
      p.awake = false;
      p.fell = false;
      p.assisted = false;
      p.dmg?.setPose(p.cp);
    }
    g.fallen = 0;
  }

  /** Exact bounds: every live piece's box corners (current pose) through toFrame. */
  bounds(g: PieceGroup, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    for (const p of g.pieces) {
      if (p.dead) continue;
      _cm.compose(p.cp, p.cq, _s.set(1, 1, 1)).premultiply(toFrame);
      halfOf(p.kind, p.sx, p.sy, p.sz, _corner);
      const hx = _corner.x;
      const hy = _corner.y;
      const hz = _corner.z;
      for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? hx : -hx, i & 2 ? hy : -hy, i & 4 ? hz : -hz).applyMatrix4(_cm));
    }
  }

  /** First live piece's position (LOCAL) → out, else null. */
  position(g: PieceGroup, out: THREE.Vector3): THREE.Vector3 | null {
    for (const p of g.pieces) if (!p.dead) return out.copy(p.cp);
    return null;
  }

  removeGroup(g: PieceGroup): void {
    for (const p of g.pieces) if (!p.dead) this.remove(p);
  }

  // ─────────────────────────────── bodies ───────────────────────────────
  private enqueue(p: Piece): void {
    if (p.queued || p.body || p.dead) return;
    p.queued = true;
    this.queue.push(p);
  }

  /** Pieces still waiting for a body. */
  get pending(): number {
    return this.queue.length - this.qHead;
  }

  /** Make up to `max` bodies within `ms` (the build queue). */
  private build(max: number, ms: number): void {
    const q = this.queue;
    if (this.qHead >= q.length) return;
    const t0 = performance.now();
    let n = 0;
    while (this.qHead < q.length && n < max) {
      const p = q[this.qHead++];
      p.queued = false;
      if (p.dead || p.body || p.group.frozen) continue;
      this.makeBody(p);
      n++;
      if ((n & 7) === 0 && performance.now() - t0 > ms) break;
    }
    if (this.qHead >= q.length) {
      q.length = 0;
      this.qHead = 0;
    } else if (this.qHead > 512) {
      q.splice(0, this.qHead);
      this.qHead = 0;
    }
  }

  private makeBody(p: Piece): void {
    const { ctx } = this;
    const world = ctx.physics.world;
    const moving = p.vx !== 0 || p.vy !== 0 || p.vz !== 0;
    const bd = R.RigidBodyDesc.dynamic()
      .setTranslation(p.cp.x, p.cp.y, p.cp.z)
      .setRotation({ x: p.cq.x, y: p.cq.y, z: p.cq.z, w: p.cq.w })
      .setLinearDamping(p.kind === P_COW ? 0.01 : 0.03)
      .setAngularDamping(p.kind === P_DOMINO ? 0.08 : 0.25)
      .setCcdEnabled(p.ccd);
    if (moving) {
      bd.setLinvel(p.vx, p.vy, p.vz);
      bd.setAngvel({ x: (Math.random() - 0.5) * 2.4, y: (Math.random() - 0.5) * 1.2, z: (Math.random() - 0.5) * 2.4 });
    } else bd.setSleeping(true);
    const body = world.createRigidBody(bd);
    const member = groups(G.PROP | G.DEBRIS, G.ALL);
    const k = p.kind;
    let first: RAPIER.Collider | null = null;
    const add = (cd: RAPIER.ColliderDesc, mass: number, fr: number, rest: number, mat: 'wood' | 'metal' | 'concrete' | 'plastic' | 'flesh') => {
      cd.setMass(Math.max(0.5, mass)).setFriction(fr).setRestitution(rest).setCollisionGroups(member);
      if (!first) {
        cd.setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(this.forceThreshold(p));
      }
      const c = world.createCollider(cd, body);
      ctx.physics.tag(c, { kind: 'prop', material: mat as never, data: `kit.${KIND_NAMES[k]}` });
      if (!first) first = c;
    };
    const D = KIT.domino;
    if (k === P_DOMINO) add(R.ColliderDesc.cuboid(p.sx / 2, p.sy / 2, p.sz / 2), p.mass, D.friction, D.restitution, 'wood');
    else if (k === P_PIN) {
      const h = p.sy;
      const P = KIT.pin;
      add(R.ColliderDesc.cylinder(0.2 * h, 0.165 * h).setTranslation(0, -0.28 * h, 0), p.mass * 0.45, P.friction, P.restitution, 'wood');
      add(R.ColliderDesc.ball(0.18 * h).setTranslation(0, -0.2 * h, 0), p.mass * 0.3, P.friction, P.restitution, 'wood');
      add(R.ColliderDesc.cylinder(0.17 * h, 0.1 * h).setTranslation(0, 0.3 * h, 0), p.mass * 0.25, P.friction, P.restitution, 'wood');
    } else if (k === P_BARREL || k === P_BARRELX) add(R.ColliderDesc.cylinder(p.sy / 2, p.sx), p.mass, 0.6, 0.18, 'metal');
    else if (k === P_CRATE) add(R.ColliderDesc.cuboid(p.sx / 2, p.sy / 2, p.sz / 2), p.mass, 0.7, 0.1, 'wood');
    else add(R.ColliderDesc.cuboid(0.42 * p.sx, 0.62 * p.sy, 1.05 * p.sz).setTranslation(0, -0.05 * p.sy, 0.1 * p.sz), p.mass, 0.6, 0.25, 'flesh');
    if (!moving) body.sleep(); // stays asleep until touched (colliders added after the desc may have woken it)
    p.body = body;
    p.col = (first as RAPIER.Collider | null)?.handle ?? -1;
    if (p.col !== -1) this.byCol.set(p.col, p);
    this.byBody.set(body.handle, p);
    p.awake = false;
    p.pp.copy(p.cp);
    p.pq.copy(p.cq);
    this.made++;
    this.registerDamage(p);
  }

  private forceThreshold(p: Piece): number {
    if (p.kind === P_CRATE) return KIT.crate.forceBreak * Math.max(0.2, p.mass / KIT.crate.mass);
    // clacks: a real knock, not resting weight
    return Math.max(400, p.mass * 9.81 * 3);
  }

  private registerDamage(p: Piece): void {
    const dmg = this.ctx.damage;
    if (!dmg || (p.kind !== P_BARRELX && p.kind !== P_CRATE)) return;
    try {
      if (p.kind === P_BARRELX) {
        const B = KIT.barrel;
        p.dmg = dmg.register({
          kind: 'prop', material: 'metal', center: p.cp, half: _half.set(p.sx, p.sy / 2, p.sz), yaw: 0, hp: B.hp, pushBody: p.body ?? undefined,
          owner: p, colliders: p.col !== -1 ? [p.col] : undefined,
          explodes: { radius: B.blastRadius * Math.max(0.6, p.sy / B.height), impulse: B.impulse, delay: [0.05, 0.3] },
          onHit: () => undefined,
          onDestroyed: () => this.queueGone(p),
        });
      } else {
        p.dmg = dmg.register({
          kind: 'prop', material: 'wood', center: p.cp, half: _half.set(p.sx / 2, p.sy / 2, p.sz / 2), yaw: 0, hp: KIT.crate.hp, pushBody: p.body ?? undefined,
          owner: p, colliders: p.col !== -1 ? [p.col] : undefined,
          onHit: () => undefined,
          onDestroyed: () => this.light(p),
        });
      }
    } catch (err) {
      console.warn('[kit] damage registration failed', err);
    }
  }

  private dropBody(p: Piece): void {
    if (p.col !== -1) this.byCol.delete(p.col);
    p.col = -1;
    if (p.body) this.byBody.delete(p.body.handle);
    try {
      p.dmg?.unregister();
    } catch {
      /* gone */
    }
    p.dmg = null;
    if (p.body) this.ctx.physics.removeBody(p.body);
    p.body = null;
    p.awake = false;
  }

  /** Light a crate's fuse (D01 death or a hard hit). */
  light(p: Piece): void {
    if (p.dead || p.kind !== P_CRATE || p.fuse >= 0 || p.group.frozen) return;
    p.fuse = Math.max(0, p.group.fuseS);
    p.blink = 0;
    this.lit.push(p);
  }

  private onForce(p: Piece, force: number, otherCol: number, other: Piece | undefined): void {
    if (p.dead) return;
    if (p.kind === P_CRATE) {
      if (force > this.forceThreshold(p)) this.light(p);
      return;
    }
    // the first knock from something else (a car, a cow, a barrel, a jet) tips a domino away / bowls a pin
    if (!p.assisted && (p.kind === P_DOMINO || p.kind === P_PIN) && (!other || other.kind !== p.kind) && this.assistQ.length < 64) {
      p.assisted = true;
      this.assistQ.push(p);
      this.assistCol.push(otherCol);
    }
    if (this.clock - p.clackT < 0.3) return;
    p.clackT = this.clock;
    if (p.kind === P_DOMINO || p.kind === P_PIN) this.sound.clack(p.cp, p.sy, p.kind === P_PIN);
    else if (p.kind === P_BARREL || p.kind === P_BARRELX) this.sound.clang(p.cp, force / Math.max(1, p.mass * 30));
    else if (p.kind === P_COW) this.sound.moo(p.cp);
  }

  /**
   * A tall slab pushed at its foot kicks its base forward and falls BACK onto whatever hit it: the first outside hit
   * gives a domino the spin of a clean topple away from the hitter (along its facing, about its bottom edge), and
   * sends a pin flying with the hitter's speed and a tumble, the way a bowling ball does.
   */
  private flushAssists(): void {
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.assistQ.length; i++) {
      const p = this.assistQ[i];
      const b = p.body;
      if (p.dead || !b || !b.isValid()) continue;
      const oc = world.getCollider(this.assistCol[i]);
      const ob = oc?.parent();
      if (!ob) continue;
      const lv = ob.linvel(_rt);
      const hx = lv.x;
      const hz = lv.z;
      const sp = Math.sqrt(hx * hx + hz * hz);
      if (sp < 1.5) {
        p.assisted = false; // a nudge: the next real hit may still tip it
        continue;
      }
      let dx: number;
      let dz: number;
      if (p.kind === P_DOMINO) {
        // its facing axis (local +Z, horizontal), signed toward where the hitter goes
        _v.set(0, 0, 1).applyQuaternion(p.cq);
        const l = Math.sqrt(_v.x * _v.x + _v.z * _v.z) || 1;
        const fx = _v.x / l;
        const fz = _v.z / l;
        const sgn = fx * hx + fz * hz >= 0 ? 1 : -1;
        dx = fx * sgn;
        dz = fz * sgn;
      } else {
        dx = hx / sp;
        dz = hz / sp;
      }
      // ω about (up × d) = (dz, 0, −dx): the top moves along d; the CoM moves with it (rotation about the bottom edge)
      const k = Math.max(0.7, Math.min(3, (sp / Math.max(2, p.sy)) * 1.4));
      const cur = b.linvel(_rt);
      const ox = cur.x;
      const oy = cur.y;
      const oz = cur.z;
      if (p.kind === P_DOMINO) {
        b.setAngvel({ x: dz * k, y: 0, z: -dx * k }, true);
        b.setLinvel({ x: ox + dx * k * p.sy * 0.5, y: oy, z: oz + dz * k * p.sy * 0.5 }, true);
      } else {
        b.setAngvel({ x: dz * k * 1.6, y: (Math.random() - 0.5) * 2, z: -dx * k * 1.6 }, true);
        b.setLinvel({ x: ox + hx * 0.8, y: Math.max(oy, sp * 0.22), z: oz + hz * 0.8 }, true);
      }
    }
    this.assistQ.length = 0;
    this.assistCol.length = 0;
  }

  /** Destroyed by D01 (explosive barrels): removed after the apply. */
  private queueGone(p: Piece): void {
    if (p.dead) return;
    this.goneQ.push(p);
  }

  /** Remove a piece now (despawn / broken): body, D01, instance (swap-remove). */
  remove(p: Piece): void {
    if (p.dead) return;
    p.dead = true;
    const g = p.group;
    g.live--;
    if (p.fell) g.fallen--;
    this.count--;
    this.dropBody(p);
    const pool = this.pools[p.kind];
    const list = pool.list;
    const last = list.pop()!;
    if (last !== p) {
      list[p.slot] = last;
      last.slot = p.slot;
      last.dirty = true;
      this.writeColor(pool, last);
      if (pool.tiles) {
        pool.tiles.setX(last.slot, last.tile);
        pool.tiles.needsUpdate = true;
      }
    }
    pool.mesh.count = list.length;
    if (!list.length) pool.mesh.visible = false;
    try {
      g.onGone?.(p);
    } catch {
      /* owner */
    }
  }

  /** A crate's fuse ran out: F01 blast (D01 apply inside) where it is, then it is gone. */
  private explodeCrate(p: Piece): void {
    const { ctx } = this;
    _p.copy(p.cp);
    const r = Math.max(3, p.group.blastR);
    const b = p.body;
    if (b && b.isValid()) {
      const lv = b.linvel(_rt);
      _v.set(lv.x, lv.y, lv.z);
    } else _v.set(0, 0, 0);
    this.remove(p);
    this.blasts++;
    const fx = ctx.fx;
    if (fx.blast) fx.blast({ position: _p, velocity: _v, radius: r, source: 'kit.crate' });
    else {
      fx.explosionEx?.({ position: _p, velocity: _v, radius: Math.max(3, r * 0.3), kind: 'secondary', nearSurface: 'ground' });
      if (!fx.explosionEx) fx.explosion(_p, Math.max(0.6, r / 12));
      ctx.damage?.apply({ position: _p, radius: r, impulse: Math.min(60, 10 + r * 0.6), kind: 'explosion', source: 'kit.crate', legacyEvent: true });
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** One awake body (Rapier's active set): capture its pose for interpolation, fallen / out-of-world checks. */
  private readonly visit = (h: number): void => {
    const p = this.byBody.get(h);
    if (!p || p.dead) return;
    const b = p.body;
    if (!b) return;
    p.seen = this.stepN;
    p.awake = true;
    if (!p.inList) {
      p.inList = true;
      this.awakeList.push(p);
    }
    p.pp.copy(p.cp);
    p.pq.copy(p.cq);
    const t = b.translation(_rt);
    const r = b.rotation(_rr);
    p.cp.set(t.x, t.y, t.z);
    p.cq.set(r.x, r.y, r.z, r.w);
    if (!p.fell && (p.kind === P_DOMINO || p.kind === P_PIN)) {
      const uy = 1 - 2 * (r.x * r.x + r.z * r.z);
      if (uy < this.cosFall) {
        p.fell = true;
        p.group.fallen++;
      }
    }
    if (p.cp.y < -600) this.queueGone(p);
    else if (p.dmg) p.dmg.setPose(p.cp);
  };

  postStep(dt: number): void {
    this.clock += dt;
    if (this.assistQ.length) this.flushAssists();
    if (!this.byBody.size && !this.awakeList.length) {
      this.awake = 0;
      return;
    }
    this.stepN++;
    this.cosFall = Math.cos((KIT.fallenDeg * Math.PI) / 180);
    try {
      this.ctx.physics.world.islands.forEachActiveRigidBodyHandle(this.visit);
    } catch {
      /* world swapped */
    }
    // the ones not visited fell asleep (or lost their body): hold the last pose
    const L = this.awakeList;
    for (let i = L.length - 1; i >= 0; i--) {
      const p = L[i];
      if (!p.dead && p.body && p.seen === this.stepN) continue;
      p.awake = false;
      p.inList = false;
      p.pp.copy(p.cp);
      p.pq.copy(p.cq);
      p.dirty = true;
      L[i] = L[L.length - 1];
      L.pop();
    }
    this.awake = L.length;
  }

  update(dt: number, alpha: number): void {
    const real = Math.min(0.1, this.ctx.engine.realDt || dt);
    this.build(Math.max(1, Math.round(KIT.bodiesPerFrame)), Math.max(0.5, KIT.buildMs));
    // D01 deaths (after its apply) and fuses
    if (this.goneQ.length) {
      for (const p of this.goneQ) this.remove(p);
      this.goneQ.length = 0;
    }
    this.stepFuses(dt);
    this.stepLife(real);
    this.sweepT -= real;
    if (this.sweepT <= 0) {
      this.sweepT = 1;
      this.sweepFar();
    }
    for (const pool of this.pools) {
      const list = pool.list;
      if (!list.length) continue;
      const mesh = pool.mesh;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (!p.awake && !p.dirty) continue;
        if (p.awake) {
          _p.lerpVectors(p.pp, p.cp, alpha);
          _q.slerpQuaternions(p.pq, p.cq, alpha);
          this.writeMatrix(pool, p, _p, _q);
        } else this.writeMatrix(pool, p, p.cp, p.cq);
        p.dirty = false;
      }
      if (pool.hi >= pool.lo) {
        const a = mesh.instanceMatrix;
        setUpdateRange(a, (pool.hi - pool.lo + 1) * 16, pool.lo * 16);
        a.needsUpdate = true;
        pool.lo = Infinity;
        pool.hi = -1;
      }
      if (pool.colors) {
        pool.colors = false;
        const ic = mesh.instanceColor;
        if (ic) {
          ic.clearUpdateRanges();
          ic.needsUpdate = true;
        }
      }
    }
  }

  private stepFuses(dt: number): void {
    const lit = this.lit;
    if (!lit.length) return;
    for (let i = lit.length - 1; i >= 0; i--) {
      const p = lit[i];
      if (p.dead || p.fuse < 0) {
        lit.splice(i, 1);
        continue;
      }
      p.fuse -= dt;
      // blink faster as it runs out: 2 Hz → 12 Hz
      const total = Math.max(0.01, p.group.fuseS);
      const rate = 2 + 10 * (1 - Math.max(0, p.fuse) / total);
      const prev = p.blink;
      p.blink += dt * rate;
      const on = (p.blink % 1) < 0.5;
      if (Math.floor(p.blink) !== Math.floor(prev)) this.sound.beep(p.cp, rate);
      const pool = this.pools[P_CRATE];
      if (on) pool.mesh.setColorAt(p.slot, _c.setRGB(2.6, 1.3, 1.0));
      else pool.mesh.setColorAt(p.slot, _c.setRGB(p.r, p.g, p.b));
      pool.colors = true;
      if (p.fuse <= 0) {
        lit.splice(i, 1);
        this.explodeCrate(p);
      }
    }
  }

  /** Fired ammo fades: recycled after its life (real seconds). */
  private stepLife(real: number): void {
    const pool = this.pools[P_COW];
    for (let i = pool.list.length - 1; i >= 0; i--) {
      const p = pool.list[i];
      if (p.life < 0) continue;
      p.life -= real;
      if (p.life <= 0) this.remove(p);
    }
    for (const k of [P_BARREL, P_BARRELX]) {
      const list = this.pools[k].list;
      for (let i = list.length - 1; i >= 0; i--) {
        const p = list[i];
        if (p.life < 0) continue;
        p.life -= real;
        if (p.life <= 0) this.remove(p);
      }
    }
  }

  /** Z05 policy: awake pieces far from the focus sleep; phones keep ≤ awakePhone awake. */
  private sweepFar(): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const far2 = KIT.freezeDist * KIT.freezeDist;
    let over = this.ctx.quality.isMobile ? this.awakeList.length - KIT.awakePhone : 0;
    for (const p of this.awakeList) {
      const b = p.body;
      if (!b || !p.awake || p.life >= 0 || p.dead) continue;
      const dx = p.cp.x - f.x;
      const dz = p.cp.z - f.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > far2 || (over > 0 && d2 > 150 * 150)) {
        b.sleep();
        over--;
      }
    }
  }

  private writeMatrix(pool: Pool, p: Piece, pos: THREE.Vector3, q: THREE.Quaternion): void {
    _m.compose(pos, q, _s.set(p.sx, p.sy, p.sz));
    pool.mesh.setMatrixAt(p.slot, _m);
    if (p.slot < pool.lo) pool.lo = p.slot;
    if (p.slot > pool.hi) pool.hi = p.slot;
  }

  private writeColor(pool: Pool, p: Piece): void {
    pool.mesh.setColorAt(p.slot, _c.setRGB(p.r, p.g, p.b));
    pool.colors = true;
  }

  /** Paint one piece (rainbow walls, cannon ammo). */
  tint(p: Piece, hex: number): void {
    _c.setHex(hex);
    p.r = _c.r;
    p.g = _c.g;
    p.b = _c.b;
    this.writeColor(this.pools[p.kind], p);
  }

  private onShift(d: THREE.Vector3): void {
    const n = ++this.shiftN;
    for (const pool of this.pools)
      for (const p of pool.list) {
        const g = p.group;
        if (g.shifted !== n) {
          g.shifted = n;
          g.gp.x -= d.x;
          g.gp.z -= d.z;
        }
        p.pp.x -= d.x;
        p.pp.z -= d.z;
        p.cp.x -= d.x;
        p.cp.z -= d.z;
        p.dirty = true;
      }
  }

  /** A fired piece: a body at once with this velocity (CCD), life in s (then recycled). */
  fire(g: PieceGroup, s: PieceSpec, at: THREE.Vector3, q: THREE.Quaternion, v: THREE.Vector3, life: number): Piece | null {
    // pieces of a fire group are placed in world space: the frame is identity at the origin
    const p = this.add(g, { ...s, ox: at.x - g.gp.x, oy: at.y - g.gp.y, oz: at.z - g.gp.z, yaw: 0 });
    if (!p) return null;
    p.cq.copy(q);
    p.pq.copy(q);
    p.lq.copy(q);
    p.vx = v.x;
    p.vy = v.y;
    p.vz = v.z;
    p.ccd = true;
    p.life = life;
    // a body now (not through the queue): it must fly from this frame
    if (p.queued) {
      p.queued = false;
      this.makeBody(p);
    }
    return p;
  }

  /** Every fallen domino / pin across groups. */
  fallenTotal(): number {
    let n = 0;
    for (const k of [P_DOMINO, P_PIN]) for (const p of this.pools[k].list) if (p.fell) n++;
    return n;
  }

  kindCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (let k = 0; k < PIECE_KINDS; k++) out[KIND_NAMES[k]] = this.pools[k]?.list.length ?? 0;
    return out;
  }

  /** Remove every piece (kit clear / dispose). */
  clear(): void {
    for (const pool of this.pools) while (pool.list.length) this.remove(pool.list[pool.list.length - 1]);
    this.queue.length = 0;
    this.qHead = 0;
    this.lit.length = 0;
    this.goneQ.length = 0;
    this.assistQ.length = 0;
    this.assistCol.length = 0;
    for (const p of this.awakeList) p.inList = false;
    this.awakeList.length = 0;
  }

  dispose(): void {
    this.clear();
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const p of this.pools) {
      p.mesh.removeFromParent();
      p.mesh.dispose();
      if (p.kind === P_DOMINO) p.mesh.geometry.dispose();
    }
    this.pools.length = 0;
  }

  /** Direction a fallen piece points (debug / camera). */
  static upOf(q: THREE.Quaternion, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(_up).applyQuaternion(q);
  }
}

/** Half extents of a piece of `kind` with instance scale (sx, sy, sz) → out. */
function halfOf(kind: number, sx: number, sy: number, sz: number, out: THREE.Vector3): THREE.Vector3 {
  if (kind === P_BARREL || kind === P_BARRELX) return out.set(sx, sy / 2, sz); // unit cylinder radius 1
  if (kind === P_PIN) return out.set(0.19 * sx, sy / 2, 0.19 * sz);
  if (kind === P_COW) return out.set(0.46 * sx, 0.8 * sy, 1.15 * sz);
  return out.set(sx / 2, sy / 2, sz / 2);
}
