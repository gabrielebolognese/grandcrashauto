import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { JUNK } from './config';
import { partObject } from './Visual';
import type { PartDef } from './parts';

/**
 * T6-N15 · Parts that tore off their bolts: each its own dynamic body (box, or a rolling cylinder for wheels) with the
 * part's own small meshes, tracked by the physics budget (bury: settled far away → graveyard rubble). Jets and
 * rockets keep firing on their own (CCD on, they explode on the first hard hit or when the burn ends), fuel tanks blow
 * up after a short fuse, balloons float away. Contact events of loose parts only matter for the thrusters.
 */

export interface LooseOpts {
  def: PartDef;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  vel: THREE.Vector3;
  ang: THREE.Vector3;
  /** seconds of thrust left (jets / rockets), 0 = inert */
  burn?: number;
  /** a fuel tank fuse (s), −1 = none */
  fuse?: number;
  /** no collision with the player car for this long (s) */
  ghost?: number;
}

export interface Loose {
  def: PartDef;
  body: RAPIER.RigidBody;
  col: RAPIER.Collider;
  obj: THREE.Group;
  age: number;
  burn: number;
  fuse: number;
  ghost: number;
  dead: boolean;
  /** a hard hit arrived (inside the physics drain): blow up on the next step */
  hit: boolean;
}

const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rt2 = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _pv = new THREE.Vector3();

const CYL_Q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);

/**
 * T6-N15-b · A balloon pops: a coral shred burst carried by the balloon's velocity, a puff, the bang (sound.ts).
 * Shared by the driven machine, parked machines and loose balloons.
 */
export function balloonPop(ctx: GameContext, at: THREE.Vector3, vel: THREE.Vector3 | null, sound: { pop(): void } | null): void {
  sound?.pop();
  try {
    ctx.fx.debrisBurst?.({ position: at, velocity: vel ?? _pv.set(0, 1, 0), count: 14, size: 0.14, kind: 'paper' });
    ctx.fx.dust(at, 0.25, '#ff8a7a');
  } catch {
    /* fx not ready */
  }
  ctx.events.emit('junkworks.pop', { position: at });
}

