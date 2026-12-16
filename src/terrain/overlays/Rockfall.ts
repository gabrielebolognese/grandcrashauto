/**
 * W06 · rockfall (the destructive touch). Every steep slope (ny < 0.6) is a loose boulder field: an explosion or a
 * hard crash within `reach` (80 m) lets 10–30 boulders (2–9 m) go. They bounce down the fall line as pooled dynamic
 * balls, smashing what they hit (D01 'impact' along their path: trees topple, cars crumple), throwing dust on every
 * bounce, and after ≤ 20 s they freeze back into static rubble (a fixed collider each, the instance stays drawn).
 * One instanced draw for all of them (shared terrain rock material, instance tint). Each 128 m cell releases once
 * per cooldown; the pattern is seeded from the ABSOLUTE cells (the same blast lets the same field go).
 * Floating origin: the mesh is `noOriginShift`; settled positions are kept LOCAL and shifted in `onOriginShift`.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../gen/noise';
import { warmMaterials } from '../../core/warm';

const CAP = 300;
const ROCK = new THREE.Color(0x8e7a6a);

interface Boulder {
  body: RAPIER.RigidBody | null;
  r: number;
  /** Instance slot. */
  slot: number;
  t: number;
  slept: number;
  lastVy: number;
  hitT: number;
  /** Settled: LOCAL position + rotation (the body is fixed now). */
  settled: boolean;
  tint: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const GRID = 9;

export class Rockfall {
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private list: Boulder[] = [];
  private freeSlots: number[] = [];
  private cool = new Map<number, number>();
  private lastCheck = -1;
  private H = new Float64Array(GRID * GRID);
  private steep: number[] = [];
  private offs: (() => void)[] = [];
  private time = 0;
  readonly stats = { live: 0, settled: 0, releases: 0 };

  constructor(
    private ctx: GameContext,
    private rockMat: THREE.Material,
  ) {}

