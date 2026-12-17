import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { sharedBasic } from '../../core/materials';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { FireHandle, GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import type { ModelPart } from '../../terrain/biomes/types';
import { STILT, STILT_FLOOR, stiltHouseParts } from '../../terrain/models/builders/stilthouse';
import { WALK, WALK_DECK, WALK_PITCH, walkSag } from '../../terrain/models/builders/boardwalk';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { SiteStructure } from '../biome-jungle/streamer';
import { CFG } from './config';
import { Kit } from './kit';
import type { VillageSite } from './sites';

/**
 * B10 · The bayou village (sites.ts `villageInCell`: one per 5 km, a hummock on a bayou bend, facing the water).
 * 6–14 stilt houses (the same parts as the scatter shacks: builders/stilthouse.ts) on an arc along the shore, their
 * porches on a sagging plank BOARDWALK (2.6 m) that runs in front of them over the water, 2–3 JETTIES out into the
 * bayou with AIRBOATS tied up, the BAIT SHOP (a bigger house with its sign) and its red FUEL TANK on legs.
 *  - Houses are D03 segments (ctx.collapse): blast one, ram it, or let the swamp fire reach it — it burns, then goes
 *    over into the water.
 *  - Each walk / jetty section is one fixed cuboid + a D01 destructible: a hit breaks it into ≤ 20 tumbling plank
 *    bodies (D01 debris) and the rest of its planks drop as splinters; you can drive along it until then.
 *  - The fuel tank (D01, explodes): any hit sets it off → fireball → the swamp gas under the village ignites.
 * Draws: cubes + cylinders (kit) + lamps = 3. Frame: x right, y up (absolute water level = 0), z = toward the water.
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _h = new THREE.Vector3();
const _col = new THREE.Color();
const Y = new THREE.Vector3(0, 1, 0);

let LAMP: THREE.SphereGeometry | null = null;
const lampGeo = () => (LAMP ??= new THREE.SphereGeometry(0.5, 8, 6));
const lampMat = () => sharedBasic({ color: 0xffffff });

interface House {
  seg: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** LOCAL roof anchor for the fire. */
  anchor: THREE.Object3D;
  fire: FireHandle | null;
  burnT: number;
  down: boolean;
  shop: boolean;
}

interface Walk {
  /** Frame-space start / end of the deck centre line, width. */
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  y: number;
  w: number;
  planks: number[];
  collider: number;
  handle: DestructibleHandle | null;
  broken: boolean;
  pending: THREE.Vector3 | null;
  jetty: boolean;
}

export interface VillageHooks {
  /** The fuel tank went up (LOCAL point). */
  onTank(v: BayouVillage, p: THREE.Vector3): void;
}

export class BayouVillage implements SiteStructure {
  readonly kind = 'village';
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  private kit: Kit;
  private lamps: THREE.InstancedMesh | null = null;
  private lampList: { x: number; y: number; z: number; color: number; house: number }[] = [];
  private body: RAPIER.RigidBody | null = null;
  private handle: StructureHandle | null = null;
  private tank: DestructibleHandle | null = null;
  private tankAt = new THREE.Vector3();
  private tankInst: number[] = [];
  readonly houses: House[] = [];
  readonly walks: Walk[] = [];
  tankGone = false;
  /** B10-b: the parked airboats at the jetties (frame x / z / yaw, their kit instances, taken = someone drives it). */
  readonly airboats: { x: number; z: number; yaw: number; insts: number[]; color: number; taken: boolean }[] = [];
  private tankPending = false;
  burning = 0;
  housesDown = 0;
  walksBroken = 0;

  constructor(
    private ctx: GameContext,
    readonly site: VillageSite,
    private hooks: VillageHooks,
  ) {
    this.key = site.key;
    this.name = site.name;
    this.ax = site.x;
    this.az = site.z;
    this.kit = new Kit(ctx, 'swamp.village');
  }

