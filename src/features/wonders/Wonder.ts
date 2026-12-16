import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import type { StructureInstance } from '../structures/Streamer';
import { WONDERS } from './config';
import type { WonderKind } from './gen';
import type { SectionSpec, WonderModel } from './model';
import { len2 } from '../../core/math';

/**
 * S01 · One live wonder: a THREE.BatchedMesh (1 draw call: every section is an instance; a falling section is a
 * matrix update), fixed cuboid colliders near the player, ONE D01 destructible with a part per section, and its own
 * kinematic collapse. D03 (`ctx.collapse`) landed and the wonders stay off it on purpose (ASK-T6-mxq0t8zz): their
 * km-scale pieces tumble free instead of landing as one rigid block, the kind plans (arch sag, tether whip, Sentinel
 * awakening, ring-wall breach, monolith dominoes) need their own timelines, and the D01 handle carries weak spots,
 * resistances and the keystone aim point that D03's own registration would duplicate. D03's conventions are adopted
 * instead (WONDERS.d03): staged failures (`stageGroup`, D03's stageDelay rule), the sonic boom, the big-landing beat:
 *  - hinge groups: members rotate rigidly about a pivot edge (a slow "sag" phase, then a fall accelerated by the
 *    torque of their centre of mass, ω ≤ 25°/s), and detach one by one into free bodies; a tip past Mach 1 booms;
 *  - free bodies: gravity, tumble, ground contact (terrain height under the box centre vs the box's lowest point),
 *    then the landing show (WondersSystem.landShow) and a slow sink into the dirt; landed pieces get colliders back.
 * Frame: the mesh sits at the site base (LOCAL position, a top-level object: core shifts it); section poses are in
 * the mesh frame (world axes), so gravity is −Y and world = mesh.position + pose.
 */

export const ST_INTACT = 0;
export const ST_HINGED = 1;
export const ST_FALLING = 2;
export const ST_LANDED = 3;
export const ST_GONE = 4;
export const ST_ROLLING = 5;

export interface Sec {
  i: number;
  spec: SectionSpec;
  id: number;
  st: number;
  /** Destroyed by damage (not just fallen). */
  broken: boolean;
  p: THREE.Vector3;
  q: THREE.Quaternion;
  v: THREE.Vector3;
  w: THREE.Vector3;
  scale: THREE.Vector3;
  col: RAPIER.Collider | null;
  colLanded: boolean;
  part: number;
  sinkLeft: number;
  scorch: number;
  glow: number;
  /** Rough size (m): the largest box dimension. */
  size: number;
  dirty: boolean;
  /** Seconds since landing (rubble settles). */
  landT: number;
  /** Gravity × for this piece (the snapped tether top: < 0, it flies up). */
  gScale: number;
  /** Rolls on landing with this radius (m), 0 = settles (the Sentinel's head). */
  rollR: number;
  /** Rolling centre (mesh frame), distance rolled since the last path effect, time rolling. */
  rc: THREE.Vector3;
  rollD: number;
  rollT: number;
  /** Rides another section (eyes in the hood): pose = parent ∘ rel. */
  parent: Sec | null;
  relP: THREE.Vector3;
  relQ: THREE.Quaternion;
}

interface Hinge {
  members: Sec[];
  restP: THREE.Vector3[];
  restQ: THREE.Quaternion[];
  release: number[];
  released: boolean[];
  /** Ground gap of each member at the start (buried bases don't count as landing). */
  gap0: number[];
  pivot: THREE.Vector3;
  axis: THREE.Vector3;
  /** CoM lever in the fall plane at θ = 0: horizontal (along the fall direction) and vertical (m). */
  xc: number;
  yc: number;
  inertia: number;
  t: number;
  theta: number;
  omega: number;
  sag: number;
  sagAngle: number;
  spillT: number;
  groanT: number;
  /** Member farthest from the pivot (its centre) and that distance (m): the sonic boom check. */
  tipM: number;
  tipR: number;
  boomed: boolean;
}

export interface WonderHost {
  readonly ctx: GameContext;
  readonly material: THREE.Material;
  landShow(w: Wonder, s: Sec, pos: THREE.Vector3, size: number, k: number): void;
  onBreakStart(w: Wonder, s: Sec, hit: DamageHit | null): void;
  spill(pos: THREE.Vector3, size: number): void;
  sfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void;
  chips(pos: THREE.Vector3, size: number, count: number, dir?: THREE.Vector3 | null): void;
  /** Every ~40 m a rolling boulder covers: trees flattened, dust, crush. */
  rollShow(w: Wonder, s: Sec, pos: THREE.Vector3, radius: number, speed: number): void;
  /** A falling tip broke the sound barrier (scene point, velocity m/s). */
  boom(w: Wonder, pos: THREE.Vector3, vel: THREE.Vector3): void;
}

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _c = new THREE.Color();
const _w = new THREE.Vector3();
const _box = new THREE.Vector3();
const _sph = new THREE.Sphere();
const _fr = new THREE.Frustum();
const _pv = new THREE.Matrix4();
/** New fixed colliders per wonder per frame (hull builds are the cost). */
const COLLIDERS_PER_FRAME = 8;

export class Wonder implements StructureInstance {
  readonly kind: WonderKind;
  readonly secs: Sec[] = [];
  mesh: THREE.BatchedMesh | null = null;
  handle: DestructibleHandle | null = null;
  /** Collapse in progress (hinges, falling pieces or timers). */
  active = false;
  /** Sections destroyed or fallen. */
  wrecked = 0;
  private geoIds: number[] = [];
  private lod = 1;
  private hinges: Hinge[] = [];
  private timers: { t: number; fn: () => void }[] = [];
  private checkT = 0;
  private hidden = false;
  private colOn = false;
  private restoring = false;
  private partSec: number[] = [];
  /** Distance from the camera to the bounds (m), refreshed 4×/s. */
  camDist = Infinity;
  /** Game time of the last big-landing beat, and whether this collapse had its slow-mo dip (WondersSystem). */
  beatT = -1e9;
  slowDone = false;
  /** Game seconds since the build. */
  age = 0;

