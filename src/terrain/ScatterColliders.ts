import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../config';
import { G, groups, RAPIER as R } from '../core/Physics';
import type { GameContext } from '../game/contracts';
import { MODEL_KEYS, MODEL_RECIPES, ST, ST_COUNT, ST_MAT, type ScatterData } from './gen/scatterTypes';
import { buildRecipe } from './models/recipe';
import type { ScatterRenderer } from './Scatter';
import * as M from './scatterModels';
import { BEHAVIOUR, COLLIDER_TYPES } from './scatterRules';
import { len2, len3 } from '../core/math';

/**
 * W03-b · static colliders for the scatter around the focus (the player): trunks for trees, palms and wind turbines,
 * boxes for farmhouses, barns, houses, cabins and box-collider biome models, convex hulls for boulders, crystals and
 * hull-collider biome models. G.WORLD, tagged `staticProp` (impact sounds by material, the camera looks through them),
 * planes excluded (they keep terrain.hitTrees). Built progressively (≤ buildsPerFrame) within an adaptive radius that
 * keeps the count under the quality cap; removed when out of range, broken or regenerated.
 *
 * A hard hit (Δv = contact impulse / the hitter's mass > breakDv × toughness) breaks the thing by its BreakMode and
 * gives the hitter back part of the momentum it lost (it ploughs through a pine, a farmhouse nearly stops it); a
 * softer hit on a bouncy thing (restitution, Max combine) makes it wobble. Parentless colliders are shifted by core on
 * originShift; records keep ABSOLUTE positions.
 */

const CH = 128;
const ck = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);
const ik = (t: number, i: number) => t * 65536 + i;
const HITS = 32;

/** `ColliderTag.data` of a scatter collider. */
export interface ScatterColTag {
  scatterCol: true;
  rec: ColRec;
}

interface ColRec {
  cx: number;
  cz: number;
  t: number;
  i: number;
  /** The chunk data it was built from (a regenerated chunk rebuilds). */
  data: ScatterData;
  collider: RAPIER.Collider;
  /** ABSOLUTE base. */
  ax: number;
  az: number;
  seen: number;
  hitT: number;
  alive: boolean;
  tag: ScatterColTag;
}

/** A type's shape at scale 1 (model space): bounds + up to 48 hull points. */
interface TypeShape {
  min: THREE.Vector3;
  max: THREE.Vector3;
  hull: Float32Array | null;
}

/** Legacy geometries used for box / hull shapes (the drawn copies live in the scatter buckets). */
const LEGACY_SHAPE: Partial<Record<number, () => THREE.BufferGeometry>> = {
  [ST.farmhouse]: M.farmhouseGeometry,
  [ST.barn]: M.barnGeometry,
  [ST.house]: M.houseGeometry,
  [ST.cabin]: M.cabinGeometry,
  [ST.boulder]: () => M.rockGeometry(true),
};

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _push = new THREE.Vector3();
const _rv = new THREE.Vector3(); // Rapier getter targets (no per-frame garbage)
const _rt = new THREE.Vector3();

export class ScatterColliders {
  private recs = new Map<number, Map<number, ColRec>>();
  private count = 0;
  private scan = 0;
  private frame = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private backlog = false;
  private effR = 70;
  private shapes: (TypeShape | null | undefined)[] = [];
  private hullBuf = new Float32Array(48 * 3);
  private hits: { rec: ColRec | null; other: number; force: number }[] = [];
  private nHits = 0;
  private imp = { x: 0, y: 0, z: 0 };
  private offStep: (() => void) | null = null;
  private clock = 0;
  stats = { colliders: 0, built: 0, removed: 0, broken: 0, wobbles: 0, radius: 0, hits: 0 };

  constructor(
    private ctx: GameContext,
    private renderer: ScatterRenderer,
  ) {
    for (let k = 0; k < HITS; k++) this.hits.push({ rec: null, other: -1, force: 0 });
    this.effR = CONFIG.terrain.scatter.colliders.radius;
    this.offStep = ctx.physics.onPostStep((dt) => this.postStep(dt));
    renderer.onGone = (cx, cz, t, i) => this.drop(cx, cz, t, i);
  }

  get size(): number {
    return this.count;
  }

