/**
 * FR-0004 · Get in: the character on foot walks up to a parked car, truck, jet or airliner, opens the door (or climbs the
 * ladder under an opening canopy, or the airstairs), sits down, it shuts, and he has the controls. `board parked …`, F on
 * foot beside one, the GET IN chip, God → World → Get in. The walker is a puppet meanwhile (Walker.setPuppet): every
 * step is a segment in the frame of what he climbs into, so moving targets and origin shifts need no handling.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { clamp, len2, wrapAngle } from '../../core/math';
import { climbPose, handlePose, SEAT_H, sitInPose } from '../../npc/clips';
import type { Pose } from '../../npc/clips';
import type { PoseFn } from '../../npc/poser';
import type { WalkerPuppet } from '../../walk/Walker';
import type { PlaneVisual } from '../../plane/types';
import { BOARD } from './config';
import { ClimbProp, STAIR_RUN } from './Props';
import { claim, findTargets, groundAt, hintFor, nearestOf, wishOf, type BoardTarget } from './targets';

const NAME = 'boarding';

export interface BoardingApi {
  /** The words after `board parked`. */
  command(args: string[]): string;
  /** F on foot: something he can climb into is in reach (your own car nearer: the core's instant get in). */
  boardFrom(from: 'foot'): boolean;
  /** He is on his way in. */
  readonly busy: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    boarding: BoardingApi;
  }
}
declare module '../../core/events' {
  interface GameEvents {
    'boarding.sound': { kind: 'open' | 'shut' | 'rung' | 'canopy' | 'latch'; position: THREE.Vector3 };
    /** He sets off / he has the controls (ok) or it was called off. */
    'boarding.start': { name: string; kind: string };
    'boarding.end': { name: string; kind: string; ok: boolean };
  }
}

/** One stretch of the way in: feet from where he is to `to` (target frame), body to `yaw` (relative to the target's). */
interface Seg {
  t: number;
  to?: THREE.Vector3;
  yaw?: number;
  /** Lifts the path in the middle (m). */
  arc?: number;
  /** Even speed (climbing, walking) instead of easing in and out. */
  linear?: boolean;
  clip?: string;
  pose?: PoseFn;
  start?(): void;
  tick?(k: number, dt: number): void;
}

const SOLID = groups(G.ALL, G.WORLD | G.PROP | G.PARKED);
/** Beside a plane: its own boxes are wider than its skin, so only walls, jet bridges and props count. */
const WALLS = groups(G.ALL, G.WORLD | G.PROP);
const HALF_PI = Math.PI / 2;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _box = new THREE.Box3();
type Door = 'hood' | 'trunk' | 'doorL' | 'doorR' | 'doorL2' | 'doorR2';

class BoardingSystem implements FeatureSystem, BoardingApi, WalkerPuppet {
  readonly name = NAME;
  // the puppet (WalkerPuppet)
  yaw = 0;
  clip = 'idle';
  rate = 1;
  pose: PoseFn | null = null;

  private phase: 'off' | 'walk' | 'in' | 'done' = 'off';
  private target: BoardTarget | null = null;
  /** What he climbs into: feet and segments live in this object's frame (metres: its scale is left out). */
  private frame: THREE.Object3D | null = null;
  private side: 1 | -1 = 1;
  private readonly spot = new THREE.Vector3();
  private serial = -1;
  private segs: Seg[] = [];
  private at = 0;
  private t = 0;
  private readonly from = new THREE.Vector3();
  private readonly feet = new THREE.Vector3();
  private yaw0 = 0;
  private relYaw = 0;
  // pose inputs
  private k = 0;
  private clock = 0;
  private climbed = 0;
  private rungs = 0;
  // doors
  private door: Door | null = null;
  private readonly doorBox = new THREE.Box3();
  private canopy = 0;
  private canopyTo = 0;
  private prop: ClimbProp | null = null;
  /** Ladders and stairs he has left behind. */
  private readonly left: { prop: ClimbProp; root: THREE.Object3D; dx: number; dz: number }[] = [];
  // the GET IN chip
  private readonly list: BoardTarget[] = [];
  private scanT = 0;
  private inReach: BoardTarget | null = null;
  private last: { name: string; ok: boolean; why: string } | null = null;
  private readonly offs: (() => void)[] = [];

