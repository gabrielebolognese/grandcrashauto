import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { DAMAGE } from './config';
import type { DamageSystem } from './DamageSystem';
import type { DamageHit, DebrisSpawn, DestructibleHandle } from './types';

const CAP = 64;
const LEG_H = 0.6; // clearance under the sphere
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

interface Tank {
  slot: number;
  /** ABSOLUTE base position (ground) */
  ax: number;
  az: number;
  y: number;
  yaw: number;
  handle: DestructibleHandle;
  collider: RAPIER.Collider | null;
  visible: boolean;
  venting: number; // s of venting left (between death and the blast)
  ventT: number;
  alive: boolean;
  /** dropped from the sky: falls until it reaches `ground`, then lands (hard landings blow it up) */
  falling: boolean;
  ground: number;
  vy: number;
}

/**
 * `damage.gastank`: a 4 m propane sphere on legs (hp 30, explodes r 30 / impulse 22). The reference chain-reaction
 * object: when one dies it vents fire for the 0.15–0.6 s cook-off, then bursts into hot shell plates while D01's
 * secondary blast reaches its neighbours. One InstancedMesh for every tank, parentless ball colliders.
 */
export class GasTanks {
  private root = new THREE.Group();
  private mesh: THREE.InstancedMesh | null = null;
  private tanks: (Tank | null)[] = new Array(CAP).fill(null);
  private order: Tank[] = [];
  private byHandle = new Map<DestructibleHandle, Tank>();
  private ready = false;
  private tmpV = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private damage: DamageSystem) {}

  get count(): number {
    return this.order.length;
  }

  init(): void {
    this.root.name = 'damage-gastanks';
    this.ctx.engine.scene.add(this.root);
    const geo = buildTankGeometry();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.15 });
    mat.name = 'damage-gastank';
    this.mesh = new THREE.InstancedMesh(geo, mat, CAP);
    this.mesh.name = 'damage-gastanks';
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.userData.warmup = true;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.root.add(this.mesh);
    this.ready = true;
    // the tank's own secondary blast: burst the shell at that moment (D01 schedules it 0.15–0.6 s after death)
    this.offs.push(
      this.ctx.events.on('damage.hit', (e) => {
        if (e.input.source !== 'damage.secondary') return;
        const t = this.byHandle.get(e.input.sourceRef as DestructibleHandle);
        if (t && t.visible) this.burst(t);
      }),
      this.ctx.events.on('originShift', () => this.rebase()),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
    if (this.mesh) {
      this.mesh.geometry.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh.dispose();
    }
    this.root.removeFromParent();
  }

  /**
   * Place a tank with its base at LOCAL (x, y, z). `dropFrom` (LOCAL y above y): it falls from there and a hard
   * landing (> ~6 m/s) sets it off. Recycles the oldest past the cap.
   */
  spawn(x: number, y: number, z: number, yaw = 0, dropFrom?: number): Tank | null {
    if (!this.ready || !this.mesh) return null;
    let slot = this.tanks.indexOf(null);
    if (slot < 0) {
      const old = this.order[0];
      if (!old) return null;
      this.remove(old);
      slot = this.tanks.indexOf(null);
      if (slot < 0) return null;
    }
    const G0 = DAMAGE.gasTank;
    const R = G0.radius;
    const falling = dropFrom !== undefined && dropFrom > y + 1;
    const ground = y;
    if (falling) y = dropFrom!;
    const cy = y + LEG_H + R;
    const handle = this.damage.register({
      kind: 'misc', material: 'metal', center: this.tmpV.set(x, cy, z), radius: R, hp: G0.hp,
      explodes: { radius: G0.blastRadius, impulse: G0.impulse },
      height: LEG_H + 2 * R,
      onHit: (h, hit) => this.onHit(h, hit),
      onDestroyed: (h) => this.onDestroyed(h),
      onRestore: (h) => this.onRestore(h),
    });
    const t: Tank = {
      slot, ax: x + this.ctx.origin.offset.x, az: z + this.ctx.origin.offset.z, y, yaw, handle, collider: null, visible: true, venting: 0, ventT: 0, alive: true,
      falling, ground, vy: falling ? -4 : 0,
    };
    try {
      const col = this.ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.ball(R).setTranslation(x, cy, z).setFriction(0.6).setCollisionGroups(groups(G.WORLD, G.ALL)),
      );
      this.ctx.physics.tag(col, { kind: 'misc', material: 'metal' });
      handle.bindCollider(col.handle);
      t.collider = col;
    } catch (err) {
      reportError('[damage] gas tank collider failed', err);
    }
    this.tanks[slot] = t;
    this.order.push(t);
    this.byHandle.set(handle, t);
    this.writeInstance(t);
    return t;
  }

  private local(t: Tank, out: THREE.Vector3): THREE.Vector3 {
    return out.set(t.ax - this.ctx.origin.offset.x, t.y, t.az - this.ctx.origin.offset.z);
  }

  private writeInstance(t: Tank): void {
    if (!this.mesh) return;
    this.local(t, tmpP).sub(this.root.position);
    tmpQ.setFromAxisAngle(UP, t.yaw);
    tmpS.setScalar(t.visible ? 1 : 0);
    tmpM.compose(tmpP, tmpQ, tmpS);
    tmpM.toArray(this.mesh.instanceMatrix.array as Float32Array, t.slot * 16);
    this.mesh.instanceMatrix.needsUpdate = true;
    let hi = -1;
    for (let i = CAP - 1; i >= 0; i--) if (this.tanks[i]) {
      hi = i;
      break;
    }
    this.mesh.count = Math.max(hi, t.slot) + 1;
    this.mesh.visible = this.mesh.count > 0;
  }

  private onHit(h: DestructibleHandle, hit: DamageHit): void {
    if (hit.input.kind === 'bullet' || hit.input.kind === 'impact') {
      try {
        this.ctx.fx.sparks(hit.point, this.tmpV2.copy(hit.dir).negate(), Math.min(1, 0.3 + hit.amount / 40));
      } catch {
        /* fx not ready */
      }
    }
    void h;
  }

  private onDestroyed(h: DestructibleHandle): void {
    const t = this.byHandle.get(h);
    if (!t) return;
    t.venting = 0.8; // cook-off: fire jet until the secondary blast bursts the shell
    t.ventT = 0;
  }

  private onRestore(h: DestructibleHandle): void {
    const t = this.byHandle.get(h);
    if (!t) return;
    t.visible = true;
    t.venting = 0;
    t.collider?.setEnabled(true);
    this.writeInstance(t);
  }

  /** The shell bursts: hidden, collider off, hot plates + legs fly. */
  private burst(t: Tank): void {
    t.visible = false;
    t.venting = 0;
    t.collider?.setEnabled(false);
    this.writeInstance(t);
    const R = DAMAGE.gasTank.radius;
    const c = this.local(t, this.tmpV);
    c.y += LEG_H + R;
    const lvl = this.ctx.quality?.level ?? 'medium';
    const plates = lvl === 'low' ? 4 : lvl === 'high' ? 11 : 7;
    const pool = this.damage.debris;
    const s = this.spawnTmp;
    for (let i = 0; i < plates; i++) {
      const a = (i / plates) * Math.PI * 2 + Math.random() * 0.5;
      const up = 0.2 + Math.random() * 0.9;
      const dir = this.tmpV2.set(Math.cos(a), up, Math.sin(a)).normalize();
      s.position.copy(c).addScaledVector(dir, R * 0.8);
      s.half.set(0.55 + Math.random() * 0.5, 0.06, 0.45 + Math.random() * 0.45);
      s.shape = i < plates - 2 ? 'slab' : 'cylinder';
      if (s.shape === 'cylinder') s.half.set(0.16, 0.55, 0.16);
      s.velocity.copy(dir).multiplyScalar(14 + Math.random() * 18);
      s.angular.set((Math.random() - 0.5) * 18, (Math.random() - 0.5) * 18, (Math.random() - 0.5) * 18);
      s.look = s.shape === 'slab' ? 'paint' : 'metal';
      s.color = s.shape === 'slab' ? (i % 3 === 0 ? 0xff7a6b : 0xf4ece0) : 0x8f969e;
      s.hot = 1;
      pool.spawn(s);
    }
    try {
      this.ctx.fx.scorch?.(this.local(t, this.tmpV2).setY(t.y + 0.05), UP, R * 3.2);
    } catch {
      /* optional */
    }
  }

  private spawnTmp: DebrisSpawn & { velocity: THREE.Vector3; angular: THREE.Vector3 } = {
    position: new THREE.Vector3(), half: new THREE.Vector3(), velocity: new THREE.Vector3(), angular: new THREE.Vector3(),
    look: 'paint', color: 0xffffff, hot: 1, shape: 'slab',
  };

  update(dt: number): void {
    if (!this.ready) return;
    for (let i = this.order.length - 1; i >= 0; i--) {
      const t = this.order[i];
      if (t?.falling) this.fall(t, dt);
    }
    for (const t of this.order) {
      if (t.venting <= 0 || !t.visible) continue;
      t.venting -= dt;
      t.ventT -= dt;
      if (t.ventT > 0) continue;
      t.ventT = 0.04;
      const R = DAMAGE.gasTank.radius;
      const top = this.local(t, this.tmpV);
      top.y += LEG_H + 2 * R;
      try {
        this.ctx.fx.sparks(top, UP, 1);
        if (Math.random() < 0.5) this.ctx.fx.smoke(top, 0.5);
      } catch {
        /* ignore */
      }
    }
  }

  /** Sky drop: gravity until the ground, then a thud (dust) and, from any real height, the impact sets it off. */
  private fall(t: Tank, dt: number): void {
    const R = DAMAGE.gasTank.radius;
    t.vy -= 13.5 * dt;
    t.y += t.vy * dt;
    const landed = t.y <= t.ground;
    if (landed) t.y = t.ground;
    const c = this.local(t, this.tmpV);
    c.y += LEG_H + R;
    t.collider?.setTranslation(c);
    t.handle.setPose(c);
    this.writeInstance(t);
    if (!landed) return;
    t.falling = false;
    const speed = -t.vy;
    t.vy = 0;
    const base = this.local(t, this.tmpV2);
    try {
      this.ctx.fx.dust(base, Math.min(1, 0.3 + speed / 30));
    } catch {
      /* fx not ready */
    }
    if (speed > 6 && !t.handle.dead) {
      // the tank's own weight (≈ 3 t) on the landing: impulse = speed × √3, a crush right under it
      this.damage.apply({ position: c, radius: R + 0.5, impulse: speed * 1.73, kind: 'impact', source: 'damage.gastank.drop', velocity: this.tmpV2.set(0, -speed, 0) });
    }
  }

  remove(t: Tank): void {
    if (!t.alive) return;
    t.alive = false;
    t.handle.unregister();
    this.byHandle.delete(t.handle);
    if (t.collider) this.ctx.physics.removeCollider(t.collider);
    t.collider = null;
    t.visible = false;
    this.writeInstance(t);
    this.tanks[t.slot] = null;
    const i = this.order.indexOf(t);
    if (i >= 0) this.order.splice(i, 1);
    let hi = -1;
    for (let k = CAP - 1; k >= 0; k--) if (this.tanks[k]) {
      hi = k;
      break;
    }
    if (this.mesh) {
      this.mesh.count = hi + 1;
      this.mesh.visible = hi >= 0;
    }
  }

  clear(): void {
    for (const t of [...this.order]) this.remove(t);
  }

  /** Spawn-handle view for the registry. */
  handleOf(t: Tank): { readonly alive: boolean; readonly position: THREE.Vector3 | null; despawn(): void } {
    const self = this;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return t.alive && !t.handle.dead;
      },
      get position() {
        return t.alive ? self.local(t, pos) : null;
      },
      despawn: () => this.remove(t),
    };
  }

  private rebase(): void {
    const r = this.root.position;
    if (Math.abs(r.x) <= 4096 && Math.abs(r.z) <= 4096) return;
    r.set(0, 0, 0);
    for (const t of this.order) this.writeInstance(t);
  }
}

