import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { SiteStructure } from '../biome-jungle/streamer';
import { CFG } from './config';
import { Kit } from './kit';
import type { RiverboatSite } from './sites';

/**
 * B10 · The sunken riverboat (sites.ts `riverboatInCell`: one per 6 km, in the biggest lagoon): a 60 m stern-wheel
 * paddle steamer settled into the mud, listing 9°, bow up, the lower hull under the dark water. Three decks of white
 * cabins gone grey and rust-streaked, rows of dark windows, rail posts, a pilot house, twin black funnels with crowns,
 * the big red stern wheel half in the water, her name in gold on the paddle boxes. Built from kit instances (2 draws),
 * one fixed body (hull, decks: you can drive / land on it), one D01 destructible (hp `CFG.boat.hp`):
 *  - every hit knocks pieces off near the impact (D01 wood / metal debris, ≤ 8 per hit);
 *  - destroyed: it SHATTERS — a gas-and-boiler blast, the decks and funnels burst into tumbling debris, a spray pillar,
 *    fire on the water; the swamp gas under it ignites. Restored with the world.
 * The wisps lead here (they swirl up around the funnels).
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _h = new THREE.Vector3();

const WHITE = 0xd8d2c4;
const GREY = 0xb8b2a6;
const HULL = 0x5e3428;
const RUST = 0x9a5a3a;
const RED = 0xa84a3a;
const BLACK = 0x2a2624;
const GOLD = 0xc8a04a;
const WIN = 0x2c3436;

export interface BoatHooks {
  /** The wreck shattered (LOCAL centre): the gas under it goes up. */
  onShatter(b: SunkenRiverboat): void;
}

export class SunkenRiverboat implements SiteStructure {
  readonly kind = 'boat';
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  private kit: Kit;
  private body: RAPIER.RigidBody | null = null;
  private handle: DestructibleHandle | null = null;
  shattered = false;
  hits = 0;
  piecesOff = 0;
  /** Deferred work (never touch colliders inside a D01 callback). */
  private pendingShatter = false;
  private pendingHit: THREE.Vector3[] = [];

  constructor(
    private ctx: GameContext,
    readonly site: RiverboatSite,
    private hooks: BoatHooks,
  ) {
    this.key = site.key;
    this.name = site.name;
    this.ax = site.x;
    this.az = site.z;
    this.kit = new Kit(ctx, 'swamp.boat');
  }

  /** LOCAL frame origin + rotation (sunk, listing, bow up). */
  private pose(): void {
    const o = this.ctx.origin.offset;
    const s = this.site;
    const roll = 0.16 * (hash2(7, Math.floor(s.x), Math.floor(s.z), 5311) < 0.5 ? 1 : -1);
    _q.setFromEuler(_e.set(-0.07, s.yaw, roll, 'YXZ'));
    this.kit.rotQ.copy(_q);
    this.kit.rot.makeRotationFromQuaternion(_q);
    this.kit.origin.set(s.x - o.x, CONFIG.world.waterLevel - 3.4, s.z - o.z);
  }

  *build(): Generator<void, boolean, void> {
    this.pose();
    this.plan();
    yield;
    this.kit.build(true);
    yield;
    this.colliders();
    return true;
  }

