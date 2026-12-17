import * as THREE from 'three';
import * as BGU from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { MC } from './config';

/**
 * T4-N02 · Drain: the Maw as a plughole.
 *  - Lake: a second O01 dip (centre = the lake's centre, radius 3 × lake radius so the whole lake drops almost evenly)
 *    deepens at 0.6 m/s to the bed (lake depth − 1 m, ≤ 60 m). Boats follow the level and settle on the mud. The bed
 *    shows what it hid: 1–2 wrecks (hull + mast), a sunken bus, anchors, tyres, a safe (ONE BatchedMesh, seeded by the
 *    lake, fixed colliders for the big ones).
 *  - Sea: a 4 km dip of 30 m round the Maw (the coast sees the sea retreat, harbours sit on mud).
 *  - Refill (on close): the dip shrinks back over 12 s while a white ring wave converges from the shore and meets in
 *    the middle with a column.
 * Positions LOCAL (the BatchedMesh is a top-level scene child: the core origin shift moves it, `shift` moves the data).
 */

const T_WRECK = 0;
const T_BUS = 1;
const T_ANCHOR = 2;
const T_TYRE = 3;
const T_SAFE = 4;
const COLORS = [0x5b4a3c, 0x8a9a5a, 0x3b3f45, 0x26272b, 0x4d5a58];
const HEIGHT = [4, 3, 3, 1, 1.2];

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();

function bedGeometries(): THREE.BufferGeometry[] {
  const wreckHull = new THREE.BoxGeometry(5, 3.2, 16);
  wreckHull.translate(0, 1.4, 0);
  const pos = wreckHull.getAttribute('position') as THREE.BufferAttribute;
  // taper the bow and the keel a little
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    const y = pos.getY(i);
    if (z > 0) pos.setX(i, pos.getX(i) * (1 - (z / 8) * 0.75));
    if (y < 0.5) pos.setX(i, pos.getX(i) * 0.6);
  }
  wreckHull.computeVertexNormals();
  const mast = new THREE.CylinderGeometry(0.18, 0.25, 10, 6);
  mast.translate(0, 7.5, 2);
  const mast2 = new THREE.CylinderGeometry(0.15, 0.2, 7, 6);
  mast2.translate(0, 6, -4);
  const wreck = BGU.mergeGeometries([wreckHull.toNonIndexed(), mast.toNonIndexed(), mast2.toNonIndexed()]) ?? wreckHull;
  const busBody = new THREE.BoxGeometry(2.6, 3, 11);
  busBody.translate(0, 1.6, 0);
  const wheels = new THREE.CylinderGeometry(0.5, 0.5, 2.8, 8);
  wheels.rotateZ(Math.PI / 2);
  const w1 = wheels.clone().translate(0, 0.5, 3.5);
  const w2 = wheels.clone().translate(0, 0.5, -3.5);
  const bus = BGU.mergeGeometries([busBody.toNonIndexed(), w1.toNonIndexed(), w2.toNonIndexed()]) ?? busBody;
  const shank = new THREE.CylinderGeometry(0.12, 0.12, 2.6, 6);
  shank.translate(0, 1.3, 0);
  const stock = new THREE.BoxGeometry(1.8, 0.18, 0.18);
  stock.translate(0, 2.4, 0);
  const arms = new THREE.TorusGeometry(0.8, 0.1, 5, 10, Math.PI);
  arms.rotateZ(Math.PI);
  arms.translate(0, 0.8, 0);
  const anchor = BGU.mergeGeometries([shank.toNonIndexed(), stock.toNonIndexed(), arms.toNonIndexed()]) ?? shank;
  const tyre = new THREE.TorusGeometry(0.45, 0.2, 6, 12);
  tyre.rotateX(Math.PI / 2);
  tyre.translate(0, 0.2, 0);
  const safe = new THREE.BoxGeometry(1, 1.2, 1);
  safe.translate(0, 0.6, 0);
  const out = [wreck, bus, anchor, tyre.toNonIndexed(), safe.toNonIndexed()];
  for (const g of out) {
    g.deleteAttribute('uv');
  }
  return out;
}

