import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { crunch, rumble } from '../heavy/sfx';
import { COLOSSUS } from './config';
import { DIM, rangeView, type GroupName } from './geo';
import type { Machine } from './Machine';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _t1 = new THREE.Matrix4();
const _rv = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

/** Collapse pieces: name → its group (frame) in the LOD0 geometry. */
export const PIECES: [string, GroupName][] = [
  ['crawlerFL', 'base'], ['crawlerFR', 'base'], ['crawlerR', 'base'], ['frame', 'base'], ['discharge', 'base'],
  ['deck', 'upper'], ['mast', 'upper'], ['cwboom', 'upper'], ['boom', 'boom'],
];

export interface PieceDef {
  name: string;
  group: GroupName;
  geo: THREE.BufferGeometry;
  /** Centre + half of the piece in its group frame. */
  c: THREE.Vector3;
  h: THREE.Vector3;
}

interface Piece {
  def: PieceDef;
  body: RAPIER.RigidBody | null;
  obj: THREE.Group;
  prevVy: number;
  landed: boolean;
  age: number;
}

/**
 * T6-N03 · X on the Colossus (or two crawler groups dead, the mast, the counterweight boom): the crawler groups give
 * way (sag), the 14 000 t lattice leans about its downhill crawler edge on a hinge (θ'' = g/L · sin(θ + θ0), the
 * kinematic body follows so it shoves what it leans on), and past `releaseDeg` it splits into 9 dynamic pieces
 * (momentum = ω × r from the hinge) + the runaway wheel, in slow-mo (0.35 for 3 real s), cables whipping. Every
 * piece's landing = D01 crush along it, a dust ring, the first big one an F02 shockwave + the director's beat. Pieces
 * are tracked `bury: true`: the wreck becomes graveyard rubble. R brings the machine back whole.
 */
export class Collapse {
  phase = 0;
  private t = 0;
  side = 1;
  private theta = 0;
  private thetaV = 0;
  private readonly pivot = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  readonly pieces: Piece[] = [];
  private bigDone = false;
  slowReal = 0;
  whipT = -1;

  constructor(private ctx: GameContext, private m: Machine, private defs: PieceDef[], private mat: THREE.Material, private spawnRunaway: (fromCollapse: { v: THREE.Vector3; w: number }) => void) {}

  get active(): boolean {
    return this.phase > 0;
  }

  get fallen(): boolean {
    return this.phase >= 3;
  }

  start(side: number): string {
    if (this.phase > 0) return 'error: already collapsing';
    const m = this.m;
    if (m.disabled) return 'error: no Colossus';
    this.side = side || (m.roll > 0.01 ? 1 : m.roll < -0.01 ? -1 : Math.random() < 0.5 ? 1 : -1);
    this.phase = 1;
    this.t = 0;
    this.theta = 0;
    this.thetaV = 0;
    this.bigDone = false;
    m.speed = 0;
    m.wheelOn = false;
    m.boomDropped = true;
    const ctx = this.ctx;
    m.baseCenter(_p);
    rumble(ctx, _p, 1);
    ctx.events.emit('toast', { text: '⚠️ THE COLOSSUS IS GOING OVER', ms: 2600 });
    ctx.events.emit('colossus.collapse', { position: _p.clone() });
    ctx.events.emit('vibrate', { pattern: [120, 60, 220] });
    return `the Colossus goes over to the ${this.side > 0 ? 'left' : 'right'}`;
  }

