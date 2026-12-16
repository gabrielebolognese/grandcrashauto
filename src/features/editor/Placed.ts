import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { withCompileBeforeShow } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registry, type SpawnableDef, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { isEffectSpawnable } from '../spawn/resolve';
import { uniformScale, type LayoutObject, type Vec3 } from './Layout';

const DEG = Math.PI / 180;
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _box = new THREE.Box3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _sv = new THREE.Vector3();

// Z00/G04 additions the editor needs (additive, optional: spawnables that ignore them still work, edits respawn)
declare module '../../game/registry' {
  interface SpawnAt {
    /** Full orientation (yaw / pitch / roll); `yaw` stays the heading for spawnables that only read it. */
    rotation?: THREE.Quaternion;
    /** Uniform or per-axis scale (0.1–10). */
    scale?: number | THREE.Vector3;
    /** Layout params (colour, delay, behaviour…). */
    params?: Record<string, unknown>;
    /** Spawn frozen: fixed / disabled bodies, no AI, no fuse, until setFrozen(false). */
    frozen?: boolean;
    /** Editor-owned handles don't count against G04's spawn cap. */
    owner?: 'editor';
  }
  interface SpawnHandle {
    /** The root object, when there is one (gizmos, bounds). */
    readonly object?: THREE.Object3D;
    /** Move it (LOCAL pose) without a respawn. */
    setPose?(p: THREE.Vector3, q: THREE.Quaternion): void;
    /** BUILD: frozen (no bodies moving, no AI, no fuse); PLAY: live. */
    setFrozen?(on: boolean): void;
    /** It understood `SpawnAt.scale`. */
    readonly scaled?: boolean;
    /** It understood `SpawnAt.rotation` (pitch / roll too, not only the yaw). */
    readonly rotated?: boolean;
    /** Re-size it live (uniform or per axis, 0.1–10) without a respawn: scale drags are live. */
    setScale?(s: number | THREE.Vector3): void;
    /** Exact bounds when there is no single `object` to measure (instanced pools): expand `out` by every shape's
     *  corners transformed by `toFrame` (LOCAL world → the editor's measuring frame). */
    bounds?(toFrame: THREE.Matrix4, out: THREE.Box3): void;
  }
}

/** One placed object at runtime: the layout record + what the spawnable made of it. */
export interface Placed {
  o: LayoutObject;
  def: SpawnableDef | null;
  h: SpawnHandle | null;
  /** Rapier body handles created by its spawn (plain numbers: bit-cast f64). */
  bodies: number[];
  /** Top-level scene objects its spawn added (bounds only). */
  roots: THREE.Object3D[];
  /** One-shot effect (meteor, blast, strike…): a marker in BUILD, fired on PLAY. */
  effect: boolean;
  frozen: boolean;
  /** Spawned (or fired) and alive in the world. */
  spawned: boolean;
  /** Async spawn in flight (Z12 firstUse). */
  pending: boolean;
  gen: number;
  /** Oriented bounds, LOCAL: centre, half extents, yaw. */
  bx: number;
  by: number;
  bz: number;
  hx: number;
  hy: number;
  hz: number;
  byaw: number;
  /** Frames until the bounds are refined from what the spawn added. */
  refine: number;
  /** Measured (or default) bounds in the object's yaw frame at scale (msx, msy, msz): half extents + centre offset
   *  from the placed point. fitBounds() re-places / re-sizes them for drags without a re-measure. */
  mhx: number;
  mhy: number;
  mhz: number;
  mox: number;
  moy: number;
  moz: number;
  msx: number;
  msy: number;
  msz: number;
  /** The bounds came from the real shapes (not the footprint guess). */
  measured: boolean;
  /** What the live instance was spawned with (type, scale, params key): live edits need the same type / params. */
  tAt: string;
  sAt: number | Vec3;
  oAt: string;
  /** Its object's own scale right after the spawn (mid-drag size previews multiply it). */
  objS: THREE.Vector3 | null;
}

