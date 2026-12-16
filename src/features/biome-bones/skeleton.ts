import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { compileBeforeShow } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { arcPoint, BK, BONE, BRIDGE_SPECIES, G0, skeletonLayout, type BoneDef, type SkeletonLayout } from '../../terrain/bones/kit';
import { bezierPath, GeoBuf, lin, skull as skullGeo, skullSocket, tube, vertebra as vertebraGeo } from '../../terrain/models/boneGeo';
import { BC } from './config';

/**
 * B17 · ONE skeleton at full detail near the player: every bone of its species layout (src/terrain/bones/kit.ts) posed
 * like W04 poses the far proxy (ABSOLUTE base, yaw, uniform scale), then DRAPED over the real ground (the spine keeps
 * its arches over the dunes, rib tips / feet / the skull sink into the ash where they land). ONE BatchedMesh (shared
 * vertebra + skull geometries, a unique tube per rib / tusk / leg / wing bone / deck slab), instance matrices in the
 * skeleton-relative frame (world axes, metres, origin = the base: the mesh sits at the base and the core shifts it).
 * Runtime per bone: hp, state (standing / falling / down / gone), the anim matrix A (current = A · rest), capsules
 * (rest frame) for the colliders the host streams, bells. Falls: `drop` (vertebrae, femurs: gravity + tumble, land on
 * the ground under them) and `fold` (ribs, wing bones: rotate about the end in the ground until they lie flat, the top
 * swinging over toward where it leans: the ribs fold IN). Bridge ribs ride their vertebra down instead.
 */

export interface SkelSite {
  /** 'g<num>' (W04 site) or 'b<i>_<j>' (Spine Bridge). */
  key: string;
  num: number;
  species: number;
  /** ABSOLUTE base, yaw (W04 convention: world = R_y(yaw) · model), uniform scale. */
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
  /** Shown within this camera distance (W04 hides its proxy there). */
  hide: number;
  name: string;
}

export const ST = { standing: 0, falling: 1, down: 2, gone: 3 } as const;
const AN = { none: 0, drop: 1, fold: 2, ride: 3 } as const;

export interface RBone {
  i: number;
  def: BoneDef;
  iid: number;
  rest: THREE.Matrix4;
  /** Anim matrix (rel frame): current = A · rest. */
  A: THREE.Matrix4;
  state: number;
  hp: number;
  maxHp: number;
  /** Capsules in the REST rel frame: [ax, ay, az, bx, by, bz, r] each; kind 1 = cuboid (deck): [cx, cy, cz, hx, hy, hz, yaw-free q index]. */
  caps: number[];
  box: boolean;
  /** Box colliders / slabs: the slab's "up" (thickness) direction (rel). */
  up: THREE.Vector3;
  /** The arena skull: a trimesh of its hollow shells instead of the balls (the balls stay for hits). */
  tri: boolean;
  /** World length (m) and a size for fx. */
  len: number;
  size: number;
  /** Bones that hang on this one (ribs, deck slabs, femur on tibia, wing bones on the humerus). */
  hangers: number[];
  anim: number;
  t: number;
  /** drop: rest centre (rel) + current centre + vertical speed + land y; fold: pivot + axis + max angle + duration. */
  c0: THREE.Vector3;
  c: THREE.Vector3;
  vy: number;
  landY: number;
  axis: THREE.Vector3;
  spin: number;
  thMax: number;
  T: number;
  /** ride: the bone whose A this one copies. */
  rideOf: number;
  bellT: number;
  /** Low-quality LOD: hidden while far (standing ribs only). */
  hidden: boolean;
  /** Colliders: built (true) at the current pose. */
  colOn: boolean;
  colDirty: boolean;
  chain: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _s = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _p3: [number, number, number] = [0, 0, 0];
const UP = new THREE.Vector3(0, 1, 0);
const _col = new THREE.Color();

/** Shared unit geometries (built once, copied into each batch). */
let VERT_GEO: THREE.BufferGeometry | null = null;
let SKULL_GEO: THREE.BufferGeometry | null = null;
let SKULL_HOLLOW: THREE.BufferGeometry | null = null;
function unitVert(): THREE.BufferGeometry {
  if (!VERT_GEO) {
    const b = new GeoBuf();
    vertebraGeo(b, 2, BONE.bone, BONE.shade);
    VERT_GEO = b.toGeometry();
  }
  return VERT_GEO;
}
function unitSkull(hollow: boolean): THREE.BufferGeometry {
  if (hollow) {
    if (!SKULL_HOLLOW) {
      const b = new GeoBuf();
      skullGeo(b, 2, BONE.bone, BONE.socket, true);
      SKULL_HOLLOW = b.toGeometry();
    }
    return SKULL_HOLLOW;
  }
  if (!SKULL_GEO) {
    const b = new GeoBuf();
    skullGeo(b, 2, BONE.bone, BONE.socket, false);
    SKULL_GEO = b.toGeometry();
  }
  return SKULL_GEO;
}

/** A one-instance batch of the bone material, drawn in the boot warm frames (the batching program + its shadow depth). */
export function boneWarmBatch(material: THREE.Material): THREE.BatchedMesh {
  const g = unitVert();
  const m = new THREE.BatchedMesh(1, g.getAttribute('position').count, g.getIndex()!.count, material);
  const id = m.addInstance(m.addGeometry(g));
  m.setColorAt(id, _col.setRGB(1, 1, 1));
  m.name = 'bones.warmup';
  m.userData.warmup = true;
  m.userData.noOriginShift = true;
  m.castShadow = true;
  m.receiveShadow = true;
  m.frustumCulled = false;
  m.visible = false;
  m.position.set(0, -900, 0);
  return m;
}

/** Host callbacks (the Skeletons manager). */
export interface SkelHost {
  ctx: GameContext;
  material: THREE.Material;
  /** A bone landed / broke (fx, sound, crush): position LOCAL (temp: copy it). */
  landed(sk: NearSkeleton, b: RBone, pos: THREE.Vector3, size: number): void;
  shattered(sk: NearSkeleton, b: RBone, pos: THREE.Vector3): void;
  chainStarted(sk: NearSkeleton, at: RBone): void;
}

export class NearSkeleton {
  readonly L: SkeletonLayout;
  readonly bones: RBone[] = [];
  mesh: THREE.BatchedMesh | null = null;
  /** Built and showing. */
  ready = false;
  /** Base: Y (world, never shifts); local x / z = abs − origin offset. */
  baseY = 0;
  /** Bounds in the rel frame (D01 bound, collider prefilter). */
  readonly min = new THREE.Vector3(Infinity, Infinity, Infinity);
  readonly max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  /** Falling bones (indices). */
  readonly moving: number[] = [];
  /** Pending chain falls: [bone, time left, chain id]. */
  readonly pending: number[] = [];
  chains = 0;
  chainCount: number[] = [];
  ribsLost = 0;
  vertsDown = 0;
  ruined = false;
  /** The Skull Arena's wrecks were dropped in (once per build). */
  hulks = false;
  /** Vertebrae whose legs all broke (no longer anchors). */
  readonly lostAnchor = new Set<number>();
  body: RAPIER.RigidBody | null = null;
  /** Capsule key (bone * 8 + k) → collider. */
  readonly cols = new Map<number, RAPIER.Collider>();
  private tint = 1;

