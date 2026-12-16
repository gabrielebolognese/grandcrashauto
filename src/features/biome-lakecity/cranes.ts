import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { BOX, BOX_COLORS, CRANE, DECK, type LakeLayout } from './gen';
import { containerGeometry, craneSegment, hangingContainerPos } from './geom';
import { _m4, _q4, _s3, _v3, groundY, type Shared } from './shared';
import { len2 } from '../../core/math';

/**
 * B01 · The harbour: three 60 m gantry cranes in a row 70 m apart on the quay's seaward rails, and 120 containers in
 * 6 blocks behind them. CRANE DOMINOES: a crane that goes down (any D01 hit over its hit points: a jumbo, a missile, a
 * car at 180 km/h into a leg) topples along the row the way it was pushed; past ~62° it slams into its neighbour,
 * breaks up into 4 tumbling 35 t segments and the neighbour starts to go. Towers-style bodies: fixed → kinematic
 * (the scripted topple, θ'' = 3g/2H · sin θ) → dynamic. A fallen crane crushes the stacks under it; a hit block
 * spills its upper containers as pooled dynamic boxes (≤ 16) that splash, float and slowly sink.
 */

const SEG = 4;
const SEG_MASS = 35000;
const K_TOPPLE = (3 * 9.81) / (2 * CRANE.apex);
const HALF_CONTAINER = BOX.h / 2;

interface Crane {
  i: number;
  /** Root-relative centre on the quay deck. */
  x: number;
  z: number;
  inst: number[];
  hang: number;
  hangGone: boolean;
  bodies: RAPIER_T.RigidBody[];
  bulbApex: number;
  bulbTip: number;
  /** 0 standing · 1 toppling (kinematic) · 2 fallen (dynamic, then frozen) */
  state: number;
  th: number;
  thPrev: number;
  om: number;
  dir: number;
  settleT: number;
  handle: DestructibleHandle | null;
  t0: number;
}

interface Block {
  i: number;
  x: number;
  z: number;
  hx: number;
  hz: number;
  top: number;
  col: RAPIER_T.Collider | null;
  handle: DestructibleHandle | null;
  spilled: boolean;
  /** Batch instance per container, per stack (bottom → top). */
  inst: number[][];
}

interface PoolBox {
  body: RAPIER_T.RigidBody | null;
  inst: number;
  active: boolean;
  t: number;
  wet: number;
  splashed: boolean;
}

const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _axis = new THREE.Vector3();
// Rapier getter targets (no per-frame garbage)
const _rt = new THREE.Vector3();
const _rv = new THREE.Vector3();
const _ra = new THREE.Vector3();
const _rq = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _ma = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);

export class Harbour {
  readonly cranes: Crane[] = [];
  readonly blocks: Block[] = [];
  private pool: PoolBox[] = [];
  readonly stats = { toppled: 0, spilled: 0, poolUsed: 0, debrisFallback: 0 };
  private clock = 0;

  constructor(private S: Shared) {}

  private get L(): LakeLayout {
    return this.S.L;
  }

  contribute(): void {
    for (let k = 0; k < SEG; k++) this.S.addGeometry(`crane${k}`, craneSegment(k, CRANE.gauge, CRANE.legX, CRANE.apex, CRANE.boomY, CRANE.outreach, CRANE.backreach));
    this.S.addGeometry('container', containerGeometry());
  }