  constructor(private host: WonderHost, readonly model: WonderModel) {
    this.kind = model.kind;
  }

  get root(): THREE.Object3D {
    return this.mesh!;
  }

  get site() {
    return this.model.site;
  }

  get ctx(): GameContext {
    return this.host.ctx;
  }

  /** Sliced: builds the BatchedMesh (copies every geometry), registers D01. */
  *create(): Generator<void, void, void> {
    const { ctx } = this;
    const M = this.model;
    let verts = 0;
    for (const g of M.geos) verts += g.getAttribute('position').count;
    const mesh = new THREE.BatchedMesh(M.sections.length, verts, 0, this.host.material);
    mesh.name = `wonders.${M.site.key}`;
    mesh.sortObjects = false;
    mesh.perObjectFrustumCulled = false;
    mesh.frustumCulled = false; // far wonders render past the far plane (squash); visibility is ours
    mesh.receiveShadow = true;
    this.mesh = mesh;
    for (let k = 0; k < M.geos.length; k++) {
      this.geoIds.push(mesh.addGeometry(M.geos[k]));
      M.geos[k].dispose();
      if (k % 12 === 11) yield;
    }
    M.geos.length = 0; // the BatchedMesh holds the copies
    const off = ctx.origin.offset;
    mesh.position.set(M.site.ax - off.x, M.site.ay, M.site.az - off.z);
    for (let i = 0; i < M.sections.length; i++) {
      const spec = M.sections[i];
      const id = mesh.addInstance(this.geoIds[spec.geo[this.lod]]);
      const sc = spec.scale ?? new THREE.Vector3(1, 1, 1);
      const s: Sec = {
        i, spec, id, st: ST_INTACT, broken: false, p: spec.pos.clone(), q: spec.quat.clone(), v: new THREE.Vector3(), w: new THREE.Vector3(),
        scale: sc, col: null, colLanded: false, part: -1, sinkLeft: 0, scorch: 0, glow: 0,
        size: 2 * Math.max(spec.half.x * sc.x, spec.half.y * sc.y, spec.half.z * sc.z), dirty: true, landT: 0,
        gScale: 1, rollR: 0, rc: new THREE.Vector3(), rollD: 0, rollT: 0, parent: null, relP: new THREE.Vector3(), relQ: new THREE.Quaternion(),
      };
      this.secs.push(s);
      this.writeColor(s);
      this.writeMatrix(s);
    }
    mesh.updateMatrixWorld(true);
    ctx.engine.scene.add(mesh);
    yield;
    this.register();
  }

  // ─────────────────────────────── D01 ───────────────────────────────
  private register(): void {
    const dmg = this.ctx.damage;
    if (!dmg || !this.mesh) return;
    const M = this.model;
    const yaw = M.site.yaw;
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    // centre = the aim point (lock-on missiles home on it), box = every part around it (yawed frame)
    const center = _w.copy(this.mesh.position).add(M.aim);
    const parts: DestructiblePart[] = [];
    let ex = 1, ey = 1, ez = 1;
    for (const s of this.secs) {
      if (s.spec.noPart) continue;
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      const hull = s.spec.hull;
      const nc = hull ? hull.length / 3 : 8;
      for (let c = 0; c < nc; c++) {
        if (hull) _v.set(hull[c * 3], hull[c * 3 + 1], hull[c * 3 + 2]).multiply(s.scale).applyQuaternion(s.q).add(s.p);
        else this.corner(s, c, _v); // mesh frame
        _v.sub(M.aim);
        // world offset → yawed frame (inverse of D01's R(yaw))
        const ox = _v.x * cs - _v.z * sn;
        const oz = _v.x * sn + _v.z * cs;
        mnx = Math.min(mnx, ox); mxx = Math.max(mxx, ox);
        mny = Math.min(mny, _v.y); mxy = Math.max(mxy, _v.y);
        mnz = Math.min(mnz, oz); mxz = Math.max(mxz, oz);
      }
      s.part = parts.length;
      this.partSec.push(s.i);
      parts.push({
        offset: new THREE.Vector3((mnx + mxx) / 2, (mny + mxy) / 2, (mnz + mxz) / 2),
        half: new THREE.Vector3((mxx - mnx) / 2, (mxy - mny) / 2, (mxz - mnz) / 2),
        hp: s.spec.hp,
        material: s.spec.material,
      });
      ex = Math.max(ex, Math.abs(mnx), Math.abs(mxx));
      ey = Math.max(ey, Math.abs(mny), Math.abs(mxy));
      ez = Math.max(ez, Math.abs(mnz), Math.abs(mxz));
    }
    const metal = this.kind === 'tether';
    this.handle = dmg.register({
      kind: 'wonder',
      material: metal ? 'metal' : 'stone',
      center,
      half: new THREE.Vector3(ex, ey, ez),
      yaw,
      hp: Infinity,
      parts,
      height: M.height,
      owner: this,
      minAmount: 12,
      resist: { electric: 0.04, bullet: 0.08, fire: 0.02, beam: 0.6, flood: 0, lava: 0.3 },
      onHit: (_h, hit) => this.onHit(hit),
      onPartDestroyed: (_h, part, hit) => {
        const si = this.partSec[part];
        if (si !== undefined) this.breakSection(si, hit);
      },
      onRestore: () => this.restore(),
    });
  }

