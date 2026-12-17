import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../../features/damage/types';
import type { BlastInfo, PartDamageKind, PartDamageOpts, PlanePartInfo, PlaneTypeId, TrackedPlane, WreckPiece } from '../types';

/**
 * P03 · PER-PART PLANE DAMAGE (`breakup.damagePart`), the one hook behind every weapon, E03 lightning, H05 punches and
 * sky-traffic damage. Each tracked plane (yours, every sky plane) gets an HP per part; hits accumulate damage points
 * and cross thresholds that go through the existing breakup flows:
 *  - engine ≥ 35 % → fire (your plane: planes.explodeEngine(i), the key 1–4 flow; sky: engine damaged + fire trail),
 *    100 % → torn off (breakModes.engineMount via breakJoints),
 *  - wing segment 100 % → the joint inboard of it (your plane: tip = breakWing 'far', mid / root = 'half'),
 *  - fin / tailplane / tail cone 100 % → the tail joints (your plane: explodeTail),
 *  - fuselage section 100 % → its joints (centre = explodeMiddle), cockpit / nose / canopy / gear the same,
 *  - all parts summed > 250 % → explodeTotal (your plane: planes.explode).
 * Every tracked plane is also a D01 destructible (`ctx.damage`): bullets, blasts, beams and lightning that reach it
 * resolve to the part hit (collider tag `data.part`) or, for area hits, every part within the blast (box distance,
 * falloff 1 − d/r). O(parts) per hit, no allocations on the hit path.
 */

const TYPE_SIZE: Record<PlaneTypeId, number> = { prop: 0.4, bizjet: 0.7, airliner: 1, jumbo: 1.4, viper: 0.8, hammerhead: 0.8, wraith: 0.8, bomber: 1.2, cargo: 1.0, seaplane: 0.45, flyingboat: 1.5, glider: 0.35, gyre: 1.1 };
const R_ENGINE = 1, R_WING = 2, R_TAIL = 3, R_FUSE = 4, R_NOSE = 5, R_OTHER = 6;
const F_FIRE = 1, F_GONE = 2;
const ENGINE_FIRE = 0.35;
const TOTAL = 2.5;
/** D01 kinds → part-damage kinds (quakes don't hurt planes). */
const KIND: Record<string, PartDamageKind | undefined> = {
  explosion: 'explosion', impact: 'impact', crush: 'impact', flood: 'impact', bullet: 'bullet', beam: 'beam', electric: 'electric', fire: 'fire', lava: 'fire',
};
const SEVERITY = { hit: 0, fire: 1, torn: 2, break: 3, total: 4 } as const;
type What = keyof typeof SEVERITY;

interface PState {
  plane: TrackedPlane;
  parts: PlanePartInfo[];
  index: Map<string, number>;
  hp: Float32Array;
  dmg: Float32Array;
  char: Float32Array;
  role: Uint8Array;
  flags: Uint8Array;
  side: Int8Array;
  /** Wing segments: 1 root, 2 mid, 3 tip. */
  seg: Uint8Array;
  /** Engine button number (1-based) or 0. */
  eng: Uint8Array;
  /** Wing segments per side (L, R). */
  segsL: number;
  segsR: number;
  total: boolean;
  broke: boolean;
  hits: number;
  handle: DestructibleHandle | null;
  center: THREE.Vector3;
  skyId: number | null;
}

const _a = new THREE.Vector3();
const _l = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const ZERO = new THREE.Vector3();
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);

export interface PartDamageHost {
  breakJoints(plane: TrackedPlane, ids: string[], blast?: BlastInfo): WreckPiece[];
  explodeTotal(plane: TrackedPlane): void;
}

export class PartDamage {
  private states = new Map<TrackedPlane, PState>();
  private busy = 0;
  private lastPar: THREE.Object3D | null = null;
  private ev = {
    plane: null as unknown as TrackedPlane, part: '', amount: 0, frac: 0, kind: '', source: '', what: 'hit' as What,
    position: new THREE.Vector3(), skyId: null as number | null, first: false, ref: null as unknown,
  };
  /** P08: the D01 sourceRef of the hit being resolved (an X01 WeaponHost: who fired), null outside onHit. */
  private curRef: unknown = null;

