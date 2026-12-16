import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { DAMAGE } from './config';
import { rubbleDome } from './geometry';
import { createDebrisMaterial, LOOKS } from './materials';
import type { DebrisLook, DebrisShape, IRubble } from './types';
import type { DebrisPool } from './DebrisPool';

const CAP = 64;
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const tmpC = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

interface Pile {
  active: boolean;
  slot: number;
  /** ABSOLUTE centre (x, z), y */
  ax: number;
  az: number;
  y: number;
  hx: number;
  hz: number;
  h: number;
  yaw: number;
  body: RAPIER.RigidBody | null;
  smoke: number;
  smokeT: number;
  born: number;
  uid: number;
}

/**
 * Drivable rubble heaps: one instanced lumpy dome mesh (1 draw call) + one fixed convex-hull collider per pile,
 * tagged {kind:'ground', material:'gravel'}. Max 12 / 24 / 48 by quality (oldest pile goes first). Optional smoke
 * column for `smoke` seconds. The mesh root is a top-level group the floating origin shifts; piles keep ABSOLUTE
 * centres for removeNear().
 */
export class Rubble implements IRubble {
  private root = new THREE.Group();
  private mesh: THREE.InstancedMesh | null = null;
  private look: THREE.InstancedBufferAttribute | null = null;
  private material: THREE.MeshStandardMaterial | null = null;
  private hull: Float32Array = new Float32Array(0);
  private list: Pile[] = [];
  private order: Pile[] = [];
  private bySlot: (Pile | null)[] = new Array(CAP).fill(null);
  private count = 0;
  private clock = 0;
  private ready = false;
  private hullTmp = new Float32Array(0);
  private tmpV = new THREE.Vector3();
  private uidSeq = 0;
  private dressQ = new THREE.Quaternion();
  private dressE = new THREE.Euler();
  private dressH = new THREE.Vector3();
  private dressP = new THREE.Vector3();

  constructor(private ctx: GameContext, private debris: DebrisPool | null = null) {}

  get piles(): number {
    return this.count;
  }

  private get cap(): number {
    const lvl = this.ctx.quality?.level ?? 'medium';
    return Math.max(1, Math.min(CAP, DAMAGE.rubble.max[lvl] ?? 24));
  }

  init(): void {
    this.root.name = 'damage-rubble';
    this.ctx.engine.scene.add(this.root);
    const { geo, hull } = rubbleDome(0x2b1e);
    this.hull = hull;
    this.hullTmp = new Float32Array(hull.length);
    this.look = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    geo.setAttribute('aLook', this.look);
    this.material = createDebrisMaterial();
    this.mesh = new THREE.InstancedMesh(geo, this.material, CAP);
    this.mesh.name = 'damage-rubble';
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.userData.warmup = true; // hidden until the first pile: opt into the boot shader pre-compile
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = !!this.ctx.quality?.current?.shadows;
    this.root.add(this.mesh);
    this.ready = true;
    this.ctx.events.on('qualityChanged', () => {
      if (this.mesh) this.mesh.castShadow = !!this.ctx.quality?.current?.shadows;
      while (this.count > this.cap && this.order.length) this.removePile(this.order[0]);
    });
  }

  warmup(): void {
    /* visible mesh with count 0: covered by the scene pre-compile */
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.material?.dispose();
    this.root.removeFromParent();
    this.ready = false;
  }

