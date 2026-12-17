import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { CharacterHandle } from '../../characters/types';
import type { Appearance } from '../../../npc/appearance';
import { packShape } from '../../../npc/appearance';
import { profileOf } from '../gen/recipe';
import { GenVisual } from '../GenVisual';
import type { SpecialHook, VehicleDef } from '../types';
import { len3 } from '../../../core/math';

/**
 * V02 · The school bus (Marlin Scholar) carries 20 seated crash-test dummies (C01 characters in a yellow / black test
 * look, visible through the windows). Off a jump they bail out through the windows mid-air one after another; a crash
 * above 15 m/s or an explosion throws all the rest at once: C03 ragdolls with the bus velocity + 4–9 m/s outward.
 * R / reset seats them again. A spawned school bus that blows up throws its 20 too. Launches are queued (≤ 4 / frame).
 */

const SEATS = 20;
const _v = new THREE.Vector3();
/** Rapier getter targets (fixedUpdate, per step). */
const _lv = { x: 0, y: 0, z: 0 };
const _tp = { x: 0, y: 0, z: 0 };
const _w = new THREE.Vector3();
const _r = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ev = new THREE.Vector3();

/** Yellow body, black trousers and shoes, bald: an original test-dummy look. */
export const DUMMY_LOOK: Appearance = {
  skin: 0xf2c230, top: 0xf2c230, bottom: 0x1c1c22, shoes: 0x1c1c22, hair: 0x1c1c22, acc: 0x1c1c22, inner: 0xf2c230,
  flags: 2 ** 16 | 2 ** 17 | 2 ** 18, shape: packShape(1.08, 1.0, 1.06), scale: 1, pace: 1, reflex: 0,
};

interface Launch {
  m: THREE.Matrix4;
  vel: THREE.Vector3;
  seed: number;
}

const _sm = new THREE.Matrix4();
const _sm2 = new THREE.Matrix4();

/**
 * Seated crash-test dummies riding in a vehicle: lazily created C01 characters (DUMMY_LOOK), seats in MODEL space
 * (unscaled), `ride()` follows the vehicle every frame (optional forward pitch = the belted jerk). Shared by the V02
 * school bus and the T6-N02 Crash Lab (`seatDummies`). No allocation after the first `seat()`.
 */
export class DummySeats {
  readonly chars: (CharacterHandle | null)[] = [];
  readonly seats: THREE.Vector3[] = [];
  /** 1 = left the seat (thrown / hidden until the next `seat()`). */
  readonly gone: Uint8Array;
  /** Seats in use. */
  count = 0;

  constructor(private readonly ctx: GameContext, private readonly seedBase: number, readonly max = SEATS, private readonly clipOf: (i: number) => string = () => 'sit') {
    this.gone = new Uint8Array(max);
  }

  /** Seat n dummies (creates the missing characters), laid out by `layout(i, n, out)` (model space). Returns the count seated. */
  seat(n: number, layout: (i: number, n: number, out: THREE.Vector3) => THREE.Vector3): number {
    const ch = this.ctx.characters;
    n = Math.max(0, Math.min(this.max, n));
    while (this.chars.length < n) {
      let h: CharacterHandle | null = null;
      try {
        h = ch ? ch.create({ look: DUMMY_LOOK, seed: this.seedBase + this.chars.length, shadow: false, rubberneck: false, clip: this.clipOf(this.chars.length) }) : null;
      } catch {
        h = null;
      }
      this.chars.push(h);
      this.seats.push(new THREE.Vector3());
    }
    for (let i = 0; i < this.chars.length; i++) {
      const h = this.chars[i];
      const on = i < n;
      if (on) layout(i, n, this.seats[i]);
      this.gone[i] = on ? 0 : 1;
      if (h) h.visible = on;
    }
    this.count = n;
    return n;
  }

  /** Seat i leaves (thrown): hidden until the next `seat()`. */
  leave(i: number): void {
    if (i < 0 || i >= this.count || this.gone[i]) return;
    this.gone[i] = 1;
    const h = this.chars[i];
    if (h) h.visible = false;
  }

  /** Everyone out of sight (count 0). */
  hide(): void {
    for (let i = 0; i < this.chars.length; i++) {
      this.gone[i] = 1;
      const h = this.chars[i];
      if (h) h.visible = false;
    }
    this.count = 0;
  }

  /** Every seated dummy follows the vehicle (world matrix, model scale, forward pitch in radians). */
  ride(world: THREE.Matrix4, scale = 1, pitch = 0): void {
    for (let i = 0; i < this.count; i++) {
      const h = this.chars[i];
      if (!h || this.gone[i]) continue;
      const p = this.seats[i];
      if (pitch !== 0) _sm2.makeRotationX(pitch).setPosition(p.x * scale, p.y * scale, p.z * scale);
      else _sm2.makeTranslation(p.x * scale, p.y * scale, p.z * scale);
      h.setMatrix(_sm.multiplyMatrices(world, _sm2));
    }
  }

