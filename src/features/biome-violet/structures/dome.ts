import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import type { GameContext } from '../../../game/contracts';
import { GLOW, VIOLET } from '../../../terrain/gen/violet';
import type { DomeSite } from '../../../terrain/gen/violetSites';
import type { DestructibleHandle, DestructiblePart } from '../../damage/types';
import type { Pods } from '../pods';
import type { PollenTrail } from '../pollenTrail';
import { GlassPanes } from './glass';
import { Batch, glowOf, Kit, violetMaterials } from './kit';
import { PodSet } from './podset';
import type { VStructure } from './types';

/**
 * B14-b · POLLEN RESEARCH DOME: a geodesic glass dome (24–32 m radius, ~160 amber panels on a white strut frame) on a
 * lavender stone base, an airlock tunnel, a radio mast and three pollen-collector chimneys. Inside, under a catwalk
 * ring, stands the specimen: a 13 m glowing bloom with a golden core, sample tanks of cyan liquid and floating gold
 * pollen globes. At night the whole dome glows like a lantern and breathes pollen into the air (light painting).
 * The glass is 24 D01 sectors (shoot or blast them out); lose 8 sectors, set off the core or hit it with anything big
 * and the dome BREACHES: the core blows in a gold-neon blast, every remaining panel bursts outward, a golden POLLEN
 * STORM erupts and hangs over the forest for half a minute, the tanks pop one by one, the bloom keels over and the
 * strut frame crumples. Draws: 1 BatchedMesh + 1 glass InstancedMesh + 1 pod InstancedMesh.
 */

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

const STRUT = 0xeae2f4;
const STONE = VIOLET.stone;
const STONE_D = VIOLET.stoneDark;
const WHITE = 0xf2eef8;
const PANEL_TINT = 0xffd9a0;
const SECTORS_AZ = 8;
const SECTORS_EL = 3;
const BREACH_AT = 8;