  private onHit(hit: DamageHit): void {
    if (!this.mesh) return;
    const inp = hit.input;
    const W = WONDERS;
    // nuke-class blasts: everything in reach goes at once
    if (inp.kind === 'explosion' && inp.impulse >= W.nukeImpulse) {
      const r = inp.radius * 0.85;
      for (const s of this.secs) {
        if (s.st !== ST_INTACT || s.spec.noPart) continue;
        this.center(s, _v).add(this.mesh.position);
        if (_v.distanceTo(inp.position) - s.size * 0.5 < r) this.breakSection(s.i, hit, true);
      }
      return;
    }
    const s = hit.part >= 0 ? this.secs[this.partSec[hit.part]] : null;
    if (!s || s.st !== ST_INTACT) return;
    const k = Math.min(1, hit.amount / Math.max(1, s.spec.hp));
    s.scorch = Math.min(0.75, s.scorch + (inp.kind === 'explosion' || inp.kind === 'fire' ? 0.25 : 0.1) * (0.3 + k));
    this.writeColor(s);
    this.host.chips(hit.point, Math.min(40, 3 + s.size * 0.02 * (0.3 + k)), 4 + Math.round(8 * k), hit.dir);
    if (k > 0.2) this.host.spill(hit.point, 30 + s.size * 0.15 * k);
    this.kindHit?.(s, hit);
  }

  /** Kind hooks (set by the model's plan: sentinel awakening, tether snap…). */
  kindHit: ((s: Sec, hit: DamageHit) => void) | null = null;
  kindBreak: ((s: Sec, hit: DamageHit | null) => boolean) | null = null;

  // ─────────────────────────────── breaking ───────────────────────────────
  /** A section is destroyed (damage, nuke, command): it is blasted out, then the plan decides what follows. */
  breakSection(i: number, hit: DamageHit | null, quiet = false): void {
    const s = this.secs[i];
    if (!s || s.st !== ST_INTACT || !this.mesh) return;
    s.broken = true;
    s.scorch = 0.8;
    this.writeColor(s);
    const first = !this.active && this.wrecked === 0;
    // blasted out of the structure: pushed along the hit, tumbling
    const dir = hit ? _v2.copy(hit.dir) : _v2.set(0, 0, 0);
    dir.y = Math.max(dir.y, 0) + 0.15;
    const sp = (hit ? 10 + Math.min(30, hit.amount / Math.max(1, s.spec.hp) * 12) : 6) * (s.size > 600 ? 0.5 : 1);
    this.detach(s, dir.x * sp, dir.y * sp, dir.z * sp, (Math.random() - 0.5) * 0.12, (Math.random() - 0.5) * 0.06, (Math.random() - 0.5) * 0.12);
    this.center(s, _v).add(this.mesh.position);
    this.host.chips(_v, Math.min(60, s.size * 0.05), 14, hit?.dir ?? null);
    if (!quiet) this.host.sfx('crack', _v, s.size);
    if (first) this.host.onBreakStart(this, s, hit);
    if (this.kindBreak?.(s, hit)) return;
    if (this.kind === 'arch') this.archPlan();
    else this.toppleUnsupported(hit);
  }

