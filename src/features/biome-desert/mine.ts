import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { DESERT_SITES, mineBlastLine, mineHaulPath, type MineSite } from '../../terrain/gen/desertSites';
import { CFG } from './config';
import { GeoKit } from './geo';

/**
 * B05 · one open-pit mine near the player (site: gen/desertSites.ts, the pit itself is terrain): the rim's marker
 * posts and light towers, the crusher tower with its hopper, the conveyor to the ore stockpile, the workshop sheds
 * and tanks (one merged static mesh + one fixed body of cuboids), the crusher (own mesh: D01, collapses), the
 * explosives store (own mesh: D01 — shoot it and the WHOLE bench goes at once + an E05 rock slide onto the pit
 * floor), the haul trucks (one InstancedMesh, kinematic bodies near the player, D01 each) grinding up and down the
 * spiral ramp, and the blast lines: every 5 game minutes 12 staged F01 blasts rip along one bench (200 m of rock
 * dust). Everything hangs off a root Group at the pit centre (LOCAL, core shifts it); ABSOLUTE site data.
 */

const INFO = newInfo();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _h = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _r = { x: 0, y: 0, z: 0, w: 1 };

const YELLOW = 0xe8b830;
const STEEL = 0x8c9096;
const CONCRETE = 0xc9c3b6;
const RUST = 0x9c4423;
const TIRE = 0x26221f;
const ORE = 0x6e6258;
const DUST = 0xb49a80;

interface Truck {
  s: number;
  dir: 1 | -1;
  wait: number;
  dead: boolean;
  body: RAPIER_T.RigidBody | null;
  handle: DestructibleHandle | null;
  /** LOCAL pose this frame. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

interface Line {
  pts: number[];
  i: number;
  t: number;
  stagger: number;
  big: boolean;
}

export class MineRt {
  readonly root = new THREE.Group();
  built = false;
  failed = false;
  damaged = false;
  dist = 0;
  /** Blasts fired so far, the last bench blasted. */
  blasts = 0;
  lastBench = 0;
  private job: Generator<void, void, void> | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private crusherCol: RAPIER_T.Collider | null = null;
  private storeCol: RAPIER_T.Collider | null = null;
  private meshes: THREE.Mesh[] = [];
  private crusher: THREE.Mesh | null = null;
  private store: THREE.Mesh | null = null;
  private trucksMesh: THREE.InstancedMesh | null = null;
  private trucks: Truck[] = [];
  private path: Float64Array = new Float64Array(0);
  private cum: Float64Array = new Float64Array(0);
  private len = 0;
  private handles: DestructibleHandle[] = [];
  private crusherH: DestructibleHandle | null = null;
  private storeH: DestructibleHandle | null = null;
  private lines: Line[] = [];
  /** Deferred work out of D01 callbacks. */
  private pendingCrusher = false;
  private pendingStore = false;
  private dustT = 0;
  private dustPts: number[] = [];
  /** ABSOLUTE positions of the crusher / store (for commands and aims), ground under them. */
  readonly crusherAbs = { x: 0, y: 0, z: 0 };
  readonly storeAbs = { x: 0, y: 0, z: 0 };
  readonly gateAbs = { x: 0, y: 0, z: 0, heading: 0 };
  storeGone = false;
  crusherGone = false;

  constructor(
    private ctx: GameContext,
    readonly site: MineSite,
    private low: boolean,
    private onMoment: (kind: 'bench' | 'crusher', abs: { x: number; z: number }) => void,
  ) {
    this.root.name = 'desert.mine';
    this.root.userData.owner = 'desert';
    this.place();
    ctx.engine.scene.add(this.root);
    this.job = this.buildJob();
    const M = site;
    const a = M.rampA[0] - 0.3;
    const r = M.R + 230;
    this.gateAbs.x = M.cx + Math.cos(a) * r;
    this.gateAbs.z = M.cz + Math.sin(a) * r;
    this.gateAbs.y = this.ground(this.gateAbs.x, this.gateAbs.z);
    // facing the pit centre
    this.gateAbs.heading = (((Math.atan2(M.cx - this.gateAbs.x, -(M.cz - this.gateAbs.z)) * 180) / Math.PI) + 360) % 360;
  }

  /** Root at the pit centre (LOCAL, y = 0). */
  private place(): void {
    const o = this.ctx.origin.offset;
    this.root.position.set(this.site.cx - o.x, 0, this.site.cz - o.z);
  }