  init(): void {
    const g = new THREE.IcosahedronGeometry(1, 1);
    // a lumpy, faceted stone (deterministic jitter, unit radius-ish)
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i);
      const k = 0.82 + 0.3 * hash2(7, Math.round(_v.x * 100), Math.round(_v.y * 100) * 7 + Math.round(_v.z * 100), 6301);
      pos.setXYZ(i, _v.x * k, _v.y * k * 0.86, _v.z * k);
    }
    // PolyhedronGeometry is already non-indexed (flat facets after computeVertexNormals)
    const flat = g.index ? g.toNonIndexed() : g;
    if (flat !== g) g.dispose();
    flat.computeVertexNormals();
    const n = flat.getAttribute('position').count;
    const col = new Float32Array(n * 3).fill(1);
    flat.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.geo = flat;
    const mesh = new THREE.InstancedMesh(flat, this.rockMat, CAP);
    mesh.name = 'terrain.rockfall';
    mesh.userData.owner = 'terrain.rockfall';
    mesh.userData.noOriginShift = true;
    mesh.frustumCulled = false;
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, _c.set(0xffffff));
    mesh.castShadow = this.ctx.quality.level === 'high';
    mesh.receiveShadow = true;
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    warmMaterials(this.ctx, [{ material: this.rockMat, instanced: 'color', geometry: flat }]);
    for (let i = CAP - 1; i >= 0; i--) this.freeSlots.push(i);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('damage.hit', ({ input }) => {
        if (input.source === 'terrain.rockfall' || input.source === 'terrain.arch') return;
        const C = CONFIG.terrain.relief.rockfall;
        const v = input.velocity;
        const sp = v ? Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) : 0;
        const big = (input.kind === 'explosion' && input.impulse >= C.minImpulse) || (input.kind === 'impact' && sp >= C.crashSpeed) || input.kind === 'crush' || input.kind === 'shake';
        if (!big) return;
        this.trigger(input.position, input.kind === 'explosion' ? Math.max(input.radius, 6) : 8, false);
      }),
      ev.on('physicsBudget.cleanup', () => this.clear()),
      ev.on('originShift', () => this.onOriginShift()),
      ev.on('damage.restored', (e) => {
        if (!e.near) this.clear();
      }),
      ev.on('qualityChanged', () => {
        if (this.mesh) this.mesh.castShadow = this.ctx.quality.level === 'high';
      }),
    );
  }

  /** LOCAL point: is there a steep slope within reach? Releases there (force = the command: no cooldown, ≥ 20). */
  trigger(at: THREE.Vector3, blastR: number, force: boolean): number {
    if (!this.mesh) return 0;
    const now = this.time;
    if (!force && now - this.lastCheck < 0.25) return 0;
    this.lastCheck = now;
    const C = CONFIG.terrain.relief.rockfall;
    const t = this.ctx.terrain;
    const reach = C.reach + Math.min(60, blastR * 0.5);
    if (at.y - t.heightAt(at.x, at.z) > reach) return 0; // a blast high in the air shakes nothing loose
    const st = (2 * reach) / (GRID - 1);
    const H = this.H;
    for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) H[j * GRID + i] = t.heightAt(at.x - reach + i * st, at.z - reach + j * st);
    // steep cells (ny < minSteep): their indices, highest first later
    const steep = this.steep;
    steep.length = 0;
    const lim = 1 / (C.minSteep * C.minSteep) - 1; // |∇h|² above this = ny below minSteep
    for (let j = 0; j < GRID - 1; j++) {
      for (let i = 0; i < GRID - 1; i++) {
        const a = H[j * GRID + i];
        const gx = (H[j * GRID + i + 1] - a) / st;
        const gz = (H[(j + 1) * GRID + i] - a) / st;
        if (gx * gx + gz * gz > lim) steep.push(j * GRID + i);
      }
    }
    if (steep.length < 2) return 0;
    // cooldown per ABSOLUTE 128 m cell of the blast
    const off = this.ctx.origin.offset;
    const cx = Math.floor((at.x + off.x) / 128);
    const cz = Math.floor((at.z + off.z) / 128);
    const key = cx * 131071 + cz;
    if (!force) {
      const last = this.cool.get(key);
      if (last !== undefined && now - last < C.cooldown) return 0;
    }
    this.cool.set(key, now);
    if (this.cool.size > 400) for (const [k, v] of this.cool) if (now - v > C.cooldown) this.cool.delete(k);
    const lo = this.ctx.quality.level === 'low';
    const maxLive = lo ? 4 : C.maxLive;
    let count = Math.round(C.count[0] + (C.count[1] - C.count[0]) * Math.min(1, (blastR + steep.length * 1.5) / 60));
    if (force) count = Math.max(count, 22);
    let live = 0;
    for (const b of this.list) if (!b.settled) live++;
    count = Math.min(count, Math.max(0, maxLive - live));
    if (count <= 0) return 0;
    // highest steep cells first (stones come from above)
    steep.sort((p, q) => H[q] - H[p]);
    let made = 0;
    for (let k = 0; k < count; k++) {
      const cell = steep[k % steep.length];
      const i = cell % GRID;
      const j = Math.floor(cell / GRID);
      const hs = hash2(CONFIG.game.seed, cx * 64 + i, cz * 64 + j, 6311 + k);
      const hs2 = hash2(CONFIG.game.seed, cx * 64 + i, cz * 64 + j, 6312 + k);
      const x = at.x - reach + (i + hs) * st;
      const z = at.z - reach + (j + hs2) * st;
      const a = H[j * GRID + i];
      const gx = (H[j * GRID + i + 1] - a) / st;
      const gz = (H[(j + 1) * GRID + i] - a) / st;
      const gl = Math.sqrt(gx * gx + gz * gz) || 1;
      const d = C.size[0] + (C.size[1] - C.size[0]) * Math.pow(hash2(CONFIG.game.seed, cx, cz, 6313 + k), 1.7);
      const r = d * 0.5;
      const y = t.heightAt(x, z) + r * 1.05;
      // down the fall line (−∇h), a shove
      const sp = 3 + 6 * hs;
      if (this.spawn(x, y, z, r, (-gx / gl) * sp, -1, (-gz / gl) * sp, hs)) made++;
    }
    if (made) {
      this.stats.releases++;
      _p.set(at.x, t.heightAt(at.x, at.z) + 4, at.z);
      this.ctx.fx.dust(_p, 3, ROCK);
      const cam = this.ctx.engine.camera.position;
      const dc = cam.distanceTo(_p);
      if (dc < 600) this.ctx.cameraRig.shake(0.5 * (1 - dc / 600), 1.2);
    }
    return made;
  }

  private flyT = 0;
  private told = false;

  /**
   * The surprise: anything screaming past a rock face low and fast (a jet threading a canyon, a rocket car) shakes
   * its boulders loose behind it. LOCAL focus position, its speed (m/s). Checked every 0.6 s.
   */
  flyBy(x: number, y: number, z: number, speed: number, dt: number): void {
    this.flyT -= dt;
    if (this.flyT > 0 || speed < 105 || speed > 1500 || !this.mesh) return;
    this.flyT = 0.6;
    const t = this.ctx.terrain;
    if (!t.steepNear) return;
    const g = t.heightAt(x, z);
    if (y - g > 140) return;
    if (t.steepNear(x, z, 60) < 52) return;
    _p.set(x, y, z);
    const n = this.trigger(_p, 16 + Math.min(30, (speed - 105) * 0.15), false);
    if (n > 0 && !this.told) {
      this.told = true;
      this.ctx.events.emit('toast', { text: '💨 your sonic boom shakes the rock walls loose' });
    }
  }

  private spawn(x: number, y: number, z: number, r: number, vx: number, vy: number, vz: number, h: number): boolean {
    const slot = this.freeSlots.pop();
    if (slot === undefined) {
      // recycle the oldest settled boulder
      const old = this.list.findIndex((b) => b.settled);
      if (old < 0) return false;
      this.remove(old);
      return this.spawn(x, y, z, r, vx, vy, vz, h);
    }
    const world = this.ctx.physics.world;
    const body = world.createRigidBody(
      R.RigidBodyDesc.dynamic().setTranslation(x, y, z).setCcdEnabled(true).setAngularDamping(0.25).setLinearDamping(0.03),
    );
    body.setLinvel({ x: vx, y: vy, z: vz }, true);
    body.setAngvel({ x: (h - 0.5) * 3, y: (h - 0.3) * 2, z: (0.5 - h) * 3 }, true);
    const col = world.createCollider(
      R.ColliderDesc.ball(r * 0.92).setDensity(2.4).setFriction(0.85).setRestitution(0.28).setCollisionGroups(groups(G.DEBRIS)),
      body,
    );
    this.ctx.physics.tag(col, { kind: 'debris', material: 'rock' });
    this.ctx.physicsBudget?.track(body, { owner: 'terrain.rockfall', priority: 5 });
    const tint = 0.78 + 0.35 * h;
    this.list.push({ body, r, slot, t: 0, slept: 0, lastVy: vy, hitT: 0, settled: false, tint });
    this.mesh!.setColorAt(slot, _c.copy(ROCK).multiplyScalar(tint));
    if (this.mesh!.instanceColor) this.mesh!.instanceColor.needsUpdate = true;
    return true;
  }

  private remove(k: number): void {
    const b = this.list[k];
    if (b.body) {
      this.ctx.physicsBudget?.untrack(b.body);
      this.ctx.physics.removeBody(b.body);
    }
    b.body = null;
    // hide its slot
    _m.makeScale(0, 0, 0);
    this.mesh?.setMatrixAt(b.slot, _m);
    this.freeSlots.push(b.slot);
    this.list.splice(k, 1);
  }

  update(dt: number): void {
    this.time += dt;
    const mesh = this.mesh;
    if (!mesh || !this.list.length) {
      if (mesh) mesh.count = 0;
      return;
    }
    const C = CONFIG.terrain.relief.rockfall;
    const dmg = this.ctx.damage;
    const world = this.ctx.physics.world;
    let live = 0;
    let maxSlot = 0;
    for (let k = 0; k < this.list.length; k++) {
      const b = this.list[k];
      if (b.slot + 1 > maxSlot) maxSlot = b.slot + 1;
      const body = b.body;
      if (!body || !world.bodies.contains(body.handle)) {
        b.body = null;
        if (!b.settled) {
          this.remove(k--);
        }
        continue;
      }
      if (b.settled) continue;
      live++;
      b.t += dt;
      const t = body.translation(_t);
      const rr = body.rotation(_r);
      const v = body.linvel(_lv);
      const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
      _p.set(t.x, t.y, t.z);
      _q.set(rr.x, rr.y, rr.z, rr.w);
      _s.setScalar(b.r);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(b.slot, _m);
      // smash what it rolls through (rate-limited per boulder)
      b.hitT -= dt;
      if (sp2 > 36 && b.hitT <= 0 && dmg) {
        b.hitT = 0.2;
        const sp = Math.sqrt(sp2);
        _v.set(v.x, v.y, v.z);
        dmg.apply({ position: _p, radius: b.r * 1.35, impulse: Math.min(30, b.r * sp * 0.25), kind: 'impact', velocity: _v, source: 'terrain.rockfall', push: true });
      }
      // a bounce: vy flips up hard → dust
      if (b.lastVy < -7 && v.y > 1.5) this.ctx.fx.dust(_p, Math.min(2.5, 0.4 + b.r * 0.35), ROCK);
      b.lastVy = v.y;
      // settle: asleep / slow for 1.5 s, or the time limit → freeze into static rubble
      if (body.isSleeping() || sp2 < 0.5) b.slept += dt;
      else b.slept = 0;
      if (b.slept > 1.5 || b.t > C.freezeAfter) this.settle(b);
    }
    mesh.count = maxSlot;
    mesh.instanceMatrix.needsUpdate = true;
    this.stats.live = live;
    this.stats.settled = this.list.length - live;
  }

  /** A boulder comes to rest: its body turns Fixed (a static collider), the instance stays. */
  private settle(b: Boulder): void {
    const body = b.body;
    if (!body) return;
    b.settled = true;
    this.ctx.physicsBudget?.untrack(body);
    body.setLinvel({ x: 0, y: 0, z: 0 }, false);
    body.setAngvel({ x: 0, y: 0, z: 0 }, false);
    body.setBodyType(R.RigidBodyType.Fixed, false);
    const t = body.translation(_t);
    const rr = body.rotation(_r);
    _p.set(t.x, t.y, t.z);
    _q.set(rr.x, rr.y, rr.z, rr.w);
    _s.setScalar(b.r);
    _m.compose(_p, _q, _s);
    this.mesh?.setMatrixAt(b.slot, _m);
  }

  /** Core shifted the bodies: rewrite the settled instances from their (shifted) bodies. */
  onOriginShift(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const world = this.ctx.physics.world;
    for (const b of this.list) {
      if (!b.settled || !b.body || !world.bodies.contains(b.body.handle)) continue;
      const t = b.body.translation(_t);
      const rr = b.body.rotation(_r);
      _p.set(t.x, t.y, t.z);
      _q.set(rr.x, rr.y, rr.z, rr.w);
      _s.setScalar(b.r);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(b.slot, _m);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    for (let k = this.list.length - 1; k >= 0; k--) this.remove(k);
    if (this.mesh) this.mesh.count = 0;
  }

  setHidden(on: boolean): void {
    if (on) this.clear();
    if (this.mesh) this.mesh.visible = !on;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.clear();
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.geo?.dispose();
    this.mesh = null;
  }
}