  constructor(private ctx: GameContext, private host: PartDamageHost) {}

  // ─────────────────────────────── registration ───────────────────────────────
  /** A (re-)tracked plane starts intact: fresh HP table + D01 registration of its body colliders. */
  track(plane: TrackedPlane): void {
    let st = this.states.get(plane);
    if (st) {
      st.dmg.fill(0);
      st.char.fill(0);
      st.flags.fill(0);
      st.total = st.broke = false;
      st.hits = 0;
      this.unregister(st);
    } else {
      st = this.create(plane);
      this.states.set(plane, st);
    }
    this.register(st);
  }

  untrack(plane: TrackedPlane): void {
    const st = this.states.get(plane);
    if (!st) return;
    this.unregister(st);
    this.states.delete(plane);
  }

  /** Drop the states of planes the breakup system no longer tracks (clear / prune). */
  sync(isTracked: (p: TrackedPlane) => boolean): void {
    for (const [p, st] of this.states) {
      if (isTracked(p)) continue;
      this.unregister(st);
      this.states.delete(p);
    }
  }

  /** A wreck piece's new collider joins the plane's D01 handle (direct hits on falling pieces). */
  bindCollider(plane: TrackedPlane, handle: number): void {
    const st = this.states.get(plane);
    try {
      st?.handle?.bindCollider(handle);
    } catch {
      /* D01 gone */
    }
  }

  clearAll(): void {
    for (const st of this.states.values()) this.unregister(st);
    this.states.clear();
  }

  private create(plane: TrackedPlane): PState {
    const vis = plane.visual;
    const parts = vis.parts;
    const n = parts.length;
    // X08-c: a resized plane is as tough as its skin is big (area: × s²)
    const rs = vis.root.scale.x > 0 ? vis.root.scale.x : 1;
    const size = (TYPE_SIZE[plane.type] ?? 1) * clamp(rs * rs, 0.05, 25);
    const st: PState = {
      plane, parts, index: new Map(), hp: new Float32Array(n), dmg: new Float32Array(n), char: new Float32Array(n),
      role: new Uint8Array(n), flags: new Uint8Array(n), side: new Int8Array(n), seg: new Uint8Array(n), eng: new Uint8Array(n),
      segsL: 0, segsR: 0, total: false, broke: false, hits: 0, handle: null, center: new THREE.Vector3(),
      skyId: typeof (plane as { sky?: unknown }).sky === 'number' ? (plane as unknown as { sky: number }).sky : null,
    };
    // wing segments per side: root = lowest index present, tip = highest
    const segs = (s: 'L' | 'R') => [1, 2, 3].filter((k) => !!vis.partByName[`wing${s}${k}`]);
    const sl = segs('L'), sr = segs('R');
    st.segsL = sl.length;
    st.segsR = sr.length;
    for (let i = 0; i < n; i++) {
      const p = parts[i];
      const nm = p.name;
      st.index.set(nm, i);
      let role = R_OTHER;
      let k = 2;
      if (p.kind === 'engine') {
        role = R_ENGINE;
        k = 1;
        st.eng[i] = parseInt(nm.slice(6), 10) || 0;
        const e = vis.engines.find((x) => x.index === st.eng[i]);
        st.side[i] = e ? (Math.sign(e.thrustPoint.x) as -1 | 0 | 1) : 0;
      } else if (/^wing[LR]\d$/.test(nm)) {
        role = R_WING;
        const s = nm[4] as 'L' | 'R';
        const list = s === 'L' ? sl : sr;
        const kk = parseInt(nm[5], 10);
        st.side[i] = s === 'L' ? 1 : -1;
        const tip = kk === list[list.length - 1] && list.length > 1;
        const root = kk === list[0];
        st.seg[i] = tip ? 3 : root ? 1 : 2;
        k = tip ? 1.2 : root ? 3.5 : 2;
      } else if (nm === 'fin' || nm === 'finL' || nm === 'finR' || nm.startsWith('tailplane')) {
        role = R_TAIL;
        k = 1.5;
        st.side[i] = nm.endsWith('L') ? 1 : nm.endsWith('R') ? -1 : 0;
      } else if (nm === 'tailCone') {
        role = R_TAIL;
        k = 2;
      } else if (nm.startsWith('fuselage')) {
        role = R_FUSE;
        k = 4;
      } else if (nm === 'cockpit' || nm === 'nose') {
        role = R_NOSE;
        k = 2.5;
      } else if (nm === 'canopy') k = 1;
      else if (p.kind === 'gear') k = 1.5;
      else if (nm.startsWith('strut')) k = 1.2;
      st.role[i] = role;
      st.hp[i] = Math.max(5, 100 * k * size);
    }
    return st;
  }