export function makePlaced(o: LayoutObject): Placed {
  const def = registry.spawnable(o.t) ?? null;
  return {
    o, def, h: null, bodies: [], roots: [], effect: !!def && isEffectSpawnable(def), frozen: true, spawned: false, pending: false, gen: 0,
    bx: 0, by: 0, bz: 0, hx: 1, hy: 1, hz: 1, byaw: 0, refine: 0,
    mhx: 1, mhy: 1, mhz: 1, mox: 0, moy: 1, moz: 0, msx: 1, msy: 1, msz: 1, measured: false, tAt: '', sAt: 1, oAt: '', objS: null,
  };
}

function sx(s: number | Vec3): number {
  return Array.isArray(s) ? s[0] : s;
}
function sy(s: number | Vec3): number {
  return Array.isArray(s) ? s[1] : s;
}
function sz(s: number | Vec3): number {
  return Array.isArray(s) ? s[2] : s;
}

/** Same scale (uniform or per axis), to 0.1 %. */
export function sameScale(a: number | Vec3, b: number | Vec3): boolean {
  return Math.abs(sx(a) - sx(b)) < 1e-3 && Math.abs(sy(a) - sy(b)) < 1e-3 && Math.abs(sz(a) - sz(b)) < 1e-3;
}

function cloneScale(s: number | Vec3): number | Vec3 {
  return Array.isArray(s) ? [s[0], s[1], s[2]] : s;
}

/** The params part of a record that a live instance can't change (a respawn applies it). */
function paramsKey(o: LayoutObject): string {
  return o.o ? JSON.stringify(o.o) : '';
}

/** A record's scale as SpawnAt.scale / setScale take it (a shared temp vector for per-axis scales). */
export function scaleArg(s: number | Vec3): number | THREE.Vector3 {
  return Array.isArray(s) ? _sv.set(s[0], s[1], s[2]) : s;
}

/** Object rotation from the layout record (degrees, YXZ: yaw, pitch, roll). */
export function quatOf(o: LayoutObject, out: THREE.Quaternion): THREE.Quaternion {
  _e.set(-o.r[1] * DEG, o.r[0] * DEG, o.r[2] * DEG, 'YXZ');
  return out.setFromEuler(_e);
}

/** Rough size (half extents) of a spawnable when its spawn adds nothing measurable. */
export function defaultHalf(def: SpawnableDef | null, out: THREE.Vector3): THREE.Vector3 {
  const f = Math.max(0.4, def?.footprint ?? 1.5);
  const g = (def?.group ?? '').toLowerCase();
  const id = def?.id ?? '';
  let hy = Math.min(4, f * 0.6);
  if (/car|traffic/.test(g)) hy = 0.8;
  else if (/truck/.test(g)) hy = 1.9;
  else if (/machine/.test(g)) hy = Math.min(4, f * 0.45);
  else if (/people|character|crowd/.test(g)) hy = 0.95;
  else if (/animal/.test(g)) hy = 0.8;
  else if (/explosive/.test(g)) hy = Math.max(0.5, f * 0.7);
  else if (/structure/.test(g)) hy = Math.min(40, f * 1.5);
  else if (/jet|plane/.test(g)) hy = 2.5;
  else if (/ship/.test(g)) hy = 5;
  if (/ramp/.test(id)) hy = id.includes('mega') ? 6 : 1.2;
  const hx = Math.max(0.35, f * (/car|truck|jet|plane|ship|machine/.test(g) ? 0.45 : 0.75));
  const hz = Math.max(0.35, f * 0.75);
  return out.set(hx, hy, hz);
}

/**
 * G06 · Spawning layout objects through G04's registry (SpawnableDef.spawn). Every body the spawn creates and every
 * top-level object it adds are captured (a wrap of world.createRigidBody / scene.add for the duration of the call), so
 * ANY spawnable can be frozen in BUILD (its bodies disabled) and measured for picking, with no help from its owner.
 * Owners that add setFrozen / setPose / object to their handles get used first.
 */
