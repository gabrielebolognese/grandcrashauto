import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { FLAT } from './config';
import { FLAT_UNIFORMS } from './ground';

/** What the ice sheet needs from its host (FlatWorld). */
export interface IceHost {
  readonly active: boolean;
  readonly kind: string | null;
  /** The floor's colliders must follow the holes (rebuilt around them). */
  rebuildFloor(): void;
}

/** A crack (state 1) or a hole (state 2): pattern coords (m from the flat centre), radius = half side for holes. */
interface Crack {
  px: number;
  pz: number;
  r: number;
  state: 1 | 2;
  /** real seconds when it formed */
  t: number;
}

interface Plate {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  /** full sizes (m) */
  w: number;
  d: number;
  th: number;
  volume: number;
  alive: boolean;
}

const MAX_CRACKS = 12;
const MAX_HOLES = 4;
/** The sea floor under the holes (m). */
export const ICE_DEEP = -40;
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _corner = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _at = { x: 0, y: 0, z: 0 };
const _tv = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0, w: 1 };
const _vv = { x: 0, y: 0, z: 0 };
const _wv = { x: 0, y: 0, z: 0 };
const _blastV = new THREE.Vector3();
const CORNERS: [number, number][] = [[1, 1], [-1, 1], [1, -1], [-1, -1]];

/**
 * G07 slice C · the ice sheet breakup. Big blasts (≥ crackRadius m) and hard impacts crack the ice (a radial
 * fracture decal in the floor shader); a second hit inside a crack BREAKS it: a square hole with a ragged edge opens
 * (the floor shader discards it, black water quads show below, the floor colliders are rebuilt around it, the sea
 * floor is 40 m down) and 4–12 ice plates (pooled dynamic boxes, 6–18 m) burst out of it, tilt, crash back and float
 * (per-corner buoyancy: they bob, tip under heavy things and slide them off into the water). ≤ 4 holes (the oldest
 * freezes over again), ≤ 48 plates (24 on low quality).
 */
export class IceSheet {
  private cracks: Crack[] = [];
  private plates: Plate[] = [];
  private mesh: THREE.InstancedMesh | null = null;
  private water: THREE.InstancedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private waterMat: THREE.MeshStandardMaterial | null = null;
  private time = 0;
  private dirty = false;
  stats = { cracks: 0, breaks: 0, reused: 0 };

  constructor(
    private ctx: GameContext,
    private host: IceHost,
  ) {}

  private get on(): boolean {
    return this.host.active && this.host.kind === 'ice';
  }

  private get holes(): number {
    let n = 0;
    for (const c of this.cracks) if (c.state === 2) n++;
    return n;
  }

  /** LOCAL → pattern (m from the flat centre). */
  private px(x: number): number {
    return x + this.ctx.origin.offset.x - FLAT.centre.ax;
  }
  private pz(z: number): number {
    return z + this.ctx.origin.offset.z - FLAT.centre.az;
  }

  private holeAt(x: number, z: number): boolean {
    if (!this.on) return false;
    const px = this.px(x);
    const pz = this.pz(z);
    for (let i = 0; i < this.cracks.length; i++) {
      const c = this.cracks[i];
      if (c.state === 2 && Math.abs(px - c.px) < c.r && Math.abs(pz - c.pz) < c.r) return true;
    }
    return false;
  }

  /** Surface height (LOCAL): 0 on the ice, the sea floor in a hole (the water is above it). */
  heightAt(x: number, z: number): number {
    return this.holeAt(x, z) ? ICE_DEEP : 0;
  }

  /** Open water level under broken ice (LOCAL), else null. */
  waterAt(x: number, z: number): number | null {
    return this.holeAt(x, z) ? FLAT.ice.waterLevel : null;
  }

  // ─────────────────────────────── hits ───────────────────────────────
  onBlast(pos: THREE.Vector3, radius: number): void {
    if (!this.on || !(radius >= FLAT.ice.crackRadius)) return;
    this.hit(pos, Math.min(26, Math.max(10, radius * 1.1)), radius);
  }

  onImpact(pos: THREE.Vector3, force: number): void {
    if (!this.on || !(force > FLAT.ice.crackImpulse)) return;
    this.hit(pos, 10, 6);
  }