  private register(st: PState): void {
    const D = this.ctx.damage;
    const body = st.plane.body;
    if (!D || !body) return;
    const vis = st.plane.visual;
    const cols: number[] = [];
    try {
      for (let c = 0; c < body.numColliders(); c++) cols.push(body.collider(c).handle);
      const t = body.translation();
      st.center.set(t.x, t.y, t.z);
      st.handle = D.register({
        kind: 'plane', material: 'metal', center: st.center, radius: Math.max(vis.dims.length, vis.dims.span) * 0.5 * (vis.root.scale.x || 1) + 1,
        hp: Infinity, colliders: cols, owner: st.plane, noTarget: true, minAmount: 0.25,
        // metal's bullet 0.5 / electric 1.5 are undone here: rounds deal their dp, the engine factor is ours
        resist: { bullet: 2, electric: 1 / 1.5 },
        onHit: (_h, hit) => this.onHit(st, hit),
      });
    } catch (err) {
      reportError('[breakup] D01 plane registration failed', err);
      st.handle = null;
    }
  }

  private unregister(st: PState): void {
    const h = st.handle;
    st.handle = null;
    try {
      h?.unregister();
    } catch {
      /* D01 gone */
    }
  }

  /** Per frame: D01 handles follow their planes (the intact root, else the centre section's piece). */
  update(): void {
    for (const st of this.states.values()) {
      const h = st.handle;
      if (!h) continue;
      const vis = st.plane.visual;
      if (st.plane.body) st.center.copy(vis.root.position);
      else {
        const c = vis.partByName.fuselageCenter ?? vis.parts[0];
        const o = c?.object;
        if (!o?.parent) continue;
        const e = o.matrixWorld.elements;
        st.center.set(e[12], e[13], e[14]);
      }
      h.setPose(st.center);
    }
  }

  // ─────────────────────────────── public ───────────────────────────────
  damagePart(plane: TrackedPlane, part: string, amount: number, o: PartDamageOpts): void {
    const st = this.states.get(plane);
    if (!st || st.total || !(amount > 0) || !Number.isFinite(amount)) return;
    let i = st.index.get(part) ?? -1;
    if (i < 0 && o.at) i = this.nearestPart(st, o.at);
    if (i < 0) i = st.index.get('fuselageCenter') ?? 0;
    // P06: a hit into an open bomb bay (bombers, doors > half open) counts double on the centre fuselage
    if ((plane.bayOpen ?? 0) > 0.5 && i === st.index.get('fuselageCenter')) amount *= CONFIG.planes.bomber.bay.bayHitMul;
    const at = o.at ?? this.partCentre(st, i, _a);
    this.apply(st, i, amount, o.kind, at, o.radius ?? 0, o.source ?? '');
  }

  partDamage(plane: TrackedPlane, part: string): number {
    const st = this.states.get(plane);
    const i = st?.index.get(part);
    return st && i !== undefined ? st.dmg[i] / st.hp[i] : 0;
  }

  /** An engine that already burns (G03 hand-over: its fire came with the visual): on fire, no second blast. */
  markBurning(plane: TrackedPlane, part: string): void {
    const st = this.states.get(plane);
    const i = st?.index.get(part);
    if (!st || i === undefined) return;
    st.dmg[i] = Math.max(st.dmg[i], st.hp[i] * (ENGINE_FIRE + 0.01));
    st.flags[i] |= F_FIRE;
  }

  /** Part HP (damage points) of one part, 0 when unknown. */
  partHp(plane: TrackedPlane, part: string): number {
    const st = this.states.get(plane);
    const i = st?.index.get(part);
    return st && i !== undefined ? st.hp[i] : 0;
  }

