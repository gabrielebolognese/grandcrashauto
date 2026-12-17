import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { CLIP } from '../../npc/clips';
import { twinDef } from '../../features/become/cars';
import { LOOPS } from '../../features/timeloops/config';
import { Knock } from './Knock';
import { F_AIR, F_DEAD, F_PROBE, F_TURBO, Take, type TakeKind, type TakeLook } from './TakeTrack';

/**
 * T2-N03 · records what the player controls into a Take: 30 Hz of game time (sampled in postStep, so slow-mo and
 * bullet time stay exact), LOCAL poses stored relative to an ABSOLUTE anchor, key events (explode, crash, horn,
 * turbo), and the blocked-path probe at 10 Hz. Supported: car-mode playables (your car, fleet.*, car.*, trucks.*),
 * flying planes / jets, the hero, on foot.
 */

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

/** What the player controls now, as a take kind (null = not recordable: ships, machines, the editor…). */
export function kindNow(ctx: GameContext): TakeKind | null {
  const id = ctx.control.active?.id ?? 'car';
  const mode = ctx.game.mode as string;
  if (mode === 'car' && ctx.vehicle.chassis && (id === 'car' || id.startsWith('fleet.') || id.startsWith('car.') || id.startsWith('trucks.'))) return 'car';
  if (mode === 'plane' && ctx.planes.state.type && !ctx.input.walking && !ctx.walker.active) return 'plane';
  if (id === 'hero' && ctx.hero?.active) return 'char';
  if (id === 'foot' || (mode === 'plane' && ctx.walker.active && ctx.walker.mode !== 'cabin')) return 'char';
  return null;
}

function lookNow(ctx: GameContext, kind: TakeKind): { look: TakeLook; half: THREE.Vector3; mass: number } {
  const half = new THREE.Vector3(1, 0.7, 2.3);
  if (kind === 'car') {
    const pick = twinDef(ctx);
    const v = ctx.vehicle;
    const color = v.defId ? undefined : v.build?.paint?.color;
    if (pick) {
      const d = pick.def, s = pick.scale;
      half.set((d.body.width / 2) * s, 0.75 * s, (d.body.length / 2) * s);
      return { look: { defId: d.id, scale: s, color, planeType: null, hero: false, name: d.name, icon: d.icon || '🚗' }, half, mass: d.mass * s * s * s };
    }
    return { look: { defId: null, scale: 1, color, planeType: null, hero: false, name: 'Your car', icon: '🚗' }, half, mass: 1500 };
  }
  if (kind === 'plane') {
    const t = ctx.planes.state.type as string;
    const vis = ctx.planes.visual as unknown as { mass?: number; halfExtents?: THREE.Vector3 } | null;
    half.set(14, 4, 16);
    return { look: { defId: null, scale: 1, color: undefined, planeType: t, hero: false, name: t.charAt(0).toUpperCase() + t.slice(1), icon: '✈' }, half, mass: vis?.mass ?? 40000 };
  }
  const hero = ctx.control.active?.id === 'hero';
  half.set(0.4, 0.9, 0.4);
  return { look: { defId: null, scale: 1, color: undefined, planeType: null, hero, name: hero ? 'Kestrel' : 'You on foot', icon: hero ? '⚡' : '🚶' }, half, mass: 80 };
}

export class TakeRecorder {
  take: Take | null = null;
  private t = 0;
  private acc = 0;
  private n = 0;
  private wasDead = false;
  private wasTurbo = false;
  private readonly knock: Knock;
  private readonly offs: (() => void)[] = [];
  /** Why the last take ended by itself ('' = it did not). */
  endReason = '';
  /** Set by a reset / teleport: the take ends at the next step. */
  private cut = '';
  private readonly last = new THREE.Vector3();
  private hasLast = false;