  dispose(): void {
    for (const h of this.chars) h?.dispose();
    this.chars.length = 0;
    this.seats.length = 0;
    this.count = 0;
  }
}

/**
 * Seat i of n in the PLAYER vehicle, model space (unscaled): a fleet body uses its profile (rows between the
 * A-pillar and the rear glass, window seats), any other car its collider box. Feet on the floor, facing +Z.
 */
export function playerSeat(ctx: GameContext, i: number, n: number, out: THREE.Vector3): THREE.Vector3 {
  const defId = (ctx.vehicle as unknown as { defId?: string | null }).defId;
  const def = defId ? ctx.fleet?.def(defId) : null;
  const rows = Math.max(1, Math.ceil(n / 2));
  const row = Math.floor(i / 2);
  const side = i % 2 ? -1 : 1;
  if (def) {
    if (def.id === 'schoolbus') return seatOf(def, i, out);
    const p = profileOf(def);
    const zF = p.zAT - 0.55, zB = Math.min(zF, p.zRG + 0.45);
    const z = rows <= 1 ? zF : zF + ((zB - zF) * row) / (rows - 1);
    const x = side * Math.max(0.28, Math.min(p.W / 2 - 0.42, p.W * 0.21));
    // the sit clips put the butt 0.46 m over the feet and the head top ~1.4 m: sink them into low cars so no head pokes the roof
    return out.set(x, Math.max(-0.15, Math.min(p.ground + 0.1, p.H - DUMMY_HEAD)), z);
  }
  const vis = ctx.vehicle.visual;
  const he = vis?.dims.halfExtents, off = vis?.dims.colliderOffset;
  const hx = he ? he.x : 0.85, hy = he ? he.y : 0.6, hz = he ? he.z : 2.1;
  const ox = off ? off.x : 0, oy = off ? off.y : 0.6, oz = off ? off.z : 0;
  const zF = oz + hz * (rows > 2 ? 0.6 : 0.1), zB = oz - hz * (rows > 2 ? 0.8 : 0.45);
  const z = rows <= 1 ? zF : zF + ((zB - zF) * row) / (rows - 1);
  return out.set(ox + side * hx * 0.42, Math.max(-0.15, Math.min(oy - hy * 0.55, oy + hy - DUMMY_HEAD)), z);
}

/** A seated dummy's head top over its feet (sit clip, DUMMY_LOOK) + a little headroom. */
const DUMMY_HEAD = 1.44;

/** Seat n dummies in the player vehicle (`DummySeats.seat` with `playerSeat`). Returns the count seated. */
export function seatDummies(ctx: GameContext, seats: DummySeats, n: number): number {
  return seats.seat(n, (i, k, out) => playerSeat(ctx, i, k, out));
}

/** The player vehicle's model scale (fleet GenVisual), 1 otherwise. */
export function playerScale(ctx: GameContext): number {
  const v = ctx.vehicle.visual;
  return v instanceof GenVisual ? v.scale : 1;
}

/** Seat i in model space (unscaled): 10 rows × window seats on both sides, feet on the floor. */
function seatOf(def: VehicleDef, i: number, out: THREE.Vector3): THREE.Vector3 {
  const p = profileOf(def);
  const row = Math.floor(i / 2);
  const side = i % 2 ? -1 : 1;
  const z0 = p.zAT - 1.4, z1 = p.zRG + 0.8;
  const z = z0 + ((z1 - z0) * row) / Math.max(1, SEATS / 2 - 1);
  return out.set(side * (p.W / 2 - 0.42), p.ground + 0.36, z);
}

export class Dummies {
  launched = 0;
  private queue: Launch[] = [];
  private spare: Launch[] = [];

  constructor(private readonly ctx: GameContext) {}

  /** Queue one dummy out of the window of seat i (bus pose: position / quaternion / scale, velocity). */
  private queueSeat(def: VehicleDef, i: number, pos: THREE.Vector3, quat: THREE.Quaternion, s: number, vel: THREE.Vector3, burst: number): void {
    const l = this.spare.pop() ?? { m: new THREE.Matrix4(), vel: new THREE.Vector3(), seed: 0 };
    seatOf(def, i, _w);
    const side = Math.sign(_w.x) || 1;
    // at the window, outside the body: half width + 0.25 m, window height
    _w.x = side * (def.body.width / 2 + 0.25);
    _w.y += 0.55;
    _w.multiplyScalar(s).applyQuaternion(quat).add(pos);
    l.m.compose(_w, quat, _r.set(1, 1, 1));
    _r.set(side, 0, 0).applyQuaternion(quat);
    const out = 4 + Math.random() * 5;
    l.vel.copy(vel).addScaledVector(_r, out * burst);
    l.vel.y += 2 + Math.random() * 2 + (burst > 1 ? 3 : 0);
    l.vel.x += (Math.random() - 0.5) * 2;
    l.vel.z += (Math.random() - 0.5) * 2;
    l.seed = 7000 + i;
    this.queue.push(l);
  }