/** Geodesic hemisphere (icosahedron detail 2): unit-sphere faces with centroid above the equator (cached). */
let HEMI: Float32Array | null = null;
function hemisphere(): Float32Array {
  if (HEMI) return HEMI;
  const g = new THREE.IcosahedronGeometry(1, 2);
  const ng = g.index ? g.toNonIndexed() : g;
  const P = (ng.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
  const out: number[] = [];
  for (let i = 0; i < P.length; i += 9) {
    const cy = (P[i + 1] + P[i + 4] + P[i + 7]) / 3;
    if (cy > 0.02) for (let k = 0; k < 9; k++) out.push(P[i + k]);
  }
  g.dispose();
  if (ng !== g) ng.dispose();
  HEMI = new Float32Array(out);
  return HEMI;
}

export class Dome implements VStructure {
  readonly kind = 'dome' as const;
  readonly key: string;
  readonly name = 'Pollen Dome';
  readonly ax: number;
  readonly az: number;
  private cx = 0;
  private cz = 0;
  private y0 = 0;
  private r: number;
  /** Dome base height (LOCAL y) and vertical scale. */
  private yb = 0;
  private batch: Batch | null = null;
  private ids = { base: -1, frame: -1, bloom: -1, lab: -1, outside: -1 };
  private panes: GlassPanes | null = null;
  private podset: PodSet | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private hull: RAPIER_T.Collider | null = null;
  private glass: DestructibleHandle | null = null;
  private core: DestructibleHandle | null = null;
  private sectorsBroken = 0;
  private hidden = false;
  /** Breach timeline (s since the breach, −1 = intact). */
  private breachT = -1;
  private breachStep = 0;
  private moteT = 0;
  stats = { breaches: 0 };

  constructor(
    private ctx: GameContext,
    readonly site: DomeSite,
    private pods: Pods,
    private trail: PollenTrail,
  ) {
    this.key = `dome.${site.key}`;
    this.ax = site.x;
    this.az = site.z;
    this.r = site.r;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.cx = this.site.x - o.x;
    this.cz = this.site.z - o.z;
    const r = this.r;
    let hi = this.ground(this.cx, this.cz);
    let lo = hi;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const g = this.ground(this.cx + Math.cos(a) * (r + 1), this.cz + Math.sin(a) * (r + 1));
      hi = Math.max(hi, g);
      lo = Math.min(lo, g);
    }
    this.y0 = hi + 0.5;
    this.yb = this.y0 + 1.1;
    yield;
    const kit = new Kit(this.site.r * 1000);
    const geos: THREE.BufferGeometry[] = [];
    // 0 base · 1 frame · 2 bloom · 3 lab · 4 outside
    kit.reset();
    this.baseGeometry(kit, lo);
    geos.push(kit.geometry());
    yield;
    kit.reset();
    this.frameGeometry(kit);
    geos.push(kit.geometry());
    yield;
    kit.reset();
    this.bloomGeometry(kit);
    geos.push(kit.geometry());
    kit.reset();
    this.labGeometry(kit);
    geos.push(kit.geometry());
    yield;
    kit.reset();
    this.outsideGeometry(kit);
    geos.push(kit.geometry());
    yield;
    const anchor = new THREE.Vector3(this.cx, this.y0, this.cz);
    this.batch = new Batch(ctx, 'violet.dome', geos, 5, anchor);
    this.ids.base = this.batch.add(0, _m.identity());
    this.ids.frame = this.batch.add(1, _m.identity());
    this.ids.bloom = this.batch.add(2, _m.identity());
    this.ids.lab = this.batch.add(3, _m.identity());
    this.ids.outside = this.batch.add(4, _m.identity());
    yield;
    // ── glass panels (affine-mapped triangles), grouped in sectors ──
    const H = hemisphere();
    const M = violetMaterials(ctx);
    this.panes = new GlassPanes(ctx, M.tri, H.length / 9, anchor, 'violet.dome.glass');
    const sy = 0.88;
    for (let i = 0; i < H.length; i += 9) {
      _a.set(H[i] * r, H[i + 1] * r * sy, H[i + 2] * r);
      _b.set(H[i + 3] * r, H[i + 4] * r * sy, H[i + 5] * r);
      _c.set(H[i + 6] * r, H[i + 7] * r * sy, H[i + 8] * r);
      // shrink toward the centroid so the struts show
      _v.addVectors(_a, _b).add(_c).multiplyScalar(1 / 3);
      _a.lerp(_v, 0.06);
      _b.lerp(_v, 0.06);
      _c.lerp(_v, 0.06);
      _n.subVectors(_b, _a).cross(_s.subVectors(_c, _a)).normalize();
      if (_n.dot(_v) < 0) _n.negate();
      _b.sub(_a);
      _c.sub(_a);
      _m.makeBasis(_b, _c, _n.multiplyScalar(0.07)).setPosition(this.cx + _a.x, this.yb + _a.y, this.cz + _a.z);
      const az = Math.atan2(_v.z, _v.x);
      const el = Math.asin(Math.min(1, Math.max(0, _v.y / (r * sy))));
      const sec = Math.min(SECTORS_AZ - 1, Math.floor(((az + Math.PI) / (Math.PI * 2)) * SECTORS_AZ)) * SECTORS_EL + Math.min(SECTORS_EL - 1, Math.floor((el / (Math.PI / 2)) * SECTORS_EL));
      this.panes.add(_m, this.cx + _v.x, this.yb + _v.y, this.cz + _v.z, r * 0.3, PANEL_TINT, sec);
    }
    yield;
    // ── floating pollen globes (pods: they pop in chains) ──
    this.podset = new PodSet(ctx, this.pods, 8, anchor, 'violet.dome.globes');
    for (let i = 0; i < 8; i++) {
      const a = i * 2.39996;
      const rr = r * (0.22 + 0.25 * ((i * 37) % 7) / 7);
      this.podset.setPos(i, this.cx + Math.cos(a) * rr, this.y0 + 3.5 + ((i * 5) % 6) * 1.3, this.cz + Math.sin(a) * rr, 0.45);
    }
    // ── physics + damage ──
    this.buildColliders(lo);
    yield;
    this.registerDamage();
    return true;
  }

  // ─────────────────────────────── geometry (LOCAL world) ───────────────────────────────

  private baseGeometry(k: Kit, lo: number): void {
    const { cx, cz, r, y0 } = this;
    k.tube(cx, lo - 1, cz, cx, y0, cz, r + 1.4, r + 1.2, 32, STONE, 0, true);
    k.tube(cx, y0 - 0.02, cz, cx, y0 + 0.02, cz, r + 1.2, r + 1.2, 32, STONE_D, 0, false);
    // the rim wall the glass stands on (inside face too: you see it from in there)
    k.tube(cx, y0, cz, cx, this.yb, cz, r + 0.55, r + 0.45, 32, WHITE, 0, false);
    k.tube(cx, y0, cz, cx, this.yb, cz, r - 0.15, r - 0.25, 32, WHITE, 0, false, 0, WHITE, true);
    k.tube(cx, this.yb - 0.1, cz, cx, this.yb, cz, r + 0.55, r + 0.55, 32, VIOLET.glowCyan, glowOf(GLOW.cyan, 0.9), false);
    // floor: pale tiles in rings
    k.disc(cx, y0 + 0.03, cz, r - 0.2, 0.06, 32, VIOLET.paleLilac);
    k.disc(cx, y0 + 0.07, cz, r * 0.35, 0.04, 20, VIOLET.grass);
  }

  /** Geodesic struts: every edge of the kept faces once. */
  private frameGeometry(k: Kit): void {
    const H = hemisphere();
    const r = this.r;
    const sy = 0.88;
    const seen = new Set<string>();
    const key = (x: number, y: number, z: number) => `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    for (let i = 0; i < H.length; i += 9) {
      for (let e = 0; e < 3; e++) {
        const a = i + e * 3;
        const b = i + ((e + 1) % 3) * 3;
        const ka = key(H[a], H[a + 1], H[a + 2]);
        const kb = key(H[b], H[b + 1], H[b + 2]);
        const id = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
        if (seen.has(id)) continue;
        seen.add(id);
        k.beam(
          this.cx + H[a] * r, this.yb + H[a + 1] * r * sy, this.cz + H[a + 2] * r,
          this.cx + H[b] * r, this.yb + H[b + 1] * r * sy, this.cz + H[b + 2] * r,
          0.26, 0.26, STRUT,
        );
      }
    }
    // the crown: a gold beacon ring at the apex
    k.tube(this.cx, this.yb + r * sy - 0.3, this.cz, this.cx, this.yb + r * sy + 0.5, this.cz, 1.6, 1.2, 12, STRUT, 0, true);
    k.blob(this.cx, this.yb + r * sy + 1.1, this.cz, 0.8, 0.8, 0.8, VIOLET.glowGold, glowOf(GLOW.gold, 1), 1, 0.05);
  }

  /** The specimen: a 13 m bloom, golden core, petals, leaves, pollen globes. */
  private bloomGeometry(k: Kit): void {
    const { cx, cz, y0 } = this;
    k.tube(cx, y0, cz, cx + 0.4, y0 + 6, cz + 0.2, 1.0, 0.75, 8, VIOLET.deep, 0, false, 0.06);
    k.tube(cx + 0.4, y0 + 6, cz + 0.2, cx + 0.9, y0 + 11.6, cz + 0.4, 0.75, 0.5, 8, VIOLET.deep, 0, false, 0.06);
    for (let i = 0; i < 4; i++) {
      const a = i * 1.7 + 0.4;
      const y = y0 + 2.5 + i * 2;
      k.blob(cx + Math.cos(a) * 2.2, y, cz + Math.sin(a) * 2.2, 2.2, 0.35, 1.1, VIOLET.leaf, glowOf(GLOW.leaf, 0.5), 0, 0.2);
    }
    const tx = cx + 0.9, ty = y0 + 11.8, tz = cz + 0.4;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      k.blob(tx + Math.cos(a) * 2.8, ty + 0.6, tz + Math.sin(a) * 2.8, 2.6, 0.55, 1.5, i % 2 ? VIOLET.orchid : 0xff9ae0, glowOf(GLOW.pink, 0.6), 1, 0.2);
    }
    k.blob(tx, ty + 1.2, tz, 1.7, 1.4, 1.7, VIOLET.glowGold, glowOf(GLOW.gold, 1), 1, 0.12);
    for (let i = 0; i < 12; i++) {
      const a = i * 0.5236;
      k.tube(tx, ty + 1.4, tz, tx + Math.cos(a) * 1.9, ty + 3.0, tz + Math.sin(a) * 1.9, 0.08, 0.05, 4, VIOLET.glowGold, glowOf(GLOW.gold, 0.8), false);
    }
  }

  /** Benches, sample tanks of glowing cyan liquid, the catwalk ring. */
  private labGeometry(k: Kit): void {
    const { cx, cz, y0, r } = this;
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.3;
      const x = cx + Math.cos(a) * r * 0.66, z = cz + Math.sin(a) * r * 0.66;
      k.box(x, y0 + 0.5, z, 1.4, 0.06, 0.6, WHITE, 0, -a);
      k.box(x, y0 + 0.25, z, 1.3, 0.25, 0.5, STONE_D, 0, -a);
      k.blob(x, y0 + 0.75, z, 0.2, 0.2, 0.2, VIOLET.glowCyan, glowOf(GLOW.cyan, 1), 0, 0.05);
    }
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + 0.8;
      const x = cx + Math.cos(a) * r * 0.42, z = cz + Math.sin(a) * r * 0.42;
      k.tube(x, y0, z, x, y0 + 0.4, z, 1.1, 1.1, 10, STONE_D, 0, true);
      k.tube(x, y0 + 0.4, z, x, y0 + 3.4, z, 0.85, 0.85, 10, VIOLET.glowCyan, glowOf(GLOW.cyan, 0.9), false);
      k.tube(x, y0 + 3.4, z, x, y0 + 3.8, z, 1.1, 0.9, 10, STRUT, 0, true);
    }
    // catwalk ring 6.5 m up, on posts
    const cr = r * 0.74;
    const n = 24;
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2;
      const a1 = ((i + 1) / n) * Math.PI * 2;
      const y = y0 + 6.5;
      k.beam(cx + Math.cos(a0) * cr, y, cz + Math.sin(a0) * cr, cx + Math.cos(a1) * cr, y, cz + Math.sin(a1) * cr, 1.6, 0.15, STRUT);
      k.beam(cx + Math.cos(a0) * (cr + 0.75), y + 1.05, cz + Math.sin(a0) * (cr + 0.75), cx + Math.cos(a1) * (cr + 0.75), y + 1.05, cz + Math.sin(a1) * (cr + 0.75), 0.06, 0.06, STRUT);
      if (i % 4 === 0) k.beam(cx + Math.cos(a0) * cr, y0, cz + Math.sin(a0) * cr, cx + Math.cos(a0) * cr, y, cz + Math.sin(a0) * cr, 0.2, 0.2, STRUT);
    }
  }

  /** Airlock tunnel, radio mast with a beacon, three pollen collectors. */
  private outsideGeometry(k: Kit): void {
    const { cx, cz, y0, r } = this;
    const yaw = this.site.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    k.at(cx + fx * (r + 2.5), y0, cz + fz * (r + 2.5), yaw);
    k.box(0, 1.9, 0, 2.6, 1.9, 4.2, WHITE);
    k.box(0, 1.5, 4.25, 1.5, 1.5, 0.06, 0x2a2440);
    k.box(0, 3.15, 4.28, 1.7, 0.08, 0.08, VIOLET.glowCyan, glowOf(GLOW.cyan, 1));
    k.box(0, 3.95, 0, 2.8, 0.12, 4.4, STONE_D);
    k.pop();
    // mast (behind)
    const mx = cx - fx * (r + 8), mz = cz - fz * (r + 8);
    const gm = this.ground(mx, mz);
    for (let l = 0; l < 3; l++) {
      const a = (l / 3) * Math.PI * 2;
      k.beam(mx + Math.cos(a) * 1.4, gm - 0.5, mz + Math.sin(a) * 1.4, mx + Math.cos(a) * 0.3, gm + 26, mz + Math.sin(a) * 0.3, 0.22, 0.22, STRUT);
    }
    for (let y = 3; y < 26; y += 3.2) {
      const s = 1.4 - (1.1 * y) / 26;
      for (let l = 0; l < 3; l++) {
        const a0 = (l / 3) * Math.PI * 2;
        const a1 = ((l + 1) / 3) * Math.PI * 2;
        k.beam(mx + Math.cos(a0) * s, gm + y, mz + Math.sin(a0) * s, mx + Math.cos(a1) * s, gm + y, mz + Math.sin(a1) * s, 0.1, 0.1, STRUT);
      }
    }
    k.blob(mx, gm + 22, mz + 1.2, 1.8, 1.8, 0.4, WHITE, 0, 1, 0.02);
    k.blob(mx, gm + 26.6, mz, 0.6, 0.6, 0.6, VIOLET.glowPink, glowOf(GLOW.pink, 1), 0, 0.05);
    // collectors
    for (let i = 0; i < 3; i++) {
      const a = yaw + Math.PI + (i - 1) * 0.55;
      const x = cx + Math.sin(a) * (r + 4.5), z = cz + Math.cos(a) * (r + 4.5);
      const g = this.ground(x, z);
      k.tube(x, g - 0.5, z, x, g + 14, z, 0.95, 0.7, 10, WHITE, 0, false);
      k.tube(x, g + 14, z, x, g + 15.2, z, 1.3, 0.6, 10, STRUT, 0, true);
      k.blob(x, g + 15.6, z, 0.65, 0.5, 0.65, VIOLET.glowGold, glowOf(GLOW.gold, 1), 0, 0.05);
      k.beam(x, g + 9, z, cx + Math.sin(a) * (r + 0.3), this.y0 + 1, cz + Math.cos(a) * (r + 0.3), 0.35, 0.35, STRUT);
    }
  }

  // ─────────────────────────────── physics / damage ───────────────────────────────

  private buildColliders(lo: number): void {
    const w = this.ctx.physics.world;
    const r = this.r;
    const base = RAPIER.ColliderDesc.cylinder((this.yb - lo + 1) / 2, r + 1.2).setTranslation(this.cx, (this.yb + lo - 1) / 2, this.cz).setCollisionGroups(groups(G.WORLD));
    const bc = w.createCollider(base);
    this.ctx.physics.tag(bc, { kind: 'building', material: 'rock' });
    this.cols.push(bc);
    // the glass shell: a convex hull (planes crash into it; it goes when the dome breaches)
    const pts: number[] = [];
    const sy = 0.88;
    for (let e = 0; e <= 4; e++) {
      const el = (e / 4) * (Math.PI / 2);
      const n = e === 4 ? 1 : 12;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push(this.cx + Math.cos(a) * Math.cos(el) * r, this.yb + Math.sin(el) * r * sy, this.cz + Math.sin(a) * Math.cos(el) * r);
      }
    }
    const hd = RAPIER.ColliderDesc.convexHull(new Float32Array(pts.map((v, i) => (i % 3 === 0 ? v - this.cx : i % 3 === 1 ? v - this.yb : v - this.cz))));
    if (hd) {
      hd.setTranslation(this.cx, this.yb, this.cz).setCollisionGroups(groups(G.WORLD));
      const hc = w.createCollider(hd);
      this.ctx.physics.tag(hc, { kind: 'building', material: 'glass' });
      this.cols.push(hc);
      this.hull = hc;
    }
    // airlock + collectors + mast (boxes / cylinders)
    const yaw = this.site.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    _q.setFromAxisAngle(UP, yaw);
    const al = RAPIER.ColliderDesc.cuboid(2.6, 2, 4.2).setTranslation(this.cx + fx * (r + 2.5), this.y0 + 2, this.cz + fz * (r + 2.5)).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD));
    const ac = w.createCollider(al);
    this.ctx.physics.tag(ac, { kind: 'building', material: 'concrete' });
    this.cols.push(ac);
    for (let i = 0; i < 3; i++) {
      const a = yaw + Math.PI + (i - 1) * 0.55;
      const x = this.cx + Math.sin(a) * (r + 4.5), z = this.cz + Math.cos(a) * (r + 4.5);
      const g = this.ground(x, z);
      const c = w.createCollider(RAPIER.ColliderDesc.cylinder(7.8, 0.9).setTranslation(x, g + 7.3, z).setCollisionGroups(groups(G.WORLD)));
      this.ctx.physics.tag(c, { kind: 'building', material: 'metal' });
      this.cols.push(c);
    }
    void lo;
  }

  private registerDamage(): void {
    const D = this.ctx.damage;
    if (!D || !this.panes) return;
    const P = this.panes;
    // one part per sector: its panes' bounding box
    const nS = SECTORS_AZ * SECTORS_EL;
    const mn = new Float32Array(nS * 3).fill(1e9);
    const mx = new Float32Array(nS * 3).fill(-1e9);
    for (let i = 0; i < P.n; i++) {
      const g = P.group[i];
      P.centre(i, _v);
      const lx = _v.x - this.cx, ly = _v.y - (this.yb + this.r * 0.44), lz = _v.z - this.cz;
      mn[g * 3] = Math.min(mn[g * 3], lx);
      mn[g * 3 + 1] = Math.min(mn[g * 3 + 1], ly);
      mn[g * 3 + 2] = Math.min(mn[g * 3 + 2], lz);
      mx[g * 3] = Math.max(mx[g * 3], lx);
      mx[g * 3 + 1] = Math.max(mx[g * 3 + 1], ly);
      mx[g * 3 + 2] = Math.max(mx[g * 3 + 2], lz);
    }
    const parts: DestructiblePart[] = [];
    for (let g = 0; g < nS; g++) {
      const ok = mn[g * 3] < 1e8;
      parts.push({
        offset: ok ? new THREE.Vector3((mn[g * 3] + mx[g * 3]) / 2, (mn[g * 3 + 1] + mx[g * 3 + 1]) / 2, (mn[g * 3 + 2] + mx[g * 3 + 2]) / 2) : new THREE.Vector3(0, -50, 0),
        half: ok ? new THREE.Vector3(Math.max(1, (mx[g * 3] - mn[g * 3]) / 2 + 1), Math.max(1, (mx[g * 3 + 1] - mn[g * 3 + 1]) / 2 + 1), Math.max(1, (mx[g * 3 + 2] - mn[g * 3 + 2]) / 2 + 1)) : new THREE.Vector3(0.1, 0.1, 0.1),
        hp: ok ? 14 : 1e9,
        material: 'glass',
      });
    }
    this.glass = D.register({
      kind: 'glass',
      material: 'glass',
      center: new THREE.Vector3(this.cx, this.yb + this.r * 0.44, this.cz),
      half: new THREE.Vector3(this.r + 0.5, this.r * 0.45 + 0.5, this.r + 0.5),
      hp: Infinity,
      parts,
      colliders: this.hull ? [this.hull.handle] : undefined,
      noTarget: true,
      onHit: (_h, hit) => {
        const I = hit.input;
        const p = I.position;
        // a big blow (crash, rocket inside, anything ≥ 9 m) breaches the dome at once
        if ((I.radius ?? 0) >= 9 && I.source !== 'violet.pod' && this.breachT < 0) this.breach(p);
        // blasts and shots inside set off the pollen globes
        this.podset?.blast(p.x, p.y, p.z, Math.max(1.5, (I.radius ?? 0) + 1));
      },
      onPartDestroyed: (_h, part, hit) => {
        if (this.panes?.shatterGroup(part, hit.input.position)) this.sectorsBroken++;
        if (this.sectorsBroken >= BREACH_AT && this.breachT < 0) this.breach(hit.input.position);
      },
      onRestore: () => this.restoreParts(),
    });
    // the specimen core: it explodes when hit hard
    this.core = D.register({
      kind: 'structure',
      material: 'crystal',
      center: new THREE.Vector3(this.cx + 0.9, this.y0 + 13, this.cz + 0.4),
      radius: 3.5,
      hp: 260,
      noTarget: true,
      onHit: () => {},
      onDestroyed: (_h, hit) => {
        if (this.breachT < 0) this.breach(hit ? hit.input.position : null);
      },
    });
  }

  // ─────────────────────────────── the breach ───────────────────────────────

  /** The dome breaches (from a LOCAL point, or the core). */
  breach(from: THREE.Vector3 | null): boolean {
    if (this.breachT >= 0) return false;
    this.breachT = 0;
    this.breachStep = 0;
    this.stats.breaches++;
    const ctx = this.ctx;
    const core = _v.set(this.cx + 0.9, this.y0 + 12.5, this.cz + 0.4);
    // the core goes: a gold-neon blast + the first pollen surge
    ctx.fx.blast?.({ position: core, tier: 'medium', radius: 16, fireball: 7, style: 'neon', impulse: 18, source: 'violet.dome', camera: true, sound: true, fires: false });
    this.trail.burst(core.x, core.y, core.z, 420, this.r * 0.55, 9);
    this.trail.sparks(core.x, core.y, core.z, 220, 26);
    ctx.fx.flash?.(core.x, core.y, core.z, 9, 1.6, 260);
    if (this.hull) this.hull.setEnabled(false);
    void from;
    return true;
  }

  private stepBreach(dt: number): void {
    const t = (this.breachT += dt);
    const P = this.panes;
    const core = _v.set(this.cx + 0.9, this.y0 + 12, this.cz + 0.4);
    // 0–0.9 s: every remaining sector bursts outward, staggered
    while (this.breachStep < SECTORS_AZ * SECTORS_EL && t > 0.05 + this.breachStep * 0.035) {
      P?.shatterGroup(this.breachStep, core);
      this.breachStep++;
    }
    // the pollen storm keeps welling up for 6 s, then drifts for the trail's 30 s life
    if (t < 6 && Math.random() < dt * 9) {
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * this.r * 0.8;
      this.trail.burst(this.cx + Math.cos(a) * rr, this.yb + Math.random() * this.r * 0.9, this.cz + Math.sin(a) * rr, 40, 6, 5 + Math.random() * 6);
    }
    // the tanks pop one by one (0.6, 1.1, 1.5, 2.2 s), the globes go off
    const tanks = [0.6, 1.1, 1.5, 2.2];
    for (let i = 0; i < 4; i++) {
      const due = tanks[i];
      if (t - dt < due && t >= due) {
        const a = (i / 4) * Math.PI * 2 + 0.8;
        _c.set(this.cx + Math.cos(a) * this.r * 0.42, this.y0 + 2, this.cz + Math.sin(a) * this.r * 0.42);
        this.ctx.fx.blast?.({ position: _c, tier: 'small', radius: 5, fireball: 2.2, style: 'neon', impulse: 6, source: 'violet.dome', camera: false, sound: true, fires: false });
        this.trail.sparks(_c.x, _c.y, _c.z, 60, 14);
      }
    }
    if (t - dt < 0.3 && t >= 0.3) this.podset?.blast(core.x, core.y, core.z, this.r * 2);
    // the bloom keels over (1–3.5 s), the frame crumples (1.2–4.5 s)
    if (this.batch) {
      const kb = Math.min(1, Math.max(0, (t - 1) / 2.5));
      const kf = Math.min(1, Math.max(0, (t - 1.2) / 3.3));
      if (kb > 0) {
        const e = kb * kb;
        _m.makeTranslation(-this.cx, -this.y0, -this.cz);
        _m2.makeRotationAxis(_n.set(0.8, 0, -0.6).normalize(), e * 1.45);
        _m.premultiply(_m2);
        _m.premultiply(_m2.makeTranslation(this.cx, this.y0, this.cz));
        this.batch.setWorld(this.ids.bloom, _m);
      }
      if (kf > 0) {
        const e = kf * kf * (3 - 2 * kf);
        _m.makeTranslation(-this.cx, -this.yb, -this.cz);
        _m.premultiply(_m2.makeScale(1 + 0.12 * e, 1 - 0.48 * e, 1 + 0.12 * e));
        _m.premultiply(_m2.makeRotationAxis(_n.set(0.3, 0, 0.95).normalize(), 0.16 * e));
        _m.premultiply(_m2.makeTranslation(this.cx, this.yb, this.cz));
        this.batch.setWorld(this.ids.frame, _m);
        if (t - dt < 2.5 && t >= 2.5) this.ctx.fx.dust(_c.set(this.cx, this.yb, this.cz), 2.2, 0xe8dcf0);
      }
    }
  }

  // ─────────────────────────────── runtime ───────────────────────────────

  update(dt: number): void {
    if (this.hidden) return;
    if (this.breachT >= 0 && this.breachT < 6) this.stepBreach(dt);
    this.panes?.update();
    this.podset?.update(dt);
    // the living dome breathes pollen at night (intact: inside; breached: the ruin smoulders gold)
    this.moteT -= dt;
    if (this.moteT <= 0 && GLOBAL_UNIFORMS.uNight.value > 0.4) {
      this.moteT = this.breachT >= 0 ? 0.08 : 0.22;
      const cam = this.ctx.engine.camera.position;
      if ((cam.x - this.cx) ** 2 + (cam.z - this.cz) ** 2 < 900 * 900) {
        const a = Math.random() * Math.PI * 2;
        const rr = Math.random() * this.r * 0.6;
        this.trail.mote(this.cx + Math.cos(a) * rr, this.y0 + 2 + Math.random() * 10, this.cz + Math.sin(a) * rr, (Math.random() - 0.5) * 0.6, 0.35 + Math.random() * 0.5, (Math.random() - 0.5) * 0.6, 18, 0);
      }
    }
  }

  touch(p: THREE.Vector3, speed: number): void {
    if (this.hidden || speed < 6 || this.breachT >= 0) return;
    const d2 = (p.x - this.cx) ** 2 + (p.z - this.cz) ** 2;
    if (d2 < (this.r + 3) ** 2 && p.y < this.yb + this.r) this.panes?.shatterNear(p, 3);
  }

  ray(o: THREE.Vector3, d: THREE.Vector3): void {
    if (this.hidden) return;
    this.podset?.ray(o, d, 420, 0.5);
  }

  /** Command: breach it now. */
  breachNow(): boolean {
    return this.breach(null);
  }

  get breached(): boolean {
    return this.breachT >= 0;
  }

  /** A LOCAL point at the core (commands). */
  centre(out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.cx, this.y0 + 8, this.cz);
  }

  private restoreParts(): void {
    this.breachT = -1;
    this.breachStep = 0;
    this.sectorsBroken = 0;
    this.panes?.restore();
    this.podset?.restore();
    if (this.batch) {
      this.batch.resetInstance(this.ids.frame);
      this.batch.resetInstance(this.ids.bloom);
    }
    this.hull?.setEnabled(!this.hidden);
    this.core?.restore();
  }

  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    this.podset?.shift(dx, dz);
  }

  restore(): void {
    this.restoreParts();
  }

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.batch?.setVisible(!on);
    this.panes?.setVisible(!on);
    this.podset?.setVisible(!on);
    for (const c of this.cols) c.setEnabled(!on && (c !== this.hull || this.breachT < 0));
  }

  info(): string {
    return `🔮 ${this.name} ${this.site.key}: ${Math.round(this.r)} m radius, glass ${this.panes?.live ?? 0}/${this.panes?.n ?? 0}, ${this.breachT >= 0 ? 'BREACHED (pollen storm)' : `${this.sectorsBroken}/${BREACH_AT} sectors out before it breaches`}`;
  }

  /** A viewpoint 70 m out in front of the airlock, 12 m up (ABSOLUTE). */
  view(): { x: number; z: number; heading: number; agl: number } {
    return domeView(this.site);
  }

  dispose(): void {
    this.glass?.unregister();
    this.glass = null;
    this.core?.unregister();
    this.core = null;
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.hull = null;
    this.batch?.dispose();
    this.batch = null;
    this.panes?.dispose();
    this.panes = null;
    this.podset?.dispose();
    this.podset = null;
  }
}

/** A viewpoint in front of the airlock (ABSOLUTE): 70 m out, facing the dome. */
export function domeView(site: DomeSite): { x: number; z: number; heading: number; agl: number } {
  const fx = Math.sin(site.yaw);
  const fz = Math.cos(site.yaw);
  const d = site.r + 70;
  const x = site.x + fx * d;
  const z = site.z + fz * d;
  return { x, z, heading: ((Math.atan2(-fx, fz) * 180) / Math.PI + 360) % 360, agl: 12 };
}