export class Drain {
  /** draining or drained (dip B live) */
  on = false;
  refilling = false;
  kind: 'sea' | 'lake' = 'sea';
  /** current dip depth (m), its target, radius; LOCAL centre */
  bD = 0;
  target = 0;
  bR = 1;
  x = 0;
  z = 0;
  still = 0;
  lakeR = 0;
  private refillFrom = 0;
  private refillT = 0;
  private mesh: THREE.BatchedMesh | null = null;
  private geoIds: number[] = [];
  private inst: number[] = [];
  private readonly cols: RAPIER_T.Collider[] = [];
  private mat: THREE.MeshStandardMaterial | null = null;
  propsShown = 0;
  /** the ring wave met in the middle this frame (owner fires the column) */
  met = false;

  constructor(private ctx: GameContext) {}

  init(): void {
    const geos = bedGeometries();
    let verts = 0;
    for (const g of geos) verts += g.getAttribute('position').count;
    const max = MC.bedProps.high;
    this.mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0.15, flatShading: true });
    const mesh = new THREE.BatchedMesh(max, verts + 64, verts * 2 + 64, this.mat);
    for (const g of geos) {
      this.geoIds.push(mesh.addGeometry(g));
      g.dispose();
    }
    mesh.name = 'maw.bed';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.userData.owner = 'maw';
    mesh.userData.warmup = true; // compiled in the boot warm frames (it only shows during a drain)
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
  }

  /** Start draining (LOCAL Maw centre). Lake: its LOCAL centre, radius, depth, level, key. */
  start(kind: 'sea' | 'lake', x: number, z: number, lakeR: number, lakeDepth: number, still: number, key: number): string {
    this.kind = kind;
    this.on = true;
    this.refilling = false;
    this.x = x;
    this.z = z;
    this.still = still;
    this.met = false;
    if (kind === 'lake') {
      this.lakeR = lakeR;
      this.bR = lakeR * MC.drain.lakeDipK;
      this.target = Math.max(4, Math.min(MC.drain.max, lakeDepth - 1));
      this.placeProps(key);
      return `the lake drains (${Math.round(this.target)} m at ${MC.drain.rate} m/s): boats settle on the mud`;
    }
    this.lakeR = 0;
    this.bR = MC.drain.seaRadius;
    this.target = MC.drain.seaDepth;
    return `the sea pulls back ${MC.drain.seaDepth} m across ${MC.drain.seaRadius / 1000} km`;
  }

  /** The Maw closes: the water comes back (12 s), the ring wave converges. */
  refill(): void {
    if (!this.on || this.refilling) return;
    this.refilling = true;
    this.refillFrom = Math.max(0.5, this.bD);
    this.refillT = 0;
  }

  /** dt game s → current dip depth. */
  update(dt: number): void {
    this.met = false;
    if (!this.on) return;
    if (this.refilling) {
      this.refillT += dt;
      this.bD = Math.max(0, this.refillFrom * (1 - this.refillT / MC.drain.refillS));
      if (this.refillT >= MC.drain.refillS) {
        this.met = this.kind === 'lake';
        this.stop();
      }
    } else this.bD = Math.min(this.target, this.bD + MC.drain.rate * dt);
  }

  /** The converging ring (radius, water y at the ring) while refilling a lake, else null radius 0. */
  ringRadius(): number {
    if (!this.refilling || this.kind !== 'lake') return 0;
    const k = Math.min(1, this.refillT / MC.drain.refillS);
    return this.lakeR * (1 - k);
  }

  /** dip B at a LOCAL point (m). */
  dipAt(x: number, z: number): number {
    if (this.bD <= 0) return 0;
    const ex = x - this.x, ez = z - this.z;
    const w = Math.min(1, Math.max(0, 1 - (ex * ex + ez * ez) / (this.bR * this.bR)));
    return this.bD * w * w;
  }

  get fraction(): number {
    return this.target > 0 ? this.bD / this.target : 0;
  }

  private placeProps(key: number): void {
    const mesh = this.mesh;
    const ctx = this.ctx;
    if (!mesh || !ctx.terrain) return;
    this.clearProps();
    const q = ctx.quality;
    const n = q.isMobile ? MC.bedProps.low : ((MC.bedProps as Record<string, number>)[q.level] ?? MC.bedProps.medium);
    const rng = Rng.from(CONFIG.game.seed, key, 7702);
    const rMin = Math.min(this.lakeR * 0.6, Math.max(60, this.lakeR * 0.15));
    for (let i = 0; i < n; i++) {
      const type = i < 2 ? T_WRECK : i === 2 ? T_BUS : rng.pick([T_ANCHOR, T_TYRE, T_TYRE, T_SAFE, T_TYRE, T_ANCHOR]);
      const a = rng.next() * Math.PI * 2;
      const r = rMin + rng.next() * (this.lakeR * 0.88 - rMin);
      const x = this.x + Math.cos(a) * r;
      const z = this.z + Math.sin(a) * r;
      let y = 0;
      try {
        y = ctx.terrain.heightAt(x, z);
      } catch {
        continue;
      }
      if (!(y === y) || y > this.still - 1) continue;
      const yaw = rng.next() * Math.PI * 2;
      const roll = type === T_WRECK ? (rng.next() - 0.5) * 0.9 : type === T_BUS ? (rng.next() - 0.5) * 0.35 : (rng.next() - 0.5) * 0.6;
      _e.set((rng.next() - 0.5) * 0.15, yaw, roll, 'YXZ');
      _q.setFromEuler(_e);
      _p.set(x, y - (type === T_WRECK ? 1.2 : 0.2), z);
      _m.compose(_p, _q, _s);
      const id = mesh.addInstance(this.geoIds[type]);
      mesh.setMatrixAt(id, _m);
      _c.setHex(COLORS[type]).multiplyScalar(0.75 + rng.next() * 0.35);
      mesh.setColorAt(id, _c);
      this.inst.push(id);
      // the big ones are solid: drive into the old bus
      if (type === T_WRECK || type === T_BUS) {
        try {
          const hx = type === T_WRECK ? 2.2 : 1.3;
          const hz = type === T_WRECK ? 7.5 : 5.5;
          const hy = HEIGHT[type] * 0.5;
          const c = ctx.physics.world.createCollider(
            RAPIER.ColliderDesc.cuboid(hx, hy, hz)
              .setTranslation(x, _p.y + hy, z)
              .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
              .setCollisionGroups(groups(G.WORLD))
              .setFriction(0.8),
          );
          ctx.physics.tag(c, { kind: 'misc', material: 'metal' });
          this.cols.push(c);
        } catch {
          /* physics not ready */
        }
      }
    }
    this.propsShown = this.inst.length;
    mesh.visible = this.inst.length > 0;
  }

  private clearProps(): void {
    const mesh = this.mesh;
    if (mesh) {
      for (const id of this.inst) {
        try {
          mesh.deleteInstance(id);
        } catch {
          /* gone */
        }
      }
      mesh.visible = false;
    }
    this.inst.length = 0;
    this.propsShown = 0;
    const w = this.ctx.physics.world;
    for (const c of this.cols) {
      try {
        if (w.colliders.contains(c.handle)) w.removeCollider(c, false);
      } catch {
        /* gone */
      }
    }
    this.cols.length = 0;
  }

  shift(dx: number, dz: number): void {
    this.x -= dx;
    this.z -= dz;
  }

  stop(): void {
    this.on = false;
    this.refilling = false;
    this.bD = 0;
    this.clearProps();
  }

  dispose(): void {
    this.stop();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
  }
}