  /** A spawned school bus died: all 20 fly. */
  burstFrom(def: VehicleDef, pos: THREE.Vector3, quat: THREE.Quaternion, s: number, vel: THREE.Vector3): void {
    if (!this.ctx.ragdolls) return;
    for (let i = 0; i < SEATS; i++) this.queueSeat(def, i, pos, quat, s, vel, 1.6);
    this.ctx.events.emit('fleet.dummies', { count: SEATS, position: pos });
  }

  /** Every frame: ≤ 4 launches (C03 does the rest). */
  update(): void {
    const rd = this.ctx.ragdolls;
    for (let n = 0; n < 4 && this.queue.length; n++) {
      const l = this.queue.shift()!;
      if (rd) {
        const id = rd.launch({
          look: DUMMY_LOOK, seed: l.seed, from: { matrix: l.m, clip: 'sit', t: 0 }, velocity: l.vel,
          spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 6 },
          owner: { kind: 'none', lieTime: Infinity }, source: 'car', conscious: false,
        });
        if (id >= 0) this.launched++;
      }
      this.spare.push(l);
    }
  }

  clear(): void {
    while (this.queue.length) this.spare.push(this.queue.pop()!);
  }

  /** The driven school bus: 20 seated dummies following the bus, bail-outs, crash / explosion launches. */
  hook(def: VehicleDef): SpecialHook {
    const ctx = this.ctx;
    const seated = new DummySeats(ctx, 7000, SEATS, (i) => (i % 3 ? 'sit' : 'sitBrace'));
    seated.seat(SEATS, (i, _n, out) => seatOf(def, i, out));
    const gone = seated.gone;
    const prevVel = new THREE.Vector3();
    const prevPos = new THREE.Vector3();
    const crashVel = new THREE.Vector3();
    let crash = false;
    let first = true;
    let exploded = ctx.vehicle.state.exploded;
    let bailT = 0;
    let next = 0;
    const scale = () => (ctx.vehicle.visual instanceof GenVisual ? ctx.vehicle.visual.scale : 1);
    const reseat = () => {
      seated.seat(SEATS, (i, _n, out) => seatOf(def, i, out));
      next = 0;
      first = true;
      crash = false;
    };
    const fly = (i: number, vel: THREE.Vector3, burst: number) => {
      if (gone[i]) return;
      seated.leave(i);
      const o = ctx.vehicle.object;
      if (!o || !ctx.ragdolls) return;
      o.getWorldQuaternion(_q);
      o.getWorldPosition(_v);
      this.queueSeat(def, i, _v, _q, scale(), vel, burst);
    };
    const flyAll = (vel: THREE.Vector3, burst: number) => {
      let n = 0;
      for (let i = 0; i < SEATS; i++) {
        if (!gone[i]) {
          fly(i, vel, burst);
          n++;
        }
      }
      if (n) ctx.events.emit('fleet.dummies', { count: n, position: ctx.vehicle.state.position });
    };
    const offReset = ctx.events.on('carReset', reseat);
    return {
      fixedUpdate: (_dt, host) => {
        const lv = host.body.linvel(_lv);
        const tp = host.body.translation(_tp);
        // a crash = > 15 m/s of velocity change in one step (not a reset / teleport: those jump the position too)
        const jumped = len3(tp.x - prevPos.x, tp.y - prevPos.y, tp.z - prevPos.z) > 12;
        const dv = len3(lv.x - prevVel.x, lv.y - prevVel.y, lv.z - prevVel.z);
        if (!first && !jumped && dv > 15 && !crash && !ctx.vehicle.state.exploded) {
          crash = true;
          crashVel.copy(prevVel);
        }
        first = false;
        prevVel.set(lv.x, lv.y, lv.z);
        prevPos.set(tp.x, tp.y, tp.z);
      },
      update: (dt) => {
        const v = ctx.vehicle;
        const o = v.object;
        const st = v.state;
        if (st.exploded && !exploded) flyAll(_ev.copy(st.velocity).setY(st.velocity.y + 6), 1.6);
        else if (!st.exploded && exploded) reseat();
        exploded = st.exploded;
        if (crash) {
          crash = false;
          flyAll(crashVel, 1.3);
        }
        // off a jump: they bail out through the windows one by one
        const air = st.airborne3;
        if (air?.active && air.time > 0.45 && Math.abs(st.speed) > 12) {
          bailT -= dt;
          if (bailT <= 0 && next < SEATS) {
            bailT = 0.07;
            while (next < SEATS && gone[next]) next++;
            if (next < SEATS) {
              if (next === 0) ctx.events.emit('fleet.dummies', { count: SEATS, position: st.position });
              fly(next, st.velocity, 1);
            }
          }
        }
        // the seated ones ride along
        if (!o) return;
        o.updateMatrixWorld();
        seated.ride(o.matrixWorld, scale());
      },
      dispose: () => {
        offReset();
        seated.dispose();
      },
    };
  }
}