  constructor(private readonly ctx: GameContext) {
    this.knock = new Knock(ctx);
    const ev = ctx.events;
    this.offs.push(
      ev.on('impact', (e) => {
        // walls, cars, poles: not landings (an upward normal = the ground after a jump: the stunt stays on rails)
        if (this.take?.kind === 'car' && e.strength >= LOOPS.crashStrength && e.normal.y < 0.7) this.mark('crash', e.strength);
      }),
      ev.on('carReset', () => {
        if (this.take) this.cut = 'you reset';
      }),
      ev.on('horn', (e) => {
        if (this.take) this.mark('horn', e.on ? 1 : 0);
      }),
      ev.on('planeImpact', (e) => {
        if (this.take?.kind === 'plane' && !e.replay) this.mark('crash', 1);
      }),
      ev.on('weaponFired', () => {
        if (this.take) this.mark('fire', 1);
      }),
    );
  }

  get recording(): boolean {
    return !!this.take;
  }

  get time(): number {
    return this.t;
  }

  /** Start a take of what the player controls now. Null = not recordable (reason in endReason). */
  start(colorIdx: number, seconds: number): Take | null {
    const ctx = this.ctx;
    const kind = kindNow(ctx);
    this.endReason = '';
    if (!kind) {
      this.endReason = 'time loops record cars, trucks, planes / jets, the hero and on foot';
      return null;
    }
    const { look, half, mass } = lookNow(ctx, kind);
    const take = new Take(kind, ctx.control.active?.id ?? 'car', look, Math.min(LOOPS.maxSeconds, Math.max(10, seconds)), LOOPS.hz);
    take.half.copy(half);
    take.mass = mass;
    take.colorIdx = colorIdx;
    this.pose(kind, _p, _q, _v, _w);
    take.ax = _p.x + ctx.origin.offset.x;
    take.az = _p.z + ctx.origin.offset.z;
    this.take = take;
    this.t = 0;
    this.acc = 0;
    this.n = 0;
    this.wasDead = this.dead(kind);
    this.wasTurbo = false;
    this.cut = '';
    this.hasLast = false;
    this.sample(take);
    return take;
  }

  /** Stop; returns the take (null when too short to keep). */
  stop(): Take | null {
    const take = this.take;
    this.take = null;
    if (!take) return null;
    if (take.count < 4) return null;
    return take;
  }

  private mark(kind: 'crash' | 'horn' | 'explode' | 'turbo' | 'fire', v: number): void {
    const take = this.take;
    if (!take || take.events.length > 256) return;
    // one crash per 0.4 s (an impact burst)
    if (kind === 'crash' && take.eventNear('crash', this.t, 0.4)) return;
    take.events.push({ t: this.t, kind, v });
  }

  private dead(kind: TakeKind): boolean {
    if (kind === 'car') return !!this.ctx.vehicle.state.exploded;
    return !!this.ctx.control.active?.crashed;
  }

  /** Fixed step, after physics (game dt). Returns false when the take must end (Become / limit / gone). */
  postStep(dt: number, limit: number): boolean {
    const take = this.take;
    if (!take) return false;
    const ctx = this.ctx;
    if (kindNow(ctx) !== take.kind || (ctx.control.active?.id ?? 'car') !== take.playable) {
      this.endReason = 'you became something else';
      return false;
    }
    if (this.cut) {
      this.endReason = this.cut;
      this.cut = '';
      return false;
    }
    this.t += dt;
    const dead = this.dead(take.kind);
    if (dead && !this.wasDead) this.mark('explode', 1);
    this.wasDead = dead;
    if (take.kind === 'car') {
      const tb = !!ctx.vehicle.state.turboActive;
      if (tb !== this.wasTurbo) this.mark('turbo', tb ? 1 : 0);
      this.wasTurbo = tb;
    }
    this.acc += dt;
    const step = 1 / LOOPS.hz;
    if (this.acc + 1e-6 >= step) {
      this.acc = Math.max(0, this.acc - step);
      this.sample(take);
    }
    if (this.t >= limit) {
      this.endReason = `the ${Math.round(limit)} s limit`;
      return false;
    }
    if (take.full) {
      this.endReason = 'the take is full';
      return false;
    }
    return true;
  }

