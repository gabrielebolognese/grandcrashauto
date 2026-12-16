import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../../core/Physics';
import { len2 } from '../../../core/math';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import type { GameContext } from '../../../game/contracts';
import { registerDeck } from '../../../terrain/decks';
import { GLOW, VIOLET } from '../../../terrain/gen/violet';
import type { WalkwaySite } from '../../../terrain/gen/violetSites';
import type { DestructibleHandle } from '../../damage/types';
import type { StructureHandle } from '../../collapse/types';
import type { Pods } from '../pods';
import { Batch, glowOf, Kit, poseM, violetMaterials } from './kit';
import { PodSet } from './podset';
import { bridgeInstanceCount, RopeBridge } from './rope';
import type { VStructure } from './types';

/**
 * B14-b · TREE-TOP WALKWAY in a Lantern Grove: a hub lantern tree (deck 22 m up, a crow's nest above it, a canopy of
 * glowing crowns) and up to 5 ring trees (decks 11–24 m), joined by verlet ROPE BRIDGES (ring neighbours + 3 spokes to
 * the hub: rope.ts). A spiral plank RAMP winds up the first ring tree: drive a car up it and across the sagging
 * bridges, or walk them (the walker stands on every deck: src/terrain/decks.ts). Shoot a rope and that side lets go;
 * blast a bridge and its planks blow out, both ropes gone and the halves swing down against the trunks. Lantern pods
 * hang along the handrails and under the decks: they pop like the grove's bloom pods and chain into the lantern trees.
 * Draws: 1 BatchedMesh (trees, decks, ramp) + 1 InstancedMesh (every plank / rope / post) + 1 pod InstancedMesh.
 * B06-rope: every tree is a D03 COLUMN (stump · 2 trunk pieces · deck + crown): a rocket / bomb at a trunk fells it
 * away from the hit, its deck and crown topple with it and the rope bridges tied to it let go of that end (they swing
 * down and hang from the other tree; the walker / car on that deck falls).
 */

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _hit = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _one = new THREE.Vector3(1, 1, 1);
/** B06-rope: D03 trunk segments per walkway tree (+ the crown = the deck and above) and batch pieces per tree. */
const TRUNK_SEGS = 3;
const TREE_PARTS = TRUNK_SEGS + 1;
const _box = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };

const WOOD = 0xc8a06a;
const WOOD_D = 0x9a7448;
const BARK = VIOLET.trunk;
const SILVER = VIOLET.trunkSilver;
const RAIL = 0x3a2a5a;

interface Tree {
  /** LOCAL base (ground) and deck top. */
  x: number;
  gy: number;
  z: number;
  deck: number;
  r: number;
  trunk: number;
  hub: boolean;
  ramp: boolean;
  /** Bearings (rad, atan2(dx, dz)) of its bridges (railing gaps). */
  gaps: number[];
  handle: DestructibleHandle | null;
  firstPod: number;
  pods: number;
  /** B06-rope: D03 column (3 trunk pieces, deck + crown), its colliders per segment, standing. */
  column: StructureHandle | null;
  segCols: number[][];
  colObjs: RAPIER_T.Collider[];
  standing: boolean;
}

interface Span {
  bridge: RopeBridge;
  a: number;
  b: number;
  /** Pod indices along the handrails: node index + rope side per pod. */
  pod0: number;
  podNodes: number[];
  podSides: number[];
}

/** Ramp: helix around a tree (centre-line radius, angles, start / end heights, LOCAL). */
interface Ramp {
  tree: number;
  R: number;
  w: number;
  phi0: number;
  phi1: number;
  y0: number;
  y1: number;
  cx: number;
  cz: number;
}

const BRIDGE_W = 3.0;
const RAMP_W = 3.8;
const RAMP_TURNS = 1.25;

export class Walkway implements VStructure {
  readonly kind = 'walkway' as const;
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  private trees: Tree[] = [];
  private spans: Span[] = [];
  private ramp: Ramp | null = null;
  private batch: Batch | null = null;
  private planks: THREE.InstancedMesh | null = null;
  private podset: PodSet | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private offDeck: (() => void) | null = null;
  private hidden = false;
  private windT = 0;
  stats = { cuts: 0, pops: 0, felled: 0 };