  addPile(o: { center: THREE.Vector3; halfX: number; halfZ: number; height: number; yaw?: number; look: DebrisLook; color?: number; smoke?: number }): number {
    if (!this.ready || !this.mesh || !o?.center) return -1;
    while (this.count >= this.cap && this.order.length) this.removePile(this.order[0]);
    const hx = Math.max(0.3, Math.abs(o.halfX)), hz = Math.max(0.3, Math.abs(o.halfZ));
    const h = Math.max(0.2, Math.abs(o.height));
    const yaw = o.yaw ?? 0;
    let slot = -1;
    for (let i = 0; i < CAP; i++) if (!this.bySlot[i]) {
      slot = i;
      break;
    }
    if (slot < 0) return -1;
    const pile: Pile = {
      active: true, slot, ax: o.center.x + this.ctx.origin.offset.x, az: o.center.z + this.ctx.origin.offset.z, y: o.center.y,
      hx, hz, h, yaw, body: null, smoke: Math.max(0, o.smoke ?? 0), smokeT: 0, born: this.clock, uid: 0x40000000 + ++this.uidSeq,
    };
    this.bySlot[slot] = pile;
    this.list.push(pile);
    this.order.push(pile);
    this.count++;
    // instance (root-local); the dome spans unit x/z ∈ [-0.5, 0.5] → scale = full footprint
    tmpQ.setFromAxisAngle(UP, yaw);
    tmpP.set(o.center.x - this.root.position.x, o.center.y - 0.15 - this.root.position.y, o.center.z - this.root.position.z);
    tmpS.set(hx * 2, h, hz * 2);
    tmpM.compose(tmpP, tmpQ, tmpS);
    tmpM.toArray(this.mesh.instanceMatrix.array as Float32Array, slot * 16);
    const look = LOOKS[o.look] ?? LOOKS.concrete;
    // dusty heap: a darker, greyer take on the material colour
    tmpC.setHex(o.color ?? look.color).multiplyScalar(0.74);
    tmpC.toArray(this.mesh.instanceColor!.array as Float32Array, slot * 3);
    const la = this.look!.array as Float32Array;
    la[slot * 4] = Math.max(0.8, look.rough);
    la[slot * 4 + 1] = 0;
    la[slot * 4 + 2] = o.smoke && o.smoke > 0 ? 0.35 : 0; // smouldering piles glow faintly at first
    la[slot * 4 + 3] = GLOBAL_UNIFORMS.uTime.value;
    this.refreshCount();
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.instanceColor!.needsUpdate = true;
    this.look!.needsUpdate = true;
    // collider: fixed body + convex hull of the scaled dome
    try {
      const src = this.hull, dst = this.hullTmp;
      for (let i = 0; i < src.length; i += 3) {
        dst[i] = src[i] * hx * 2;
        dst[i + 1] = src[i + 1] * h;
        dst[i + 2] = src[i + 2] * hz * 2;
      }
      const desc = RAPIER.ColliderDesc.convexHull(dst);
      if (desc) {
        const world = this.ctx.physics.world;
        const body = world.createRigidBody(
          RAPIER.RigidBodyDesc.fixed().setTranslation(o.center.x, o.center.y - 0.15, o.center.z).setRotation({ x: tmpQ.x, y: tmpQ.y, z: tmpQ.z, w: tmpQ.w }),
        );
        const col = world.createCollider(desc.setFriction(0.9).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
        this.ctx.physics.tag(col, { kind: 'ground', material: 'gravel' });
        pile.body = body;
      }
    } catch (err) {
      reportError('[damage] rubble collider failed', err);
    }
    this.dress(pile, o.look, o.color, o.smoke ? 0.5 : 0);
    return slot;
  }

  /** Jumbled chunks half-buried in the heap (static debris instances, no bodies): it reads as rubble, not a dune. */
  private dress(p: Pile, look: DebrisLook, color: number | undefined, hot: number): void {
    const pool = this.debris;
    if (!pool) return;
    const area = p.hx * p.hz * 4;
    const n = Math.max(5, Math.min(26, Math.round(area / 3.5)));
    const ox = this.ctx.origin.offset.x, oz = this.ctx.origin.offset.z;
    const cx = p.ax - ox, cz = p.az - oz;
    const cos = Math.cos(p.yaw), sin = Math.sin(p.yaw);
    const base = Math.min(1.4, 0.35 + p.h * 0.22);
    const c = new THREE.Color();
    const shapes: DebrisShape[] = ['box', 'box', 'slab', 'slab', 'wedge'];
    for (let i = 0; i < n; i++) {
      // a point in the footprint ellipse (denser toward the middle), on the dome surface
      const a = Math.random() * Math.PI * 2;
      const rr = Math.sqrt(Math.random()) * 0.85;
      const lx = Math.cos(a) * rr * p.hx, lz = Math.sin(a) * rr * p.hz;
      const y = p.y - 0.15 + p.h * Math.pow(Math.max(0, 1 - rr * rr), 0.75) * 0.92;
      const k = base * (0.45 + Math.random() * 0.7) * (1 - rr * 0.45);
      const shape = shapes[(Math.random() * shapes.length) | 0];
      this.dressH.set(k * (0.6 + Math.random() * 0.7), k * (shape === 'slab' ? 0.22 : 0.4 + Math.random() * 0.45), k * (0.6 + Math.random() * 0.7));
      this.dressP.set(cx + lx * cos + lz * sin, y - this.dressH.y * 0.35, cz - lx * sin + lz * cos);
      this.dressQ.setFromEuler(this.dressE.set((Math.random() - 0.5) * 1.4, Math.random() * Math.PI * 2, (Math.random() - 0.5) * 1.4));
      const L = LOOKS[look] ?? LOOKS.concrete;
      c.setHex(color ?? L.color).multiplyScalar(0.72 + Math.random() * 0.4);
      if (!pool.placeStatic(this.dressP, this.dressQ, this.dressH, shape, look, c.getHex(), p.uid, hot * Math.random())) break;
    }
  }

  private refreshCount(): void {
    if (!this.mesh) return;
    let hi = -1;
    for (let i = CAP - 1; i >= 0; i--) if (this.bySlot[i]) {
      hi = i;
      break;
    }
    // hidden holes below `hi` are zero-scale matrices
    this.mesh.count = hi + 1;
    this.mesh.visible = hi >= 0;
  }

  private removePile(p: Pile): void {
    if (!p.active) return;
    p.active = false;
    this.debris?.releaseOwned(p.uid);
    if (p.body) this.ctx.physics.removeBody(p.body);
    p.body = null;
    this.bySlot[p.slot] = null;
    if (this.mesh) {
      tmpM.makeScale(0, 0, 0);
      tmpM.toArray(this.mesh.instanceMatrix.array as Float32Array, p.slot * 16);
      this.mesh.instanceMatrix.needsUpdate = true;
    }
    let i = this.list.indexOf(p);
    if (i >= 0) this.list.splice(i, 1);
    i = this.order.indexOf(p);
    if (i >= 0) this.order.splice(i, 1);
    this.count--;
    this.refreshCount();
  }

  removeNear(c: THREE.Vector3, r: number): void {
    const ax = c.x + this.ctx.origin.offset.x, az = c.z + this.ctx.origin.offset.z;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.list[i];
      const rr = r + Math.max(p.hx, p.hz);
      if ((p.ax - ax) ** 2 + (p.az - az) ** 2 <= rr * rr) this.removePile(p);
    }
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.removePile(this.list[i]);
    this.list.length = 0;
    this.order.length = 0;
    this.count = 0;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
    this.root.position.set(0, 0, 0);
  }