  private pose(kind: TakeKind, p: THREE.Vector3, q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3): number {
    const ctx = this.ctx;
    w.set(0, 0, 0);
    if (kind === 'car') {
      const b = ctx.vehicle.chassis;
      if (b) {
        const t = b.translation(_rv);
        p.set(t.x, t.y, t.z);
        const r = b.rotation(_rq);
        q.set(r.x, r.y, r.z, r.w);
        const lv = b.linvel(_rv);
        v.set(lv.x, lv.y, lv.z);
        const av = b.angvel(_rv);
        w.set(av.x, av.y, av.z);
      } else {
        const s = ctx.vehicle.state;
        p.copy(s.position);
        q.copy(s.quaternion);
        v.copy(s.velocity);
      }
      return 0;
    }
    if (kind === 'plane') {
      const s = ctx.planes.state;
      p.copy(s.position);
      q.copy(s.quaternion);
      v.copy(s.velocity);
      return 0;
    }
    // characters: feet position + facing; the hero's real body matrix when there is one
    const hero = ctx.control.active?.id === 'hero' ? ctx.hero : null;
    const ch = hero?.character;
    ctx.control.handoff(_h);
    v.copy(_h.velocity);
    if (ch?.alive) {
      ch.matrix.decompose(p, q, _s);
      const c = (CLIP as Record<string, number>)[ch.clip];
      return c ?? CLIP.hover;
    }
    p.copy(_h.position);
    q.setFromAxisAngle(UP, _h.yaw);
    const hs = Math.sqrt(v.x * v.x + v.z * v.z);
    if (!_h.grounded) return _h.agl > 3 ? CLIP.dive : CLIP.jump;
    return hs > 4.2 ? CLIP.run : hs > 0.6 ? CLIP.walk : CLIP.idle;
  }

  private sample(take: Take): void {
    const ctx = this.ctx;
    const clip = this.pose(take.kind, _p, _q, _v, _w);
    // a teleport mid-take (G02, the map, a respawn): the take ends where you were (no 2 km Hermite streak)
    const ox = ctx.origin.offset.x, oz = ctx.origin.offset.z;
    if (this.hasLast) {
      const dx = _p.x + ox - this.last.x, dy = _p.y - this.last.y, dz = _p.z + oz - this.last.z;
      const lim = 25 + _v.length() * 0.2;
      if (dx * dx + dy * dy + dz * dz > lim * lim) {
        this.cut = 'you teleported';
        return;
      }
    }
    this.last.set(_p.x + ox, _p.y, _p.z + oz);
    this.hasLast = true;
    let e1 = 0, e2 = 0, flags = 0;
    if (take.kind === 'car') {
      const s = ctx.vehicle.state;
      e1 = -(s.steer || 0) * 0.55;
      e2 = s.speed || 0;
      if (s.turboActive) flags |= F_TURBO;
      if (s.airborne) flags |= F_AIR;
      if (s.exploded) flags |= F_DEAD;
    } else if (take.kind === 'plane') {
      const s = ctx.planes.state;
      e1 = s.throttle || 0;
      e2 = s.gear || 0;
    } else {
      e1 = clip;
      e2 = take.look.hero ? 1 : 0;
    }
    take.push(this.t, _p, ctx.origin.offset.x, ctx.origin.offset.z, _q, _v, _w, e1, e2, flags);
    // the blocked-path probe, 10 Hz (cars and people): what the world looked like in front of the take
    if (take.kind !== 'plane') {
      if (this.n++ % 3 === 0) this.probeLast = this.knock.probe(_p, _v, take.half.z, take.kind === 'car' ? ctx.vehicle.chassis : null);
      if (this.probeLast) take.flagLast(F_PROBE, 1);
    }
  }

  private probeLast = false;

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.take = null;
  }
}