  constructor(
    readonly host: SkelHost,
    readonly site: SkelSite,
  ) {
    this.L = skeletonLayout(site.species);
    this.tint = 0.92 + 0.14 * (((site.num * 0.6180339887) % 1 + 1) % 1);
  }

  get bridge(): boolean {
    return this.site.species === BRIDGE_SPECIES;
  }

  /** Local base x / z right now. */
  baseX(): number {
    return this.site.ax - this.host.ctx.origin.offset.x;
  }
  baseZ(): number {
    return this.site.az - this.host.ctx.origin.offset.z;
  }

  /** Model point → rel frame (yaw + scale; no drape). */
  private toRel(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const s = this.site.scale;
    const c = Math.cos(this.site.yaw);
    const sn = Math.sin(this.site.yaw);
    // R_y(yaw): x' = x cos + z sin, z' = −x sin + z cos
    return out.set((x * c + z * sn) * s, y * s, (-x * sn + z * c) * s);
  }

  /** Ground (rel y) under a rel x / z. */
  private ground(rx: number, rz: number): number {
    try {
      const h = this.host.ctx.world.groundHeightAt(rx + this.baseX(), rz + this.baseZ());
      return Number.isFinite(h) ? h - this.baseY : 0;
    } catch {
      return 0;
    }
  }