  // ─────────────────────────────── D01 resolver ───────────────────────────────
  private onHit(st: PState, hit: DamageHit): void {
    const inp = hit.input;
    const src = inp.source ?? '';
    // the plane's own blasts and crashes come back as bridged 'plane.*' applies: the breakup system did those already
    if (src.startsWith('plane.') || st.total) return;
    const kind = KIND[inp.kind];
    if (!kind) return;
    let amount = hit.amount;
    if (!(amount > 0)) return;
    const ref = inp.sourceRef as { excludeBody?: unknown } | null | undefined;
    if (ref && typeof ref === 'object' && st.plane.body && ref.excludeBody === st.plane.body) amount *= 0.3; // X01: own blasts 30 %
    this.curRef = inp.sourceRef ?? null;
    try {
      this.onHitApply(st, hit, inp, kind, amount, src);
    } finally {
      this.curRef = null;
    }
  }

  private onHitApply(st: PState, hit: DamageHit, inp: DamageHit['input'], kind: PartDamageKind, amount: number, src: string): void {
    const explosive = kind === 'explosion' || (kind === 'impact' && inp.radius >= 2);
    const i = inp.collider !== undefined ? this.partOfCollider(st, inp.collider) : -1;
    if (i >= 0) {
      this.apply(st, i, amount, kind, hit.point, explosive ? inp.radius : 0, src);
      return;
    }
    // area hit: every part within the blast, by distance to its box (falloff 1 − d/r); none → the nearest takes it
    this.lastPar = null;
    const full = hit.falloff > 0.02 ? amount / hit.falloff : amount;
    const r = Math.max(0.5, inp.radius);
    let best = -1, bestD = Infinity, main = -1, mainA = 0;
    for (let j = 0; j < st.parts.length; j++) {
      const d = this.boxDist(st, j, inp.position);
      if (d < bestD) {
        bestD = d;
        best = j;
      }
      if (d >= r) continue;
      const a = full * (1 - d / r);
      this.add(st, j, a, kind);
      if (a > mainA) {
        mainA = a;
        main = j;
      }
    }
    if (main < 0) {
      if (best < 0) return;
      main = best;
      mainA = amount;
      this.add(st, best, amount, kind);
    }
    this.finish(st, main, mainA, kind, hit.point, src);
  }

  private partOfCollider(st: PState, handle: number): number {
    const tag = this.ctx.physics.tagOf(handle);
    const pn = (tag?.data as { part?: string } | undefined)?.part;
    return pn !== undefined ? (st.index.get(pn) ?? -1) : -1;
  }

  // ─────────────────────────────── damage + thresholds ───────────────────────────────
  private mult(st: PState, i: number, kind: PartDamageKind): number {
    if (kind === 'fire') return 0.5;
    if (kind === 'electric' && st.role[i] === R_ENGINE) return 1.5;
    return 1;
  }

  private add(st: PState, i: number, amount: number, kind: PartDamageKind): void {
    st.dmg[i] += amount * this.mult(st, i, kind);
  }

  private apply(st: PState, i: number, amount: number, kind: PartDamageKind, at: THREE.Vector3, radius: number, src: string): void {
    this.add(st, i, amount, kind);
    if (radius > 1.5) {
      // splash: the other parts within the blast take amount × (1 − d/r)
      this.lastPar = null;
      for (let j = 0; j < st.parts.length; j++) {
        if (j === i) continue;
        const d = this.boxDist(st, j, at);
        if (d < radius) this.add(st, j, amount * (1 - d / radius), kind);
      }
    }
    this.finish(st, i, amount, kind, at, src);
  }

  private finish(st: PState, i: number, amount: number, kind: PartDamageKind, at: THREE.Vector3, src: string): void {
    st.hits++;
    let what: What = 'hit';
    if (!this.busy) {
      this.busy++;
      try {
        what = this.evaluate(st, at, amount);
      } catch (err) {
        reportError('[breakup] part damage threshold failed', err);
      } finally {
        this.busy--;
      }
    }
    // bullets walking across the skin: a couple of panels peel off every 4th hit
    if (kind === 'bullet' && (st.hits & 3) === 0) {
      const body = st.plane.body;
      const lv = body ? body.linvel() : ZERO;
      this.ctx.fx.debrisBurst?.({ position: at, velocity: _v.set(lv.x, lv.y, lv.z), count: 2, size: clamp(st.plane.visual.dims.span * 0.012, 0.2, 0.7), kind: 'panel' });
    }
    const e = this.ev;
    e.plane = st.plane;
    e.part = st.parts[i]?.name ?? '';
    e.amount = amount;
    e.frac = st.dmg[i] / st.hp[i];
    e.kind = kind;
    e.source = src;
    e.what = what;
    e.position.copy(at);
    e.skyId = st.skyId;
    e.ref = this.curRef;
    e.first = (what === 'break' || what === 'total') && !st.broke;
    if (what === 'break' || what === 'total') st.broke = true;
    this.ctx.events.emit('planes.partDamage', e);
  }

