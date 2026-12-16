import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../config';
import { G, groups, RAPIER as R } from '../core/Physics';
import type { GameContext } from '../game/contracts';
import type { DamageHit, DestructibleHandle } from '../features/damage/types';
import { SEAM_BLOCK, SEAM_STRIDE, seamCount, type SeamBlockData, type SeamSpire } from './gen/seam';
import { KEY_SEAM, type JobMsg, type WorkerPool } from './WorkerPool';
import { RING_COLORS } from './biomes/types';
import { halcyonDiscount } from './gen/field';
import { len2 } from '../core/math';

/**
 * W02 · The destructive touch: every weirdness border from 120 km outward carries a broken line of fractured rock
 * spires (40–160 m, every ~400 m, pure placement in src/terrain/gen/seam.ts, computed by the terrain workers in
 * blocks of 16 so the highway-corridor checks never touch the main thread) with glowing ring-coloured cracks.
 * Render: 2 instanced draws (rock + crack glow) for every spire within 9 km. Near the player each spire gets a static
 * cone collider (planes crash into it, cars bounce off it) and a D01 destructible: kill it and its upper segments
 * topple away from the blow as huge tumbling debris, dust rolls out, a rubble pile and a glowing stump remain, and
 * the falling top crushes what it lands on 1.7 s later. Restored with the rest of the world (D01 restore).
 */

/** Segment joints of the unit spire (height 1, base radius 1): the cracks. */
const JOINTS = [0.34, 0.6, 0.82];
const YS = [0, 0.34, 0.6, 0.82, 1];
const SIDES = 7;
const CAP = 220;
const radAt = (y: number) => 1 - 0.8 * y;

interface SpireRT {
  s: SeamSpire;
  /** Ground height under the base (m, NaN until sampled). */
  gy: number;
  col: RAPIER.Collider | null;
  colBroken: boolean;
  handle: DestructibleHandle | null;
  hitT: number;
}