export class PlacedOps {
  constructor(private readonly ctx: GameContext) {}

  /** (Re)spawn p at its layout pose (anchor LOCAL). frozen = BUILD. Effects only spawn when not frozen. */
  spawn(p: Placed, anchor: THREE.Vector3, frozen: boolean): boolean {
    const { ctx } = this;
    this.despawn(p);
    if (!p.def) {
      p.def = registry.spawnable(p.o.t) ?? null;
      p.effect = !!p.def && isEffectSpawnable(p.def);
    }
    p.frozen = frozen;
    p.gen++;
    if (p.measured && p.tAt === p.o.t) this.fitBounds(p, anchor);
    else this.measureDefault(p, anchor);
    p.tAt = p.o.t;
    p.sAt = cloneScale(p.o.s);
    p.oAt = paramsKey(p.o);
    if (!p.def) return false;
    if (p.effect && frozen) return true; // a marker until PLAY
    const o = p.o;
    const at: SpawnAt = {
      position: new THREE.Vector3(anchor.x + o.p[0], anchor.y + o.p[1], anchor.z + o.p[2]),
      yaw: o.r[0] * DEG,
      velocity: new THREE.Vector3(),
      how: 'command',
      rotation: quatOf(o, new THREE.Quaternion()),
      scale: Array.isArray(o.s) ? new THREE.Vector3(o.s[0], o.s[1], o.s[2]) : o.s,
      frozen,
      owner: 'editor',
    };
    if (o.o) at.params = { ...o.o };
    const world = ctx.physics.world;
    const scene = ctx.engine.scene;
    const bodies = p.bodies;
    const roots = p.roots;
    const ownCreate = Object.prototype.hasOwnProperty.call(world, 'createRigidBody');
    const ownAdd = Object.prototype.hasOwnProperty.call(scene, 'add');
    const origCreate = world.createRigidBody;
    const origAdd = scene.add;
    const w = world as unknown as { createRigidBody: (d: RAPIER_T.RigidBodyDesc) => RAPIER_T.RigidBody };
    w.createRigidBody = function (this: unknown, d: RAPIER_T.RigidBodyDesc): RAPIER_T.RigidBody {
      const b = origCreate.call(world, d);
      if (b) bodies.push(b.handle);
      return b;
    };
    (scene as unknown as { add: (...o: THREE.Object3D[]) => THREE.Scene }).add = function (...objs: THREE.Object3D[]): THREE.Scene {
      for (const x of objs) if (x && x !== scene) roots.push(x);
      return origAdd.apply(scene, objs);
    };
    const prevOwner = ctx.perf.owner;
    ctx.perf.owner = p.def.feature; // Z01: what it adds is its feature's draw calls
    let r: unknown = null;
    try {
      r = withCompileBeforeShow(ctx, () => p.def!.spawn(at, ctx));
    } catch (err) {
      reportError(`[editor] spawning ${p.o.t} threw`, err);
      r = null;
    } finally {
      ctx.perf.owner = prevOwner;
      if (ownCreate) w.createRigidBody = origCreate as unknown as typeof w.createRigidBody;
      else delete (w as { createRigidBody?: unknown }).createRigidBody;
      if (ownAdd) (scene as unknown as { add: unknown }).add = origAdd;
      else delete (scene as unknown as { add?: unknown }).add;
    }
    if (r && typeof (r as { then?: unknown }).then === 'function') {
      // Z12 firstUse: the code loads first; no capture possible (freeze through the handle only)
      p.pending = true;
      const gen = p.gen;
      (r as Promise<SpawnHandle | null>).then(
        (h) => {
          if (p.gen !== gen) {
            try {
              h?.despawn();
            } catch {
              /* gone */
            }
            return;
          }
          p.pending = false;
          p.h = h ?? null;
          p.spawned = !!h;
          p.objS = h?.object ? (p.objS ?? new THREE.Vector3()).copy(h.object.scale) : null;
          if (h && p.frozen) h.setFrozen?.(true);
          p.refine = 2;
        },
        (err) => {
          p.pending = false;
          console.warn(`[editor] ${p.o.t} failed to load`, err);
        },
      );
      return true;
    }
    const h = r as SpawnHandle | null;
    if (!h) {
      this.dropCaptured(p);
      return false;
    }
    p.h = h;
    p.spawned = true;
    p.objS = h.object ? (p.objS ?? new THREE.Vector3()).copy(h.object.scale) : null;
    if (frozen) this.freeze(p, true);
    p.refine = 2; // measure after its first frame (owners position meshes in their update)
    return true;
  }