  /**
   * The build as a sliced job (ctx.tasks: return false = call again). Step 1: drape (ground samples), step 2: geometry
   * per bone in slices, step 3: the batch.
   */
  *build(): Generator<void, void, void> {
    const { L, site } = this;
    const s = site.scale;
    this.baseY = site.ay;
    const B = L.bones;
    // ── drape: per-vertebra ground offset (smoothed along the spine), per-point offsets for the rest ──
    const gModel = G0 * s;
    const dv = new Float64Array(B.length);
    const spineD: number[] = [];
    for (let k = 0; k < L.spine.length; k++) {
      const b = B[L.spine[k]];
      this.toRel(b.pts[0], b.pts[1], b.pts[2], _v);
      spineD.push(this.bridge ? 0 : this.ground(_v.x, _v.z) - gModel);
      if (k % 12 === 11) yield;
    }
    // smooth (±3) so arches keep their shape
    for (let k = 0; k < L.spine.length; k++) {
      let sum = 0;
      let n = 0;
      for (let j = Math.max(0, k - 3); j <= Math.min(L.spine.length - 1, k + 3); j++) {
        sum += spineD[j];
        n++;
      }
      dv[L.spine[k]] = n ? sum / n : 0;
    }
    if (this.bridge) {
      // the deck reference: the rim level = the mean ground at both abutments (the def levels the pad)
      const half = L.radius;
      this.toRel(-half - 90, 0, 0, _a);
      this.toRel(half + 90, 0, 0, _b);
      const ga = this.ground(_a.x, _a.z);
      const gb = this.ground(_b.x, _b.z);
      this.baseY += (ga + gb) / 2;
    }
    yield;
    const pointD = (x: number, y: number, z: number) => {
      this.toRel(x, y, z, _w);
      return this.ground(_w.x, _w.z) - gModel;
    };
    // others: hang on their bone's offset (ribs, decks), sample their own ground (skull, legs, tusks, fingers)
    for (let i = 0; i < B.length; i++) {
      const b = B[i];
      if (b.kind === BK.vert && !b.pre) continue;
      if (this.bridge) {
        dv[i] = 0;
        continue;
      }
      if (b.on >= 0 && B[b.on].kind === BK.vert) dv[i] = dv[b.on];
      else if (b.holds !== undefined && b.holds >= 0) dv[i] = dv[b.holds];
      else dv[i] = pointD(b.pts[0], b.pts[1], b.pts[2]);
      if (i % 16 === 15) yield;
    }
    // ── geometry per bone ──
    const geos: THREE.BufferGeometry[] = [];
    const geoOf: number[] = [];
    const shared: THREE.BufferGeometry[] = [unitVert(), unitSkull(site.species === 1)];
    const cBone = lin(BONE.bone, new THREE.Color());
    const cShade = lin(BONE.shade, new THREE.Color());
    const cOld = lin(BONE.old, new THREE.Color());
    const cRoad = lin(BONE.road, new THREE.Color());
    for (let i = 0; i < B.length; i++) {
      const b = B[i];
      const r: RBone = this.newBone(i, b);
      const d = dv[i];
      if (b.kind === BK.vert) {
        // rest matrix: centre + basis (X = tangent, Y = up-ish) + size
        this.toRel(b.pts[0], b.pts[1], b.pts[2], _a);
        _a.y += d;
        this.toRel(b.pts[3] - b.pts[0], b.pts[4] - b.pts[1], b.pts[5] - b.pts[2], _x).normalize();
        _y.copy(UP).addScaledVector(_x, -_x.dot(UP)).normalize();
        _z.crossVectors(_x, _y).normalize();
        _m.makeBasis(_x, _y, _z);
        _q.setFromRotationMatrix(_m);
        const rv = b.r0 * s;
        r.rest.compose(_a, _q, _s.set(rv, rv, rv));
        r.c0.copy(_a);
        r.len = rv * 3;
        r.size = rv * 2.4;
        r.caps.push(_a.x - _x.x * rv * 0.5, _a.y - _x.y * rv * 0.5, _a.z - _x.z * rv * 0.5, _a.x + _x.x * rv * 0.5, _a.y + _x.y * rv * 0.5, _a.z + _x.z * rv * 0.5, rv * 1.05);
        // the neural spine: a thinner capsule up (planes clip it)
        _b.copy(_a).addScaledVector(_y, rv * 0.8);
        _w.copy(_a).addScaledVector(_y, rv * 2.6).addScaledVector(_x, -rv * 0.5);
        r.caps.push(_b.x, _b.y, _b.z, _w.x, _w.y, _w.z, rv * 0.3);
        geoOf.push(-1);
      } else if (b.kind === BK.skull) {
        const dims = b.dims ?? [b.r0, b.r0 * 0.6, b.r0 * 0.5, 0];
        this.toRel(b.pts[0], b.pts[1], b.pts[2], _a);
        _a.y += d;
        this.toRel(b.pts[3] - b.pts[0], 0, b.pts[5] - b.pts[2], _x).normalize();
        _y.copy(UP);
        _z.crossVectors(_x, _y).normalize();
        _m.makeBasis(_x, _y, _z);
        _q.setFromRotationMatrix(_m);
        _q2.setFromAxisAngle(_x, dims[3] ?? 0);
        _q.premultiply(_q2);
        r.rest.compose(_a, _q, _s.set(dims[0] * s, dims[2] * s, dims[1] * s));
        r.c0.copy(_a);
        r.len = dims[0] * s;
        r.size = dims[0] * s * 0.6;
        r.tri = site.species === 1;
        // three balls: cranium, snout, back (rest frame)
        for (const [ox, rr] of [[-0.12, 0.34], [0.28, 0.22], [-0.32, 0.26]] as const) {
          _v.set(ox, 0, 0).applyMatrix4(r.rest);
          r.caps.push(_v.x, _v.y, _v.z, _v.x, _v.y + 0.01, _v.z, rr * Math.min(dims[1], dims[2]) * s * 1.6);
        }
        geoOf.push(-2);
      } else {
        // unique tube in the rel frame
        const buf = new GeoBuf();
        let path: THREE.Vector3[];
        if (b.kind === BK.arc) {
          path = bezierPath(b.pts, b.len * s > 300 ? 15 : 9);
          // drape: start rides its anchor (d), the far end goes to the ground under it (sunk)
          const n = path.length;
          const tipRel = this.toRel(path[n - 1].x, path[n - 1].y, path[n - 1].z, new THREE.Vector3());
          const grounded = !this.bridge;
          const tipGround = grounded ? this.ground(tipRel.x, tipRel.z) : 0;
          for (let k = 0; k < n; k++) {
            const t = k / (n - 1);
            const p = path[k];
            this.toRel(p.x, p.y, p.z, p);
            if (grounded) {
              const tipD = tipGround - (tipRel.y + d) - 22 * s;
              p.y += d + tipD * t * t;
            }
          }
        } else {
          // long bones / deck: straight a → b (the foot / far end goes to its ground)
          const a = this.toRel(b.pts[0], b.pts[1], b.pts[2], new THREE.Vector3());
          const e = this.toRel(b.pts[3], b.pts[4], b.pts[5], new THREE.Vector3());
          a.y += d;
          e.y += d;
          if (!this.bridge && b.kind === BK.long) {
            // feet: the lower end into the ground under it
            const lo = a.y < e.y ? a : e;
            const hi = lo === a ? e : a;
            if (b.on < 0 && b.role === 'leg') lo.y = this.ground(lo.x, lo.z) - 16 * s;
            if (b.role === 'beak') hi.y = Math.max(hi.y, this.ground(hi.x, hi.z) + 10 * s);
          }
          path = [];
          const n = b.kind === BK.deck ? 2 : 6;
          for (let k = 0; k < n; k++) path.push(new THREE.Vector3().lerpVectors(a, e, k / (n - 1)));
        }
        const col = b.role === 'leg' || b.role === 'tusk' || b.role === 'beak' ? cOld : b.role === 'deck' ? cRoad : (i % 3 ? cBone : cShade);
        if (b.kind === BK.deck) this.slab(buf, path[0], path[1], b.r0 * s, b.r1 * s, col);
        else {
          const big = b.len * s > 300;
          tube(buf, path, b.r0 * s, b.r1 * s, big ? 9 : 7, col, b.kind === BK.long ? 0.55 : 0.35, true, i);
        }
        const g = buf.toGeometry();
        geoOf.push(geos.length);
        geos.push(g);
        r.rest.identity();
        // pivot / centre
        r.c0.set(0, 0, 0);
        for (const p of path) r.c0.add(p);
        r.c0.multiplyScalar(1 / path.length);
        let len = 0;
        for (let k = 1; k < path.length; k++) len += path[k].distanceTo(path[k - 1]);
        r.len = len;
        r.size = Math.max(b.r0 * s * 2, len * 0.25);
        if (b.kind === BK.deck) {
          r.box = true;
          // cuboid: centre, half extents along (dir, up, side) + the dir (stored as the 2nd point)
          const a = path[0];
          const e = path[1];
          r.caps.push(a.x, a.y, a.z, e.x, e.y, e.z, b.r0 * s, b.r1 * s);
        } else {
          // capsules: 1 for straight bones, 3 along arcs
          const segs = b.kind === BK.arc ? 3 : 1;
          for (let k = 0; k < segs; k++) {
            const i0 = Math.round((k / segs) * (path.length - 1));
            const i1 = Math.round(((k + 1) / segs) * (path.length - 1));
            const rr = (b.r0 + (b.r1 - b.r0) * ((k + 0.5) / segs)) * s * 1.05;
            r.caps.push(path[i0].x, path[i0].y, path[i0].z, path[i1].x, path[i1].y, path[i1].z, rr);
          }
        }
        // fold pivot = the far end (in the ground), top = the attachment
        r.c.copy(path[path.length - 1]);
      }
      this.bones.push(r);
      if (i % 6 === 5) yield;
    }
    // the arena skull's eye sockets: crusts of fossil plate a truck can ram out
    const sk = L.skull >= 0 ? this.bones[L.skull] : null;
    if (sk && sk.tri) {
      for (const side of [0, 1] as const) {
        skullSocket(side, _a, _y);
        _a.applyMatrix4(sk.rest);
        _y.transformDirection(sk.rest);
        const Lk = (sk.def.dims?.[0] ?? 450) * s;
        _a.addScaledVector(_y, -Lk * 0.015);
        _x.crossVectors(_y, Math.abs(_y.y) > 0.9 ? _s.set(1, 0, 0) : UP).normalize();
        const half = Lk * 0.075;
        const a = _a.clone().addScaledVector(_x, -half);
        const e = _a.clone().addScaledVector(_x, half);
        const def: BoneDef = { kind: BK.deck, role: 'plate', pts: [], r0: Lk * 0.06, r1: Lk * 0.02, i: -1, on: L.skull, anchor: false, grounded: true, hp: 20000, len: half * 2 };
        const r = this.newBone(this.bones.length, def);
        r.box = true;
        r.up.copy(_y);
        const buf = new GeoBuf();
        this.slab(buf, a, e, def.r0, def.r1, lin(BONE.old, new THREE.Color()).multiplyScalar(0.85), r.up, false);
        geoOf.push(geos.length);
        geos.push(buf.toGeometry());
        r.c0.copy(_a);
        r.c.copy(_a);
        r.len = half * 2;
        r.size = half * 2;
        r.caps.push(a.x, a.y, a.z, e.x, e.y, e.z, def.r0, def.r1);
        this.bones.push(r);
      }
    }
    // hangers
    for (const r of this.bones) {
      const on = r.def.on;
      if (on >= 0 && on < this.bones.length) this.bones[on].hangers.push(r.i);
    }
    // bounds (rel)
    for (const r of this.bones) {
      const c = r.caps;
      const stride = r.box ? 8 : 7;
      for (let k = 0; k + stride <= c.length; k += stride) {
        const rr = r.box ? Math.max(c[k + 6], c[k + 7]) : c[k + 6];
        this.min.set(Math.min(this.min.x, c[k] - rr, c[k + 3] - rr), Math.min(this.min.y, c[k + 1] - rr, c[k + 4] - rr), Math.min(this.min.z, c[k + 2] - rr, c[k + 5] - rr));
        this.max.set(Math.max(this.max.x, c[k] + rr, c[k + 3] + rr), Math.max(this.max.y, c[k + 1] + rr, c[k + 4] + rr), Math.max(this.max.z, c[k + 2] + rr, c[k + 5] + rr));
      }
    }
    yield;
    // ── the batch ──
    let nv = 0;
    let ni = 0;
    for (const g of [...shared, ...geos]) {
      nv += g.getAttribute('position').count;
      ni += g.getIndex()!.count;
    }
    const mesh = new THREE.BatchedMesh(this.bones.length + 4, nv, ni, this.host.material);
    mesh.name = `bones.${site.key}`;
    mesh.userData.owner = 'bones';
    mesh.frustumCulled = false;
    mesh.castShadow = this.host.ctx.quality.level !== 'low';
    mesh.receiveShadow = true;
    mesh.sortObjects = false;
    const gidVert = mesh.addGeometry(shared[0]);
    const gidSkull = mesh.addGeometry(shared[1]);
    const gidU: number[] = [];
    for (let k = 0; k < geos.length; k++) {
      gidU.push(mesh.addGeometry(geos[k]));
      geos[k].dispose();
      if (k % 24 === 23) yield;
    }
    for (const r of this.bones) {
      const go = geoOf[r.i];
      const gid = go === -1 ? gidVert : go === -2 ? gidSkull : gidU[go];
      r.iid = mesh.addInstance(gid);
      const k = this.baseTint(r);
      mesh.setColorAt(r.iid, _col.setRGB(k, k * 0.985, k * 0.97));
      mesh.setMatrixAt(r.iid, r.rest);
      if (r.def.pre) r.state = ST.down;
    }
    mesh.position.set(this.baseX(), this.baseY, this.baseZ());
    mesh.visible = false;
    this.mesh = mesh;
    this.host.ctx.engine.scene.add(mesh);
    compileBeforeShow(this.host.ctx, [mesh]);
    this.ready = true;
  }