  constructor(
    private ctx: GameContext,
    readonly site: WalkwaySite,
    private pods: Pods,
  ) {
    this.key = `walkway.${site.key}`;
    this.name = 'Lantern Walk';
    this.ax = site.x;
    this.az = site.z;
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
    const S = this.site;
    // ── trees: LOCAL bases, decks levelled around the hub's (gentle bridges) ──
    for (const t of S.trees) {
      const x = t.x - o.x;
      const z = t.z - o.z;
      const gy = this.ground(x, z);
      this.trees.push({ x, gy, z, deck: gy + t.h, r: t.r, trunk: t.hub ? 1.7 : t.ramp ? 1.35 : 1.1, hub: t.hub, ramp: t.ramp, gaps: [], handle: null, firstPod: 0, pods: 0, column: null, segCols: [[], [], [], []], colObjs: [], standing: true });
    }
    const hub = this.trees[0];
    hub.deck = hub.gy + 22;
    for (let i = 1; i < this.trees.length; i++) {
      const t = this.trees[i];
      const want = hub.deck - 2.5 - 3 * (((i * 7919) % 11) / 11);
      t.deck = t.ramp ? Math.min(Math.max(want, t.gy + 12), t.gy + 17) : Math.min(Math.max(want, t.gy + 11), t.gy + 24);
    }
    for (let k = 0; k + 1 < S.bridges.length; k += 2) {
      const a = this.trees[S.bridges[k]];
      const b = this.trees[S.bridges[k + 1]];
      a.gaps.push(Math.atan2(b.x - a.x, b.z - a.z));
      b.gaps.push(Math.atan2(a.x - b.x, a.z - b.z));
    }
    const rampTree = this.trees.findIndex((t) => t.ramp);
    if (rampTree > 0) this.planRamp(rampTree);
    yield;
    // ── geometry: one BatchedMesh geometry per tree (+ the ramp) ──
    const anchor = new THREE.Vector3(hub.x, hub.gy, hub.z);
    const geos: THREE.BufferGeometry[] = [];
    const kit = new Kit(S.ci * 7 + S.cj * 13);
    for (let i = 0; i < this.trees.length; i++) {
      // B06-rope: three pieces per tree (D03 segments): lower trunk, upper trunk, deck + crown
      for (let part = 0; part < TREE_PARTS; part++) {
        kit.reset();
        this.treeGeometry(kit, this.trees[i], i, part);
        geos.push(kit.geometry());
      }
      yield;
    }
    if (this.ramp) {
      kit.reset();
      this.rampGeometry(kit);
      geos.push(kit.geometry());
      yield;
    }
    this.batch = new Batch(ctx, 'violet.walkway', geos, geos.length, anchor);
    for (let i = 0; i < geos.length; i++) this.batch.add(i, _m.identity());
    yield;
    // ── colliders: trunks, decks, the crow's nest, the ramp ──
    this.buildColliders();
    yield;
    // ── B06-rope: every tree a D03 column (its bridges let go when it falls) ──
    for (let i = 0; i < this.trees.length; i++) this.registerTree(i);
    yield;
    // ── bridges ──
    let inst = 0;
    const N: number[] = [];
    for (let k = 0; k + 1 < S.bridges.length; k += 2) {
      const a = this.trees[S.bridges[k]];
      const b = this.trees[S.bridges[k + 1]];
      const span = len2(b.x - a.x, b.z - a.z) - a.r - b.r;
      const n = Math.max(12, Math.min(22, Math.round(span / 2.1)));
      N.push(n);
      inst += bridgeInstanceCount(n);
    }
    const M = violetMaterials(ctx);
    const planks = new THREE.InstancedMesh(M.unitBox, M.glow, Math.max(1, inst));
    planks.name = 'violet.walkway.planks';
    planks.frustumCulled = false;
    planks.castShadow = ctx.quality.current.shadows;
    planks.receiveShadow = true;
    planks.userData.owner = 'violet';
    planks.position.copy(anchor);
    ctx.engine.scene.add(planks);
    this.planks = planks;
    // pods: 4 per bridge + per tree (hub 10, ring 5)
    let podN = 0;
    for (const t of this.trees) podN += t.hub ? 10 : 5;
    podN += 4 * N.length;
    this.podset = new PodSet(ctx, this.pods, podN, anchor, 'violet.walkway.pods');
    let pi = 0;
    for (const t of this.trees) {
      t.firstPod = pi;
      t.pods = t.hub ? 10 : 5;
      for (let k = 0; k < t.pods; k++) {
        // under the deck rim, between the railing posts (and a ring around the hub's crow's nest)
        const a = (k / t.pods) * Math.PI * 2 + 0.3;
        const rr = t.hub && k >= 6 ? 3.2 : t.r - 0.4;
        const y = t.hub && k >= 6 ? t.deck + 5.2 : t.deck - 0.9;
        this.podset.setPos(pi++, t.x + Math.sin(a) * rr, y, t.z + Math.cos(a) * rr, 0.34);
      }
    }
    let i0 = 0;
    for (let k = 0, bi = 0; k + 1 < S.bridges.length; k += 2, bi++) {
      const a = this.trees[S.bridges[k]];
      const b = this.trees[S.bridges[k + 1]];
      _d.set(b.x - a.x, 0, b.z - a.z).normalize();
      _c.set(-_d.z, 0, _d.x); // side
      const A = _a.set(a.x + _d.x * (a.r - 0.25), a.deck, a.z + _d.z * (a.r - 0.25));
      const B = _b.set(b.x - _d.x * (b.r - 0.25), b.deck, b.z - _d.z * (b.r - 0.25));
      const hw = BRIDGE_W / 2;
      const br = new RopeBridge(ctx, {
        aL: A.clone().addScaledVector(_c, -hw),
        aR: A.clone().addScaledVector(_c, hw),
        bL: B.clone().addScaledVector(_c, -hw),
        bR: B.clone().addScaledVector(_c, hw),
        segments: N[bi],
        slack: 1.022,
        ropeHp: 60,
        plankBlast: 0.7,
      });
      const handles = br.buildColliders();
      br.bindMesh(planks, i0);
      i0 += bridgeInstanceCount(N[bi]);
      br.onCut = (x, y, z) => this.onCut(x, y, z);
      const span: Span = { bridge: br, a: S.bridges[k], b: S.bridges[k + 1], pod0: pi, podNodes: [], podSides: [] };
      for (let q = 1; q <= 4; q++) {
        span.podNodes.push(Math.round((br.N * q) / 5));
        span.podSides.push(q % 2);
        pi++;
      }
      this.spans.push(span);
      // D01: shoot / blast the bridge (the ropes are what you cut)
      const mid = _v.addVectors(A, B).multiplyScalar(0.5);
      const sag = br.sagEstimate();
      mid.y -= sag * 0.5;
      const L = A.distanceTo(B);
      br.dmgHandle =
        ctx.damage?.register({
          kind: 'structure',
          material: 'wood',
          center: mid,
          half: new THREE.Vector3(hw + 0.8, sag * 0.5 + 2.2, L * 0.5 + 0.5),
          yaw: Math.atan2(_d.x, _d.z),
          hp: Infinity,
          colliders: handles,
          noTarget: true,
          onHit: (_h, hit) => {
            // lantern pops chain through the pods, they never cut the ropes (blasts, bullets and crashes do)
            if (hit.input.source !== 'violet.pod') br.hit(hit);
            const p = hit.input.position;
            const r = hit.input.radius ?? 0;
            if (hit.input.kind === 'bullet' || r < 1.5) this.podset?.popNear(p.x, p.y, p.z, 1.4);
            else this.podset?.blast(p.x, p.y, p.z, r + 1);
          },
        }) ?? null;
      yield;
    }
    planks.count = inst;
    this.placeBridgePods();
    // D01 per tree: blasts / bullets pop its pods
    for (const t of this.trees) {
      _v.set(t.x, t.deck, t.z);
      t.handle =
        ctx.damage?.register({
          kind: 'structure',
          material: 'wood',
          center: _v,
          radius: t.r + 4,
          hp: Infinity,
          noTarget: true,
          onHit: (_h, hit) => {
            const p = hit.input.position;
            const r = hit.input.radius ?? 0;
            if (hit.input.kind === 'bullet' || r < 1.5) this.podset?.popNear(p.x, p.y, p.z, 1.6);
            else this.podset?.blast(p.x, p.y, p.z, r + 1.5);
          },
        }) ?? null;
    }
    this.offDeck = registerDeck((x, z, maxY) => this.deckAt(x, z, maxY));
    this.applyHidden();
    return true;
  }

