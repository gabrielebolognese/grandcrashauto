import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { deckGeo } from '../../terrain/titans/city';
import { limbPoint, RECIPE_ASPECT, trunkRadius, TRUNK_TOP, type TitanLayout, type TitanSite } from '../../terrain/titans/gen';
import { blobGeo, Geo, limbGeo, rootGeo, trunkBandGeo } from '../../terrain/titans/mesh';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { TITANS } from './config';
import { CargoLift, type LiftHost } from './lift';
import { titanRoadJob } from '../../terrain/titans/road';
import { roadDistance, SpiralRoad, type RoadPath } from './spiralRoad';
import { crownCap, cutScar, FALL_N, landTilt, newScarPlan, planScar } from './scar';
import { len2 } from '../../core/math';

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
 *    buildings slide off; it may tear the limbs below it off too;
 *  - CUT (D03, ctx.collapse): the trunk is drawn as bands (foot, `cut.bands` cut bands between cut.lo and cut.hi × H,
 *    the upper trunk) + the crown, registered as ONE D03 structure (a segment per band, the crown on top; each band's
 *    hull colliders bound to its segment). Blow a cut band out and D03 drops the top onto the stump, topples it away
 *    from the hit and lands it leaning on the stump (sweep crush, sonic boom, landing show, F02 ring): we draw what it
 *    writes (`bandPose`, titan frame) and ride limbs / decks / buildings / the lift on it. The base fell stays ours
 *    (scars, landing tilt); a cut titan's stump falls through D03 (`fell` → topple from band 1). Fallback without
 *    D03: bands drawn at rest, nothing to cut.
 * Frame: the mesh sits at the titan's base (LOCAL, top-level: core shifts it); every pose is relative to the base.
 */

