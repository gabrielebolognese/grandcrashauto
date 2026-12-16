import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { trunkRadius, type TitanLayout, type TitanSite } from '../../terrain/titans/gen';
import { Geo, KIND_BARK, KIND_PLAIN } from '../../terrain/titans/mesh';
import type { DestructibleHandle } from '../damage/types';
import { len2 } from '../../core/math';

/**
 * B16 · The cargo lift (city titans): a 60 × 30 m platform on four cables, running up the outside of the canopy city
 * at 15 m/s between the lowest ring deck and the crown platform (gangways at both stations, a gantry arm above).
 * Kinematic body: park a car on it and it carries you up (it comes down when you wait at the bottom station, leaves
 * 4 s after you roll on). Cut its cables (any big hit on them, `lift cut`, or its titan falling) and it drops.
 * Titan frame (relative to the base, world axes); the host passes the LOCAL base every frame.
 */

const SPEED = 15;
const WAIT = 10;
const HW = 30; // tangential half length
const HD = 15; // radial half depth

export interface LiftHost {
  landShow(pos: THREE.Vector3, size: number, k: number): void;
  sfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void;
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _v3 = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

export class CargoLift {
  readonly az: number;
  readonly rho: number;
  readonly yBot: number;
  readonly yTop: number;
  readonly yGantry: number;
  /** waitBot · up · waitTop · down · falling · crashed */
  state = 'waitBot';
  y: number;
  private t = WAIT;
  private vy = 0;
  private tilt = 0;
  /** The platform moved this frame (the near titan rewrites its instances). */
  moved = false;
  private body: RAPIER.RigidBody | null = null;
  private stat: RAPIER.RigidBody | null = null;
  private handle: DestructibleHandle | null = null;
  private onboardT = 0;
  private readonly yaw: number;

  constructor(private ctx: GameContext, private material: THREE.Material, private host: LiftHost, readonly site: TitanSite, readonly layout: TitanLayout, roadEndAz: number) {
    const rings = layout.decks.filter((d) => d.kind === 'ring' || d.kind === 'top');
    const bot = rings.reduce((a, b) => (b.y < a.y ? b : a));
    const top = rings.reduce((a, b) => (b.y > a.y ? b : a));
    this.yBot = bot.y;
    this.yTop = top.y;
    this.yGantry = top.y + 70;
    this.rho = Math.max(...rings.map((d) => d.r)) + HD + 14;
    // the clearest azimuth: away from limbs crossing the shaft's height and from the road's arrival
    let best = 0;
    let bestScore = -Infinity;
    for (let k = 0; k < 24; k++) {
      const a = site.yaw + (k / 24) * Math.PI * 2;
      let score = Math.PI;
      for (const l of layout.limbs) {
        if (l.y < this.yBot - 80 || l.y > this.yGantry + 40) continue;
        let d = a - l.az;
        d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
        score = Math.min(score, Math.abs(d));
      }
      let dr = a - roadEndAz;
      dr -= Math.round(dr / (Math.PI * 2)) * Math.PI * 2;
      if (Math.abs(dr) < 0.9) score -= 0.5;
      if (score > bestScore) {
        bestScore = score;
        best = a;
      }
    }
    this.az = best;
    this.yaw = best; // local X along the tangent, local +Z out (Ry(az) · X = (cos az, 0, −sin az))
    this.y = this.yBot;
  }

  /** Bottom station deck point (titan frame) + heading toward the platform (deg): `lift go`. */
  station(out: THREE.Vector3): number {
    const rings = this.layout.decks.filter((d) => d.kind === 'ring');
    const bot = rings.reduce((a, b) => (b.y < a.y ? b : a));
    const r = bot.r - 12;
    out.set(Math.sin(this.az) * r, this.yBot, Math.cos(this.az) * r);
    return (((this.az * 180) / Math.PI) * -1 + 180 + 360) % 360;
  }