  // ─────────────────────────────── geometry ───────────────────────────────

  /** D03 trunk segment k of a tree spans [segY(t, k), segY(t, k + 1)] (equal heights from 1 m under the ground to the deck). */
  private segY(t: Tree, k: number): number {
    const base = t.gy - 1;
    return base + ((t.deck - 0.3 - base) * k) / TRUNK_SEGS;
  }

  /**
   * A lantern tree with its deck, railing, braces, crown and (hub) crow's nest. LOCAL coordinates. `part` (B06-rope,
   * the D03 segments): 0 = the stump with its flare and roots, 1 / 2 = the trunk up to the deck, 3 = the deck and
   * everything on / above it.
   */
  private treeGeometry(k: Kit, t: Tree, idx: number, part: number): void {
    const top = t.deck + (t.hub ? 14 : 9);
    // trunk: indigo with silver bands, flared base, buttress roots
    if (part < TRUNK_SEGS) {
      const y0 = part === 0 ? t.gy - 1.5 : this.segY(t, part);
      const y1 = part === TRUNK_SEGS - 1 ? t.deck - 0.4 : this.segY(t, part + 1);
      const r0 = t.trunk * (1 - 0.15 * ((y0 - t.gy) / Math.max(1, t.deck - t.gy)));
      const r1 = t.trunk * (1 - 0.15 * ((y1 - t.gy) / Math.max(1, t.deck - t.gy)));
      if (part === 0) {
        k.tube(t.x, y0, t.z, t.x, t.gy + 3, t.z, t.trunk * 1.45, t.trunk, 9, BARK, 0, false, 0.12);
        if (y1 > t.gy + 3) k.tube(t.x, t.gy + 3, t.z, t.x, y1, t.z, t.trunk, r1, 9, BARK, 0, false, 0.08);
        for (let r = 0; r < 5; r++) {
          const a = r * 1.2566 + idx;
          k.tube(t.x + Math.sin(a) * t.trunk * 2.6, t.gy - 0.6, t.z + Math.cos(a) * t.trunk * 2.6, t.x + Math.sin(a) * t.trunk * 0.6, t.gy + 3.2, t.z + Math.cos(a) * t.trunk * 0.6, t.trunk * 0.32, t.trunk * 0.5, 5, BARK, 0, true, 0.15);
        }
      } else k.tube(t.x, y0, t.z, t.x, y1, t.z, r0, r1, 9, BARK, 0, false, 0.08);
      for (let b = 0; b < 3; b++) {
        const y = t.gy + 5 + b * ((t.deck - t.gy - 6) / 3);
        if (y < y0 || y >= y1) continue;
        k.tube(t.x, y, t.z, t.x, y + 0.6, t.z, t.trunk * 0.9 + 0.06, t.trunk * 0.9 + 0.06, 9, SILVER, 0, false);
        // a glowing cyan band under each silver one (the trunk breathes at night)
        k.tube(t.x, y - 0.25, t.z, t.x, y - 0.05, t.z, t.trunk * 0.9 + 0.08, t.trunk * 0.9 + 0.08, 9, VIOLET.glowCyan, glowOf(GLOW.cyan, 0.8), false);
      }
      return;
    }
    k.tube(t.x, t.deck + 0.2, t.z, t.x, top, t.z, t.trunk * 0.8, t.trunk * 0.35, 8, BARK, 0, true, 0.08);
    // deck: planked polygon, darker rim beam, braces from the trunk
    const n = t.r > 6 ? 14 : 10;
    k.disc(t.x, t.deck - 0.22, t.z, t.r, 0.44, n, WOOD);
    k.tube(t.x, t.deck - 0.5, t.z, t.x, t.deck - 0.05, t.z, t.r + 0.12, t.r + 0.12, n, WOOD_D, 0, false);
    for (let b = 0; b < 6; b++) {
      const a = (b / 6) * Math.PI * 2 + 0.2;
      k.beam(t.x + Math.sin(a) * t.trunk * 0.8, t.deck - 4.5, t.z + Math.cos(a) * t.trunk * 0.8, t.x + Math.sin(a) * (t.r - 0.5), t.deck - 0.45, t.z + Math.cos(a) * (t.r - 0.5), 0.28, 0.28, WOOD_D);
    }
    // railing: posts + rails, open toward the bridges and the ramp
    const posts = Math.round((t.r * Math.PI * 2) / 2.2);
    const open = (a: number) => {
      for (const g of t.gaps) {
        let d = Math.abs(a - g) % (Math.PI * 2);
        if (d > Math.PI) d = Math.PI * 2 - d;
        if (d < 2.1 / t.r) return true;
      }
      return t.ramp && this.rampGap(a);
    };
    for (let p = 0; p < posts; p++) {
      const a = (p / posts) * Math.PI * 2;
      const a2 = ((p + 1) / posts) * Math.PI * 2;
      const x0 = t.x + Math.sin(a) * (t.r - 0.15), z0 = t.z + Math.cos(a) * (t.r - 0.15);
      const x1 = t.x + Math.sin(a2) * (t.r - 0.15), z1 = t.z + Math.cos(a2) * (t.r - 0.15);
      if (!open(a)) k.beam(x0, t.deck, z0, x0, t.deck + 1.15, z0, 0.14, 0.14, RAIL);
      if (!open(a) && !open(a2) && !open((a + a2) / 2)) {
        k.beam(x0, t.deck + 1.1, z0, x1, t.deck + 1.1, z1, 0.1, 0.12, RAIL);
        k.beam(x0, t.deck + 0.55, z0, x1, t.deck + 0.55, z1, 0.06, 0.06, WOOD_D);
      }
    }
    // crown: violet leaf clusters (glow at night) above the deck
    const cr = t.hub ? 7.5 : 4.8;
    const leaves = [VIOLET.leaf, VIOLET.orchid, VIOLET.deep];
    const blobs = t.hub ? 7 : 4;
    for (let b = 0; b < blobs; b++) {
      const a = b * 2.39996 + idx;
      const rr = cr * (b === 0 ? 0 : 0.75);
      const y = top - 1.5 - (b % 3) * 1.6;
      k.tube(t.x, y - 3, t.z, t.x + Math.sin(a) * rr, y, t.z + Math.cos(a) * rr, 0.35, 0.18, 4, BARK, 0, false);
      k.blob(t.x + Math.sin(a) * rr, y + 0.8, t.z + Math.cos(a) * rr, cr * 0.55, cr * 0.4, cr * 0.55, leaves[b % 3], glowOf(GLOW.leaf, 0.8), 1, 0.25);
    }
    if (t.hub) {
      // the crow's nest: a small deck 6 m up with a ladder, and a lantern canopy
      const y2 = t.deck + 6;
      k.disc(t.x, y2 - 0.18, t.z, 3.6, 0.36, 10, WOOD);
      for (let p = 0; p < 10; p++) {
        const a = (p / 10) * Math.PI * 2;
        const a2 = ((p + 1) / 10) * Math.PI * 2;
        k.beam(t.x + Math.sin(a) * 3.45, y2, t.z + Math.cos(a) * 3.45, t.x + Math.sin(a) * 3.45, y2 + 1.1, t.z + Math.cos(a) * 3.45, 0.12, 0.12, RAIL);
        k.beam(t.x + Math.sin(a) * 3.45, y2 + 1.05, t.z + Math.cos(a) * 3.45, t.x + Math.sin(a2) * 3.45, y2 + 1.05, t.z + Math.cos(a2) * 3.45, 0.09, 0.1, RAIL);
      }
      const lx = t.x + t.trunk + 0.5;
      k.beam(lx, t.deck, t.z - 0.35, lx, y2, t.z - 0.35, 0.08, 0.08, WOOD_D);
      k.beam(lx, t.deck, t.z + 0.35, lx, y2, t.z + 0.35, 0.08, 0.08, WOOD_D);
      for (let r = 1; r < 12; r++) k.beam(lx, t.deck + r * 0.5, t.z - 0.35, lx, t.deck + r * 0.5, t.z + 0.35, 0.06, 0.06, WOOD_D);
      // glowing gold lanterns on the deck corners
      for (let p = 0; p < 4; p++) {
        const a = (p / 4) * Math.PI * 2 + Math.PI / 4;
        const x = t.x + Math.sin(a) * (t.r - 0.6), z = t.z + Math.cos(a) * (t.r - 0.6);
        k.beam(x, t.deck, z, x, t.deck + 1.8, z, 0.12, 0.12, RAIL);
        k.blob(x, t.deck + 2.05, z, 0.32, 0.4, 0.32, VIOLET.glowGold, glowOf(GLOW.gold, 1), 0, 0.1);
      }
    }
  }