  /** Video maker: crack (or crack + break at once) the ice at a LOCAL point. */
  strike(pos: THREE.Vector3, breakIt: boolean, r = 16): string {
    if (!this.on) return 'error: only on the ice sheet (flat ice)';
    this.hit(pos, r, 20);
    if (!breakIt) return `cracked the ice (radius ${Math.round(r)} m): another hit there breaks it`;
    const c = this.cracks[this.cracks.length - 1];
    if (c && c.state === 1) c.t = -1e9; // let the second hit count at once
    this.hit(pos, r, 20);
    return `broke the ice: a ${Math.round(r * 2)} m hole, ${this.json().plates} plates floating`;
  }

  private hit(pos: THREE.Vector3, r: number, blast: number): void {
    const px = this.px(pos.x);
    const pz = this.pz(pos.z);
    const now = this.time;
    for (const c of this.cracks) {
      const d = Math.sqrt((px - c.px) ** 2 + (pz - c.pz) ** 2);
      if (c.state === 2 && Math.abs(px - c.px) < c.r + 2 && Math.abs(pz - c.pz) < c.r + 2) return; // already open water
      // a second hit inside a crack (not the same blast's twin events) breaks it
      if (c.state === 1 && d < c.r * FLAT.ice.reHit && now - c.t > 0.5) {
        c.state = 2;
        c.r = Math.min(26, Math.max(c.r, r));
        c.t = now;
        this.breakOut(c, pos, blast);
        return;
      }
      if (c.state === 1 && d < c.r * FLAT.ice.reHit) return; // the same blast twice
    }
    if (this.cracks.length >= MAX_CRACKS) this.dropOldest(false);
    this.cracks.push({ px, pz, r, state: 1, t: now });
    this.stats.cracks++;
    this.dirty = true;
    this.crunch(pos, 0.6);
  }

  private dropOldest(holeOnly: boolean, keep?: Crack): void {
    const i = this.cracks.findIndex((c) => c !== keep && (!holeOnly || c.state === 2));
    if (i < 0) return;
    const c = this.cracks[i];
    this.cracks.splice(i, 1);
    if (c.state === 2) {
      this.freePlatesIn(c);
      this.host.rebuildFloor();
    }
    this.dirty = true;
  }

  /** The hole opens: colliders around it, plates burst out of it. */
  private breakOut(c: Crack, pos: THREE.Vector3, blast: number): void {
    const { ctx } = this;
    if (this.holes > MAX_HOLES) this.dropOldest(true, c);
    this.stats.breaks++;
    this.dirty = true;
    this.host.rebuildFloor();
    this.ensureMeshes();
    // tile the square with 4–12 plates (6–18 m), jittered, tilted, thrown up and out from the blast
    const P = FLAT.ice.plates;
    const side = c.r * 2;
    const avg = (P.size[0] + P.size[1]) / 2;
    const n = Math.max(P.min, Math.min(P.max, Math.round((side / avg) ** 2)));
    const cols = Math.max(2, Math.ceil(Math.sqrt(n)));
    const rows = Math.max(2, Math.ceil(n / cols));
    const cw = side / cols;
    const cd = side / rows;
    const o = ctx.origin.offset;
    const lx0 = c.px + FLAT.centre.ax - o.x - c.r;
    const lz0 = c.pz + FLAT.centre.az - o.z - c.r;
    const th = FLAT.ice.thickness;
    for (let i = 0; i < cols; i++)
      for (let j = 0; j < rows; j++) {
        const pl = this.takePlate();
        if (!pl) break;
        const w = Math.min(P.size[1], Math.max(P.size[0] * 0.5, cw * (0.8 + Math.random() * 0.14)));
        const d = Math.min(P.size[1], Math.max(P.size[0] * 0.5, cd * (0.8 + Math.random() * 0.14)));
        const x = lx0 + (i + 0.5) * cw + (Math.random() - 0.5) * cw * 0.12;
        const z = lz0 + (j + 0.5) * cd + (Math.random() - 0.5) * cd * 0.12;
        this.placePlate(pl, x, z, w, d, th);
        // the burst: up and away from the blast, tumbling
        _blastV.set(x - pos.x, 0, z - pos.z);
        const dist = Math.max(1, _blastV.length());
        _blastV.multiplyScalar(1 / dist);
        const k = Math.min(1.6, 0.4 + blast / 30) * Math.max(0.3, 1 - dist / (c.r * 2.2));
        const up = (3 + Math.random() * 5) * k;
        const out = (2 + Math.random() * 5) * k;
        pl.body.setLinvel({ x: _blastV.x * out, y: up, z: _blastV.z * out }, true);
        pl.body.setAngvel({ x: (Math.random() - 0.5) * 2.4 * k, y: (Math.random() - 0.5) * 0.8, z: (Math.random() - 0.5) * 2.4 * k }, true);
      }
    // spray + shards + the crunch
    try {
      _p.set(pos.x, FLAT.ice.waterLevel, pos.z);
      ctx.fx.splash?.({ position: _p, velocity: _blastV.set(0, 9, 0), size: Math.min(4, 1.2 + c.r / 8) });
      ctx.fx.debrisBurst?.({ position: _p.set(pos.x, 0.3, pos.z), velocity: _blastV.set(0, 12, 0), count: 26, size: 0.5, kind: 'panel' });
      ctx.fx.dust(_p, 1, 0xe8f4ff);
    } catch {
      /* fx */
    }
    this.crunch(pos, 1);
  }