  /**
   * The lift's geometry for the near titan's BatchedMesh (no draw calls of its own): the static gangways + gantry
   * (titan frame), the platform and the four cables (platform frame; instance matrices from platformMatrix /
   * cablesMatrix every frame).
   */
  geometries(): { fixed: THREE.BufferGeometry; platform: THREE.BufferGeometry; cables: THREE.BufferGeometry } {
    const sx = Math.sin(this.az), sz = Math.cos(this.az);
    // static: the two gangways + the gantry arm
    const gs = new Geo();
    for (const d of this.layout.decks) {
      if (d.kind !== 'ring' && d.kind !== 'top') continue;
      if (Math.abs(d.y - this.yBot) > 1 && Math.abs(d.y - this.yTop) > 1) continue;
      const r0 = d.r - 6, r1 = this.rho - HD + 1;
      const c = (r0 + r1) / 2;
      gs.box(sx * c, d.y - 1.5, sz * c, 8, 1.5, (r1 - r0) / 2, this.az, 0x8a7458, KIND_PLAIN, 0, true, 0x5a4632);
      for (const side of [-1, 1]) {
        const ox = Math.cos(this.az) * side * 7.6, oz = -Math.sin(this.az) * side * 7.6;
        gs.box(sx * c + ox, d.y + 0.6, sz * c + oz, 0.25, 0.6, (r1 - r0) / 2, this.az, 0xf4eee2, KIND_PLAIN);
      }
    }
    const tr = trunkRadius(this.site.R0, this.site.H, this.yGantry);
    gs.tube([[sx * tr * 0.8, this.yGantry - 40, sz * tr * 0.8], [sx * (this.rho + 6), this.yGantry, sz * (this.rho + 6)]], 8, () => 4.5, (_a, _b, o) => o.setHex(0x5a3e2a), KIND_BARK, 4);
    gs.box(sx * (this.rho + 2), this.yGantry + 3, sz * (this.rho + 2), HW + 4, 2.5, 4, this.yaw, 0x6a5a4a, KIND_PLAIN, 0, true);
    gs.box(sx * (this.rho + 2), this.yGantry + 6, sz * (this.rho + 2), 1.4, 1.4, 1.4, 0, 0xff5a3a, KIND_PLAIN, 1);
    // the platform (moving): deck, rails on three sides, hazard rim, lamps
    const gp = new Geo();
    gp.box(0, -1, 0, HW, 1, HD, 0, 0x7a6a56, KIND_PLAIN, 0, true, 0x3a3028);
    gp.box(0, 0.05, -HD + 0.6, HW, 0.06, 0.6, 0, 0xffc83a, KIND_PLAIN, 0.3);
    gp.box(0, 0.8, HD - 0.3, HW, 0.8, 0.3, 0, 0xf4eee2, KIND_PLAIN);
    gp.box(HW - 0.3, 0.8, 0, 0.3, 0.8, HD, 0, 0xf4eee2, KIND_PLAIN);
    gp.box(-HW + 0.3, 0.8, 0, 0.3, 0.8, HD, 0, 0xf4eee2, KIND_PLAIN);
    for (const [x, z] of [[HW - 1, HD - 1], [-HW + 1, HD - 1], [HW - 1, -HD + 1], [-HW + 1, -HD + 1]]) gp.box(x, 2.2, z, 0.5, 0.5, 0.5, 0, 0xffd08a, KIND_PLAIN, 1);
    // cables: four unit-height posts, scaled to the gantry every frame
    const gc = new Geo();
    for (const [x, z] of [[HW - 2, HD - 2], [-HW + 2, HD - 2], [HW - 2, -HD + 2], [-HW + 2, -HD + 2]]) gc.box(x, 0.5, z, 0.25, 0.5, 0.25, 0, 0x2a2a2e, KIND_PLAIN);
    return { fixed: gs.toGeometry(), platform: gp.toGeometry(), cables: gc.toGeometry() };
  }