  /** Is a bearing (rad, atan2(dx, dz)) where the ramp arrives on the ramp tree's deck? */
  private rampGap(a: number): boolean {
    const R = this.ramp;
    if (!R) return false;
    // the ramp's top end bearing
    const end = Math.atan2(Math.cos(R.phi1), Math.sin(R.phi1));
    let d = Math.abs(a - end) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return d < 0.5;
  }

  /** The ramp's helix around tree `ti`: 1.25 turns from the ground (outside, away from the hub) up to its deck. */
  private planRamp(ti: number): void {
    const t = this.trees[ti];
    const R = t.r + 1.4;
    const hub = this.trees[0];
    const away = Math.atan2(t.z - hub.z, t.x - hub.x);
    const phi1 = away + Math.PI * 0.5;
    const phi0 = phi1 - RAMP_TURNS * Math.PI * 2;
    const y0 = this.ground(t.x + Math.cos(phi0) * R, t.z + Math.sin(phi0) * R) + 0.05;
    this.ramp = { tree: ti, R, w: RAMP_W, phi0, phi1, y0, y1: t.deck, cx: t.x, cz: t.z };
  }

  /** The spiral ramp: plank segments on a helix, outer posts + rail, poles to the ground under its single turn. */
  private rampGeometry(k: Kit): void {
    const Rp = this.ramp!;
    const t = this.trees[Rp.tree];
    const R = Rp.R;
    const phi0 = Rp.phi0;
    const phi1 = Rp.phi1;
    const K = 30;
    for (let s = 0; s < K; s++) {
      const p0 = this.rampPoint(s / K, _a);
      const p1 = this.rampPoint((s + 1) / K, _b);
      k.beam(p0.x, p0.y - 0.18, p0.z, p1.x, p1.y - 0.18, p1.z, RAMP_W, 0.36, s % 2 ? WOOD : WOOD_D);
      // outer edge post + rail
      const phi = phi0 + (phi1 - phi0) * (s / K);
      const ox = t.x + Math.cos(phi) * (R + RAMP_W / 2 - 0.15);
      const oz = t.z + Math.sin(phi) * (R + RAMP_W / 2 - 0.15);
      const phi2 = phi0 + (phi1 - phi0) * ((s + 1) / K);
      const ox2 = t.x + Math.cos(phi2) * (R + RAMP_W / 2 - 0.15);
      const oz2 = t.z + Math.sin(phi2) * (R + RAMP_W / 2 - 0.15);
      k.beam(ox, p0.y, oz, ox, p0.y + 1.1, oz, 0.13, 0.13, RAIL);
      k.beam(ox, p0.y + 1.05, oz, ox2, p1.y + 1.05, oz2, 0.09, 0.1, RAIL);
      // poles only where no lower turn of the helix lies underneath (u < 1 − 1 / turns)
      if (s % 3 === 1 && s / K < 1 - 1 / RAMP_TURNS && p0.y - this.ground(ox, oz) > 2.5) {
        const gy = this.ground(ox, oz);
        k.beam(ox, gy - 0.5, oz, ox, p0.y - 0.35, oz, 0.3, 0.3, BARK);
      }
      // a gold lamp every 5 segments
      if (s % 5 === 2) k.blob(ox, p0.y + 1.35, oz, 0.22, 0.28, 0.22, VIOLET.glowGold, glowOf(GLOW.gold, 1), 0, 0.1);
    }
  }

