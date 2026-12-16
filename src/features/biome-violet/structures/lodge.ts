import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import { registerDeck } from '../../../terrain/decks';
import { GLOW, VIOLET } from '../../../terrain/gen/violet';
import type { LodgeSite } from '../../../terrain/gen/violetSites';
import type { SegmentDef, StructureHandle } from '../../collapse/types';
import type { DestructibleHandle, DestructiblePart } from '../../damage/types';
import type { Pods } from '../pods';
import { GlassPanes } from './glass';
import { Batch, glowOf, Kit, violetMaterials } from './kit';
import { PodSet } from './podset';
import type { VStructure } from './types';

/**
 * B14-b · GLASS LODGE on a violet lake: a two-storey forest lodge of indigo timber and floor-to-ceiling glass on a
 * lavender stone plinth, a slate shed roof rising toward the water, a stone chimney with embers, a warm-lit living room
 * (fireplace, sofas, pendant lamps: the glass glows gold at night), a deck on stilts over the lake and a jetty.
 * A stone ramp climbs to the back door: DRIVE THROUGH IT: the car smashes the back glass, crosses the living room,
 * bursts out through the lake-side glass, over the deck and into the violet lake. Every pane is a D01 glass part (a
 * bullet, a blast, a body through it shatters it); the frame is a D03 structure (plinth → ground floor → upper floor →
 * roof, deck, chimney): blow out the ground floor and the upper storey drops onto it. Deck lanterns pop like pods.
 * Draws: 1 BatchedMesh (6 segments) + 1 glass InstancedMesh (34 panes) + 1 pod InstancedMesh.
 */

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

const STONE = VIOLET.stone;
const STONE_D = VIOLET.stoneDark;
const TIMBER = 0x3a2a5a;
const FLOOR = 0xc8a06a;
const SLATE = 0x4a3f63;
const WOOD_D = 0x9a7448;
const ORCHID = VIOLET.orchid;
const PANE_TINT = 0xfff0d8;

const FLOOR_H = 3.6;
const UPPER0 = 3.95;
const UPPER_H = 3.3;

/** One glass pane in lodge space: centre (u, y, w), width, height, wall orientation (0 = faces ±w, 1 = faces ±u), floor. */
interface Pane {
  u: number;
  y: number;
  w: number;
  width: number;
  height: number;
  side: 0 | 1;
  floor: 1 | 2;
}

export class Lodge implements VStructure {
  readonly kind = 'lodge' as const;
  readonly key: string;
  readonly name = 'Glass Lodge';
  readonly ax: number;
  readonly az: number;
  /** LOCAL origin (floor level) + facing. */
  private lx = 0;
  private lz = 0;
  private y0 = 0;
  private minG = 0;
  /** Ground (LOCAL y) at the foot of the back ramp. */
  private backY = 0;
  private yaw: number;
  private deckLen = 18;
  private batch: Batch | null = null;
  private panes: GlassPanes | null = null;
  private paneDefs: Pane[] = [];
  private podset: PodSet | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private segCols: number[][] = [[], [], [], [], [], []];
  private glass: DestructibleHandle | null = null;
  private structure: StructureHandle | null = null;
  private offDeck: (() => void) | null = null;
  private hidden = false;
  private fallen = new Set<number>();