  private readonly climbFn: PoseFn = (p: Pose) => climbPose(this.climbed / 0.6, p);
  private readonly handleFn: PoseFn = (p: Pose) => handlePose(this.k, this.clock, this.side > 0 ? 0 : 1, p);
  private readonly holdFn: PoseFn = (p: Pose) => handlePose(1 - this.k, this.clock, this.side > 0 ? 0 : 1, p);
  private readonly sitFn: PoseFn = (p: Pose) => sitInPose(this.k, this.clock, p);
  private readonly satFn: PoseFn = (p: Pose) => sitInPose(1, this.clock, p);

  constructor(private readonly ctx: GameContext) {
    ctx.features.boarding = this;
  }

  init(): void {
    const { ctx } = this;
    ctx.ui.addButton({
      id: `${NAME}.getin`, slot: 'context', label: 'GET IN', icon: '🚪', modes: ['foot'], priority: 5,
      visible: () => this.phase === 'off' && this.inReach !== null, onPress: () => void this.boardFrom('foot'),
    });
    this.offs.push(ctx.events.on('originShift', () => (this.inReach = null)));
  }

  get busy(): boolean {
    return this.phase !== 'off';
  }

  // ─────────────────────────────── asking for it ───────────────────────────────
  command(args: string[]): string {
    const { ctx } = this;
    const a = args.map((s) => s.toLowerCase());
    if (a[0] === 'stop' || a[0] === 'off') {
      if (this.phase === 'off') return 'he is not getting into anything';
      this.abort('stopped');
      return 'he stays outside';
    }
    let run = false, wave = false;
    while (a.length && (a[a.length - 1] === 'run' || a[a.length - 1] === 'wave')) {
      if (a.pop() === 'run') run = true;
      else wave = true;
    }
    const words = a.join(' ');
    const w = ctx.walker, f = w.worldPosition;
    if (this.phase !== 'off') return `error: he is already getting into the ${this.target?.name} (board parked stop)`;
    const no = w.walkBlock;
    if (no || !f || !w.setPuppet || !w.auto) return `error: ${no ?? 'only on foot (become foot first)'}`;
    if ((w.sizeScale ?? 1) > 1.6 || (w.sizeScale ?? 1) < 0.6) return 'error: he does not fit: he is not his normal size';
    const wish = wishOf(ctx, words);
    if (!wish) return `error: what is "${words}"? board parked <nearest | car | truck | jet | plane | airliner | viper | fleet id | my car> [run] [wave] · board parked stop`;
    const t = nearestOf(findTargets(ctx, f, BOARD.range, this.list), wish.ok);
    if (!t) return `error: no parked ${wish.words} within ${BOARD.range} m of him (${hintFor(words)})`;
    return this.begin(t, run, wave);
  }

  boardFrom(_from: 'foot'): boolean {
    if (this.phase !== 'off') {
      this.abort('stopped');
      return true;
    }
    const f = this.ctx.walker.worldPosition;
    if (!f || this.ctx.walker.walkBlock) return false;
    const t = this.reachable(f);
    if (!t || t.src === 'own') return false;
    const r = this.begin(t, false, false);
    if (r.startsWith('error')) {
      this.toast(`🚪 ${r.slice(7)}`);
      return false;
    }
    return true;
  }