  private ground(x: number, z: number): number {
    this.kit.toWorld(x, 0, z, _p);
    try {
      return this.ctx.world.groundHeightAt(_p.x, _p.z) - this.kit.origin.y;
    } catch {
      return 0;
    }
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const s = this.site;
    if (ctx.highways?.isOnHighway?.(s.x - o.x, s.z - o.z)) return false;
    _q.setFromAxisAngle(Y, s.yaw);
    this.kit.rotQ.copy(_q);
    this.kit.rot.makeRotationFromQuaternion(_q);
    this.kit.origin.set(s.x - o.x, CONFIG.world.waterLevel, s.z - o.z);
    this.plan();
    yield;
    this.kit.build(true);
    this.buildLamps();
    yield;
    this.colliders();
    return true;
  }

  /** Model parts (box / cyl) → kit instances in a house frame (x, y, z, yaw) of the village frame. */
  private addParts(parts: ModelPart[], seg: number, hx: number, hy: number, hz: number, yaw: number, stretch = 0): void {
    const K = this.kit;
    _m2.compose(_v.set(hx, hy, hz), _q.setFromAxisAngle(Y, yaw), _s.set(1, 1, 1));
    for (const p of parts) {
      if (p.prim !== 'box' && p.prim !== 'cyl') continue;
      const at = p.at ?? [0, 0, 0];
      const rot = p.rot ?? [0, 0, 0];
      const qq = new THREE.Quaternion().setFromEuler(_e.set(rot[0], rot[1], rot[2]));
      const m = new THREE.Matrix4();
      if (p.prim === 'box') {
        m.compose(new THREE.Vector3(at[0], at[1], at[2]), qq, new THREE.Vector3(p.size[0], p.size[1], p.size[2]));
      } else {
        const r = Math.max(p.size[0], p.size[1]);
        let h = p.size[2];
        let y0 = at[1];
        // stilts reach down to the mud under each one (stretch = extra length below)
        if (stretch > 0 && at[1] < 0) {
          y0 -= stretch;
          h += stretch;
        }
        const c = new THREE.Vector3(0, h / 2, 0).applyQuaternion(qq).add(new THREE.Vector3(at[0], y0, at[2]));
        m.compose(c, qq, new THREE.Vector3(r * 2, h, r * 2));
      }
      K.addMatrix(p.prim === 'box' ? 0 : 1, seg, m.premultiply(_m2), p.color, -1);
    }
  }

