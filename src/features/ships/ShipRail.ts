import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructiblePart } from '../damage/types';
import { SHIPS_CFG } from './config';
import type { ShipVisualImpl } from './models/visual';
import type { ShipTemplate } from './models/template';
import type { ShipTypeId } from './types';

const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();

/** What a rail ship follows: its record's ABSOLUTE pose, speed and still-water level. */
export interface RailSource {
  id: string;
  type: ShipTypeId;
  ax: number;
  az: number;
  yaw: number;
  v: number;
  vTop: number;
  level: number;
  turn: number;
}

/**
 * SH01 · a near ship on rails: ONE kinematic body (convex hull per hull section + cuboids for the superstructure,
 * G.WORLD membership like every moving structure, so cars, planes, debris and ragdolls hit it like a moving cliff and
 * can ride its decks) that follows its record exactly, plus heave / pitch / roll from the live wave height at the
 * bow, stern and both sides (smoothed with τ ∝ √L), a slow natural roll, planing trim for the small boats and a heel
 * into turns. SH02 swaps the rail for real dynamics. D01: one destructible (hull sections as parts) → 'ships.hit'.
 */
export class ShipRail {
  body: RAPIER_T.RigidBody | null = null;
  readonly colliders: RAPIER_T.Collider[] = [];
  handle: DestructibleHandle | null = null;
  readonly prevP = new THREE.Vector3();
  readonly curP = new THREE.Vector3();
  readonly prevQ = new THREE.Quaternion();
  readonly curQ = new THREE.Quaternion();
  heave = 0;
  pitch = 0;
  roll = 0;
  private t = Math.random() * 100;
  private readonly L: number;
  private readonly B: number;
  /** LOCAL velocity estimate (m/s) */
  readonly vel = new THREE.Vector3();

  constructor(private ctx: GameContext, readonly visual: ShipVisualImpl, readonly tpl: ShipTemplate, readonly src: RailSource) {
    this.L = tpl.spec.L;
    this.B = tpl.spec.B;
    this.pose(0, this.curP, this.curQ);
    this.prevP.copy(this.curP);
    this.prevQ.copy(this.curQ);
    this.buildBody();
    this.register();
    visual.root.position.copy(this.curP);
    visual.root.quaternion.copy(this.curQ);
    visual.root.updateMatrixWorld(true);
  }