  /** Ice cracking: a camera kick nearby (the blast already sounds). */
  private crunch(pos: THREE.Vector3, k: number): void {
    const cam = this.ctx.engine.camera.position;
    const d = cam.distanceTo(pos);
    if (d < 250) this.ctx.cameraRig.shake(0.35 * k * (1 - d / 250), 0.5 + 0.4 * k);
  }

  // ─────────────────────────────── plates ───────────────────────────────
  private poolSize(): number {
    const P = FLAT.ice.plates;
    return this.ctx.quality.level === 'low' ? P.poolPhone : P.pool;
  }

  private takePlate(): Plate | null {
    for (const p of this.plates) if (!p.alive) return p;
    if (this.plates.length >= this.poolSize()) {
      // the pool is full: the oldest-indexed live plate goes (it was far gone anyway)
      return this.plates[this.stats.reused++ % this.plates.length];
    }
    const { physics } = this.ctx;
    const body = physics.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setLinearDamping(0.15).setAngularDamping(0.35).setCanSleep(true));
    const collider = physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(1, 0.5, 1).setDensity(880).setFriction(0.12).setRestitution(0.04).setCollisionGroups(groups(G.PROP, G.ALL)),
      body,
    );
    physics.tag(collider, { kind: 'prop', material: 'glass' });
    body.setEnabled(false);
    const p: Plate = { body, collider, w: 2, d: 2, th: 1, volume: 4, alive: false };
    this.plates.push(p);
    return p;
  }

  private placePlate(p: Plate, x: number, z: number, w: number, d: number, th: number): void {
    p.w = w;
    p.d = d;
    p.th = th;
    p.volume = w * d * th;
    p.alive = true;
    // a fresh shape for the size (cuboid half extents), mass from the density
    p.collider.setHalfExtents({ x: w / 2, y: th / 2, z: d / 2 });
    p.collider.setDensity(880);
    _q.setFromAxisAngle(_p.set(0, 1, 0), (Math.random() - 0.5) * 0.35);
    p.body.setTranslation({ x, y: FLAT.ice.waterLevel + th * 0.1, z }, true);
    p.body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    p.body.setEnabled(true);
    p.body.wakeUp();
  }

  private freePlatesIn(c: Crack): void {
    const o = this.ctx.origin.offset;
    for (const p of this.plates) {
      if (!p.alive) continue;
      const t = p.body.translation(_tv as RAPIER.Vector);
      const px = t.x + o.x - FLAT.centre.ax;
      const pz = t.z + o.z - FLAT.centre.az;
      if (Math.abs(px - c.px) < c.r + 10 && Math.abs(pz - c.pz) < c.r + 10) this.freePlate(p);
    }
  }

  private freePlate(p: Plate): void {
    p.alive = false;
    p.body.setEnabled(false);
  }

  /** Per-corner buoyancy (ρ g V/4 × submerged fraction of each corner's column) + water drag. Awake plates only. */
  fixedUpdate(dt: number): void {
    if (!this.on) return;
    const level = FLAT.ice.waterLevel;
    for (const p of this.plates) {
      if (!p.alive) continue;
      const b = p.body;
      if (b.isSleeping()) continue;
      const t = b.translation(_tv as RAPIER.Vector);
      if (t.y < ICE_DEEP - 10) {
        this.freePlate(p); // fell through somewhere: gone
        continue;
      }
      const r = b.rotation(_rv as RAPIER.Rotation);
      _q.set(r.x, r.y, r.z, r.w);
      const lift = 1000 * 9.81 * p.volume * 0.25;
      let sub = 0;
      for (const [sx, sz] of CORNERS) {
        _corner.set((sx * p.w) / 2.4, -p.th / 2, (sz * p.d) / 2.4).applyQuaternion(_q);
        const by = t.y + _corner.y;
        const s = Math.min(1, Math.max(0, (level - by) / p.th));
        if (s <= 0) continue;
        sub += s * 0.25;
        _imp.x = 0;
        _imp.y = lift * s * dt;
        _imp.z = 0;
        _at.x = t.x + _corner.x;
        _at.y = by;
        _at.z = t.z + _corner.z;
        b.applyImpulseAtPoint(_imp, _at, true);
      }
      if (sub > 0) {
        const m = b.mass();
        const v = b.linvel(_vv as RAPIER.Vector);
        const k = 1 - Math.exp(-0.9 * dt * sub);
        const kv = 1 - Math.exp(-2.2 * dt * sub);
        _imp.x = -v.x * k * m;
        _imp.y = -v.y * kv * m;
        _imp.z = -v.z * k * m;
        b.applyImpulse(_imp, true);
        const w = b.angvel(_wv as RAPIER.Vector);
        const ka = Math.exp(-1.4 * dt * sub);
        _wv.x = w.x * ka;
        _wv.y = w.y * ka;
        _wv.z = w.z * ka;
        b.setAngvel(_wv, true);
      }
    }
  }

  // ─────────────────────────────── visuals ───────────────────────────────
  /** First entry (under the warp): the plate + water meshes exist (hidden); their materials join the warm queue. */
  prepare(): THREE.Material[] {
    this.ensureMeshes(false);
    return [this.mat, this.waterMat].filter((m): m is THREE.MeshStandardMaterial => !!m);
  }

  private ensureMeshes(warm = true): void {
    if (this.mesh) return;
    const { ctx } = this;
    const pool = this.poolSize();
    this.mat = new THREE.MeshStandardMaterial({ color: 0xd6ebf7, roughness: 0.16, metalness: 0.05, emissive: 0x0b2236, emissiveIntensity: 0.25 });
    this.mat.name = 'flatworld.icePlate';
    const box = new THREE.BoxGeometry(1, 1, 1);
    this.mesh = new THREE.InstancedMesh(box, this.mat, pool);
    this.mesh.count = 0;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'flatworld-ice-plates';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'flatworld';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.waterMat = new THREE.MeshStandardMaterial({ color: 0x02080e, roughness: 0.05, metalness: 0.1 });
    this.waterMat.name = 'flatworld.iceWater';
    const quad = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.water = new THREE.InstancedMesh(quad, this.waterMat, MAX_HOLES + 1);
    this.water.count = 0;
    this.water.receiveShadow = true;
    this.water.frustumCulled = false;
    this.water.name = 'flatworld-ice-water';
    this.water.userData.noOriginShift = true;
    this.water.userData.owner = 'flatworld';
    this.mesh.visible = false;
    this.water.visible = false;
    ctx.engine.scene.add(this.mesh, this.water);
    if (warm)
      warmMaterials(ctx, [
        { material: this.mat, instanced: true, shadow: true },
        { material: this.waterMat, instanced: true },
      ]);
  }

  update(realDt: number): void {
    this.time += realDt;
    if (this.dirty) this.writeUniforms();
    const mesh = this.mesh;
    const water = this.water;
    if (!mesh || !water) return;
    if (!this.on) {
      mesh.visible = false;
      water.visible = false;
      return;
    }
    let n = 0;
    for (const p of this.plates) {
      if (!p.alive) continue;
      const t = p.body.translation(_tv as RAPIER.Vector);
      const r = p.body.rotation(_rv as RAPIER.Rotation);
      _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(p.w, p.th, p.d));
      mesh.setMatrixAt(n++, _m);
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n > 0) mesh.instanceMatrix.needsUpdate = true;
    const o = this.ctx.origin.offset;
    let h = 0;
    for (const c of this.cracks) {
      if (c.state !== 2) continue;
      const side = c.r * 2 + 4;
      _m.compose(_p.set(c.px + FLAT.centre.ax - o.x, FLAT.ice.waterLevel, c.pz + FLAT.centre.az - o.z), _q.identity(), _s.set(side, 1, side));
      water.setMatrixAt(h++, _m);
    }
    water.count = h;
    water.visible = h > 0;
    if (h > 0) water.instanceMatrix.needsUpdate = true;
  }

  private writeUniforms(): void {
    this.dirty = false;
    const U = FLAT_UNIFORMS.uIce.value;
    for (let i = 0; i < U.length; i++) {
      const c = this.cracks[i];
      if (c) U[i].set(c.px, c.pz, c.r, c.state);
      else U[i].set(0, 0, 0, 0);
    }
  }

  /**
   * Ice floor rectangles relative to the floor body (at LOCAL bx, bz): the square ±half minus every hole, as
   * [cx, cz, hx, hz]. Empty list = no holes (one plain cuboid).
   */
  floorRects(half: number, bx: number, bz: number): number[][] {
    const holes: [number, number, number, number][] = [];
    if (this.on) {
      const o = this.ctx.origin.offset;
      for (const c of this.cracks) {
        if (c.state !== 2) continue;
        const x = c.px + FLAT.centre.ax - o.x - bx;
        const z = c.pz + FLAT.centre.az - o.z - bz;
        holes.push([Math.max(-half, x - c.r), Math.min(half, x + c.r), Math.max(-half, z - c.r), Math.min(half, z + c.r)]);
      }
    }
    if (!holes.length) return [];
    const xs = [-half, half];
    for (const h of holes) xs.push(h[0], h[1]);
    xs.sort((a, b) => a - b);
    const out: number[][] = [];
    for (let i = 0; i + 1 < xs.length; i++) {
      const x0 = xs[i];
      const x1 = xs[i + 1];
      if (x1 - x0 < 0.01) continue;
      const mid = (x0 + x1) / 2;
      const cut = holes.filter((h) => h[0] < mid && h[1] > mid).map((h) => [h[2], h[3]]).sort((a, b) => a[0] - b[0]);
      let z = -half;
      for (const [z0, z1] of cut) {
        if (z0 > z + 0.01) out.push([(x0 + x1) / 2, (z + z0) / 2, (x1 - x0) / 2, (z0 - z) / 2]);
        z = Math.max(z, z1);
      }
      if (half > z + 0.01) out.push([(x0 + x1) / 2, (z + half) / 2, (x1 - x0) / 2, (half - z) / 2]);
    }
    return out;
  }

  get hasHoles(): boolean {
    return this.on && this.holes > 0;
  }

  /** Everything back to solid ice (kind swaps, leaving, Earth). */
  reset(): void {
    const had = this.cracks.length > 0;
    this.cracks.length = 0;
    for (const p of this.plates) if (p.alive) this.freePlate(p);
    this.dirty = true;
    if (had) this.writeUniforms();
    if (this.mesh) this.mesh.visible = false;
    if (this.water) this.water.visible = false;
  }

  json(): Record<string, unknown> {
    let alive = 0;
    for (const p of this.plates) if (p.alive) alive++;
    return { cracks: this.cracks.filter((c) => c.state === 1).length, holes: this.holes, plates: alive, pool: this.plates.length, made: this.stats.cracks, breaks: this.stats.breaks, reused: this.stats.reused };
  }

  dispose(): void {
    for (const p of this.plates) this.ctx.physics.removeBody(p.body);
    this.plates.length = 0;
    for (const m of [this.mesh, this.water]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.mat?.dispose();
    this.waterMat?.dispose();
    this.mesh = null;
    this.water = null;
  }
}