  private ground(ax: number, az: number): number {
    return sampleTerrain(ax, az, INFO);
  }

  /** One slice of the build; true when done. */
  step(): boolean {
    if (!this.job) return true;
    try {
      if (this.job.next().done) {
        this.job = null;
        this.built = true;
        return true;
      }
    } catch (err) {
      reportError('[desert] mine build', err);
      this.job = null;
      this.failed = true;
      return true;
    }
    return false;
  }

  /** Build everything now (teleports / commands behind the fade). */
  flush(): void {
    while (this.job && !this.step());
  }

  private *buildJob(): Generator<void, void, void> {
    const ctx = this.ctx;
    const M = this.site;
    const mat = libMaterial('vc.flat', ctx);
    const cx = M.cx;
    const cz = M.cz;
    const at = (a: number, r: number) => ({ x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r });
    // the fixed body (cuboids in the root frame)
    const o = ctx.origin.offset;
    this.body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(cx - o.x, 0, cz - o.z));
    const cuboid = (lx: number, ly: number, lz: number, hx: number, hy: number, hz: number, yaw: number, material: string): RAPIER_T.Collider => {
      _q.setFromEuler(_e.set(0, yaw, 0, 'YXZ'));
      const c = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(lx, ly, lz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD, G.PLAYER | G.NPC | G.DEBRIS | G.PROP | G.PARKED | G.PLANE)),
        this.body!,
      );
      ctx.physics.tag(c, { kind: 'building', material: material as 'concrete' });
      return c;
    };
    yield;

    // ── static: rim posts, light towers, sheds, tanks, conveyor + stockpile ──
    const K = new GeoKit();
    const nPosts = Math.floor((Math.PI * 2 * (M.R + 14)) / 38);
    for (let k = 0; k < nPosts; k++) {
      const a = (k / nPosts) * Math.PI * 2;
      const p = at(a, M.R + 14);
      const y = this.ground(p.x, p.z);
      K.box(p.x - cx, y + 0.8, p.z - cz, 0.35, 1.6, 0.35, k % 2 ? 0xf07a20 : 0xf4f0e8, -a);
    }
    yield;
    for (let k = 0; k < 4; k++) {
      const a = M.rampA[0] + 0.8 + (k * Math.PI) / 2;
      const p = at(a, M.R + 34);
      const y = this.ground(p.x, p.z);
      K.cyl(p.x - cx, y, p.z - cz, 0.25, 0.4, 20, STEEL, 6);
      K.box(p.x - cx, y + 20.5, p.z - cz, 3.6, 1.2, 1.2, 0xfff2c8, -a + Math.PI / 2);
      K.box(p.x - cx + Math.cos(a) * 1.5, y + 1, p.z - cz + Math.sin(a) * 1.5, 2.4, 2, 1.6, YELLOW, -a);
    }
    // workshop: two sheds, fuel tanks, an office
    {
      const a = M.rampA[0] - 1.25;
      const p = at(a, M.R + 140);
      const y = this.ground(p.x, p.z);
      const yaw = -a + Math.PI / 2;
      const ux = Math.cos(a + Math.PI / 2);
      const uz = Math.sin(a + Math.PI / 2);
      for (const s of [-1, 1]) {
        const x = p.x + ux * s * 24 - cx;
        const z = p.z + uz * s * 24 - cz;
        K.box(x, y + 5, z, 34, 10, 20, s < 0 ? 0xd8d0c0 : 0xc8c0b0, yaw);
        K.box(x, y + 10.6, z, 35, 1.2, 21, RUST, yaw);
        K.box(x + Math.cos(a) * 10.1, y + 4, z + Math.sin(a) * 10.1, 10, 8, 0.4, 0x5a5650, yaw);
        cuboid(x, y + 5, z, 17, 5, 10, -yaw, 'metal');
      }
      for (let t = 0; t < 3; t++) {
        const x = p.x - Math.cos(a) * 26 + ux * (t - 1) * 8 - cx;
        const z = p.z - Math.sin(a) * 26 + uz * (t - 1) * 8 - cz;
        K.cyl(x, y, z, 3, 3, 9, 0xf0ece4, 12);
        K.cyl(x, y + 9, z, 0.6, 3, 1.2, 0xd8d4cc, 12);
      }
      K.box(p.x + ux * 52 - cx, y + 2, p.z + uz * 52 - cz, 12, 4, 6, 0xe8e0d0, yaw);
      K.box(p.x + ux * 52 - cx, y + 4.2, p.z + uz * 52 - cz, 12.4, 0.4, 6.4, 0x4a7a8c, yaw);
    }
    yield;
    // crusher position (own mesh below) + the conveyor running out to the stockpile
    const ac = M.rampA[0] - 0.55;
    const pc = at(ac, M.R + 95);
    const yc = this.ground(pc.x, pc.z);
    this.crusherAbs.x = pc.x;
    this.crusherAbs.y = yc;
    this.crusherAbs.z = pc.z;
    {
      const ox = Math.cos(ac);
      const oz = Math.sin(ac);
      const L = 190;
      const x0 = pc.x + ox * 12;
      const z0 = pc.z + oz * 12;
      const x1 = pc.x + ox * (12 + L);
      const z1 = pc.z + oz * (12 + L);
      const y1 = this.ground(x1, z1);
      K.beam(x0 - cx, yc + 24, z0 - cz, x1 - cx, y1 + 38, z1 - cz, 3.2, 0x7a7e82);
      K.beam(x0 - cx, yc + 25.8, z0 - cz, x1 - cx, y1 + 39.8, z1 - cz, 2.2, 0x4a4a4c);
      for (let k = 1; k <= 5; k++) {
        const t = k / 6;
        const x = x0 + (x1 - x0) * t;
        const z = z0 + (z1 - z0) * t;
        const gy = this.ground(x, z);
        const top = yc + 24 + (y1 + 38 - yc - 24) * t;
        K.beam(x - cx - oz * 1.2, gy, z - cz + ox * 1.2, x - cx - oz * 1.2, top, z - cz + ox * 1.2, 0.7, STEEL);
        K.beam(x - cx + oz * 1.2, gy, z - cz - ox * 1.2, x - cx + oz * 1.2, top, z - cz - ox * 1.2, 0.7, STEEL);
      }
      const sx = x1 + ox * 26;
      const sz = z1 + oz * 26;
      const sy = this.ground(sx, sz);
      K.cyl(sx - cx, sy - 2, sz - cz, 3, 48, 36, ORE, 14);
      cuboid(sx - cx, sy + 8, sz - cz, 26, 10, 26, 0, 'stone');
    }
    const sgeo = K.build();
    const sm = new THREE.Mesh(sgeo, mat);
    sm.name = 'desert.mine.static';
    sm.castShadow = true;
    sm.receiveShadow = true;
    this.root.add(sm);
    this.meshes.push(sm);
    yield;

    // ── crusher tower (own mesh: D01, it collapses) ──
    {
      const k = new GeoKit();
      const x = pc.x - cx;
      const z = pc.z - cz;
      const yaw = -ac;
      k.box(x, yc + 7, z, 22, 14, 22, 0x9a9690, yaw);
      k.box(x, yc + 14 + 15, z, 13, 30, 13, YELLOW, yaw);
      k.cyl(x, yc + 44, z, 10, 3.5, 9, 0x8c8a86, 10);
      k.box(x, yc + 53.4, z, 14, 1, 14, RUST, yaw);
      for (const s of [-1, 1]) k.beam(x + s * 6, yc + 14, z - 6, x + s * 9, yc + 44, z - 9, 0.8, STEEL);
      k.box(x + Math.cos(ac) * 8, yc + 22, z + Math.sin(ac) * 8, 6, 4, 6, 0x5a5e62, yaw);
      const cm = new THREE.Mesh(k.build(), mat);
      cm.name = 'desert.mine.crusher';
      cm.castShadow = true;
      cm.receiveShadow = true;
      this.root.add(cm);
      this.crusher = cm;
      this.meshes.push(cm);
      this.crusherCol = cuboid(x, yc + 20, z, 9, 20, 9, -yaw, 'metal');
      const dmg = ctx.damage;
      if (dmg) {
        this.crusherH = dmg.register({
          kind: 'structure',
          material: 'metal',
          center: _p.set(pc.x - o.x, yc + 24, pc.z - o.z),
          half: _h.set(10, 26, 10),
          yaw: ac,
          hp: CFG.mine.crusherHp,
          height: 54,
          onHit: () => {},
          onDestroyed: () => {
            this.pendingCrusher = true;
          },
        });
        this.handles.push(this.crusherH);
      }
    }
    yield;

    // ── explosives store (own mesh: D01 → the whole bench goes) ──
    {
      const as = M.rampA[0] + 1.7;
      const ps = at(as, M.R + 170);
      const ys = this.ground(ps.x, ps.z);
      this.storeAbs.x = ps.x;
      this.storeAbs.y = ys;
      this.storeAbs.z = ps.z;
      const x = ps.x - cx;
      const z = ps.z - cz;
      const yaw = -as + Math.PI / 2;
      const ox = Math.cos(as);
      const oz = Math.sin(as);
      const k = new GeoKit();
      k.box(x, ys + 2.3, z, 12, 4.6, 8, CONCRETE, yaw);
      k.box(x, ys + 4.8, z, 13, 0.4, 9, 0x8a847a, yaw);
      k.box(x - ox * 4.05, ys + 1.6, z - oz * 4.05, 3, 3, 0.2, 0x6a3a2a, yaw);
      // earth berm on three sides
      k.box(x + ox * 9, ys + 2.5, z + oz * 9, 22, 5, 4, 0xb8835a, yaw, 0.35);
      k.box(x - Math.sin(as) * 10, ys + 2.5, z + Math.cos(as) * 10, 4, 5, 14, 0xb8835a, yaw, 0, 0.3);
      k.box(x + Math.sin(as) * 10, ys + 2.5, z - Math.cos(as) * 10, 4, 5, 14, 0xb8835a, yaw, 0, -0.3);
      // the warning sign (red / white) and a red flag on a pole
      k.box(x - ox * 9, ys + 1.5, z - oz * 9, 0.2, 3, 0.2, STEEL, yaw);
      k.box(x - ox * 9, ys + 3.3, z - oz * 9, 3.2, 1.6, 0.12, 0xd8302a, yaw);
      k.box(x - ox * 9.08, ys + 3.3, z - oz * 9.08, 2.6, 0.5, 0.12, 0xf4f0e8, yaw);
      k.cyl(x + Math.sin(as) * 6, ys, z - Math.cos(as) * 6, 0.08, 0.1, 9, STEEL, 5);
      k.box(x + Math.sin(as) * 6 + 0.9, ys + 8.3, z - Math.cos(as) * 6, 1.8, 1.1, 0.05, 0xe02a22, yaw);
      const stm = new THREE.Mesh(k.build(), mat);
      stm.name = 'desert.mine.store';
      stm.castShadow = true;
      stm.receiveShadow = true;
      this.root.add(stm);
      this.store = stm;
      this.meshes.push(stm);
      this.storeCol = cuboid(x, ys + 2.3, z, 6, 2.3, 4, -yaw, 'concrete');
      const dmg = ctx.damage;
      if (dmg) {
        this.storeH = dmg.register({
          kind: 'structure',
          material: 'concrete',
          center: _p.set(ps.x - o.x, ys + 2.5, ps.z - o.z),
          half: _h.set(7, 3, 5),
          yaw: as,
          hp: CFG.mine.storeHp,
          height: 5,
          onHit: () => {},
          onDestroyed: () => {
            this.pendingStore = true;
          },
        });
        this.handles.push(this.storeH);
      }
    }
    yield;

    // ── haul road (path ABSOLUTE → root-local, ground from the pure sampler) + trucks ──
    const raw = mineHaulPath(M);
    const n = raw.length / 3;
    this.path = new Float64Array(n * 3);
    this.cum = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      // mineHaulPath: (x, z, depth) triplets
      const ax = raw[i * 3];
      const az = raw[i * 3 + 1];
      this.path[i * 3] = ax - cx;
      this.path[i * 3 + 1] = this.ground(ax, az);
      this.path[i * 3 + 2] = az - cz;
      if (i > 0) {
        const dx = this.path[i * 3] - this.path[i * 3 - 3];
        const dy = this.path[i * 3 + 1] - this.path[i * 3 - 2];
        const dz = this.path[i * 3 + 2] - this.path[i * 3 - 1];
        this.cum[i] = this.cum[i - 1] + Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
    }
    this.len = this.cum[n - 1];
    yield;
    const count = Math.max(0, Math.min(6, (this.low ? CFG.mine.trucksLow : CFG.mine.trucks) | 0));
    if (count > 0) {
      const tg = truckGeometry();
      const tm = new THREE.InstancedMesh(tg, mat, count);
      tm.name = 'desert.mine.trucks';
      tm.castShadow = true;
      tm.receiveShadow = true;
      tm.frustumCulled = false;
      tm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      tm.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3).fill(1), 3);
      this.root.add(tm);
      this.trucksMesh = tm;
      for (let i = 0; i < count; i++) {
        const tr: Truck = { s: (this.len * (i + 0.35)) / count, dir: i % 2 ? 1 : -1, wait: 0, dead: false, body: null, handle: null, x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
        this.pose(tr);
        const body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(tr.x, tr.y + 3.4, tr.z).setEnabled(false));
        const c = ctx.physics.world.createCollider(RAPIER.ColliderDesc.cuboid(4, 3.2, 7).setCollisionGroups(groups(G.WORLD, G.PLAYER | G.NPC | G.DEBRIS | G.PROP | G.PARKED | G.PLANE)), body);
        ctx.physics.tag(c, { kind: 'building', material: 'metal' });
        tr.body = body;
        const dmg = ctx.damage;
        if (dmg) {
          const idx = i;
          tr.handle = dmg.register({
            kind: 'vehicle',
            material: 'metal',
            center: _p.set(tr.x, tr.y + 3.4, tr.z),
            half: _h.set(4, 3.4, 7),
            yaw: tr.yaw,
            hp: CFG.mine.truckHp,
            height: 7,
            colliders: [c.handle],
            onHit: () => {},
            onDestroyed: () => {
              const T = this.trucks[idx];
              if (T) T.dead = true;
              this.truckDied(idx);
            },
          });
          this.handles.push(tr.handle);
        }
        this.trucks.push(tr);
        this.writeTruck(i);
      }
      tm.instanceMatrix.needsUpdate = true;
      if (tm.instanceColor) tm.instanceColor.needsUpdate = true;
    }
  }

  /** Truck pose (LOCAL) at its path distance. */
  private pose(tr: Truck): void {
    const P = this.path;
    const C = this.cum;
    const n = C.length;
    if (n < 2) return;
    const s = Math.max(0, Math.min(this.len, tr.s));
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (C[mid] <= s) lo = mid;
      else hi = mid;
    }
    const seg = C[hi] - C[lo] || 1;
    const t = (s - C[lo]) / seg;
    const dx = P[hi * 3] - P[lo * 3];
    const dy = P[hi * 3 + 1] - P[lo * 3 + 1];
    const dz = P[hi * 3 + 2] - P[lo * 3 + 2];
    const o = this.root.position;
    tr.x = o.x + P[lo * 3] + dx * t;
    tr.y = P[lo * 3 + 1] + dy * t;
    tr.z = o.z + P[lo * 3 + 2] + dz * t;
    const h = Math.sqrt(dx * dx + dz * dz) || 1;
    const fwd = tr.dir;
    tr.yaw = Math.atan2(dx * fwd, dz * fwd);
    tr.pitch = Math.atan2(dy * fwd, h);
  }

  private writeTruck(i: number): void {
    const tm = this.trucksMesh;
    const tr = this.trucks[i];
    if (!tm || !tr) return;
    const o = this.root.position;
    _q.setFromEuler(_e.set(-tr.pitch, tr.yaw, 0, 'YXZ'));
    _m.compose(_v.set(tr.x - o.x, tr.y, tr.z - o.z), _q, _s);
    tm.setMatrixAt(i, _m);
    _c.setRGB(tr.dead ? 0.22 : 1, tr.dead ? 0.2 : 1, tr.dead ? 0.18 : 1);
    tm.setColorAt(i, _c);
  }

  private truckDied(i: number): void {
    const tr = this.trucks[i];
    if (!tr) return;
    const ctx = this.ctx;
    _p.set(tr.x, tr.y + 4, tr.z);
    ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', fireball: 9, radius: 18, damage: false, source: 'desert.mine.truck' });
    ctx.damage?.debris.burst(_p, { count: 12, size: 1.1, look: 'metal', color: YELLOW, velocity: _v.set(0, 6, 0), speed: 12, hot: 0.5 });
    ctx.fx.dust(_p, 2.5, DUST);
    this.damaged = true;
  }

  update(dt: number, focusX: number, focusZ: number): void {
    if (!this.built) return;
    const ctx = this.ctx;
    // deferred D01 outcomes
    if (this.pendingCrusher) {
      this.pendingCrusher = false;
      this.collapseCrusher();
    }
    if (this.pendingStore) {
      this.pendingStore = false;
      this.blowStore();
    }
    // trucks (static on low quality)
    const tm = this.trucksMesh;
    if (tm && this.trucks.length) {
      const near = this.dist < CFG.mine.bodyR;
      const v = this.low ? 0 : CFG.mine.truckSpeed;
      for (let i = 0; i < this.trucks.length; i++) {
        const tr = this.trucks[i];
        if (!tr.dead && v > 0) {
          if (tr.wait > 0) tr.wait -= dt;
          else {
            tr.s += tr.dir * v * dt;
            if (tr.s >= this.len || tr.s <= 0) {
              tr.s = Math.max(0, Math.min(this.len, tr.s));
              tr.dir = tr.dir > 0 ? -1 : 1;
              tr.wait = 9;
            }
          }
          this.pose(tr);
        }
        this.writeTruck(i);
        const b = tr.body;
        if (b) {
          if (near !== b.isEnabled()) b.setEnabled(near);
          if (near) {
            b.setNextKinematicTranslation({ x: tr.x, y: tr.y + 3.4, z: tr.z });
            _q.setFromEuler(_e.set(-tr.pitch, tr.yaw, 0, 'YXZ'));
            _r.x = _q.x;
            _r.y = _q.y;
            _r.z = _q.z;
            _r.w = _q.w;
            b.setNextKinematicRotation(_r);
          }
        }
        if (tr.handle && !tr.dead) tr.handle.setPose(_p.set(tr.x, tr.y + 3.4, tr.z), tr.yaw);
      }
      tm.instanceMatrix.needsUpdate = true;
      if (tm.instanceColor) tm.instanceColor.needsUpdate = true;
    }
    // staged blast lines
    for (let k = this.lines.length - 1; k >= 0; k--) {
      const L = this.lines[k];
      L.t -= dt;
      while (L.t <= 0 && L.i < L.pts.length / 3) {
        this.fireHole(L.pts[L.i * 3], L.pts[L.i * 3 + 1], L.pts[L.i * 3 + 2], L.big, L.i);
        L.i++;
        L.t += L.stagger;
      }
      if (L.i >= L.pts.length / 3) {
        // the dust keeps rolling along the line for a few seconds
        for (let i = 0; i < L.pts.length; i++) this.dustPts.push(L.pts[i]);
        this.dustT = L.big ? 7 : 5;
        this.lines.splice(k, 1);
      }
    }
    if (this.dustT > 0) {
      this.dustT -= dt;
      const n = this.dustPts.length / 3;
      if (n > 0) {
        const i = Math.floor(Math.random() * n);
        const o = ctx.origin.offset;
        _p.set(this.dustPts[i * 3] - o.x + (Math.random() - 0.5) * 12, this.dustPts[i * 3 + 1] + 4 + Math.random() * 10, this.dustPts[i * 3 + 2] - o.z + (Math.random() - 0.5) * 12);
        ctx.fx.dust(_p, 2.2, DUST);
      }
      if (this.dustT <= 0) this.dustPts.length = 0;
    }
    void focusX;
    void focusZ;
  }

  /** A blast line on bench `bench` (1 … benches − 1; random when 0) at angle `a` (random when NaN). */
  blastLine(bench = 0, a = NaN, big = false): string {
    const M = this.site;
    const b = bench >= 1 && bench < M.benches ? bench : 1 + Math.floor(Math.random() * (M.benches - 1));
    const ang = Number.isFinite(a) ? a : Math.random() * Math.PI * 2;
    const C = CFG.mine;
    const count = big ? C.benchHoles : C.holes;
    const spacing = big ? 18 : C.spacing;
    const raw = mineBlastLine(M, b, ang, Math.max(1, Math.min(60, count | 0)), spacing);
    const pts: number[] = [];
    for (let i = 0; i < raw.length; i += 3) pts.push(raw[i], this.ground(raw[i], raw[i + 1]), raw[i + 1]); // (x, z, depth) → (x, y, z)
    this.lines.push({ pts, i: 0, t: 0.4, stagger: big ? C.benchStagger : C.stagger, big });
    this.lastBench = b;
    const dur = ((count - 1) * (big ? C.benchStagger : C.stagger) + 0.4).toFixed(1);
    return `💥 blast line on bench ${b} (${Math.round((M.benches - b) * M.step)} m above the floor): ${count} holes over ${Math.round((count - 1) * spacing)} m in ${dur} s`;
  }

  private fireHole(ax: number, y: number, az: number, big: boolean, i: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    _p.set(ax - o.x, y + 1.5, az - o.z);
    this.blasts++;
    try {
      if (ctx.fx.blast) ctx.fx.blast({ position: _p.clone(), tier: big && i % 4 === 0 ? 'huge' : 'medium', fireball: big ? 9 : 6, radius: big ? 30 : 22, impulse: 16, fires: false, chunks: i % 2 === 0, camera: i % 3 === 0, source: 'desert.mine' });
      else ctx.fx.explosionEx?.({ position: _p.clone(), radius: 8, kind: 'secondary', nearSurface: 'ground', light: i % 3 === 0 });
    } catch (err) {
      reportError('[desert] mine blast', err);
    }
    // rock thrown out over the bench edge (toward the pit centre), a column of rock dust
    _v.set(this.root.position.x - _p.x, 0, this.root.position.z - _p.z).normalize().multiplyScalar(9);
    _v.y = 11;
    ctx.damage?.debris.burst(_p, { count: big ? 10 : 7, size: big ? 1.6 : 1.2, look: 'stone', color: 0x9a8270, velocity: _v, speed: 12 });
    ctx.fx.dust(_p, big ? 4.5 : 3.6, DUST);
    _h.copy(_p).addScaledVector(_v, 1.2);
    _h.y += 8;
    ctx.fx.dust(_h, 3, 0xc4a888);
    (ctx.fx as { addColumn?(x: number, y: number, z: number, scale: number, seconds: number): void }).addColumn?.(_p.x, _p.y, _p.z, big ? 1.4 : 0.9, big ? 14 : 9);
  }

  /** The crusher tower comes down (after D01 killed it). */
  private collapseCrusher(): void {
    if (this.crusherGone) return;
    this.crusherGone = true;
    this.damaged = true;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const A = this.crusherAbs;
    if (this.crusher) this.crusher.visible = false;
    if (this.crusherCol && this.body && ctx.physics.world.getCollider(this.crusherCol.handle)) ctx.physics.world.removeCollider(this.crusherCol, false);
    this.crusherCol = null;
    _p.set(A.x - o.x, A.y + 30, A.z - o.z);
    ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', fireball: 12, radius: 20, damage: false, source: 'desert.mine.crusher' });
    const D = ctx.damage;
    if (D) {
      for (let k = 0; k < 4; k++) {
        _h.set(5.5, 7.5, 5.5);
        _q.setFromEuler(_e.set(Math.random() * 0.6, Math.random() * 3, Math.random() * 0.6));
        _v.set((Math.random() - 0.5) * 8, 2 + Math.random() * 4, (Math.random() - 0.5) * 8);
        D.debris.spawn({ position: _p.set(A.x - o.x, A.y + 16 + k * 9, A.z - o.z), quaternion: _q, half: _h, shape: 'box', look: 'metal', color: k % 2 ? YELLOW : 0x9a9690, velocity: _v, angular: _v.clone().multiplyScalar(0.2), life: 30, hot: 0.2 });
      }
      D.rubble.addPile({ center: _p.set(A.x - o.x, A.y, A.z - o.z), halfX: 14, halfZ: 14, height: 7, look: 'metal', color: 0x8c8a86, smoke: 0.6 });
    }
    ctx.fx.dust(_p.set(A.x - o.x, A.y + 6, A.z - o.z), 5, DUST);
    this.onMoment('crusher', A);
  }

  /** The explosives store goes up: a huge blast at the store + the WHOLE nearest bench in one rolling line + an E05
   *  rock slide from that bench onto the pit floor. */
  blowStore(): string {
    if (this.storeGone) return 'the explosives store is already gone (Tab → World → Restore destruction rebuilds the mine)';
    this.storeGone = true;
    this.damaged = true;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const S = this.storeAbs;
    if (this.store) this.store.visible = false;
    if (this.storeCol && ctx.physics.world.getCollider(this.storeCol.handle)) ctx.physics.world.removeCollider(this.storeCol, false);
    this.storeCol = null;
    if (this.storeH && !this.storeH.dead) this.storeH.kill();
    _p.set(S.x - o.x, S.y + 3, S.z - o.z);
    ctx.fx.blast?.({ position: _p.clone(), tier: 'huge', fireball: 34, radius: 60, impulse: 30, source: 'desert.mine.store' });
    ctx.damage?.rubble.addPile({ center: _p.set(S.x - o.x, S.y, S.z - o.z), halfX: 9, halfZ: 7, height: 2.5, look: 'concrete', color: 0x8a847a, smoke: 1 });
    // the bench nearest to the store's side of the pit: the upper ones (big walls, a long slide)
    const M = this.site;
    const a = Math.atan2(S.z - M.cz, S.x - M.cx);
    const bench = 1 + Math.floor(Math.random() * 2);
    const msg = this.blastLine(bench, a, true);
    // the slide: from that bench's wall down to the floor, once the line has rolled halfway
    const dR = (M.R - M.rFloor) / M.benches;
    const r = M.R - bench * dR - 6;
    const sx = M.cx + Math.cos(a) * r;
    const sz = M.cz + Math.sin(a) * r;
    window.setTimeout(() => {
      try {
        const sl = this.ctx.features.slides;
        if (sl) sl.start({ ax: sx, az: sz, kind: 'rock', width: 300, radius: 60, snap: 90, source: 'desert.mine' });
        else this.ctx.terrain?.overlays?.rockfall?.trigger(_p.set(sx - this.ctx.origin.offset.x, this.ground(sx, sz), sz - this.ctx.origin.offset.z), 60, true);
      } catch (err) {
        reportError('[desert] mine slide', err);
      }
    }, 1600);
    this.onMoment('bench', S);
    return `💥 the explosives store goes up (${Math.round(this.dist)} m from you) and takes the whole of bench ${bench} with it: ${CFG.mine.benchHoles} holes in ~${(CFG.mine.benchHoles * CFG.mine.benchStagger).toFixed(1)} s, then the wall slides onto the pit floor · ${msg}`;
  }

  /** Dispose everything (meshes: geometry is ours; the material is shared). */
  dispose(): void {
    const ctx = this.ctx;
    this.job = null;
    for (const h of this.handles) h.unregister();
    this.handles.length = 0;
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.meshes.length = 0;
    if (this.trucksMesh) {
      this.trucksMesh.removeFromParent();
      this.trucksMesh.geometry.dispose();
      this.trucksMesh.dispose();
      this.trucksMesh = null;
    }
    const w = ctx.physics.world;
    for (const t of this.trucks) if (t.body && w.getRigidBody(t.body.handle)) w.removeRigidBody(t.body);
    this.trucks.length = 0;
    if (this.body && w.getRigidBody(this.body.handle)) w.removeRigidBody(this.body);
    this.body = null;
    this.root.removeFromParent();
  }

  /** The haul road as LOCAL points for a camera / the director (every `step`-th point). */
  haulPoint(t: number, out: THREE.Vector3): THREE.Vector3 {
    const tr: Truck = { s: t * this.len, dir: 1, wait: 0, dead: false, body: null, handle: null, x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
    this.pose(tr);
    return out.set(tr.x, tr.y, tr.z);
  }

  truckCount(): { alive: number; total: number } {
    let a = 0;
    for (const t of this.trucks) if (!t.dead) a++;
    return { alive: a, total: this.trucks.length };
  }
}

