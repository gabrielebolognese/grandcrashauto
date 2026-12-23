import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../core/Physics';
import { dampAngle, len2, wrapAngle } from '../core/math';
import type { ControlState } from '../core/Input';
import type { GameContext } from '../game/contracts';

/**
 * FR-0003 · The character on foot walks somewhere by himself (`walk to …`, src/features/walkto). The walker asks
 * `step()` every ground frame for a heading and a speed; all goals are ABSOLUTE, so origin shifts need no handler.
 * Way finding: straight at the goal while a body-wide feeler is clear; when something solid is in the way he follows its
 * edge (the side that opens first) until the goal is nearer than where he met it and the way to it is free again.
 */
export type AutoWalkEnd = 'arrived' | 'stopped' | 'blocked' | 'keys' | 'knocked' | 'moved';

export interface AutoWalkGoal {
  /** ABSOLUTE. */
  x: number;
  z: number;
  /** A moving goal: write the live ABSOLUTE point (10×/s). */
  track?: (out: { x: number; z: number }) => void;
  /** The camera behind him swings to his heading (default true). */
  turn?: boolean;
}

/** m/s² of a scripted start / stop (the keys use CONFIG.walk.accel). */
const ACCEL = 4.5;
const TICK = 0.1;
const FAN = Math.PI / 12;
const FILTER = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.PLANE);

export class AutoWalk {
  active = false;
  /** +1 per start: whose walk it is. */
  serial = 0;
  /** How the last walk ended (the feature reads it, then sets null). */
  ended: AutoWalkEnd | null = null;
  /** Metres to the goal (straight line). */
  left = 0;
  /** This frame's heading (world yaw) and speed (m/s). */
  yaw = 0;
  speed = 0;
  readonly goal: AutoWalkGoal = { x: 0, z: 0 };

  private pace = 1.5;
  private want = 0;
  private open = true;
  private tick = 0;
  /** 0 = straight, +1 = goes round to his left (yaw up, the thing on his right), −1 = to his right. */
  private side = 0;
  private lastSide = 1;
  private hitD = 0;
  private hitX = 0;
  private hitZ = 0;
  private walked = 0;
  private px = 0;
  private pz = 0;
  private stuckT = 0;
  private stuck = 0;
  private armed = false;
  private lookT = 9;
  private ray: RAPIER_T.Ray | null = null;
  private readonly at = { x: 0, y: 0, z: 0 };
  private readonly vel = { x: 0, y: 0, z: 0 };
  // his feet (LOCAL) and size, for the feelers
  private x = 0;
  private y = 0;
  private z = 0;
  private sz = 1;
  private inside: RAPIER_T.Collider | null = null;
  /** Traffic and flying debris are not walls. */
  private readonly solid = (c: RAPIER_T.Collider): boolean => {
    const b = c.parent();
    if (!b || b.isFixed()) return true;
    const v = b.linvel(this.vel);
    return v.x * v.x + v.y * v.y + v.z * v.z < 1;
  };
  private readonly onlyInside = (c: RAPIER_T.Collider): boolean => c.handle === this.inside?.handle;

  constructor(private readonly ctx: GameContext) {}

  start(goal: AutoWalkGoal, pace: number, heading: number): void {
    const g = this.goal;
    g.x = goal.x;
    g.z = goal.z;
    g.track = goal.track;
    g.turn = goal.turn;
    this.pace = pace;
    this.yaw = this.want = heading;
    this.open = true;
    this.active = true;
    this.serial++;
    this.ended = null;
    this.armed = false;
    this.side = 0;
    this.left = Infinity;
    this.walked = 0;
    this.tick = 0;
    this.stuck = this.stuckT = 0;
    this.px = NaN;
    this.lookT = 9;
  }

  stop(why: AutoWalkEnd): void {
    if (!this.active) return;
    this.active = false;
    this.speed = 0;
    this.ended = why;
    this.goal.track = undefined;
    this.inside = null;
  }