  place(): void {
    const S = this.S;
    const H = this.L.harbour;
    // cranes: 4 segment instances + the hanging container, a fixed compound body per segment
    for (const c of H.cranes) {
      const x = c.ax - S.ax;
      const z = c.az - S.az;
      _m4.makeTranslation(x, DECK.quay, z);
      const inst: number[] = [];
      for (let k = 0; k < SEG; k++) inst.push(S.instance(`crane${k}`, _m4));
      const hp = hangingContainerPos(CRANE.gauge, CRANE.outreach);
      _ma.makeTranslation(x, DECK.quay + hp.y, z + hp.z);
      const hang = S.instance('container', _ma, BOX_COLORS[(c.i * 3 + 1) % BOX_COLORS.length]);
      const crane: Crane = {
        i: c.i,
        x,
        z,
        inst,
        hang,
        hangGone: false,
        bodies: [],
        bulbApex: S.bulb(x, DECK.quay + CRANE.apex + 0.4, z - 3, 0.35, 'red'),
        bulbTip: S.bulb(x, DECK.quay + CRANE.boomY + 0.6, z + CRANE.gauge / 2 + 2 + CRANE.outreach - 0.6, 0.3, 'red'),
        state: 0,
        th: 0,
        thPrev: 0,
        om: 0,
        dir: 1,
        settleT: 0,
        handle: null,
        t0: 0,
      };
      this.cranes.push(crane);
      this.craneBodies(crane);
      this.craneHandle(crane);
    }
    // container blocks
    for (const b of H.blocks) {
      const blk: Block = { i: b.i, x: b.ax - S.ax, z: b.az - S.az, hx: b.hx, hz: b.hz, top: b.top, col: null, handle: null, spilled: false, inst: [] };
      for (const si of b.stacks) {
        const st = H.stacks[si];
        const ids: number[] = [];
        for (let t = 0; t < st.h; t++) {
          _m4.makeTranslation(st.ax - S.ax, DECK.quay + t * BOX.h, st.az - S.az);
          ids.push(S.instance('container', _m4, BOX_COLORS[st.colors[t]]));
        }
        blk.inst.push(ids);
      }
      this.blocks.push(blk);
      this.blockBody(blk);
    }
    // the spill pool (hidden until used)
    for (let k = 0; k < CFG.poolMax; k++) {
      const inst = S.instance('container', _m4.identity(), BOX_COLORS[k % BOX_COLORS.length]);
      S.hide(inst);
      this.pool.push({ body: null, inst, active: false, t: 0, wet: 0, splashed: false });
    }
  }

