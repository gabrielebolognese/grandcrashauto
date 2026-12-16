import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import { len3 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { HELI_CFG } from './config';

/**
 * P05 · flying rotor blades. When a rotor strikes something (or explodes) its blades shear off: each one becomes a
 * pooled Rapier box (0.25 × 0.06 × r, 60 kg) launched tangentially at 0.4 × tip speed with a 30 rad/s spin. For 2 s
 * every blade SLICES: each fixed step a ray along its long axis + a sweep along its motion; anything crossed takes a
 * D01 'impact' (lampposts, signs, trees, car roofs) and people in its path are knocked into C03 ragdolls. Then they
 * clatter down as debris and leave after `bladeLifeS`. One InstancedMesh (≤ 8), bodies ≤ 8.
 */

const CAP = 8;
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _v = new THREE.Vector3();
const _o = new THREE.Object3D();
const _gt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _gv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _gr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const RO = { x: 0, y: 0, z: 0 };
const RD = { x: 0, y: 0, z: 1 };
let RAY: RAPIER_T.Ray | null = null;
/** what a flying blade cuts: everything solid except its own fleet (players, planes) */
const SLICE_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.PLANE);

interface Slot {
  body: RAPIER_T.RigidBody | null;
  interp: BodyInterpolator;
  t: number;
  len: number;
  chord: number;
  lastCol: number;
  lastHitT: number;
  step: number;
}

