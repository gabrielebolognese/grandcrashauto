import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import type { CableCar } from '../../terrain/gen/alpineSites';
import { ALPINE_SITES, alpineGround } from '../../terrain/gen/alpineSites';
import type { Batch } from '../biome-violet/structures/kit';
import { CFG } from './config';
import { COL, gable, type Plan } from './plan';
import { seg, type GroundFn, type StructPlan } from './village';

/**
 * B04 · the cable car: a valley station by the village, a peak station 1.5–2.5 km away, 3 lattice pylons 40–70 m on
 * the bumps between, two track ropes 10 m apart sagging 3.5 % over each span, and two red cabins shuttling up and
 * down (jig-back: one climbs while the other descends, 6 m/s, a dwell at each station). Everything is anchor-relative
 * (the resort's BatchedMesh moves with the floating origin; the ropes are its child).
 *  - CUT IT: a cannon / rocket / blast on the rope (D01 parts every 25 m, thin colliders the weapon rays hit), a plane
 *    clipping it, a pylon coming down (D03) or `cable cut`: both ropes snap at that point and whip down (verlet rope,
 *    pinned at the surviving supports), the cabins go dynamic and fall, swinging, hundreds of metres; they smash into
 *    the slope (D01 impact, debris, dust) and freeze within 20 s.
 */

const SEGS = 24; // rope samples per span
const NP = 4 * SEGS + 1;
const HANG = 5.6; // carriage → cabin centre
const PART = 25; // D01 part length (m)

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);

/** Track points (anchor-relative) of one rope: the supports' tops joined by parabolic spans. */
function trackPoints(K: CableCar, side: number, a: { x: number; y: number; z: number }, out: Float32Array): void {
  const T = ALPINE_SITES.cable.track;
  const lx = -K.dz * side * T, lz = K.dx * side * T;
  for (let q = 0; q < 4; q++) {
    const ax = K.sup[q * 4] - a.x + lx, az = K.sup[q * 4 + 1] - a.z + lz, ay = K.sup[q * 4 + 3] - a.y;
    const bx = K.sup[q * 4 + 4] - a.x + lx, bz = K.sup[q * 4 + 5] - a.z + lz, by = K.sup[q * 4 + 7] - a.y;
    const sag = len2(bx - ax, bz - az) * ALPINE_SITES.cable.sag;
    for (let i = 0; i < SEGS; i++) {
      const t = i / SEGS;
      const k = (q * SEGS + i) * 3;
      out[k] = ax + (bx - ax) * t;
      out[k + 1] = ay + (by - ay) * t - 4 * sag * t * (1 - t);
      out[k + 2] = az + (bz - az) * t;
    }
  }
  const k = (NP - 1) * 3;
  out[k] = K.sup[16] - a.x + lx;
  out[k + 1] = K.sup[19] - a.y;
  out[k + 2] = K.sup[17] - a.z + lz;
}