  fixedUpdate(dt: number): void {
    const m = this.m;
    if (this.phase === 1) {
      // the crawler groups give way one after another
      this.t += dt;
      const C = COLOSSUS.collapse;
      const k = Math.min(1, this.t / C.sagS);
      m.sagRoll = -this.side * 3.5 * D2R * k;
      if (Math.random() < 0.3) {
        const c = DIM.crawlers[(Math.random() * 3) | 0];
        _p.set(c.x, 2, c.z).applyMatrix4(m.rootM);
        emitPuff(this.ctx, _p, UP, 3, 0.7, 5, 4);
      }
      if (this.t >= C.sagS) {
        this.phase = 2;
        this.t = 0;
        // hinge: the outer crawler edge on the fall side, along the machine's length
        _p.set(this.side * (Math.abs(DIM.crawlers[0].x) + DIM.crawlerHalf.x), 0, 0).applyMatrix4(m.rootM);
        this.pivot.copy(_p);
        this.axis.set(0, 0, 1).transformDirection(m.rootM);
        this.thetaV = 0.02;
      }
      return;
    }
    if (this.phase === 2) {
      this.t += dt;
      const g = 9.81, L = 30, th0 = 0.1;
      this.thetaV += (g / L) * Math.sin(this.theta + th0) * dt;
      this.theta += this.thetaV * dt;
      m.hingeOn = true;
      // falling toward +X (side +1) = rotation about +Z by a negative angle
      _q.setFromAxisAngle(this.axis, -this.side * this.theta);
      m.hingeM.makeTranslation(this.pivot.x, this.pivot.y, this.pivot.z).multiply(_m.makeRotationFromQuaternion(_q)).multiply(_t1.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z));
      if (this.theta >= COLOSSUS.collapse.releaseDeg * D2R) this.release();
      return;
    }
    if (this.phase === 3) {
      this.t += dt;
      for (const pc of this.pieces) this.watch(pc, dt);
    }
  }

  private release(): void {
    const ctx = this.ctx;
    const m = this.m;
    m.composeFrames();
    this.phase = 3;
    this.t = 0;
    const world = ctx.physics.world;
    const C = COLOSSUS.collapse;
    _a.copy(this.axis).multiplyScalar(-this.side * this.thetaV); // ω
    const fwdV = m.speed;
    for (const def of this.defs) {
      const frame = def.group === 'base' ? m.rootM : def.group === 'upper' ? m.upperM : m.boomM;
      _m.copy(frame).multiply(_t1.makeTranslation(def.c.x, def.c.y, def.c.z));
      _m.decompose(_p, _q, _s);
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(_p.x, _p.y, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setLinearDamping(0.05).setAngularDamping(0.15),
      );
      const col = world.createCollider(
        RAPIER.ColliderDesc.cuboid(def.h.x * 0.9, def.h.y * 0.9, def.h.z * 0.9).setDensity(C.density).setFriction(0.8).setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.DEBRIS)), // pieces overlap at release: never against each other
        body,
      );
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { colossus: def.name } });
      // v = ω × (r − pivot) + the crawl
      _v.subVectors(_p, this.pivot);
      _v.crossVectors(_a, _v);
      _v.x += Math.sin(m.yaw) * fwdV;
      _v.z += Math.cos(m.yaw) * fwdV;
      body.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
      body.setAngvel({ x: _a.x, y: _a.y, z: _a.z }, true);
      const obj = new THREE.Group();
      obj.name = `colossus.piece.${def.name}`;
      obj.userData.owner = 'colossus';
      const mesh = new THREE.Mesh(def.geo, this.mat);
      mesh.position.copy(def.c).multiplyScalar(-1);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      obj.add(mesh);
      obj.position.copy(_p);
      obj.quaternion.copy(_q);
      ctx.engine.scene.add(obj);
      const pc: Piece = { def, body, obj, prevVy: _v.y, landed: false, age: 0 };
      this.pieces.push(pc);
      ctx.physicsBudget.track(body, {
        owner: 'colossus', priority: 3, mesh: obj, bury: true,
        onRemove: () => {
          pc.body = null;
          obj.removeFromParent();
        },
      });
    }
    // the wheel rolls off on its own
    if (!m.wheelGone) {
      _p.set(0, 0, 0).applyMatrix4(m.wheelM);
      _v.subVectors(_p, this.pivot);
      _v.crossVectors(_a, _v);
      this.spawnRunaway({ v: _v.clone(), w: 0.4 });
    }
    m.killSilent();
    m.setEnabled(false);
    m.vis.root.visible = false;
    m.hingeOn = false;
    // slow-mo, the director, cables whip
    ctx.game.holdTimeScale('colossus', C.slowmo);
    this.slowReal = C.slowS;
    this.whipT = 0;
    const mast = this.pieces.find((p) => p.def.name === 'mast');
    m.baseCenter(_p);
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 2.8, kind: 'collapse', subject: mast?.obj ?? null, radius: 120 });
    rumble(ctx, _p, 1.4);
  }

  /** A piece's landing: a big drop in its fall speed. */
  private watch(pc: Piece, dt: number): void {
    const b = pc.body;
    if (!b || pc.landed) return;
    pc.age += dt;
    const v = b.linvel(_rv);
    const hit = pc.prevVy < -4 && v.y > pc.prevVy * 0.45;
    pc.prevVy = v.y;
    if (!hit) {
      if (pc.age > 9) pc.landed = true;
      return;
    }
    pc.landed = true;
    const ctx = this.ctx;
    const t = b.translation(_rt);
    _p.set(t.x, t.y, t.z);
    const h = pc.def.h;
    const size = Math.max(h.x, h.y, h.z);
    const r = THREE.MathUtils.clamp(size * 0.7, 6, 32);
    try {
      ctx.damage?.apply({ position: _p, radius: r, impulse: 70, kind: 'crush', source: 'colossus.collapse', noDedupe: true, falloff: 'smooth' });
    } catch {
      /* damage */
    }
    emitDustRing(ctx, _p, r, 16, 9, 0.72, 4.5);
    try {
      ctx.fx.dust(_p, 3, '#cfc6b8');
    } catch {
      /* fx */
    }
    crunch(ctx, _p, 1.3);
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(_p);
    if (d < 900) ctx.cameraRig.shake(Math.min(1, 0.3 + size / 80) * (1 - d / 900), 1.2);
    if (!this.bigDone && size > 25) {
      this.bigDone = true;
      rumble(ctx, _p, 1.5);
      const sw = (ctx.features as unknown as Record<string, { spawn?: (o: Record<string, unknown>) => number } | undefined>).shockwave;
      try {
        sw?.spawn?.({ position: _p.clone(), tier: 'huge', source: 'colossus' });
      } catch {
        /* optional */
      }
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 2.4, kind: 'collapse', radius: 100 });
      ctx.events.emit('vibrate', { pattern: [90, 50, 260] });
      ctx.events.emit('toast', { text: '💥 THE COLOSSUS IS DOWN', ms: 2400 });
    }
  }

  /** Per frame: piece meshes at their bodies, slow-mo release (real time). */
  render(realDt: number): void {
    for (const pc of this.pieces) {
      const b = pc.body;
      if (!b) continue;
      const t = b.translation(_rt);
      const r = b.rotation(_rq);
      pc.obj.position.set(t.x, t.y, t.z);
      pc.obj.quaternion.set(r.x, r.y, r.z, r.w);
    }
    if (this.slowReal > 0) {
      this.slowReal -= realDt;
      if (this.slowReal <= 0) this.ctx.game.holdTimeScale('colossus', null);
    }
    if (this.whipT >= 0) {
      this.whipT += realDt;
      if (this.whipT > 4) this.whipT = -1;
    }
  }

  /** Mast-top world point of the fallen mast piece (cable whip anchor). */
  mastTop(out: THREE.Vector3): boolean {
    const pc = this.pieces.find((p) => p.def.name === 'mast');
    if (!pc || !pc.body) return false;
    out.set(0, DIM.mastTop.y, DIM.mastTop.z).sub(pc.def.c).applyQuaternion(pc.obj.quaternion).add(pc.obj.position);
    return true;
  }

  /** R: the wreck goes (bodies removed), the machine stands again. */
  restore(): void {
    const ctx = this.ctx;
    for (const pc of this.pieces) {
      const b = pc.body;
      pc.body = null;
      if (b) {
        ctx.physicsBudget.untrack(b);
        if (ctx.physics.world.getRigidBody(b.handle)) ctx.physics.removeBody(b);
      }
      pc.obj.removeFromParent();
    }
    this.pieces.length = 0;
    if (this.slowReal > 0) ctx.game.holdTimeScale('colossus', null);
    this.slowReal = 0;
    this.whipT = -1;
    this.phase = 0;
    this.theta = this.thetaV = 0;
    const m = this.m;
    m.hingeOn = false;
    m.sagRoll = 0;
    m.boomDropped = false;
    m.vis.root.visible = true;
  }

  originShift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    if (this.phase === 2) {
      _q.setFromAxisAngle(this.axis, -this.side * this.theta);
      this.m.hingeM.makeTranslation(this.pivot.x, this.pivot.y, this.pivot.z).multiply(_m.makeRotationFromQuaternion(_q)).multiply(_t1.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z));
    }
  }
}

/** The 9 collapse piece defs from the LOD0 group geometries + their vertex ranges. */
export function pieceDefs(lod0: Record<GroupName, THREE.BufferGeometry>, ranges: Record<GroupName, Record<string, [number, number]>>, box: (g: THREE.BufferGeometry, r: [number, number], c: THREE.Vector3, h: THREE.Vector3) => void): PieceDef[] {
  const out: PieceDef[] = [];
  for (const [name, group] of PIECES) {
    const r = ranges[group][name];
    if (!r || r[1] <= 0) continue;
    const c = new THREE.Vector3(), h = new THREE.Vector3();
    box(lod0[group], r, c, h);
    out.push({ name, group, geo: rangeView(lod0[group], r), c, h });
  }
  return out;
}