  update(dt: number): void {
    this.clock += dt;
    if (this.count === 0) return;
    const ox = this.ctx.origin.offset.x, oz = this.ctx.origin.offset.z;
    const every = Math.max(0.1, DAMAGE.rubble.smokeEvery);
    for (const p of this.list) {
      if (p.smoke <= 0 || this.clock - p.born > p.smoke) continue;
      p.smokeT -= dt;
      if (p.smokeT > 0) continue;
      p.smokeT = every * (0.7 + Math.random() * 0.6);
      const k = 1 - (this.clock - p.born) / p.smoke;
      const pos = this.tmpV.set(p.ax - ox + (Math.random() - 0.5) * p.hx, p.y + p.h * 0.8, p.az - oz + (Math.random() - 0.5) * p.hz);
      try {
        this.ctx.fx.smoke(pos, 0.25 + 0.6 * k);
      } catch {
        /* ignore */
      }
    }
  }

  onOriginShift(): void {
    // piles keep ABSOLUTE centres; re-base the root (shifted by core) when it drifts far
    if (!this.mesh) return;
    const r = this.root.position;
    if (Math.abs(r.x) <= 4096 && Math.abs(r.z) <= 4096) return;
    const a = this.mesh.instanceMatrix.array as Float32Array;
    for (let s = 0; s < CAP; s++) {
      if (!this.bySlot[s]) continue;
      a[s * 16 + 12] += r.x;
      a[s * 16 + 14] += r.z;
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    r.x = 0;
    r.z = 0;
  }
}