  /** Charring + every threshold crossed since the last hit; returns the most severe one. */
  private evaluate(st: PState, at: THREE.Vector3, amount: number): What {
    const vis = st.plane.visual;
    const P = this.ctx.planes;
    const mine = P.currentTracked === st.plane;
    const routed = mine && P.active && !P.crashed;
    let worst: What = 'hit';
    let sum = 0;
    const energy = clamp(amount * 4, 400, 4200);
    for (let i = 0; i < st.parts.length; i++) {
      const f = st.dmg[i] / st.hp[i];
      sum += f < 1 ? f : 1;
      if (f - st.char[i] >= 0.04 || (f >= 1 && st.char[i] < 1)) {
        st.char[i] = f < 1 ? f : 1;
        vis.setCharred(st.parts[i].name, 0.1 + 0.8 * st.char[i]);
      }
      if (st.flags[i] & F_GONE || st.total) continue;
      const role = st.role[i];
      if (role === R_ENGINE) {
        if (f >= ENGINE_FIRE && !(st.flags[i] & F_FIRE)) {
          st.flags[i] |= F_FIRE;
          this.engineFire(st, i, routed);
          if (SEVERITY[worst] < SEVERITY.fire) worst = 'fire';
        }
        if (f >= 1) {
          st.flags[i] |= F_GONE;
          this.engineTear(st, i, mine);
          if (SEVERITY[worst] < SEVERITY.torn) worst = 'torn';
        }
      } else if (f >= 1) {
        st.flags[i] |= F_GONE;
        if (this.breakPart(st, i, routed, at, energy) && SEVERITY[worst] < SEVERITY.break) worst = 'break';
      }
    }
    if (!st.total && sum > TOTAL) {
      st.total = true;
      if (routed) P.explode();
      else this.host.explodeTotal(st.plane);
      st.plane.onPartDamage?.('fuselageCenter', 'total', 0);
      worst = 'total';
    }
    return worst;
  }

  private engineFire(st: PState, i: number, routed: boolean): void {
    const k = st.eng[i];
    const plane = st.plane;
    if (routed) {
      this.ctx.planes.explodeEngine(k); // the key 1–4 flow: caution, HUD, yaw kick, fire spread
    } else {
      const vis = plane.visual;
      const info = st.parts[i];
      const e = vis.engines.find((x) => x.index === k);
      try {
        vis.setEngineDamaged(k, true);
      } catch {
        /* disposed */
      }
      const r = e ? Math.max(0.4, e.radius) : 0.8;
      // the exhaust point in the nacelle's own frame (parts keep their rest transform in every parent)
      _m.compose(info.object.position, info.object.quaternion, info.object.scale).invert();
      const off = (e ? e.exhaustPoint.clone() : info.com.clone()).applyMatrix4(_m);
      this.ctx.fx.attachTrail?.(info.object, off, { fire: 1, smoke: 1, size: clamp(r * 1.6, 0.6, 2.6) });
      const body = plane.body;
      const lv = body ? body.linvel() : ZERO;
      _v.set(lv.x, lv.y, lv.z);
      this.partCentre(st, i, _a);
      this.ctx.fx.explosionEx?.({ position: _a.clone(), velocity: _v.clone(), radius: Math.max(2.5, r * 3.2), kind: 'engine' });
      this.ctx.fx.debrisBurst?.({ position: _a, velocity: _v, count: 6, size: r * 0.5, kind: 'metal' });
    }
    plane.onPartDamage?.(st.parts[i].name, 'fire', st.side[i]);
  }