  /** Point on the ramp's centre line at u ∈ [0, 1] (LOCAL) → out. */
  private rampPoint(u: number, out: THREE.Vector3): THREE.Vector3 {
    const R = this.ramp!;
    const phi = R.phi0 + (R.phi1 - R.phi0) * u;
    return out.set(R.cx + Math.cos(phi) * R.R, R.y0 + (R.y1 - R.y0) * u, R.cz + Math.sin(phi) * R.R);
  }

  private buildColliders(): void {
    const w = this.ctx.physics.world;
    const add = (desc: RAPIER_T.ColliderDesc, x: number, y: number, z: number, q?: THREE.Quaternion) => {
      desc.setTranslation(x, y, z).setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
      if (q) desc.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      const c = w.createCollider(desc);
      this.ctx.physics.tag(c, { kind: 'building', material: 'wood' });
      this.cols.push(c);
      return c;
    };
    for (const t of this.trees) {
      const top = t.deck + (t.hub ? 14 : 9);
      // B06-rope: one set per D03 segment (trunk pieces · deck, nest and the trunk above it = the crown)
      const seg = (s: number, c: RAPIER_T.Collider) => {
        t.segCols[s].push(c.handle);
        t.colObjs.push(c);
      };
      for (let s = 0; s < TRUNK_SEGS; s++) {
        const y0 = this.segY(t, s);
        const hh = (this.segY(t, s + 1) - y0) / 2;
        seg(s, add(RAPIER.ColliderDesc.cylinder(hh, t.trunk * (s ? 0.9 : 1)), t.x, y0 + hh, t.z));
      }
      seg(TRUNK_SEGS, add(RAPIER.ColliderDesc.cylinder(0.22, t.r), t.x, t.deck - 0.22, t.z));
      const h2 = (top - t.deck) / 2;
      seg(TRUNK_SEGS, add(RAPIER.ColliderDesc.cylinder(h2, t.trunk * 0.6), t.x, t.deck + h2, t.z));
      if (t.hub) seg(TRUNK_SEGS, add(RAPIER.ColliderDesc.cylinder(0.18, 3.6), t.x, t.deck + 6 - 0.18, t.z));
    }
    if (this.ramp) {
      const K = 30;
      for (let s = 0; s < K; s++) {
        const p0 = this.rampPoint(s / K, _a);
        const p1 = this.rampPoint((s + 1) / K, _b);
        _d.subVectors(p1, p0);
        const L = _d.length();
        _d.normalize();
        _c.crossVectors(UP, _d).normalize();
        _v.crossVectors(_d, _c).normalize();
        _m.makeBasis(_c, _v, _d);
        _q.setFromRotationMatrix(_m);
        add(RAPIER.ColliderDesc.cuboid(RAMP_W / 2, 0.18, L / 2 + 0.06), (p0.x + p1.x) / 2 - _v.x * 0.18, (p0.y + p1.y) / 2 - _v.y * 0.18, (p0.z + p1.z) / 2 - _v.z * 0.18, _q);
      }
    }
  }