  /** Build / drop colliders around the focus (ABSOLUTE). Cheap when the focus stands still (scan every few frames). */
  update(fx: number, fz: number, offX: number, offZ: number): void {
    const C = CONFIG.terrain.scatter.colliders;
    if (!C.on) {
      if (this.count) this.clear();
      return;
    }
    this.frame++;
    const moved = !(Math.abs(fx - this.lastX) < 8 && Math.abs(fz - this.lastZ) < 8);
    if (!moved && !this.backlog && this.frame % Math.max(1, C.scanEvery) !== 0) return;
    this.lastX = fx;
    this.lastZ = fz;
    const scan = ++this.scan;
    const max = C.max[this.ctx.quality.level] ?? 130;
    const rad = Math.min(C.radius, this.effR);
    const r2 = rad * rad;
    let builds = 0;
    let want = 0;
    this.backlog = false;
    const c0 = Math.floor((fx - rad) / CH), c1 = Math.floor((fx + rad) / CH);
    const r0 = Math.floor((fz - rad) / CH), r1 = Math.floor((fz + rad) / CH);
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const D = this.renderer.dataAt(cx, cz);
        if (!D) continue;
        const qx = Math.max(cx * CH, Math.min(fx, cx * CH + CH)) - fx;
        const qz = Math.max(cz * CH, Math.min(fz, cz * CH + CH)) - fz;
        if (qx * qx + qz * qz > r2) continue;
        const key = ck(cx, cz);
        let map = this.recs.get(key);
        for (const t of COLLIDER_TYPES) {
          const cnt: number = D.counts[t];
          if (!cnt) continue;
          const off: number = D.offsets[t];
          const keep = this.renderer.keepOf(t);
          const M2 = D.mats;
          for (let i = 0; i < cnt; i++) {
            if (D.ranks[off + i] >= keep) break; // ranks ascend: the rest are not drawn
            const o = (off + i) * ST_MAT;
            if (M2[o] === 0 && M2[o + 5] === 0 && M2[o + 10] === 0) continue; // gone
            const dx = cx * CH + M2[o + 12] - fx;
            const dz = cz * CH + M2[o + 14] - fz;
            if (dx * dx + dz * dz > r2) continue;
            want++;
            const k = ik(t, i);
            let rec = map?.get(k);
            if (rec && rec.data !== D) {
              this.removeRec(rec, map!);
              rec = undefined;
            }
            if (rec) {
              rec.seen = scan;
              continue;
            }
            if (this.count >= max) continue;
            if (builds >= C.buildsPerFrame) {
              this.backlog = true;
              continue;
            }
            rec = this.build(cx, cz, t, i, D, o, offX, offZ) ?? undefined;
            if (!rec) continue;
            builds++;
            rec.seen = scan;
            if (!map) {
              map = new Map();
              this.recs.set(key, map);
            }
            map.set(k, rec);
          }
        }
      }
    }
    // out of range / gone / chunk forgotten
    for (const [key, map] of this.recs) {
      for (const rec of map.values()) if (rec.seen !== scan) this.removeRec(rec, map);
      if (!map.size) this.recs.delete(key);
    }
    // keep the count under the cap: shrink the radius in dense forests, grow it back in the open
    if (want > max) this.effR = Math.max(25, rad * Math.sqrt(max / want) * 0.95);
    else if (want < 0.7 * max && this.effR < C.radius) this.effR = Math.min(C.radius, this.effR * 1.1 + 2);
    this.stats.colliders = this.count;
    this.stats.radius = Math.round(rad);
  }

  /** The 'contact' listener (Terrain): a contact force on one of ours. Processed after the step (postStep). */
  onContact(tag: ScatterColTag, otherHandle: number, force: number): void {
    if (!tag.rec.alive || this.nHits >= HITS) return;
    const h = this.hits[this.nHits++];
    h.rec = tag.rec;
    h.other = otherHandle;
    h.force = force;
  }

  /** After each physics step (every contact listener has run): break or wobble what was hit. */
  private postStep(dt: number): void {
    this.clock += dt;
    if (!this.nHits) return;
    const C = CONFIG.terrain.scatter.colliders;
    const world = this.ctx.physics.world;
    const off = this.ctx.origin.offset;
    const n = this.nHits;
    this.nHits = 0;
    for (let k = 0; k < n; k++) {
      const h = this.hits[k];
      const rec = h.rec;
      h.rec = null;
      if (!rec || !rec.alive) continue;
      const other = world.getCollider(h.other);
      const body = other?.parent();
      if (!body || !body.isDynamic()) continue;
      const m = body.mass();
      if (!(m > 0)) continue;
      const dv = (h.force * dt) / m;
      const beh = BEHAVIOUR[rec.t];
      const v = body.linvel(_rv);
      const p = body.translation(_rt);
      // pushed from the hitter toward the thing (horizontal)
      let px = rec.ax - off.x - p.x;
      let pz = rec.az - off.z - p.z;
      let pl = len2(px, pz);
      if (pl < 1e-3) {
        px = v.x;
        pz = v.z;
        pl = len2(px, pz) || 1;
      }
      px /= pl;
      pz /= pl;
      this.stats.hits++;
      if (beh.breaks !== 'none' && dv >= C.breakDv * beh.tough && m * dv >= C.breakMomentum * beh.tough) {
        const speed = dv + len3(v.x, v.y, v.z);
        _push.set(px * speed, 0, pz * speed);
        if (this.renderer.breakInstance(rec.cx, rec.cz, rec.t, rec.i, speed, _push, off.x, off.z)) {
          this.stats.broken++;
          // it gave way: the hitter keeps part of the momentum it lost
          const j = m * dv * beh.through;
          this.imp.x = px * j;
          this.imp.y = 0;
          this.imp.z = pz * j;
          body.applyImpulse(this.imp, true);
        }
      } else if (beh.bounce > 0 && dv > 1.5 && this.clock - rec.hitT > 0.25) {
        rec.hitT = this.clock;
        this.renderer.wobbleInstance(rec.cx, rec.cz, rec.t, rec.i, 0.05 + 0.02 * dv);
        this.stats.wobbles++;
      }
    }
  }

  private build(cx: number, cz: number, t: number, i: number, D: ScatterData, o: number, offX: number, offZ: number): ColRec | null {
    const C = CONFIG.terrain.scatter.colliders;
    const beh = BEHAVIOUR[t];
    const M2 = D.mats;
    const bx = cx * CH + M2[o + 12];
    const by = M2[o + 13];
    const bz = cz * CH + M2[o + 14];
    const sxz = len2(M2[o], M2[o + 2]) || 1;
    const sy = len3(M2[o + 4], M2[o + 5], M2[o + 6]) || 1;
    let desc: RAPIER.ColliderDesc | null = null;
    if (beh.collider === 'trunk') {
      const r = Math.max(0.12, beh.trunkR * sxz);
      const hh = Math.max(0.5, beh.trunkH * sy) * 0.5;
      desc = R.ColliderDesc.cylinder(hh, r).setTranslation(bx - offX, by + hh, bz - offZ);
    } else {
      const sh = this.shape(t);
      if (!sh) return null;
      _m.fromArray(M2, o);
      if (beh.collider === 'hull' && sh.hull) {
        // hull points through the instance's rotation + scale (Rapier shapes can't scale)
        const src = sh.hull;
        const np = src.length / 3;
        const buf = this.hullBuf.length >= src.length ? this.hullBuf : (this.hullBuf = new Float32Array(src.length));
        _m.setPosition(0, 0, 0);
        for (let k = 0; k < np; k++) {
          _v.set(src[k * 3], src[k * 3 + 1], src[k * 3 + 2]).applyMatrix4(_m);
          buf[k * 3] = _v.x;
          buf[k * 3 + 1] = _v.y;
          buf[k * 3 + 2] = _v.z;
        }
        desc = R.ColliderDesc.convexHull(buf.length === src.length ? buf : buf.subarray(0, src.length));
        if (desc) desc.setTranslation(bx - offX, by, bz - offZ);
        _m.fromArray(M2, o);
      }
      if (!desc) {
        // the bounds box, centred and turned like the instance
        _c.addVectors(sh.min, sh.max).multiplyScalar(0.5);
        const ex = len3(M2[o], M2[o + 1], M2[o + 2]) || 1;
        const ey = sy;
        const ez = len3(M2[o + 8], M2[o + 9], M2[o + 10]) || 1;
        const hx = Math.max(0.1, ((sh.max.x - sh.min.x) / 2) * ex);
        const hy = Math.max(0.1, ((sh.max.y - sh.min.y) / 2) * ey);
        const hz = Math.max(0.1, ((sh.max.z - sh.min.z) / 2) * ez);
        _m.setPosition(0, 0, 0);
        _c.applyMatrix4(_m); // centre offset through rotation + scale
        _r.extractRotation(_m);
        _q.setFromRotationMatrix(_r);
        desc = R.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(bx - offX + _c.x, by + _c.y, bz - offZ + _c.z)
          .setRotation(_q);
      }
    }
    desc
      .setCollisionGroups(groups(G.WORLD, G.ALL & ~G.PLANE & ~G.WORLD))
      .setFriction(0.7)
      .setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(C.eventForce);
    if (beh.bounce > 0) desc.setRestitution(beh.bounce).setRestitutionCombineRule(R.CoefficientCombineRule.Max);
    let col: RAPIER.Collider;
    try {
      col = this.ctx.physics.world.createCollider(desc);
    } catch {
      return null;
    }
    const rec: ColRec = { cx, cz, t, i, data: D, collider: col, ax: bx, az: bz, seen: 0, hitT: -1, alive: true, tag: null as unknown as ScatterColTag };
    rec.tag = { scatterCol: true, rec };
    this.ctx.physics.tag(col, { kind: 'staticProp', material: beh.material, data: rec.tag });
    this.count++;
    this.stats.built++;
    return rec;
  }

  /** A type's box / hull at scale 1 (lazily, once per type: ≤ 2 ms). */
  private shape(t: number): TypeShape | null {
    const have = this.shapes[t];
    if (have !== undefined) return have;
    let s: TypeShape | null = null;
    try {
      let g: THREE.BufferGeometry | null = null;
      const make = LEGACY_SHAPE[t];
      if (make) g = make();
      else if (t >= ST_COUNT) {
        const r = MODEL_RECIPES[t];
        if (r) g = buildRecipe(r, r.lods === 3 ? 2 : 0, MODEL_KEYS[t]).geometry;
      }
      if (g) {
        g.computeBoundingBox();
        const bb = g.boundingBox!;
        s = { min: bb.min.clone(), max: bb.max.clone(), hull: hullPoints(g, 48) };
        g.dispose();
      }
    } catch (err) {
      console.warn(`[terrain] collider shape of ${MODEL_KEYS[t]} failed`, err);
      s = null;
    }
    this.shapes[t] = s;
    return s;
  }

  /** The renderer says an instance went down (broken, squashed): its collider goes at once. */
  drop(cx: number, cz: number, t: number, i: number): void {
    const map = this.recs.get(ck(cx, cz));
    const rec = map?.get(ik(t, i));
    if (!map || !rec) return;
    this.removeRec(rec, map);
    if (!map.size) this.recs.delete(ck(cx, cz));
  }

  private removeRec(rec: ColRec, map: Map<number, ColRec>): void {
    if (rec.alive) {
      rec.alive = false;
      this.ctx.physics.removeCollider(rec.collider);
      this.count--;
      this.stats.removed++;
    }
    map.delete(ik(rec.t, rec.i));
  }

  /** Every collider goes (flat worlds, restore, disabled); update() rebuilds the wanted ones. */
  clear(): void {
    for (const map of this.recs.values()) for (const rec of map.values()) this.removeRec(rec, map);
    this.recs.clear();
    this.nHits = 0;
    this.lastX = NaN;
    this.stats.colliders = this.count;
  }

  dispose(): void {
    this.clear();
    this.offStep?.();
    this.offStep = null;
    if (this.renderer.onGone) this.renderer.onGone = null;
  }
}