/** Deterministic little jitter for the geometry (not world placement). */
function jit(i: number, salt: number): number {
  const x = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function buildGeometries(): { rock: THREE.BufferGeometry; glow: THREE.BufferGeometry } {
  const pos: number[] = [];
  const col: number[] = [];
  const base = new THREE.Color(0x4d4856);
  const mid = new THREE.Color(0x7d7488);
  const ledge = new THREE.Color(0xa69db4);
  const c = new THREE.Color();
  const tri = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, ca: THREE.Color, cb: THREE.Color, cc: THREE.Color) => {
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    col.push(ca.r, ca.g, ca.b, cb.r, cb.g, cb.b, cc.r, cc.g, cc.b);
  };
  const shade = (y: number, j: number) => c.copy(base).lerp(mid, Math.min(1, y * 1.3)).multiplyScalar(0.86 + 0.22 * jit(j, 5)).clone();
  for (let k = 0; k < 4; k++) {
    const y0 = k === 0 ? -0.05 : YS[k] + 0.008;
    const y1 = YS[k + 1] - (k < 3 ? 0.008 : 0);
    const r0 = radAt(Math.max(0, YS[k])) * (k ? 0.9 : 1.06);
    const r1 = k < 3 ? radAt(YS[k + 1]) : 0.05;
    const ox = (jit(k, 1) - 0.5) * 0.14;
    const oz = (jit(k, 2) - 0.5) * 0.14;
    const tw = k * 0.45 + jit(k, 3) * 0.3;
    const tx = k < 3 ? ox : ox + 0.12;
    const tz = k < 3 ? oz : oz + 0.06;
    const bot: [number, number][] = [];
    const top: [number, number][] = [];
    for (let j = 0; j < SIDES; j++) {
      const a = tw + (j / SIDES) * Math.PI * 2;
      const rb = r0 * (0.88 + 0.24 * jit(k * 17 + j, 7));
      const rt = r1 * (0.86 + 0.28 * jit(k * 17 + j, 8));
      bot.push([ox + Math.cos(a) * rb, oz + Math.sin(a) * rb]);
      top.push([tx + Math.cos(a + 0.1) * rt, tz + Math.sin(a + 0.1) * rt]);
    }
    for (let j = 0; j < SIDES; j++) {
      const n = (j + 1) % SIDES;
      const cb = shade(y0, k * 31 + j);
      const ct = shade(y1, k * 31 + j + 7);
      // outward winding (counter-clockwise seen from outside)
      tri(bot[j][0], y0, bot[j][1], top[j][0], y1, top[j][1], bot[n][0], y0, bot[n][1], cb, ct, cb);
      tri(bot[n][0], y0, bot[n][1], top[j][0], y1, top[j][1], top[n][0], y1, top[n][1], cb, ct, ct);
    }
    // ledge caps (the next segment is narrower: a pale broken shelf)
    if (k < 3) {
      for (let j = 0; j < SIDES; j++) {
        const n = (j + 1) % SIDES;
        tri(tx, y1, tz, top[n][0], y1, top[n][1], top[j][0], y1, top[j][1], ledge, ledge, ledge);
      }
    }
  }
  const rock = new THREE.BufferGeometry();
  rock.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  rock.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  rock.computeVertexNormals();
  rock.computeBoundingSphere();

  // crack glow: recessed bands in the joints, seen through the gaps between the segments
  const gp: number[] = [];
  for (const y of JOINTS) {
    const r = radAt(y) * 0.86;
    const h = 0.014;
    for (let j = 0; j < SIDES * 2; j++) {
      const a0 = (j / (SIDES * 2)) * Math.PI * 2;
      const a1 = ((j + 1) / (SIDES * 2)) * Math.PI * 2;
      const x0 = Math.cos(a0) * r;
      const z0 = Math.sin(a0) * r;
      const x1 = Math.cos(a1) * r;
      const z1 = Math.sin(a1) * r;
      gp.push(x0, y - h, z0, x0, y + h, z0, x1, y - h, z1, x1, y - h, z1, x0, y + h, z0, x1, y + h, z1);
    }
  }
  const glow = new THREE.BufferGeometry();
  glow.setAttribute('position', new THREE.Float32BufferAttribute(gp, 3));
  glow.computeBoundingSphere();
  return { rock, glow };
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _h = new THREE.Vector3();
const _d = new THREE.Vector3();
const _w = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const HOT = new THREE.Color(0xff8a3a);
const ROCK = 0x6f6878;
/** Per border b (into ring b + 1): crack glow = that ring's colour, rock = white tinted 22 % toward it. */
const GLOW_TINT = [0, 1, 2, 3].map((b) => new THREE.Color(RING_COLORS[b + 1] ?? '#ffffff'));
const ROCK_TINT = GLOW_TINT.map((c) => new THREE.Color(1, 1, 1).lerp(c, 0.22));

interface BlockRec {
  spires: SeamSpire[];
  used: number;
}

export class SpireSeam {
  stats = { near: 0, shown: 0, colliders: 0, broken: 0, pending: 0, felled: 0, blocks: 0 };
  private blocks = new Map<number, BlockRec>();
  /** Blocks wanted from the workers (re-requested every frame until they arrive). */
  private wantKeys: number[] = [];
  private wantPrio: number[] = [];
  private wantMake: (() => JobMsg)[] = [];
  private rock: THREE.InstancedMesh | null = null;
  private glow: THREE.InstancedMesh | null = null;
  private geo: { rock: THREE.BufferGeometry; glow: THREE.BufferGeometry } | null = null;
  private mats: THREE.Material[] = [];
  private near: SeamSpire[] = [];
  private rts = new Map<number, SpireRT>();
  private broken = new Set<number>();
  private offs: (() => void)[] = [];
  private lastX = NaN;
  private lastZ = NaN;
  private dirty = true;
  private frame = 0;
  private hidden = false;

  constructor(private ctx: GameContext, private pool: WorkerPool, private rockMat: THREE.Material) {}

  init(): void {
    const { ctx } = this;
    this.geo = buildGeometries();
    const rockMat = this.rockMat; // shared terrain rock material (Terrain disposes it)
    const glowMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, fog: false });
    glowMat.name = 'world.spireGlow';
    this.mats.push(glowMat);
    this.rock = new THREE.InstancedMesh(this.geo.rock, rockMat, CAP);
    this.glow = new THREE.InstancedMesh(this.geo.glow, glowMat, CAP);
    for (const m of [this.rock, this.glow]) {
      m.count = 0;
      m.frustumCulled = false; // spread over kilometres; 2 cheap draws
      m.userData.noOriginShift = true; // matrices are rewritten from ABSOLUTE positions
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.setColorAt(0, _c.set(0xffffff));
      ctx.engine.scene.add(m);
    }
    this.rock.name = 'world.spires';
    this.glow.name = 'world.spireCracks';
    this.rock.receiveShadow = true;
    this.applyQuality();
    this.offs.push(
      ctx.events.on('originShift', () => {
        this.dirty = true;
      }),
      ctx.events.on('qualityChanged', () => this.applyQuality()),
    );
    const restore = ctx.damage?.onRestore?.((o) => {
      if (o?.near) return; // T1 hook (HEALTH-245): a partial restore (one chain site) must not mend the whole seam
      this.broken.clear();
      this.dirty = true;
    });
    if (restore) this.offs.push(restore);
  }

  private applyQuality(): void {
    if (this.rock) this.rock.castShadow = this.ctx.quality.level === 'high';
  }

  /** A worker finished a block. */
  onBlock(key: number, d: SeamBlockData): void {
    const list: SeamSpire[] = [];
    const a = d.data;
    for (let k = 0; k < SEAM_BLOCK; k++) {
      const o = k * SEAM_STRIDE;
      if (!a[o + 7]) continue;
      list.push({ key: d.b * 1e6 + d.blk * SEAM_BLOCK + k, border: d.b, ax: a[o], az: a[o + 1], h: a[o + 2], r: a[o + 3], yaw: a[o + 4], leanX: a[o + 5], leanZ: a[o + 6] });
    }
    this.blocks.set(key, { spires: list, used: this.frame });
    this.dirty = true;
  }

  update(_dt: number): void {
    if (!this.rock || !this.glow) return;
    this.frame++;
    for (let i = 0; i < this.wantKeys.length; i++) if (!this.blocks.has(this.wantKeys[i])) this.pool.want(this.wantKeys[i], this.wantPrio[i], this.wantMake[i]);
    const S = CONFIG.terrain.rings.seam;
    if (this.hidden) return;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = cam.x + off.x;
    const cz = cam.z + off.z;
    const moved = !(Math.abs(cx - this.lastX) < 120 && Math.abs(cz - this.lastZ) < 120);
    if (!this.dirty && !(moved && this.frame % 6 === 0) && this.frame % 90 !== 0) return;
    this.dirty = false;
    this.lastX = cx;
    this.lastZ = cz;
    this.collect(cx, cz, S.viewDist);
    this.stats.near = this.near.length;
    this.writeInstances();
    this.syncColliders(S.colliderDist);
  }

  /** Spires within `radius` of the ABSOLUTE camera from cached blocks; missing blocks are requested from the workers. */
  private collect(cx: number, cz: number, radius: number): void {
    const R = CONFIG.terrain.rings;
    const near = this.near;
    near.length = 0;
    this.wantKeys.length = 0;
    this.wantPrio.length = 0;
    this.wantMake.length = 0;
    const from = Math.max(0, Math.min(3, R.seam.from | 0));
    const r = Math.sqrt(cx * cx + cz * cz);
    const thc = Math.atan2(cx, -cz);
    // the Halcyon discount pushes the borders out behind the home sea (south-west): widest discount within ±40°
    let dMax = 0;
    for (let a = -40; a <= 40; a += 10) dMax = Math.max(dMax, halcyonDiscount((thc * 180) / Math.PI + a));
    for (let b = from; b <= 3; b++) {
      const Rb = R.radii[b];
      const spread = R.widths[b] + R.warpMax;
      if (r < Rb - radius - spread || r > Rb + dMax + radius + spread) continue;
      const N = seamCount(b);
      const nBlk = Math.ceil(N / SEAM_BLOCK);
      const dth = (2 * Math.PI) / N;
      const rhoMin = Math.max(1500, Math.min(r, Rb - spread));
      const hw = Math.min(Math.PI, (1.6 * (radius + 1500)) / rhoMin);
      const i0 = Math.floor((thc - hw) / dth);
      const i1 = Math.ceil((thc + hw) / dth);
      let b0 = Math.floor(i0 / SEAM_BLOCK);
      let b1 = Math.floor(i1 / SEAM_BLOCK);
      if (b1 - b0 + 1 > nBlk) {
        b0 = 0;
        b1 = nBlk - 1;
      }
      for (let bb = b0; bb <= b1; bb++) {
        const blk = ((bb % nBlk) + nBlk) % nBlk;
        const key = KEY_SEAM + b * 1e6 + blk;
        const rec = this.blocks.get(key);
        if (rec) {
          rec.used = this.frame;
          for (const s of rec.spires) {
            const dx = s.ax - cx;
            const dz = s.az - cz;
            if (dx * dx + dz * dz <= radius * radius) near.push(s);
          }
          continue;
        }
        if (this.wantKeys.includes(key)) continue;
        const th = (blk * SEAM_BLOCK + SEAM_BLOCK / 2) * dth;
        const rb = Rb + halcyonDiscount((th * 180) / Math.PI);
        const d = len2(Math.sin(th) * rb - cx, -Math.cos(th) * rb - cz);
        this.wantKeys.push(key);
        this.wantPrio.push(600 + 0.6 * d);
        this.wantMake.push(() => ({ type: 'seam', b, blk }));
      }
    }
    this.stats.pending = this.wantKeys.length;
    this.stats.blocks = this.blocks.size;
    // forget blocks unused for a while (≈ 1 min)
    if (this.blocks.size > 120) for (const [k, rec] of this.blocks) if (this.frame - rec.used > 3600) this.blocks.delete(k);
  }

  private rtOf(s: SeamSpire): SpireRT {
    let rt = this.rts.get(s.key);
    if (!rt) {
      rt = { s, gy: NaN, col: null, colBroken: false, handle: null, hitT: -1 };
      this.rts.set(s.key, rt);
    }
    return rt;
  }

  private groundY(s: SeamSpire): number {
    const t = this.ctx.terrain;
    const off = this.ctx.origin.offset;
    const x = s.ax - off.x;
    const z = s.az - off.z;
    let g = t.heightAt(x, z);
    const rr = s.r * 0.8;
    for (let k = 0; k < 4; k++) {
      const a = s.yaw + (k * Math.PI) / 2;
      const h = t.heightAt(x + Math.cos(a) * rr, z + Math.sin(a) * rr);
      if (h < g) g = h;
    }
    return (Number.isFinite(g) ? g : 0) - 0.03 * s.h;
  }

  private writeInstances(): void {
    const rock = this.rock!;
    const glow = this.glow!;
    const off = this.ctx.origin.offset;
    let n = 0;
    for (const s of this.near) {
      if (n >= CAP) break;
      const rt = this.rtOf(s);
      if (!(rt.gy === rt.gy)) rt.gy = this.groundY(s);
      const br = this.broken.has(s.key);
      _p.set(s.ax - off.x, rt.gy, s.az - off.z);
      _e.set(br ? 0 : s.leanX, s.yaw, br ? 0 : s.leanZ);
      _q.setFromEuler(_e);
      if (br) _s.set(s.r * 1.15, s.h * 0.3, s.r * 1.15);
      else _s.set(s.r, s.h, s.r);
      _m.compose(_p, _q, _s);
      rock.setMatrixAt(n, _m);
      glow.setMatrixAt(n, _m);
      const b = Math.max(0, Math.min(3, s.border));
      glow.setColorAt(n, br ? HOT : GLOW_TINT[b]);
      rock.setColorAt(n, ROCK_TINT[b]);
      n++;
    }
    rock.count = n;
    glow.count = n;
    rock.instanceMatrix.needsUpdate = true;
    glow.instanceMatrix.needsUpdate = true;
    if (rock.instanceColor) rock.instanceColor.needsUpdate = true;
    if (glow.instanceColor) glow.instanceColor.needsUpdate = true;
    this.stats.shown = n;
    this.stats.broken = this.broken.size;
    // forget runtime state of spires far behind (colliders were dropped by syncColliders)
    if (this.rts.size > 600) {
      for (const [k, rt] of this.rts) {
        if (!rt.col && !rt.handle && !this.near.includes(rt.s)) this.rts.delete(k);
      }
    }
  }

  /** Static cone colliders + D01 destructibles for the spires near the player. */
  private syncColliders(dist: number): void {
    const off = this.ctx.origin.offset;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const fx = f.x + off.x;
    const fz = f.z + off.z;
    let count = 0;
    for (const rt of this.rts.values()) {
      const s = rt.s;
      const d = len2(s.ax - fx, s.az - fz) - s.r;
      const want = d < dist && rt.gy === rt.gy;
      const br = this.broken.has(s.key);
      if (rt.col && (!want || rt.colBroken !== br)) {
        this.ctx.physics.removeCollider(rt.col);
        rt.col = null;
      }
      if (want && !rt.col) this.makeCollider(rt, br);
      if (!want && rt.handle) {
        rt.handle.unregister();
        rt.handle = null;
      }
      if (want && !rt.handle && !br) this.register(rt);
      if (rt.col) count++;
    }
    this.stats.colliders = count;
  }

  private makeCollider(rt: SpireRT, broken: boolean): void {
    const s = rt.s;
    const off = this.ctx.origin.offset;
    let desc: RAPIER.ColliderDesc;
    if (broken) {
      const hh = s.h * 0.15;
      desc = R.ColliderDesc.cylinder(hh, s.r * 1.05).setTranslation(s.ax - off.x, rt.gy + hh, s.az - off.z);
    } else {
      const hh = s.h * 0.5;
      _e.set(s.leanX, s.yaw, s.leanZ);
      _q.setFromEuler(_e);
      // the cone's centre is at half height along the leaning axis
      _v.set(0, hh, 0).applyQuaternion(_q);
      desc = R.ColliderDesc.cone(hh, s.r * 0.92)
        .setTranslation(s.ax - off.x + _v.x, rt.gy + _v.y, s.az - off.z + _v.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    }
    desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'building', material: 'rock' });
    rt.col = col;
    rt.colBroken = broken;
    if (rt.handle && !broken) rt.handle.bindCollider(col.handle);
  }

  private register(rt: SpireRT): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = rt.s;
    const off = this.ctx.origin.offset;
    rt.handle = dmg.register({
      kind: 'structure',
      material: 'stone',
      center: _p.set(s.ax - off.x, rt.gy + s.h * 0.5, s.az - off.z),
      half: _h.set(s.r * 0.7, s.h * 0.5, s.r * 0.7),
      yaw: s.yaw,
      hp: 120 + 6 * s.h,
      height: s.h,
      colliders: rt.col ? [rt.col.handle] : undefined,
      onHit: (_hd, hit) => this.onHit(rt, hit),
      onDestroyed: (_hd, hit) => this.collapse(rt, hit),
      onRestore: () => {
        this.broken.delete(s.key);
        this.dirty = true;
      },
    });
  }

  private onHit(rt: SpireRT, hit: DamageHit): void {
    const now = performance.now();
    if (now - rt.hitT < 150) return;
    rt.hitT = now;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const k = Math.min(1, hit.amount / 200);
    dmg.debris.burst(hit.point, { count: 3 + Math.round(6 * k), size: 0.6 + rt.s.r * 0.05 * k, look: 'stone', color: ROCK, speed: 6 + 8 * k });
    this.ctx.fx.dust(hit.point, 0.4 + k, ROCK);
  }

  /** The spire breaks: its upper segments topple away from the blow as tumbling debris. */
  private collapse(rt: SpireRT, hit: DamageHit | null): void {
    const s = rt.s;
    if (this.broken.has(s.key)) return;
    this.broken.add(s.key);
    this.stats.felled++;
    this.dirty = true;
    const off = this.ctx.origin.offset;
    const base = _w.set(s.ax - off.x, rt.gy, s.az - off.z);
    // fall direction: away from the hit (else the hit direction, else seeded)
    _d.set(0, 0, 0);
    if (hit) _d.set(base.x - hit.point.x, 0, base.z - hit.point.z);
    if (_d.lengthSq() < 1 && hit) _d.set(hit.dir.x, 0, hit.dir.z);
    if (_d.lengthSq() < 1e-4) _d.set(Math.cos(s.yaw), 0, Math.sin(s.yaw));
    _d.normalize();
    const dmg = this.ctx.damage;
    const cB = base.clone();
    const dir = _d.clone();
    const axis = new THREE.Vector3().crossVectors(UP, dir); // tip the top toward dir
    if (dmg) {
      for (let k = 1; k < 4; k++) {
        const yMid = (YS[k] + YS[k + 1]) * 0.5;
        const rk = radAt(YS[k]) * s.r;
        const hk = (YS[k + 1] - YS[k]) * s.h * 0.5;
        const pos = new THREE.Vector3(cB.x + dir.x * s.h * 0.04 * k, cB.y + yMid * s.h, cB.z + dir.z * s.h * 0.04 * k);
        const vel = new THREE.Vector3(dir.x * (2 + 3 * k), 1 + k, dir.z * (2 + 3 * k));
        const ang = axis.clone().multiplyScalar(0.45 + 0.3 * k);
        dmg.debris.spawn({
          position: pos,
          half: new THREE.Vector3(rk * 0.72, hk, rk * 0.72),
          shape: k === 3 ? 'wedge' : 'box',
          look: 'stone',
          color: k === 3 ? 0x8b8496 : ROCK,
          velocity: vel,
          angular: ang,
          mass: Math.min(90000, 400 * rk * rk * hk),
          life: 14,
          collide: 'full',
          settle: 'rubble',
        });
        // chunks breaking off each segment
        dmg.debris.burst(pos, { count: 4, size: Math.max(1, rk * 0.35), look: 'stone', color: ROCK, velocity: vel, speed: 7 });
      }
      dmg.rubble.addPile({ center: cB, halfX: s.r * 1.7, halfZ: s.r * 1.7, height: Math.max(2, s.h * 0.07), yaw: s.yaw, look: 'stone', color: ROCK, smoke: 0.5 });
      // the falling top lands ~h away: whatever is there gets crushed (dominoes when spires stand close)
      const land = new THREE.Vector3(cB.x + dir.x * s.h * 0.8, cB.y + 2, cB.z + dir.z * s.h * 0.8);
      dmg.schedule({ position: land, radius: Math.max(8, s.h * 0.22), impulse: 16, kind: 'crush', source: 'world.spire', legacyEvent: false }, 1.7);
    }
    const fx = this.ctx.fx;
    fx.dust(cB, 3, ROCK);
    fx.dust(_v.set(cB.x, cB.y + s.h * 0.45, cB.z), 2.2, ROCK);
    fx.explosionEx?.({ position: _v.set(cB.x, cB.y + s.h * 0.34, cB.z), radius: Math.min(40, 6 + s.r), kind: 'impact', nearSurface: 'ground', light: false });
    const cam = this.ctx.engine.camera.position;
    const dc = cam.distanceTo(cB);
    if (dc < 1400) this.ctx.cameraRig.shake(0.9 * (1 - dc / 1400), 1.3);
  }

  /** G07 flat worlds (Terrain.setSuspended): hide the spires and drop their colliders. */
  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    if (this.rock) this.rock.visible = !on;
    if (this.glow) this.glow.visible = !on;
    if (on) this.dropAll();
    this.dirty = true;
  }

  private dropAll(): void {
    for (const rt of this.rts.values()) {
      if (rt.col) this.ctx.physics.removeCollider(rt.col);
      rt.col = null;
      rt.handle?.unregister();
      rt.handle = null;
    }
    if (this.rock) this.rock.count = 0;
    if (this.glow) this.glow.count = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.dropAll();
    this.rts.clear();
    for (const m of [this.rock, this.glow]) m?.removeFromParent();
    this.geo?.rock.dispose();
    this.geo?.glow.dispose();
    for (const m of this.mats) m.dispose();
    this.rock = this.glow = null;
    this.blocks.clear();
  }
}
