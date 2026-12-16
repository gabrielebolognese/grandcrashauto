import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { PlanePartInfo, PlaneVisual, TrackedPlane, WreckPiece } from '../../plane/types';
import { SS } from './config';

/**
 * E03 plane part damage: every bolt that touches a plane charges one part (superbolt: two). Charged parts re-attract
 * the next bolt, and at charge ≥ 0.75 the part fails through the EXISTING plane flows (engine fire, wing tip /
 * half wing, tailplane torn off, tail explosion, middle split, total explosion), so HUD, audio, camera, breakup and
 * the spin all react as usual. Works on the player's plane and on sky traffic (through P04's hook when it exists).
 */

/** Sky-traffic plane (src/missiles/AirTraffic SkyPlane), duck-typed. TODO(P04): ctx.skyTraffic registry. */
interface SkyPlaneLike {
  id: number;
  visual: PlaneVisual;
  tracked: TrackedPlane;
  hit: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
}
interface TrafficLike {
  planes: SkyPlaneLike[];
  markHit(p: SkyPlaneLike): void;
}
/** Optional hooks other lanes add later (P04/P03, T7). */
interface MissilesExt {
  traffic?: TrafficLike;
  damageSkyPlane?(id: number, part: string, energy: number): void;
}
interface PlanesExt {
  blackout?(seconds: number): void;
}

export interface PlaneTarget {
  tracked: TrackedPlane;
  visual: PlaneVisual;
  player: boolean;
  sky: SkyPlaneLike | null;
}

interface PartState {
  charge: number;
  char: number;
  fails: number;
}
interface PlaneRec {
  parts: Map<string, PartState>;
  total: number;
  hits: number;
}

const WEIGHT_TIP = 0.18;
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();

function isInScene(o: THREE.Object3D): boolean {
  let p: THREE.Object3D | null = o;
  while (p) {
    if ((p as THREE.Scene).isScene) return true;
    p = p.parent;
  }
  return false;
}

/** fx.sparks with the implementation's optional inherited velocity (not in IFx yet). */
function sparks(ctx: GameContext, pos: THREE.Vector3, n: THREE.Vector3, k: number, vel: THREE.Vector3): void {
  (ctx.fx.sparks as (p: THREE.Vector3, n: THREE.Vector3, k: number, v?: THREE.Vector3) => void).call(ctx.fx, pos, n, k, vel);
}

function isUnder(o: THREE.Object3D, root: THREE.Object3D): boolean {
  let p: THREE.Object3D | null = o;
  while (p) {
    if (p === root) return true;
    p = p.parent;
  }
  return false;
}

const FUSELAGE = new Set(['cockpit', 'fuselageFwd', 'fuselageCenter', 'fuselageRear', 'tailCone']);

export class PlaneStrike {
  private recs = new WeakMap<TrackedPlane, PlaneRec>();
  private trails: { owner: TrackedPlane | null; obj: THREE.Object3D; handle: TrailHandle }[] = [];
  /** Recent failures (status): newest last, max 16. */
  readonly failures: string[] = [];
  lastPart: string | null = null;
  strikesOnPlayer = 0;

  constructor(private ctx: GameContext) {}

  // ───────────────────────────── targets ─────────────────────────────
  player(): PlaneTarget | null {
    const P = this.ctx.planes;
    if (this.ctx.game.mode !== 'plane' || !P.active) return null;
    const tracked = P.currentTracked ?? null;
    const visual = P.visual;
    if (!tracked || !visual) return null;
    return { tracked, visual, player: true, sky: null };
  }

  sky(id: number): PlaneTarget | null {
    const tr = (this.ctx.missiles as unknown as MissilesExt | undefined)?.traffic;
    const p = tr?.planes.find((x) => x.id === id);
    if (!p) return null;
    return { tracked: p.tracked, visual: p.visual, player: false, sky: p };
  }

  /** The broken (split) player wreck's biggest piece, if any. */
  wreckPiece(): WreckPiece | null {
    let best: WreckPiece | null = null;
    for (const p of this.ctx.breakup.pieces) if (!best || p.mass > best.mass) best = p;
    return best;
  }