/** Up to `max` well-spread vertices of a geometry (farthest-point sampling from the extremes), xyz-packed. */
function hullPoints(g: THREE.BufferGeometry, max: number): Float32Array | null {
  const pos = g.getAttribute('position');
  if (!pos || pos.count < 4) return null;
  // unique points (geometries are non-indexed: every corner repeats)
  const seen = new Set<string>();
  const pts: number[] = [];
  for (let k = 0; k < pos.count; k++) {
    const x = pos.getX(k), y = pos.getY(k), z = pos.getZ(k);
    const key = `${Math.round(x * 50)},${Math.round(y * 50)},${Math.round(z * 50)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pts.push(x, y, z);
  }
  const n = pts.length / 3;
  if (n < 4) return null;
  if (n <= max) return new Float32Array(pts);
  // farthest-point sampling, seeded with the point farthest from the centroid
  let cx = 0, cy = 0, cz = 0;
  for (let k = 0; k < n; k++) {
    cx += pts[k * 3];
    cy += pts[k * 3 + 1];
    cz += pts[k * 3 + 2];
  }
  cx /= n;
  cy /= n;
  cz /= n;
  const dmin = new Float64Array(n).fill(Infinity);
  let pick = 0;
  let best = -1;
  for (let k = 0; k < n; k++) {
    const d = (pts[k * 3] - cx) ** 2 + (pts[k * 3 + 1] - cy) ** 2 + (pts[k * 3 + 2] - cz) ** 2;
    if (d > best) {
      best = d;
      pick = k;
    }
  }
  const out = new Float32Array(max * 3);
  for (let s = 0; s < max; s++) {
    out[s * 3] = pts[pick * 3];
    out[s * 3 + 1] = pts[pick * 3 + 1];
    out[s * 3 + 2] = pts[pick * 3 + 2];
    let next = 0;
    let far = -1;
    for (let k = 0; k < n; k++) {
      const d = (pts[k * 3] - out[s * 3]) ** 2 + (pts[k * 3 + 1] - out[s * 3 + 1]) ** 2 + (pts[k * 3 + 2] - out[s * 3 + 2]) ** 2;
      if (d < dmin[k]) dmin[k] = d;
      if (dmin[k] > far) {
        far = dmin[k];
        next = k;
      }
    }
    pick = next;
  }
  return out;
}