  // ─────────────────────────────── B06-rope · trees as D03 columns ───────────────────────────────

  /**
   * Tree i as a D03 column: segments 0–2 = the trunk (0 = the stump), 3 (the crown) = the deck and everything above it
   * (batch pieces 4i … 4i + 3 ride the segment frames). A hit that breaks a trunk piece fells the rest away from it.
   */
  private registerTree(i: number): void {
    const C = this.ctx.collapse;
    const t = this.trees[i];
    const batch = this.batch;
    if (!C || !batch) return;
    const base = new THREE.Vector3(t.x, t.gy - 1, t.z);
    const H = t.deck - 0.3 - (t.gy - 1);
    const slot0 = i * TREE_PARTS;
    const crownR = Math.min(3.2, t.r * 0.5);
    try {
      const h = C.column({
        base,
        height: H,
        radius: t.trunk,
        topRadius: t.trunk * 0.85,
        segments: TRUNK_SEGS,
        crown: { radius: crownR, mass: t.hub ? 14000 : 8000 },
        write: (s, m) => batch.write(slot0 + s, m),
        material: 'wood',
        massPerM: Math.PI * t.trunk * t.trunk * 650,
        hp: 320,
        name: `lantern walk ${this.site.key}/${i}`,
        kind: 'tree',
        colliders: t.segCols,
        mode: 'auto',
        color: BARK,
        onFall: () => this.treeFalls(i),
        onRestore: () => {
          t.standing = true;
        },
      });
      t.column = h;
      const count = h.count ?? TREE_PARTS;
      for (let s = 0; s < count && s < TREE_PARTS; s++) {
        if (!h.segment?.(s, _box)) continue;
        _m.compose(_box.center, _box.quat, _one);
        batch.bindSegment(slot0 + s, _m, [slot0 + s]);
      }
    } catch {
      t.column = null; // D03 off / failed: the tree stays a static trunk
    }
  }

  /** A walkway tree starts to fall: its bridges let go of it, its lanterns go off. */
  private treeFalls(i: number): void {
    const t = this.trees[i];
    if (!t.standing) return;
    t.standing = false;
    this.stats.felled++;
    for (const s of this.spans) {
      if (s.a === i) s.bridge.release(0);
      if (s.b === i) s.bridge.release(1);
    }
    for (let k = 0; k < t.pods; k++) this.podset?.queue(t.firstPod + k, 0.15 + k * 0.12);
    _v.set(t.x, t.deck, t.z);
    this.ctx.fx.dust(_v, 1.2, 0xd8c8f0);
  }