  /** Intact (or partly broken) plane still flying as one body. */
  intact(t: PlaneTarget): boolean {
    return !!t.tracked.body;
  }

  /** World position + velocity of the plane body (scene space). */
  planePos(t: PlaneTarget, out: THREE.Vector3): THREE.Vector3 {
    t.visual.root.updateWorldMatrix(true, false);
    return out.setFromMatrixPosition(t.visual.root.matrixWorld);
  }

  planeVel(t: PlaneTarget, out: THREE.Vector3): THREE.Vector3 {
    if (t.player) return out.copy(this.ctx.planes.state.velocity);
    if (t.sky) return out.copy(t.sky.vel);
    const b = t.tracked.body;
    if (b) {
      const v = b.linvel();
      return out.set(v.x, v.y, v.z);
    }
    return out.set(0, 0, 0);
  }

  private rec(t: TrackedPlane): PlaneRec {
    let r = this.recs.get(t);
    if (!r) this.recs.set(t, (r = { parts: new Map(), total: 0, hits: 0 }));
    return r;
  }

  /** Part charges of a plane (status). */
  charges(t: TrackedPlane | null | undefined): Record<string, number> {
    const out: Record<string, number> = {};
    const r = t ? this.recs.get(t) : undefined;
    if (r) for (const [k, s] of r.parts) out[k] = Math.round(s.charge * 100) / 100 + s.fails * SS.fail;
    return out;
  }

  totalCharge(t: TrackedPlane | null | undefined): number {
    return (t && this.recs.get(t)?.total) || 0;
  }

  /**
   * New plane / reset: its charges start from zero; fire trails stop if their plane is gone or if they sit on the
   * new plane's (possibly recycled) visual from an earlier life.
   */
  resetFor(t: TrackedPlane | null | undefined): void {
    if (t) this.recs.delete(t);
    for (let i = this.trails.length - 1; i >= 0; i--) {
      const tr = this.trails[i];
      if ((t && tr.owner !== t && isUnder(tr.obj, t.visual.root)) || !isInScene(tr.obj)) {
        tr.handle.stop();
        this.trails.splice(i, 1);
      }
    }
  }

  // ───────────────────────────── parts ─────────────────────────────
  attached(v: PlaneVisual, name: string): PlanePartInfo | null {
    const p = v.partByName[name];
    return p && p.object.parent === v.root ? p : null;
  }

  /** Wing segments of a side that are still attached, root → tip. */
  private wingSegs(v: PlaneVisual, side: 'L' | 'R'): string[] {
    const out: string[] = [];
    for (let k = 1; k <= 3; k++) {
      const n = `wing${side}${k}`;
      if (v.partByName[n]) out.push(n);
    }
    return out;
  }

  exposure(v: PlaneVisual, name: string): number {
    const p = v.partByName[name];
    if (!p) return 0;
    if (name.startsWith('wing')) {
      const side = name[4] as 'L' | 'R';
      const segs = this.wingSegs(v, side);
      const i = segs.indexOf(name);
      if (i === segs.length - 1) return WEIGHT_TIP;
      if (i === 0) return 0.03;
      return 0.08;
    }
    if (p.kind === 'engine') return 0.07;
    if (name === 'fin') return 0.14;
    if (name.startsWith('tailplane')) return 0.06;
    if (name === 'nose') return 0.08;
    if (FUSELAGE.has(name)) return 0.04;
    if (name.startsWith('strut')) return 0.02;
    return 0;
  }

  /** Weighted random attached part (charged parts re-attract bolts); `not` = exclude (superbolt's second part). */
  pickPart(t: PlaneTarget, not: string | null = null): string | null {
    const v = t.visual;
    const r = this.recs.get(t.tracked);
    let sum = 0;
    for (const p of v.parts) {
      if (p.name === not || p.object.parent !== v.root) continue;
      const w = this.exposure(v, p.name) * ((r?.parts.get(p.name)?.charge ?? 0) > 0.05 ? SS.reattach : 1);
      sum += w;
    }
    if (sum <= 0) return null;
    let x = Math.random() * sum;
    for (const p of v.parts) {
      if (p.name === not || p.object.parent !== v.root) continue;
      const w = this.exposure(v, p.name) * ((r?.parts.get(p.name)?.charge ?? 0) > 0.05 ? SS.reattach : 1);
      x -= w;
      if (x <= 0) return p.name;
    }
    return null;
  }