  /** A bone's instance tint (the flash multiplies it). */
  baseTint(r: RBone): number {
    return this.tint * (0.94 + 0.1 * (((r.i * 0.7548776662) % 1 + 1) % 1));
  }

  private newBone(i: number, def: BoneDef): RBone {
    const hp = def.hp;
    return {
      i,
      def,
      iid: -1,
      rest: new THREE.Matrix4(),
      A: new THREE.Matrix4(),
      state: ST.standing,
      hp,
      maxHp: hp,
      caps: [],
      box: false,
      up: new THREE.Vector3(0, 1, 0),
      tri: false,
      len: 0,
      size: 0,
      hangers: [],
      anim: AN.none,
      t: 0,
      c0: new THREE.Vector3(),
      c: new THREE.Vector3(),
      vy: 0,
      landY: 0,
      axis: new THREE.Vector3(1, 0, 0),
      spin: 0,
      thMax: 0,
      T: 1,
      rideOf: -1,
      bellT: -1e9,
      hidden: false,
      colOn: false,
      colDirty: true,
      chain: -1,
    };
  }

  /** A road slab from a to b (half width w, thickness t) with bone-white kerbs. */
  private slab(buf: GeoBuf, a: THREE.Vector3, b: THREE.Vector3, w: number, t: number, col: THREE.Color, up: THREE.Vector3 = UP, kerbs = true): void {
    _x.subVectors(b, a).normalize();
    _z.crossVectors(_x, up).normalize();
    _y.crossVectors(_z, _x).normalize();
    const base = buf.count;
    const corners: number[] = [];
    for (const e of [a, b]) {
      for (const [sz, sy] of [[-1, 1], [1, 1], [1, -1], [-1, -1]] as const) {
        corners.push(e.x + _z.x * w * sz + _y.x * t * 0.5 * sy - _y.x * t * 0.5, e.y + _z.y * w * sz + _y.y * t * 0.5 * sy - _y.y * t * 0.5, e.z + _z.z * w * sz + _y.z * t * 0.5 * sy - _y.z * t * 0.5);
      }
    }
    // 6 faces, flat normals (each face its own 4 vertices)
    const faces: [number[], THREE.Vector3, number][] = [
      [[0, 1, 5, 4], _y.clone(), 1],
      [[3, 7, 6, 2], _y.clone().negate(), 0.6],
      [[1, 2, 6, 5], _z.clone(), 0.85],
      [[0, 4, 7, 3], _z.clone().negate(), 0.85],
      [[0, 3, 2, 1], _x.clone().negate(), 0.8],
      [[4, 5, 6, 7], _x.clone(), 0.8],
    ];
    for (const [ids, n, shade] of faces) {
      const f0 = buf.count;
      for (const id of ids) {
        buf.pos.push(corners[id * 3], corners[id * 3 + 1], corners[id * 3 + 2]);
        buf.nrm.push(n.x, n.y, n.z);
        buf.col.push(col.r * shade, col.g * shade, col.b * shade);
      }
      buf.idx.push(f0, f0 + 1, f0 + 2, f0, f0 + 2, f0 + 3);
    }
    if (!kerbs) return;
    // kerbs: two bone-white posts rows (thin raised strips)
    const kb = lin(BONE.bone, _col);
    for (const sz of [-1, 1]) {
      const p0 = new THREE.Vector3().copy(a).addScaledVector(_z, sz * (w - 0.5)).addScaledVector(_y, 0.6);
      const p1 = new THREE.Vector3().copy(b).addScaledVector(_z, sz * (w - 0.5)).addScaledVector(_y, 0.6);
      tube(buf, [p0, p1], 0.45, 0.45, 4, kb, 0, true, base + sz);
    }
  }