  /** One ground frame (feet LOCAL, k = pace factor: water, size). True = he moves along `yaw` at `speed`. */
  step(dt: number, x: number, y: number, z: number, sz: number, k: number, inp: ControlState): boolean {
    if (!this.active) return false;
    // the player's own keys take over, once let go of (a `hold moveY` may still be running); free cam's WASD are the camera's
    const ov = this.ctx.input.agentOverride;
    const cam = (this.ctx.input.mode as string) === 'photo';
    const mx = cam ? (ov?.moveX ?? 0) : inp.moveX, my = cam ? (ov?.moveY ?? 0) : inp.moveY;
    if (len2(mx, my) < 0.15) this.armed = true;
    else if (this.armed) {
      this.stop('keys');
      return false;
    }
    this.x = x;
    this.y = y;
    this.z = z;
    this.sz = sz;
    const o = this.ctx.origin.offset, g = this.goal;
    const ax = x + o.x, az = z + o.z;
    this.tick -= dt;
    const think = this.tick <= 0;
    if (think) {
      this.tick = TICK;
      g.track?.(g);
    }
    const dx = g.x - ax, dz = g.z - az;
    const d = len2(dx, dz);
    const past = this.side === 0 && d < 0.6 * sz && d > this.left + 1e-3;
    this.left = d;
    if (d < 0.08 * sz || past) {
      this.stop('arrived');
      return false;
    }
    if (Number.isNaN(this.px)) {
      this.px = ax;
      this.pz = az;
    }
    this.stuckT += dt;
    if (this.stuckT >= 1) {
      const moved = len2(ax - this.px, az - this.pz);
      this.walked += moved;
      this.stuck = moved < 0.25 * Math.min(1, sz) * Math.min(1, this.pace) ? this.stuck + 1 : 0;
      this.stuckT = 0;
      this.px = ax;
      this.pz = az;
      if (this.stuck >= 3) {
        this.stop(d < 1.6 * sz ? 'arrived' : 'blocked');
        return false;
      }
    }
    const head = Math.atan2(dx, dz);
    if (think && !this.steer(head, d, ax, az)) return false;
    if (this.side === 0 && this.open) this.want = head;
    this.yaw = d < 0.5 * sz && this.side === 0 ? this.want : dampAngle(this.yaw, this.want, 9, dt);
    // a sharp turn slows him down, so he does not swing wide into what he avoids
    const turn = Math.abs(wrapAngle(this.want - this.yaw));
    const v = this.pace * k * (turn > 1 ? 0.45 : 1);
    this.speed = this.open ? Math.min(v, Math.sqrt(1.6 * this.accel * d)) : 0;
    return true;
  }

  get accel(): number {
    return ACCEL * Math.max(1, Math.sqrt(this.sz));
  }

  /** 10×/s: pick the direction. False = the walk ended. */
  private steer(head: number, d: number, ax: number, az: number): boolean {
    if (this.sz >= 2.5) return (this.open = true); // giants wade through
    const look = Math.min(d, (1.6 + 0.6 * this.pace) * this.sz);
    if (this.side === 0) {
      if ((this.open = this.clear(head, look))) return true;
      if (d < 1.6 * this.sz && !this.goal.track) {
        this.stop('arrived'); // it stands right behind this: as near as he gets
        return false;
      }
      if (this.pullGoal()) return (this.open = true);
      this.hitD = d;
      this.hitX = ax;
      this.hitZ = az;
      this.walked = 0;
      for (let i = 1; i <= 11; i++) {
        for (let j = 0; j < 2; j++) {
          const s = j === 0 ? this.lastSide : -this.lastSide;
          if (!this.clear(head + s * i * FAN, look)) continue;
          this.side = this.lastSide = s;
          this.want = head + s * i * FAN;
          return (this.open = true);
        }
      }
      return true; // boxed in: stands still, the stuck timer ends it
    }
    if (d < this.hitD - 0.2 && this.clear(head, look)) {
      this.side = 0;
      return (this.open = true);
    }
    if (this.walked > 10 && len2(ax - this.hitX, az - this.hitZ) < 1.2) {
      this.stop('blocked'); // all the way round and no way in
      return false;
    }
    const reach = (1.6 + 0.6 * this.pace) * this.sz;
    for (let i = -6; i <= 12; i++) {
      const a = this.want + this.side * i * FAN;
      if (!this.clear(a, reach)) continue;
      this.want = a;
      return (this.open = true);
    }
    this.open = false;
    return true;
  }