  constructor(
    private ctx: GameContext,
    readonly site: LodgeSite,
    private pods: Pods,
  ) {
    this.key = `lodge.${site.key}`;
    this.ax = site.x;
    this.az = site.z;
    this.yaw = site.yaw;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Lodge space (u along the front, w toward the lake) → LOCAL world x/z into _w (y = y). */
  private P(u: number, y: number, w: number, out = _w): THREE.Vector3 {
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    return out.set(this.lx + u * c + w * s, y, this.lz - u * s + w * c);
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.lx = this.site.x - o.x;
    this.lz = this.site.z - o.z;
    // footprint: the floor sits 0.6 m above its highest corner, the plinth reaches below the lowest
    let hi = -1e9;
    let lo = 1e9;
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        const p = this.P(a * 10.5, 0, b * 7);
        const g = this.ground(p.x, p.z);
        hi = Math.max(hi, g);
        lo = Math.min(lo, g);
      }
    }
    const lakeLevel = this.site.lake.level;
    this.y0 = Math.max(hi + 0.6, lakeLevel + 1.6);
    this.minG = lo;
    this.deckLen = Math.max(12, this.site.shore + 6);
    const back = this.P(2, 0, -14.5, _v);
    this.backY = Math.min(this.y0 - 0.3, this.ground(back.x, back.z));
    yield;
    // ── geometry: one per D03 segment ──
    const kit = new Kit(this.site.lake.key | 0);
    const geos: THREE.BufferGeometry[] = [];
    for (let seg = 0; seg < 6; seg++) {
      kit.reset();
      kit.at(this.lx, this.y0, this.lz, this.yaw);
      this.segmentGeometry(kit, seg);
      kit.pop();
      geos.push(kit.geometry());
      yield;
    }
    const anchor = new THREE.Vector3(this.lx, this.y0, this.lz);
    this.batch = new Batch(ctx, 'violet.lodge', geos, 6, anchor);
    for (let i = 0; i < 6; i++) this.batch.add(i, _m.identity());
    yield;
    // ── glass panes ──
    this.planPanes();
    const M = violetMaterials(ctx);
    this.panes = new GlassPanes(ctx, M.pane, this.paneDefs.length, anchor, 'violet.lodge.glass');
    _q.setFromAxisAngle(UP, this.yaw);
    for (let i = 0; i < this.paneDefs.length; i++) {
      const p = this.paneDefs[i];
      const c = this.P(p.u, this.y0 + p.y, p.w, _v);
      const rot = this.yaw + (p.side ? Math.PI / 2 : 0);
      _q.setFromAxisAngle(UP, rot);
      _m.compose(c, _q, _s.set(p.width - 0.32, p.height - 0.22, 0.05));
      this.panes.add(_m, c.x, c.y, c.z, Math.max(p.width, p.height), PANE_TINT, p.floor);
    }
    yield;
    // ── lanterns on the deck and the jetty ──
    this.podset = new PodSet(ctx, this.pods, 6, anchor, 'violet.lodge.lamps');
    const dl = this.deckLen;
    const lamp = [
      [-8.6, 5.9], [8.6, 5.9], [-8.6, 5.5 + dl - 0.4], [8.6, 5.5 + dl - 0.4], [-1.3, 5.5 + dl + 11.5], [1.3, 5.5 + dl + 11.5],
    ];
    for (let i = 0; i < lamp.length; i++) {
      const p = this.P(lamp[i][0], this.y0 - 0.15 + 2.05, lamp[i][1], _v);
      this.podset.setPos(i, p.x, p.y, p.z, 0.3);
    }
    // ── colliders + D01 glass + D03 frame ──
    this.buildColliders();
    yield;
    this.registerGlass();
    this.registerFrame();
    this.offDeck = registerDeck((x, z, maxY) => this.deckAt(x, z, maxY));
    return true;
  }

  // ─────────────────────────────── geometry ───────────────────────────────

  private segmentGeometry(k: Kit, seg: number): void {
    const dl = this.deckLen;
    const lift = this.y0 - this.minG + 0.8; // plinth depth below the floor
    switch (seg) {
      case 0: {
        // plinth: lavender stone, coursed bands; the back ramp up to the door
        k.box(0, -lift / 2 - 0.02, 0, 10.5, lift / 2, 7, STONE);
        for (let b = 1; b < 4; b++) k.box(0, -b * 0.55, 0, 10.56, 0.05, 7.06, STONE_D);
        k.box(0, -0.06, 0, 9.4, 0.06, 6.0, FLOOR); // the floor boards
        // ramp (back, −w): 6 m long, 5 m wide, from the ground to the floor at u = 2
        const rl = 7.5;
        const gyB = this.backY - this.y0;
        k.beam(2, gyB + 0.02 - 0.25, -7 - rl, 2, -0.25, -7, 5, 0.5, STONE_D);
        k.box(2, gyB / 2 - 0.3, -7 - rl * 0.5, 2.5, Math.max(0.1, -gyB / 2), 0.2, STONE, 0, 0);
        break;
      }
      case 1: {
        // ground floor: posts, ceiling slab, interior (fireplace, sofas, table, pendant lamps)
        const posts = this.postsGround();
        for (const [u, w] of posts) k.box(u, FLOOR_H / 2, w, 0.17, FLOOR_H / 2, 0.17, TIMBER);
        k.box(0, FLOOR_H + 0.17, 0, 9.6, 0.17, 6.1, SLATE); // ceiling / flat roof of the ground floor
        k.box(0, FLOOR_H + 0.38, 0, 9.4, 0.04, 5.9, STONE_D);
        // fireplace (glowing firebox)
        k.box(-7.6, 1.2, -4.6, 1.2, 1.2, 0.7, STONE);
        k.box(-7.6, 0.6, -3.88, 0.7, 0.42, 0.04, VIOLET.glowGold, glowOf(GLOW.gold, 1));
        // sofas (left side: the drive-through lane at u ≈ 2 stays clear)
        k.box(-5.4, 0.35, -1.2, 1.6, 0.35, 0.5, ORCHID);
        k.box(-5.4, 0.75, -1.6, 1.6, 0.4, 0.12, ORCHID);
        k.box(-7.4, 0.35, 0.4, 0.5, 0.35, 1.3, ORCHID);
        k.box(-5.4, 0.28, 0.9, 0.9, 0.06, 0.6, WOOD_D); // coffee table
        // long table (right) + stools
        k.box(6.4, 0.78, 1.5, 1.8, 0.05, 0.6, WOOD_D);
        for (const u of [5.2, 6.4, 7.6]) {
          k.box(u, 0.4, 2.5, 0.25, 0.4, 0.25, TIMBER);
          k.box(u, 0.4, 0.5, 0.25, 0.4, 0.25, TIMBER);
        }
        // pendant lamps (warm gold) + a rug
        for (const [u, w] of [[-5.4, 0], [6.4, 1.5], [0, -3], [2, 3]]) {
          k.beam(u, FLOOR_H, w, u, FLOOR_H - 0.9, w, 0.03, 0.03, TIMBER);
          k.blob(u, FLOOR_H - 1.05, w, 0.26, 0.2, 0.26, VIOLET.glowGold, glowOf(GLOW.gold, 1), 0, 0.05);
        }
        k.box(-5.6, 0.015, -0.2, 2.2, 0.015, 1.6, VIOLET.deep);
        break;
      }
      case 2: {
        // upper floor (offset back-left): posts, floor slab edge, bed + lamps, a balcony rail toward the lake
        for (const [u, w] of this.postsUpper()) k.box(u, UPPER0 + UPPER_H / 2, w, 0.15, UPPER_H / 2, 0.15, TIMBER);
        k.box(-2, UPPER0 + UPPER_H + 0.12, -1.5, 6.25, 0.12, 4.15, STONE_D);
        k.box(-5.5, UPPER0 + 0.35, -3.6, 1.3, 0.35, 1.0, VIOLET.paleLilac);
        k.box(-5.5, UPPER0 + 0.75, -4.55, 1.3, 0.45, 0.08, TIMBER);
        k.blob(-3.6, UPPER0 + 1.0, -4.6, 0.22, 0.28, 0.22, VIOLET.glowGold, glowOf(GLOW.gold, 1), 0, 0.05);
        k.blob(1.8, UPPER0 + 2.6, -1.5, 0.3, 0.22, 0.3, VIOLET.glowGold, glowOf(GLOW.gold, 1), 0, 0.05);
        // roof-terrace rail over the ground floor's front part
        for (let u = -9; u <= 9; u += 1.5) k.box(u, UPPER0 + 0.55, 5.7, 0.05, 0.55, 0.05, TIMBER);
        k.box(0, UPPER0 + 1.1, 5.7, 9.1, 0.05, 0.06, TIMBER);
        break;
      }
      case 3: {
        // shed roof: rises toward the lake, deep overhangs, a glowing gutter line
        const y1 = UPPER0 + UPPER_H + 0.35;
        k.beam(-2, y1, -6.4, -2, y1 + 1.9, 3.8, 14.4, 0.35, SLATE);
        k.beam(-9.2, y1 + 1.9 + 0.2, 3.85, 5.2, y1 + 1.9 + 0.2, 3.85, 0.18, 0.12, VIOLET.glowCyan, glowOf(GLOW.cyan, 0.7));
        break;
      }
      case 4: {
        // deck over the lake on stilts + railing + jetty
        const yd = -0.15;
        k.box(0, yd - 0.15, 5.5 + dl / 2, 9.2, 0.15, dl / 2, FLOOR);
        for (let w = 7; w <= 5.5 + dl; w += 3) {
          for (const u of [-8.6, 0, 8.6]) {
            const p = this.P(u, 0, w);
            const g = this.ground(p.x, p.z) - this.y0;
            if (g < yd - 0.4) k.box(u, (yd - 0.3 + g - 0.5) / 2, w, 0.18, (yd - 0.3 - g + 0.5) / 2, 0.18, TIMBER);
          }
        }
        for (let w = 6; w <= 5.5 + dl; w += 1.6) {
          k.box(-9.05, yd + 0.55, w, 0.05, 0.55, 0.05, TIMBER);
          k.box(9.05, yd + 0.55, w, 0.05, 0.55, 0.05, TIMBER);
        }
        k.box(-9.05, yd + 1.1, 5.5 + dl / 2, 0.06, 0.05, dl / 2, TIMBER);
        k.box(9.05, yd + 1.1, 5.5 + dl / 2, 0.06, 0.05, dl / 2, TIMBER);
        // lamp posts at the deck corners and the jetty end
        for (const [u, w] of [[-8.6, 5.9], [8.6, 5.9], [-8.6, 5.5 + dl - 0.4], [8.6, 5.5 + dl - 0.4], [-1.3, 5.5 + dl + 11.5], [1.3, 5.5 + dl + 11.5]]) {
          k.box(u, yd + 0.9, w, 0.07, 0.9, 0.07, TIMBER);
        }
        // jetty: 2.6 m wide, 12 m on
        k.box(0, yd - 0.12, 5.5 + dl + 6, 1.3, 0.12, 6, WOOD_D);
        for (let w = 5.5 + dl + 2; w <= 5.5 + dl + 12; w += 2.5) {
          for (const u of [-1.2, 1.2]) {
            const p = this.P(u, 0, w);
            const g = this.ground(p.x, p.z) - this.y0;
            k.box(u, (yd - 0.24 + g - 0.5) / 2, w, 0.12, Math.max(0.1, (yd - 0.24 - g + 0.5) / 2), 0.12, TIMBER);
          }
        }
        break;
      }
      default: {
        // chimney (stone) with an ember glow on top
        const base = -(this.y0 - this.minG);
        k.box(-7.6, (base + 10.6) / 2, -4.9, 0.8, (10.6 - base) / 2, 0.8, STONE);
        k.box(-7.6, 10.75, -4.9, 0.55, 0.15, 0.55, VIOLET.glowGold, glowOf(GLOW.gold, 0.9));
        break;
      }
    }
  }

  private postsGround(): [number, number][] {
    const out: [number, number][] = [];
    for (let u = -9; u <= 9; u += 3) {
      out.push([u, -5.5], [u, 5.5]);
    }
    for (const w of [-2.75, 0, 2.75]) out.push([-9, w], [9, w]);
    return out;
  }

  private postsUpper(): [number, number][] {
    const out: [number, number][] = [];
    for (let u = -8; u <= 4; u += 3) out.push([u, -5.5], [u, 2.5]);
    for (const w of [-2.83, -0.17]) out.push([-8, w], [4, w]);
    return out;
  }

  private planPanes(): void {
    const D = this.paneDefs;
    // ground floor: 6 panes on each long wall, 4 on each end wall
    for (let i = 0; i < 6; i++) {
      const u = -9 + 1.5 + i * 3;
      D.push({ u, y: FLOOR_H / 2, w: -5.5, width: 3, height: FLOOR_H, side: 0, floor: 1 });
      D.push({ u, y: FLOOR_H / 2, w: 5.5, width: 3, height: FLOOR_H, side: 0, floor: 1 });
    }
    for (let i = 0; i < 4; i++) {
      const w = -5.5 + 1.375 + i * 2.75;
      D.push({ u: -9, y: FLOOR_H / 2, w, width: 2.75, height: FLOOR_H, side: 1, floor: 1 });
      D.push({ u: 9, y: FLOOR_H / 2, w, width: 2.75, height: FLOOR_H, side: 1, floor: 1 });
    }
    // upper floor: 4 + 4 on the long walls, 3 + 3 on the ends
    for (let i = 0; i < 4; i++) {
      const u = -8 + 1.5 + i * 3;
      D.push({ u, y: UPPER0 + UPPER_H / 2, w: -5.5, width: 3, height: UPPER_H, side: 0, floor: 2 });
      D.push({ u, y: UPPER0 + UPPER_H / 2, w: 2.5, width: 3, height: UPPER_H, side: 0, floor: 2 });
    }
    for (let i = 0; i < 3; i++) {
      const w = -5.5 + 1.333 + i * 2.667;
      D.push({ u: -8, y: UPPER0 + UPPER_H / 2, w, width: 2.667, height: UPPER_H, side: 1, floor: 2 });
      D.push({ u: 4, y: UPPER0 + UPPER_H / 2, w, width: 2.667, height: UPPER_H, side: 1, floor: 2 });
    }
  }

  // ─────────────────────────────── physics / damage ───────────────────────────────

  /** A yawed cuboid collider in lodge space (centre u/y/w relative to the floor, half extents, pitch about u). */
  private box(seg: number, u: number, y: number, w: number, hu: number, hy: number, hw: number, pitch = 0, material: 'wood' | 'rock' = 'wood'): void {
    const p = this.P(u, this.y0 + y, w, _v);
    _q.setFromAxisAngle(UP, this.yaw);
    if (pitch) _q.multiply(new THREE.Quaternion().setFromAxisAngle(_s.set(1, 0, 0), pitch));
    const desc = RAPIER.ColliderDesc.cuboid(hu, hy, hw).setTranslation(p.x, p.y, p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    const c = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(c, { kind: 'building', material });
    this.cols.push(c);
    this.segCols[seg].push(c.handle);
  }

  private buildColliders(): void {
    const lift = this.y0 - this.minG + 0.8;
    const dl = this.deckLen;
    this.box(0, 0, -lift / 2, 0, 10.5, lift / 2, 7, 0, 'rock');
    // back ramp: from the ground 7.5 m behind the plinth up to the floor
    const gyB = this.backY - this.y0;
    const rl = Math.sqrt(7.5 * 7.5 + gyB * gyB);
    this.box(0, 2, gyB / 2 - 0.25, -7 - 3.75, 2.5, 0.25, rl / 2, Math.atan2(gyB, 7.5), 'rock');
    for (const [u, w] of this.postsGround()) this.box(1, u, FLOOR_H / 2, w, 0.17, FLOOR_H / 2, 0.17);
    this.box(1, 0, FLOOR_H + 0.2, 0, 9.6, 0.2, 6.1);
    for (const [u, w] of this.postsUpper()) this.box(2, u, UPPER0 + UPPER_H / 2, w, 0.15, UPPER_H / 2, 0.15);
    this.box(2, -2, UPPER0 + UPPER_H + 0.12, -1.5, 6.25, 0.12, 4.15);
    const y1 = UPPER0 + UPPER_H + 0.35;
    this.box(3, -2, y1 + 0.95, -1.3, 7.2, 0.18, 5.2, -Math.atan2(1.9, 10.2));
    this.box(4, 0, -0.3, 5.5 + dl / 2, 9.2, 0.15, dl / 2);
    this.box(4, 0, -0.27, 5.5 + dl + 6, 1.3, 0.12, 6);
    this.box(5, -7.6, 5.3 - (this.y0 - this.minG) / 2, -4.9, 0.8, 5.3 + (this.y0 - this.minG) / 2, 0.8, 0, 'rock');
  }

  /** Every pane is a D01 glass part: bullets / blasts / crashes shatter it. */
  private registerGlass(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const parts: DestructiblePart[] = [];
    for (const p of this.paneDefs) {
      parts.push({
        offset: new THREE.Vector3(p.u, p.y - 3.6, p.w),
        half: p.side ? new THREE.Vector3(0.12, p.height / 2, p.width / 2) : new THREE.Vector3(p.width / 2, p.height / 2, 0.12),
        hp: 8,
        material: 'glass',
      });
    }
    const c = this.P(0, this.y0 + 3.6, 0, _v);
    this.glass = D.register({
      kind: 'glass',
      material: 'glass',
      center: c,
      half: new THREE.Vector3(9.6, 3.9, 6.2),
      yaw: this.yaw,
      hp: Infinity,
      parts,
      noTarget: true,
      onHit: () => {},
      onPartDestroyed: (_h, part, hit) => {
        this.panes?.shatter(part, hit.input.position);
      },
      onRestore: () => this.panes?.restore(),
    });
  }

  /** The timber frame as a D03 structure: plinth → ground floor → upper floor → roof; deck and chimney on the ground. */
  private registerFrame(): void {
    const C = this.ctx.collapse;
    if (!C) return;
    const lift = this.y0 - this.minG + 0.8;
    const dl = this.deckLen;
    const quat = new THREE.Quaternion().setFromAxisAngle(UP, this.yaw);
    const boxes: [number, number, number, number, number, number, number, number][] = [
      // u, y, w, hu, hy, hw, mass (kg), hp
      [0, -lift / 2, 0, 10.5, lift / 2, 7, 4e5, 6000],
      [0, FLOOR_H / 2 + 0.2, 0, 9.3, FLOOR_H / 2 + 0.2, 5.8, 6e4, 650],
      [-2, UPPER0 + UPPER_H / 2 + 0.12, -1.5, 6.2, UPPER_H / 2 + 0.12, 4.1, 4e4, 550],
      [-2, UPPER0 + UPPER_H + 1.3, -1.3, 7, 0.9, 5.1, 2e4, 420],
      [0, -0.3, 5.5 + (dl + 12) / 2, 9.2, 0.3, (dl + 12) / 2, 3e4, 520],
      [-7.6, 5.3 - (this.y0 - this.minG) / 2, -4.9, 0.8, 5.3 + (this.y0 - this.minG) / 2, 0.8, 3e4, 450],
    ];
    const segs: SegmentDef[] = [];
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      segs.push({
        center: this.P(b[0], this.y0 + b[1], b[2], new THREE.Vector3()),
        half: new THREE.Vector3(b[3], b[4], b[5]),
        quat: quat.clone(),
        mass: b[6],
        hp: b[7],
        material: i === 0 || i === 5 ? 'stone' : 'wood',
        write: this.batch!.write,
        colliders: this.segCols[i],
      });
    }
    const h = C.register({
      name: `violet lodge ${this.site.key}`,
      kind: 'building',
      segments: segs,
      links: [
        { a: -1, b: 0, strength: 1 },
        { a: 0, b: 1, strength: 1 },
        { a: 1, b: 2, strength: 1 },
        { a: 2, b: 3, strength: 1 },
        { a: -1, b: 4, strength: 0.5 },
        { a: 0, b: 4, strength: 0.5 },
        { a: 0, b: 5, strength: 1 },
      ],
      mode: 'auto',
      damageKind: 'building',
      debrisLook: 'wood',
      color: TIMBER,
      riders: true,
      onFall: (s) => this.onFall(s),
      onRestore: () => this.restoreParts(),
    });
    this.structure = h;
    // instances ride their segments (rest frame = the segment box)
    for (let i = 0; i < segs.length; i++) {
      _m.compose(segs[i].center, segs[i].quat!, _s.set(1, 1, 1));
      this.batch!.bindSegment(i, _m, [i]);
    }
  }

  private onFall(segments: number[]): void {
    const P = this.panes;
    for (const s of segments) {
      this.fallen.add(s);
      if (!P) continue;
      // the storeys' glass bursts as the frame goes
      if (s === 1 || s === 2) {
        for (let i = 0; i < P.n; i++) if ((s === 1 || P.group[i] === 2) && P.isAlive(i)) P.shatter(i, null, i % 3 === 0);
      }
      if (s === 4) this.podset?.blast(this.P(0, this.y0, 5.5 + this.deckLen / 2, _v).x, this.y0, _v.z, 40);
    }
  }

  private restoreParts(): void {
    this.fallen.clear();
    this.panes?.restore();
    this.podset?.restore();
  }

  // ─────────────────────────────── runtime ───────────────────────────────

  /** Walkers stand on the floor, the upper floor, the deck, the jetty and the back ramp (intact segments only). */
  deckAt(x: number, z: number, maxY: number): number {
    if (this.hidden) return -Infinity;
    const dx = x - this.lx;
    const dz = z - this.lz;
    if (dx * dx + dz * dz > 60 * 60) return -Infinity;
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    const u = dx * c - dz * s;
    const w = dx * s + dz * c;
    const y0 = this.y0;
    let best = -Infinity;
    let y = -Infinity;
    if (!this.fallen.has(0) && Math.abs(u) < 10.4 && Math.abs(w) < 6.9) y = y0;
    if (y <= maxY && y > best) best = y;
    y = !this.fallen.has(2) && u > -8.2 && u < 4.2 && w > -5.6 && w < 2.6 ? y0 + UPPER0 : -Infinity;
    if (y <= maxY && y > best) best = y;
    y = !this.fallen.has(1) && Math.abs(u) < 9.5 && w > 2.6 && w < 6.0 ? y0 + UPPER0 + 0.02 : -Infinity; // roof terrace
    if (y <= maxY && y > best) best = y;
    if (!this.fallen.has(4)) {
      const onDeck = Math.abs(u) < 9.1 && w > 5.5 && w < 5.5 + this.deckLen;
      const onJetty = Math.abs(u) < 1.25 && w > 5.5 + this.deckLen - 0.1 && w < 5.5 + this.deckLen + 12;
      y = onDeck || onJetty ? y0 - 0.15 : -Infinity;
      if (y <= maxY && y > best) best = y;
    }
    if (!this.fallen.has(0) && Math.abs(u - 2) < 2.5 && w < -7 && w > -14.5) {
      y = this.backY + (y0 - this.backY) * ((w + 14.5) / 7.5);
      if (y <= maxY && y > best) best = y;
    }
    return best;
  }

  update(dt: number): void {
    if (this.hidden) return;
    this.panes?.update();
    this.podset?.update(dt);
  }

  /** Bodies through the glass shatter it (the drive-through); fast bodies brush the deck lamps off. */
  touch(p: THREE.Vector3, speed: number): void {
    if (this.hidden || !this.panes || speed < 2.5) return;
    const dx = p.x - this.lx;
    const dz = p.z - this.lz;
    if (dx * dx + dz * dz > 30 * 30) return;
    const P = this.panes;
    for (let i = 0; i < P.n; i++) {
      if (!P.isAlive(i)) continue;
      P.centre(i, _v);
      const d2 = (p.x - _v.x) ** 2 + (p.y + 0.6 - _v.y) ** 2 + (p.z - _v.z) ** 2;
      if (d2 < 2.4 * 2.4) {
        // the glass goes the way you went
        _w.copy(p).addScaledVector(_v.sub(p).normalize(), -2);
        P.shatter(i, _w);
      }
    }
    if (speed > 6) this.podset?.popNear(p.x, p.y + 0.8, p.z, 1.8);
  }

  ray(o: THREE.Vector3, d: THREE.Vector3): void {
    if (this.hidden) return;
    this.podset?.ray(o, d, 420, 0.45);
  }

  /** Command: every pane bursts (outward from the living room), the lamps pop. */
  shatterAll(): number {
    const P = this.panes;
    if (!P) return 0;
    const c = this.P(0, this.y0 + 2, 0, new THREE.Vector3());
    let n = 0;
    for (let i = 0; i < P.n; i++) if (P.shatter(i, c, i % 2 === 0)) n++;
    this.podset?.blast(c.x, c.y, c.z, 60);
    return n;
  }

  /** Command: blow out the ground floor (the upper storey and roof drop onto it). */
  collapse(): boolean {
    const h = this.structure;
    if (!h || !h.alive(1)) return false;
    h.breakSegment(1);
    return true;
  }

  /** A LOCAL point of the lodge for commands (the living room centre). */
  centre(out: THREE.Vector3): THREE.Vector3 {
    return this.P(0, this.y0 + 1.5, 0, out);
  }

  shift(dx: number, dz: number): void {
    this.lx -= dx;
    this.lz -= dz;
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
    for (const c of this.cols) c.setEnabled(!on);
  }

  info(): string {
    return `🏡 ${this.name} ${this.site.key} on ${this.site.lake.key ? 'its lake' : 'a lake'}: glass ${this.panes?.live ?? 0}/${this.panes?.n ?? 0} panes, ${this.fallen.size ? `${this.fallen.size} parts down` : 'standing'}, lamps ${this.podset?.live ?? 0}/6`;
  }

  /** The drive-through: a car on the ground 40 m behind the back ramp, facing it (ABSOLUTE). */
  view(): { x: number; z: number; heading: number; agl: number } {
    return lodgeApproach(this.site);
  }

  dispose(): void {
    this.offDeck?.();
    this.offDeck = null;
    this.structure?.unregister();
    this.structure = null;
    this.glass?.unregister();
    this.glass = null;
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.batch?.dispose();
    this.batch = null;
    this.panes?.dispose();
    this.panes = null;
    this.podset?.dispose();
    this.podset = null;
  }
}

/** Where a car starts the drive-through: 45 m behind the back ramp, facing the lake (ABSOLUTE, from the pure site). */
export function lodgeApproach(site: LodgeSite): { x: number; z: number; heading: number; agl: number } {
  const c = Math.cos(site.yaw);
  const s = Math.sin(site.yaw);
  const u = 2;
  const w = -52;
  const x = site.x + u * c + w * s;
  const z = site.z - u * s + w * c;
  // facing +w (the lake): forward = (sin yaw, cos yaw) → heading (0 = north = −Z)
  const heading = ((Math.atan2(s, -c) * 180) / Math.PI + 360) % 360;
  return { x, z, heading, agl: 0.6 };
}