  private engineTear(st: PState, i: number, mine: boolean): void {
    const plane = st.plane;
    const k = st.eng[i];
    const mount = plane.visual.breakModes.engineMount[k];
    if (mount && !plane.brokenJoints.has(mount)) {
      this.partCentre(st, i, _a);
      this.breakJoints(plane, [mount], { center: _a.clone(), energy: 600, kind: 'engine' });
      if (mine) this.ctx.events.emit('masterCaution', { text: `ENGINE ${k} SEPARATED`, level: 'warning' });
    }
    plane.onPartDamage?.(st.parts[i].name, 'torn', st.side[i]);
  }

  /** A structural part reached 100 %: returns true for a structural break (wing, tail, fuselage, nose). */
  private breakPart(st: PState, i: number, routed: boolean, at: THREE.Vector3, energy: number): boolean {
    const plane = st.plane;
    const vis = plane.visual;
    const P = this.ctx.planes;
    const name = st.parts[i].name;
    const role = st.role[i];
    const blast = (kind: BlastInfo['kind']): BlastInfo => ({ center: at.clone(), energy, kind });
    if (role === R_WING) {
      const side = st.side[i] > 0 ? 'L' : 'R';
      const segs = side === 'L' ? st.segsL : st.segsR;
      if (routed && P.breakWing && segs >= 2) P.breakWing(side, st.seg[i] === 3 ? 'far' : 'half');
      else {
        const id = this.inboardJoint(st, i);
        if (id) this.breakJoints(plane, [id], blast('impact'));
      }
    } else if (role === R_TAIL) {
      if (routed) P.explodeTail();
      else {
        const bm = vis.breakModes;
        const ids = [...bm.tailRequired, ...bm.tailOptional.filter(() => Math.random() < 0.5)];
        this.jointsOf(plane, name, ids);
        this.breakJoints(plane, ids, blast('tail'));
      }
    } else if (role === R_FUSE && name === 'fuselageCenter') {
      if (routed) P.explodeMiddle();
      else this.breakJoints(plane, vis.breakModes.middle.slice(), blast('middle'));
    } else {
      // another fuselage section, the cockpit / nose, the canopy, a gear leg, a strut: its own joints
      const ids: string[] = [];
      this.jointsOf(plane, name, ids);
      if (ids.length) this.breakJoints(plane, ids, blast('impact'));
    }
    const structural = role === R_WING || role === R_TAIL || role === R_FUSE || role === R_NOSE;
    if (structural) plane.onPartDamage?.(name, 'break', st.side[i]);
    return structural;
  }

  private breakJoints(plane: TrackedPlane, ids: string[], blast: BlastInfo): void {
    if (!ids.length) return;
    try {
      this.host.breakJoints(plane, ids, blast);
    } catch {
      /* already in pieces */
    }
  }

  /** The joint that holds wing segment i on: toward the root, the root's to the fuselage. */
  private inboardJoint(st: PState, i: number): string | null {
    const vis = st.plane.visual;
    const nm = st.parts[i].name;
    const s = nm[4];
    const k = parseInt(nm[5], 10);
    for (let kk = k - 1; kk >= 1; kk--) {
      const id = `wing${s}${kk}|${nm}`;
      if (vis.joints.some((j) => j.id === id)) return id;
    }
    const pre = `wing${s}`;
    const j = vis.joints.find((x) => (x.a === nm && !x.b.startsWith(pre)) || (x.b === nm && !x.a.startsWith(pre)));
    return j ? j.id : (vis.joints.find((x) => x.a === nm || x.b === nm)?.id ?? null);
  }

  private jointsOf(plane: TrackedPlane, name: string, out: string[]): void {
    for (const j of plane.visual.joints) if ((j.a === name || j.b === name) && !out.includes(j.id)) out.push(j.id);
  }

  // ─────────────────────────────── geometry ───────────────────────────────
  /** World (LOCAL) centre of part i's box: its parent is the root or a wreck group, both in the root frame. */
  private partCentre(st: PState, i: number, out: THREE.Vector3): THREE.Vector3 {
    const info = st.parts[i];
    const par = info.object.parent;
    out.copy(info.boxCenter);
    if (par) out.applyMatrix4(par.matrixWorld);
    return out;
  }