  /** Command: fell tree i (default: a ring tree with bridges, away from the hub). Returns its index or −1. */
  fellTree(i = -1): number {
    let idx = i;
    if (idx < 0) {
      for (let k = this.trees.length - 1; k >= 1; k--) {
        const t = this.trees[k];
        if (t.standing && t.column?.topple && this.spans.some((s) => s.a === k || s.b === k)) {
          idx = k;
          break;
        }
      }
    }
    const t = this.trees[idx];
    if (!t || !t.standing || !t.column?.topple) return -1;
    const hub = this.trees[0];
    let dx = t.x - hub.x;
    let dz = t.z - hub.z;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1) {
      dx = 1;
      dz = 0;
    } else {
      dx /= l;
      dz /= l;
    }
    t.column.topple(new THREE.Vector3(dx, 0, dz), { segment: 1 }); // the stump stays
    return idx;
  }

  // ─────────────────────────────── runtime ───────────────────────────────

  private placeBridgePods(): void {
    const P = this.podset;
    if (!P) return;
    for (const s of this.spans) {
      const br = s.bridge;
      for (let q = 0; q < s.podNodes.length; q++) {
        const i = s.podNodes[q];
        const k = s.podSides[q] * br.n + i;
        P.setPos(s.pod0 + q, br.px[k], br.py[k] + 0.62, br.pz[k], 0.3);
      }
    }
  }

  /** The walker / car on a deck, the ramp or a bridge (LOCAL): the highest top ≤ maxY, else −Infinity. */
  deckAt(x: number, z: number, maxY: number): number {
    if (this.hidden) return -Infinity;
    let best = -Infinity;
    for (const t of this.trees) {
      if (!t.standing) continue;
      const dx = x - t.x;
      const dz = z - t.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < t.r * t.r && t.deck <= maxY && t.deck > best) best = t.deck;
      if (t.hub && d2 < 3.6 * 3.6 && t.deck + 6 <= maxY && t.deck + 6 > best) best = t.deck + 6;
    }
    const R = this.ramp;
    if (R) {
      const dx = x - R.cx;
      const dz = z - R.cz;
      const rho = Math.sqrt(dx * dx + dz * dz);
      if (Math.abs(rho - R.R) < R.w / 2) {
        const phi = Math.atan2(dz, dx);
        const span = R.phi1 - R.phi0;
        // every turn of the helix over this bearing
        let p = R.phi0 + ((((phi - R.phi0) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2));
        for (; p <= R.phi1 + 1e-6; p += Math.PI * 2) {
          const y = R.y0 + ((R.y1 - R.y0) * (p - R.phi0)) / span;
          if (y <= maxY && y > best) best = y;
        }
      }
    }
    for (const s of this.spans) {
      const y = s.bridge.deckAt(x, z, maxY);
      if (y > best) best = y;
    }
    return best;
  }

  fixedUpdate(dt: number): void {
    if (this.hidden) return;
    const W = GLOBAL_UNIFORMS.uWind.value;
    for (const s of this.spans) s.bridge.step(dt, W.x, W.z);
  }

  update(dt: number): void {
    if (this.hidden) return;
    this.windT += dt;
    let moved = false;
    for (const s of this.spans) {
      if (!s.bridge.awake) continue;
      s.bridge.writeMatrices();
      moved = true;
    }
    if (moved && this.planks) this.planks.instanceMatrix.needsUpdate = true;
    if (moved) this.placeBridgePods();
    this.podset?.update(dt);
  }

  /** The player: their weight on the bridges, pods brushed off when passing through them. */
  touch(p: THREE.Vector3, speed: number, mass: number): void {
    if (this.hidden) return;
    for (const s of this.spans) {
      s.bridge.beginLoads();
      if (mass <= 0) continue;
      const y = s.bridge.deckAt(p.x, p.z, p.y + 0.4);
      if (y > -Infinity && p.y - y < 2.2) s.bridge.addLoad(p.x, p.z, mass);
    }
    // vehicles / bodies flying through the lanterns pop them (walking and running past doesn't)
    if (speed > 6) this.podset?.popNear(p.x, p.y + 0.8, p.z, 1.6 + Math.min(3, speed * 0.04));
  }

  ray(o: THREE.Vector3, d: THREE.Vector3): void {
    if (this.hidden) return;
    this.podset?.ray(o, d, 420, 0.5);
  }

  private onCut(x: number, y: number, z: number): void {
    this.stats.cuts++;
    const ctx = this.ctx;
    _hit.set(x, y, z);
    ctx.fx.sparks(_hit, UP, 0.6);
    ctx.fx.dust(_hit, 0.5, 0xd8c8f0);
    // the pods on the snapped side pop as the rope whips
    this.podset?.blast(x, y, z, 5);
  }

  /** Command: cut the bridge nearest to a LOCAL point (or the i-th). */
  cutNearest(p: THREE.Vector3, side: 'both' | 'left' | 'right' = 'both'): string | null {
    let best: Span | null = null;
    let bd = Infinity;
    for (const s of this.spans) {
      if (s.bridge.broken) continue;
      const d = s.bridge.nearest(p.x, p.y, p.z, _v);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best) return null;
    best.bridge.cutMiddle(side);
    return `${Math.round(bd)} m away`;
  }

  /** Command: the walkway pod nearest to a LOCAL point pops (any distance). */
  popPodNear(p: THREE.Vector3): boolean {
    return (this.podset?.popNear(p.x, p.y, p.z, 2000) ?? -1) >= 0;
  }

  /** Where the drive-in ramp starts (LOCAL) → out; false without a ramp. */
  rampStart(out: THREE.Vector3): { heading: number } | null {
    const R = this.ramp;
    if (!R) return null;
    this.rampPoint(0, out);
    // heading along the ramp (deg, 0 = north = −Z)
    const phi = R.phi0;
    const tx = -Math.sin(phi);
    const tz = Math.cos(phi);
    // back off 14 m along the tangent so a car drives straight in
    out.x -= tx * 14;
    out.z -= tz * 14;
    return { heading: ((Math.atan2(tx, -tz) * 180) / Math.PI + 360) % 360 };
  }

  /** A walker spot on the hub deck (LOCAL) → out. */
  hubDeck(out: THREE.Vector3): THREE.Vector3 {
    const h = this.trees[0];
    return out.set(h.x + h.r * 0.55, h.deck + 0.05, h.z);
  }

  shift(dx: number, dz: number): void {
    for (const t of this.trees) {
      t.x -= dx;
      t.z -= dz;
    }
    if (this.ramp) {
      this.ramp.cx -= dx;
      this.ramp.cz -= dz;
    }
    for (const s of this.spans) s.bridge.shift(dx, dz);
    this.podset?.shift(dx, dz);
  }

  restore(): void {
    for (const t of this.trees) t.standing = true;
    for (const s of this.spans) {
      s.bridge.reset();
      s.bridge.writeMatrices();
    }
    if (this.planks) this.planks.instanceMatrix.needsUpdate = true;
    this.podset?.restore();
    this.placeBridgePods();
  }

  private applyHidden(): void {
    this.batch?.setVisible(!this.hidden);
    if (this.planks) this.planks.visible = !this.hidden;
    this.podset?.setVisible(!this.hidden);
    for (const c of this.cols) c.setEnabled(!this.hidden);
    // a felled tree's colliders belong to D03 (off while fallen)
    if (!this.hidden) for (const t of this.trees) if (!t.standing) for (const c of t.colObjs) c.setEnabled(false);
    for (const s of this.spans) s.bridge.setActive(!this.hidden);
  }

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.applyHidden();
  }

  info(): string {
    const broken = this.spans.filter((s) => s.bridge.broken).length;
    const felled = this.trees.filter((t) => !t.standing).length;
    return `🌉 ${this.name} ${this.site.key}: ${this.trees.length} trees (${felled} felled), ${this.spans.length} rope bridges (${broken} broken), ${this.ramp ? 'spiral ramp' : 'no ramp'}, pods ${this.podset?.live ?? 0}/${this.podset?.count ?? 0}`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    const o = this.ctx.origin.offset;
    const R = this.ramp;
    if (R) {
      const p = this.rampStart(_v);
      if (p) return { x: _v.x + o.x, z: _v.z + o.z, heading: p.heading, agl: 1.5 };
    }
    return { x: this.ax + 60, z: this.az + 60, heading: 315, agl: 20 };
  }

  get bridges(): number {
    return this.spans.length;
  }

  get brokenBridges(): number {
    let n = 0;
    for (const s of this.spans) if (s.bridge.broken) n++;
    return n;
  }

  dispose(): void {
    this.offDeck?.();
    this.offDeck = null;
    for (const s of this.spans) s.bridge.dispose();
    this.spans.length = 0;
    for (const t of this.trees) {
      t.handle?.unregister();
      t.column?.unregister();
      t.column = null;
    }
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.batch?.dispose();
    this.batch = null;
    if (this.planks) {
      this.planks.removeFromParent();
      this.planks.dispose();
      this.planks = null;
    }
    this.podset?.dispose();
    this.podset = null;
  }
}