/** The cable car's static parts into the plan (stations + pylons as D03 structures) and the two cabins. */
export function planCable(P: Plan, K: CableCar, a: { x: number; y: number; z: number }, anchor: THREE.Vector3, ground: GroundFn, low: boolean, out: StructPlan[]): number[] {
  const k = P.kit;
  const yaw = Math.atan2(K.dx, K.dz);
  // ── stations: valley (faces up the line) + peak (faces down it)
  for (let st = 0; st < 2; st++) {
    const q = st === 0 ? 0 : 4;
    const sx = K.sup[q * 4] - a.x, sz = K.sup[q * 4 + 1] - a.z;
    const top = K.sup[q * 4 + 3] - a.y;
    const syaw = st === 0 ? yaw : yaw + Math.PI;
    // the building sits behind its support point (away from the line): 22 m deep, 18 m wide
    const bx = sx - Math.sin(syaw) * 9, bz = sz - Math.cos(syaw) * 9;
    let lo = 1e9, hi = -1e9;
    for (const ox of [-9, 9]) for (const oz of [-11, 11]) {
      const g = ground(bx + Math.cos(syaw) * ox + Math.sin(syaw) * oz, bz - Math.sin(syaw) * ox + Math.cos(syaw) * oz);
      lo = Math.min(lo, g);
      hi = Math.max(hi, g);
    }
    const floor = Math.max(hi, top - 14);
    const base = Math.min(lo, floor) - 2;
    const deck = top - 4.5;
    k.at(bx, 0, bz, syaw);
    // concrete hall from the lowest ground up to the wheel deck, a glass band facing the line
    k.box(0, (base + deck) / 2, 0, 9, (deck - base) / 2, 11, COL.concrete);
    k.box(0, deck - 2.2, 11.05, 7.5, 1.6, 0.06, COL.window, 0.55);
    for (const s of [-1, 1]) k.box(s * 9.05, deck - 2.2, 0, 0.06, 1.4, 8, COL.window, 0.45);
    // the open wheel deck: four steel posts, the bullwheel, the roof
    for (const s of [-1, 1]) for (const z of [-9, 9]) k.box(s * 8, deck + 3, z, 0.35, 3, 0.35, COL.steel);
    k.disc(0, top - 1.2, 4, 6.2, 0.5, 18, COL.steelDark);
    k.push(new THREE.Matrix4().makeTranslation(0, 0, 0));
    gable(k, 9.2, 11.4, deck + 6, 16, 0.8, 0.35, COL.red, COL.steelDark, COL.concrete, K.sup[q * 4 + 2] > 2100);
    k.pop();
    if (st === 1 && !low) {
      // the summit terrace + a glowing board
      k.box(0, deck - 4.2, 14.5, 8.5, 0.3, 3.5, COL.concrete);
      k.box(0, deck - 3.4, 18, 8.5, 0.5, 0.06, COL.steel);
      k.box(0, deck + 7.5, 11.6, 4.6, 0.7, 0.12, COL.lamp, 0.9);
    }
    k.pop();
    const id = P.piece();
    const h = deck - base;
    const S0 = seg(bx, base + h / 2, bz, 9, h / 2, 11, syaw, anchor, [id], 18 * 22 * h * 400, 600, 'concrete', 'building', 'concrete');
    out.push({ name: st === 0 ? 'valley station' : 'peak station', kind: 'building', tag: 'station', idx: st, segs: [S0], links: [{ a: -1, b: 0, strength: 1 }] });
  }
  // ── pylons: lattice towers, legs tapering 3.4 → 1.2 m, cross arm with saddles at the tracks, in 3 D03 sections
  for (let p = 1; p <= 3; p++) {
    const px = K.sup[p * 4] - a.x, pz = K.sup[p * 4 + 1] - a.z;
    const gy = K.sup[p * 4 + 2] - a.y - 1.5;
    const top = K.sup[p * 4 + 3] - a.y - 0.7;
    const H = top - gy;
    const segs = [];
    const links = [];
    const leg = (y: number) => 3.4 - 2.2 * ((y - gy) / H);
    for (let s = 0; s < 3; s++) {
      const y0 = gy + (H * s) / 3, y1 = gy + (H * (s + 1)) / 3;
      k.at(px, 0, pz, yaw);
      const r0 = leg(y0), r1 = leg(y1);
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) k.beam(sx * r0, y0, sz * r0, sx * r1, y1, sz * r1, 0.45, 0.45, COL.steel);
      // X bracing on each face
      const n = Math.max(1, Math.round((y1 - y0) / 7));
      for (let b = 0; b < n; b++) {
        const ya = y0 + ((y1 - y0) * b) / n, yb = y0 + ((y1 - y0) * (b + 1)) / n;
        const ra = leg(ya), rb = leg(yb);
        for (const sx of [-1, 1]) {
          k.beam(sx * ra, ya, -ra, sx * rb, yb, rb, 0.16, 0.16, COL.steelDark);
          k.beam(-ra, ya, sx * ra, rb, yb, sx * rb, 0.16, 0.16, COL.steelDark);
        }
      }
      if (s === 2) {
        // the cross arm, the saddles, a red warning band (+ a light at night)
        k.box(0, top - 0.2, 0, 7.2, 0.45, 0.8, COL.steel);
        for (const sx of [-1, 1]) {
          k.box(sx * ALPINE_SITES.cable.track, top + 0.35, 0, 0.5, 0.3, 2.2, COL.steelDark);
          k.box(sx * 7.0, top + 0.1, 0, 0.25, 0.25, 0.25, COL.red, 1);
        }
        k.box(0, top - 2.5, 0, 1.4, 0.6, 1.4, COL.red);
      }
      k.pop();
      const id = P.piece();
      const hh = (y1 - y0) / 2;
      const w = s === 2 ? 7.2 : (r0 + r1) / 2 + 0.3;
      segs.push(seg(px, y0 + hh, pz, w, hh, (r0 + r1) / 2 + 0.3, yaw, anchor, [id], H * 1200, 260, 'metal', 'building', 'metal'));
      links.push({ a: s - 1, b: s, strength: 1 });
    }
    out.push({ name: `pylon ${p}`, kind: 'pylon', tag: 'pylon', idx: p, segs, links });
  }
  // ── the cabins (moving instances: their rest pose = the stations)
  const ids: number[] = [];
  const nCab = low ? 1 : 2;
  for (let c = 0; c < nCab; c++) {
    k.box(0, 0.25, 0, 0.35, 0.3, 1.6, COL.steelDark); // the carriage on the rope
    k.beam(0, 0, 0, 0, -HANG + 1.4, 0, 0.22, 0.22, COL.steelDark);
    k.box(0, -HANG + 1.55, 0, 1.0, 0.18, 1.0, COL.steelDark);
    k.box(0, -HANG, 0, 1.8, 1.3, 2.3, c === 0 ? COL.red : 0xe0a82c);
    k.box(0, -HANG + 0.35, 0, 1.84, 0.55, 2.34, COL.window, 0.55); // the window band
    k.box(0, -HANG - 1.35, 0, 1.6, 0.1, 2.1, COL.steelDark);
    _m.makeTranslation(anchor.x + K.sup[0] - a.x, anchor.y + K.sup[3] - a.y, anchor.z + K.sup[1] - a.z);
    ids.push(P.add(P.take(), _m));
  }
  return ids;
}