  /** Fire a one-shot effect now (PLAY). */
  fire(p: Placed, anchor: THREE.Vector3): void {
    if (!p.effect) return;
    this.spawn(p, anchor, false);
  }

  despawn(p: Placed): void {
    p.gen++;
    const h = p.h;
    p.h = null;
    p.spawned = false;
    p.pending = false;
    if (h) {
      try {
        if (h.alive) h.despawn();
      } catch (err) {
        reportError(`[editor] despawn of ${p.o.t} threw`, err);
      }
    }
    this.dropCaptured(p);
  }

  private dropCaptured(p: Placed): void {
    p.bodies.length = 0;
    p.roots.length = 0;
  }

  /** BUILD frozen / PLAY live. */
  freeze(p: Placed, on: boolean): void {
    p.frozen = on;
    const h = p.h;
    if (h?.setFrozen) {
      try {
        h.setFrozen(on);
        return;
      } catch (err) {
        reportError(`[editor] setFrozen of ${p.o.t} threw`, err);
      }
    }
    const world = this.ctx.physics.world;
    for (const hd of p.bodies) {
      const b = world.getRigidBody(hd);
      if (!b) continue;
      try {
        // only what moves by itself: fixed ramps / walls stay solid (you park on them, the picker hits them)
        if (!b.isDynamic()) continue;
        if (on) {
          b.setLinvel({ x: 0, y: 0, z: 0 }, false);
          b.setAngvel({ x: 0, y: 0, z: 0 }, false);
          b.setEnabled(false);
        } else {
          b.setEnabled(true);
          if (b.isDynamic()) b.wakeUp();
        }
      } catch {
        /* removed under us */
      }
    }
  }

  /** Bounds from the spawnable's footprint (before / without a measurable spawn). */
  measureDefault(p: Placed, anchor: THREE.Vector3): void {
    if (p.effect) _v.set(1.2, 3, 1.2); // a beacon where it will strike (not its blast footprint)
    else defaultHalf(p.def, _v);
    p.mhx = _v.x;
    p.mhy = _v.y;
    p.mhz = _v.z;
    p.mox = 0;
    p.moy = _v.y;
    p.moz = 0;
    p.msx = p.msy = p.msz = 1;
    p.measured = false;
    this.fitBounds(p, anchor);
  }

  /** Re-place (and re-size) the measured box at the record's pose and scale: drags never jump to the footprint guess. */
  fitBounds(p: Placed, anchor: THREE.Vector3): void {
    const o = p.o;
    const kx = sx(o.s) / (p.msx || 1);
    const ky = sy(o.s) / (p.msy || 1);
    const kz = sz(o.s) / (p.msz || 1);
    p.hx = Math.max(0.1, p.mhx * kx);
    p.hy = Math.max(0.1, p.mhy * ky);
    p.hz = Math.max(0.1, p.mhz * kz);
    const yaw = o.r[0] * DEG;
    const cx = p.mox * kx;
    const cz = p.moz * kz;
    const c = Math.cos(yaw);
    const sn = Math.sin(yaw);
    p.bx = anchor.x + o.p[0] + cx * c + cz * sn;
    p.by = anchor.y + o.p[1] + p.moy * ky;
    p.bz = anchor.z + o.p[2] - cx * sn + cz * c;
    p.byaw = yaw;
  }