  byHand(words: string): void {
    this.toast(`🚪 ${this.command(words.split(' ')).replace(/^error: /, '')}`);
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 2200 });
  }

  private reachable(f: THREE.Vector3): BoardTarget | null {
    return nearestOf(findTargets(this.ctx, f, 45, this.list), (t) => t.gap <= (t.kind === 'plane' ? BOARD.planeReach : BOARD.reach) && Math.abs(t.y - f.y) < (t.kind === 'plane' ? 12 : 3));
  }

  private begin(t: BoardTarget, run: boolean, wave: boolean): string {
    const { ctx } = this;
    const w = ctx.walker, f = w.worldPosition!;
    const why = claim(ctx, t, f);
    if (why) return `error: ${t.name}: ${why}`;
    this.target = t;
    this.frame = t.plane ? t.plane.visual.root : ctx.vehicle.object;
    if (!this.frame) return 'error: it is gone';
    this.frame.updateMatrixWorld();
    this.wave = wave;
    this.door = null;
    this.canopy = this.canopyTo = 0;
    this.climbed = this.rungs = this.clock = 0;
    this.prop?.dispose();
    this.prop = null;
    this.local(f, this.feet);
    const own = this.feet.x >= 0 ? 1 : -1;
    // the ground there (a parking deck or a pier: his own height)
    const c = this.frame.position, g = groundAt(ctx, c.x, c.z), y = Math.abs(c.y - g) < (t.plane ? 15 : 3) ? g : f.y;
    if (t.plane) this.planPlane(t.plane.visual, y);
    else this.planCar(own);
    this.phase = 'walk';
    this.inReach = null;
    const o = ctx.origin.offset;
    const pace = run ? BOARD.run : BOARD.walk;
    this.world(this.spot, _a);
    const d = len2(_a.x - f.x, _a.z - f.z);
    w.auto!.start(
      {
        x: _a.x + o.x, z: _a.z + o.z,
        track: (out) => {
          if (!this.frame) return;
          this.world(this.spot, _a);
          out.x = _a.x + ctx.origin.offset.x;
          out.z = _a.z + ctx.origin.offset.z;
        },
      },
      pace, d > 0.05 ? Math.atan2(_a.x - f.x, _a.z - f.z) : (w.worldYaw ?? 0),
    );
    this.serial = w.auto!.serial;
    ctx.events.emit('boarding.start', { name: t.name, kind: t.jet ? 'jet' : t.kind });
    // the way in is planned again on the spot; this is the same plan, for the answer
    this.plan(y);
    let s = 0;
    for (const g of this.segs) s += g.t;
    return `${run ? 'runs' : 'walks'} to the ${t.name} ${d.toFixed(0)} m away and gets in: about ${(d / pace + pace / 4.5 + s).toFixed(1)} s, then he has the controls`;
  }

  // ─────────────────────────────── frames ───────────────────────────────
  private local(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const r = this.frame!;
    return out.copy(p).sub(r.position).applyQuaternion(_q.copy(r.quaternion).invert());
  }

  private world(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const r = this.frame!;
    return out.copy(p).applyQuaternion(r.quaternion).add(r.position);
  }

  private frameYaw(): number {
    _b.set(0, 0, 1).applyQuaternion(this.frame!.quaternion);
    return Math.atan2(_b.x, _b.z);
  }

  /** Room of `len` metres beside it at (x, z) local on that side (nothing solid in the way)? */
  private free(side: 1 | -1, x: number, y: number, z: number, len: number, filter = SOLID): boolean {
    this.world(_a.set(side * x, y, z), _a);
    _b.set(side, 0, 0).applyQuaternion(this.frame!.quaternion).setY(0).normalize();
    return !this.ctx.physics.raycast(_a, _b, len, filter);
  }

  // ─────────────────────────────── where he goes ───────────────────────────────
  private planCar(own: 1 | -1): void {
    const v = this.ctx.vehicle;
    const has = (s: 1 | -1) => v.boardDoor?.(s, _box) ?? null;
    // the driver's side; the other one when a wall is there, or no door
    const good = (s: 1 | -1): boolean => {
      const n = has(s);
      return this.free(s, n ? Math.max(Math.abs(_box.min.x), Math.abs(_box.max.x)) + 0.2 : this.halfWidth() + 0.2, 0.5, n ? _box.min.z : 0, 1);
    };
    const l = has(1), r = has(-1);
    if (!l && !r) this.side = good(own) ? own : (-own as 1 | -1);
    else if (l && (good(1) || !r || !good(-1))) this.side = 1;
    else this.side = r ? -1 : 1;
    this.setCarSide(this.side);
  }

  private halfWidth(): number {
    const v = this.ctx.vehicle, d = v.visual?.dims;
    return (d ? d.halfExtents.x + Math.abs(d.colliderOffset.x) : 0.95) * (v.sizeScale ?? 1);
  }

  private setCarSide(s: 1 | -1): void {
    this.side = s;
    this.door = this.ctx.vehicle.boardDoor?.(s, this.doorBox) ?? null;
    if (this.door) {
      const b = this.doorBox, k = this.frame!.scale.x;
      b.min.multiplyScalar(k);
      b.max.multiplyScalar(k);
      this.spot.set((s > 0 ? b.max.x : b.min.x) + s * 0.6, 0, b.min.z - 0.15);
    } else this.spot.set(s * (this.halfWidth() + 0.5), 0, 0);
  }

  private planPlane(v: PlaneVisual, y: number): void {
    const jet = !!v.setCanopy && !!v.seat;
    const y0 = y + 1.2 - v.root.position.y;
    const reach = this.planeReach(v, y);
    const x = this.skin(v);
    const z = jet ? v.seat!.z : v.boardPoint.z;
    const s0: 1 | -1 = jet || v.boardPoint.x >= 0 ? 1 : -1;
    this.side = this.free(s0, x + 0.3, y0, z, reach, WALLS) || !this.free(-s0 as 1 | -1, x + 0.3, y0, z, reach, WALLS) ? s0 : (-s0 as 1 | -1);
    this.spot.set(this.side * (x + (this.climbsLadder(v) ? 0.75 : reach + 0.3)), 0, z);
    // what he climbs stands there from the start
    const g = y - v.root.position.y;
    const ladder = this.climbsLadder(v);
    this.prop = new ClimbProp(this.ctx, ladder ? 'ladder' : 'stairs', Math.max(0.5, this.sill(v) - g));
    this.prop.root.position.copy(this.world(_a.set(this.side * x, g, z), _a));
    this.prop.root.position.y = y;
    this.prop.root.rotation.y = this.frameYaw() + this.side * HALF_PI;
    if (ladder) this.prop.unfold(0);
    this.prop.root.visible = !ladder;
    this.ctx.engine.scene.add(this.prop.root);
  }

  /** Jets and the little prop plane: a ladder to the cockpit; the others: airstairs to the door. */
  private climbsLadder(v: PlaneVisual): boolean {
    return !!v.seat || v.type === 'prop';
  }

  /** Half width where he climbs (root space). */
  private skin(v: PlaneVisual): number {
    if (v.seat) {
      const c = v.partByName.cockpit, k = v.partByName.canopy;
      return Math.max(0.5, Math.min(1.6, Math.max(c?.halfExtents.x ?? 0.6, k?.halfExtents.x ?? 0.6))) + 0.1;
    }
    return Math.abs(v.boardPoint.x) - (v.type === 'prop' ? 1.1 : v.type === 'bizjet' ? 1.6 : 2.2);
  }

  /** The canopy sill / the cabin floor (root space y). */
  private sill(v: PlaneVisual): number {
    const k = v.partByName.canopy;
    if (v.seat && k) return k.boxCenter.y - k.halfExtents.y;
    if (v.type === 'prop') return v.cockpitEye.y - 0.55;
    return v.cabin?.floorY ?? v.cockpitEye.y - 1;
  }

  private planeReach(v: PlaneVisual, y: number): number {
    return this.climbsLadder(v) ? 1.4 : 0.9 + Math.max(0.5, this.sill(v) - (y - v.root.position.y)) * STAIR_RUN;
  }

  // ─────────────────────────────── the way in ───────────────────────────────
  private wave = false;

  /** The segments from where he stands beside it (feet at world height y). */
  private plan(y: number): void {
    this.segs.length = 0;
    const g = y - this.frame!.position.y;
    const v = this.target!.plane?.visual;
    if (!v) this.planGetIn(g);
    else if (this.climbsLadder(v)) this.planLadder(v, g);
    else this.planStairs(v, g);
  }

  private planGetIn(g: number): void {
    const s = this.side, S = this.segs, face = -s * HALF_PI, door = this.door;
    const b = this.doorBox;
    const at = new THREE.Vector3(this.spot.x, g, this.spot.z);
    S.push({ t: 0.35, to: at, yaw: face, clip: 'walk' });
    let floor: number, seat: number, sx: number, sz: number, x: number;
    if (door) {
      floor = b.min.y;
      seat = Math.max(floor - 0.05, Math.min(floor + 0.3, b.max.y - 0.95));
      x = Math.abs(this.spot.x) - 0.6;
      sx = ((b.min.x + b.max.x) / 2) * 0.55;
      sz = (b.min.z + b.max.z) / 2 - 0.1;
      S.push(
        { t: 0.35, pose: this.handleFn },
        { t: BOARD.door, pose: this.holdFn, start: () => this.sound('open'), tick: (k) => this.poseDoor(k * k * (3 - 2 * k)) },
      );
    } else {
      const d = this.ctx.vehicle.visual?.dims, sz1 = this.ctx.vehicle.sizeScale ?? 1;
      seat = d ? (d.colliderOffset.y + d.halfExtents.y * 0.2) * sz1 : g + 0.6;
      floor = seat - 0.35;
      x = this.halfWidth();
      sx = s * x * 0.35;
      sz = 0;
    }
    const rise = floor - g;
    if (rise > 0.75) {
      // a truck's cab: up the steps under the door
      const foot = new THREE.Vector3(s * (x + 0.42), g, sz);
      S.push({ t: 0.45, to: foot, yaw: face, clip: 'walk' }, this.climbSeg(foot, floor - 0.1, BOARD.ladder * 0.85));
    } else S.push({ t: 0.35, to: new THREE.Vector3(s * (x + 0.3), g, sz), yaw: face, clip: 'walk' });
    S.push({ t: BOARD.sit, to: new THREE.Vector3(sx, seat - SEAT_H, sz), yaw: 0, arc: 0.12, pose: this.sitFn });
    if (door) S.push({ t: 0.4, pose: this.satFn, tick: (k) => this.poseDoor(1 - k * k) }, { t: 0.45, pose: this.satFn, start: () => this.sound('shut') });
    else S.push({ t: 0.35, pose: this.satFn });
  }

  private climbSeg(foot: THREE.Vector3, top: number, speed: number): Seg {
    const h = Math.max(0.1, top - foot.y);
    return {
      t: h / speed, to: new THREE.Vector3(foot.x, top, foot.z), linear: true, pose: this.climbFn,
      tick: (k) => {
        this.climbed = k * h;
        const n = Math.floor(this.climbed / 0.3);
        if (n > this.rungs) this.sound('rung');
        this.rungs = n;
      },
    };
  }

  private planLadder(v: PlaneVisual, g: number): void {
    const s = this.side, S = this.segs, face = -s * HALF_PI;
    const x = this.skin(v), z = this.spot.z, sill = this.sill(v), can = !!v.seat;
    const foot = new THREE.Vector3(s * (x + 0.46), g, z);
    const seat = v.seat ? _b.copy(v.seat).setY(v.seat.y - SEAT_H) : _b.copy(v.cockpitEye).setY(v.cockpitEye.y - 0.75 - SEAT_H);
    S.push(
      { t: 0.4, to: new THREE.Vector3(this.spot.x, g, z), yaw: face, clip: 'walk' },
      {
        t: 0.8, pose: this.handleFn,
        start: () => {
          this.prop!.root.visible = true;
          this.sound('open');
          if (can) this.lift(1);
        },
        tick: (k) => this.prop!.unfold(k * k * (3 - 2 * k)),
      },
      { t: 0.3, to: foot, yaw: face, clip: 'walk' },
      this.climbSeg(foot, Math.max(g + 0.1, sill - 0.55), BOARD.ladder),
      { t: 1.15, to: seat.clone(), yaw: 0, arc: 0.4, pose: this.sitFn },
      { t: can ? BOARD.canopy + 0.25 : 0.4, pose: this.satFn, start: () => can && this.lift(0) },
      { t: 0.35, pose: this.satFn, start: () => this.sound('latch') },
    );
  }

  private planStairs(v: PlaneVisual, g: number): void {
    const s = this.side, S = this.segs, face = -s * HALF_PI;
    const x = this.skin(v), z = this.spot.z, H = this.prop?.height ?? 1, top = g + H, run = H * STAIR_RUN;
    const p = (out: number, y: number) => new THREE.Vector3(s * (x + out), y, z);
    const opens = (k: number) => this.prop!.door(k * k * (3 - 2 * k));
    S.push(
      { t: 0.35, to: p(1.2 + run, g), yaw: face, clip: 'walk' },
      { t: 0.25, to: p(0.9 + run, g + 0.05), yaw: face, clip: 'walk', linear: true },
      { t: Math.sqrt(run * run + H * H) / BOARD.stairs, to: p(0.95, top), yaw: face, clip: 'walk', linear: true },
    );
    if (this.wave)
      // the touch nobody asked for: he turns round at the top and waves goodbye, like a president
      S.push({ t: 0.5, yaw: s * HALF_PI, clip: 'idle' }, { t: 1.9, clip: 'waveHi' }, { t: 0.45, yaw: face, clip: 'idle' });
    S.push(
      { t: 0.7, clip: 'idle', start: () => this.sound('open'), tick: opens },
      { t: 1.1, to: p(-0.65, top), yaw: face, clip: 'walk', linear: true },
      { t: 0.6, clip: 'idle', tick: (k) => opens(1 - k) },
      { t: 0.45, clip: 'idle', start: () => this.sound('shut') },
    );
  }

  private poseDoor(k: number): void {
    if (this.door) this.ctx.vehicle.poseDoor?.(this.door, k);
  }

  private lift(to: number): void {
    this.canopyTo = to;
    this.sound('canopy');
  }

  private sound(kind: 'open' | 'shut' | 'rung' | 'canopy' | 'latch'): void {
    this.world(this.feet, _a).y += 1;
    this.ctx.events.emit('boarding.sound', { kind, position: _a.clone() });
  }

  // ─────────────────────────────── the puppet ───────────────────────────────
  private startSeg(): void {
    const s = this.segs[this.at];
    this.t = 0;
    this.k = 0;
    this.from.copy(this.feet);
    this.yaw0 = this.relYaw;
    s?.start?.();
  }

  step(dt: number, feet: THREE.Vector3): boolean {
    if ((this.phase !== 'in' && this.phase !== 'done') || !this.frame) return false;
    this.clock += dt;
    const rate = dt / BOARD.canopy;
    if (this.canopy !== this.canopyTo) {
      this.canopy = this.canopyTo > this.canopy ? Math.min(1, this.canopy + rate) : Math.max(0, this.canopy - rate);
      const c = this.canopy;
      this.target?.plane?.visual.setCanopy?.(c * c * (3 - 2 * c));
    }
    if (this.phase === 'in') {
      this.t += dt;
      let s = this.segs[this.at];
      while (s) {
        const k = (this.k = s.t > 0 ? Math.min(1, this.t / s.t) : 1);
        const e = s.linear ? k : k * k * (3 - 2 * k);
        if (s.to) {
          this.feet.lerpVectors(this.from, s.to, e);
          if (s.arc) this.feet.y += s.arc * Math.sin(Math.PI * k);
        }
        if (s.yaw !== undefined) this.relYaw = this.yaw0 + wrapAngle(s.yaw - this.yaw0) * Math.min(1, e * 1.3);
        s.tick?.(k, dt);
        this.pose = s.pose ?? null;
        this.clip = s.clip ?? 'idle';
        this.rate = 1;
        if (k < 1) break;
        const over = this.t - s.t;
        s = this.segs[++this.at];
        this.startSeg();
        this.t = Math.max(0, over);
      }
      if (!s) this.phase = 'done'; // update() hands over the controls, outside the walker's own step
    }
    this.world(this.feet, feet);
    this.yaw = this.frameYaw() + this.relYaw;
    return true;
  }

  // ─────────────────────────────── the loop ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    for (let i = this.left.length - 1; i >= 0; i--) {
      const l = this.left[i], p = l.prop.root.position, r = l.root.position;
      l.prop.update(dt, len2(r.x - p.x - l.dx, r.z - p.z - l.dz));
      if (l.prop.gone) this.left.splice(i, 1);
    }
    if (this.phase === 'off') {
      if (ctx.game.mode !== 'foot') {
        this.inReach = null;
        return;
      }
      if ((this.scanT -= dt) > 0) return;
      this.scanT = 0.3;
      const f = ctx.walker.worldPosition;
      const t = f && !ctx.walker.walkBlock ? this.reachable(f) : null;
      this.inReach = t && t.src !== 'own' ? t : null;
      this.list.length = 0;
      return;
    }
    const w = ctx.walker;
    if (ctx.game.mode !== 'foot') return this.abort('left');
    if (!this.stillThere()) return this.abort('gone');
    if (this.phase === 'walk') {
      const a = w.auto!;
      if (a.serial !== this.serial) return this.abort('left'); // sent somewhere else
      if (a.active) return;
      const f = w.worldPosition!;
      this.local(f, this.feet);
      const d = len2(this.feet.x - this.spot.x, this.feet.z - this.spot.z);
      if (a.ended === 'keys' || a.ended === 'knocked' || a.ended === 'moved' || a.ended === 'stopped') return this.abort(a.ended);
      // stopped at the other flank of a car: that door will do
      if (d > 0.8 && !this.target!.plane && this.feet.x * this.side < 0 && (ctx.vehicle.boardDoor?.(-this.side as 1 | -1, _box) || !this.door)) this.setCarSide(-this.side as 1 | -1);
      if (len2(this.feet.x - this.spot.x, this.feet.z - this.spot.z) > 2.5) return this.abort('blocked');
      if (w.walkBlock) return; // in the air for a moment
      a.ended = null;
      this.relYaw = wrapAngle((w.worldYaw ?? 0) - this.frameYaw());
      this.yaw = w.worldYaw ?? 0;
      this.plan(this.prop ? this.prop.root.position.y : f.y);
      this.segs[0].t = clamp(len2(this.feet.x - this.spot.x, this.feet.z - this.spot.z) / BOARD.walk, 0.3, 1.7);
      this.at = 0;
      this.startSeg();
      this.phase = 'in';
      w.setPuppet!(this);
      if (w.puppet !== this) this.abort('blocked');
      return;
    }
    if (w.puppet !== this) return this.abort('knocked');
    if (this.phase === 'done') this.takeOver();
  }

  private stillThere(): boolean {
    const t = this.target;
    if (!t || !this.frame) return false;
    if (t.plane) return t.plane.ok();
    const v = this.ctx.vehicle;
    return v.active && !v.state.exploded && v.object === this.frame;
  }

  private takeOver(): void {
    const { ctx } = this, t = this.target!;
    const name = t.name, kind = t.jet ? 'jet' : t.kind;
    if (t.plane) {
      t.plane.visual.setCanopy?.(0);
      const root = t.plane.visual.root;
      const prop = this.prop;
      if (!t.plane.take()) return this.abort('busy');
      if (prop) {
        // the flown plane may be another copy at the same place
        const flown = ctx.planes.visual?.root ?? root;
        const p = prop.root.position;
        prop.leave();
        this.left.push({ prop, root: flown, dx: flown.position.x - p.x, dz: flown.position.z - p.z });
        this.prop = null;
      }
      ctx.events.emit('controlChanged', { id: `plane.${t.id}`, mode: 'plane' });
    } else {
      this.poseDoor(0);
      ctx.walker.stop();
      ctx.game.setMode('car');
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
      ctx.events.emit('controlChanged', { id: ctx.vehicle.playable?.id ?? 'car', mode: 'car' });
    }
    this.clear();
    this.last = { name, ok: true, why: 'he has the controls' };
    ctx.events.emit('boarding.end', { name, kind, ok: true });
  }

  private abort(why: string): void {
    const { ctx } = this, t = this.target;
    const name = t?.name ?? '', kind = t?.jet ? 'jet' : (t?.kind ?? 'car');
    if (t?.plane) t.plane.visual.setCanopy?.(0);
    else if (this.door && ctx.vehicle.object === this.frame) this.poseDoor(0);
    const w = ctx.walker;
    if (w.auto?.active && w.auto.serial === this.serial) w.auto.stop('stopped');
    const mine = w.puppet === this;
    this.prop?.dispose();
    this.clear();
    if (mine) {
      w.setPuppet?.(null);
      // not left standing inside the bodywork: back beside it
      const f = w.worldPosition;
      if (f && w.enterWorld && ctx.game.mode === 'foot') w.enterWorld(_a.copy(this.out).setY(this.out.y + 0.05), _b.set(0, 0, 0), w.worldYaw ?? 0);
    }
    const said: Record<string, string> = { blocked: 'something is in the way', gone: 'it is gone', busy: 'it cannot be flown now', keys: 'you took over', knocked: 'he was knocked down' };
    this.last = { name, ok: false, why: said[why] ?? why };
    if (said[why] && why !== 'keys') this.toast(`🚪 ${name}: ${said[why]}`);
    ctx.events.emit('boarding.end', { name, kind, ok: false });
  }

  /** Where he stood beside it (LOCAL), kept through clear() for abort(). */
  private readonly out = new THREE.Vector3();
  private clear(): void {
    if (this.frame) {
      this.world(this.spot, this.out);
      const g = this.ctx.walker.surfaceY?.(this.out.x, this.out.z);
      this.out.y = g !== undefined && Number.isFinite(g) ? g : (this.ctx.walker.worldPosition?.y ?? this.out.y);
    }
    this.phase = 'off';
    this.target = null;
    this.frame = null;
    this.prop = null;
    this.door = null;
    this.segs.length = 0;
    this.pose = null;
    this.scanT = 0.5;
  }

  state(): Record<string, unknown> {
    const t = this.target;
    return {
      phase: this.phase === 'off' ? null : this.phase === 'walk' ? 'walking there' : 'getting in',
      into: t ? { id: t.id, kind: t.jet ? 'jet' : t.kind, name: t.name } : null,
      inReach: this.inReach?.name ?? null, last: this.last,
    };
  }

  dispose(): void {
    if (this.phase !== 'off') {
      this.ctx.walker.setPuppet?.(null);
      this.prop?.dispose();
      this.clear();
    }
    for (const l of this.left) l.prop.dispose();
    this.left.length = 0;
    for (const o of this.offs) o();
  }
}