interface Cabin {
  id: number;
  side: number;
  body: RAPIER_T.RigidBody | null;
  state: 'ride' | 'fall' | 'down' | 'frozen';
  t: number;
  /** swing (pendulum angle about the cross axis) + its rate */
  sw: number;
  sv: number;
  prevV: number;
  lastU: number;
}

/** Runtime of one cable car (owned by the resort). */
export class CableRt {
  private pts: Float32Array[] = [new Float32Array(NP * 3), new Float32Array(NP * 3)];
  private prev: Float32Array[] = [new Float32Array(NP * 3), new Float32Array(NP * 3)];
  private gnd: Float32Array[] = [new Float32Array(NP), new Float32Array(NP)];
  private arc: Float32Array[] = [new Float32Array(NP), new Float32Array(NP)];
  private pin = new Uint8Array(NP);
  private seg0 = new Float32Array(NP); // rest segment lengths
  readonly rope: THREE.Mesh;
  private ropePos: THREE.BufferAttribute;
  private ropeNor: THREE.BufferAttribute;
  cut = -1;
  private simT = 0;
  private clock = 0;
  readonly cabins: Cabin[] = [];
  private body: RAPIER_T.RigidBody | null = null;
  private cols: number[] = [];
  private dmg: DestructibleHandle | null = null;
  readonly length: number;
  private gndJob = 0;
  stats = { cuts: 0, falls: 0 };

  constructor(private ctx: GameContext, readonly K: CableCar, private a: { x: number; y: number; z: number }, private batch: Batch, cabinIds: number[], private onMoment: (kind: 'cut' | 'impact', abs: { x: number; z: number }) => void) {
    for (let s = 0; s < 2; s++) {
      trackPoints(K, s === 0 ? -1 : 1, a, this.pts[s]);
      this.prev[s].set(this.pts[s]);
      let L = 0;
      const P = this.pts[s];
      this.arc[s][0] = 0;
      for (let i = 1; i < NP; i++) {
        L += len3(P[i * 3] - P[i * 3 - 3], P[i * 3 + 1] - P[i * 3 - 2], P[i * 3 + 2] - P[i * 3 - 1]);
        this.arc[s][i] = L;
      }
      this.gnd[s].fill(-1e9);
    }
    const P0 = this.pts[0];
    for (let i = 1; i < NP; i++) this.seg0[i] = len3(P0[i * 3] - P0[i * 3 - 3], P0[i * 3 + 1] - P0[i * 3 - 2], P0[i * 3 + 2] - P0[i * 3 - 1]);
    this.length = this.arc[0][NP - 1];
    for (let q = 0; q <= 4; q++) this.pin[q * SEGS] = 1;
    // the ropes: one triangular-prism tube per track (child of the batch: anchor-relative, shifted with it)
    const g = new THREE.BufferGeometry();
    const nv = 2 * NP * 3;
    this.ropePos = new THREE.BufferAttribute(new Float32Array(nv * 3), 3);
    this.ropeNor = new THREE.BufferAttribute(new Float32Array(nv * 3), 3);
    this.ropePos.setUsage(THREE.DynamicDrawUsage);
    this.ropeNor.setUsage(THREE.DynamicDrawUsage);
    const col = new Float32Array(nv * 3);
    const c = new THREE.Color(0x2a2c31);
    for (let i = 0; i < nv; i++) col.set([c.r, c.g, c.b], i * 3);
    g.setAttribute('position', this.ropePos);
    g.setAttribute('normal', this.ropeNor);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aGlow', new THREE.BufferAttribute(new Float32Array(nv), 1));
    const idx: number[] = [];
    for (let s = 0; s < 2; s++) {
      for (let i = 0; i + 1 < NP; i++) {
        const b0 = (s * NP + i) * 3, b1 = b0 + 3;
        for (let r = 0; r < 3; r++) {
          const r1 = (r + 1) % 3;
          idx.push(b0 + r, b1 + r, b1 + r1, b0 + r, b1 + r1, b0 + r1);
        }
      }
    }
    g.setIndex(idx);
    this.rope = new THREE.Mesh(g, batch.mesh.material as THREE.Material);
    this.rope.name = 'alpine.ropes';
    this.rope.frustumCulled = false;
    this.rope.userData.owner = 'alpine';
    batch.mesh.add(this.rope);
    this.writeRope();
    for (let c2 = 0; c2 < cabinIds.length; c2++) this.cabins.push({ id: cabinIds[c2], side: c2, body: null, state: 'ride', t: 0, sw: 0, sv: 0, prevV: 0, lastU: 0 });
  }