  private plan(): void {
    const K = this.kit;
    const add = K.add.bind(K);
    // ── hull: the long box, a pointed bow (a square turned 45°), the white guard, rust streaks
    add(0, -1, 0, 2, -3, 14, 4, 50, HULL);
    add(0, -1, 0, 2, 21, 9.9, 3.96, 9.9, HULL, 0, Math.PI / 4, 0);
    add(0, -1, 0, 4.05, -2, 14.4, 0.45, 52, WHITE);
    for (let k = 0; k < 10; k++) {
      const z = -24 + k * 5 + hash2(3, k, 1, 5312) * 2;
      const side = k % 2 ? 1 : -1;
      add(0, -1, side * 7.03, 2.6, z, 0.06, 2.4, 0.5 + hash2(3, k, 2, 5313) * 0.8, RUST);
    }
    // ── main deck + its cabin, windows, promenade posts
    add(0, -1, 0, 4.35, -1, 14, 0.3, 52, GREY);
    add(0, -1, 0, 5.95, -4, 11, 3.2, 34, WHITE);
    for (const side of [-1, 1]) {
      for (let z = -19; z <= 11; z += 3) add(0, -1, side * 5.53, 6.1, z, 0.08, 1.3, 1.5, WIN);
      for (let z = -26; z <= 22; z += 3) add(1, -1, side * 6.7, 5.95, z, 0.14, 3.2, 0.14, WHITE);
    }
    // ── boiler deck: floor, cabin, windows, rail
    add(0, -1, 0, 7.65, -3, 13.6, 0.26, 42, GREY);
    add(0, -1, 0, 9.15, -6, 9.5, 2.8, 26, WHITE);
    for (const side of [-1, 1]) {
      for (let z = -17; z <= 5; z += 2.6) add(0, -1, side * 4.78, 9.3, z, 0.08, 1.1, 1.2, WIN);
      add(0, -1, side * 6.6, 8.3, -3, 0.1, 1.0, 40, WHITE);
      for (let z = -22; z <= 16; z += 3.2) add(1, -1, side * 6.6, 8.3, z, 0.1, 1.2, 0.1, WHITE);
    }
    // ── texas deck + pilot house
    add(0, -1, 0, 10.65, -3, 9, 0.22, 18, GREY);
    add(0, -1, 0, 11.95, -4, 7, 2.4, 12, WHITE);
    add(0, -1, 0, 14.2, 2, 4, 2.6, 4, WHITE);
    add(0, -1, 0, 14.6, 2, 4.06, 0.9, 4.06, WIN);
    add(0, -1, 0, 15.65, 2, 5, 0.3, 5, RED);
    // ── twin funnels with feathered crowns
    for (const x of [-2.6, 2.6]) {
      add(1, -1, x, 17.6, 10, 2.2, 14, 2.2, BLACK);
      add(1, -1, x, 24.9, 10, 3.2, 0.8, 3.2, GOLD);
      add(1, -1, x, 13.5, 10, 2.4, 0.4, 2.4, RED);
    }
    // ── the stern wheel: 12 paddles around a hub (axis x), spokes, supports
    const wz = -32;
    const wy = 4.2;
    add(1, -1, 0, wy, wz, 1.2, 11, 1.2, BLACK, 0, 0, Math.PI / 2);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      add(0, -1, 0, wy + Math.sin(a) * 5, wz + Math.cos(a) * 5, 10, 0.3, 2.2, RED, -a, 0, 0);
    }
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * Math.PI;
      for (const x of [-3.5, 3.5]) add(0, -1, x, wy, wz, 0.3, 10, 0.3, RED, a, 0, 0);
    }
    for (const x of [-5.6, 5.6]) add(0, -1, x, wy + 1.5, wz + 2.5, 0.6, 7, 6, WHITE);
    // ── the name in gold on the paddle boxes, a flag at the stern
    for (const x of [-5.95, 5.95]) add(0, -1, x, wy + 3.4, wz + 2.5, 0.08, 1.1, 4.6, GOLD);
    add(1, -1, 0, 12.5, -16.5, 0.12, 6, 0.12, GREY);
    add(0, -1, 0.9, 14.6, -16.5, 1.8, 1.0, 0.04, RED);
    // the gangplank left down into the water
    add(0, -1, 7.6, 3.2, 8, 1.4, 0.15, 6, 0x8a7a62, 0, 0, -0.5);
  }

  private colliders(): void {
    const ctx = this.ctx;
    const K = this.kit;
    const w = ctx.physics.world;
    const q = K.rotQ;
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(K.origin.x, K.origin.y, K.origin.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    this.body = body;
    const cols: number[] = [];
    const cuboid = (hx: number, hy: number, hz: number, x: number, y: number, z: number) => {
      const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = w.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material: 'wood' });
      cols.push(c.handle);
    };
    cuboid(7, 2.2, 27, 0, 2.2, -2);
    cuboid(5.5, 1.6, 17, 0, 5.95, -4);
    cuboid(4.8, 1.5, 13, 0, 9.0, -6);
    cuboid(3.5, 1.2, 6, 0, 11.95, -4);
    cuboid(5.2, 5.2, 1.2, 0, 4.2, -32);
    const dmg = ctx.damage;
    if (!dmg) return;
    K.toWorld(0, 6, -3, _p);
    this.handle = dmg.register({
      kind: 'structure',
      material: 'wood',
      center: _p,
      half: new THREE.Vector3(7, 8, 31),
      yaw: this.site.yaw,
      hp: CFG.boat.hp,
      colliders: cols,
      owner: this,
      height: 26,
      onHit: (_h, hit) => this.onHit(hit),
      onDestroyed: () => {
        this.pendingShatter = true;
      },
      onRestore: () => this.restore(),
    });
  }

  private onHit(hit: DamageHit): void {
    this.hits++;
    if (this.pendingHit.length < 4) this.pendingHit.push(hit.point.clone());
  }

  /** Knock up to 8 pieces off near a LOCAL point (D01 debris). */
  private chip(p: THREE.Vector3): void {
    const K = this.kit;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    K.toFrame(p, _v);
    let n = 0;
    for (let k = 0; k < K.insts.length && n < 8; k++) {
      if (K.gone[k]) continue;
      const it = K.insts[k];
      const big = it.sx * it.sy * it.sz > 30;
      if (big) continue;
      const d2 = (it.x - _v.x) ** 2 + (it.y - _v.y) ** 2 + (it.z - _v.z) ** 2;
      if (d2 > 7 * 7) continue;
      K.restMatrix(k, _m);
      _m.decompose(_p, _q, _s);
      _h.set(Math.max(0.05, it.sx / 2), Math.max(0.05, it.sy / 2), Math.max(0.05, it.sz / 2));
      dmg.debris.spawn({ position: _p.clone(), quaternion: _q.clone(), half: _h.clone(), look: it.color === BLACK || it.color === RED ? 'metal' : 'wood', color: it.color, velocity: new THREE.Vector3((Math.random() - 0.5) * 10, 4 + Math.random() * 8, (Math.random() - 0.5) * 10), life: 14 });
      K.hide(k);
      n++;
      this.piecesOff++;
    }
  }

  /** Destroyed: the whole wreck bursts apart. */
  private shatter(): void {
    if (this.shattered) return;
    this.shattered = true;
    const ctx = this.ctx;
    const K = this.kit;
    const dmg = ctx.damage;
    K.toWorld(0, 7, -3, _p);
    try {
      ctx.fx.explosionEx?.({ position: _p, radius: 26, kind: 'secondary', nearSurface: 'water' });
      ctx.fx.splash?.({ position: _p.setY(CONFIG.world.waterLevel), velocity: _v.set(0, 0, 0), size: 12 });
      ctx.cameraRig.shake(0.7, 1.4);
      // the biggest pieces fly as bodies (≤ 30), the rest go in bursts
      let bodies = 0;
      const order = K.insts.map((it, k) => ({ k, vol: it.sx * it.sy * it.sz })).sort((a, b) => b.vol - a.vol);
      for (const { k } of order) {
        if (K.gone[k]) continue;
        const it = K.insts[k];
        K.restMatrix(k, _m);
        _m.decompose(_p, _q, _s);
        if (dmg && bodies < CFG.boat.debris) {
          bodies++;
          // big boxes are split visually by D01's look; keep them slabs (max 9 m)
          _h.set(Math.min(4.5, Math.max(0.08, it.sx / 2)), Math.min(4.5, Math.max(0.08, it.sy / 2)), Math.min(4.5, Math.max(0.08, it.sz / 2)));
          _v.set(_p.x - K.origin.x, 0, _p.z - K.origin.z).normalize().multiplyScalar(6 + Math.random() * 10);
          _v.y = 6 + Math.random() * 12;
          dmg.debris.spawn({ position: _p.clone(), quaternion: _q.clone(), half: _h.clone(), look: it.color === BLACK || it.color === RED ? 'metal' : 'wood', color: it.color, velocity: _v.clone(), angular: new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(3), life: 20, hot: 0.3 });
        } else if (dmg && hash2(1, k, 3, 5314) < 0.2) dmg.debris.burst(_p, { count: 4, size: 0.5, look: 'wood', color: it.color, speed: 14 });
        K.hide(k);
      }
      _p.set(K.origin.x, CONFIG.world.waterLevel, K.origin.z);
      ctx.fx.fuelFire?.({ position: _p, velocity: _v.set(0, 0, 0), size: 14, duration: 16, onWater: true });
      ctx.fire?.ignite(_p, 18, 1);
    } catch (err) {
      reportError('[swamp] riverboat shatter', err);
    }
    if (this.body) {
      for (let i = 0, n = this.body.numColliders(); i < n; i++) this.body.collider(i)?.setEnabled(false);
    }
    this.hooks.onShatter(this);
  }

  update(_dt: number): void {
    if (this.pendingHit.length) {
      for (const p of this.pendingHit) this.chip(p);
      this.pendingHit.length = 0;
    }
    if (this.pendingShatter) {
      this.pendingShatter = false;
      this.shatter();
    }
  }

  shift(dx: number, dz: number): void {
    this.kit.shift(dx, dz);
  }

  restore(): void {
    this.shattered = false;
    this.piecesOff = 0;
    this.pendingShatter = false;
    this.pendingHit.length = 0;
    this.kit.restoreAll();
    if (this.body) {
      for (let i = 0, n = this.body.numColliders(); i < n; i++) this.body.collider(i)?.setEnabled(true);
    }
  }

  setHidden(on: boolean): void {
    this.kit.setHidden(on);
  }

  /** Blow it up now (command). */
  blast(): void {
    this.handle?.kill();
    if (!this.handle) this.pendingShatter = true;
  }

  /** LOCAL point of the funnels (wisps, aim). */
  funnels(out: THREE.Vector3): THREE.Vector3 {
    return this.kit.toWorld(0, 18, 10, out);
  }

  info(): string {
    return `⛴️ ${this.name} (${this.site.key}) · a 60 m stern-wheel riverboat sunk in a lagoon (R ${Math.round(this.site.R)} m), listing · hits ${this.hits}, pieces knocked off ${this.piecesOff}${this.shattered ? ' · SHATTERED' : ''}`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    // 120 m off her bow quarter, looking at her
    const s = this.site;
    const a = s.yaw + 0.7;
    const x = s.x + Math.sin(a) * 120;
    const z = s.z + Math.cos(a) * 120;
    const heading = ((Math.atan2(s.x - x, -(s.z - z)) * 180) / Math.PI + 360) % 360;
    return { x, z, heading, agl: 18 };
  }

  dispose(): void {
    const h = this.handle;
    this.handle = null;
    if (h) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    if (this.body) this.ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    this.kit.dispose();
  }
}