  /**
   * Apply the record's pose (and scale) to the live instance without a respawn (owners with setPose / setScale).
   * preview = mid-drag: a size the handle can't change live is shown by scaling its object (the drag end respawns
   * it). False = it needs a respawn (no setPose, another type / params, a pending load).
   */
  live(p: Placed, anchor: THREE.Vector3, preview: boolean): boolean {
    const h = p.h;
    if (!h || p.pending || p.effect || !h.setPose || !h.alive) return false;
    if (p.tAt !== p.o.t || p.oAt !== paramsKey(p.o)) return false;
    try {
      if (!sameScale(p.sAt, p.o.s)) {
        if (h.setScale) {
          h.setScale(scaleArg(p.o.s));
          p.sAt = cloneScale(p.o.s);
        } else if (preview && h.object && p.objS) {
          // visual only: the object grows by the ratio to what it was spawned at
          const b = p.objS;
          h.object.scale.set((b.x * sx(p.o.s)) / (sx(p.sAt) || 1), (b.y * sy(p.o.s)) / (sy(p.sAt) || 1), (b.z * sz(p.o.s)) / (sz(p.sAt) || 1));
        } else return false;
      } else if (preview && !h.setScale && h.object && p.objS) {
        h.object.scale.copy(p.objS); // back to its spawned size mid-drag
      }
      h.setPose(_v.set(anchor.x + p.o.p[0], anchor.y + p.o.p[1], anchor.z + p.o.p[2]), quatOf(p.o, _q));
      return true;
    } catch (err) {
      reportError(`[editor] live edit of ${p.o.t} threw`, err);
      return false;
    }
  }