  /** Root-space point where a bolt attaches to a part (wing/tailplane tip, nose tip, fin top, nacelle, roof). */
  partPoint(v: PlaneVisual, name: string, out: THREE.Vector3): THREE.Vector3 {
    const p = v.partByName[name];
    if (!p) return out.set(0, v.dims.height * 0.5, 0);
    const c = p.boxCenter, h = p.halfExtents;
    if (name.startsWith('wing') || name.startsWith('tailplane')) {
      const sx = Math.sign(c.x) || (name.endsWith('L') || name.includes('L') ? 1 : -1);
      const segs = name.startsWith('wing') ? this.wingSegs(v, name[4] as 'L' | 'R') : null;
      const tip = !segs || segs.indexOf(name) === segs.length - 1;
      return out.set(c.x + sx * h.x * (tip ? 0.92 : 0.2), c.y + h.y * 0.6, c.z - h.z * 0.1);
    }
    if (name === 'nose') return out.set(c.x, c.y + h.y * 0.1, c.z + h.z * 0.9);
    if (name === 'fin') return out.set(c.x, c.y + h.y * 0.92, c.z - h.z * 0.35);
    if (p.kind === 'engine') return out.set(c.x, c.y - h.y * 0.5, c.z + h.z * 0.2);
    return out.set(c.x, c.y + h.y * 0.95, c.z);
  }

  /** Outward direction (root space) of a part's attach point (sparks, corona arcs). */
  partNormal(v: PlaneVisual, name: string, out: THREE.Vector3): THREE.Vector3 {
    const p = v.partByName[name];
    if (!p) return out.set(0, 1, 0);
    if (name.startsWith('wing') || name.startsWith('tailplane')) return out.set(Math.sign(p.boxCenter.x) || 1, 0.25, -0.2).normalize();
    if (name === 'nose') return out.set(0, 0.15, 1).normalize();
    if (name === 'fin') return out.set(0, 1, -0.3).normalize();
    if (p.kind === 'engine') return out.set(0, -1, 0);
    return out.set(0, 1, 0);
  }

  /** The corona emitter parts of a plane: wing tips, nose, fin (+ tailplane tips). */
  coronaParts(v: PlaneVisual, out: string[]): number {
    out.length = 0;
    for (const side of ['L', 'R'] as const) {
      const segs = this.wingSegs(v, side).filter((n) => this.attached(v, n));
      if (segs.length) out.push(segs[segs.length - 1]);
    }
    for (const n of ['nose', 'fin', 'tailplaneL', 'tailplaneR']) if (this.attached(v, n)) out.push(n);
    return out.length;
  }