/** Sphere (cream, coral equator band), 4 legs, a top valve: one merged vertex-coloured geometry, base at y = 0. */
function buildTankGeometry(): THREE.BufferGeometry {
  const R = DAMAGE.gasTank.radius;
  const parts: THREE.BufferGeometry[] = [];
  const paint = (g: THREE.BufferGeometry, fn: (y: number) => number) => {
    const p = g.getAttribute('position');
    const col = new Float32Array(p.count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      c.setHex(fn(p.getY(i)));
      col.set([c.r, c.g, c.b], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    if (g.getAttribute('uv')) g.deleteAttribute('uv');
    return g;
  };
  const cy = LEG_H + R;
  const sphere = new THREE.SphereGeometry(R, 18, 12).translate(0, cy, 0);
  parts.push(paint(sphere, (y) => (Math.abs(y - cy) < 0.22 ? 0xff7a6b : 0xf6efe3)));
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const leg = new THREE.CylinderGeometry(0.13, 0.16, cy, 6).translate(Math.cos(a) * R * 0.72, cy / 2, Math.sin(a) * R * 0.72);
    parts.push(paint(leg, () => 0x8c9097));
  }
  const ring = new THREE.TorusGeometry(R * 0.72, 0.07, 4, 16).rotateX(Math.PI / 2).translate(0, LEG_H * 0.55, 0);
  parts.push(paint(ring, () => 0x8c9097));
  const valve = new THREE.CylinderGeometry(0.22, 0.28, 0.5, 8).translate(0, cy + R + 0.15, 0);
  parts.push(paint(valve, () => 0xd9534a));
  const merged = mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)), false) ?? sphere;
  merged.computeBoundingSphere();
  return merged;
}
