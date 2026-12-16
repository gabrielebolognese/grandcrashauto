import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { deckGeo } from '../../terrain/titans/city';
import { limbPoint, RECIPE_ASPECT, trunkRadius, TRUNK_TOP, type TitanLayout, type TitanSite } from '../../terrain/titans/gen';
import { blobGeo, Geo, limbGeo, rootGeo, trunkGeo } from '../../terrain/titans/mesh';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import { TITANS } from './config';
import { CargoLift, type LiftHost } from './lift';
import { titanRoadJob } from '../../terrain/titans/road';
import { roadDistance, SpiralRoad, type RoadPath } from './spiralRoad';
import { crownCap, cutScar, FALL_N, landTilt, newScarPlan, planScar } from './scar';

/**
 * B16 · One titan at full detail (within ~3 km): ONE BatchedMesh (trunk + crown + ring decks, the roots, every limb
 * with its clusters and deck, the city's buildings from 6 shared recipes) = 1 draw call, fixed colliders (trunk
 * frustum hulls, root / limb capsules, deck slabs, buildings near the focus), ONE D01 destructible (part 0 = the
 * trunk base, parts 1..n = the limbs), and the destruction:
 *  - FELL: a groaning crack, then a rigid-rod topple about the trunk's edge (θ'' = (3g / 2L) sin θ, the start speed
 *    solved so the crown lands in ~30 s), the body turns kinematic (it sweeps through planes), buildings let go past
 *    15° and rain down, the crown slams into the forest (the host's landing show), then it lies there (fixed again)
 *    in the bed it ploughed (W06 trench + crown crater: scar.ts);
 *  - SNAP: a limb hinges down at its socket, tears free, tumbles and spears into the forest floor; its deck's
 *    buildings slide off; it may tear the limbs below it off too.
 * Frame: the mesh sits at the titan's base (LOCAL, top-level: core shifts it); every pose is relative to the base.
 */

export interface NearHost {
  readonly ctx: GameContext;
  readonly material: THREE.Material;
  readonly recipes: readonly THREE.BufferGeometry[];
  /** A heavy mass hits the ground (LOCAL point): dust, crush, trees, shake. size m, k 0..1 energy. */
  landShow(t: NearTitan | null, pos: THREE.Vector3, size: number, k: number): void;
  /** The whole trunk is down (LOCAL crown point). */
  trunkDown(t: NearTitan, crown: THREE.Vector3, along: THREE.Vector3, length: number): void;
  crackStart(t: NearTitan): void;
  limbSnapped(t: NearTitan, limb: number, pos: THREE.Vector3): void;
  /** A big hit in the canopy (LOCAL point, damage points). */
  canopyHit(t: NearTitan, pos: THREE.Vector3, amount: number): void;
  sfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void;
  dustAt(pos: THREE.Vector3, size: number, up: number): void;
}

const ST_STAND = 0;
const ST_CRACK = 1;
const ST_FALL = 2;
const ST_DOWN = 3;

/** A free piece (snapped limb or detached building): titan frame (relative to the base, world axes). */
interface Free {
  p: THREE.Vector3;
  q: THREE.Quaternion;
  v: THREE.Vector3;
  w: THREE.Vector3;
  /** Rest centre (the matrix is T(p)·R(q)·T(−c0)·rest). */
  c0: THREE.Vector3;
  size: number;
  landed: boolean;
  t: number;
}

interface Bld {
  id: number;
  /** Rest matrix (titan frame) and centre. */
  rest: THREE.Matrix4;
  c: THREE.Vector3;
  half: THREE.Vector3;
  yaw: number;
  /** -1 trunk, else the limb index it stands on. */
  on: number;
  free: Free | null;
  col: RAPIER.Collider | null;
  gone: boolean;
}

interface Limb {
  id: number;
  /** 0 attached, 1 hinge, 2 free, 3 landed. */
  st: number;
  phi: number;
  om: number;
  axis: THREE.Vector3;
  pivot: THREE.Vector3;
  free: Free | null;
  cols: RAPIER.Collider[];
  part: number;
  /** Tip / root points in rest (titan frame). */
  tip: THREE.Vector3;
  root: THREE.Vector3;
  strip: boolean;
  /** Pending snap (s; < 0 = none). */
  snapIn: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Color();
const _s = new THREE.Vector3();
const LP: [number, number, number] = [0, 0, 0];
const LP2: [number, number, number] = [0, 0, 0];
const WHITE = new THREE.Color(1, 1, 1);
const _pit = new THREE.Vector3();
/** fell(): fall-line samples (horizontal m from the pivot, ground − base, underside depth below the axis). */
const FALL_X = new Float64Array(FALL_N);
const FALL_G = new Float64Array(FALL_N);
const FALL_R = new Float64Array(FALL_N);

export class NearTitan {
  mesh: THREE.BatchedMesh | null = null;
  body: RAPIER.RigidBody | null = null;
  /** Fixed body for landed limbs / wreck colliders. */
  private wreck: RAPIER.RigidBody | null = null;
  handle: DestructibleHandle | null = null;
  ready = false;
  private trunkId = -1;
  private limbs: Limb[] = [];
  private blds: Bld[] = [];
  private bldCols = 0;
  private colT = 0;
  /** Fall state. */
  st = ST_STAND;
  dirX = 0;
  dirZ = 1;
  theta = 0;
  private omega = 0;
  private thetaLand = Math.PI / 2;
  private crackT = 0;
  private contacts = 0;
  private fallT = 0;
  private axis = new THREE.Vector3();
  private pivot = new THREE.Vector3();
  /** Rest → current trunk pose (titan frame). */
  readonly pose = new THREE.Matrix4();
  private poseQ = new THREE.Quaternion();
  private frame = 0;
  private detachAcc = 0;
  /** Seconds since the fall began (crack included) — dominoes time against it. */
  fellAge = 0;
  private colliderMode: 'fixed' | 'kinematic' = 'fixed';
  /** City titans: the spiral road up to the lowest deck and the cargo lift above it. */
  road: SpiralRoad | null = null;
  lift: CargoLift | null = null;
  private roadP: RoadPath | null = null;
  /** BatchedMesh instances of the lift: static, platform, cables (-1 = none). */
  private liftIds = [-1, -1, -1];
  private readonly liftHost: LiftHost = {
    landShow: (pos, size, k) => this.host.landShow(this, pos, size, k),
    sfx: (kind, pos, size) => this.host.sfx(kind, pos, size),
  };
  private stripDropped = false;
  private groanT = 0;
  /** W06 scars (scar.ts): the bed + crown crater planned at the fall, cut `scar.lead` s before the landing; limb pits. */
  private readonly scar = newScarPlan();
  private scarCut = true;
  private pits = 0;

  constructor(private host: NearHost, readonly site: TitanSite, readonly layout: TitanLayout, readonly baseY: number, readonly tint: THREE.Color, readonly leafTint: THREE.Color) {}