/** A 13 m mining haul truck (+Z forward, base at y = 0): yellow body and dump bed, cab on the left deck, 6 huge tyres. */
export function truckGeometry(): THREE.BufferGeometry {
  const k = new GeoKit();
  k.box(0, 2.6, 0, 6.4, 1.6, 11.5, 0x3a3836);
  k.box(0, 4.6, -1.6, 7.6, 2.6, 8.6, YELLOW, 0, -0.08);
  k.box(0, 6.4, -1.9, 7.8, 0.5, 8.8, 0xd8a420, 0, -0.08);
  k.box(0, 5.6, 3.3, 7.8, 1.2, 1.4, YELLOW);
  k.box(0, 3.6, 5.2, 7.2, 2.4, 2.2, 0xd8a420);
  k.box(2.4, 7.2, 4.6, 2.6, 2.2, 2.6, 0xf2e8d8);
  k.box(2.4, 7.4, 5.92, 2.2, 1.1, 0.06, 0x30424e);
  k.box(-0.4, 7.3, 5.6, 1.6, 0.4, 0.3, 0xfff2c8);
  for (const z of [4.2, -2.6, -5.0]) {
    for (const s of [-1, 1]) k.tube(s * (z > 0 ? 3.3 : 3.6), 1.75, z, 1.75, 1.3, TIRE, 0, 12);
  }
  for (const s of [-1, 1]) k.tube(s * 3.0, 1.75, 4.2, 0.7, 1.5, 0x9a9690, 0, 8);
  const g = k.build();
  return g;
}

/** Natural ground (ABSOLUTE) at a mine point (commands: place a viewpoint). */
export function mineGround(ax: number, az: number): number {
  return sampleTerrain(ax, az, INFO);
}

export const MINE_VIEW_R = DESERT_SITES.mine.R;