  /** Distance from a LOCAL point to part j's box (root-space AABB in its parent's frame); Infinity if gone / hidden. */
  private boxDist(st: PState, j: number, p: THREE.Vector3): number {
    const info = st.parts[j];
    const par = info.object.parent;
    if (!par || !info.object.visible) return Infinity;
    if (par !== this.lastPar) {
      _inv.copy(par.matrixWorld).invert();
      this.lastPar = par;
    }
    _l.copy(p).applyMatrix4(_inv);
    const c = info.boxCenter, h = info.halfExtents;
    const dx = Math.max(0, Math.abs(_l.x - c.x) - h.x);
    const dy = Math.max(0, Math.abs(_l.y - c.y) - h.y);
    const dz = Math.max(0, Math.abs(_l.z - c.z) - h.z);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  private nearestPart(st: PState, p: THREE.Vector3): number {
    this.lastPar = null;
    let best = -1, bd = Infinity;
    for (let j = 0; j < st.parts.length; j++) {
      const d = this.boxDist(st, j, p);
      if (d < bd) {
        bd = d;
        best = j;
      }
    }
    return best;
  }
}

/** Part-name aliases of the `planedamage` / `damage <part>` film helper. */
function resolvePart(word: string, names: string[]): string | null {
  const w = word.toLowerCase();
  const exact = names.find((n) => n.toLowerCase() === w);
  if (exact) return exact;
  const alias: Record<string, string[]> = {
    tail: ['fin', 'finL', 'tailCone'], fin: ['fin', 'finL'], middle: ['fuselageCenter'], center: ['fuselageCenter'], centre: ['fuselageCenter'],
    fuselage: ['fuselageCenter'], rear: ['fuselageRear', 'tailCone'], front: ['fuselageFwd', 'cockpit'], nose: ['nose', 'cockpit'],
    leftwing: ['wingL3', 'wingL2', 'wingL1'], rightwing: ['wingR3', 'wingR2', 'wingR1'], lefttip: ['wingL3', 'wingL2'], righttip: ['wingR3', 'wingR2'],
    engine: ['engine1'], canopy: ['canopy', 'cockpit'],
  };
  for (const c of alias[w] ?? []) if (names.includes(c)) return c;
  return names.find((n) => n.toLowerCase().startsWith(w)) ?? null;
}

/**
 * `planedamage <part> <amount>[%] [kind]` (also `damage <part> <amount>` through D01's command): per-part damage on the
 * plane you fly, e.g. `planedamage engine2 40` → engine fire. amount = damage points (part HP: engine 100 × type size —
 * airliner 100, jumbo 140, jets 80) or a percentage of the part's HP with `%`.
 */
export function partDamageCommand(ctx: GameContext, args: string[]): string {
  const P = ctx.planes;
  const t = P.currentTracked;
  const B = ctx.breakup;
  if (!P.active || !t) return 'error: fly a plane first (fly viper | fly jumbo …)';
  if (!B.damagePart || !B.partDamage) return 'error: part damage is not available';
  const names = t.visual.parts.map((p) => p.name);
  if (!args.length || args[0] === 'list') return `parts: ${names.join(', ')}`;
  const part = resolvePart(args[0], names);
  if (!part) return `error: no part "${args[0]}" on the ${t.type} — parts: ${names.join(', ')}`;
  const raw = args[1] ?? '50';
  const pct = raw.endsWith('%');
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return 'error: planedamage <part> <amount>[%] [explosion|bullet|electric|fire|impact|beam]';
  const hp = (B as { partHp?: (p: TrackedPlane, n: string) => number }).partHp?.(t, part) ?? 100;
  const amount = pct ? (n / 100) * hp : n;
  const kinds: PartDamageKind[] = ['explosion', 'bullet', 'electric', 'fire', 'impact', 'beam'];
  const kind = kinds.find((k) => k === args[2]) ?? 'impact';
  B.damagePart(t, part, amount, { kind, source: 'command' });
  const f = B.partDamage(t, part);
  const state = f >= 1 ? (part.startsWith('engine') ? 'torn off' : 'broken') : part.startsWith('engine') && f >= ENGINE_FIRE ? 'on fire' : 'damaged';
  return `${part}: +${Math.round(amount)} → ${Math.round(f * 100)} % of ${Math.round(hp)} HP (${state})`;
}