  private plan(): void {
    const K = this.kit;
    const s = this.site;
    const n = s.houses;
    const seed = CONFIG.game.seed;
    const sp = 13;
    const lamp = (x: number, y: number, z: number, color: number, house = -1) => this.lampList.push({ x, y, z, color, house });
    const shopK = Math.floor(n / 2);
    // ── houses on an arc along the shore (porches toward the water)
    const pts: { x: number; z: number }[] = [];
    for (let k = 0; k < n; k++) {
      const x = (k - (n - 1) / 2) * sp;
      const z = 6 - 0.006 * x * x;
      pts.push({ x, z });
      const shop = k === shopK;
      const W = shop ? 8 : 5.5 + hash2(seed, s.x | 0, k, 5410) * 1.5;
      const D = shop ? 6 : 4.6 + hash2(seed, s.z | 0, k, 5411) * 1.0;
      const yaw = Math.atan2(-0.012 * x, 1) * 0.8 + (hash2(seed, k, s.x | 0, 5412) - 0.5) * 0.12;
      // the floor level: over the highest ground under it (min the water + 1.2 m)
      let g = -9;
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) g = Math.max(g, this.ground(x + (cx * W) / 2, z + (cz * D) / 2));
      const base = Math.max(g, -1.2 + 0.2);
      const hy = Math.max(base, 0.2);
      const lowest = Math.min(this.ground(x - W / 2, z - D / 2), this.ground(x + W / 2, z + D / 2), this.ground(x, z + D / 2 + 1.8));
      const stretch = Math.max(0, hy - lowest);
      const seg = K.segBox(x, hy + STILT_FLOOR + 1.6, z + 0.6, W / 2 + 0.4, 2.1, D / 2 + 1.4);
      const parts = stiltHouseParts(W, D, k);
      this.addParts(parts, seg, x, hy, z, yaw, stretch);
      if (shop) {
        // the BAIT sign on the roof ridge, a cooler on the porch
        this.addParts([{ prim: 'box', size: [4.2, 1.2, 0.12], at: [0, STILT_FLOOR + 4.3, 0.2], color: 0xe8d8a0 }, { prim: 'box', size: [3.6, 0.7, 0.14], at: [0, STILT_FLOOR + 4.3, 0.22], color: 0xc8402a }, { prim: 'box', size: [1.2, 0.7, 0.7], at: [2.4, STILT_FLOOR + 0.5, D / 2 + 1.2], color: 0xf0f0e8 }], seg, x, hy, z, yaw);
      }
      const anchor = new THREE.Object3D();
      anchor.userData.owner = 'swamp.village';
      this.houses.push({ seg, x, y: hy, z, yaw, anchor, fire: null, burnT: 0, down: false, shop });
      // porch lamp (warm), the shop's neon-ish red
      lamp(x + Math.sin(yaw) * (D / 2 + 0.2) + Math.cos(yaw) * 1.2, hy + STILT_FLOOR + 2.2, z + Math.cos(yaw) * (D / 2 + 0.2) - Math.sin(yaw) * 1.2, shop ? 0xff5a3a : 0xffc870, k);
    }
    // ── the boardwalk in front of the porches (over the water), sections between houses
    const fz = (k: number) => pts[k].z + 5.4;
    const floor = (k: number) => this.houses[k].y + STILT_FLOOR - 0.05;
    for (let k = 0; k + 1 < n; k++) this.addWalk(pts[k].x, fz(k), pts[k + 1].x, fz(k + 1), 2.6, false, (floor(k) + floor(k + 1)) / 2);
    // ── jetties out into the bayou (2–3), an airboat beside each
    const nj = n >= 10 ? 3 : 2;
    for (let j = 0; j < nj; j++) {
      const k = Math.min(n - 1, Math.round(((j + 0.5) / nj) * (n - 1)));
      const x = pts[k].x + sp / 2;
      const z0 = (fz(k) + fz(Math.min(n - 1, k + 1))) / 2;
      const L = 14 + hash2(seed, j, s.x | 0, 5413) * 8;
      const jd = Math.max(WALK_DECK, (floor(k) + floor(Math.min(n - 1, k + 1))) / 2 - 0.4);
      this.addWalk(x, z0 + 1.3, x, z0 + 1.3 + L, 2.2, true, jd);
      this.airboat(x + 2.8, z0 + 6 + L * 0.4, hash2(seed, j, 1, 5414) * 0.3 - 0.15, j);
      lamp(x - 0.9, jd + 1.6, z0 + 1.3 + L, 0xffd890, -1);
      K.add(1, -1, x - 0.9, jd + 0.8, z0 + 1.3 + L, 0.12, 1.6, 0.12, WALK.post);
    }
    // ── the fuel tank by the bait shop (on legs, red with a white band), feeding the jetty
    {
      const h = this.houses[shopK];
      const tx = h.x - 6.5;
      const tz = h.z - 3;
      const g = Math.max(this.ground(tx, tz), -1);
      const ty = Math.max(g, 0) + 2.2;
      for (const [lx, lz] of [[-1.3, -0.5], [1.3, -0.5], [-1.3, 0.5], [1.3, 0.5]] as const) K.add(1, -1, tx + lx, (ty + g) / 2 - 0.4, tz + lz, 0.16, ty - g + 0.4, 0.16, 0x5a5a58);
      this.tankInst.push(K.add(1, -1, tx, ty + 0.75, tz, 1.6, 4.2, 1.6, 0xb8322a, 0, 0, Math.PI / 2));
      this.tankInst.push(K.add(1, -1, tx, ty + 0.75, tz, 1.64, 0.5, 1.64, 0xf0ece4, 0, 0, Math.PI / 2));
      this.tankAt.set(tx, ty + 0.75, tz);
    }
    // ── crab-trap floats bobbing off the jetties, a few drums on the shore
    for (let k = 0; k < 9; k++) {
      const x = (hash2(seed, k, 2, 5415) - 0.5) * n * sp;
      const z = 20 + hash2(seed, k, 3, 5416) * 22;
      if (this.ground(x, z) > -0.3) continue;
      K.add(1, -1, x, 0.1, z, 0.4, 0.3, 0.4, k % 2 ? 0xe8602a : 0xf0e040);
    }
  }

  /** One walk / jetty section of planks on posts (frame space), with its collider later. */
  private addWalk(x0: number, z0: number, x1: number, z1: number, w: number, jetty: boolean, deckY = WALK_DECK): void {
    const K = this.kit;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const L = Math.sqrt(dx * dx + dz * dz);
    if (L < 1) return;
    const yaw = Math.atan2(dx, dz);
    const ux = dx / L;
    const uz = dz / L;
    const deck = deckY;
    const planks: number[] = [];
    const cnt = Math.round(L / WALK_PITCH);
    for (let i = 0; i < cnt; i++) {
      if ((i * 7 + (jetty ? 3 : 0)) % 23 === 11) continue; // a missing plank
      const t = (i + 0.5) / cnt;
      const y = deck + walkSag(t, jetty ? 0.08 : 0.16) - 0.035;
      const c = i % 3 === 0 ? WALK.plankDark : i % 3 === 1 ? WALK.plank : WALK.plankLight;
      planks.push(K.add(0, -1, x0 + dx * t, y, z0 + dz * t, w, 0.07, WALK_PITCH - 0.06, c, (i % 13 === 4 ? 0.12 : 0), yaw, (i % 3 - 1) * 0.02));
    }
    // stringers + posts down into the mud
    for (const side of [-1, 1]) {
      const sx = -uz * side * (w / 2 - 0.25);
      const sz = ux * side * (w / 2 - 0.25);
      K.add(0, -1, (x0 + x1) / 2 + sx, deck - 0.17, (z0 + z1) / 2 + sz, 0.14, 0.16, L, WALK.post, 0, yaw, 0);
      for (let t = 0; t <= L + 0.01; t += 3) {
        const px = x0 + ux * t + sx;
        const pz = z0 + uz * t + sz;
        const g = Math.min(-0.2, this.ground(px, pz));
        K.add(1, -1, px, (deck + g) / 2, pz, 0.22, deck - g, 0.22, WALK.post);
      }
    }
    if (jetty) {
      // a rope rail on one side
      const sx = uz * (w / 2 - 0.1);
      const sz = -ux * (w / 2 - 0.1);
      K.add(0, -1, (x0 + x1) / 2 + sx, deck + 0.9, (z0 + z1) / 2 + sz, 0.04, 0.04, L - 1, WALK.rope, 0, yaw, 0);
    }
    this.walks.push({ x0, z0, x1, z1, y: deck, w, planks, collider: -1, handle: null, broken: false, pending: null, jetty });
  }

  /** A parked airboat (flat hull, raised seat, the big cage fan at the back). */
  private airboat(x: number, z: number, yaw: number, k: number): void {
    const K = this.kit;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const at = (lx: number, lz: number): [number, number] => [x + lx * c + lz * s, z - lx * s + lz * c];
    const hull = [0x2f6a8a, 0x8a3a2a, 0x4f7a3a][k % 3];
    const ids: number[] = [];
    let [px, pz] = at(0, 0);
    ids.push(K.add(0, -1, px, 0.12, pz, 2.4, 0.45, 5.2, hull, 0, yaw, 0));
    [px, pz] = at(0, 2.6);
    ids.push(K.add(0, -1, px, 0.2, pz, 2.2, 0.35, 1.0, hull, -0.35, yaw, 0));
    [px, pz] = at(0, -0.6);
    ids.push(K.add(0, -1, px, 0.95, pz, 0.8, 1.1, 0.7, 0x2a2a2a, 0, yaw, 0));
    [px, pz] = at(0, -2.0);
    ids.push(K.add(1, -1, px, 1.6, pz, 2.8, 0.18, 2.8, 0x9aa0a6, Math.PI / 2, yaw, 0));
    ids.push(K.add(0, -1, px, 1.6, pz, 2.4, 0.12, 0.12, 0x3a3a3a, 0, yaw, 0.6));
    ids.push(K.add(0, -1, px, 1.6, pz, 2.4, 0.12, 0.12, 0x3a3a3a, 0, yaw, -0.6));
    this.airboats.push({ x, z, yaw, insts: ids, color: hull, taken: false });
  }

  /** B10-b: a parked airboat's LOCAL pose (centre at the water line) and world yaw; false when gone / taken. */
  airboatPose(k: number, out: THREE.Vector3, evenTaken = false): number | null {
    const b = this.airboats[k];
    if (!b || (b.taken && !evenTaken) || !this.kit.cubes) return null;
    this.kit.toWorld(b.x, 0.25, b.z, out);
    return this.site.yaw + b.yaw;
  }

  /** B10-b: someone took the airboat (hide it at the jetty) / brought it back. */
  takeAirboat(k: number, on: boolean): void {
    const b = this.airboats[k];
    if (!b) return;
    b.taken = on;
    const K = this.kit;
    if (on) for (const i of b.insts) K.hide(i);
    else
      for (const i of b.insts) {
        K.gone[i] = 0;
        K.setWorld(i, K.restMatrix(i, _m));
      }
  }

  private buildLamps(): void {
    const ctx = this.ctx;
    const L = this.lampList;
    const lamps = new THREE.InstancedMesh(lampGeo(), lampMat(), Math.max(1, L.length));
    lamps.userData.owner = 'swamp.village';
    lamps.castShadow = false;
    lamps.position.copy(this.kit.origin);
    for (let i = 0; i < L.length; i++) {
      const l = L[i];
      _m.compose(_v.set(l.x, l.y, l.z).applyMatrix4(this.kit.rot), _q.identity(), _s.setScalar(0.34));
      lamps.setMatrixAt(i, _m);
      lamps.setColorAt(i, _col.setHex(l.color));
    }
    lamps.instanceMatrix.needsUpdate = true;
    if (lamps.instanceColor) lamps.instanceColor.needsUpdate = true;
    lamps.computeBoundingSphere();
    ctx.engine.scene.add(lamps);
    this.lamps = lamps;
  }

  private colliders(): void {
    const ctx = this.ctx;
    const K = this.kit;
    const w = ctx.physics.world;
    const q = K.rotQ;
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(K.origin.x, K.origin.y, K.origin.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    this.body = body;
    const cuboid = (hx: number, hy: number, hz: number, x: number, y: number, z: number, yaw: number, material: 'wood' | 'metal'): number => {
      _q.setFromAxisAngle(Y, yaw);
      const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = w.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material });
      return c.handle;
    };
    // houses (D03 segments)
    const segCols: number[][] = [];
    for (const h of this.houses) {
      const c = K.segC[h.seg];
      const e = K.segH[h.seg];
      segCols.push([cuboid(e.x, e.y, e.z, c.x, c.y, c.z, h.yaw, 'wood')]);
      K.toWorld(c.x, c.y + 2.2, c.z, _p);
      h.anchor.position.copy(_p);
      ctx.engine.scene.add(h.anchor);
    }
    // walks: one thin deck each + a D01 destructible that breaks it into planks
    const dmg = ctx.damage;
    for (const wk of this.walks) {
      const dx = wk.x1 - wk.x0;
      const dz = wk.z1 - wk.z0;
      const L = Math.sqrt(dx * dx + dz * dz);
      const yaw = Math.atan2(dx, dz);
      wk.collider = cuboid(wk.w / 2, 0.12, L / 2, (wk.x0 + wk.x1) / 2, wk.y - 0.1, (wk.z0 + wk.z1) / 2, yaw, 'wood');
      if (dmg) {
        K.toWorld((wk.x0 + wk.x1) / 2, wk.y, (wk.z0 + wk.z1) / 2, _p);
        wk.handle = dmg.register({
          kind: 'structure',
          material: 'wood',
          center: _p,
          half: new THREE.Vector3(wk.w / 2 + 0.2, 0.8, L / 2),
          yaw: yaw + this.site.yaw,
          hp: CFG.village.walkHp,
          colliders: [wk.collider],
          owner: this,
          height: 2,
          onHit: () => {},
          onDestroyed: (_h, hit) => {
            wk.pending = hit ? hit.point.clone() : _p.clone();
          },
          onRestore: () => this.restoreWalk(wk),
        });
      }
    }
    // the fuel tank: explodes (and the swamp gas under it goes with it)
    if (dmg) {
      K.toWorld(this.tankAt.x, this.tankAt.y, this.tankAt.z, _p);
      this.tank = dmg.register({
        kind: 'prop',
        material: 'metal',
        center: _p,
        radius: 2.4,
        hp: CFG.village.tankHp,
        explodes: { radius: 16, impulse: 9000, ignite: 1 },
        owner: this,
        height: 3,
        onHit: () => {},
        onDestroyed: () => {
          this.tankPending = true;
        },
        onRestore: () => {
          this.tankGone = false;
          for (const k of this.tankInst) this.kit.gone[k] = 0;
        },
      });
    }
    const collapse = ctx.collapse;
    if (!collapse || !this.houses.length) return;
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    this.houses.forEach((h, i) => {
      const c = K.toWorld(K.segC[h.seg].x, K.segC[h.seg].y, K.segC[h.seg].z, new THREE.Vector3());
      segs.push({
        center: c,
        half: K.segH[h.seg].clone(),
        quat: new THREE.Quaternion().setFromAxisAngle(Y, this.site.yaw + h.yaw),
        mass: h.shop ? 16000 : 9000,
        hp: CFG.village.houseHp,
        material: 'wood',
        colliders: segCols[i],
        write: (si: number, m: THREE.Matrix4 | null) => this.writeHouse(si, m),
      });
      links.push({ a: -1, b: i, strength: 1 });
    });
    try {
      this.handle = collapse.register({
        name: this.name,
        kind: 'building',
        segments: segs,
        links,
        mode: 'auto',
        damageKind: 'structure',
        debrisLook: 'wood',
        color: STILT.wood,
        onFall: (list) => {
          for (const s of list) {
            const h = this.houses[s];
            if (h && !h.down) {
              h.down = true;
              this.housesDown++;
            }
          }
        },
        onRestore: () => this.restoreAll(),
      });
    } catch (err) {
      reportError('[swamp] village collapse register', err);
    }
  }

  /** D03 writes a house segment: its frame includes the house yaw; our instances are in village-frame space. */
  private writeHouse(si: number, m: THREE.Matrix4 | null): void {
    const h = this.houses[si];
    if (!h) return;
    if (!m) {
      this.kit.writeSeg(h.seg, null);
      return;
    }
    // D03's segment frame = centre + (site yaw + house yaw); the kit's local matrices are relative to the segment
    // centre in the VILLAGE frame (yaw = site yaw only): undo the house yaw part
    _q.setFromAxisAngle(Y, -h.yaw);
    _m2.makeRotationFromQuaternion(_q);
    _m.multiplyMatrices(m, _m2);
    this.kit.writeSeg(h.seg, _m);
  }

  /** The swamp fire reached a circle (ABSOLUTE): houses inside it catch. */
  burn(ax: number, az: number, r: number): void {
    const o = this.ctx.origin.offset;
    for (const h of this.houses) {
      if (h.fire || h.down) continue;
      const p = h.anchor.position;
      if ((p.x + o.x - ax) ** 2 + (p.z + o.z - az) ** 2 > r * r) continue;
      this.ignite(h);
    }
  }

  private ignite(h: House): void {
    if (h.fire || h.down) return;
    try {
      h.fire = this.ctx.fx.attachFire(h.anchor, undefined, 2.6);
    } catch {
      h.fire = null;
    }
    h.burnT = 0;
    this.burning++;
    this.ctx.fire?.ignite(h.anchor.position, 8, 1);
  }

  /** Set the whole village alight (command). */
  burnAll(): void {
    for (const h of this.houses) this.ignite(h);
  }

  update(dt: number): void {
    // burning houses: after a while they give way and go over into the water
    for (let i = 0; i < this.houses.length; i++) {
      const h = this.houses[i];
      if (!h.fire) continue;
      h.burnT += dt;
      if (!h.down && h.burnT > CFG.village.burnS + (i % 3) * 1.7) {
        try {
          this.handle?.breakSegment(i);
        } catch (err) {
          reportError('[swamp] village burn', err);
        }
      }
      if (h.burnT > CFG.village.burnS + 14) {
        h.fire.stop();
        h.fire = null;
        this.burning = Math.max(0, this.burning - 1);
      }
    }
    for (const wk of this.walks) {
      if (wk.pending) {
        const p = wk.pending;
        wk.pending = null;
        this.breakWalk(wk, p);
      }
    }
    if (this.tankPending) {
      this.tankPending = false;
      this.tankGone = true;
      for (const k of this.tankInst) this.kit.hide(k);
      this.kit.toWorld(this.tankAt.x, this.tankAt.y, this.tankAt.z, _p);
      this.ctx.fx.fuelFire?.({ position: _p.setY(CONFIG.world.waterLevel), velocity: _v.set(0, 0, 0), size: 9, duration: 14, onWater: true });
      this.hooks.onTank(this, _p);
      const sh = this.houses.find((x) => x.shop);
      if (sh) this.ignite(sh);
    }
  }

  /** A walk section breaks: ≤ 20 planks near the hit fly as bodies, the rest drop as splinters. */
  private breakWalk(wk: Walk, hitLocal: THREE.Vector3): void {
    if (wk.broken) return;
    wk.broken = true;
    this.walksBroken++;
    const ctx = this.ctx;
    const K = this.kit;
    const dmg = ctx.damage;
    try {
      ctx.physics.world.getCollider(wk.collider)?.setEnabled(false);
    } catch {
      /* gone */
    }
    const order = wk.planks.map((k) => {
      K.restMatrix(k, _m);
      _m.decompose(_p, _q, _s);
      return { k, d: _p.distanceToSquared(hitLocal) };
    });
    order.sort((a, b) => a.d - b.d);
    let bodies = 0;
    for (const { k } of order) {
      if (K.gone[k]) continue;
      const it = K.insts[k];
      K.restMatrix(k, _m);
      _m.decompose(_p, _q, _s);
      if (dmg && bodies < CFG.village.plankBodies) {
        bodies++;
        _v.subVectors(_p, hitLocal).setY(0).normalize().multiplyScalar(3 + Math.random() * 6);
        _v.y = 3 + Math.random() * 6;
        _h.set(it.sx / 2, Math.max(0.04, it.sy / 2), Math.max(0.05, it.sz / 2));
        dmg.debris.spawn({ position: _p.clone(), quaternion: _q.clone(), half: _h.clone(), shape: 'slab', look: 'wood', color: it.color, velocity: _v.clone(), angular: new THREE.Vector3((Math.random() - 0.5) * 8, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 8), life: 18 });
      } else if (dmg && bodies % 4 === 0) {
        bodies++;
        dmg.debris.burst(_p, { count: 3, size: 0.25, look: 'wood', color: it.color, speed: 6 });
      }
      K.hide(k);
    }
    K.toWorld((wk.x0 + wk.x1) / 2, 0, (wk.z0 + wk.z1) / 2, _p);
    ctx.fx.splash?.({ position: _p, velocity: _v.set(0, 0, 0), size: 2.5 });
  }

  private restoreWalk(wk: Walk): void {
    wk.broken = false;
    wk.pending = null;
    try {
      this.ctx.physics.world.getCollider(wk.collider)?.setEnabled(true);
    } catch {
      /* gone */
    }
  }

  private restoreAll(): void {
    for (const h of this.houses) {
      h.fire?.stop();
      h.fire = null;
      h.down = false;
      h.burnT = 0;
    }
    this.burning = 0;
    this.housesDown = 0;
    this.walksBroken = 0;
    this.tankGone = false;
    for (const wk of this.walks) this.restoreWalk(wk);
    this.kit.restoreAll();
    // B10-b: an airboat someone is driving stays off its jetty
    for (const b of this.airboats) if (b.taken) for (const i of b.insts) this.kit.hide(i);
  }

  /** The tank's LOCAL position (commands). */
  tankPoint(out: THREE.Vector3): THREE.Vector3 {
    return this.kit.toWorld(this.tankAt.x, this.tankAt.y, this.tankAt.z, out);
  }

  /** Blow the fuel tank now (command). */
  blowTank(): boolean {
    if (this.tankGone) return false;
    if (this.tank) this.tank.kill();
    else this.tankPending = true;
    return true;
  }

  shift(dx: number, dz: number): void {
    this.kit.shift(dx, dz);
  }

  restore(): void {
    this.restoreAll();
  }

  setHidden(on: boolean): void {
    this.kit.setHidden(on);
    if (this.lamps) this.lamps.visible = !on;
  }

  info(): string {
    return `🏘️ ${this.name} (${this.site.key}) · bayou village: ${this.houses.length} stilt houses, ${this.walks.filter((w) => !w.jetty).length} boardwalk + ${this.walks.filter((w) => w.jetty).length} jetty sections, the bait shop + its fuel tank${this.tankGone ? ' (BLOWN)' : ''} · burning ${this.burning}, houses down ${this.housesDown}, walks broken ${this.walksBroken}`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    // on the shore behind the houses, looking out over the village to the water
    const s = this.site;
    const x = s.x - Math.sin(s.yaw) * 40;
    const z = s.z - Math.cos(s.yaw) * 40;
    const heading = ((Math.atan2(Math.sin(s.yaw), -Math.cos(s.yaw)) * 180) / Math.PI + 360) % 360;
    return { x, z, heading, agl: 2 };
  }

  dispose(): void {
    const ctx = this.ctx;
    const h = this.handle;
    this.handle = null;
    try {
      h?.unregister();
    } catch {
      /* gone */
    }
    for (const wk of this.walks) {
      try {
        wk.handle?.unregister();
      } catch {
        /* gone */
      }
      wk.handle = null;
    }
    try {
      this.tank?.unregister();
    } catch {
      /* gone */
    }
    this.tank = null;
    for (const hh of this.houses) {
      hh.fire?.stop();
      hh.fire = null;
      hh.anchor.removeFromParent();
    }
    if (this.body) ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    this.kit.dispose();
    this.lamps?.removeFromParent();
    this.lamps?.dispose();
    this.lamps = null;
  }
}