  /** LOCAL base position. */
  base(out: THREE.Vector3): THREE.Vector3 {
    const o = this.host.ctx.origin.offset;
    return out.set(this.site.ax - o.x, this.baseY, this.site.az - o.z);
  }

  get falling(): boolean {
    return this.st === ST_CRACK || this.st === ST_FALL;
  }

  get down(): boolean {
    return this.st === ST_DOWN;
  }

  get state(): string {
    return ['standing', 'cracking', 'falling', 'down'][this.st];
  }

  // ─────────────────────────────── build (sliced) ───────────────────────────────
  /** Generator: yields between heavy steps (the host runs it inside ctx.tasks). `fallen` / `snapped` restore state. */
  *build(fallen: { dirX: number; dirZ: number; theta: number } | null, snapped: ReadonlySet<number>): Generator<void, void, void> {
    const { ctx } = this.host;
    const s = this.site;
    const L = this.layout;
    const H = s.H;
    const seed = s.seed;
    // trunk + crown clusters + ring decks
    const gt = new Geo();
    trunkGeo(gt, H, s.R0, L.roots.map((r) => r.az), 48, 44, seed);
    yield;
    for (const b of L.blobs) if (b.limb < 0) blobGeo(gt, b, 4, 1, seed + Math.round(b.y));
    for (const d of L.decks) if (d.kind === 'ring' || d.kind === 'top') deckGeo(gt, d, trunkRadius(s.R0, H, d.y), 0);
    const geoTrunk = gt.toGeometry();
    yield;
    const gr = new Geo();
    for (const r of L.roots) rootGeo(gr, H, s.R0, r, 12, 14);
    const geoRoots = gr.toGeometry();
    yield;
    const geoLimbs: THREE.BufferGeometry[] = [];
    for (let i = 0; i < L.limbs.length; i++) {
      const g = new Geo();
      limbGeo(g, L.limbs[i], 14, 18, seed + i * 31);
      for (const b of L.blobs) if (b.limb === i) blobGeo(g, b, 4, 1, seed + i * 977 + Math.round(b.r));
      for (const d of L.decks) if (d.limb === i) deckGeo(g, d, 0, 0);
      geoLimbs.push(g.toGeometry());
      if (i % 3 === 2) yield;
    }
    // city titans: the spiral road's path (the colliders keep clear of it) and the cargo lift (its parts ride in the batch)
    let liftGeos: { fixed: THREE.BufferGeometry; platform: THREE.BufferGeometry; cables: THREE.BufferGeometry } | null = null;
    if (s.city) {
      try {
        // B16-b: sliced (≈150 terrain probes) and memoized per titan: the R01 spur source and the places read it too
        this.roadP = (yield* titanRoadJob(s, L, 24)).path;
      } catch {
        this.roadP = null;
      }
      if (this.roadP) {
        const P = this.roadP;
        const e = P.bridge0;
        this.lift = new CargoLift(ctx, this.host.material, this.liftHost, s, L, Math.atan2(P.px[e], P.pz[e]));
        liftGeos = this.lift.geometries();
      }
      yield;
    }
    // the BatchedMesh: unique parts + the shared building recipes (+ the lift)
    const recipes = this.host.recipes;
    let nv = 0;
    let ni = 0;
    const all = [geoTrunk, geoRoots, ...geoLimbs, ...recipes, ...(liftGeos ? [liftGeos.fixed, liftGeos.platform, liftGeos.cables] : [])];
    for (const g of all) {
      nv += g.getAttribute('position').count;
      ni += g.getIndex()!.count;
    }
    const maxInst = 2 + geoLimbs.length + L.buildings.length + 5;
    const mesh = new THREE.BatchedMesh(maxInst, nv, ni, this.host.material);
    mesh.name = `titans.near.${s.key}`;
    mesh.userData.owner = 'titans';
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.sortObjects = false;
    const gidTrunk = mesh.addGeometry(geoTrunk);
    const gidRoots = mesh.addGeometry(geoRoots);
    const gidLimbs = geoLimbs.map((g) => mesh.addGeometry(g));
    const gidRec = recipes.map((g) => mesh.addGeometry(g));
    // the unique geometries are copied into the batch: free them now
    geoTrunk.dispose();
    geoRoots.dispose();
    for (const g of geoLimbs) g.dispose();
    this.trunkId = mesh.addInstance(gidTrunk);
    mesh.setColorAt(this.trunkId, this.tint);
    const rootId = mesh.addInstance(gidRoots);
    mesh.setColorAt(rootId, this.tint);
    for (let i = 0; i < gidLimbs.length; i++) {
      const id = mesh.addInstance(gidLimbs[i]);
      mesh.setColorAt(id, this.tint);
      const l = L.limbs[i];
      limbPoint(l, 1, LP);
      const tip = new THREE.Vector3(LP[0], LP[1], LP[2]);
      limbPoint(l, 0.03, LP);
      this.limbs.push({
        id, st: 0, phi: 0, om: 0, axis: new THREE.Vector3(), pivot: new THREE.Vector3(), free: null, cols: [], part: i + 1,
        tip, root: new THREE.Vector3(LP[0], LP[1], LP[2]), strip: l.strip, snapIn: -1,
      });
    }
    // the lift: gangways + gantry (static), platform, cables
    if (liftGeos) {
      const gf = mesh.addGeometry(liftGeos.fixed);
      const gp = mesh.addGeometry(liftGeos.platform);
      const gc = mesh.addGeometry(liftGeos.cables);
      for (const g of [liftGeos.fixed, liftGeos.platform, liftGeos.cables]) g.dispose();
      this.liftIds[0] = mesh.addInstance(gf);
      this.liftIds[1] = mesh.addInstance(gp);
      this.liftIds[2] = mesh.addInstance(gc);
      for (const id of this.liftIds) mesh.setColorAt(id, WHITE);
    }
    // buildings
    for (const b of L.buildings) {
      const id = mesh.addInstance(gidRec[b.recipe]);
      _c.setHex(b.color);
      mesh.setColorAt(id, _c);
      const h = b.s * RECIPE_ASPECT[b.recipe];
      const rest = new THREE.Matrix4().compose(_v.set(b.x, b.y, b.z), _q.setFromAxisAngle(UP, b.yaw), _s.set(b.s, b.s, b.s));
      const deck = L.decks[b.deck];
      this.blds.push({
        id, rest, c: new THREE.Vector3(b.x, b.y + h / 2, b.z), half: new THREE.Vector3(b.s / 2, h / 2, b.s / 2), yaw: b.yaw,
        on: deck ? deck.limb : -1, free: null, col: null, gone: false,
      });
    }
    this.mesh = mesh;
    this.base(mesh.position);
    mesh.updateMatrix();
    ctx.engine.scene.add(mesh);
    yield;
    // physics: one body at the base (fixed; kinematic while falling) + a wreck body
    this.buildColliders();
    yield;
    // the road (chunks stream near the focus) and the lift's physics
    if (this.roadP) this.road = new SpiralRoad(ctx, this.host.material, this.roadP);
    this.lift?.build(this.base(_v3));
    // D01
    this.registerDamage();
    // restore persisted damage
    for (const i of snapped) this.hideLimb(i);
    if (fallen) this.setDown(fallen.dirX, fallen.dirZ, fallen.theta);
    this.writeAll();
    this.ready = true;
  }

