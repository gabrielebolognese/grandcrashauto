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
const _m = new THREE.Matrix4();
const _t = new THREE.Matrix4();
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
    const seated: (CharacterHandle | null)[] = [];
    const seats: THREE.Vector3[] = [];
    const gone = new Uint8Array(SEATS);
    const ch = ctx.characters;
    for (let i = 0; i < SEATS; i++) {
      seats.push(seatOf(def, i, new THREE.Vector3()));
      let h: CharacterHandle | null = null;
      try {
        h = ch ? ch.create({ look: DUMMY_LOOK, seed: 7000 + i, shadow: false, rubberneck: false, clip: i % 3 ? 'sit' : 'sitBrace' }) : null;
      } catch {
        h = null;
      }
      seated.push(h);
    }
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
      gone.fill(0);
      next = 0;
      first = true;
      crash = false;
      for (const h of seated) if (h) h.visible = true;
    };
    const fly = (i: number, vel: THREE.Vector3, burst: number) => {
      if (gone[i]) return;
      gone[i] = 1;
      const h = seated[i];
      if (h) h.visible = false;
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
        const s = scale();
        for (let i = 0; i < SEATS; i++) {
          const h = seated[i];
          if (!h || gone[i]) continue;
          const p = seats[i];
          _m.multiplyMatrices(o.matrixWorld, _t.makeTranslation(p.x * s, p.y * s, p.z * s));
          h.setMatrix(_m);
        }
      },
      dispose: () => {
        offReset();
        for (const h of seated) h?.dispose();
        seated.length = 0;
      },
    };
  }
}