  // ─────────────────────────────── runtime ───────────────────────────────

  /** Current world-rel centre of a bone (temp out). */
  centreOf(b: RBone, out: THREE.Vector3): THREE.Vector3 {
    if (b.def.kind === BK.vert || b.def.kind === BK.skull) out.copy(b.c0);
    else {
      // mean of its capsule ends
      const c = b.caps;
      out.set((c[0] + c[c.length - (b.box ? 5 : 4)]) / 2, (c[1] + c[c.length - (b.box ? 4 : 3)]) / 2, (c[2] + c[c.length - (b.box ? 3 : 2)]) / 2);
    }
    return out.applyMatrix4(b.A);
  }

  /** Distance from a rel point to a bone's capsules (minus radius; ≤ 0 = inside). */
  distTo(b: RBone, px: number, py: number, pz: number): number {
    const c = b.caps;
    const stride = b.box ? 8 : 7;
    let best = Infinity;
    for (let k = 0; k + stride <= c.length; k += stride) {
      _a.set(c[k], c[k + 1], c[k + 2]).applyMatrix4(b.A);
      _b.set(c[k + 3], c[k + 4], c[k + 5]).applyMatrix4(b.A);
      const r = b.box ? Math.max(c[k + 6], c[k + 7]) : c[k + 6];
      const dx = _b.x - _a.x;
      const dy = _b.y - _a.y;
      const dz = _b.z - _a.z;
      const l2 = dx * dx + dy * dy + dz * dz;
      let t = l2 > 1e-9 ? ((px - _a.x) * dx + (py - _a.y) * dy + (pz - _a.z) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = _a.x + dx * t - px;
      const qy = _a.y + dy * t - py;
      const qz = _a.z + dz * t - pz;
      const d = Math.sqrt(qx * qx + qy * qy + qz * qz) - r;
      if (d < best) best = d;
    }
    return best;
  }

  private write(b: RBone): void {
    if (!this.mesh || b.iid < 0) return;
    _m.multiplyMatrices(b.A, b.rest);
    this.mesh.setMatrixAt(b.iid, _m);
  }

  /** Hide a bone for good (shattered). */
  vanish(b: RBone): void {
    if (b.state === ST.gone) return;
    b.state = ST.gone;
    b.anim = AN.none;
    b.colDirty = true;
    if (this.mesh && b.iid >= 0) this.mesh.setVisibleAt(b.iid, false);
  }

  /** Start a vertebra / femur / deck drop (gravity + tumble, lands on the ground under it). */
  drop(b: RBone, delay = 0): void {
    if (b.state !== ST.standing) return;
    this.unhide(b);
    b.state = ST.falling;
    b.anim = AN.drop;
    b.t = -delay;
    b.vy = 0;
    this.centreOf(b, b.c);
    b.c0.copy(b.c);
    // the anim keeps the current A: A = T(c) · Rt · T(−c0) · A0 → store A0 in rest? keep it simple: A starts at I
    if (!isIdentity(b.A)) {
      _m.multiplyMatrices(b.A, b.rest);
      b.rest.copy(_m);
      b.A.identity();
    }
    b.landY = this.ground(b.c.x, b.c.z) + Math.max(2, b.size * 0.22);
    const a = Math.random() * Math.PI * 2;
    b.axis.set(Math.cos(a), 0, Math.sin(a));
    b.spin = (0.07 + Math.random() * 0.18) * (Math.random() < 0.5 ? -1 : 1);
    b.colDirty = true;
    if (!this.moving.includes(b.i)) this.moving.push(b.i);
    // what hangs on it: ribs fold, bridge ribs / decks ride, femurs on a tibia drop
    for (const h of b.hangers) {
      const hb = this.bones[h];
      if (hb.state !== ST.standing) continue;
      if (hb.def.kind === BK.deck || (this.bridge && hb.def.kind === BK.arc)) this.ride(hb, b);
      else if (hb.def.kind === BK.arc || (hb.def.kind === BK.long && hb.def.role === 'wing')) this.fold(hb, 0.2 + Math.random() * 0.45);
      else this.drop(hb, 0.1 + Math.random() * 0.2);
    }
  }

  /** A LOD-hidden bone that starts to move shows again. */
  private unhide(b: RBone): void {
    if (!b.hidden) return;
    b.hidden = false;
    if (this.mesh && b.iid >= 0) this.mesh.setVisibleAt(b.iid, true);
  }

  /** Ride another bone's fall (decks, bridge ribs): A follows it. */
  private ride(b: RBone, of: RBone): void {
    this.unhide(b);
    b.state = ST.falling;
    b.anim = AN.ride;
    b.rideOf = of.i;
    b.colDirty = true;
    if (!isIdentity(b.A)) {
      _m.multiplyMatrices(b.A, b.rest);
      b.rest.copy(_m);
      b.A.identity();
    }
    if (!this.moving.includes(b.i)) this.moving.push(b.i);
  }

  /** Fold an arc / wing bone about its end in the ground: the top swings over toward where it leans. */
  fold(b: RBone, delay = 0): void {
    if (b.state !== ST.standing) return;
    this.unhide(b);
    // pivot = the far end (b.c set at build), top = the first capsule start
    const P = b.c;
    _a.set(b.caps[0], b.caps[1], b.caps[2]);
    const vx = _a.x - P.x;
    const vy = _a.y - P.y;
    const vz = _a.z - P.z;
    const hl = Math.sqrt(vx * vx + vz * vz);
    if (hl < 1e-3 || vy <= 0) {
      this.drop(b, delay);
      return;
    }
    b.state = ST.falling;
    b.anim = AN.fold;
    b.t = -delay;
    b.axis.set(vz / hl, 0, -vx / hl);
    b.thMax = Math.atan2(vy, hl) + 0.06;
    const L = Math.sqrt(vx * vx + vy * vy + vz * vz);
    b.T = Math.min(11, Math.max(2.4, Math.sqrt((2 * L) / Math.max(1, BC.gravity)) * 0.9));
    b.colDirty = true;
    if (!this.moving.includes(b.i)) this.moving.push(b.i);
    for (const h of b.hangers) {
      const hb = this.bones[h];
      if (hb.state === ST.standing) this.fold(hb, 0.15 + Math.random() * 0.3);
    }
  }

  /** Per-frame anims (game dt). Returns true while anything moves. */
  step(dt: number): boolean {
    const g = BC.gravity;
    for (let k = 0; k < this.moving.length; k++) {
      const b = this.bones[this.moving[k]];
      if (b.state !== ST.falling) {
        this.moving.splice(k--, 1);
        continue;
      }
      b.t += dt;
      if (b.t < 0) continue;
      if (b.anim === AN.drop) {
        b.vy -= g * dt;
        b.c.y += b.vy * dt;
        let landed = false;
        if (b.c.y <= b.landY) {
          b.c.y = b.landY;
          landed = true;
        }
        _q.setFromAxisAngle(b.axis, b.spin * b.t * (1 + b.t * 0.15));
        _m.makeTranslation(-b.c0.x, -b.c0.y, -b.c0.z);
        _m2.makeRotationFromQuaternion(_q);
        _m2.multiply(_m);
        _m.makeTranslation(b.c.x, b.c.y, b.c.z);
        b.A.multiplyMatrices(_m, _m2);
        this.write(b);
        if (landed) this.land(b, b.c);
      } else if (b.anim === AN.fold) {
        const f = Math.min(1, b.t / b.T);
        const th = b.thMax * f * f;
        _q.setFromAxisAngle(b.axis, th);
        _m.makeTranslation(-b.c.x, -b.c.y, -b.c.z);
        _m2.makeRotationFromQuaternion(_q);
        _m2.multiply(_m);
        _m.makeTranslation(b.c.x, b.c.y, b.c.z);
        b.A.multiplyMatrices(_m, _m2);
        this.write(b);
        if (f >= 1) {
          _v.set(b.caps[0], b.caps[1], b.caps[2]).applyMatrix4(b.A);
          this.land(b, _v);
        }
      } else if (b.anim === AN.ride) {
        const of = this.bones[b.rideOf];
        if (!of) {
          b.state = ST.down;
          continue;
        }
        b.A.copy(of.A);
        this.write(b);
        if (of.state !== ST.falling) {
          b.state = of.state === ST.gone ? ST.down : of.state;
          b.anim = AN.none;
          b.colDirty = true;
        }
      }
    }
    return this.moving.length > 0;
  }

  private land(b: RBone, at: THREE.Vector3): void {
    b.state = ST.down;
    b.anim = AN.none;
    b.colDirty = true;
    if (b.def.kind === BK.vert) this.vertsDown++;
    _v.copy(at);
    _v.x += this.baseX();
    _v.y += this.baseY;
    _v.z += this.baseZ();
    this.host.landed(this, b, _v, b.size);
  }

  /** Re-apply a persisted pose (rebuild after a trip away). */
  restorePose(b: RBone, state: number, A: ArrayLike<number> | null): void {
    if (state === ST.gone) {
      this.vanish(b);
      return;
    }
    if (A) {
      b.A.fromArray(A);
      this.write(b);
    }
    b.state = ST.down;
    b.colDirty = true;
    if (b.def.kind === BK.vert) this.vertsDown++;
  }

  /** LOCAL point of a rel point (out). */
  toLocal(rel: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.set(rel.x + this.baseX(), rel.y + this.baseY, rel.z + this.baseZ());
  }

  /** Rel point of a LOCAL point (out). */
  toRelLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x - this.baseX(), y - this.baseY, z - this.baseZ());
  }