export class Blades {
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BoxGeometry | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private slots: Slot[] = [];
  private next = 0;
  /** stats for the agent log */
  flown = 0;
  slices = 0;
  people = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < CAP; i++) this.slots.push({ body: null, interp: new BodyInterpolator(), t: 0, len: 1, chord: 0.5, lastCol: -1, lastHitT: -9, step: 0 });
  }

  init(): void {
    this.geo = new THREE.BoxGeometry(1, 1, 1);
    this.mat = new THREE.MeshStandardMaterial({ color: 0x2f3136, roughness: 0.6, metalness: 0.35 });
    this.mat.name = 'heli-blade';
    const mesh = new THREE.InstancedMesh(this.geo, this.mat, CAP);
    mesh.name = 'heli:blades';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'heli';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    try {
      warmMaterials(this.ctx, [{ material: this.mat, instanced: true, shadow: true }]);
    } catch {
      /* best effort */
    }
  }

  get live(): number {
    let n = 0;
    for (const s of this.slots) if (s.body) n++;
    return n;
  }

  /**
   * One blade from `hub` (LOCAL) along unit `dir` (in the disc), length `len`, chord, launched with `vel` (heli velocity
   * + tangential), spinning about `axis` at `spin` rad/s.
   */
  spawn(hub: THREE.Vector3, dir: THREE.Vector3, len: number, chord: number, vel: THREE.Vector3, axis: THREE.Vector3, spin: number): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    const s = this.slots[this.next];
    this.next = (this.next + 1) % CAP;
    if (s.body) this.ctx.physics.removeBody(s.body);
    _p.copy(hub).addScaledVector(dir, len * 0.5);
    // box long axis = local +Z along dir, flat in the disc
    _m.lookAt(_v.set(0, 0, 0), dir, axis);
    _q.setFromRotationMatrix(_m);
    const half = { x: chord / 2, y: 0.04, z: len / 2 };
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(_p.x, _p.y, _p.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setLinvel(vel.x, vel.y, vel.z)
      .setAngvel({ x: axis.x * spin, y: axis.y * spin, z: axis.z * spin })
      .setCcdEnabled(true)
      .setLinearDamping(0.05)
      .setAngularDamping(0.15);
    const body = world.createRigidBody(desc);
    const vol = 8 * half.x * half.y * half.z;
    const col = world.createCollider(
      RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z).setDensity(HELI_CFG.bladeMass / Math.max(0.01, vol)).setFriction(0.6).setRestitution(0.25)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS)),
      body,
    );
    this.ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
    s.body = body;
    s.interp.reset(body);
    s.t = 0;
    s.len = len;
    s.chord = chord;
    s.lastCol = -1;
    s.lastHitT = -9;
    s.step = 0;
    this.flown++;
  }

  fixed(dt: number): void {
    const cfg = HELI_CFG;
    const ctx = this.ctx;
    for (const s of this.slots) {
      const body = s.body;
      if (!body) continue;
      s.t += dt;
      s.step++;
      if (s.t > cfg.bladeLifeS) {
        ctx.physics.removeBody(body);
        s.body = null;
        continue;
      }
      if (s.t > cfg.bladeSliceS) continue;
      const t = body.translation(_gt);
      const lv = body.linvel(_gv);
      const r = body.rotation(_gr);
      const speed = len3(lv.x, lv.y, lv.z);
      if (speed < 6) continue; // lying still: no more cutting
      _q.set(r.x, r.y, r.z, r.w);
      _ax.set(0, 0, 1).applyQuaternion(_q);
      // ray 1: tip to tip along the blade (it spins: a different line every step)
      this.cut(s, t.x - _ax.x * s.len * 0.5, t.y - _ax.y * s.len * 0.5, t.z - _ax.z * s.len * 0.5, _ax.x, _ax.y, _ax.z, s.len, lv);
      // ray 2: the sweep of its centre this step
      const l = speed * dt * 1.3;
      this.cut(s, t.x, t.y, t.z, lv.x / speed, lv.y / speed, lv.z / speed, l, lv);
      // people in its way: C03 ragdolls (every 3rd step)
      if (s.step % 3 === 0) {
        const n = ctx.npcs.ragdollHit?.(t.x, t.y, t.z, cfg.sliceRadius, lv.x * 0.45, Math.abs(lv.y) * 0.3 + 3, lv.z * 0.45) ?? 0;
        if (n > 0) this.people += n;
      }
    }
  }

  private cut(s: Slot, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, len: number, lv: RAPIER_T.Vector): void {
    const ctx = this.ctx;
    const R = (RAY ??= new RAPIER.Ray(RO, RD));
    RO.x = ox;
    RO.y = oy;
    RO.z = oz;
    RD.x = dx;
    RD.y = dy;
    RD.z = dz;
    R.origin = RO;
    R.dir = RD;
    let hit: RAPIER_T.RayColliderHit | null = null;
    try {
      hit = ctx.physics.world.castRay(R, len, true, undefined, SLICE_GROUPS, undefined, s.body ?? undefined);
    } catch {
      hit = null;
    }
    if (!hit) return;
    const h = hit.collider.handle;
    if (h === s.lastCol && s.t - s.lastHitT < 0.3) return;
    s.lastCol = h;
    s.lastHitT = s.t;
    const cfg = HELI_CFG;
    const p = new THREE.Vector3(ox + dx * hit.timeOfImpact, oy + dy * hit.timeOfImpact, oz + dz * hit.timeOfImpact);
    const dir = new THREE.Vector3(lv.x, lv.y, lv.z).normalize();
    ctx.damage?.apply({ position: p, radius: cfg.sliceRadius, impulse: cfg.sliceImpulse, damage: cfg.sliceDamage, kind: 'impact', source: 'heli.blade', collider: h, dir });
    ctx.fx.sparks(p, _v.copy(dir).negate(), 1.4);
    this.slices++;
  }

  post(): void {
    for (const s of this.slots) if (s.body) s.interp.capture(s.body);
  }

  frame(alpha: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    let n = 0;
    const life = HELI_CFG.bladeLifeS;
    for (const s of this.slots) {
      if (!s.body) continue;
      s.interp.apply(_o, alpha);
      const fade = Math.min(1, Math.max(0.01, (life - s.t) / 0.6));
      _s.set(s.chord * fade, 0.08 * fade, s.len * fade);
      _m.compose(_o.position, _o.quaternion, _s);
      mesh.setMatrixAt(n++, _m);
    }
    mesh.count = n;
    if (n) mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    for (const s of this.slots) {
      if (s.body) this.ctx.physics.removeBody(s.body);
      s.body = null;
    }
    if (this.mesh) this.mesh.count = 0;
  }

  dispose(): void {
    this.clear();
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
  }
}