export class LooseParts {
  readonly list: Loose[] = [];
  private byCol = new Map<number, Loose>();
  /** flames of flying thrusters: positions + directions read by the system (fx trail) */
  burning = 0;
  /** T6-N15-b: the bang of a popping loose balloon (set by the system) */
  popSound: { pop(): void } | null = null;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.list.length;
  }

  spawn(o: LooseOpts): Loose {
    const { physics, engine } = this.ctx;
    while (this.list.length >= JUNK.maxDetached) this.remove(this.list[0], true);
    const d = o.def;
    const cell = JUNK.cell;
    const hx = Math.max(0.05, d.size[0] * cell * 0.5), hy = Math.max(0.05, d.size[1] * cell * 0.5), hz = Math.max(0.05, d.size[2] * cell * 0.5);
    const fast = d.kind === 'jet' || d.kind === 'rocket';
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(o.pos.x, o.pos.y, o.pos.z)
        .setRotation({ x: o.quat.x, y: o.quat.y, z: o.quat.z, w: o.quat.w })
        .setLinvel(o.vel.x, o.vel.y, o.vel.z)
        .setAngvel({ x: o.ang.x, y: o.ang.y, z: o.ang.z })
        .setLinearDamping(d.kind === 'balloon' ? 0.8 : 0.04)
        .setAngularDamping(d.kind === 'wheel' ? 0.05 : 0.3)
        .setCcdEnabled(fast || d.mass > 800),
    );
    let desc: RAPIER.ColliderDesc;
    if (d.kind === 'wheel') {
      const r = d.radius ?? hy;
      desc = RAPIER.ColliderDesc.cylinder(Math.max(0.05, hx * 0.9), r).setRotation({ x: CYL_Q.x, y: CYL_Q.y, z: CYL_Q.z, w: CYL_Q.w }).setFriction(1.4).setRestitution(0.25);
    } else if (d.kind === 'balloon') desc = RAPIER.ColliderDesc.ball(Math.max(0.3, hx)).setFriction(0.3).setRestitution(0.6);
    else desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setFriction(0.7).setRestitution(0.1);
    const ghost = o.ghost ?? 0.35;
    desc.setMass(Math.max(2, d.mass)).setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.NPC | (ghost > 0 ? 0 : G.PLAYER)));
    if (fast) desc.setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(Math.max(1, d.mass) * 6 * 60);
    // T6-N15-b: a loose balloon pops on (almost) any touch
    else if (d.kind === 'balloon') desc.setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(JUNK.balloonPopForce);
    const col = physics.world.createCollider(desc, body);
    physics.tag(col, { kind: 'debris', material: d.kind === 'wheel' ? 'plastic' : 'metal' });
    const obj = partObject(d);
    obj.position.copy(o.pos);
    obj.quaternion.copy(o.quat);
    obj.userData.owner = 'junkworks';
    engine.scene.add(obj);
    const L: Loose = { def: d, body, col, obj, age: 0, burn: o.burn ?? 0, fuse: o.fuse ?? -1, ghost, dead: false, hit: false };
    this.list.push(L);
    this.byCol.set(col.handle, L);
    this.ctx.physicsBudget.track(body, {
      owner: 'junkworks',
      priority: fast && L.burn > 0 ? 6 : 1,
      mesh: obj,
      bury: true,
      onRemove: () => this.forget(L),
    });
    return L;
  }

  /** The budget removed it (or we did): drop refs + the mesh (shared geometry / materials stay). */
  private forget(L: Loose): void {
    if (L.dead) return;
    L.dead = true;
    this.byCol.delete(L.col.handle);
    const i = this.list.indexOf(L);
    if (i >= 0) this.list.splice(i, 1);
    L.obj.removeFromParent();
  }

  private remove(L: Loose, body: boolean): void {
    if (L.dead) return;
    this.forget(L);
    if (body) {
      const w = this.ctx.physics.world;
      if (w.getRigidBody(L.body.handle)) this.ctx.physics.removeBody(L.body);
    }
  }

  /** A hard contact on a flying thruster: it blows up. A balloon touching anything pops (next step). */
  onContact(handle: number): boolean {
    const L = this.byCol.get(handle);
    if (!L || L.age < 0.3 || (L.def.kind !== 'jet' && L.def.kind !== 'rocket' && L.def.kind !== 'balloon')) return false;
    L.hit = true;
    return true;
  }

  private pop(L: Loose): void {
    const t = L.body.translation(_rt);
    const lv = L.body.linvel(_rt2);
    _p.set(t.x, t.y, t.z);
    balloonPop(this.ctx, _p, _v.set(lv.x, lv.y, lv.z), this.popSound);
    this.remove(L, true);
  }

  private blow(L: Loose, tier: 'small' | 'medium'): void {
    const t = L.body.translation(_rt);
    const at = new THREE.Vector3(t.x, t.y, t.z);
    const lv = L.body.linvel(_rt);
    const fx = this.ctx.fx as { blast?: (o: { position: THREE.Vector3; velocity?: THREE.Vector3; tier?: 'small' | 'medium' | 'huge'; radius?: number; impulse?: number; source?: string }) => unknown };
    const r = L.def.kind === 'tank' ? JUNK.tankBlast : tier === 'medium' ? 7 : 4;
    if (fx.blast) fx.blast({ position: at, velocity: new THREE.Vector3(lv.x * 0.3, lv.y * 0.3, lv.z * 0.3), tier: L.def.kind === 'tank' ? 'medium' : tier, radius: r, source: `junkworks.${L.def.id}` });
    else {
      this.ctx.damage?.apply({ position: at, radius: r, impulse: r * 4, kind: 'explosion', source: `junkworks.${L.def.id}`, legacyEvent: true });
    }
    this.remove(L, true);
  }

  fixedUpdate(dt: number): void {
    this.burning = 0;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const L = this.list[i];
      const b = L.body;
      if (!this.ctx.physics.world.getRigidBody(b.handle)) {
        this.forget(L);
        continue;
      }
      L.age += dt;
      if (L.hit) {
        if (L.def.kind === 'balloon') this.pop(L);
        else this.blow(L, 'medium');
        continue;
      }
      if (L.ghost > 0 && (L.ghost -= dt) <= 0) L.col.setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLAYER));
      const k = L.def.kind;
      if ((k === 'jet' || k === 'rocket') && L.burn > 0) {
        L.burn -= dt;
        this.burning++;
        const r = b.rotation(_rq);
        _q.set(r.x, r.y, r.z, r.w);
        _v.set(0, 0, 1).applyQuaternion(_q).multiplyScalar((L.def.thrust ?? 0) * JUNK.thrustScale * dt * (L.def.kind === 'rocket' ? 0.5 : 0.35));
        _imp.x = _v.x;
        _imp.y = _v.y;
        _imp.z = _v.z;
        b.applyImpulse(_imp, true);
        if (L.burn <= 0 && k === 'rocket') {
          this.blow(L, 'small');
          continue;
        }
      } else if (k === 'balloon') {
        _imp.x = 0;
        _imp.y = JUNK.balloonLift * dt;
        _imp.z = 0;
        b.applyImpulse(_imp, true);
        if (L.age > 25) {
          this.pop(L); // high enough: the air is thin up there
          continue;
        }
      }
      if (L.fuse >= 0 && (L.fuse -= dt) < 0) this.blow(L, 'medium');
    }
  }

  /** Mesh poses from the bodies, flame sparks behind flying thrusters. */
  update(): void {
    let n = 0;
    for (const L of this.list) {
      const t = L.body.translation(_rt);
      const r = L.body.rotation(_rq);
      L.obj.position.set(t.x, t.y, t.z);
      L.obj.quaternion.set(r.x, r.y, r.z, r.w);
      if (L.burn > 0 && (L.def.kind === 'jet' || L.def.kind === 'rocket') && n++ < 6) {
        _v.set(0, 0, -1).applyQuaternion(L.obj.quaternion);
        _p.copy(L.obj.position).addScaledVector(_v, L.def.size[2] * JUNK.cell * 0.55);
        try {
          this.ctx.fx.sparks(_p, _v, 0.6);
        } catch {
          /* fx not ready */
        }
      }
    }
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(this.list[i], true);
  }

  originShift(): void {
    /* bodies + top-level meshes are shifted by core; nothing cached here */
  }

  /** The nearest loose part's position (LOCAL) within r, for commands / the camera. */
  nearest(at: THREE.Vector3, out: THREE.Vector3): boolean {
    let best = Infinity;
    for (const L of this.list) {
      const t = L.body.translation(_rt);
      const d = (t.x - at.x) ** 2 + (t.y - at.y) ** 2 + (t.z - at.z) ** 2;
      if (d < best) (best = d), out.set(t.x, t.y, t.z);
    }
    return best < Infinity;
  }
}