  private buildBody(): void {
    const { ctx, tpl } = this;
    const w = ctx.physics.world;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(this.curP.x, this.curP.y, this.curP.z)
        .setRotation({ x: this.curQ.x, y: this.curQ.y, z: this.curQ.z, w: this.curQ.w }),
    );
    body.userData = { ship: this.src.id };
    this.body = body;
    const grp = groups(G.WORLD);
    for (const c of tpl.colliders) {
      let desc: RAPIER_T.ColliderDesc | null = null;
      if (c.points) desc = RAPIER.ColliderDesc.convexHull(c.points);
      if (!desc && c.box) desc = RAPIER.ColliderDesc.cuboid(c.box.h.x, c.box.h.y, c.box.h.z).setTranslation(c.box.c.x, c.box.c.y, c.box.c.z);
      if (!desc && c.points) {
        // degenerate hull: its bounding box
        const b = new THREE.Box3();
        for (let i = 0; i < c.points.length; i += 3) b.expandByPoint(_v.set(c.points[i], c.points[i + 1], c.points[i + 2]));
        const h = b.getSize(new THREE.Vector3()).multiplyScalar(0.5);
        const m = b.getCenter(new THREE.Vector3());
        desc = RAPIER.ColliderDesc.cuboid(Math.max(0.05, h.x), Math.max(0.05, h.y), Math.max(0.05, h.z)).setTranslation(m.x, m.y, m.z);
      }
      if (!desc) continue;
      desc.setFriction(0.9).setRestitution(0.05).setCollisionGroups(grp);
      const col = w.createCollider(desc, body);
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { ship: this.src.id, part: tpl.parts[c.part]?.name ?? '' } });
      this.colliders.push(col);
    }
  }

  private register(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const tpl = this.tpl;
    const parts: DestructiblePart[] = tpl.parts.map((p) => ({ offset: p.boxCenter.clone(), half: p.halfExtents.clone(), hp: Infinity, material: 'metal' }));
    const top = tpl.topY;
    const bot = tpl.hull.keelY.length ? Math.min(...tpl.hull.keelY) : -tpl.spec.T;
    const half = new THREE.Vector3(tpl.spec.deckB / 2, (top - bot) / 2, tpl.spec.L / 2);
    _c.copy(this.curP);
    const src = this.src;
    try {
      this.handle = D.register({
        kind: 'ship',
        material: 'metal',
        center: _c,
        half,
        yaw: src.yaw,
        hp: Infinity,
        parts,
        colliders: this.colliders.map((c) => c.handle),
        owner: this,
        height: top - bot,
        onHit: (_h, hit) => {
          const p = hit.point;
          this.ctx.events.emit('ships.hit', { id: src.id, type: src.type, part: hit.part, point: p, amount: hit.amount, kind: hit.input.kind });
        },
      });
    } catch (err) {
      console.warn('[ships] damage register failed', err);
      this.handle = null;
    }
  }

  /** Target pose from the record + smoothed wave response (LOCAL). */
  private pose(dt: number, outP: THREE.Vector3, outQ: THREE.Quaternion): void {
    const { ctx, src, tpl } = this;
    const off = ctx.origin.offset;
    const x = src.ax - off.x;
    const z = src.az - off.z;
    const fx = Math.sin(src.yaw);
    const fz = Math.cos(src.yaw);
    const env = ctx.env;
    const lvl = src.level;
    let hb = 0;
    let hs = 0;
    let hp = 0;
    let hst = 0;
    let hc = 0;
    if (env.waveHeightAt) {
      const a = this.L * 0.42;
      const b = this.B * 0.4;
      hc = env.waveHeightAt(x, z, lvl);
      hb = env.waveHeightAt(x + fx * a, z + fz * a, lvl);
      hs = env.waveHeightAt(x - fx * a, z - fz * a, lvl);
      hp = env.waveHeightAt(x + fz * b, z - fx * b, lvl);
      hst = env.waveHeightAt(x - fz * b, z + fx * b, lvl);
    }
    const tHeave = (hc * 2 + hb + hs + hp + hst) / 6;
    const tPitch = Math.atan2(hb - hs, this.L * 0.84);
    const tRoll = Math.atan2(hp - hst, this.B * 0.8);
    const tau = SHIPS_CFG.waveTau * Math.sqrt(this.L);
    const k = 1 - Math.exp(-dt / Math.max(0.05, tau));
    this.heave += (tHeave - this.heave) * k;
    this.pitch += (tPitch - this.pitch) * k;
    this.roll += (tRoll - this.roll) * k;
    this.t += dt;
    // natural roll + planing trim + heel in turns
    const small = this.L < 20;
    const rollAmp = (SHIPS_CFG.rollDeg * Math.PI) / 180 * (small ? 1.6 : 40 / (40 + this.L * 0.1));
    const period = 2.2 + Math.sqrt(this.B) * 1.9;
    const nat = Math.sin((this.t * Math.PI * 2) / period) * rollAmp;
    const sp = src.vTop > 0 ? Math.min(1, Math.abs(src.v) / src.vTop) : 0;
    const plane = small ? sp * (0.075 - 0.03 * sp) : 0;
    const lift = small ? sp * 0.22 : 0;
    const heel = Math.max(-0.12, Math.min(0.12, -src.turn * Math.abs(src.v) * (small ? 0.05 : 0.02)));
    outP.set(x, lvl + this.heave + lift - tpl.waterlineY, z);
    _e.set(-(this.pitch + plane), src.yaw, this.roll + nat + heel, 'YXZ');
    outQ.setFromEuler(_e);
  }

  /** Fixed step: move the kinematic body to this step's pose. */
  step(dt: number): void {
    const b = this.body;
    if (!b) return;
    this.prevP.copy(this.curP);
    this.prevQ.copy(this.curQ);
    this.pose(dt, this.curP, this.curQ);
    if (dt > 0) this.vel.subVectors(this.curP, this.prevP).multiplyScalar(1 / dt);
    b.setNextKinematicTranslation(this.curP);
    b.setNextKinematicRotation(this.curQ);
  }

  /** Render: interpolate the visual between the last two steps; D01 pose (≤ 1 / frame). */
  render(alpha: number): void {
    const r = this.visual.root;
    r.position.lerpVectors(this.prevP, this.curP, alpha);
    r.quaternion.slerpQuaternions(this.prevQ, this.curQ, alpha);
    if (this.handle && !this.handle.dead) this.handle.setPose(r.position, this.src.yaw);
  }

  /** Floating origin: cached LOCAL poses move with the world (the body itself is shifted by core). */
  shift(dx: number, dz: number): void {
    this.prevP.x -= dx;
    this.prevP.z -= dz;
    this.curP.x -= dx;
    this.curP.z -= dz;
  }

  /** LOCAL point of a root-space offset (current pose). */
  toWorld(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(local).applyQuaternion(this.curQ).add(this.curP);
  }

  /** Is a LOCAL point inside the hull's deck footprint (± margin)? → its ship-frame coordinates in `out`. */
  frame(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    _q.copy(this.curQ).invert();
    return out.copy(p).sub(this.curP).applyQuaternion(_q);
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    try {
      this.handle?.unregister();
    } catch {
      /* already gone */
    }
    this.handle = null;
    if (this.body) {
      try {
        w.removeRigidBody(this.body);
      } catch {
        /* removed */
      }
    }
    this.body = null;
    this.colliders.length = 0;
    void _p;
    void _d;
  }
}