  // ─────────────────────────────── colliders (the host picks which) ───────────────────────────────

  ensureBody(): RAPIER.RigidBody | null {
    if (this.body) return this.body;
    const world = this.host.ctx.physics.world;
    if (!world) return null;
    const desc = R.RigidBodyDesc.fixed().setTranslation(this.baseX(), this.baseY, this.baseZ());
    this.body = world.createRigidBody(desc);
    return this.body;
  }

  /** Make collider `key` (bone · 8 + capsule k) for the current pose. */
  addCollider(b: RBone, k: number): void {
    const body = this.ensureBody();
    if (!body) return;
    const key = b.i * 8 + k;
    if (this.cols.has(key)) return;
    const c = b.caps;
    const stride = b.box ? 8 : 7;
    const o = k * stride;
    _a.set(c[o], c[o + 1], c[o + 2]).applyMatrix4(b.A);
    _b.set(c[o + 3], c[o + 4], c[o + 5]).applyMatrix4(b.A);
    // body-relative: the body sits at the base (rel origin) but the core shifts it with the origin, so read its translation
    const bt = body.translation();
    const ox = this.baseX() - bt.x;
    const oy = this.baseY - bt.y;
    const oz = this.baseZ() - bt.z;
    _v.subVectors(_b, _a);
    const len = _v.length();
    let desc: RAPIER.ColliderDesc;
    if (b.tri) {
      // the hollow skull: both shells as one trimesh (cars drive in through the back, hit the walls inside)
      const g = unitSkull(true);
      const P = g.getAttribute('position');
      const I = g.getIndex()!;
      const verts = new Float32Array(P.count * 3);
      _m.multiplyMatrices(b.A, b.rest);
      for (let i = 0; i < P.count; i++) {
        _w.set(P.getX(i), P.getY(i), P.getZ(i)).applyMatrix4(_m);
        verts[i * 3] = _w.x + ox;
        verts[i * 3 + 1] = _w.y + oy;
        verts[i * 3 + 2] = _w.z + oz;
      }
      const idx = new Uint32Array(I.count);
      for (let i = 0; i < I.count; i++) idx[i] = I.getX(i);
      desc = R.ColliderDesc.trimesh(verts, idx, R.TriMeshFlags.FIX_INTERNAL_EDGES).setCollisionGroups(groups(G.WORLD)).setFriction(0.85);
      try {
        const col = this.host.ctx.physics.world.createCollider(desc, body);
        this.host.ctx.physics.tag(col, { kind: 'building', material: 'rock', id: b.i, data: { bones: this.site.key } });
        this.cols.set(key, col);
      } catch {
        /* degenerate */
      }
      return;
    }
    if (b.box) {
      const dir = len > 1e-6 ? _v.multiplyScalar(1 / len) : _v.set(1, 0, 0);
      _x.copy(dir);
      _w.copy(b.up).transformDirection(b.A);
      _z.crossVectors(_x, _w).normalize();
      _y.crossVectors(_z, _x).normalize();
      _m.makeBasis(_x, _y, _z);
      _q.setFromRotationMatrix(_m);
      desc = R.ColliderDesc.cuboid(len * 0.52, c[o + 7] * 0.5, c[o + 6]);
      // centre: the slab hangs below the a → b line by half its thickness
      _w.addVectors(_a, _b).multiplyScalar(0.5).addScaledVector(_y, -c[o + 7] * 0.5);
    } else {
      const r = Math.max(0.5, c[o + 6]);
      if (len < 0.05) {
        desc = R.ColliderDesc.ball(r);
        _q.identity();
      } else {
        _q.setFromUnitVectors(UP, _v.multiplyScalar(1 / len));
        desc = R.ColliderDesc.capsule(len / 2, r);
      }
      _w.addVectors(_a, _b).multiplyScalar(0.5);
    }
    desc
      .setTranslation(_w.x + ox, _w.y + oy, _w.z + oz)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setCollisionGroups(groups(G.WORLD))
      .setFriction(0.85);
    try {
      const col = this.host.ctx.physics.world.createCollider(desc, body);
      this.host.ctx.physics.tag(col, { kind: 'building', material: 'rock', id: b.i, data: { bones: this.site.key } });
      this.cols.set(key, col);
    } catch {
      /* degenerate */
    }
  }