/** A cut titan's saved state (B16 persistence until a world restore): the bands D03 moved, where they lie. */
export interface TitanCut {
  /** Band count when saved (a config change since = ignored). */
  nb: number;
  /** Lowest band D03 moved (everything from it up lies in the forest). */
  band: number;
  /** Stump height (m above the base): the far bands draw the trunk that high. */
  y: number;
  /** Bands blown out (hidden). */
  hidden: number[];
  /** Band index (crown = nb) → its landed pose (titan frame, 16 floats). */
  poses: Record<number, number[]>;
  /** The branch airstrip's limb rode the top down. */
  strip: boolean;
}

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
  /** D03 blew a band out: the stump now ends `y` m above the base, the top starts down. */
  cutStart(t: NearTitan, y: number): void;
  /** A D03 block of this titan landed (LOCAL crown point when the crown came down with it, else null). */
  cutDown(t: NearTitan, crown: THREE.Vector3 | null, energy: number): void;
  /** D03 restored the structure (D01 restore): forget the saved cut. */
  cutRestored(t: NearTitan): void;
  /** The falling crown broke the sound barrier (LOCAL point, velocity m/s). */
  boom(t: NearTitan, pos: THREE.Vector3, vel: THREE.Vector3): void;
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
  /** Trunk band it rides (its deck's band, or its limb's). */
  band: number;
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
  // ── D03 cuts: the trunk in bands (foot, cut bands, upper trunk) + the crown (index nb) ──
  /** Band boundaries (m above the base), nb + 1 values. */
  private bandY: number[] = [];
  /** Bands (the crown is index nb in the per-band arrays below). */
  nb = 0;
  private nCut = 0;
  private bandIds: number[] = [];
  private crownId = -1;
  private crownY = 0;
  /** Rest → current pose of each band (titan frame) while D03 moves it, the one before, its rotation. */
  private bandPose: THREE.Matrix4[] = [];
  private bandPrev: THREE.Matrix4[] = [];
  private bandQ: THREE.Quaternion[] = [];
  private bandHidden = new Uint8Array(0);
  /** Each band's trunk-hull / deck colliders (handles: D03 switches them off when the band moves or breaks). */
  private bandCols: number[][] = [];
  private limbBand = new Int16Array(0);
  private liftBand = 0;
  /** D03 structure (null: no ctx.collapse, felled by us, or nothing left to cut). Segment i → band segBand[i]. */
  private st03: StructureHandle | null = null;
  private segBand: number[] = [];
  /** Lowest band D03 moved (-1 = uncut): bands ≥ cut use bandPose. */
  cut = -1;
  /** D03 blocks of this titan in the air, the lowest band of the latest one. */
  private cutBlocks = 0;
  private cutMoving = 0;
  private bandMoved = false;
  private cutRestorePending = false;
  /** Unregistering from D03 (restore / dispose / our own fell): its last writes are ignored. */
  private dropping = false;
  /** Limbs that got a lying capsule on a cut top already. */
  private limbLying = new Uint8Array(0);
  private lastDt = 1 / 60;
  /** The base fell's crown broke the sound barrier already. */
  private boomed = false;
  private tipR = 0;

  constructor(private host: NearHost, readonly site: TitanSite, readonly layout: TitanLayout, readonly baseY: number, readonly tint: THREE.Color, readonly leafTint: THREE.Color) {}

  /** LOCAL base position. */
  base(out: THREE.Vector3): THREE.Vector3 {
    const o = this.host.ctx.origin.offset;
    return out.set(this.site.ax - o.x, this.baseY, this.site.az - o.z);
  }

  get falling(): boolean {
    return this.st === ST_CRACK || this.st === ST_FALL || this.cutBlocks > 0;
  }

  get down(): boolean {
    return this.st === ST_DOWN;
  }

  get state(): string {
    if (this.st === ST_STAND && this.cut >= 0) return this.cutBlocks > 0 ? 'top falling' : `cut ${Math.round(this.stumpY())} m up`;
    return ['standing', 'cracking', 'falling', 'down'][this.st];
  }

  /** Band index of a height (m above the base; above the trunk = the upper band). */
  bandOf(y: number): number {
    const Y = this.bandY;
    for (let k = this.nb - 1; k > 0; k--) if (y >= Y[k]) return k;
    return 0;
  }

  /** Pose of what rides band `band` (titan frame): D03's once that band moved, else the trunk's. */
  private poseOf(band: number): THREE.Matrix4 {
    return this.cut >= 0 && band >= this.cut ? this.bandPose[band] : this.pose;
  }

  private poseQOf(band: number): THREE.Quaternion {
    return this.cut >= 0 && band >= this.cut ? this.bandQ[band] : this.poseQ;
  }

  /** Does band `band` (or a limb socketed in it) ride a cut-off top? */
  private onTop(band: number): boolean {
    return this.cut >= 0 && band >= this.cut;
  }

  /** Height of the standing stump's top (m above the base; the whole trunk when uncut). */
  stumpY(): number {
    if (this.cut < 0) return TRUNK_TOP * this.site.H;
    let k = this.cut - 1;
    while (k > 0 && this.bandHidden[k]) k--;
    return this.bandY[k + 1];
  }

  // ─────────────────────────────── build (sliced) ───────────────────────────────
  /** Generator: yields between heavy steps (the host runs it inside ctx.tasks). `fallen` / `snapped` restore state. */
  *build(fallen: { dirX: number; dirZ: number; theta: number } | null, snapped: ReadonlySet<number>, cutSave: TitanCut | null = null, shed: ReadonlySet<number> | null = null): Generator<void, void, void> {
    const { ctx } = this.host;
    const s = this.site;
    const L = this.layout;
    const H = s.H;
    const seed = s.seed;
    // D03 bands: the foot (with the flare), the cut bands, the upper trunk; the crown is its own instance
    const C = TITANS.cut;
    const nCut = Math.max(1, Math.min(12, Math.round(C.bands) || 1));
    const lo = THREE.MathUtils.clamp(C.lo, 0.05, 0.6);
    const hi = THREE.MathUtils.clamp(C.hi, lo + 0.05, 0.8);
    this.bandY = [-0.03 * H, lo * H];
    for (let k = 1; k <= nCut; k++) this.bandY.push((lo + ((hi - lo) * k) / nCut) * H);
    this.bandY.push(TRUNK_TOP * H);
    this.nCut = nCut;
    const nb = (this.nb = this.bandY.length - 1);
    for (let k = 0; k <= nb; k++) {
      this.bandPose.push(new THREE.Matrix4());
      this.bandPrev.push(new THREE.Matrix4());
      this.bandQ.push(new THREE.Quaternion());
      this.bandCols.push([]);
    }
    this.bandHidden = new Uint8Array(nb + 1);
    this.limbBand = new Int16Array(L.limbs.length);
    this.limbLying = new Uint8Array(L.limbs.length);
    for (let i = 0; i < L.limbs.length; i++) this.limbBand[i] = this.bandOf(L.limbs[i].y);
    this.crownY = TRUNK_TOP * H + crownCap(L) * 0.25;
    // trunk bands (+ the ring / top decks they carry): splintered heartwood caps at every joint, hidden while it stands
    const rootAz = L.roots.map((r) => r.az);
    const geoBands: THREE.BufferGeometry[] = [];
    for (let k = 0; k < nb; k++) {
      const gb = new Geo();
      trunkBandGeo(gb, H, s.R0, rootAz, 48, 44, seed, this.bandY[k], this.bandY[k + 1], k > 0, k < nb - 1);
      for (const d of L.decks) if ((d.kind === 'ring' || d.kind === 'top') && this.bandOf(d.y) === k) deckGeo(gb, d, trunkRadius(s.R0, H, d.y), 0);
      geoBands.push(gb.toGeometry());
      if (k % 3 === 2) yield;
    }
    const gcr = new Geo();
    for (const b of L.blobs) if (b.limb < 0) blobGeo(gcr, b, 4, 1, seed + Math.round(b.y));
    const geoCrown = gcr.count ? gcr.toGeometry() : null;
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
    const all = [...geoBands, ...(geoCrown ? [geoCrown] : []), geoRoots, ...geoLimbs, ...recipes, ...(liftGeos ? [liftGeos.fixed, liftGeos.platform, liftGeos.cables] : [])];
    for (const g of all) {
      nv += g.getAttribute('position').count;
      ni += g.getIndex()!.count;
    }
    const maxInst = nb + 2 + geoLimbs.length + L.buildings.length + 5;
    const mesh = new THREE.BatchedMesh(maxInst, nv, ni, this.host.material);
    mesh.name = `titans.near.${s.key}`;
    mesh.userData.owner = 'titans';
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.sortObjects = false;
    const gidBands = geoBands.map((g) => mesh.addGeometry(g));
    const gidCrown = geoCrown ? mesh.addGeometry(geoCrown) : -1;
    const gidRoots = mesh.addGeometry(geoRoots);
    const gidLimbs = geoLimbs.map((g) => mesh.addGeometry(g));
    const gidRec = recipes.map((g) => mesh.addGeometry(g));
    // the unique geometries are copied into the batch: free them now
    for (const g of geoBands) g.dispose();
    geoCrown?.dispose();
    geoRoots.dispose();
    for (const g of geoLimbs) g.dispose();
    for (const gid of gidBands) {
      const id = mesh.addInstance(gid);
      mesh.setColorAt(id, this.tint);
      this.bandIds.push(id);
    }
    if (gidCrown >= 0) {
      this.crownId = mesh.addInstance(gidCrown);
      mesh.setColorAt(this.crownId, this.tint);
    }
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
      const on = deck ? deck.limb : -1;
      this.blds.push({
        id, rest, c: new THREE.Vector3(b.x, b.y + h / 2, b.z), half: new THREE.Vector3(b.s / 2, h / 2, b.s / 2), yaw: b.yaw,
        on, band: on >= 0 ? this.limbBand[on] : this.bandOf(b.y), free: null, col: null, gone: false,
      });
    }
    if (this.lift) this.liftBand = this.bandOf(this.lift.yBot);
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
    else if (cutSave) this.applyCut(cutSave);
    // buildings a tremor shook off (they lay in the forest: the city keeps its gaps)
    if (shed && !fallen) {
      for (const i of shed) {
        const b = this.blds[i];
        if (b && !b.gone) {
          this.hideBld(b);
          this.shedIdx.add(i);
        }
      }
    }
    // D03: what still stands can be cut
    this.registerD03();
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
    // trunk: frustum hulls (denser at the flare), one per cut band: each band's hulls are its D03 segment's colliders
    for (const a of this.bandCols) a.length = 0;
    const Y = this.bandY;
    const ys: number[] = [];
    for (const u of [-0.03, 0, 0.012, 0.03, 0.06, 0.1]) if (u * H < Y[1] - 10) ys.push(u * H);
    for (let k = 1; k < Y.length - 1; k++) ys.push(Y[k]);
    for (const u of [0.62, 0.8]) if (u * H > Y[Y.length - 2] + 20) ys.push(u * H);
    ys.push((TRUNK_TOP - 0.01) * H);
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
      const c = add(R.ColliderDesc.convexHull(pts));
      if (c) this.bandCols[this.bandOf((y0 + y1) / 2)]?.push(c.handle);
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
        const c = add(R.ColliderDesc.cylinder(4, d.r).setTranslation(0, d.y - 4, 0));
        if (c) this.bandCols[this.bandOf(d.y)]?.push(c.handle);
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
    for (const l of L.limbs) maxR = Math.max(maxR, len2(l.p2[0], l.p2[2]));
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

  // ─────────────────────────────── D03 cuts ───────────────────────────────
  /**
   * The standing trunk as ONE D03 structure: a segment per standing band (foot and upper trunk unbreakable: the base
   * is our own fell, a top shorter than its stump would hang off the hinge), the crown on top while it is still on
   * the tree. Each band's hulls + deck slabs are its segment's colliders.
   */
  private registerD03(): void {
    const C = this.host.ctx.collapse;
    if (!C || !TITANS.cut.on || this.st !== ST_STAND || this.st03 || !this.nb) return;
    // bands standing: below the cut, minus the ones blown out
    let top = this.cut >= 0 ? this.cut : this.nb;
    while (top > 0 && this.bandHidden[top - 1]) top--;
    if (top < 2) return; // the foot alone: nothing left to cut
    const s = this.site;
    const H = s.H;
    const T = TITANS.cut;
    const b0 = this.base(new THREE.Vector3());
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    this.segBand.length = 0;
    let mass = 0;
    for (let k = 0; k < top; k++) {
      const y0 = this.bandY[k], y1 = this.bandY[k + 1];
      const ym = (y0 + y1) / 2;
      const r = trunkRadius(s.R0, H, Math.max(0, k === 0 ? 0.25 * y1 : ym)) * 0.92;
      const m = T.density * Math.PI * r * r * (y1 - y0);
      mass += k > 0 ? m : 0;
      segs.push({
        center: new THREE.Vector3(b0.x, b0.y + ym, b0.z),
        half: new THREE.Vector3(r, (y1 - y0) / 2, r),
        mass: m,
        hp: k >= 1 && k <= this.nCut ? T.hp * (r / s.R0) * (r / s.R0) : Infinity,
        material: 'wood',
        write: this.d03Write,
        colliders: this.bandCols[k].length ? this.bandCols[k].slice() : undefined,
      });
      this.segBand.push(k);
      links.push({ a: k - 1, b: k, strength: 1 });
    }
    if (top === this.nb && this.crownId >= 0 && !this.bandHidden[this.nb]) {
      const cap = crownCap(this.layout);
      const cr = Math.max(20, cap * T.crown);
      segs.push({
        center: new THREE.Vector3(b0.x, b0.y + this.crownY, b0.z),
        half: new THREE.Vector3(cr, cr * 0.75, cr),
        mass: mass * 0.18,
        hp: Infinity,
        material: 'foliage',
        write: this.d03Write,
      });
      this.segBand.push(this.nb);
      links.push({ a: top - 1, b: segs.length - 1, strength: 1 });
    }
    try {
      this.st03 = C.register({
        name: `titan ${s.name}`, kind: 'tree', damageKind: 'tree', segments: segs, links, mode: 'kinematic', color: 0x6a4a32, debrisLook: 'wood',
        onFall: (members) => this.onCutFall(members),
        onLand: (p, energy) => this.onCutLand(p, energy),
        onRestore: () => this.onCutRestore(),
      });
    } catch (err) {
      console.warn('[titans] D03 registration failed', err);
      this.st03 = null;
    }
  }

  private dropD03(): void {
    const h = this.st03;
    this.st03 = null;
    if (!h) return;
    this.dropping = true;
    try {
      h.unregister();
    } catch {
      /* D03 gone */
    } finally {
      this.dropping = false;
    }
  }

  /** D03 → us: segment i's frame (LOCAL, no scale) or null (blown out). Stored as the band's pose in the titan frame. */
  private readonly d03Write = (i: number, m: THREE.Matrix4 | null): void => {
    const band = this.segBand[i];
    if (band === undefined || !this.mesh || this.dropping) return;
    if (!m) {
      this.hideBand(band);
      return;
    }
    const b0 = this.base(_v3);
    const ym = band === this.nb ? this.crownY : (this.bandY[band] + this.bandY[band + 1]) / 2;
    const P = this.bandPose[band];
    this.bandPrev[band].copy(P);
    // titan frame: T(−b0) · m · T(0, −ym, 0)
    P.copy(m);
    const e = P.elements;
    e[12] -= b0.x;
    e[13] -= b0.y;
    e[14] -= b0.z;
    P.multiply(_m.makeTranslation(0, -ym, 0));
    this.bandQ[band].setFromRotationMatrix(P);
    this.bandMoved = true;
  };

  /** A band is gone (blown out / its landed piece destroyed): it and whatever rides it. */
  private hideBand(band: number, quiet = false): void {
    if (this.bandHidden[band] || !this.mesh) return;
    this.bandHidden[band] = 1;
    const id = band === this.nb ? this.crownId : this.bandIds[band];
    if (id >= 0) this.mesh.setVisibleAt(id, false);
    for (const b of this.blds) if (!b.free && !b.gone && (b.on < 0 ? b.band === band : this.limbs[b.on]?.st === 0 && this.limbBand[b.on] === band)) this.hideBld(b);
    for (let i = 0; i < this.limbs.length; i++) if (this.limbs[i].st === 0 && this.limbBand[i] === band) this.hideLimb(i);
    if (!quiet && band > 0 && band < this.nb) {
      // splinters + dust where it was
      const b0 = this.base(_v3);
      const ym = (this.bandY[band] + this.bandY[band + 1]) / 2;
      _v.set(0, ym, 0).applyMatrix4(this.poseOf(band)).add(b0);
      this.host.dustAt(_v, trunkRadius(this.site.R0, this.site.H, ym) * 2.2, 10);
    }
  }

  /** A D03 block starts down (members = segment indices). */
  private onCutFall(members: number[]): void {
    let lo = Infinity;
    for (const i of members) {
      const b = this.segBand[i];
      if (b !== undefined && b < lo) lo = b;
    }
    if (!(lo < Infinity)) return;
    if (this.cut < 0 || lo < this.cut) this.cut = lo;
    this.cutBlocks++;
    this.cutMoving = lo;
    this.detachAcc = 0;
    const w = this.host.ctx.physics.world;
    // limbs riding the block: their colliders + D01 parts go (they ride the top down)
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.st !== 0 || this.limbBand[i] < lo) continue;
      for (const c of l.cols) if (c.isValid()) w.removeCollider(c, false);
      l.cols.length = 0;
      l.snapIn = -1;
      if (this.handle?.partHp && l.part < this.handle.partHp.length) this.handle.partHp[l.part] = 0;
      if (this.layout.limbs[i].strip) this.dropStrip();
    }
    for (const b of this.blds) {
      if (b.free || b.gone || !this.rides(b, lo)) continue;
      if (b.col?.isValid()) w.removeCollider(b.col, false);
      if (b.col) this.bldCols--;
      b.col = null;
    }
    if (this.lift && this.liftBand >= lo) {
      this.lift.cut();
      this.lift.dropStatic();
    }
    const yCut = this.stumpY();
    this.road?.cutAbove(yCut);
    this.host.cutStart(this, yCut);
  }

  /** Does building b ride band ≥ lo (its deck on the trunk, or a limb still on the tree socketed there)? */
  private rides(b: Bld, lo: number): boolean {
    if (b.on < 0) return b.band >= lo;
    return this.limbs[b.on]?.st === 0 && this.limbBand[b.on] >= lo;
  }

  /** A D03 block landed: what still rode it lets go, limbs get lying colliders, the host's show + persistence. */
  private onCutLand(_p: THREE.Vector3, energy: number): void {
    this.cutBlocks = Math.max(0, this.cutBlocks - 1);
    const lo = this.cutMoving;
    for (const b of this.blds) if (!b.free && !b.gone && this.rides(b, lo)) this.detachBld(b, true);
    this.lyingColliders(lo, false);
    let crown: THREE.Vector3 | null = null;
    if (this.crownId >= 0 && !this.bandHidden[this.nb] && this.onTop(this.nb)) {
      crown = new THREE.Vector3(0, this.crownY, 0).applyMatrix4(this.bandPose[this.nb]).add(this.base(_v3));
    }
    this.bandMoved = true;
    this.host.cutDown(this, crown, energy);
  }

  /** D03 put the structure back (D01 restore): the whole titan stands again (deferred out of D03's loop). */
  private onCutRestore(): void {
    if (this.cutRestorePending) return;
    this.cutRestorePending = true;
    queueMicrotask(() => {
      this.cutRestorePending = false;
      if (!this.mesh || (this.cut < 0 && this.cutBlocks === 0)) return;
      this.restore();
      this.host.cutRestored(this);
    });
  }

  /**
   * Fixed colliders for what lies in the forest (wreck body, titan frame): limbs that rode a cut top (lying capsules),
   * plus the trunk bands + crown when D03 is not there for them (a rebuilt cut titan).
   */
  private lyingColliders(lo: number, trunk: boolean): void {
    const wb = this.wreck;
    if (!wb) return;
    const { ctx } = this.host;
    const b0 = this.base(_v3);
    const w0 = wb.translation();
    const dx = b0.x - w0.x, dy = b0.y - w0.y, dz = b0.z - w0.z;
    const add = (desc: RAPIER.ColliderDesc | null) => {
      if (!desc) return;
      desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9);
      const c = ctx.physics.world.createCollider(desc, wb);
      ctx.physics.tag(c, { kind: 'building', material: 'wood' });
    };
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.st !== 0 || this.limbLying[i] || this.limbBand[i] < lo || this.bandHidden[this.limbBand[i]]) continue;
      this.limbLying[i] = 1;
      const P = this.bandPose[this.limbBand[i]];
      const L = this.layout.limbs[i];
      const r0 = _v.copy(l.root).applyMatrix4(P);
      const r1 = _v2.copy(l.tip).applyMatrix4(P);
      add(capsule(r0.x + dx, r0.y + dy, r0.z + dz, r1.x + dx, r1.y + dy, r1.z + dz, Math.max(4, (L.r0 + L.r1) * 0.5)));
    }
    if (!trunk) return;
    const s = this.site;
    for (let k = lo; k <= this.nb; k++) {
      if (this.bandHidden[k] || (k === this.nb && this.crownId < 0)) continue;
      const crown = k === this.nb;
      const ym = crown ? this.crownY : (this.bandY[k] + this.bandY[k + 1]) / 2;
      const r = crown ? Math.max(20, crownCap(this.layout) * TITANS.cut.crown) : trunkRadius(s.R0, s.H, ym) * 0.92;
      const hy = crown ? r * 0.75 : (this.bandY[k + 1] - this.bandY[k]) / 2;
      const P = this.bandPose[k];
      _v.set(0, ym, 0).applyMatrix4(P);
      add(R.ColliderDesc.cuboid(r, hy, r).setTranslation(_v.x + dx, _v.y + dy, _v.z + dz).setRotation(this.bandQ[k]));
    }
  }

  /** The saved cut (persistence): every moved band's pose, the blown-out bands. */
  cutSave(): TitanCut | null {
    if (this.cut < 0) return null;
    const poses: Record<number, number[]> = {};
    const hidden: number[] = [];
    for (let k = 0; k <= this.nb; k++) {
      if (this.bandHidden[k]) hidden.push(k);
      else if (k >= this.cut) poses[k] = this.bandPose[k].toArray();
    }
    const si = this.layout.strip?.limb ?? -1;
    return { nb: this.nb, band: this.cut, y: this.stumpY(), hidden, poses, strip: si >= 0 && this.limbBand[si] >= this.cut };
  }

  /** The pose of the cut-off top (titan frame) for the far bands: its lowest band's. */
  topPose(): THREE.Matrix4 | null {
    if (this.cut < 0) return null;
    for (let k = this.cut; k <= this.nb; k++) if (!this.bandHidden[k]) return this.bandPose[k];
    return null;
  }

  /** Rebuild a cut titan as it was left: the top lying where it landed (static), the stump standing. */
  private applyCut(c: TitanCut): void {
    if (c.nb !== this.nb || !(c.band > 0 && c.band <= this.nb)) return;
    this.cut = c.band;
    for (const k of c.hidden) if (k >= 0 && k <= this.nb) this.hideBand(k, true);
    for (let k = c.band; k <= this.nb; k++) {
      const a = c.poses[k];
      if (!a || a.length !== 16) continue;
      this.bandPose[k].fromArray(a);
      this.bandPrev[k].copy(this.bandPose[k]);
      this.bandQ[k].setFromRotationMatrix(this.bandPose[k]);
    }
    const w = this.host.ctx.physics.world;
    // the standing hulls of the moved bands go, the lying pieces get boxes
    for (let k = c.band; k < this.nb; k++) {
      for (const h of this.bandCols[k]) {
        const col = w.getCollider(h);
        if (col) w.removeCollider(col, false);
      }
      this.bandCols[k].length = 0;
    }
    for (let i = 0; i < this.limbs.length; i++) {
      const l = this.limbs[i];
      if (l.st !== 0 || this.limbBand[i] < c.band) continue;
      for (const col of l.cols) if (col.isValid()) w.removeCollider(col, false);
      l.cols.length = 0;
      if (this.handle?.partHp && l.part < this.handle.partHp.length) this.handle.partHp[l.part] = 0;
    }
    // the city on the top fell off on the way down
    for (const b of this.blds) if (!b.gone && this.rides(b, c.band)) this.hideBld(b);
    if (this.lift && this.liftBand >= c.band) {
      this.lift.cut();
      this.lift.dropStatic();
    }
    this.road?.cutAbove(c.y);
    this.lyingColliders(c.band, true);
  }

  /** Cut the trunk at `share` × H (D03 topple of that band toward dx, dz). The band index, -1 = nothing to cut. */
  cutAt(share: number, dx: number, dz: number): number {
    const h = this.st03;
    if (!this.ready || !h?.topple || this.st !== ST_STAND) return -1;
    let band = THREE.MathUtils.clamp(this.bandOf(share * this.site.H), 1, this.nCut);
    // a band that is still up (below an earlier cut)
    let seg = this.segBand.indexOf(band);
    while (band > 1 && (seg < 0 || !h.alive(seg))) seg = this.segBand.indexOf(--band);
    if (seg < 0 || !h.alive(seg) || seg >= this.segBand.length - 1) return -1;
    const l = len2(dx, dz) || 1;
    h.topple(_v.set(dx / l, 0, dz / l), { segment: seg });
    return band;
  }

  /** Height range (m) of band k. */
  bandRange(k: number): [number, number] {
    return [this.bandY[k] ?? 0, this.bandY[k + 1] ?? 0];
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
      const l = len2(dx, dz);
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
    const l = len2(dirX, dirZ) || 1;
    if (this.cut >= 0) {
      // a cut titan's stump: D03 blows out the band above the foot and topples the rest (our own fall, its scars and
      // landing tilt are planned for a whole trunk)
      const h = this.st03;
      const seg = this.segBand.indexOf(1);
      if (!h?.topple || seg < 0 || !h.alive(seg) || seg >= this.segBand.length - 1) return false;
      h.topple(_v.set(dirX / l, 0, dirZ / l), { segment: seg });
      return true;
    }
    // our own fall from here: D03 lets go of the trunk
    this.dropD03();
    this.dirX = dirX / l;
    this.dirZ = dirZ / l;
    const s = this.site;
    const H = s.H;
    this.boomed = false;
    let tip = TRUNK_TOP * H;
    for (const b of this.layout.blobs) if (b.limb < 0) tip = Math.max(tip, b.y + b.r * b.sy);
    this.tipR = tip;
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
    const l = len2(dirX, dirZ) || 1;
    this.dirX = dirX / l;
    this.dirZ = dirZ / l;
    this.axis.set(this.dirZ, 0, -this.dirX);
    this.pivot.set(this.dirX * this.site.R0 * 0.75, 0, this.dirZ * this.site.R0 * 0.75);
    this.theta = theta;
    this.thetaLand = theta;
    this.omega = 0;
    this.st = ST_DOWN;
    this.scarCut = true;
    this.dropD03();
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
    if (!this.ready || !l || l.st !== 0 || this.onTop(this.limbBand[i])) return false;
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
    _v.set(LP[0], LP[1], LP[2]).applyMatrix4(this.poseOf(this.limbBand[i])).add(b0);
    this.host.limbSnapped(this, i, _v);
    // limbs below may be torn off by it
    for (let k = 0; k < this.layout.limbs.length; k++) {
      const o = this.layout.limbs[k];
      if (k === i || this.limbs[k].st !== 0 || o.strip || o.y >= L.y || this.onTop(this.limbBand[k])) continue;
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
      const band = c.limb >= 0 ? this.limbBand[c.limb] : this.nb;
      if (this.bandHidden[band]) continue;
      _v.set(c.x, c.y, c.z).applyMatrix4(this.poseOf(band)).add(b0);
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
      if (l.st !== 0 || (l.strip && !allowStrip) || this.onTop(this.limbBand[i])) continue;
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
    return out.set(LP[0], LP[1], LP[2]).applyMatrix4(this.poseOf(this.limbBand[i] ?? 0)).add(this.base(_v3));
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, focus: THREE.Vector3): void {
    if (!this.ready || !this.mesh) return;
    this.frame++;
    this.lastDt = dt > 0 ? dt : this.lastDt;
    if (this.groanT > 0) this.groanT -= dt;
    const F = TITANS.fall;
    const H = this.site.H;
    let dirty = false;
    // D03 moved bands this frame (its update runs before ours: postVehicle −5 < 3)
    if (this.bandMoved) {
      this.bandMoved = false;
      dirty = true;
    }
    // a cut top on its way down: the city lets go past detachTilt, like on a whole fall
    if (this.cutBlocks > 0) {
      const q = this.bandQ[Math.min(this.nb, this.cutMoving)];
      const tilt = 2 * Math.acos(Math.min(1, Math.abs(q.w)));
      if (tilt > F.detachTilt) {
        this.detachAcc += dt * (1.5 + 3 * (tilt - F.detachTilt));
        while (this.detachAcc >= 0.05) {
          this.detachAcc -= 0.05;
          this.detachOneCut(this.cutMoving);
        }
      }
    }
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
      // the crown's outer leaves through the sound barrier (the tallest titans; D03's boom event: F11's double crack)
      if (!this.boomed && this.omega * this.tipR > F.boomSpeed) {
        this.boomed = true;
        const b0 = this.base(_v3);
        const tip = new THREE.Vector3(0, this.tipR, 0).sub(this.pivot).applyQuaternion(this.poseQ).add(this.pivot);
        const vel = new THREE.Vector3().crossVectors(_w.copy(this.axis), _v.copy(tip).sub(this.pivot)).multiplyScalar(this.omega);
        this.host.boom(this, tip.add(b0), vel);
      }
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
    const P = this.poseOf(this.limbBand[i]);
    const PQ = this.poseQOf(this.limbBand[i]);
    // current pose of the limb: trunk pose ∘ hinge (φ about the socket)
    _q.setFromAxisAngle(l.axis, l.phi);
    _q2.copy(PQ).multiply(_q);
    // centre now: pose(pivot + Rφ (c0 − pivot))
    const cNow = _v.copy(c0).sub(l.pivot).applyQuaternion(_q).add(l.pivot).applyMatrix4(P);
    // velocity: ω × r about the socket (hinge), plus the trunk's own swing
    const r = _v2.copy(cNow).sub(_w.copy(l.pivot).applyMatrix4(P));
    const wv = _v3.copy(l.axis).applyQuaternion(PQ).multiplyScalar(l.om);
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

  /** Detach one random building riding a D03 block (band ≥ lo). */
  private detachOneCut(lo: number): void {
    const cand = CAND;
    cand.length = 0;
    for (const b of this.blds) if (!b.free && !b.gone && this.rides(b, lo)) cand.push(b);
    if (cand.length) this.detachBld(cand[Math.floor(Math.random() * cand.length)]);
  }

  /** `still` = no inherited velocity (a block that just landed: its last pose step is the landing jitter). */
  private detachBld(b: Bld, still = false): void {
    // current pose (titan frame) of the building's centre and its velocity from the motion it rides
    const band = b.on >= 0 ? this.limbBand[b.on] : b.band;
    const M = this.bodyPose(b.on, _m2, b.band);
    const p = b.c.clone().applyMatrix4(M);
    const q = new THREE.Quaternion().setFromRotationMatrix(_m.extractRotation(M)).multiply(_q.setFromAxisAngle(UP, b.yaw));
    const v = new THREE.Vector3();
    const attached = b.on < 0 || this.limbs[b.on]?.st === 0;
    if (still) {
      /* it slides off where it lies */
    } else if (attached && this.onTop(band)) {
      // a D03 block carries it: its velocity from the block's last two poses
      _v.copy(b.c).applyMatrix4(this.bandPrev[band]);
      v.copy(p).sub(_v).multiplyScalar(1 / Math.max(1e-3, this.lastDt));
      if (!(v.lengthSq() < 400 * 400)) v.set(0, 0, 0);
    } else if (attached) {
      // the trunk's swing: ω × (p − pivot)
      v.crossVectors(_w.copy(this.axis).multiplyScalar(this.omega), _v.copy(p).sub(this.pivot));
    } else {
      const l = this.limbs[b.on];
      if (l.free) v.copy(l.free.v);
      else v.crossVectors(_w.copy(l.axis).applyQuaternion(this.poseQOf(band)).multiplyScalar(l.om), _v.copy(p).sub(_v2.copy(l.pivot).applyMatrix4(this.poseOf(band))));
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

  /** Building indices (into the layout's list) a tremor shook off: the host persists them (hidden on a rebuild). */
  readonly shedIdx = new Set<number>();
  private shedScore = new Float64Array(0);

  /**
   * A tremor (ASK-T3-mxpzxcjx: a giant, another titan or a big rock landed nearby). The canopy city sheds up to `n`
   * loose buildings, edge-most first and mostly on the side facing the blow ((ux, uz) = unit vector from the blow
   * toward this titan), each kicked outward off its deck at ~`kick` m/s (they rain down like on a fall); a limb already
   * wounded below `weak` × limbHp gives way. Only while the titan stands whole (a cut stump sheds what it still
   * carries). Returns the buildings that went.
   */
  shed(n: number, ux: number, uz: number, kick: number, weak: number): number {
    if (!this.ready || !this.mesh || this.st !== ST_STAND || this.cutBlocks > 0) return 0;
    // wounded limbs first (their houses go with them)
    const hp = this.handle?.partHp;
    if (hp && weak > 0) {
      for (let i = 0; i < this.limbs.length; i++) {
        const l = this.limbs[i];
        if (l.st !== 0 || this.layout.limbs[i].strip || l.part >= hp.length) continue;
        if (hp[l.part] < TITANS.limbHp * weak) this.snap(i);
      }
    }
    if (n <= 0 || !this.blds.length) return 0;
    if (this.shedScore.length < this.blds.length) this.shedScore = new Float64Array(this.blds.length);
    const sc = this.shedScore;
    let cands = 0;
    for (let i = 0; i < this.blds.length; i++) {
      const b = this.blds[i];
      sc[i] = -1;
      if (b.free || b.gone) continue;
      if (b.on >= 0 && this.limbs[b.on]?.st !== 0) continue;
      if (this.cut >= 0 && b.band >= this.cut) continue;
      const r = len2(b.c.x, b.c.z);
      if (r < 1) continue;
      // facing the blow: cos of the angle between the building's side and the direction to the blow (−u)
      const face = -(b.c.x * ux + b.c.z * uz) / r;
      sc[i] = r * (1 + 0.6 * face) * (0.75 + 0.5 * Math.random());
      cands++;
    }
    const want = Math.min(n, cands);
    const b0 = this.base(_v3);
    let went = 0;
    for (let k = 0; k < want; k++) {
      let best = -1;
      let bs = -1;
      for (let i = 0; i < this.blds.length; i++) {
        if (sc[i] > bs) {
          bs = sc[i];
          best = i;
        }
      }
      if (best < 0) break;
      sc[best] = -1;
      const b = this.blds[best];
      this.detachBld(b);
      const f = b.free;
      if (!f) continue;
      // off the deck's rim: outward from the trunk, a hop, and toward the blow (the wave jerks the ground away from
      // it, the decks lag behind)
      const r = len2(b.c.x, b.c.z) || 1;
      const sp = kick * (0.6 + 0.8 * Math.random());
      f.v.x += (b.c.x / r) * sp - ux * kick * 0.25;
      f.v.z += (b.c.z / r) * sp - uz * kick * 0.25;
      f.v.y += 1 + 2.5 * Math.random();
      this.shedIdx.add(best);
      went++;
      // dust where it tore off (the nearest few only: the dust pool is shared)
      if (went <= 4) {
        _v.copy(f.p).add(b0);
        this.host.dustAt(_v, Math.max(b.half.x, b.half.y) * 2.2, 3);
      }
    }
    if (went) {
      this.host.sfx('crack', _v.set(b0.x - ux * this.site.R0 * 2, b0.y + this.site.H * 0.6, b0.z - uz * this.site.R0 * 2), Math.min(this.site.H * 0.3, 200 + went * 60));
    }
    return went;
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

  /**
   * Pose matrix of what a part rides: the trunk (−1: band `band`'s pose) or limb i (attached → its socket band's
   * pose; hinged / free → its own).
   */
  private bodyPose(on: number, out: THREE.Matrix4, band = -1): THREE.Matrix4 {
    const l = on >= 0 ? this.limbs[on] : null;
    const P = this.poseOf(on >= 0 ? this.limbBand[on] : band);
    if (!l || l.st === 0) return out.copy(P);
    if (l.st === 1) {
      // trunk pose · T(pivot)·Rφ·T(−pivot)
      _q.setFromAxisAngle(l.axis, l.phi);
      out.makeTranslation(-l.pivot.x, -l.pivot.y, -l.pivot.z);
      _m.makeRotationFromQuaternion(_q).multiply(out);
      out.makeTranslation(l.pivot.x, l.pivot.y, l.pivot.z).multiply(_m);
      return out.premultiply(P);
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
    if (this.liftIds[0] >= 0) mesh.setMatrixAt(this.liftIds[0], this.poseOf(this.liftBand)); // gangways + gantry ride the trunk
    mesh.position.copy(this.base(_v3));
    mesh.updateMatrix();
    for (let k = 0; k < this.nb; k++) if (!this.bandHidden[k]) mesh.setMatrixAt(this.bandIds[k], this.poseOf(k));
    if (this.crownId >= 0 && !this.bandHidden[this.nb]) mesh.setMatrixAt(this.crownId, this.poseOf(this.nb));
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
        mesh.setMatrixAt(b.id, this.bodyPose(b.on, _m2, b.band).multiply(b.rest));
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
      if (b.free || b.gone || (this.cut >= 0 && this.rides(b, this.cut))) continue;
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
    // D03 lets go first (its landed pieces + colliders go with the structure; a fresh one is registered below)
    this.dropD03();
    this.cut = -1;
    this.cutBlocks = 0;
    this.bandHidden.fill(0);
    this.limbLying.fill(0);
    for (let k = 0; k <= this.nb; k++) {
      this.bandPose[k].identity();
      this.bandPrev[k].identity();
      this.bandQ[k].identity();
    }
    for (const id of this.bandIds) this.mesh.setVisibleAt(id, true);
    if (this.crownId >= 0) this.mesh.setVisibleAt(this.crownId, true);
    this.road?.cutAbove(Infinity);
    this.st = ST_STAND;
    this.theta = 0;
    this.omega = 0;
    this.contacts = 0;
    this.boomed = false;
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
    this.shedIdx.clear();
    // colliders: rebuild everything
    this.removeBodies();
    this.buildColliders();
    if (!this.handle) this.registerDamage();
    else if (this.handle.partHp) for (let i = 0; i < this.limbs.length; i++) if (this.limbs[i].part < this.handle.partHp.length) this.handle.partHp[this.limbs[i].part] = this.layout.limbs[i].strip ? Infinity : TITANS.limbHp;
    this.registerD03();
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
    this.dropD03();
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