  /** Arch: runs of standing voussoirs; anchored runs sag about their stub, floating runs drop. */
  private archPlan(): void {
    const n = this.secs.length;
    const apex = this.model.height;
    const stubH = apex * WONDERS.fall.stub;
    let a = 0;
    while (a < n) {
      if (this.secs[a].st !== ST_INTACT) {
        a++;
        continue;
      }
      let b = a;
      while (b + 1 < n && this.secs[b + 1].st === ST_INTACT) b++;
      const run = this.secs.slice(a, b + 1);
      const anchoredA = a === 0, anchoredB = b === n - 1;
      if (!(anchoredA && anchoredB)) {
        if (!anchoredA && !anchoredB) {
          // nothing holds it: it drops, piece by piece
          run.forEach((s, k) => this.after(0.15 + k * 0.12 + Math.random() * 0.2, () => s.st === ST_INTACT && this.detach(s, 0, -2, 0, (Math.random() - 0.5) * 0.05, 0, (Math.random() - 0.5) * 0.05)));
        } else {
          const stub = run.filter((s) => s.spec.pos.y < stubH);
          const hang = run.filter((s) => s.spec.pos.y >= stubH);
          if (hang.length) {
            // hinge at the inner (intrados) edge of the joint between the stub and the hanging part
            const footSide = anchoredA ? -1 : 1;
            const last = stub.length ? stub[anchoredA ? stub.length - 1 : 0] : null;
            const pv = new THREE.Vector3();
            if (last) this.jointPoint(last, anchoredA ? 1 : -1, pv);
            else {
              const ref = hang[anchoredA ? 0 : hang.length - 1];
              this.jointPoint(ref, anchoredA ? -1 : 1, pv);
            }
            // toward the middle of the arch (local ±X turned by the site yaw)
            const yaw = this.site.yaw;
            const dir = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)).multiplyScalar(-footSide);
            const order = hang.slice().sort((x, y) => y.p.distanceToSquared(pv) - x.p.distanceToSquared(pv));
            const rel: number[] = [];
            const F = WONDERS.fall;
            const sagAng = THREE.MathUtils.degToRad(2.6);
            for (const s of hang) rel.push(sagAng + 0.05 + order.indexOf(s) * 0.045 + Math.random() * 0.02);
            this.hinge(hang, pv, dir, { sag: F.archSag, sagAngle: sagAng, release: rel, kick: 0 });
          }
        }
      }
      a = b + 1;
    }
  }

  /** Point at the end of a voussoir: side +1 = its +X end (section frame), on the intrados (−Y) edge. */
  private jointPoint(s: Sec, side: number, out: THREE.Vector3): THREE.Vector3 {
    const h = s.spec.half;
    out.set(s.spec.boxOff.x + side * h.x, s.spec.boxOff.y - h.y, s.spec.boxOff.z).multiply(s.scale).applyQuaternion(s.q).add(s.p);
    return out;
  }

  /**
   * Generic plan (pyramids, statues, slabs, wall arcs): every intact section that lost its support path to the
   * ground topples as a rigid group away from the blow, pivoting on its base edge.
   */
  toppleUnsupported(hit: DamageHit | null): void {
    const n = this.secs.length;
    const sup = new Uint8Array(n);
    for (let it = 0; it < n; it++) {
      let changed = false;
      for (const s of this.secs) {
        if (sup[s.i] || s.st !== ST_INTACT) continue;
        if (!s.spec.rests.length) {
          sup[s.i] = 1; // free riders (pods) are never "unsupported"
          changed = true;
          continue;
        }
        for (const r of s.spec.rests) {
          if (r === -1 || (sup[r] && this.secs[r].st === ST_INTACT)) {
            sup[s.i] = 1;
            changed = true;
            break;
          }
        }
      }
      if (!changed) break;
    }
    // unsupported intact sections → connected groups (rests links, both ways)
    const seen = new Uint8Array(n);
    for (const s0 of this.secs) {
      if (seen[s0.i] || sup[s0.i] || s0.st !== ST_INTACT) continue;
      const comp: Sec[] = [];
      const stack = [s0.i];
      seen[s0.i] = 1;
      while (stack.length) {
        const k = stack.pop()!;
        const s = this.secs[k];
        comp.push(s);
        for (const o of this.secs) {
          if (seen[o.i] || sup[o.i] || o.st !== ST_INTACT) continue;
          if (o.spec.rests.includes(k) || s.spec.rests.includes(o.i)) {
            seen[o.i] = 1;
            stack.push(o.i);
          }
        }
      }
      if (WONDERS.d03.stageKinds[this.kind] && comp.length > 1) this.stageGroup(comp, hit);
      else this.toppleGroup(comp, hit);
    }
  }

  /**
   * D03's staged failure on our engine: every section of an unsupported group waits a seeded delay, then falls with
   * whatever still rests on it (no floating stages), toppling away from the blow. The structure crumbles in stages
   * (a pyramid face slides off from a random tier, the tiers below it follow one by one), groaning and spilling dust
   * meanwhile. A section still standing keeps holding what rests on it until its time comes.
   */
  private stageGroup(comp: Sec[], hit: DamageHit | null): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const D = WONDERS.d03;
    // the blow relative to the wonder (survives an origin shift during the wait)
    const from = hit ? hit.input.position.clone().sub(mesh.position) : null;
    const salt = (this.site.seed ?? 0) + this.wrecked * 7919;
    for (const s of comp) {
      const d = D.stage0 + (D.stage1 - D.stage0) * hash01(salt, s.i);
      this.after(d, () => {
        if (s.st !== ST_INTACT || !this.mesh) return;
        const grp = [s];
        for (let q = 0; q < grp.length; q++) {
          for (const o of comp) if (o.st === ST_INTACT && !grp.includes(o) && o.spec.rests.includes(grp[q].i)) grp.push(o);
        }
        let dir: THREE.Vector3 | undefined;
        if (from) {
          const cm = this.center(grp[grp.length >> 1], new THREE.Vector3()).sub(from);
          cm.y = 0;
          if (cm.lengthSq() > 1) dir = cm.normalize();
        }
        this.center(s, _v).add(this.mesh.position);
        this.host.spill(_v, 60 + s.size * 0.3);
        this.host.sfx('crack', _v, s.size * grp.length);
        this.toppleGroup(grp, null, dir);
      });
    }
    // the warning: the doomed faces groan and spill dust before the first one goes
    const mid = comp[comp.length >> 1];
    this.center(mid, _v).add(mesh.position);
    this.host.sfx('groan', _v, mid.size * comp.length);
    this.host.spill(_v, 80 + mid.size * 0.4);
  }

  /** A rigid group falls over its lowest member's base edge, away from the hit (or outward). */
  toppleGroup(comp: Sec[], hit: DamageHit | null, dirIn?: THREE.Vector3): void {
    if (!comp.length || !this.mesh) return;
    let base = comp[0];
    const cm = new THREE.Vector3();
    let mass = 0;
    for (const s of comp) {
      if (s.p.y < base.p.y) base = s;
      this.center(s, _v);
      cm.addScaledVector(_v, s.spec.mass + 1e-6);
      mass += s.spec.mass + 1e-6;
    }
    cm.multiplyScalar(1 / mass);
    const dir = new THREE.Vector3();
    if (dirIn) dir.copy(dirIn);
    else if (hit) dir.set(cm.x + this.mesh.position.x - hit.input.position.x, 0, cm.z + this.mesh.position.z - hit.input.position.z);
    if (dir.lengthSq() < 1) dir.set(cm.x, 0, cm.z);
    if (dir.lengthSq() < 1) dir.set(Math.random() - 0.5, 0, Math.random() - 0.5);
    dir.y = 0;
    dir.normalize();
    // pivot: the base box's bottom edge on the fall side
    const h = base.spec.half;
    this.center(base, _v);
    const reach = Math.abs(dir.x) * h.x * base.scale.x + Math.abs(dir.z) * h.z * base.scale.z;
    const pivot = new THREE.Vector3(_v.x + dir.x * reach * 0.9, base.p.y + (base.spec.boxOff.y - h.y) * base.scale.y, _v.z + dir.z * reach * 0.9);
    let top = 0;
    for (const s of comp) top = Math.max(top, s.p.y - pivot.y);
    const rel = comp.map((s) => 0.75 + 0.3 * (1 - Math.min(1, (s.p.y - pivot.y) / Math.max(1, top))) + Math.random() * 0.1);
    this.hinge(comp, pivot, dir, { sag: 0.4 + Math.min(2.2, top / 600), sagAngle: THREE.MathUtils.degToRad(0.8), release: rel, kick: 0.025 });
    this.kindTopple?.(comp, dir, pivot);
  }

  /** Kind hook: a group started to topple (monolith dominoes). */
  kindTopple: ((comp: Sec[], dir: THREE.Vector3, pivot: THREE.Vector3) => void) | null = null;

  /** Start a hinge group: members rotate about `pivot` so their tops move toward `dir` (horizontal unit). */
  hinge(members0: Sec[], pivot: THREE.Vector3, dir: THREE.Vector3, o: { sag: number; sagAngle: number; release: number[]; kick: number }): void {
    const members = members0.filter((s) => !s.parent);
    if (!members.length) return;
    if (members.length !== members0.length) o.release = members.map((s) => o.release[members0.indexOf(s)] ?? 0.9);
    const axis = new THREE.Vector3().crossVectors(UP, dir).normalize();
    // CoM lever in the fall plane
    let xc = 0, yc = 0, m = 0, l2 = 0;
    for (const s of members) {
      this.center(s, _v).sub(pivot);
      const wgt = s.spec.mass + 1e-6;
      xc += _v.dot(dir) * wgt;
      yc += _v.y * wgt;
      l2 += _v.lengthSq() * wgt;
      m += wgt;
    }
    xc /= m;
    yc /= m;
    let tipM = 0, tipR = 0;
    for (let k = 0; k < members.length; k++) {
      const r = this.center(members[k], _v).distanceTo(pivot) + members[k].size * 0.5;
      if (r > tipR) {
        tipR = r;
        tipM = k;
      }
    }
    const h: Hinge = {
      members, restP: members.map((s) => s.p.clone()), restQ: members.map((s) => s.q.clone()), release: o.release,
      released: members.map(() => false), gap0: members.map((s) => this.groundGap(s)), pivot: pivot.clone(), axis, xc, yc, inertia: Math.max(1, l2 / m),
      t: 0, theta: 0, omega: o.kick, sag: o.sag, sagAngle: o.sagAngle, spillT: 0, groanT: 0, tipM, tipR, boomed: false,
    };
    for (const s of members) {
      s.st = ST_HINGED;
      this.dropCollider(s);
      this.zeroPart(s);
    }
    this.hinges.push(h);
    this.active = true;
  }

  /** A section becomes a free body. */
  detach(s: Sec, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number): void {
    if (s.st === ST_FALLING || s.st === ST_LANDED || s.st === ST_GONE || s.st === ST_ROLLING || s.parent) return;
    s.st = ST_FALLING;
    s.v.set(vx, vy, vz);
    s.w.set(wx, wy, wz);
    this.dropCollider(s);
    this.zeroPart(s);
    this.wrecked++;
    this.active = true;
  }

  /** Remove a section without a fall (a pod flung away, a tether piece lost in the sky). */
  vanish(s: Sec): void {
    if (s.st === ST_GONE) return;
    if (s.st === ST_INTACT) this.wrecked++;
    s.st = ST_GONE;
    this.dropCollider(s);
    this.zeroPart(s);
    this.mesh?.setVisibleAt(s.id, false);
  }

  /** Host effects for plans (dust spilling, sounds). */
  hostSpill(pos: THREE.Vector3, size: number): void {
    this.host.spill(pos, size);
  }

  hostSfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void {
    this.host.sfx(kind, pos, size);
  }

  /** `child` rides `parent` from now on (keeps its current offset). */
  attach(child: Sec, parent: Sec): void {
    _q.copy(parent.q).invert();
    child.relP.copy(child.p).sub(parent.p).applyQuaternion(_q);
    child.relQ.copy(_q).multiply(child.q);
    child.parent = parent;
  }

  /** Short pose animation: members turn by `q1` about `pivot` over `dur` s (eased), then `done`. */
  turn(members: Sec[], pivot: THREE.Vector3, q1: THREE.Quaternion, dur: number, done: () => void): void {
    const ms = members.filter((s) => !s.parent && (s.st === ST_INTACT || s.st === ST_HINGED));
    for (const s of ms) {
      s.st = ST_HINGED;
      this.dropCollider(s);
    }
    this.anims.push({ members: ms, restP: ms.map((s) => s.p.clone()), restQ: ms.map((s) => s.q.clone()), pivot: pivot.clone(), q1: q1.clone(), t: 0, dur, done });
    this.active = true;
  }

  private anims: { members: Sec[]; restP: THREE.Vector3[]; restQ: THREE.Quaternion[]; pivot: THREE.Vector3; q1: THREE.Quaternion; t: number; dur: number; done: () => void }[] = [];

  /** Per-frame kind hook (tether climbers), runs while the wonder is loaded. */
  kindUpdate: ((dt: number) => void) | null = null;

  after(t: number, fn: () => void): void {
    this.timers.push({ t, fn });
    this.active = true;
  }

  private zeroPart(s: Sec): void {
    const ph = this.handle?.partHp;
    if (ph && s.part >= 0 && s.part < ph.length) ph[s.part] = 0;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    this.age += dt;
    this.kindUpdate?.(dt);
    if (this.active) this.simulate(dt);
    this.checkT -= dt;
    if (this.checkT <= 0) {
      this.checkT = 0.25;
      this.refresh();
    }
  }

  private simulate(dt: number): void {
    const mesh = this.mesh!;
    const F = WONDERS.fall;
    // timers
    for (let k = this.timers.length - 1; k >= 0; k--) {
      const tm = this.timers[k];
      tm.t -= dt;
      if (tm.t > 0) continue;
      this.timers.splice(k, 1);
      tm.fn();
    }
    const gEff = 9.81 * F.gravity;
    const maxRate = THREE.MathUtils.degToRad(F.maxRate);
    // pose animations (a head turning to look at you)
    for (let k = this.anims.length - 1; k >= 0; k--) {
      const a = this.anims[k];
      a.t += dt;
      const u = Math.min(1, a.t / a.dur);
      const e = u * u * (3 - 2 * u);
      _q.identity().slerp(a.q1, e);
      for (let m = 0; m < a.members.length; m++) {
        const s = a.members[m];
        if (s.st !== ST_HINGED) continue;
        s.p.copy(a.restP[m]).sub(a.pivot).applyQuaternion(_q).add(a.pivot);
        s.q.copy(_q).multiply(a.restQ[m]);
        s.dirty = true;
      }
      if (u >= 1) {
        this.anims.splice(k, 1);
        a.done();
      }
    }
    // hinges
    for (let k = this.hinges.length - 1; k >= 0; k--) {
      const h = this.hinges[k];
      h.t += dt;
      if (h.t < h.sag) {
        const u = h.t / h.sag;
        const th = h.sagAngle * u * u;
        h.omega = Math.max(h.omega, (2 * h.sagAngle * u) / h.sag);
        h.theta = Math.max(h.theta, th);
        h.spillT -= dt;
        if (h.spillT <= 0) {
          h.spillT = 0.22 + Math.random() * 0.25;
          const s = h.members[Math.floor(Math.random() * h.members.length)];
          this.center(s, _v).add(mesh.position);
          this.host.spill(_v, 40 + s.size * 0.35);
        }
        h.groanT -= dt;
        if (h.groanT <= 0) {
          h.groanT = 1.8 + Math.random();
          this.center(h.members[0], _v).add(mesh.position);
          this.host.sfx('groan', _v, h.members[0].size * h.members.length);
        }
      } else {
        const c = Math.cos(h.theta), sn = Math.sin(h.theta);
        const torque = (h.xc * c + h.yc * sn) / h.inertia;
        h.omega = Math.min(maxRate, h.omega + gEff * Math.max(torque, 0.02 / Math.max(50, Math.sqrt(h.inertia))) * dt);
        h.theta += h.omega * dt;
        // the tip through the sound barrier (D03's boom): once per hinge, while the tip member still rides it
        if (!h.boomed && !h.released[h.tipM] && h.omega * h.tipR > WONDERS.d03.boomSpeed) {
          h.boomed = true;
          const tm = h.members[h.tipM];
          this.center(tm, _v);
          const r = _v2.copy(_v).sub(h.pivot);
          const vel = new THREE.Vector3().crossVectors(h.axis, r).multiplyScalar(h.omega);
          this.host.boom(this, _v.add(mesh.position).clone(), vel);
        }
      }
      _q.setFromAxisAngle(h.axis, h.theta);
      let left = 0;
      for (let m = 0; m < h.members.length; m++) {
        if (h.released[m]) continue;
        const s = h.members[m];
        if (s.st !== ST_HINGED) {
          h.released[m] = true;
          continue;
        }
        s.p.copy(h.restP[m]).sub(h.pivot).applyQuaternion(_q).add(h.pivot);
        s.q.copy(_q).multiply(h.restQ[m]);
        s.dirty = true;
        const touching = h.theta > 0.04 && this.groundGap(s) < Math.min(0, h.gap0[m]) - 1;
        if (h.theta >= h.release[m] || h.theta > 1.45 || touching) {
          h.released[m] = true;
          // rigid-rotation velocity of its centre: ω (axis × r)
          this.center(s, _v).sub(h.pivot);
          _v2.crossVectors(h.axis, _v).multiplyScalar(h.omega);
          const tb = F.tumble * 0.01;
          this.detach(s, _v2.x, _v2.y, _v2.z, h.axis.x * h.omega + (Math.random() - 0.5) * tb, (Math.random() - 0.5) * tb, h.axis.z * h.omega + (Math.random() - 0.5) * tb);
          if (touching) this.land(s, -this.groundGap(s));
        } else left++;
      }
      if (!left) this.hinges.splice(k, 1);
    }
    // free bodies, sinking rubble
    let busy = this.hinges.length > 0 || this.timers.length > 0;
    for (const s of this.secs) {
      if (s.parent) continue;
      if (s.st === ST_FALLING) {
        busy = true;
        s.v.y -= gEff * s.gScale * dt;
        s.p.addScaledVector(s.v, dt);
        const wl = s.w.length();
        if (wl > 1e-6) {
          _q.setFromAxisAngle(_v.copy(s.w).multiplyScalar(1 / wl), wl * dt);
          s.q.premultiply(_q).normalize();
        }
        s.dirty = true;
        if (s.gScale < 0) {
          if (s.p.y > 42000) this.vanish(s);
        } else {
          const gap = this.groundGap(s);
          if (gap <= 0) this.land(s, -gap);
          else if (s.p.y < -6000) this.vanish(s);
        }
      } else if (s.st === ST_ROLLING) {
        busy = true;
        this.stepRoll(s, dt, gEff);
      } else if (s.st === ST_LANDED && s.sinkLeft > 0) {
        busy = true;
        const d = Math.min(s.sinkLeft, (4 + s.size * 0.03) * dt);
        s.p.y -= d;
        s.sinkLeft -= d;
        s.dirty = true;
      }
      if (s.dirty) {
        this.writeMatrix(s);
        s.dirty = false;
      }
    }
    // riders follow their parent
    for (const s of this.secs) {
      const pa = s.parent;
      if (!pa) continue;
      if (pa.st === ST_GONE) {
        this.vanish(s);
        continue;
      }
      if (pa.st !== ST_INTACT && s.st === ST_INTACT) {
        s.st = ST_HINGED;
        this.dropCollider(s);
        this.zeroPart(s);
      }
      s.p.copy(s.relP).applyQuaternion(pa.q).add(pa.p);
      s.q.copy(pa.q).multiply(s.relQ);
      this.writeMatrix(s);
    }
    if (this.anims.length) busy = true;
    if (!busy) {
      this.active = false;
      this.colOn = false; // resync colliders for the landed rubble
      this.checkT = 0;
    }
  }

  /** Lowest point of the section box minus the ground under its centre (mesh frame, m). */
  groundGap(s: Sec): number {
    const mesh = this.mesh!;
    this.center(s, _v);
    _r.makeRotationFromQuaternion(s.q);
    const e = _r.elements;
    const h = s.spec.half;
    const ext = Math.abs(e[1]) * h.x * s.scale.x + Math.abs(e[5]) * h.y * s.scale.y + Math.abs(e[9]) * h.z * s.scale.z;
    let g = 0;
    try {
      g = this.ctx.terrain.heightAt(mesh.position.x + _v.x, mesh.position.z + _v.z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    return _v.y - ext - (g - mesh.position.y);
  }

  private land(s: Sec, pen: number): void {
    const mesh = this.mesh!;
    const speed = s.v.length();
    if (s.rollR > 0) {
      this.center(s, s.rc);
      const gy = this.groundAt(s.rc.x, s.rc.z);
      s.rc.y = gy + s.rollR * 0.85;
      // the impact turns part of the fall into forward roll
      const vy = Math.abs(s.v.y);
      s.v.y = 0;
      const hs = len2(s.v.x, s.v.z);
      if (hs > 0.1) s.v.multiplyScalar(Math.max(hs * 0.8, vy * 0.26) / hs);
      s.st = ST_ROLLING;
      s.rollD = 0;
      s.rollT = 0;
      this.center(s, _v).add(mesh.position);
      this.host.landShow(this, s, _v, s.size, Math.min(1, speed / 110));
      return;
    }
    s.p.y += Math.max(0, pen) * 0.6;
    s.st = ST_LANDED;
    s.landT = 0;
    _r.makeRotationFromQuaternion(s.q);
    const e = _r.elements;
    const h = s.spec.half;
    const ext = Math.abs(e[1]) * h.x * s.scale.x + Math.abs(e[5]) * h.y * s.scale.y + Math.abs(e[9]) * h.z * s.scale.z;
    s.sinkLeft = ext * WONDERS.fall.sinkShare * (0.6 + Math.min(1, speed / 150));
    s.v.set(0, 0, 0);
    s.w.set(0, 0, 0);
    s.dirty = true;
    this.center(s, _v).add(mesh.position);
    _v.y -= ext * 0.6;
    const k = Math.min(1, speed / 110) * Math.min(1, 0.35 + s.size / 500);
    this.host.landShow(this, s, _v, s.size, k);
  }

  /** Ground height in the mesh frame under a mesh-frame point. */
  groundAt(x: number, z: number): number {
    const mesh = this.mesh!;
    let g = 0;
    try {
      g = this.ctx.terrain.heightAt(mesh.position.x + x, mesh.position.z + z);
    } catch {
      g = 0;
    }
    return (Number.isFinite(g) ? g : 0) - mesh.position.y;
  }

  /** A boulder rolling downhill (5/7 g along the slope, rolling resistance, drag), flattening what it rolls over. */
  private stepRoll(s: Sec, dt: number, gEff: number): void {
    const r = s.rollR;
    const c = s.rc;
    const e = 12;
    const hx = (this.groundAt(c.x + e, c.z) - this.groundAt(c.x - e, c.z)) / (2 * e);
    const hz = (this.groundAt(c.x, c.z + e) - this.groundAt(c.x, c.z - e)) / (2 * e);
    s.v.x -= hx * gEff * 0.71 * dt;
    s.v.z -= hz * gEff * 0.71 * dt;
    let sp = len2(s.v.x, s.v.z);
    if (sp > 1e-3) {
      const dec = Math.min(sp, (0.02 * gEff + 0.0003 * sp * sp) * dt);
      s.v.x -= (s.v.x / sp) * dec;
      s.v.z -= (s.v.z / sp) * dec;
      sp -= dec;
    }
    c.x += s.v.x * dt;
    c.z += s.v.z * dt;
    c.y = this.groundAt(c.x, c.z) + r * 0.85;
    if (sp > 0.05) {
      _v.set(-s.v.z, 0, s.v.x).multiplyScalar(-1 / sp); // UP × v̂
      _q.setFromAxisAngle(_v, (sp * dt) / r);
      s.q.premultiply(_q).normalize();
    }
    // section origin from the rolling centre
    _v.copy(s.spec.boxOff).multiply(s.scale).applyQuaternion(s.q);
    s.p.copy(c).sub(_v);
    s.dirty = true;
    s.rollT += dt;
    s.rollD += sp * dt;
    if (s.rollD > 40) {
      s.rollD = 0;
      _v2.copy(c).add(this.mesh!.position);
      _v2.y -= r * 0.8;
      this.host.rollShow(this, s, _v2, r, sp);
    }
    if ((sp < 0.6 && s.rollT > 3) || s.rollT > 70) {
      s.st = ST_LANDED;
      s.sinkLeft = r * 0.15;
      s.v.set(0, 0, 0);
    }
  }

  // ─────────────────────────────── LOD, visibility, colliders ───────────────────────────────
  private refresh(): void {
    const mesh = this.mesh!;
    const { ctx } = this;
    const cam = ctx.engine.camera;
    const M = this.model;
    const dx = cam.position.x - mesh.position.x, dz = cam.position.z - mesh.position.z;
    const dy = cam.position.y - (mesh.position.y + M.height * 0.5);
    this.camDist = Math.max(0, len2(dx, dz) - M.radius, Math.abs(dy) - M.height * 0.5);
    // frustum (side planes only: the far plane is beaten by the squash)
    if (!this.hidden) {
      _pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      _fr.setFromProjectionMatrix(_pv);
      _sph.center.set(mesh.position.x, mesh.position.y + M.height * 0.5, mesh.position.z);
      _sph.radius = len2(M.radius, M.height * 0.5) + 400; // + fallen pieces
      let vis = true;
      for (let k = 0; k < 4; k++) if (_fr.planes[k].distanceToPoint(_sph.center) < -_sph.radius) vis = false;
      mesh.visible = vis;
    }
    // LOD (mid ↔ far boxes, hysteresis)
    const W = WONDERS;
    const md = W.midDist * (ctx.quality.level === 'low' ? 0.3 : 1); // phones: far boxes beyond ~2.7 km
    const lod = this.camDist < md ? 0 : this.camDist > md * 1.25 ? 1 : this.lod;
    if (lod !== this.lod) {
      this.lod = lod;
      for (const s of this.secs) mesh.setGeometryIdAt(s.id, this.geoIds[s.spec.geo[lod]]);
    }
    mesh.castShadow = this.camDist < W.shadowDist && ctx.quality.level !== 'low';
    // colliders near the player
    const f = ctx.control?.active?.focus ?? cam.position;
    const fd = Math.max(0, len2(f.x - mesh.position.x, f.z - mesh.position.z) - M.radius);
    const want = !this.hidden && fd < W.colliderDist;
    if (want !== this.colOn || (want && !this.active)) {
      // Z02: at most COLLIDERS_PER_FRAME new colliders (convex hulls) per frame: arriving next to a tether (60
      // segments) or a ring wall (64 arcs) would build them all in one frame; the rest follow on the next frames
      let made = 0;
      let all = true;
      for (const s of this.secs) {
        if (made >= COLLIDERS_PER_FRAME && want) {
          all = false;
          break;
        }
        if (this.syncCollider(s, want)) made++;
      }
      if (all) this.colOn = want;
      else this.checkT = 0; // continue next frame
    }
  }

  /** True when it created a collider. */
  private syncCollider(s: Sec, want: boolean): boolean {
    const ok = want && !s.spec.noCollider && (s.st === ST_INTACT || (s.st === ST_LANDED && s.sinkLeft <= 0));
    if (!ok) {
      this.dropCollider(s);
      return false;
    }
    const landed = s.st === ST_LANDED;
    if (s.col && s.colLanded === landed) return false;
    this.dropCollider(s);
    const mesh = this.mesh!;
    const h = s.spec.half;
    let desc: RAPIER.ColliderDesc | null = null;
    const hull = s.spec.hull;
    if (hull) {
      // hull points are in the section frame: the collider sits at the section origin
      const pts = s.scale.x === 1 && s.scale.y === 1 && s.scale.z === 1 ? hull : hull.map((v, k) => v * (k % 3 === 0 ? s.scale.x : k % 3 === 1 ? s.scale.y : s.scale.z));
      desc = R.ColliderDesc.convexHull(pts);
      if (desc) desc.setTranslation(mesh.position.x + s.p.x, mesh.position.y + s.p.y, mesh.position.z + s.p.z);
    }
    if (!desc) {
      this.center(s, _v).add(mesh.position);
      desc = R.ColliderDesc.cuboid(Math.max(0.5, h.x * s.scale.x), Math.max(0.5, h.y * s.scale.y), Math.max(0.5, h.z * s.scale.z)).setTranslation(_v.x, _v.y, _v.z);
    }
    desc.setRotation({ x: s.q.x, y: s.q.y, z: s.q.z, w: s.q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'building', material: 'concrete' });
    s.col = col;
    s.colLanded = landed;
    return true;
  }

  private dropCollider(s: Sec): void {
    if (!s.col) return;
    this.ctx.physics.removeCollider(s.col);
    s.col = null;
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  /** Box centre of a section in the mesh frame. */
  center(s: Sec, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(s.spec.boxOff).multiply(s.scale).applyQuaternion(s.q).add(s.p);
  }

  /** Box corner c (0..7) in the mesh frame. */
  corner(s: Sec, c: number, out: THREE.Vector3): THREE.Vector3 {
    const h = s.spec.half;
    _box.set(c & 1 ? h.x : -h.x, c & 2 ? h.y : -h.y, c & 4 ? h.z : -h.z).add(s.spec.boxOff).multiply(s.scale);
    return out.copy(_box).applyQuaternion(s.q).add(s.p);
  }

  writeMatrix(s: Sec): void {
    _m.compose(s.p, s.q, s.scale);
    this.mesh!.setMatrixAt(s.id, _m);
  }

  writeColor(s: Sec): void {
    if (!this.mesh) return;
    _c.setHex(s.spec.tint ?? 0xffffff);
    const k = 1 - s.scorch * 0.6;
    _c.r = _c.r * k + s.glow;
    _c.g = _c.g * k + s.glow * 0.55;
    _c.b = _c.b * k + s.glow * 0.25;
    this.mesh.setColorAt(s.id, _c);
  }

  /** Aim point (scene coords) → out. */
  aimPoint(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.model.aim).add(this.mesh!.position);
  }

  aimY(): number {
    return this.mesh ? this.mesh.position.y + this.model.aim.y : NaN;
  }

  /** "intact" | "collapsing" | "wrecked n/N". */
  stateText(): string {
    const n = this.secs.filter((s) => !s.spec.noPart).length;
    const down = this.secs.filter((s) => !s.spec.noPart && s.st !== ST_INTACT).length;
    if (!down) return 'intact';
    return `${this.active ? 'collapsing' : 'wrecked'} ${down}/${n}`;
  }

  /** Everything back up (D01 restore, `wonders reset`). */
  restore(): void {
    if (this.restoring || !this.mesh) return;
    this.restoring = true;
    try {
      this.hinges.length = 0;
      this.timers.length = 0;
      this.anims.length = 0;
      this.active = false;
      this.wrecked = 0;
      this.slowDone = false;
      for (const s of this.secs) {
        this.dropCollider(s);
        s.st = ST_INTACT;
        s.broken = false;
        s.p.copy(s.spec.pos);
        s.q.copy(s.spec.quat);
        s.v.set(0, 0, 0);
        s.w.set(0, 0, 0);
        s.sinkLeft = 0;
        s.scorch = 0;
        s.glow = 0;
        s.gScale = 1;
        s.rollT = 0;
        this.mesh.setVisibleAt(s.id, true);
        this.writeMatrix(s);
        this.writeColor(s);
      }
      this.kindRestore?.();
      const h = this.handle;
      if (h && h.partHp && !h.dead) for (const s of this.secs) if (s.part >= 0) h.partHp[s.part] = s.spec.hp;
      this.colOn = false;
      this.checkT = 0;
    } finally {
      this.restoring = false;
    }
  }

  kindRestore: (() => void) | null = null;

  setHidden(on: boolean): void {
    this.hidden = on;
    if (this.mesh) this.mesh.visible = !on;
    if (on) for (const s of this.secs) this.dropCollider(s);
    this.colOn = false;
  }

  dispose(): void {
    for (const s of this.secs) this.dropCollider(s);
    this.handle?.unregister();
    this.handle = null;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
      this.mesh = null;
    }
    this.hinges.length = 0;
    this.timers.length = 0;
  }
}

/** Deterministic 0..1 from two ints (staged delays). */
function hash01(a: number, b: number): number {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul((b | 0) + 0x632be5ab, 0x85ebca6b)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12;
  return (h >>> 0) / 4294967296;
}