/**
 * Where a car should stand to drive up the spiral ramp (ABSOLUTE, from the pure site: no build needed): 14 m before the
 * ramp's foot, facing along it (heading deg, 0 = north). Same angles as `planRamp`. Null without a ramp tree.
 */
export function walkwayDriveIn(site: WalkwaySite): { x: number; z: number; heading: number } | null {
  const ti = site.trees.findIndex((t) => t.ramp);
  if (ti < 0) return null;
  const t = site.trees[ti];
  const hub = site.trees[0];
  const R = t.r + 1.4;
  const away = Math.atan2(t.z - hub.z, t.x - hub.x);
  const phi1 = away + Math.PI * 0.5;
  const phi0 = phi1 - RAMP_TURNS * Math.PI * 2;
  const tx = -Math.sin(phi0);
  const tz = Math.cos(phi0);
  const sx = t.x + Math.cos(phi0) * R;
  const sz = t.z + Math.sin(phi0) * R;
  return { x: sx - tx * 16, z: sz - tz * 16, heading: ((Math.atan2(tx, -tz) * 180) / Math.PI + 360) % 360 };
}

/** A spot on the hub deck (ABSOLUTE x/z) and the deck's nominal height above the hub's ground. */
export function walkwayHubSpot(site: WalkwaySite): { x: number; z: number; agl: number } {
  const hub = site.trees[0];
  return { x: hub.x + hub.r * 0.6, z: hub.z + 0.5, agl: 22 + 1.2 };
}

/** Pose of the walkway root (kept for builders that want a matrix). */
export function walkwayPose(out: THREE.Matrix4, x: number, y: number, z: number): THREE.Matrix4 {
  return poseM(out, x, y, z);
}
