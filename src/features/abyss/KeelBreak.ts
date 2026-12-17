import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ShipsSystem } from '../ships/Ships';
import { SHIP_SPECS } from '../ships/config';
import type { ShipHold } from '../ships/types';
import { AB } from './config';
import type { AbyssSound } from './sound';
import type { Underwater } from './Underwater';

/**
 * T7-N04 · the keel break. A torpedo (or mine) goes off UNDER a hull: the gas bubble lifts the ship (SH01 `grab`:
 * the body goes kinematic, we raise it `liftM` over `liftS` with a hog wobble, slow-mo 0.3 near the camera), then lets
 * it fall back across the void (`release` with a downward velocity) and the hull breaks its own back 0.3 s later
 * (`ships.split` at the hit station: SH03 torn caps, both ends rising in a V, its own split set piece). Short hulls /
 * hits near the ends: a 40 m² hole at the keel (heavy flooding) and the dome of white water.
 */

const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

interface Lift {
  id: string;
  hold: ShipHold;
  t: number;
  at: number;
  /** LOCAL start pose */
  p0: THREE.Vector3;
  q0: THREE.Quaternion;
  /** hull axis side (+1 hit forward of midships: the bow lifts more) */
  sign: number;
  released: boolean;
  split: boolean;
  done: boolean;
}

export class KeelBreaks {
  private lifts: Lift[] = [];
  lastBreak: { ship: string; type: string; split: boolean; t: number } | null = null;
  breaks = 0;
  private slowT = 0;

  constructor(
    private ctx: GameContext,
    private sound: AbyssSound,
    private uw: Underwater,
  ) {}

  private get ships(): ShipsSystem | null {
    return (this.ctx.ships as unknown as ShipsSystem | undefined) ?? null;
  }

  /**
   * A warhead under ship `id` at the LOCAL point p (u = 0 stern … 1 bow along the hull). Returns true when the
   * ship existed.
   */
  detonate(id: string, p: THREE.Vector3, u: number, big = 1): boolean {
    const S = this.ships;
    const ctx = this.ctx;
    const r = S?.rec(id);
    if (!S || !r) return false;
    const spec = SHIP_SPECS[r.type];
    const L = spec.L;
    // the white dome over the hit + the flash inside the sea
    const lvl = p.y + spec.T + 4;
    this.bubbleFx(p, lvl, big);
    const mid = Math.abs(u - 0.5) <= AB.splitMid / 2;
    const canSplit = L >= AB.splitMinL && mid && Math.random() < (L >= 150 ? 1 : 0.6);
    // the hole at the keel (always) + the energy (charring, fire)
    try {
      ctx.ships?.damage?.(id, { point: p, area: canSplit ? AB.holeArea * 0.5 : AB.holeArea, energy: AB.keelEnergy * big });
    } catch {
      /* ship gone */
    }
    this.breaks++;
    this.lastBreak = { ship: id, type: r.type, split: canSplit, t: ctx.engine.time };
    ctx.events.emit('abyss.keelBreak', { shipId: id, position: p, split: canSplit });
    this.sound.boom(p, 1);
    this.sound.howl(p);
    if (!canSplit) return true;
    const hold = ctx.ships?.grab?.(id) ?? null;
    if (!hold) {
      ctx.ships?.split?.(id, u);
      return true;
    }
    const b = hold.body;
    const t = b.translation();
    const q = b.rotation();
    this.lifts.push({ id, hold, t: 0, at: u, p0: new THREE.Vector3(t.x, t.y, t.z), q0: new THREE.Quaternion(q.x, q.y, q.z, q.w), sign: u >= 0.5 ? 1 : -1, released: false, split: false, done: false });
    // slow-mo for the lift when it's close enough to be watched
    if (ctx.engine.camera.position.distanceTo(p) < AB.slowNear + L) {
      ctx.game.holdTimeScale('abyss.keel', AB.slowMo);
      this.slowT = 2.6;
    }
    return true;
  }

  private bubbleFx(p: THREE.Vector3, lvl: number, big: number): void {
    const fx = this.ctx.fx;
    try {
      fx.waterImpact?.({ position: _p.set(p.x, lvl, p.z), velocity: _w.set(0, 70 * big, 0), size: 26 * big, cls: big >= 1 ? 'huge' : 'big', source: 'abyss.torpedo' });
      fx.waterRing?.({ x: p.x, z: p.z, waterY: lvl, amp: 1.6 * big, width: 10, speed: 14, life: 7, r0: 8 });
      fx.flash?.(p.x, p.y + 2, p.z, 9 * big, 6, 260);
      fx.explosionEx?.({ position: _p.set(p.x, lvl + 1, p.z), velocity: _w.set(0, 20, 0), radius: 10 * big, kind: 'secondary', nearSurface: 'water', light: false });
    } catch {
      /* fx gone */
    }
    this.uw.bubbles(p.x, p.y, p.z, 60, 14 * big, 4);
    this.ctx.cameraRig.shake?.(0.5 * big, 1.2);
  }

  fixed(dt: number): void {
    for (const L of this.lifts) {
      if (L.done) continue;
      L.t += dt;
      const h = L.hold;
      if (!L.released) {
        if (!h.active) {
          L.done = true;
          continue;
        }
        const k = Math.min(1, L.t / AB.liftS);
        const e = 1 - (1 - k) * (1 - k);
        _p.copy(L.p0).addScaledVector(UP, AB.liftM * e);
        // hog: the hull bends around the bubble (the near end rises more) + a shudder
        _ax.set(1, 0, 0).applyQuaternion(L.q0);
        const sh = Math.sin(L.t * 47) * 0.004 * (1 - k);
        _q.setFromAxisAngle(_ax, -L.sign * 0.03 * e + sh).multiply(L.q0);
        _q2.copy(_q);
        h.body.setNextKinematicTranslation(_p);
        h.body.setNextKinematicRotation(_q2);
        if (k >= 1) {
          L.released = true;
          h.release({ x: 0, y: -3.5, z: 0 }, { x: -L.sign * 0.02, y: 0, z: 0 });
        }
      } else if (!L.split && L.t >= AB.liftS + 0.3) {
        L.split = true;
        L.done = true;
        try {
          this.ctx.ships?.split?.(L.id, L.at);
        } catch {
          /* gone */
        }
      }
    }
    if (this.lifts.length && this.lifts.every((l) => l.done)) this.lifts.length = 0;
  }

  /** Real-time: the slow-mo hold runs out. */
  frame(realDt: number): void {
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('abyss.keel', null);
    }
  }

  shift(dx: number, dz: number): void {
    for (const L of this.lifts) {
      L.p0.x -= dx;
      L.p0.z -= dz;
    }
  }

  clear(): void {
    for (const L of this.lifts) if (!L.released && L.hold.active) L.hold.release({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
    this.lifts.length = 0;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('abyss.keel', null);
    this.slowT = 0;
  }
}