  private buildColliders(): void {
    const { ctx } = this.host;
    const s = this.site;
    const H = s.H;
    const L = this.layout;
    const b0 = this.base(_v);
    const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(b0.x, b0.y, b0.z));
    this.body = body;
    this.wreck = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(b0.x, b0.y, b0.z));
    const grp = groups(G.WORLD, G.ALL);
    const add = (desc: RAPIER.ColliderDesc | null, b: RAPIER.RigidBody = body): RAPIER.Collider | null => {
      if (!desc) return null;
      desc.setCollisionGroups(grp).setFriction(0.9).setRestitution(0.05);
      const c = ctx.physics.world.createCollider(desc, b);
      ctx.physics.tag(c, { kind: 'building', material: 'wood' });
      return c;
    };
    // trunk: frustum hulls (denser at the flare)
    const ys = [-0.03, 0, 0.012, 0.03, 0.06, 0.12, 0.25, 0.42, 0.62, 0.8, TRUNK_TOP - 0.01].map((u) => u * H);
    for (let k = 0; k + 1 < ys.length; k++) {
      const y0 = ys[k], y1 = ys[k + 1];
      const r0 = trunkRadius(s.R0, H, y0) * (y0 < 0.03 * H ? 1.12 : 1);
      const r1 = trunkRadius(s.R0, H, y1) * (y1 < 0.03 * H ? 1.12 : 1);
      const pts = new Float32Array(12 * 2 * 3);
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        pts.set([Math.sin(a) * r0, y0, Math.cos(a) * r0], i * 3);
        pts.set([Math.sin(a) * r1, y1, Math.cos(a) * r1], 36 + i * 3);
      }
      add(R.ColliderDesc.convexHull(pts));
    }
    // roots: two capsules each
    for (const r of L.roots) {
      const dx = Math.sin(r.az), dz = Math.cos(r.az);
      const tr = trunkRadius(s.R0, H, r.ya);
      const mx = tr + 0.45 * (r.reach - tr);
      if (!this.crossesRoad(dx * tr, r.ya, dz * tr, dx * mx, r.ya * 0.88, dz * mx, r.r * 1.3)) add(capsule(dx * tr, r.ya, dz * tr, dx * mx, r.ya * 0.88, dz * mx, r.r * 1.3));
      if (!this.crossesRoad(dx * mx, r.ya * 0.88, dz * mx, dx * r.reach, 0, dz * r.reach, r.r * 1.05)) add(capsule(dx * mx, r.ya * 0.88, dz * mx, dx * r.reach, 0, dz * r.reach, r.r * 1.05));
    }
    // limbs: three capsules each
    for (let i = 0; i < L.limbs.length; i++) {
      const l = L.limbs[i];
      const T = [0.04, 0.35, 0.7, 1];
      for (let k = 0; k + 1 < T.length; k++) {
        const ra = limbPoint(l, T[k], LP);
        const rb = limbPoint(l, T[k + 1], LP2);
        if (this.crossesRoad(LP[0], LP[1], LP[2], LP2[0], LP2[1], LP2[2], (ra + rb) * 0.5)) continue;
        const c = add(capsule(LP[0], LP[1], LP[2], LP2[0], LP2[1], LP2[2], (ra + rb) * 0.5));
        if (c) this.limbs[i].cols.push(c);
      }
    }
    // decks
    for (const d of L.decks) {
      if (d.kind === 'ring' || d.kind === 'top') {
        add(R.ColliderDesc.cylinder(4, d.r).setTranslation(0, d.y - 4, 0));
      } else {
        const c = add(R.ColliderDesc.cuboid(d.hw, 4, d.hl).setTranslation(d.cx, d.y - (d.kind === 'strip' ? 4.4 : 4), d.cz).setRotation(yawQ(d.az)));
        if (c && d.limb >= 0) this.limbs[d.limb].cols.push(c);
      }
    }
  }

  /** Does a capsule (titan frame) cut through the spiral road? (its collider is left out: a tunnel) */
  private crossesRoad(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number): boolean {
    const P = this.roadP;
    if (!P) return false;
    for (let k = 0; k <= 8; k++) {
      const t = k / 8;
      if (roadDistance(P, ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t, r + 12) < r + 9) return true;
    }
    return false;
  }

  /** The spiral road's foot (LOCAL) + heading toward the trunk (deg): `spiral go`. Null without a road. */
  roadFoot(out: THREE.Vector3): number | null {
    if (!this.road) return null;
    const h = this.road.foot(out);
    out.add(this.base(_v3));
    return h;
  }

  private registerDamage(): void {
    const dmg = this.host.ctx.damage;
    if (!dmg) return;
    const s = this.site;
    const H = s.H;
    const L = this.layout;
    const b0 = this.base(new THREE.Vector3());
    const cy = 0.45 * H;
    const center = b0.clone().add(new THREE.Vector3(0, cy, 0));
    const parts: DestructiblePart[] = [
      { offset: new THREE.Vector3(0, 0.07 * H - cy, 0), half: new THREE.Vector3(s.R0 * 1.3, 0.07 * H, s.R0 * 1.3), hp: TITANS.trunkHp, material: 'wood' },
    ];
    for (const l of L.limbs) {
      const ra = limbPoint(l, 0.04, LP);
      limbPoint(l, 0.42, LP2);
      parts.push({
        offset: new THREE.Vector3((LP[0] + LP2[0]) / 2, (LP[1] + LP2[1]) / 2 - cy, (LP[2] + LP2[2]) / 2),
        half: new THREE.Vector3(Math.abs(LP2[0] - LP[0]) / 2 + ra, Math.abs(LP2[1] - LP[1]) / 2 + ra, Math.abs(LP2[2] - LP[2]) / 2 + ra),
        hp: l.strip ? Infinity : TITANS.limbHp,
        material: 'wood',
      });
    }
    let maxR = 0;
    for (const l of L.limbs) maxR = Math.max(maxR, Math.hypot(l.p2[0], l.p2[2]));
    try {
      this.handle = dmg.register({
        kind: 'tree', material: 'wood', center, half: new THREE.Vector3(maxR + 50, 0.5 * H, maxR + 50), yaw: 0, hp: Infinity,
        parts, resist: { impact: TITANS.impactResist, fire: 0.02 }, owner: this, height: H, minAmount: 5,
        onHit: (_h, hit) => this.onHit(hit),
        onPartDestroyed: (_h, part, hit) => this.onPart(part, hit),
        onRestore: () => this.restore(),
      });
    } catch {
      this.handle = null;
    }
  }

  // ─────────────────────────────── damage ───────────────────────────────
  private onHit(hit: DamageHit): void {
    if (!this.ready) return;
    const b0 = this.base(_v3);
    const rel = hit.point.y - b0.y;
    if (rel > 0.4 * this.site.H && hit.amount > 1500) this.host.canopyHit(this, hit.point, hit.amount);
    // the trunk base cracking: dust, groans
    const hp = this.handle?.partHp;
    if (hp && hp[0] < TITANS.trunkHp * 0.5 && this.st === ST_STAND && this.groanT <= 0) {
      this.groanT = 4;
      _v.copy(b0).add(_v2.set(0, this.site.H * 0.03, 0));
      this.host.sfx('groan', _v, this.site.H * 0.2);
      this.host.dustAt(_v, this.site.R0 * 1.6, 8);
    }
  }

  private onPart(part: number, hit: DamageHit): void {
    if (!this.ready) return;
    if (part === 0) {
      let dx = hit.dir.x, dz = hit.dir.z;
      const l = Math.hypot(dx, dz);
      if (l < 0.1) {
        const a = Math.random() * Math.PI * 2;
        dx = Math.sin(a);
        dz = Math.cos(a);
      } else {
        dx /= l;
        dz /= l;
      }
      queueMicrotask(() => this.fell(dx, dz)); // out of D01's loop (fell unregisters the handle)
      return;
    }
    // defer out of D01's loop (no nested registry edits)
    const li = part - 1;
    queueMicrotask(() => this.snap(li));
  }

  // ─────────────────────────────── fell ───────────────────────────────
  /** Start the fall toward (dirX, dirZ) (normalized here). False when it is already falling / down / not built. */
  fell(dirX: number, dirZ: number): boolean {
    if (!this.ready || this.st !== ST_STAND) return false;
    const l = Math.hypot(dirX, dirZ) || 1;
    this.dirX = dirX / l;
    this.dirZ = dirZ / l;
    const s = this.site;
    const H = s.H;
    this.axis.set(this.dirZ, 0, -this.dirX); // up × dir: +θ tilts the top toward dir
    this.pivot.set(this.dirX * s.R0 * 0.75, 0, this.dirZ * s.R0 * 0.75);
    // where the trunk meets the ground: the first contact along the fall line (hinge geometry: scar.ts)
    const { ctx } = this.host;
    const b0 = this.base(_v3);
    const c = s.R0 * 0.75;
    const px = b0.x + this.pivot.x;
    const pz = b0.z + this.pivot.z;
    const by = b0.y;
    const ground = (x: number): number => {
      try {
        return ctx.world.groundHeightAt(px + this.dirX * x, pz + this.dirZ * x) - by;
      } catch {
        return 0; // streaming
      }
    };
    for (let i = 0; i < FALL_N; i++) {
      const x = (0.15 + (0.75 * i) / (FALL_N - 1)) * H;
      FALL_X[i] = x;
      FALL_G[i] = ground(x);
      FALL_R[i] = trunkRadius(s.R0, H, x) * 0.8;
    }
    let land = landTilt(FALL_X, FALL_G, FALL_R, FALL_N, c, null);
    // W06: the bed it ploughs + the crown crater (planned on that landing), then the landing again with them dug
    const cap = crownCap(this.layout);
    const planned = planScar(this.scar, s, FALL_X, FALL_G, FALL_R, FALL_N, c, land, ground(TRUNK_TOP * H + cap * 0.25), cap, !!ctx.terrain.addModifier);
    if (planned) land = landTilt(FALL_X, FALL_G, FALL_R, FALL_N, c, this.scar);
    this.scarCut = !planned;
    this.pits = 0;
    this.thetaLand = Math.max(1.15, Math.min(Math.PI / 2 + 0.3, land));
    // solve the start speed so the crown lands in T s
    const F = TITANS.fall;
    const T = Math.max(F.tMin, Math.min(F.tMax, F.t0 + (F.tPerKm * H) / 1000));
    this.omega = solveOmega(H, this.thetaLand, T);
    this.theta = 0;
    this.st = ST_CRACK;
    this.crackT = F.crack;
    this.contacts = 0;
    this.fallT = 0;
    this.fellAge = 0;
    this.handle?.unregister();
    this.handle = null;
    this.road?.freeze();
    this.lift?.cut();
    this.lift?.dropStatic();
    this.host.crackStart(this);
    return true;
  }

  /** Seconds from now until the trunk reaches tilt θ (a fresh simulation of the remaining fall; -1 = never). */
  timeToTilt(theta: number): number {
    if (this.st === ST_DOWN) return -1;
    let th = this.theta;
    let om = this.omega;
    let t = this.st === ST_CRACK ? this.crackT : 0;
    if (theta <= th) return 0;
    const k = (3 * 9.81) / (2 * 0.9 * this.site.H);
    for (let i = 0; i < 4000; i++) {
      om += k * Math.sin(th) * 0.02;
      th += om * 0.02;
      t += 0.02;
      if (th >= theta) return t;
      if (th >= this.thetaLand) return -1;
    }
    return -1;
  }

  /** Lying pose at once (restored state / far records). */
  setDown(dirX: number, dirZ: number, theta: number): void {
    const l = Math.hypot(dirX, dirZ) || 1;
    this.dirX = dirX / l;
    this.dirZ = dirZ / l;
    this.axis.set(this.dirZ, 0, -this.dirX);
    this.pivot.set(this.dirX * this.site.R0 * 0.75, 0, this.dirZ * this.site.R0 * 0.75);
    this.theta = theta;
    this.thetaLand = theta;
    this.omega = 0;
    this.st = ST_DOWN;
    this.scarCut = true;
    this.handle?.unregister();
    this.handle = null;
    this.updatePose();
    for (const b of this.blds) if (b.on < 0 || this.limbs[b.on]?.st === 0) this.hideBld(b);
    this.syncBody(true);
    this.road?.freeze();
    this.lift?.cut();
    this.lift?.dropStatic();
  }

  private updatePose(): void {
    // pose = T(P)·R(axis, θ)·T(−P)
    this.poseQ.setFromAxisAngle(this.axis, this.theta);
    _m.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z);
    _m2.makeRotationFromQuaternion(this.poseQ);
    this.pose.makeTranslation(this.pivot.x, this.pivot.y, this.pivot.z).multiply(_m2).multiply(_m);
  }

  /** Body pose from the trunk pose; `fixed` = switch back to a fixed body. */
  private syncBody(fixed: boolean): void {
    const body = this.body;
    if (!body) return;
    const b0 = this.base(_v3);
    // origin of the body after the pose: P − R·P
    _v.copy(this.pivot).applyQuaternion(this.poseQ);
    _v2.copy(this.pivot).sub(_v).add(b0);
    if (fixed) {
      if (this.colliderMode !== 'fixed') {
        body.setBodyType(R.RigidBodyType.Fixed, true);
        this.colliderMode = 'fixed';
      }
      body.setTranslation(_v2, true);
      body.setRotation(this.poseQ, true);
      return;
    }
    if (this.colliderMode !== 'kinematic') {
      body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
      this.colliderMode = 'kinematic';
    }
    body.setNextKinematicTranslation(_v2);
    body.setNextKinematicRotation(this.poseQ);
  }

  // ─────────────────────────────── snap ───────────────────────────────
  /** Snap limb i at the trunk. False when it is already gone. */
  snap(i: number): boolean {
    const l = this.limbs[i];
    if (!this.ready || !l || l.st !== 0) return false;
    const L = this.layout.limbs[i];
    if (L.strip) this.dropStrip();
    l.st = 1;
    l.phi = 0;
    l.om = 0.05;
    l.axis.set(Math.cos(L.az), 0, -Math.sin(L.az)); // up × dir: +φ droops the tip
    limbPoint(L, 0.04, LP);
    l.pivot.set(LP[0], LP[1], LP[2]);
    // its colliders go (the falling limb is visual + crush), landed it gets a lying capsule
    const w = this.host.ctx.physics.world;
    for (const c of l.cols) if (c.isValid()) w.removeCollider(c, false);
    l.cols.length = 0;
    if (this.handle?.partHp && l.part < this.handle.partHp.length) this.handle.partHp[l.part] = 0;
    const b0 = this.base(_v3);
    _v.set(LP[0], LP[1], LP[2]).applyMatrix4(this.pose).add(b0);
    this.host.limbSnapped(this, i, _v);
    // limbs below may be torn off by it
    for (let k = 0; k < this.layout.limbs.length; k++) {
      const o = this.layout.limbs[k];
      if (k === i || this.limbs[k].st !== 0 || o.strip || o.y >= L.y) continue;
      let da = o.az - L.az;
      da -= Math.round(da / (Math.PI * 2)) * Math.PI * 2;
      if (Math.abs(da) > 0.55 || Math.random() > TITANS.limb.tear) continue;
      this.limbs[k].snapIn = Math.sqrt((2 * Math.max(30, L.y - o.y)) / 9.81) * 1.15 + TITANS.limb.hinge;
    }
    return true;
  }

  /** The strip limb carries S02's airport: let it go too (T5 hook `drop`, when present). */
  private dropStrip(): void {
    const air = this.host.ctx.airports as unknown as { drop?: (id: string) => boolean } | undefined;
    air?.drop?.(`br.${this.site.key}`);
  }

  /** Is a LOCAL point inside one of the crown clusters still on the tree? */
  inCrown(p: THREE.Vector3): boolean {
    if (!this.ready || this.st === ST_DOWN) return false;
    const b0 = this.base(_v3);
    for (const c of this.layout.blobs) {
      if (c.limb >= 0 && this.limbs[c.limb]?.st !== 0) continue;
      _v.set(c.x, c.y, c.z).applyMatrix4(this.pose).add(b0);
      const dx = (p.x - _v.x) / c.r, dy = (p.y - _v.y) / (c.r * c.sy), dz = (p.z - _v.z) / c.r;
      if (dx * dx + dy * dy + dz * dz < 0.8) return true;
    }
    return false;
  }

  private hideLimb(i: number): void {
    const l = this.limbs[i];
    if (!l || !this.mesh) return;
    l.st = 3;
    this.mesh.setVisibleAt(l.id, false);
    const w = this.host.ctx.physics.world;
    for (const c of l.cols) if (c.isValid()) w.removeCollider(c, false);
    l.cols.length = 0;
    for (const b of this.blds) if (b.on === i) this.hideBld(b);
  }

  private hideBld(b: Bld): void {
    b.gone = true;
    this.mesh?.setVisibleAt(b.id, false);
    if (b.col?.isValid()) this.host.ctx.physics.world.removeCollider(b.col, false);
    if (b.col) this.bldCols--;
    b.col = null;
  }

  /** Limb indices that are gone (persisted by the host). */
  snappedLimbs(out: number[]): number[] {
    out.length = 0;
    for (let i = 0; i < this.limbs.length; i++) if (this.limbs[i].st !== 0) out.push(i);
    return out;
  }

  /** The nearest intact limb to a LOCAL point (−1 = none). */
  nearestLimb(p: THREE.Vector3, allowStrip = false): number {
    const b0 = this.base(_v3);
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.st !== 0 || (l.strip && !allowStrip)) continue;
      limbPoint(this.layout.limbs[i], 0.5, LP);
      _v.set(LP[0], LP[1], LP[2]).applyMatrix4(this.pose).add(b0);
      const d = _v.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** LOCAL point on limb i at t (0 root … 1 tip). */
  limbPointLocal(i: number, t: number, out: THREE.Vector3): THREE.Vector3 {
    limbPoint(this.layout.limbs[i], t, LP);
    return out.set(LP[0], LP[1], LP[2]).applyMatrix4(this.pose).add(this.base(_v3));
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, focus: THREE.Vector3): void {
    if (!this.ready || !this.mesh) return;
    this.frame++;
    if (this.groanT > 0) this.groanT -= dt;
    const F = TITANS.fall;
    const H = this.site.H;
    let dirty = false;
    // pending tears from a limb falling past
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.snapIn > 0) {
        l.snapIn -= dt;
        if (l.snapIn <= 0) {
          l.snapIn = -1;
          this.snap(i);
        }
      }
    }
    if (this.st === ST_CRACK) {
      this.fellAge += dt;
      this.crackT -= dt;
      // a shiver at the foot, dust spilling out of the cracks
      this.theta = 0.0025 * Math.sin(this.fellAge * 9) * Math.min(1, this.fellAge);
      if (Math.random() < dt * 6) {
        const b0 = this.base(_v3);
        const a = Math.random() * Math.PI * 2;
        _v.set(b0.x + Math.sin(a) * this.site.R0, b0.y + Math.random() * H * 0.05, b0.z + Math.cos(a) * this.site.R0);
        this.host.dustAt(_v, this.site.R0 * (0.6 + Math.random() * 0.6), 4);
      }
      if (this.crackT <= 0) {
        this.st = ST_FALL;
        this.theta = 0.004;
        const b0 = this.base(_v3);
        this.host.sfx('crack', _v.copy(b0).add(_v2.set(0, H * 0.04, 0)), H * 0.4);
      }
      this.updatePose();
      dirty = true;
    } else if (this.st === ST_FALL) {
      this.fellAge += dt;
      this.fallT += dt;
      // W06: the bed + crown crater go in just before the trunk arrives (it lands IN them)
      if (!this.scarCut && this.thetaLand - this.theta < Math.max(0, this.omega) * TITANS.scar.lead) this.cutScarNow();
      const k = (3 * 9.81) / (2 * 0.9 * H);
      const n = dt > 0.025 ? 2 : 1;
      const h = dt / n;
      for (let s = 0; s < n; s++) {
        this.omega += k * Math.sin(this.theta) * h;
        this.theta += this.omega * h;
        if (this.theta >= this.thetaLand && this.omega > 0) {
          this.theta = this.thetaLand;
          this.contacts++;
          if (this.contacts === 1) {
            this.landTrunk();
            this.omega = -this.omega * F.bounce;
          } else {
            this.omega = 0;
            this.st = ST_DOWN;
            break;
          }
        }
      }
      if (this.groanT <= 0 && this.theta > 0.08 && this.theta < 1.2) {
        this.groanT = 3 + Math.random() * 3;
        const b0 = this.base(_v3);
        this.host.sfx('groan', _v.set(0, H * 0.5, 0).applyMatrix4(this.pose).add(b0), H * 0.3);
      }
      this.updatePose();
      dirty = true;
      // the branch airstrip (S02's airport on the strip limb) goes with the tree
      if (!this.stripDropped && this.theta > 0.05 && this.layout.strip) {
        this.stripDropped = true;
        this.dropStrip();
      }
      // the city lets go
      if (this.theta > F.detachTilt) {
        this.detachAcc += dt * (1.5 + 3 * (this.theta - F.detachTilt));
        while (this.detachAcc >= 0.05) {
          this.detachAcc -= 0.05;
          this.detachOne(-1);
        }
      }
    }
    if (this.st === ST_FALL || (this.st === ST_DOWN && this.colliderMode === 'kinematic')) this.syncBody(this.st === ST_DOWN);
    // limbs: hinges, free falls
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.st === 1) {
        const len = this.layout.limbs[i].len;
        l.om += ((3 * 9.81) / (2 * len)) * Math.cos(l.phi) * dt;
        l.phi += l.om * dt;
        if (l.phi > TITANS.fall.detachTilt) this.detachAllOn(i);
        if (l.phi > 0.42 || (l.phi > 0.15 && l.om > 0.6)) this.releaseLimb(i);
        dirty = true;
      } else if (l.st === 2 && l.free) {
        this.stepFree(l.free, dt, this.layout.limbs[i].len * 0.5, i);
        dirty = true;
      }
    }
    // detached buildings
    for (const b of this.blds) {
      if (b.free && !b.free.landed) {
        this.stepFree(b.free, dt, Math.max(b.half.x, b.half.y), -1, b);
        dirty = true;
      }
    }
    if (dirty) this.writeAll();
    // the road chunks near the focus, the lift
    if (this.road || this.lift) {
      const b0 = this.base(_v3);
      const posed = this.st !== ST_STAND;
      this.road?.update(dt, focus.x - b0.x, focus.y - b0.y, focus.z - b0.z, b0, posed ? this.pose : null);
      const lift = this.lift;
      if (lift) {
        lift.update(dt, b0, focus);
        if ((lift.moved || this.liftDirty) && this.liftIds[1] >= 0) this.writeLift();
      }
    }
    // building colliders near the focus (2×/s)
    this.colT -= dt;
    if (this.colT <= 0) {
      this.colT = 0.5;
      this.refreshBuildingColliders(focus);
    }
  }

  /** Free fall of a piece (titan frame): gravity, drag, tumble, ground contact. */
  private stepFree(f: Free, dt: number, reach: number, limb: number, bld?: Bld): void {
    const F = TITANS.fall;
    f.t += dt;
    f.v.y -= 9.81 * dt;
    f.v.multiplyScalar(Math.max(0, 1 - F.drag * dt * (limb >= 0 ? 0.3 : 1)));
    f.p.addScaledVector(f.v, dt);
    const wl = f.w.length();
    if (wl > 1e-5) {
      _q.setFromAxisAngle(_w.copy(f.w).multiplyScalar(1 / wl), wl * dt);
      f.q.premultiply(_q).normalize();
    }
    // ground contact (staggered: every 2nd frame per piece)
    if ((this.frame + (bld ? bld.id : limb)) % 2 !== 0 && f.t < 60) return;
    const b0 = this.base(_v3);
    const { ctx } = this.host;
    if (limb >= 0) {
      // the lower of root / tip
      const l = this.limbs[limb];
      for (let e = 0; e < 2; e++) {
        const pt = e === 0 ? l.tip : l.root;
        _v.copy(pt).sub(f.c0).applyQuaternion(f.q).add(f.p).add(b0);
        let g = b0.y;
        try {
          g = ctx.world.groundHeightAt(_v.x, _v.z);
        } catch {
          /* streaming */
        }
        if (_v.y < g + 4 || f.t > 60) {
          f.landed = true;
          l.st = 3;
          this.landLimb(limb, _v);
          return;
        }
      }
      return;
    }
    _v.copy(f.p).add(b0);
    let g = b0.y;
    try {
      g = ctx.world.groundHeightAt(_v.x, _v.z);
    } catch {
      /* streaming */
    }
    if (_v.y - reach * 0.6 < g || f.t > 60) {
      f.landed = true;
      // lie down in the rubble
      f.p.y = g - b0.y + reach * 0.35;
      _q.setFromAxisAngle(_w.set(Math.random() - 0.5, 0, Math.random() - 0.5).normalize(), 1.1 + Math.random() * 0.4);
      f.q.premultiply(_q);
      f.v.set(0, 0, 0);
      f.w.set(0, 0, 0);
      _v.set(f.p.x + b0.x, g, f.p.z + b0.z);
      this.host.landShow(this, _v, reach * 2.2, Math.min(1, f.t / 20));
    }
  }

  private landLimb(i: number, at: THREE.Vector3): void {
    const l = this.limbs[i];
    const f = l.free!;
    const L = this.layout.limbs[i];
    _pit.copy(at); // `at` is stepFree's _v: the dust line below reuses it
    const b0 = this.base(_v3);
    // a dust line along the limb
    for (const t of [0.15, 0.5, 0.85]) {
      limbPoint(L, t, LP);
      _v.set(LP[0], LP[1], LP[2]).sub(f.c0).applyQuaternion(f.q).add(f.p).add(b0);
      let g = _v.y;
      try {
        g = this.host.ctx.world.groundHeightAt(_v.x, _v.z);
      } catch {
        /* streaming */
      }
      _v.y = Math.min(_v.y, g + 10);
      this.host.landShow(this, _v, L.r0 * 5 + L.len * 0.12, t === 0.5 ? 1 : 0.6);
    }
    this.limbPit(_pit, L.len, L.r0);
    f.v.set(0, 0, 0);
    f.w.set(0, 0, 0);
    // a lying capsule to crash into
    if (this.wreck) {
      const r0 = _v.copy(l.root).sub(f.c0).applyQuaternion(f.q).add(f.p);
      const r1 = _v2.copy(l.tip).sub(f.c0).applyQuaternion(f.q).add(f.p);
      const w0 = this.wreck.translation();
      const dx = b0.x - w0.x, dy = b0.y - w0.y, dz = b0.z - w0.z;
      const desc = capsule(r0.x + dx, r0.y + dy, r0.z + dz, r1.x + dx, r1.y + dy, r1.z + dz, L.r1);
      if (desc) {
        desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9);
        const c = this.host.ctx.physics.world.createCollider(desc, this.wreck);
        this.host.ctx.physics.tag(c, { kind: 'building', material: 'wood' });
      }
    }
  }

  private releaseLimb(i: number): void {
    const l = this.limbs[i];
    const L = this.layout.limbs[i];
    l.st = 2;
    limbPoint(L, 0.4, LP);
    const c0 = new THREE.Vector3(LP[0], LP[1], LP[2]);
    // current pose of the limb: trunk pose ∘ hinge (φ about the socket)
    _q.setFromAxisAngle(l.axis, l.phi);
    _q2.copy(this.poseQ).multiply(_q);
    // centre now: pose(pivot + Rφ (c0 − pivot))
    const cNow = _v.copy(c0).sub(l.pivot).applyQuaternion(_q).add(l.pivot).applyMatrix4(this.pose);
    // velocity: ω × r about the socket (hinge), plus the trunk's own swing
    const r = _v2.copy(cNow).sub(_w.copy(l.pivot).applyMatrix4(this.pose));
    const wv = _v3.copy(l.axis).applyQuaternion(this.poseQ).multiplyScalar(l.om);
    const vel = new THREE.Vector3().crossVectors(wv, r);
    l.free = {
      p: cNow.clone(), q: _q2.clone(), v: vel, w: wv.clone().multiplyScalar(0.8).add(new THREE.Vector3((Math.random() - 0.5) * 0.06, (Math.random() - 0.5) * 0.1, (Math.random() - 0.5) * 0.06)),
      c0, size: L.len, landed: false, t: 0,
    };
    this.detachAllOn(i);
  }

  /** Detach one random attached building standing on `on` (-1 = the trunk or limbs still on it). */
  private detachOne(on: number): void {
    const cand = CAND;
    cand.length = 0;
    for (const b of this.blds) {
      if (b.free || b.gone) continue;
      if (on >= 0 ? b.on === on : b.on < 0 || this.limbs[b.on]?.st === 0) cand.push(b);
    }
    if (!cand.length) return;
    this.detachBld(cand[Math.floor(Math.random() * cand.length)]);
  }

  private detachAllOn(limb: number): void {
    for (const b of this.blds) if (!b.free && !b.gone && b.on === limb) this.detachBld(b);
  }

  private detachBld(b: Bld): void {
    // current pose (titan frame) of the building's centre and its velocity from the motion it rides
    const M = this.bodyPose(b.on, _m2);
    const p = b.c.clone().applyMatrix4(M);
    const q = new THREE.Quaternion().setFromRotationMatrix(_m.extractRotation(M)).multiply(_q.setFromAxisAngle(UP, b.yaw));
    const v = new THREE.Vector3();
    if (b.on < 0 || this.limbs[b.on]?.st === 0) {
      // the trunk's swing: ω × (p − pivot)
      v.crossVectors(_w.copy(this.axis).multiplyScalar(this.omega), _v.copy(p).sub(this.pivot));
    } else {
      const l = this.limbs[b.on];
      if (l.free) v.copy(l.free.v);
      else v.crossVectors(_w.copy(l.axis).applyQuaternion(this.poseQ).multiplyScalar(l.om), _v.copy(p).sub(_v2.copy(l.pivot).applyMatrix4(this.pose)));
    }
    v.x += (Math.random() - 0.5) * 6;
    v.z += (Math.random() - 0.5) * 6;
    const tum = TITANS.fall.tumble;
    b.free = {
      p, q, v, w: new THREE.Vector3((Math.random() - 0.5) * tum, (Math.random() - 0.5) * tum * 0.5, (Math.random() - 0.5) * tum), c0: b.c.clone(),
      size: b.half.y * 2, landed: false, t: 0,
    };
    if (b.col?.isValid()) this.host.ctx.physics.world.removeCollider(b.col, false);
    if (b.col) this.bldCols--;
    b.col = null;
  }

  /** Detached buildings so far (the spec counts ≥ 20 on a fall). */
  get detached(): number {
    let n = 0;
    for (const b of this.blds) if (b.free) n++;
    return n;
  }

  get buildings(): number {
    return this.blds.length;
  }

  /** Pose matrix of what a part rides: the trunk (−1) or limb i (attached → trunk pose; hinged / free → its own). */
  private bodyPose(on: number, out: THREE.Matrix4): THREE.Matrix4 {
    const l = on >= 0 ? this.limbs[on] : null;
    if (!l || l.st === 0) return out.copy(this.pose);
    if (l.st === 1) {
      // trunk pose · T(pivot)·Rφ·T(−pivot)
      _q.setFromAxisAngle(l.axis, l.phi);
      out.makeTranslation(-l.pivot.x, -l.pivot.y, -l.pivot.z);
      _m.makeRotationFromQuaternion(_q).multiply(out);
      out.makeTranslation(l.pivot.x, l.pivot.y, l.pivot.z).multiply(_m);
      return out.premultiply(this.pose);
    }
    const f = l.free!;
    out.makeTranslation(-f.c0.x, -f.c0.y, -f.c0.z);
    _m.makeRotationFromQuaternion(f.q).multiply(out);
    return out.makeTranslation(f.p.x, f.p.y, f.p.z).multiply(_m);
  }

  private liftDirty = true;
  /** The lift's platform + cables (titan frame; the static part never moves). */
  private writeLift(): void {
    const mesh = this.mesh;
    const lift = this.lift;
    if (!mesh || !lift || this.liftIds[1] < 0) return;
    this.liftDirty = false;
    mesh.setMatrixAt(this.liftIds[1], lift.platformMatrix(_m));
    const shown = lift.cablesShown;
    mesh.setVisibleAt(this.liftIds[2], shown);
    if (shown) mesh.setMatrixAt(this.liftIds[2], lift.cablesMatrix(_m));
  }

  private writeAll(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    this.writeLift();
    if (this.liftIds[0] >= 0) mesh.setMatrixAt(this.liftIds[0], this.pose); // gangways + gantry ride the trunk
    mesh.position.copy(this.base(_v3));
    mesh.updateMatrix();
    mesh.setMatrixAt(this.trunkId, this.pose);
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.st === 3 && !l.free) continue;
      mesh.setMatrixAt(l.id, this.bodyPose(i, _m2));
    }
    for (const b of this.blds) {
      if (b.gone) continue;
      if (b.free) {
        _m.compose(b.free.p, b.free.q, _s.set(1, 1, 1));
        // the recipe's origin is its base: centre → base offset in the building frame, then scale
        _m2.compose(_v.set(0, -b.half.y, 0), _q.identity(), _s.set(1, 1, 1));
        _m.multiply(_m2);
        _m2.makeScale(b.half.x * 2, b.half.x * 2, b.half.x * 2);
        mesh.setMatrixAt(b.id, _m.multiply(_m2));
      } else {
        mesh.setMatrixAt(b.id, this.bodyPose(b.on, _m2).multiply(b.rest));
      }
    }
  }

  private refreshBuildingColliders(focus: THREE.Vector3): void {
    if (!this.body || this.st !== ST_STAND) return;
    const b0 = this.base(_v3);
    const R2 = TITANS.buildingColliderDist * TITANS.buildingColliderDist;
    const w = this.host.ctx.physics.world;
    let made = 0;
    for (const b of this.blds) {
      if (b.free || b.gone) continue;
      const dx = b.c.x + b0.x - focus.x, dy = b.c.y + b0.y - focus.y, dz = b.c.z + b0.z - focus.z;
      const near = dx * dx + dy * dy + dz * dz < R2;
      if (near && !b.col && this.bldCols < TITANS.buildingColliders && made < 8 && (b.on < 0 || this.limbs[b.on]?.st === 0)) {
        const desc = R.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z).setTranslation(b.c.x, b.c.y, b.c.z).setRotation(yawQ(b.yaw));
        desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9);
        b.col = w.createCollider(desc, this.body);
        this.host.ctx.physics.tag(b.col, { kind: 'building', material: 'concrete' });
        this.bldCols++;
        made++;
      } else if (!near && b.col) {
        if (b.col.isValid()) w.removeCollider(b.col, false);
        b.col = null;
        this.bldCols--;
      }
    }
  }

  /** Cut the planned bed + crown crater (ABSOLUTE pivot = the site + the pivot offset). */
  private cutScarNow(): void {
    this.scarCut = true;
    cutScar(this.host.ctx.terrain, this.scar, this.site.ax + this.pivot.x, this.site.az + this.pivot.z, this.dirX, this.dirZ, this.site.name);
  }

  /** A long limb speared in at `at` (LOCAL, its end's axis point): a pit (≤ scar.limbMax per titan). */
  private limbPit(at: THREE.Vector3, len: number, r0: number): void {
    const S = TITANS.scar;
    const { ctx } = this.host;
    if (!S.on || !ctx.terrain.addModifier || len < S.limbMinLen || this.pits >= S.limbMax) return;
    let g = at.y;
    try {
      g = ctx.world.groundHeightAt(at.x, at.z);
    } catch {
      /* streaming */
    }
    if (at.y > g + 12) return; // timed out in the air (stuck on something): no pit under it
    this.pits++;
    const o = ctx.origin.offset;
    const depth = Math.max(3, Math.min(14, S.limbDepthK * r0));
    ctx.terrain.addModifier({ kind: 'crater', ax: at.x + o.x, az: at.z + o.z, r: Math.max(20, Math.min(90, S.limbK * r0)), depth, rim: depth * S.rimK, source: `titan ${this.site.name} limb` });
  }

  private landTrunk(): void {
    if (!this.scarCut) this.cutScarNow();
    const s = this.site;
    const H = s.H;
    const b0 = this.base(_v3).clone();
    // crown point + the trunk line on the ground
    const crown = new THREE.Vector3(0, TRUNK_TOP * H, 0).applyMatrix4(this.pose).add(b0);
    const along = new THREE.Vector3(this.dirX, 0, this.dirZ);
    this.host.trunkDown(this, crown, along, H);
    const P = this.host.landShow.bind(this.host, this);
    for (let k = 1; k <= 8; k++) {
      const f = k / 8;
      const pt = new THREE.Vector3(0, f * TRUNK_TOP * H, 0).applyMatrix4(this.pose).add(b0);
      try {
        pt.y = Math.min(pt.y, this.host.ctx.world.groundHeightAt(pt.x, pt.z) + 20);
      } catch {
        /* streaming */
      }
      P(pt, trunkRadius(s.R0, H, f * H) * 3.2 + 120 * f, 0.55 + 0.45 * f);
    }
  }

  /** Stand it back up (D01 restore / `titans restore`). */
  restore(): void {
    if (!this.mesh) return;
    this.st = ST_STAND;
    this.theta = 0;
    this.omega = 0;
    this.contacts = 0;
    // the scars stay in the ground (W06 has no per-modifier removal; a world restore clears them all)
    this.scarCut = true;
    this.pits = 0;
    this.stripDropped = false;
    this.updatePose();
    this.syncBody(true);
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      l.st = 0;
      l.phi = 0;
      l.om = 0;
      l.free = null;
      l.snapIn = -1;
      this.mesh.setVisibleAt(l.id, true);
    }
    for (const b of this.blds) {
      b.free = null;
      b.gone = false;
      this.mesh.setVisibleAt(b.id, true);
    }
    // colliders: rebuild everything
    this.removeBodies();
    this.buildColliders();
    if (!this.handle) this.registerDamage();
    this.road?.thaw();
    if (this.lift && this.lift.state !== 'waitBot' && this.lift.state !== 'up' && this.lift.state !== 'down' && this.lift.state !== 'waitTop' && this.roadP) {
      const P = this.roadP;
      this.lift.dispose();
      const e = P.bridge0;
      this.lift = new CargoLift(this.host.ctx, this.host.material, this.liftHost, this.site, this.layout, Math.atan2(P.px[e], P.pz[e]));
      this.lift.build(this.base(_v3));
      this.liftDirty = true;
    }
    const air = this.host.ctx.airports as unknown as { undrop?: (id: string) => boolean } | undefined;
    air?.undrop?.(`br.${this.site.key}`);
    this.writeAll();
  }

  private removeBodies(): void {
    const w = this.host.ctx.physics.world;
    for (const b of [this.body, this.wreck]) if (b && b.isValid()) w.removeRigidBody(b);
    this.body = null;
    this.wreck = null;
    for (const l of this.limbs) l.cols.length = 0;
    for (const b of this.blds) b.col = null;
    this.bldCols = 0;
  }

  dispose(): void {
    this.handle?.unregister();
    this.handle = null;
    this.road?.dispose();
    this.road = null;
    this.lift?.dispose();
    this.lift = null;
    this.removeBodies();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
      this.mesh = null;
    }
    this.ready = false;
  }
}