  removeCollider(key: number): void {
    const col = this.cols.get(key);
    if (!col) return;
    this.cols.delete(key);
    try {
      const w = this.host.ctx.physics.world;
      if (w.colliders.contains(col.handle)) w.removeCollider(col, true);
    } catch {
      /* gone */
    }
  }

  /** Capsule count of a bone. */
  capCount(b: RBone): number {
    if (b.tri) return 1;
    return Math.floor(b.caps.length / (b.box ? 8 : 7));
  }

  dispose(): void {
    for (const key of [...this.cols.keys()]) this.removeCollider(key);
    if (this.body) {
      this.host.ctx.physics.removeBody(this.body);
      this.body = null;
    }
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
      this.mesh = null;
    }
    this.ready = false;
  }
}

function isIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  return e[0] === 1 && e[5] === 1 && e[10] === 1 && e[15] === 1 && e[12] === 0 && e[13] === 0 && e[14] === 0 && e[1] === 0 && e[2] === 0 && e[4] === 0 && e[6] === 0 && e[8] === 0 && e[9] === 0;
}

/** Arc point helper re-export for the host (skull arena, fly lines). */
export function layoutPoint(L: SkeletonLayout, b: number, t: number, out: [number, number, number] = _p3): [number, number, number] {
  const def = L.bones[b];
  if (def.kind === BK.arc) return arcPoint(def.pts, t, out);
  out[0] = def.pts[0] + (def.pts[3] - def.pts[0]) * t;
  out[1] = def.pts[1] + (def.pts[4] - def.pts[1]) * t;
  out[2] = def.pts[2] + (def.pts[5] - def.pts[2]) * t;
  return out;
}