  /** The point where the current leaves the plane (the extremity farthest from the entry part). */
  exitPart(v: PlaneVisual, entry: string): string {
    const order = ['tailCone', 'fin', 'wingR3', 'wingL3', 'wingR2', 'wingL2', 'nose', 'fuselageRear'];
    let best = 'tailCone';
    let bestD = -1;
    const a = this.partPoint(v, entry, _v2);
    const ax = a.x, ay = a.y, az = a.z;
    for (const n of order) {
      if (n === entry || !this.attached(v, n)) continue;
      const b = this.partPoint(v, n, _v);
      const d = Math.hypot(b.x - ax, b.y - ay, b.z - az);
      if (d > bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  }

  // ───────────────────────────── a hit ─────────────────────────────
  /**
   * A bolt connected with `part` of plane `t` at world point `at`. energy: 1 = normal, superbolt hits call this for
   * two parts with superbolt = true. Returns the failure text (if the part failed) or ''.
   */
  hit(t: PlaneTarget, part: string, at: THREE.Vector3, superbolt: boolean): string {
    const { ctx } = this;
    const v = t.visual;
    const info = v.partByName[part];
    if (!info) return '';
    const r = this.rec(t.tracked);
    let st = r.parts.get(part);
    if (!st) r.parts.set(part, (st = { charge: 0, char: 0, fails: 0 }));
    const isEngine = info.kind === 'engine';
    let add = superbolt ? SS.superCharge : SS.charge + (Math.random() * 2 - 1) * SS.chargeJitter;
    if (isEngine) add *= SS.engineMul;
    // P04's sky-plane damage path when it exists (same table, its HP model)
    const mx = ctx.missiles as unknown as MissilesExt | undefined;
    if (t.sky && mx?.damageSkyPlane) {
      try {
        mx.damageSkyPlane(t.sky.id, part, add * 100);
      } catch (err) {
        reportError('[stormstrike] damageSkyPlane failed', err);
      }
    }
    st.charge += add;
    r.total += add;
    r.hits++;
    if (t.player) {
      this.lastPart = part;
      this.strikesOnPlayer++;
    }
    // every hit: sparks off the attach point, blackened skin, panel bits, a puff of smoke
    const vel = this.planeVel(t, _v2);
    t.visual.root.updateWorldMatrix(true, false);
    this.partNormal(v, part, _n).transformDirection(t.visual.root.matrixWorld);
    sparks(ctx, at, _n, superbolt ? 2 : 1.5, vel);
    ctx.fx.debrisBurst?.({ position: at, velocity: vel, count: superbolt ? 10 : 5, size: Math.max(0.25, v.dims.span * 0.006), kind: 'panel' });
    ctx.fx.smoke(at, 0.5);
    st.char = Math.min(1, st.char + SS.charring * (superbolt ? 1.6 : 1));
    v.setCharred(part, st.char);
    // the jolt: the airframe twitches under the strike (roll toward the struck side + a yaw kick)
    const body = t.tracked.body;
    if (body) {
      const I = v.inertia;
      const pp = this.partPoint(v, part, _v);
      const kick = (superbolt ? 2.2 : 1) * (0.05 + Math.random() * 0.05);
      const side = Math.sign(pp.x) || (Math.random() < 0.5 ? -1 : 1);
      _q.copy(v.root.quaternion);
      _w.set(I.x * kick * 0.4 * (Math.random() - 0.5), I.y * kick * 0.5 * side, -I.z * kick * side).applyQuaternion(_q);
      try {
        body.applyTorqueImpulse({ x: _w.x, y: _w.y, z: _w.z }, true);
      } catch {
        /* body gone */
      }
    }
    if (t.player) {
      if (superbolt) ctx.game.slowMo(0.35, 1.2);
      ctx.events.emit('masterCaution', { text: superbolt ? 'SUPERBOLT STRIKE' : 'LIGHTNING STRIKE', level: superbolt ? 'warning' : 'caution' });
      ctx.events.emit('vibrate', { pattern: superbolt ? [80, 30, 140] : [40, 25, 70] });
      try {
        ctx.cameraRig.shake(superbolt ? 0.9 : 0.55, 0.45);
      } catch {
        /* camera */
      }
    }
    let failed = '';
    if (!(t.sky && mx?.damageSkyPlane)) {
      while (st.charge >= SS.fail) {
        st.charge -= SS.fail;
        st.fails++;
        const f = this.fail(t, part, info, st.fails);
        if (f && t.player && !superbolt) ctx.game.slowMo(0.45, 0.8);
        if (f) {
          failed = f;
          this.failures.push(`${t.player ? 'you' : `sky#${t.sky?.id ?? '?'}`}: ${f}`);
          if (this.failures.length > 16) this.failures.shift();
        }
        if (!t.tracked.body) break;
      }
      // the fuel tank goes: a superbolt on a plane that has soaked up enough
      if (superbolt && r.total >= SS.totalExplode && t.tracked.body) {
        failed = 'fuel tank explosion';
        this.failures.push(`${t.player ? 'you' : `sky#${t.sky?.id ?? '?'}`}: ${failed}`);
        if (this.failures.length > 16) this.failures.shift();
        this.explodeTotal(t);
      }
    }
    return failed;
  }

  /** A strike on a wreck piece (split plane): it re-ignites. */
  hitWreck(piece: WreckPiece, at: THREE.Vector3): void {
    const { ctx } = this;
    const v = piece.body.linvel();
    _v2.set(v.x, v.y, v.z);
    sparks(ctx, at, _n.set(0, 1, 0), 1.8, _v2);
    if (piece.burning < 0.6 && ctx.fx.attachTrail) {
      piece.burning = 1;
      const h = ctx.fx.attachTrail(piece.object, _v.set(0, 0, 0), { fire: 1, smoke: 1, size: Math.max(1, Math.cbrt(piece.mass) * 0.12) });
      this.trails.push({ owner: null, obj: piece.object, handle: h });
      this.capTrails();
    }
    ctx.fx.explosionEx?.({ position: at, velocity: _v2, radius: 4, kind: 'secondary', light: false });
  }

  private capTrails(): void {
    while (this.trails.length > 10) this.trails.shift()?.handle.stop();
  }

  private trail(t: PlaneTarget, info: PlanePartInfo, rootPoint: THREE.Vector3, size: number): void {
    const fx = this.ctx.fx;
    if (!fx.attachTrail) return;
    _m.compose(info.object.position, info.object.quaternion, info.object.scale).invert();
    const off = rootPoint.clone().applyMatrix4(_m);
    const h = fx.attachTrail(info.object, off, { fire: 1, smoke: 1, size });
    this.trails.push({ owner: t.tracked, obj: info.object, handle: h });
    this.capTrails();
  }

  private breakJoints(t: PlaneTarget, ids: string[], kind: 'impact' | 'tail' | 'middle' | 'engine' = 'impact'): void {
    const ok = ids.filter((id) => !t.tracked.brokenJoints.has(id) && t.visual.joints.some((j) => j.id === id));
    if (!ok.length || !t.tracked.body) return;
    const j = t.visual.joints.find((x) => x.id === ok[0])!;
    t.visual.root.updateWorldMatrix(true, false);
    const c = j.position.clone().applyMatrix4(t.visual.root.matrixWorld);
    try {
      this.ctx.breakup.breakJoints(t.tracked, ok, { center: c, energy: 400, kind });
    } catch (err) {
      reportError('[stormstrike] breakJoints failed', err);
    }
  }

  private markSkyHit(t: PlaneTarget): void {
    if (!t.sky || t.sky.hit) return;
    try {
      (this.ctx.missiles as unknown as MissilesExt | undefined)?.traffic?.markHit(t.sky);
    } catch {
      /* gone */
    }
  }

  private explodeTotal(t: PlaneTarget): void {
    try {
      if (t.player) this.ctx.planes.explode();
      else {
        this.markSkyHit(t);
        this.ctx.breakup.explodeTotal(t.tracked);
      }
    } catch (err) {
      reportError('[stormstrike] total explosion failed', err);
    }
  }

  /** The failure table (E03 spec). Returns a short description. */
  private fail(t: PlaneTarget, part: string, info: PlanePartInfo, n: number): string {
    const { ctx } = this;
    const v = t.visual;
    const P = ctx.planes;
    const rootPt = this.partPoint(v, part, new THREE.Vector3());
    try {
      // engines: fire, then torn off the pylon
      if (info.kind === 'engine') {
        const k = parseInt(part.slice(6), 10) || 1;
        const st = t.player ? P.state.engines[k - 1]?.status : null;
        if (n === 1 && (!t.player || st === 'ok')) {
          if (t.player) P.explodeEngine(k);
          else {
            v.setEngineDamaged(k, true);
            const eng = v.engines.find((e) => e.index === k);
            this.trail(t, info, eng ? eng.exhaustPoint : rootPt, Math.max(0.6, (eng?.radius ?? 1) * 1.6));
            v.root.updateWorldMatrix(true, false);
            const at = rootPt.clone().applyMatrix4(v.root.matrixWorld);
            ctx.fx.explosionEx?.({ position: at, velocity: this.planeVel(t, _v2).clone(), radius: Math.max(2.5, (eng?.radius ?? 1) * 3), kind: 'engine' });
          }
          return `engine ${k} fire`;
        }
        // a burning engine struck again: the fire is fanned (fire points spread along the wing); the third failure
        // tears the nacelle off its pylon
        if (n < 3) {
          if (t.player && st === 'fire') P.explodeEngine(k);
          else if (!t.player) ctx.fx.smoke(rootPt.clone().applyMatrix4(v.root.matrixWorld), 1.5);
          return `engine ${k} fire spreading`;
        }
        const mount = v.breakModes.engineMount[k];
        if (mount) this.breakJoints(t, [mount], 'engine');
        return `engine ${k} torn off`;
      }
      // wings: tip → far break, middle → half break, root → fire, then the whole wing
      if (part.startsWith('wing')) {
        const side = part[4] as 'L' | 'R';
        const segs = this.wingSegs(v, side);
        const i = segs.indexOf(part);
        const tip = i === segs.length - 1;
        if (i > 0) {
          const mode: 'far' | 'half' = tip ? 'far' : 'half';
          if (t.player && P.breakWing) P.breakWing(side, mode);
          else {
            const id = `${segs[i - 1]}|${segs[i]}`;
            this.breakJoints(t, [id]);
            if (!tip) this.markSkyHit(t);
          }
          return `${side === 'L' ? 'left' : 'right'} wing ${tip ? 'tip' : 'half'} off`;
        }
        if (n === 1) {
          this.trail(t, info, rootPt.set(info.boxCenter.x - Math.sign(info.boxCenter.x) * info.halfExtents.x * 0.7, info.boxCenter.y, info.boxCenter.z), Math.max(0.8, v.dims.span * 0.03));
          if (t.player) ctx.events.emit('masterCaution', { text: `${side === 'L' ? 'LEFT' : 'RIGHT'} WING ROOT FIRE`, level: 'warning' });
          return `${side === 'L' ? 'left' : 'right'} wing root fire`;
        }
        this.breakJoints(t, [`fuselageCenter|${part}`]);
        this.markSkyHit(t);
        return `${side === 'L' ? 'left' : 'right'} wing torn off at the root`;
      }
      // tailplane: the control surface is torn off (the flight model loses it, tail-lost handling)
      if (part.startsWith('tailplane')) {
        const j = v.joints.find((x) => x.b === part);
        if (j) this.breakJoints(t, [j.id], 'tail');
        return `${part === 'tailplaneL' ? 'left' : 'right'} stabiliser torn off`;
      }
      if (part === 'fin') {
        if (t.player) P.explodeTail();
        else {
          const bm = v.breakModes;
          this.breakJoints(t, [...bm.tailRequired, ...bm.tailOptional], 'tail');
          this.markSkyHit(t);
        }
        return 'tail blown off';
      }
      if (part === 'nose') {
        v.crumple?.('nose', rootPt, Math.max(0.15, v.dims.length * 0.008));
        v.root.updateWorldMatrix(true, false);
        const at = rootPt.clone().applyMatrix4(v.root.matrixWorld);
        ctx.fx.debrisBurst?.({ position: at, velocity: this.planeVel(t, _v2).clone(), count: 14, size: Math.max(0.3, v.dims.span * 0.008), kind: 'panel' });
        if (t.player) {
          (P as unknown as PlanesExt).blackout?.(SS.noseBlackoutS); // TODO(T7): planes.blackout(s) instrument blackout
          ctx.events.emit('masterCaution', { text: 'RADOME HIT — INSTRUMENTS OUT', level: 'warning' });
        }
        return 'radome blown, instruments out';
      }
      if (FUSELAGE.has(part)) {
        if (n === 1) {
          this.trail(t, info, rootPt, Math.max(0.8, v.dims.height * 0.35));
          if (t.player) ctx.events.emit('masterCaution', { text: 'FIRE — FUSELAGE', level: 'warning' });
          return `${part} fire`;
        }
        if (t.player) P.explodeMiddle();
        else {
          this.breakJoints(t, v.breakModes.middle, 'middle');
          this.markSkyHit(t);
        }
        return 'fuselage split';
      }
      if (part.startsWith('strut')) {
        const j = v.joints.find((x) => x.b === part);
        if (j) this.breakJoints(t, [j.id]);
        return `${part} snapped`;
      }
    } catch (err) {
      reportError('[stormstrike] part failure failed', err);
    }
    return '';
  }

  dispose(): void {
    for (const t of this.trails) t.handle.stop();
    this.trails.length = 0;
  }
}