let sys: BoardingSystem | null = null;
registerFeature({ name: NAME, ids: ['FR-0004'], slot: 'postCamera', create: (ctx) => (sys = new BoardingSystem(ctx)) });

const ITEMS: [string, string, string, string][] = [
  ['car', '🚗', 'Get into the nearest car', 'car'],
  ['truck', '🚚', 'Get into the nearest truck', 'truck'],
  ['jet', '✈️', 'Climb into the nearest jet', 'jet'],
  ['plane', '🛫', 'Up the stairs into a plane', 'plane wave'],
];
for (const [id, icon, label, words] of ITEMS) {
  registerGodItem({
    id: `${NAME}.${id}`, tab: 'world', section: 'Get in (on foot)', label, icon, feature: NAME, kind: 'button',
    command: `board parked ${words}`, onPress: () => sys?.byHand(words),
  });
}

registerCodex({
  id: 'FR-0004', title: 'Get in', category: 'People', feature: NAME,
  pitch: 'On foot, walk up to any parked car, truck, jet or airliner and get in for real: the door swings open, the ladder drops and the canopy lifts, he sits down, it shuts, and you drive or fly it away.',
  controls: {
    pc: 'On foot beside a parked car, truck or plane: F · Tab → World → Get in · F or W A S D on the way = call it off',
    pad: 'On foot beside one: the get-in button (same as your car) · GOD → World → Get in',
    phone: 'On foot beside one: 🚪 GET IN · ☰ GOD → World → Get in',
  },
  tryIt: 'become foot; wait 1; spawn fleet.boxtruck ahead 12; wait 1.5; board parked truck',
  icon: '🚪',
});

registerAgentState(NAME, () => sys?.state() ?? null);