  /** Nothing solid for `len` m along `yaw`, one body wide, following the slope of the ground. */
  private clear(yaw: number, len: number): boolean {
    const s = Math.sin(yaw), c = Math.cos(yaw), sz = this.sz;
    let dy = (this.ctx.walker.surfaceY?.(this.x + s * len, this.z + c * len) ?? this.y) - this.y;
    if (Math.abs(dy) > len) dy = 0; // a roof edge, a cliff: feel straight ahead
    const l = len2(len, dy);
    const r = this.rayOf(s * (len / l), dy / l, c * (len / l));
    for (let i = -1; i <= 1; i++) {
      const w = i * 0.3 * sz;
      r.origin.x = this.x + c * w;
      r.origin.y = this.y + 0.5 * sz;
      r.origin.z = this.z - s * w;
      const hit = this.ctx.physics.world.castRayAndGetNormal(r, l, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, FILTER, undefined, undefined, this.solid);
      // born inside something = let him out of it; a floor or a gentle slope is no wall
      if (hit && hit.timeOfImpact > 1e-3 && hit.normal.y < 0.7) return false;
    }
    return true;
  }

  /** The goal is inside something solid (a parked car, a building): move it to the side that faces him. */
  private pullGoal(): boolean {
    const g = this.goal;
    if (g.track) return false;
    const { ctx, at } = this;
    const o = ctx.origin.offset, w = ctx.physics.world;
    at.x = g.x - o.x;
    at.z = g.z - o.z;
    at.y = (ctx.walker.surfaceY?.(at.x, at.z) ?? this.y) + 0.6 * this.sz;
    const p = w.projectPoint(at, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, FILTER, undefined, undefined, this.solid);
    if (!p?.isInside) return false;
    const dx = at.x - this.x, dy = at.y - this.y - 0.5 * this.sz, dz = at.z - this.z;
    const l = Math.max(0.01, Math.sqrt(dx * dx + dy * dy + dz * dz));
    const r = this.rayOf(dx / l, dy / l, dz / l);
    r.origin.x = this.x;
    r.origin.y = this.y + 0.5 * this.sz;
    r.origin.z = this.z;
    this.inside = p.collider;
    const hit = w.castRay(r, l, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, FILTER, undefined, undefined, this.onlyInside);
    this.inside = null;
    if (!hit) return false;
    const t = Math.max(0, hit.timeOfImpact - 0.7 * this.sz) / l;
    g.x = this.x + dx * t + o.x;
    g.z = this.z + dz * t + o.z;
    this.left = Infinity;
    return true;
  }

  private rayOf(x: number, y: number, z: number): RAPIER_T.Ray {
    const r = (this.ray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }));
    r.dir.x = x;
    r.dir.y = y;
    r.dir.z = z;
    return r;
  }

  /** The look yaw while he walks: the camera behind him swings round slowly, unless you looked around just now. */
  look(yaw: number, inp: ControlState, dt: number, firstPerson: boolean): number {
    this.lookT = inp.lookX !== 0 || inp.lookY !== 0 ? 0 : this.lookT + dt;
    if (this.goal.turn === false || this.lookT < 1.5) return yaw;
    return dampAngle(yaw, this.yaw, firstPerson ? 4 : 1.8, dt);
  }
}