  /** Refine the bounds from the meshes its spawn added (in the object's yaw frame). Called a frame after spawning. */
  measure(p: Placed, anchor: THREE.Vector3): void {
    const roots = p.roots;
    const obj = p.h?.object;
    const own = p.h?.alive && p.h.bounds ? p.h : null;
    if (!roots.length && !obj && !own) return;
    const px = anchor.x + p.o.p[0];
    const py = anchor.y + p.o.p[1];
    const pz = anchor.z + p.o.p[2];
    const yaw = p.o.r[0] * DEG;
    // world → object frame (translate to the placed point, un-yaw)
    _inv.makeRotationY(-yaw).multiply(_m.makeTranslation(-px, -py, -pz));
    _box.makeEmpty();
    const visit = (root: THREE.Object3D) => {
      if ((root as THREE.InstancedMesh).isInstancedMesh || (root as THREE.Points).isPoints) return; // shared pools
      root.updateWorldMatrix(true, true);
      root.traverseVisible((x) => {
        const mesh = x as THREE.Mesh;
        if (!mesh.isMesh || (mesh as unknown as THREE.InstancedMesh).isInstancedMesh || !mesh.geometry) return;
        const g = mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        const bb = g.boundingBox;
        if (!bb || bb.isEmpty()) return;
        _m.multiplyMatrices(_inv, mesh.matrixWorld);
        for (let i = 0; i < 8; i++) {
          _c.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y : bb.min.y, i & 4 ? bb.max.z : bb.min.z).applyMatrix4(_m);
          _box.expandByPoint(_c);
        }
      });
    };
    if (own) {
      try {
        own.bounds!(_inv, _box);
      } catch {
        _box.makeEmpty();
      }
    } else if (obj) visit(obj);
    else for (const r of roots) visit(r);
    if (_box.isEmpty()) return;
    _box.getSize(_v);
    _box.getCenter(_c);
    const f = Math.max(2, p.def?.footprint ?? 2) * Math.max(1, uniformScale(p.o.s));
    // sanity: far from the spot / absurdly big = a shared mesh or something placed elsewhere: keep the default box
    if (Math.abs(_c.x) > f * 3 + 6 || Math.abs(_c.z) > f * 3 + 6 || _v.x > f * 12 + 30 || _v.z > f * 12 + 30 || _v.y > 400) return;
    // the box in the object's yaw frame at today's scale; fitBounds() places it (and keeps it through drags)
    p.mhx = Math.max(0.25, _v.x / 2);
    p.mhy = Math.max(0.25, _v.y / 2);
    p.mhz = Math.max(0.25, _v.z / 2);
    p.mox = _c.x;
    p.moy = _c.y;
    p.moz = _c.z;
    p.msx = sx(p.o.s) || 1;
    p.msy = sy(p.o.s) || 1;
    p.msz = sz(p.o.s) || 1;
    p.measured = true;
    this.fitBounds(p, anchor);
  }

  /** Ray (LOCAL) vs the oriented box: distance or -1. */
  static hit(p: Placed, ro: THREE.Vector3, rd: THREE.Vector3, pad = 0): number {
    const cy = Math.cos(-p.byaw);
    const sy = Math.sin(-p.byaw);
    _o.set(ro.x - p.bx, ro.y - p.by, ro.z - p.bz);
    _o.set(_o.x * cy + _o.z * sy, _o.y, -_o.x * sy + _o.z * cy);
    _d.set(rd.x * cy + rd.z * sy, rd.y, -rd.x * sy + rd.z * cy);
    const hx = p.hx + pad;
    const hy = p.hy + pad;
    const hz = p.hz + pad;
    let t0 = -Infinity;
    let t1 = Infinity;
    const slab = (o: number, d: number, h: number): boolean => {
      if (Math.abs(d) < 1e-9) return o >= -h && o <= h;
      let a = (-h - o) / d;
      let b = (h - o) / d;
      if (a > b) {
        const t = a;
        a = b;
        b = t;
      }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      return t0 <= t1;
    };
    if (!slab(_o.x, _d.x, hx) || !slab(_o.y, _d.y, hy) || !slab(_o.z, _d.z, hz)) return -1;
    if (t1 < 0) return -1;
    return t0 >= 0 ? t0 : 0;
  }

  /** Where it is now in the world (live objects move in PLAY), LOCAL, else the placed point. */
  livePosition(p: Placed, anchor: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const lp = p.h?.alive ? p.h.position : null;
    if (lp) return out.copy(lp);
    return out.set(anchor.x + p.o.p[0], anchor.y + p.o.p[1], anchor.z + p.o.p[2]);
  }

  /** Live preview of a drag: move every captured body by the rigid delta (pivot LOCAL, dq rotation, dp translation). */
  previewMove(p: Placed, pivot: THREE.Vector3, dq: THREE.Quaternion, dp: THREE.Vector3, base: Float64Array, bi: number): void {
    const world = this.ctx.physics.world;
    for (let i = 0; i < p.bodies.length; i++) {
      const b = world.getRigidBody(p.bodies[i]);
      if (!b) continue;
      const k = bi + i * 7;
      if (k + 6 >= base.length) return;
      _v.set(base[k] - pivot.x, base[k + 1] - pivot.y, base[k + 2] - pivot.z).applyQuaternion(dq).add(pivot).add(dp);
      _q.set(base[k + 3], base[k + 4], base[k + 5], base[k + 6]).premultiply(dq);
      try {
        b.setTranslation({ x: _v.x, y: _v.y, z: _v.z }, false);
        b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, false);
      } catch {
        /* gone */
      }
    }
  }

  /** Store the captured bodies' poses (7 numbers each) into base at bi; returns the next index. */
  storeBodies(p: Placed, base: Float64Array, bi: number): number {
    const world = this.ctx.physics.world;
    for (let i = 0; i < p.bodies.length; i++) {
      const k = bi + i * 7;
      if (k + 6 >= base.length) return bi + p.bodies.length * 7;
      const b = world.getRigidBody(p.bodies[i]);
      if (!b) {
        base[k] = NaN;
        continue;
      }
      const t = b.translation();
      const r = b.rotation();
      base[k] = t.x;
      base[k + 1] = t.y;
      base[k + 2] = t.z;
      base[k + 3] = r.x;
      base[k + 4] = r.y;
      base[k + 5] = r.z;
      base[k + 6] = r.w;
    }
    return bi + p.bodies.length * 7;
  }
}