  // ───────────────────────────── cranes ─────────────────────────────
  /** Collider boxes per segment, in the crane frame (origin on the deck at the crane centre). */
  private static segBoxes(k: number): [number, number, number, number, number, number][] {
    const hx = CRANE.legX / 2;
    const hz = CRANE.gauge / 2;
    const top = CRANE.boomY - 8;
    const by = CRANE.boomY;
    if (k === 0) {
      const out: [number, number, number, number, number, number][] = [];
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) out.push([sx * hx, top / 2, sz * hz, 0.85, top / 2, 0.85]);
      for (const sz of [-1, 1]) out.push([0, top - 1.2, sz * hz, hx + 0.9, 1.2, 0.9]);
      return out;
    }
    if (k === 1) return [[-3.4, by - 1.3, 0, 0.9, 1.3, hz + 2], [3.4, by - 1.3, 0, 0.9, 1.3, hz + 2], [0, (top + CRANE.apex) / 2, -3, 3, (CRANE.apex - top) / 2 - 1, 2.5]];
    if (k === 2) return [[0, by + 2.75, -hz - CRANE.backreach + 6.5, 4.2, 2.75, 6.5], [0, by - 1.3, -hz - CRANE.backreach / 2 - 1, 4.6, 1.3, CRANE.backreach / 2]];
    const z0 = hz + 2;
    const z1 = z0 + CRANE.outreach;
    return [[0, by - 1.2, (z0 + z1) / 2, 4.2, 1.2, (z1 - z0) / 2]];
  }

  private craneBodies(c: Crane): void {
    const ctx = this.S.ctx;
    const w = ctx.physics.world;
    for (let k = 0; k < SEG; k++) {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(this.S.rx + c.x, DECK.quay, this.S.rz + c.z));
      const boxes = Harbour.segBoxes(k);
      for (const b of boxes) {
        const col = w.createCollider(
          RAPIER.ColliderDesc.cuboid(b[3], b[4], b[5])
            .setTranslation(b[0], b[1], b[2])
            .setMass(SEG_MASS / boxes.length)
            .setFriction(0.8)
            .setCollisionGroups(groups(G.WORLD)),
          body,
        );
        ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { lakecityCrane: c.i } });
      }
      c.bodies.push(body);
    }
  }

  private craneHandle(c: Crane): void {
    const dmg = this.S.ctx.damage;
    if (!dmg || c.handle) return;
    const cols: number[] = [];
    for (const b of c.bodies) for (let k = 0; k < b.numColliders(); k++) cols.push(b.collider(k).handle);
    const zc = (-CRANE.gauge / 2 - CRANE.backreach + CRANE.gauge / 2 + 2 + CRANE.outreach) / 2;
    c.handle = dmg.register({
      kind: 'structure',
      material: 'metal',
      center: _v3.set(this.S.rx + c.x, DECK.quay + CRANE.apex / 2, this.S.rz + c.z + zc),
      half: new THREE.Vector3(CRANE.legX / 2 + 1.5, CRANE.apex / 2, (CRANE.gauge + CRANE.backreach + CRANE.outreach + 2) / 2),
      hp: CFG.craneHp,
      height: CRANE.apex,
      colliders: cols,
      resist: { bullet: 0.2, fire: 0.1 },
      onHit: (_h, hit) => {
        if (hit.amount > 20) this.S.ctx.fx.sparks(hit.point, _v3.set(0, 1, 0), Math.min(2, hit.amount / 120));
      },
      onDestroyed: (_h, hit) => this.topple(c, hit ? this.pushDir(c, hit) : 0, hit ? 0.12 + Math.min(0.3, hit.amount / 2500) : 0.18),
      onRestore: () => this.restoreCrane(c),
    });
  }

  /** ±1 along the row from a hit (its motion, else away from it); a hit across the row picks a standing neighbour. */
  private pushDir(c: Crane, hit: DamageHit): number {
    const v = hit.input.velocity ?? hit.dir;
    let px = v ? v.x : 0;
    const pz = v ? v.z : 0;
    if (Math.abs(px) < 1e-3 && Math.abs(pz) < 1e-3) px = this.S.rx + c.x - hit.point.x;
    if (Math.abs(px) > 0.3 * len2(px, pz)) return Math.sign(px);
    return 0;
  }

  private neighbour(c: Crane, dir: number): Crane | null {
    const n = this.cranes[c.i + dir];
    return n && n.state === 0 ? n : null;
  }

  /** Start a crane falling along the row (dir ±1, 0 = toward a standing neighbour), initial angular speed om (rad/s). */
  topple(c: Crane, dir: number, om: number): boolean {
    if (c.state !== 0) return false;
    if (dir === 0) dir = this.neighbour(c, 1) ? 1 : this.neighbour(c, -1) ? -1 : 1;
    c.state = 1;
    c.dir = dir;
    c.th = 0.02;
    c.thPrev = c.th;
    c.om = Math.max(0.08, om);
    c.settleT = 0;
    c.t0 = this.clock;
    for (const b of c.bodies) b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    if (c.handle && !c.handle.dead) c.handle.kill();
    this.stats.toppled++;
    const ctx = this.S.ctx;
    const foot = _p.set(this.S.rx + c.x + dir * (CRANE.legX / 2 + 0.9), DECK.quay + 1, this.S.rz + c.z);
    ctx.fx.sparks(foot, _v3.set(0, 1, 0), 1.6);
    ctx.fx.dust(foot, 1.6, 0xd8d2c6);
    ctx.events.emit('toast', { text: `🏗️ Crane ${c.i + 1} is going over!`, ms: 1800 });
    // the beach crowds and the quay: phones up (C04), a kilometre and a half away too
    _p.y = CRANE.apex * 0.6;
    ctx.npcs.film?.(_p, true, 20, 1600, 0.55);
    return true;
  }

  /** Pose of segment bodies at topple angle th: rotation about the pivot (far legs' outer edge, deck level). */
  private poseAt(c: Crane, th: number, outPos: THREE.Vector3, outQ: THREE.Quaternion): void {
    const S = this.S;
    _axis.set(0, 0, -c.dir); // tips the top toward +x·dir
    outQ.setFromAxisAngle(_axis, th);
    // body origin (crane centre on the deck) rotated about the pivot
    const px = S.rx + c.x + c.dir * (CRANE.legX / 2 + 0.9);
    const py = DECK.quay;
    const pz = S.rz + c.z;
    outPos.set(S.rx + c.x - px, 0, 0).applyQuaternion(outQ);
    outPos.x += px;
    outPos.y += py;
    outPos.z = pz;
  }

  fixedUpdate(dt: number): void {
    this.clock += dt;
    for (const c of this.cranes) {
      if (c.state !== 1) continue;
      c.thPrev = c.th;
      const k = K_TOPPLE * CFG.craneGravity;
      c.om += k * Math.sin(c.th + 0.06) * dt;
      c.th += c.om * dt;
      const nb = this.neighbour(c, c.dir);
      const hitDeg = nb ? CFG.craneDominoDeg : CFG.craneEndDeg;
      if (c.th >= (hitDeg * Math.PI) / 180) {
        this.land(c, nb);
        continue;
      }
      this.poseAt(c, c.th, _w, _qa);
      for (const b of c.bodies) {
        b.setNextKinematicTranslation(_w);
        b.setNextKinematicRotation(_qa);
      }
    }
    this.poolStep(dt);
  }

  /** The topple ends: on the neighbour (dominoes) or the deck. Segments go dynamic with the swing's velocity. */
  private land(c: Crane, nb: Crane | null): void {
    const S = this.S;
    const ctx = S.ctx;
    c.state = 2;
    c.settleT = 0;
    this.poseAt(c, c.th, _w, _qa);
    const px = S.rx + c.x + c.dir * (CRANE.legX / 2 + 0.9);
    const py = DECK.quay;
    _axis.set(0, 0, -c.dir);
    for (const b of c.bodies) {
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      b.setTranslation(_w, true);
      b.setRotation(_qa, true);
      const com = b.worldCom();
      // v = ω × r (r from the pivot)
      _v3.set(com.x - px, com.y - py, com.z - (S.rz + c.z));
      const v = _p.copy(_axis).multiplyScalar(c.om).cross(_v3);
      b.setLinvel(v, true);
      b.setAngvel({ x: _axis.x * c.om + (Math.random() - 0.5) * 0.2, y: (Math.random() - 0.5) * 0.25, z: _axis.z * c.om + (Math.random() - 0.5) * 0.2 }, true);
      b.setLinearDamping(0.05);
      b.setAngularDamping(0.3);
    }
    // the hanging container drops off the spreader
    if (!c.hangGone) {
      c.hangGone = true;
      S.hide(c.hang);
      const hp = hangingContainerPos(CRANE.gauge, CRANE.outreach);
      _ma.makeTranslation(0, 0, 0);
      _v3.set(S.rx + c.x - px, hp.y, hp.z).applyQuaternion(_qa);
      const pos = _p.set(_v3.x + px, _v3.y + py + HALF_CONTAINER, _v3.z + S.rz + c.z);
      const vel = new THREE.Vector3().copy(_axis).multiplyScalar(c.om).cross(_w.set(pos.x - px, pos.y - py, 0));
      this.spawnBox(pos, _qa, vel, BOX_COLORS[(c.i * 3 + 1) % BOX_COLORS.length]);
    }
    S.setBulb(c.bulbApex, 0, -50, 0, 0);
    S.setBulb(c.bulbTip, 0, -50, 0, 0);
    // impact: the crane's top crashes where it lands (dust, sparks, debris), crushing what is under it
    const reach = CRANE.apex * Math.sin(c.th);
    const dmg = ctx.damage;
    for (let k = 1; k <= 3; k++) {
      const d = (reach * k) / 3;
      const hitP = new THREE.Vector3(px + c.dir * d, DECK.quay + 1, S.rz + c.z + 8);
      ctx.fx.dust(hitP, 2.2, 0xd8d2c6);
      ctx.fx.sparks(hitP, _v3.set(0, 1, 0), 1.4);
      dmg?.debris.burst(hitP, { count: 8, size: 0.6, look: 'paint', color: 0xff7a6b, speed: 9 });
      dmg?.schedule({ position: hitP, radius: 15, impulse: 22, kind: 'crush', source: 'lakecity.crane', sourceRef: this }, 0.25 + 0.15 * k);
    }
    // the boom goes into the harbour: a wall of spray
    const tip = new THREE.Vector3(px + c.dir * reach * 0.6, 0.3, S.rz + c.z + CRANE.gauge / 2 + CRANE.outreach * 0.6);
    ctx.fx.splash?.({ position: tip, velocity: new THREE.Vector3(0, -14, 0), size: 6 });
    const cam = ctx.engine.camera.position;
    const dc = cam.distanceTo(tip);
    if (dc < 1500) ctx.cameraRig.shake(0.8 * (1 - dc / 1500), 1.2);
    if (nb) {
      // dominoes: the falling crane slams into its neighbour, which goes the same way
      const contact = new THREE.Vector3(S.rx + nb.x - c.dir * CRANE.legX * 0.5, DECK.quay + 34, S.rz + nb.z);
      ctx.fx.sparks(contact, _v3.set(-c.dir, 0.3, 0), 2.5);
      dmg?.debris.burst(contact, { count: 14, size: 0.7, look: 'paint', color: 0xfff4e0, speed: 12 });
      this.topple(nb, c.dir, Math.max(0.16, c.om * 0.72));
    }
  }

  restoreCrane(c: Crane): void {
    if (c.state === 0) return;
    const S = this.S;
    c.state = 0;
    c.th = 0;
    c.thPrev = 0;
    c.om = 0;
    for (const b of c.bodies) {
      b.setBodyType(RAPIER.RigidBodyType.Fixed, true);
      b.setTranslation({ x: S.rx + c.x, y: DECK.quay, z: S.rz + c.z }, true);
      b.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
      b.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    }
    _m4.makeTranslation(c.x, DECK.quay, c.z);
    for (const id of c.inst) S.batch?.setMatrixAt(id, _m4);
    const hp = hangingContainerPos(CRANE.gauge, CRANE.outreach);
    _m4.makeTranslation(c.x, DECK.quay + hp.y, c.z + hp.z);
    S.batch?.setMatrixAt(c.hang, _m4);
    S.show(c.hang);
    c.hangGone = false;
    S.setBulb(c.bulbApex, c.x, DECK.quay + CRANE.apex + 0.4, c.z - 3, 0.35);
    S.setBulb(c.bulbTip, c.x, DECK.quay + CRANE.boomY + 0.6, c.z + CRANE.gauge / 2 + 2 + CRANE.outreach - 0.6, 0.3);
    if (c.handle?.dead) c.handle.restore();
  }

  // ───────────────────────────── containers ─────────────────────────────
  private blockBody(b: Block): void {
    const S = this.S;
    const h = b.spilled ? BOX.h / 2 : b.top / 2;
    b.col = S.staticBox({ cx: b.x, cy: DECK.quay + h, cz: b.z, hx: b.hx, hy: h, hz: b.hz, material: 'metal', kind: 'building' }, 'misc');
    if (b.handle) {
      b.handle.bindCollider(b.col.handle);
      return;
    }
    const dmg = S.ctx.damage;
    if (!dmg) return;
    b.handle = dmg.register({
      kind: 'structure',
      material: 'metal',
      center: _v3.set(S.rx + b.x, DECK.quay + b.top / 2, S.rz + b.z),
      half: new THREE.Vector3(b.hx, b.top / 2, b.hz),
      hp: CFG.blockHp,
      noTarget: true,
      colliders: [b.col.handle],
      resist: { bullet: 0.3 },
      onHit: () => {},
      onDestroyed: (_h, hit) => this.spill(b, hit),
      onRestore: () => this.restoreBlock(b),
    });
  }

  /** A hit block spills every container above the bottom tier (pooled dynamic boxes; D01 debris when the pool is full). */
  spill(b: Block, hit: DamageHit | null): void {
    if (b.spilled) return;
    const S = this.S;
    const ctx = S.ctx;
    b.spilled = true;
    this.stats.spilled++;
    S.removeCollider(b.col);
    b.col = null;
    this.blockBody(b); // bottom tier only
    const H = this.L.harbour;
    const blk = H.blocks[b.i];
    const cx = S.rx + b.x;
    const cz = S.rz + b.z;
    for (let s = 0; s < blk.stacks.length; s++) {
      const st = H.stacks[blk.stacks[s]];
      for (let t = st.h - 1; t >= 1; t--) {
        const id = b.inst[s][t];
        S.hide(id);
        const pos = _p.set(S.rx + st.ax - S.ax, DECK.quay + t * BOX.h + HALF_CONTAINER, S.rz + st.az - S.az);
        // away from the hit (or along its motion), more for the higher tiers
        let dx = pos.x - (hit ? hit.point.x : cx);
        let dz = pos.z - (hit ? hit.point.z : cz - 10);
        const v = hit?.input.velocity;
        if (v && v.lengthSq() > 4) {
          dx = v.x;
          dz = v.z;
        }
        const dl = len2(dx, dz) || 1;
        const sp = 3 + t * 1.6 + Math.random() * 2;
        const vel = _w.set((dx / dl) * sp, 1.5 + Math.random() * 2.5, (dz / dl) * sp);
        _qb.setFromAxisAngle(_up, (Math.random() - 0.5) * 0.2);
        this.spawnBox(pos, _qb, vel, BOX_COLORS[st.colors[t]]);
      }
    }
    ctx.fx.dust(_p.set(cx, DECK.quay + 2, cz), 1.4, 0xc9c2b4);
  }

  private spawnBox(pos: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, color: number): void {
    const S = this.S;
    const ctx = S.ctx;
    let slot = this.pool.find((p) => !p.active);
    if (!slot) {
      // pool full: the oldest settled one stays where it lies as D01 rubble-like debris… simplest: reuse the oldest
      let oldest: PoolBox | null = null;
      for (const p of this.pool) if (p.body && (p.body.isSleeping() || p.t > 20) && (!oldest || p.t > oldest.t)) oldest = p;
      if (oldest) {
        this.release(oldest);
        slot = oldest;
      }
    }
    if (!slot) {
      // nothing free: the container becomes D01 debris (its own pool, settles into rubble)
      this.stats.debrisFallback++;
      ctx.damage?.debris.spawn({
        position: pos.clone(),
        quaternion: q.clone(),
        half: new THREE.Vector3(BOX.len / 2, HALF_CONTAINER, BOX.w / 2),
        shape: 'box',
        look: 'paint',
        color,
        velocity: vel.clone(),
        mass: 9000,
        life: 14,
        collide: 'full',
        settle: 'rubble',
      });
      return;
    }
    const w = ctx.physics.world;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: (Math.random() - 0.5) * 0.8, y: (Math.random() - 0.5) * 0.6, z: (Math.random() - 0.5) * 0.8 })
        .setCcdEnabled(true),
    );
    const col = w.createCollider(
      RAPIER.ColliderDesc.cuboid(BOX.len / 2, HALF_CONTAINER, BOX.w / 2).setMass(9000).setFriction(0.7).setRestitution(0.08).setCollisionGroups(groups(G.DEBRIS)),
      body,
    );
    ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
    slot.body = body;
    slot.active = true;
    slot.t = 0;
    slot.wet = 0;
    slot.splashed = false;
    S.batch?.setColorAt(slot.inst, _c.set(color));
    S.show(slot.inst);
    this.stats.poolUsed = this.pool.filter((p) => p.active).length;
  }

  private release(p: PoolBox): void {
    if (p.body) this.S.ctx.physics.removeBody(p.body);
    p.body = null;
    p.active = false;
    this.S.hide(p.inst);
  }

  /** Buoyancy: containers float high, then flood and sink over ~40 s; drag in the water. */
  private poolStep(dt: number): void {
    const ctx = this.S.ctx;
    for (const p of this.pool) {
      if (!p.active || !p.body) continue;
      p.t += dt;
      const t = p.body.translation(_rt);
      const sub = Math.min(1, Math.max(0, (0.6 - (t.y - HALF_CONTAINER)) / BOX.h));
      if (sub > 0) {
        if (!p.splashed) {
          p.splashed = true;
          const v = p.body.linvel(_rv);
          ctx.fx.splash?.({ position: new THREE.Vector3(t.x, 0.2, t.z), velocity: new THREE.Vector3(v.x, Math.min(-3, v.y), v.z), size: 3.2 });
        }
        p.wet += dt;
        const flood = Math.max(0, 1 - p.wet / 40);
        const lift = 9000 * 9.81 * sub * (0.55 + 1.6 * flood); // floats while dry inside, then sinks
        p.body.applyImpulse({ x: 0, y: lift * dt, z: 0 }, true);
        const v = p.body.linvel(_rv);
        const k = Math.min(1, 1.6 * sub * dt);
        p.body.setLinvel({ x: v.x * (1 - k), y: v.y * (1 - k * 1.5), z: v.z * (1 - k) }, true);
        const a = p.body.angvel(_ra);
        p.body.setAngvel({ x: a.x * (1 - k), y: a.y * (1 - k), z: a.z * (1 - k) }, true);
      }
      if (t.y < -9 || t.y < groundY(ctx, t.x, t.z) - 4) this.release(p);
    }
  }

  restoreBlock(b: Block): void {
    if (!b.spilled) return;
    const S = this.S;
    b.spilled = false;
    S.removeCollider(b.col);
    b.col = null;
    this.blockBody(b);
    for (const ids of b.inst) for (const id of ids) S.show(id);
    if (b.handle?.dead) b.handle.restore();
  }

  restoreAll(): void {
    for (const c of this.cranes) this.restoreCrane(c);
    for (const b of this.blocks) this.restoreBlock(b);
    for (const p of this.pool) if (p.active) this.release(p);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    const S = this.S;
    const batch = S.batch;
    if (!batch) return;
    for (const c of this.cranes) {
      if (c.state === 1) {
        const th = c.thPrev + (c.th - c.thPrev) * alpha;
        this.poseAt(c, th, _w, _qa);
        _ma.compose(_v3.set(_w.x - S.rx, _w.y, _w.z - S.rz), _qa, _s3.set(1, 1, 1));
        for (const id of c.inst) batch.setMatrixAt(id, _ma);
        const hp = hangingContainerPos(CRANE.gauge, CRANE.outreach);
        _mb.makeTranslation(0, hp.y, hp.z).premultiply(_ma);
        batch.setMatrixAt(c.hang, _mb);
        // warning lights ride along
        _v3.set(0, CRANE.apex + 0.4, -3).applyMatrix4(_ma);
        S.setBulb(c.bulbApex, _v3.x, _v3.y, _v3.z);
        _v3.set(0, CRANE.boomY + 0.6, CRANE.gauge / 2 + 2 + CRANE.outreach - 0.6).applyMatrix4(_ma);
        S.setBulb(c.bulbTip, _v3.x, _v3.y, _v3.z);
      } else if (c.state === 2) {
        c.settleT += dt;
        let moving = false;
        for (let k = 0; k < SEG; k++) {
          const b = c.bodies[k];
          if (!b.isDynamic()) continue;
          if (b.isSleeping() && c.settleT > 2) continue;
          moving = true;
          const t = b.translation(_rt);
          const r = b.rotation(_rq);
          _ma.compose(_v3.set(t.x - S.rx, t.y, t.z - S.rz), _qa.set(r.x, r.y, r.z, r.w), _s3.set(1, 1, 1));
          batch.setMatrixAt(c.inst[k], _ma);
          // no terrain collider out here (the player is far): rest on the analytic ground, then freeze
          const g = groundY(S.ctx, t.x, t.z);
          if (t.y < g - 3 || c.settleT > 25) {
            if (t.y < g - 3) b.setTranslation({ x: t.x, y: g + 1, z: t.z }, true);
            b.setBodyType(RAPIER.RigidBodyType.Fixed, true);
          }
        }
        if (!moving && c.settleT > 30) c.settleT = 30;
      }
    }
    for (const p of this.pool) {
      if (!p.active || !p.body) continue;
      const t = p.body.translation(_rt);
      const r = p.body.rotation(_rq);
      _qa.set(r.x, r.y, r.z, r.w);
      _ma.compose(_v3.set(t.x - S.rx, t.y, t.z - S.rz), _qa, _s3.set(1, 1, 1));
      _mb.makeTranslation(0, -HALF_CONTAINER, 0).premultiply(_ma);
      batch.setMatrixAt(p.inst, _mb);
    }
  }

  dispose(): void {
    const ctx = this.S.ctx;
    for (const c of this.cranes) {
      c.handle?.unregister();
      for (const b of c.bodies) ctx.physics.removeBody(b);
      c.bodies.length = 0;
    }
    for (const b of this.blocks) b.handle?.unregister();
    for (const p of this.pool) if (p.body) ctx.physics.removeBody(p.body);
  }

  /** Crane states for the `cranes` command / agent state. */
  states(): { crane: number; state: string; deg: number }[] {
    return this.cranes.map((c) => ({ crane: c.i + 1, state: c.state === 0 ? 'standing' : c.state === 1 ? 'toppling' : 'down', deg: Math.round((c.th * 180) / Math.PI) }));
  }
}

const _c = new THREE.Color();