  /** Bodies, rope colliders + the D01 rope (once the batch exists). */
  init(): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const an = this.batch.mesh.position;
    for (const c of this.cabins) {
      const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(an.x + this.pts[c.side][0], an.y + this.pts[c.side][1] - HANG, an.z + this.pts[c.side][2]).setCcdEnabled(true));
      const cd = w.createCollider(RAPIER.ColliderDesc.cuboid(1.8, 1.3, 2.3).setMass(CFG.cable.cabinMass).setFriction(0.7).setRestitution(0.1).setCollisionGroups(groups(G.WORLD, G.ALL)), b);
      ctx.physics.tag(cd, { kind: 'building', material: 'metal' });
      c.body = b;
    }
    // thin rope colliders (members of PROP, colliding only with debris: weapon rays hit them, cars / planes don't)
    this.body = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(an.x, an.y, an.z));
    const parts: { offset: THREE.Vector3; half: THREE.Vector3; hp: number; material: 'metal' }[] = [];
    const yaw = Math.atan2(this.K.dx, this.K.dz);
    const L = this.K.span;
    // the D01 frame: centred on the line, yawed along it
    const P0 = this.pts[0], P1 = this.pts[1];
    const cx = (P0[0] + P1[0] + P0[(NP - 1) * 3] + P1[(NP - 1) * 3]) / 4;
    const cz = (P0[2] + P1[2] + P0[(NP - 1) * 3 + 2] + P1[(NP - 1) * 3 + 2]) / 4;
    let ymin = 1e9, ymax = -1e9;
    for (let i = 0; i < NP; i++) {
      ymin = Math.min(ymin, P0[i * 3 + 1], P1[i * 3 + 1]);
      ymax = Math.max(ymax, P0[i * 3 + 1], P1[i * 3 + 1]);
    }
    const cy = (ymin + ymax) / 2;
    const nParts = Math.max(1, Math.round(L / PART));
    for (let p = 0; p < nParts; p++) {
      const i0 = Math.floor((p / nParts) * (NP - 1));
      const i1 = Math.max(i0 + 1, Math.floor(((p + 1) / nParts) * (NP - 1)));
      let lo = 1e9, hi = -1e9;
      for (let i = i0; i <= i1; i++) {
        lo = Math.min(lo, P0[i * 3 + 1], P1[i * 3 + 1]);
        hi = Math.max(hi, P0[i * 3 + 1], P1[i * 3 + 1]);
      }
      const sm = ((p + 0.5) / nParts) * L - L / 2;
      parts.push({ offset: new THREE.Vector3(0, (lo + hi) / 2 - cy, sm), half: new THREE.Vector3(ALPINE_SITES.cable.track + 1.6, (hi - lo) / 2 + 1.6, L / nParts / 2 + 0.5), hp: CFG.cable.hp, material: 'metal' });
      for (const Pt of [P0, P1]) {
        const ax = Pt[i0 * 3], ay = Pt[i0 * 3 + 1], az = Pt[i0 * 3 + 2];
        const bx = Pt[i1 * 3], by = Pt[i1 * 3 + 1], bz = Pt[i1 * 3 + 2];
        const len = len3(bx - ax, by - ay, bz - az);
        _v.set(bx - ax, by - ay, bz - az).normalize();
        _q.setFromUnitVectors(_w.set(0, 0, 1), _v);
        const cd = w.createCollider(
          RAPIER.ColliderDesc.cuboid(0.35, 0.35, len / 2)
            .setTranslation((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2)
            .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
            .setCollisionGroups(groups(G.PROP, G.DEBRIS)),
          this.body,
        );
        ctx.physics.tag(cd, { kind: 'misc', material: 'metal' });
        this.cols.push(cd.handle);
      }
    }
    const D = ctx.damage;
    if (D) {
      try {
        this.dmg = D.register({
          kind: 'structure',
          material: 'metal',
          center: new THREE.Vector3(an.x + cx, an.y + cy, an.z + cz),
          half: new THREE.Vector3(ALPINE_SITES.cable.track + 2, (ymax - ymin) / 2 + 2, L / 2 + 4),
          yaw,
          hp: Infinity,
          parts,
          colliders: this.cols.slice(),
          noTarget: true,
          onHit: () => {},
          onPartDestroyed: (_h, part) => this.snap(Math.min(NP - 2, Math.max(0, Math.round(((part + 0.5) / nParts) * (NP - 1)))), 'shot'),
          onRestore: () => {},
        });
      } catch {
        this.dmg = null;
      }
    }
  }

  /** One ground sample per call (rope collisions after a cut): spread over frames while standing. */
  private groundStep(): void {
    if (this.gndJob >= 2 * NP) return;
    const s = this.gndJob >= NP ? 1 : 0;
    const i = this.gndJob % NP;
    const P = this.pts[s];
    const g = alpineGround(this.a.x + P[i * 3], this.a.z + P[i * 3 + 2]);
    this.gnd[s][i] = Number.isFinite(g) ? g - this.a.y : -1e9;
    this.gndJob++;
  }

  /** Snap both ropes between point i and i+1 (`why`: shot / snag / pylon / command). */
  snap(i: number, why: string): void {
    if (this.cut >= 0) return;
    this.cut = Math.max(0, Math.min(NP - 2, i));
    this.simT = CFG.cable.ropeS;
    this.stats.cuts++;
    const ctx = this.ctx;
    const an = this.batch.mesh.position;
    // the rope colliders go (nothing left to shoot), the D01 rope stops listening: next update (we may be inside a
    // D01 callback right now: never unregister there)
    this.cleanup = true;
    // the whip: kick the points next to the cut apart and down
    for (let s = 0; s < 2; s++) {
      const P = this.pts[s], Q = this.prev[s];
      for (let k = -6; k <= 6; k++) {
        const j = this.cut + (k <= 0 ? k : k + 1);
        if (j < 0 || j >= NP || this.pin[j]) continue;
        const f = (7 - Math.abs(k)) / 7;
        Q[j * 3 + 1] += 1.2 * f;
        Q[j * 3] += (k <= 0 ? 1 : -1) * this.K.dx * 0.8 * f;
        Q[j * 3 + 2] += (k <= 0 ? 1 : -1) * this.K.dz * 0.8 * f;
        void P;
      }
    }
    // the cabins drop
    for (const c of this.cabins) this.release(c);
    const P = this.pts[0];
    const ax = an.x + P[this.cut * 3] + ctx.origin.offset.x, az = an.z + P[this.cut * 3 + 2] + ctx.origin.offset.z;
    _v.set(an.x + P[this.cut * 3], an.y + P[this.cut * 3 + 1], an.z + P[this.cut * 3 + 2]);
    ctx.fx.sparks(_v, _w.set(0, -1, 0), 1);
    ctx.events.emit('toast', { text: why === 'pylon' ? '🚡 The pylon takes the cable down!' : why === 'snag' ? '✂️ You clipped the cable — it snaps!' : '✂️ CABLE CUT — the cabins are falling!', ms: 2600 });
    this.onMoment('cut', { x: ax, z: az });
  }

  /** A cabin leaves the rope: dynamic, with the rope's speed and a swing. */
  private release(c: Cabin): void {
    if (c.state !== 'ride' || !c.body) return;
    const b = c.body;
    b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    const v = c.prevV; // signed along the line (valley → peak)
    b.setLinvel({ x: this.K.dx * v, y: 0.5, z: this.K.dz * v }, true);
    c.prevV = Math.abs(v);
    b.setAngvel({ x: (Math.random() - 0.5) * 0.8, y: (Math.random() - 0.5) * 0.4, z: (Math.random() - 0.5) * 0.8 }, true);
    c.state = 'fall';
    c.t = 0;
    this.stats.falls++;
  }

  /** A pylon came down (D03): the rope loses that support and snaps at its saddle. */
  pylonDown(p: number): void {
    const i = p * SEGS;
    this.pin[i] = 0;
    this.snap(i, 'pylon');
  }

  /** Cut where it hurts: the span under the highest cabin (else the longest drop). */
  cutNow(): void {
    let best = -1, by = -1e9;
    for (const c of this.cabins) {
      if (c.state !== 'ride') continue;
      const P = this.pts[c.side];
      const i = Math.min(NP - 2, this.indexAt(c.side, c.lastU) + 2);
      const h = P[i * 3 + 1] - this.gnd[c.side][i];
      if (h > by) {
        by = h;
        best = i;
      }
    }
    if (best < 0) best = Math.floor(NP / 2);
    this.snap(best, 'command');
  }

  private indexAt(s: number, u: number): number {
    const A = this.arc[s];
    let lo = 0, hi = NP - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (A[m] <= u) lo = m;
      else hi = m;
    }
    return lo;
  }

  /** Point at arc length u along track s → out (anchor-relative) + the tangent's horizontal direction sign. */
  private pointAt(s: number, u: number, out: THREE.Vector3): void {
    const i = this.indexAt(s, u);
    const A = this.arc[s], P = this.pts[s];
    const t = Math.max(0, Math.min(1, (u - A[i]) / Math.max(1e-6, A[i + 1] - A[i])));
    out.set(P[i * 3] + (P[i * 3 + 3] - P[i * 3]) * t, P[i * 3 + 1] + (P[i * 3 + 4] - P[i * 3 + 1]) * t, P[i * 3 + 2] + (P[i * 3 + 5] - P[i * 3 + 2]) * t);
  }

  private readonly sch = { u: 0, v: 0 };
  /** Jig-back schedule → this.sch: arc length of cabin 0 (cabin 1 = length − it) and its speed (m/s along +line). */
  private schedule(): void {
    const S = this.sch;
    const L = this.length;
    const V = CFG.cable.speed;
    const Tt = (L * Math.PI) / (2 * V);
    const D = CFG.cable.dwell;
    const cyc = 2 * (Tt + D);
    const t = this.clock % cyc;
    if (t < D) {
      S.u = 0;
      S.v = 0;
    } else if (t < D + Tt) {
      const x = (t - D) / Tt;
      S.u = (L * (1 - Math.cos(Math.PI * x))) / 2;
      S.v = ((L * Math.PI) / (2 * Tt)) * Math.sin(Math.PI * x);
    } else if (t < 2 * D + Tt) {
      S.u = L;
      S.v = 0;
    } else {
      const x = (t - 2 * D - Tt) / Tt;
      S.u = L - (L * (1 - Math.cos(Math.PI * x))) / 2;
      S.v = -((L * Math.PI) / (2 * Tt)) * Math.sin(Math.PI * x);
    }
  }

  fixedUpdate(dt: number): void {
    const an = this.batch.mesh.position;
    if (this.cut < 0) {
      this.clock += dt;
      this.schedule();
      const S = this.sch;
      for (const c of this.cabins) {
        if (c.state !== 'ride' || !c.body) continue;
        const u = c.side === 0 ? S.u : this.length - S.u;
        const v = c.side === 0 ? S.v : -S.v;
        // pendulum swing from the along-rope acceleration (cosmetic + the body follows it)
        const acc = (v - c.prevV) / Math.max(dt, 1e-3);
        c.sv += (-(9.81 / HANG) * Math.sin(c.sw) - acc / HANG - 0.6 * c.sv) * dt;
        c.sw += c.sv * dt;
        c.prevV = v;
        c.lastU = u;
        this.pointAt(c.side, u, _v);
        const yaw = Math.atan2(this.K.dx, this.K.dz);
        _q.setFromAxisAngle(UP, yaw);
        _q2.setFromAxisAngle(_w.set(1, 0, 0), c.sw);
        _q.multiply(_q2);
        _w.set(0, -HANG, 0).applyQuaternion(_q);
        _rt.x = an.x + _v.x + _w.x;
        _rt.y = an.y + _v.y + _w.y;
        _rt.z = an.z + _v.z + _w.z;
        c.body.setNextKinematicTranslation(_rt);
        _rq.x = _q.x;
        _rq.y = _q.y;
        _rq.z = _q.z;
        _rq.w = _q.w;
        c.body.setNextKinematicRotation(_rq);
      }
      if (this.gndJob < 2 * NP) this.groundStep();
      return;
    }
    // falling cabins: impact moment, then freeze
    for (const c of this.cabins) {
      if (!c.body || (c.state !== 'fall' && c.state !== 'down')) continue;
      c.t += dt;
      const lv = c.body.linvel(_rv);
      const sp = len3(lv.x, lv.y, lv.z);
      if (c.state === 'fall' && c.t > 0.6 && c.prevV - sp > 18) {
        c.state = 'down';
        const p = c.body.translation(_rt);
        _v.set(p.x, p.y, p.z);
        const ctx = this.ctx;
        ctx.damage?.apply({ position: _v, radius: 9, impulse: 6e4, kind: 'impact', source: 'alpine.cabin', legacyEvent: false });
        ctx.damage?.debris.burst(_v, { count: 14, size: 0.8, look: 'metal', color: c.side === 0 ? COL.red : 0xe0a82c, speed: 16 });
        ctx.damage?.debris.burst(_v, { count: 10, size: 0.35, look: 'glass', speed: 12 });
        ctx.fx.dust(_v, 1.6);
        ctx.events.emit('vibrate', { pattern: [60, 30, 90] });
        this.onMoment('impact', { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z });
      }
      c.prevV = sp;
      if (c.t > CFG.cable.freezeS || (c.state === 'down' && sp < 0.3 && c.t > 4)) {
        c.body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
        c.state = 'frozen';
      }
    }
    if (this.simT > 0) this.simulate(dt);
  }

  /** Verlet ropes after the cut (pinned at the standing supports, the cut constraint gone, the ground under them). */
  private simulate(dt: number): void {
    this.simT -= dt;
    const g = 9.81 * dt * dt;
    for (let s = 0; s < 2; s++) {
      const P = this.pts[s], Q = this.prev[s], Gd = this.gnd[s];
      for (let i = 0; i < NP; i++) {
        if (this.pin[i]) continue;
        const k = i * 3;
        const x = P[k], y = P[k + 1], z = P[k + 2];
        P[k] += (x - Q[k]) * 0.995;
        P[k + 1] += (y - Q[k + 1]) * 0.995 - g;
        P[k + 2] += (z - Q[k + 2]) * 0.995;
        Q[k] = x;
        Q[k + 1] = y;
        Q[k + 2] = z;
      }
      for (let it = 0; it < 8; it++) {
        for (let i = 1; i < NP; i++) {
          if (i - 1 === this.cut) continue;
          const a = (i - 1) * 3, b = i * 3;
          const dx = P[b] - P[a], dy = P[b + 1] - P[a + 1], dz = P[b + 2] - P[a + 2];
          const d = len3(dx, dy, dz) || 1e-6;
          const diff = (d - this.seg0[i]) / d;
          const pa = this.pin[i - 1], pb = this.pin[i];
          if (pa && pb) continue;
          const wa = pa ? 0 : pb ? 1 : 0.5, wb = pb ? 0 : pa ? 1 : 0.5;
          P[a] += dx * diff * wa;
          P[a + 1] += dy * diff * wa;
          P[a + 2] += dz * diff * wa;
          P[b] -= dx * diff * wb;
          P[b + 1] -= dy * diff * wb;
          P[b + 2] -= dz * diff * wb;
        }
      }
      for (let i = 0; i < NP; i++) {
        const k = i * 3 + 1;
        if (P[k] < Gd[i] + 0.3) {
          P[k] = Gd[i] + 0.3;
          Q[k] = P[k];
          Q[k - 1] = P[k - 1] * 0.6 + Q[k - 1] * 0.4;
          Q[k + 1] = P[k + 1] * 0.6 + Q[k + 1] * 0.4;
        }
      }
    }
    this.writeRope();
  }

  private cleanup = false;
  /** Per frame: cabin instances follow the schedule / their bodies; the plane snag test. */
  update(dt: number): void {
    const an = this.batch.mesh.position;
    if (this.cleanup) {
      this.cleanup = false;
      if (this.body) this.ctx.physics.world.removeRigidBody(this.body);
      this.body = null;
      this.cols.length = 0;
      this.dmg?.unregister();
      this.dmg = null;
    }
    for (const c of this.cabins) {
      if (!c.body) {
        // not initialised yet: ride the schedule visually
        this.pointAt(c.side, c.side === 0 ? this.sch.u : this.length - this.sch.u, _v);
        _m.makeTranslation(an.x + _v.x, an.y + _v.y, an.z + _v.z);
        this.batch.setWorld(c.id, _m);
        continue;
      }
      const p = c.body.translation(_rt);
      const r = c.body.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      // the instance origin is the carriage: HANG above the cabin centre (in the cabin's frame)
      _w.set(0, HANG, 0).applyQuaternion(_q);
      _m.compose(_v.set(p.x + _w.x, p.y + _w.y, p.z + _w.z), _q, _s);
      this.batch.setWorld(c.id, _m);
    }
    if (this.cut < 0) this.snagTest(dt);
  }

  /** A fast player (plane, car flying off the jump, hero) within snagR of a rope snaps it. */
  private readonly lastF = new THREE.Vector3(NaN, 0, 0);
  private snagTest(dt: number): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus;
    if (!f) return;
    const an = this.batch.mesh.position;
    const rx = f.x - an.x, ry = f.y - an.y, rz = f.z - an.z;
    // speed from the focus' anchor-relative motion (teleports / origin shifts: ignore jumps > 150 m)
    const moved = Number.isFinite(this.lastF.x) ? len3(rx - this.lastF.x, ry - this.lastF.y, rz - this.lastF.z) : 0;
    this.lastF.set(rx, ry, rz);
    const sp = moved < 150 && dt > 0 ? moved / dt : 0;
    // broad: distance to the line's horizontal segment
    const sx = this.K.sup[0] - this.a.x, sz = this.K.sup[1] - this.a.z;
    const t = (rx - sx) * this.K.dx + (rz - sz) * this.K.dz;
    if (t < -20 || t > this.K.span + 20) return;
    const lat = Math.abs(-(rx - sx) * this.K.dz + (rz - sz) * this.K.dx);
    if (lat > ALPINE_SITES.cable.track + CFG.cable.snagR + 2) return;
    const i = Math.max(0, Math.min(NP - 2, Math.floor((t / this.K.span) * (NP - 1))));
    let y = -1e9;
    for (let s = 0; s < 2; s++) y = Math.max(y, this.pts[s][i * 3 + 1]);
    if (Math.abs(ry - y) > CFG.cable.snagR) return;
    if (sp < CFG.cable.snagSpeed) return;
    this.snap(i, 'snag');
  }

  private writeRope(): void {
    const pos = this.ropePos.array as Float32Array;
    const nor = this.ropeNor.array as Float32Array;
    const R = 0.28;
    const lx = -this.K.dz, lz = this.K.dx;
    for (let s = 0; s < 2; s++) {
      const P = this.pts[s];
      for (let i = 0; i < NP; i++) {
        const i0 = Math.max(0, i - 1), i1 = Math.min(NP - 1, i + 1);
        let tx = P[i1 * 3] - P[i0 * 3], ty = P[i1 * 3 + 1] - P[i0 * 3 + 1], tz = P[i1 * 3 + 2] - P[i0 * 3 + 2];
        const tl = len3(tx, ty, tz) || 1;
        tx /= tl;
        ty /= tl;
        tz /= tl;
        // n2 = t × l (perpendicular to the rope and the lateral axis)
        let nx = ty * lz, ny = tz * lx - tx * lz, nz = -ty * lx;
        const nl = len3(nx, ny, nz) || 1;
        nx /= nl;
        ny /= nl;
        nz /= nl;
        for (let r = 0; r < 3; r++) {
          const a = (r / 3) * Math.PI * 2;
          const ca = Math.cos(a), sa = Math.sin(a);
          const ox = lx * ca + nx * sa, oy = ny * sa, oz = lz * ca + nz * sa;
          const k = ((s * NP + i) * 3 + r) * 3;
          pos[k] = P[i * 3] + ox * R;
          pos[k + 1] = P[i * 3 + 1] + oy * R;
          pos[k + 2] = P[i * 3 + 2] + oz * R;
          nor[k] = ox;
          nor[k + 1] = oy;
          nor[k + 2] = oz;
        }
      }
    }
    this.ropePos.needsUpdate = true;
    this.ropeNor.needsUpdate = true;
  }

  /** Where the cabins are (ABSOLUTE), for the state / commands. */
  cabinInfo(): { state: string; y: number; agl: number }[] {
    const an = this.batch.mesh.position;
    return this.cabins.map((c) => {
      if (c.body) {
        const p = c.body.translation(_rt);
        const o = this.ctx.origin.offset;
        const g = alpineGround(p.x + o.x, p.z + o.z);
        return { state: c.state, y: Math.round(p.y), agl: Math.round(p.y - (Number.isFinite(g) ? g : p.y)) };
      }
      return { state: c.state, y: Math.round(an.y), agl: 0 };
    });
  }

  /** ABSOLUTE point at fraction f of the line, at rope height (aim / viewpoints). */
  pointAbs(f: number, out: THREE.Vector3): THREE.Vector3 {
    const i = Math.max(0, Math.min(NP - 1, Math.round(f * (NP - 1))));
    const P = this.pts[0];
    out.set(P[i * 3] + this.a.x, P[i * 3 + 1] + this.a.y, P[i * 3 + 2] + this.a.z);
    return out;
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    for (const c of this.cabins) {
      if (c.body) w.removeRigidBody(c.body);
      c.body = null;
    }
    if (this.body) w.removeRigidBody(this.body);
    this.body = null;
    this.dmg?.unregister();
    this.dmg = null;
    this.rope.removeFromParent();
    this.rope.geometry.dispose();
  }
}