const CAND: Bld[] = [];

function yawQ(yaw: number): { x: number; y: number; z: number; w: number } {
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}

/** A capsule collider between two points (body frame). */
function capsule(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number): RAPIER.ColliderDesc | null {
  _v.set(bx - ax, by - ay, bz - az);
  const L = _v.length();
  if (!(L > 0.5) || !(r > 0.1)) return null;
  _q.setFromUnitVectors(UP, _v.multiplyScalar(1 / L));
  return R.ColliderDesc.capsule(Math.max(0.01, L / 2 - r * 0.5), r).setTranslation((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
}

/** Start speed (rad/s) so a rod of height H tipping from θ ≈ 0 reaches `land` in T s (bisection). */
function solveOmega(H: number, land: number, T: number): number {
  const k = (3 * 9.81) / (2 * 0.9 * H);
  const timeFor = (w0: number) => {
    let th = 0.004;
    let om = w0;
    let t = 0;
    for (let i = 0; i < 6000; i++) {
      om += k * Math.sin(th) * 0.02;
      th += om * 0.02;
      t += 0.02;
      if (th >= land) return t;
    }
    return 999;
  };
  let lo = 1e-5;
  let hi = 0.3;
  for (let i = 0; i < 28; i++) {
    const mid = Math.sqrt(lo * hi);
    if (timeFor(mid) > T) lo = mid;
    else hi = mid;
  }
  return Math.sqrt(lo * hi);
}