  /** Physics (the platform body, the gangways) + the cables' D01 target. */
  build(base: THREE.Vector3): void {
    const { ctx } = this;
    const sx = Math.sin(this.az), sz = Math.cos(this.az);
    // physics: the platform (kinematic) and the gangways (fixed)
    const grp = groups(G.WORLD, G.ALL);
    this.posAt(this.y, _v).add(base);
    _q.setFromAxisAngle(UP, this.yaw);
    this.body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(_v.x, _v.y, _v.z).setRotation(_q));
    const add = (desc: RAPIER.ColliderDesc, b: RAPIER.RigidBody, mat: 'metal' | 'wood') => {
      desc.setCollisionGroups(grp).setFriction(1.2);
      ctx.physics.tag(ctx.physics.world.createCollider(desc, b), { kind: 'building', material: mat });
    };
    add(R.ColliderDesc.cuboid(HW, 1, HD).setTranslation(0, -1, 0), this.body, 'metal');
    add(R.ColliderDesc.cuboid(HW, 0.8, 0.3).setTranslation(0, 0.8, HD - 0.3), this.body, 'metal');
    add(R.ColliderDesc.cuboid(0.3, 0.8, HD).setTranslation(HW - 0.3, 0.8, 0), this.body, 'metal');
    add(R.ColliderDesc.cuboid(0.3, 0.8, HD).setTranslation(-HW + 0.3, 0.8, 0), this.body, 'metal');
    this.stat = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(base.x, base.y, base.z));
    for (const d of this.layout.decks) {
      if (d.kind !== 'ring' && d.kind !== 'top') continue;
      if (Math.abs(d.y - this.yBot) > 1 && Math.abs(d.y - this.yTop) > 1) continue;
      const r0 = d.r - 6, r1 = this.rho - HD + 1;
      const c = (r0 + r1) / 2;
      add(R.ColliderDesc.cuboid(8, 1.5, (r1 - r0) / 2).setTranslation(sx * c, d.y - 1.5, sz * c).setRotation({ x: 0, y: Math.sin(this.az / 2), z: 0, w: Math.cos(this.az / 2) }), this.stat, 'wood');
    }
    // the cables are a D01 target: cut them and it drops
    try {
      this.handle = ctx.damage?.register({
        kind: 'structure', material: 'metal', center: this.cableMid(base, new THREE.Vector3()), radius: 10, hp: 900, height: 40,
        owner: this, onHit: () => {}, onDestroyed: () => queueMicrotask(() => this.cut()),
      }) ?? null;
    } catch {
      this.handle = null;
    }
  }

  /** Platform instance matrix (titan frame). */
  platformMatrix(out: THREE.Matrix4): THREE.Matrix4 {
    this.posAt(this.y, _v3);
    this.rot(_q3);
    return out.compose(_v3, _q3, _s.set(1, 1, 1));
  }

  /** Cable instance matrix (titan frame: from the platform up to the gantry). */
  cablesMatrix(out: THREE.Matrix4): THREE.Matrix4 {
    this.posAt(this.y, _v3);
    this.rot(_q3);
    return out.compose(_v3, _q3, _s.set(1, Math.max(1, this.yGantry - this.y), 1));
  }

  get cablesShown(): boolean {
    return this.state !== 'falling' && this.state !== 'crashed';
  }

  private rot(out: THREE.Quaternion): THREE.Quaternion {
    out.setFromAxisAngle(UP, this.yaw);
    if (this.tilt > 0) out.multiply(_q2.setFromAxisAngle(_v2.set(1, 0, 0), this.tilt));
    return out;
  }

  /** Platform centre (titan frame) at deck height y. */
  private posAt(y: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(Math.sin(this.az) * this.rho, y, Math.cos(this.az) * this.rho);
  }

  private cableMid(base: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return this.posAt((this.y + this.yGantry) / 2, out).add(base);
  }

  /** Cut the cables: the platform (and whatever is parked on it) drops. */
  cut(): boolean {
    if (this.state === 'falling' || this.state === 'crashed') return false;
    this.state = 'falling';
    this.vy = 0;
    this.handle?.unregister();
    this.handle = null;
    return true;
  }

  /** The trunk carrying the gangways falls: their colliders go. */
  dropStatic(): void {
    if (this.stat?.isValid()) this.ctx.physics.world.removeRigidBody(this.stat);
    this.stat = null;
  }

  update(dt: number, base: THREE.Vector3, focus: THREE.Vector3 | null): void {
    if (!this.body) return;
    const prevY = this.y;
    switch (this.state) {
      case 'waitBot': {
        this.t -= dt;
        // somebody on board: leave after 4 s
        if (focus && this.onPlatform(base, focus)) {
          this.onboardT += dt;
          if (this.onboardT > 4) this.t = 0;
        } else this.onboardT = 0;
        if (this.t <= 0) this.state = 'up';
        break;
      }
      case 'up':
        this.y = Math.min(this.yTop, this.y + SPEED * dt);
        if (this.y >= this.yTop) {
          this.state = 'waitTop';
          this.t = WAIT;
        }
        break;
      case 'waitTop': {
        this.t -= dt;
        // called from the bottom station: come down at once
        if (focus) {
          this.posAt(this.yBot, _v).add(base);
          if (Math.abs(focus.y - _v.y) < 20 && len2(focus.x - _v.x, focus.z - _v.z) < 90 && !this.onPlatform(base, focus)) this.t = Math.min(this.t, 0);
        }
        if (this.t <= 0) this.state = 'down';
        break;
      }
      case 'down':
        this.y = Math.max(this.yBot, this.y - SPEED * dt);
        if (this.y <= this.yBot) {
          this.state = 'waitBot';
          this.t = WAIT;
        }
        break;
      case 'falling': {
        this.vy -= 9.81 * dt;
        this.vy *= 1 - 0.02 * dt;
        this.y += this.vy * dt;
        this.tilt = Math.min(0.5, this.tilt + dt * 0.08);
        this.posAt(this.y, _v).add(base);
        let g = -Infinity;
        try {
          g = this.ctx.world.groundHeightAt(_v.x, _v.z);
        } catch {
          /* streaming */
        }
        if (_v.y - 2 < g) {
          this.y = g - base.y + 1.5;
          this.state = 'crashed';
          _v.y = g;
          this.host.landShow(_v, 70, 0.8);
          this.host.sfx('land', _v, 120);
          try {
            this.ctx.damage?.debris.burst(_v.clone(), { count: 14, size: 2.5, look: 'metal', speed: 18 });
          } catch {
            /* pool full */
          }
        }
        break;
      }
      default:
        break;
    }
    // the body (LOCAL); the instance matrices are read by the near titan (platformMatrix / cablesMatrix)
    this.moved = this.y !== prevY || this.tilt > 0;
    if (this.moved || this.state === 'crashed') {
      this.posAt(this.y, _v).add(base);
      this.rot(_q);
      this.body.setNextKinematicTranslation(_v);
      this.body.setNextKinematicRotation(_q);
    }
    if (this.handle && this.y !== prevY) this.handle.setPose(this.cableMid(base, _v2));
  }

  private onPlatform(base: THREE.Vector3, p: THREE.Vector3): boolean {
    this.posAt(this.y, _v2).add(base);
    if (Math.abs(p.y - _v2.y) > 6) return false;
    // into the platform frame (yaw)
    const dx = p.x - _v2.x, dz = p.z - _v2.z;
    _m.makeRotationY(-this.yaw);
    const lx = dx * _m.elements[0] + dz * _m.elements[8];
    const lz = dx * _m.elements[2] + dz * _m.elements[10];
    return Math.abs(lx) < HW && Math.abs(lz) < HD;
  }

  dispose(): void {
    this.handle?.unregister();
    this.handle = null;
    const w = this.ctx.physics.world;
    for (const b of [this.body, this.stat]) if (b?.isValid()) w.removeRigidBody(b);
    this.body = null;
    this.stat = null;
  }
}
