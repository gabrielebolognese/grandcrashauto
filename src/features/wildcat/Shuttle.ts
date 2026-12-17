import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import type { Heli } from '../heli/Heli';
import type { HeliSystem } from '../heli/HeliSystem';
import { heliModel } from '../heli/models';
import type { HeliTypeId } from '../heli/types';
import { WC } from './config';
import type { Site, WildcatSystem } from './System';

/**
 * T7-N08-b · the crew-change shuttle: a P05 Atlas flying coast ↔ helideck about every 4 minutes. It sits on the pad
 * (rotors winding down, real: F to take it), lifts, climbs out toward the nearest coast (found once: 16 bearings, sliced
 * on ctx.tasks), and is gone once it is > 2.5 km out and > 1.2 km from the camera (follow it and it lands on the beach).
 * After a spell ashore the next one comes in from the coast bearing, flares and settles on the deck. The pilot is a tiny
 * autopilot writing the heli's own inputs (cyclic with a speed feed-forward, collective climb / sink, yaw to the track).
 * Deck colliders stream only near the player: a parked shuttle without them is Fixed (P05's freeze), and a shuttle that
 * arrives while they're missing lands "virtually" (removed: it is on the pad as data until you come close).
 */

type Ph = 'pad' | 'lift' | 'out' | 'coastLand' | 'coast' | 'away' | 'in' | 'descend';

const TYPE: HeliTypeId = 'atlas';
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const ZERO = new THREE.Vector3();

function wrap(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

export class Shuttle {
  heli: Heli | null = null;
  ph: Ph = 'pad';
  /** phase timer (s) */
  t: number;
  /** ABSOLUTE coast landing point + ground y (NaN until found) */
  private cax = NaN;
  private caz = NaN;
  private cay = 0;
  /** unit ABSOLUTE bearing toward the coast, distance (m) */
  private bx = 0;
  private bz = -1;
  private cd = 6000;
  private coastJob = false;
  private phT = 0;
  /** crew changes completed (agent state) */
  arrivals = 0;
  private scrambled = false;

  constructor(private ctx: GameContext, private sys: WildcatSystem, private s: Site) {
    this.t = 25 + Math.random() * 60;
  }

  private host(): HeliSystem | null {
    return (this.ctx.features.heli as unknown as HeliSystem | undefined) ?? null;
  }

  /** the pad centre (LOCAL, deck surface y) */
  private pad(out: THREE.Vector3): THREE.Vector3 {
    const r = this.s.rig;
    return r.bodyToLocal(r.helipad.x, r.helipad.y, r.helipad.z, out);
  }

  private deckColliders(): boolean {
    const cols = this.ctx.colliders.collidersOf(this.s.rig.mainCol);
    return !!cols && cols.length > 0;
  }

  /** 16 bearings × 300 m steps (≤ 15 km) → the nearest landfall, + 250 m inland (one bearing per task slice) */
  private findCoast(): void {
    this.coastJob = true;
    const f = this.s.f;
    const wl = CONFIG.world.waterLevel;
    let k = 0;
    let best = Infinity;
    let bi = -1;
    this.ctx.tasks.enqueue('wildcat', () => {
      if (!this.s.rig.root.parent) return true;
      const a = (k / 16) * Math.PI * 2;
      const sx = Math.sin(a), sz = Math.cos(a);
      for (let d = 600; d < Math.min(best, 15000); d += 300) {
        if (naturalHeightAbs(f.ax + sx * d, f.az + sz * d) > wl + 1.5) {
          best = d;
          bi = k;
          break;
        }
      }
      if (++k < 16) return false;
      const ba = bi >= 0 ? (bi / 16) * Math.PI * 2 : Math.atan2(-f.ax, -f.az); // no land in 15 km: toward the city
      this.bx = Math.sin(ba);
      this.bz = Math.cos(ba);
      this.cd = bi >= 0 ? best + 250 : 15000;
      this.cax = f.ax + this.bx * this.cd;
      this.caz = f.az + this.bz * this.cd;
      this.cay = Math.max(wl, naturalHeightAbs(this.cax, this.caz));
      return true;
    }, -1);
  }

  /** the crew runs: a parked shuttle lifts off at once */
  scramble(): void {
    if (this.scrambled) return;
    this.scrambled = true;
    if (this.ph === 'pad' && this.heli && !this.heli.crashed) {
      this.t = Math.min(this.t, 2.5);
      this.sys.toast('🚁 the crew chopper scrambles off the helideck');
    }
  }

  /** command: the next leg now */
  call(): string {
    if (this.ph === 'pad') this.t = 0;
    else if (this.ph === 'away' || this.ph === 'coast') this.t = 0;
    else return `🚁 the shuttle is on its way (${this.ph})`;
    return this.ph === 'pad' ? '🚁 the shuttle lifts off the helideck for the coast' : '🚁 the shuttle is coming in from the coast';
  }

  info(): unknown {
    const h = this.heli;
    return { phase: this.ph, t: Math.round(this.t), heli: h ? h.id : null, arrivals: this.arrivals, coastKm: Math.round(this.cd / 100) / 10 };
  }

  update(dt: number, camD: number): void {
    if (!this.coastJob) this.findCoast();
    this.t -= dt;
    this.phT += dt;
    const h = this.heli;
    // lost it: you took it, it crashed, the heli cap removed it
    if (h && (h.disposed || h.crashed || h.pilot === 'player')) {
      this.heli = null;
      this.go('away', WC.shuttleEvery);
      return;
    }
    const st = this.sys.state(this.s.f);
    const rigOk = this.s.rigReady && st !== 'down' && st !== 'toppling';
    switch (this.ph) {
      case 'pad': {
        if (!h && rigOk && camD < 420 && this.t > 4 && this.deckColliders()) this.park();
        if (this.t > 0) break;
        if (!rigOk) {
          this.heli = null; // it stays where it is (on a dying deck): the next one comes later
          this.go('away', WC.shuttleEvery);
          break;
        }
        if (h) {
          h.pad = false;
          h.freeze(false);
          h.setPilot('hover');
          this.go('lift', 0);
        } else if (camD < 2500 && this.deckColliders()) {
          this.park();
          this.t = 8; // spool up in view first
        } else this.go('away', WC.shuttleAwayS);
        break;
      }
      case 'lift': {
        if (!h) return this.go('away', WC.shuttleAwayS);
        const pad = this.pad(_p);
        // straight up off the deck, then sliding out toward the coast while it climbs
        const k = this.phT < 6 ? 0 : 400;
        this.fly(h, pad.x + this.bx * k, pad.y + 60, pad.z + this.bz * k, this.phT < 6 ? 2 : 22, this.bx, this.bz);
        if (h.pos.y > pad.y + 45 || this.phT > 25) this.go('out', 0);
        break;
      }
      case 'out': {
        if (!h) return this.go('away', WC.shuttleAwayS);
        const o = this.ctx.origin.offset;
        const tx = this.cax - o.x, tz = this.caz - o.z;
        this.fly(h, tx, Math.max(WC.shuttleAlt, this.cay + 90), tz, WC.shuttleKmh / 3.6, 0, 0);
        const rp = this.s.rig.root.position;
        const out = len2(h.pos.x - rp.x, h.pos.z - rp.z);
        const cam = this.ctx.engine.camera.position;
        const camH = len2(h.pos.x - cam.x, h.pos.z - cam.z);
        if (out > 2500 && camH > 1200) {
          this.drop();
          this.go('away', WC.shuttleAwayS);
        } else if (len2(h.pos.x - tx, h.pos.z - tz) < 500) this.go('coastLand', 0);
        break;
      }
      case 'coastLand': {
        if (!h) return this.go('away', WC.shuttleAwayS);
        const o = this.ctx.origin.offset;
        const tx = this.cax - o.x, tz = this.caz - o.z;
        const dh = len2(h.pos.x - tx, h.pos.z - tz);
        if (dh > 15 || h.speed > 4) this.fly(h, tx, this.cay + 40, tz, 30, 0, 0);
        else this.sink(h);
        if (h.grounded && h.speed < 1.5) {
          h.setPilot('none');
          this.go('coast', 40);
        } else if (this.phT > 60) {
          this.drop();
          this.go('away', WC.shuttleAwayS);
        }
        break;
      }
      case 'coast': {
        if (!h) return this.go('away', WC.shuttleAwayS);
        const cam = this.ctx.engine.camera.position;
        if (len2(h.pos.x - cam.x, h.pos.z - cam.z) > 1500) {
          this.drop();
          this.go('away', Math.max(10, this.t));
        } else if (this.t <= 0 && rigOk) {
          h.setPilot('hover');
          this.go('in', 0);
        }
        break;
      }
      case 'away': {
        if (this.t > 0) break;
        if (!rigOk) {
          this.t = 20;
          break;
        }
        if (camD < 3200 && !Number.isNaN(this.cax)) this.spawnInbound();
        else this.go('pad', WC.shuttlePadS); // came and went unseen
        break;
      }
      case 'in': {
        if (!h) return this.go('pad', WC.shuttlePadS);
        if (!rigOk) {
          this.go('out', 0);
          break;
        }
        const pad = this.pad(_p);
        const d = len2(h.pos.x - pad.x, h.pos.z - pad.z);
        // long final: descend on a 7° path to 25 m over the deck
        const y = pad.y + 25 + Math.min(WC.shuttleAlt, d * 0.12);
        this.fly(h, pad.x, y, pad.z, WC.shuttleKmh / 3.6, 0, 0);
        if (d < 8 && h.speed < 3) this.go('descend', 0);
        break;
      }
      case 'descend': {
        if (!h) return this.go('pad', WC.shuttlePadS);
        const pad = this.pad(_p);
        const d = len2(h.pos.x - pad.x, h.pos.z - pad.z);
        if (d > 6) this.fly(h, pad.x, h.pos.y, pad.z, 4, 0, 0);
        else this.sink(h);
        const cols = this.deckColliders();
        if ((h.grounded && h.speed < 1.5) || (!cols && h.pos.y < pad.y + 5)) {
          this.arrivals++;
          if (camD < 900) this.sys.toast(`🚁 crew change on ${this.s.f.name}: the shuttle is down on the helideck`);
          if (cols) {
            h.setPilot('none');
            h.pad = true;
          } else this.drop(); // no deck under it out here: it lands as data
          this.go('pad', WC.shuttlePadS);
        } else if (this.phT > 50) {
          this.drop();
          this.go('pad', WC.shuttlePadS);
        }
        break;
      }
    }
  }

  private go(ph: Ph, t: number): void {
    this.ph = ph;
    this.t = t;
    this.phT = 0;
  }

  /** parked on the pad (Fixed when the deck collider isn't streamed in) */
  private park(): void {
    const H = this.host();
    if (!H) return;
    const pad = this.pad(_p);
    const M = heliModel(TYPE);
    _q.set(pad.x, pad.y - M.bottomY + 0.05, pad.z);
    try {
      const h = H.spawnOther(TYPE, _q, this.s.f.yaw + Math.PI / 2, true, ZERO, true);
      h.setPilot('none');
      if (!h.hasGroundCollider()) h.freeze(true);
      this.heli = h;
    } catch (err) {
      console.warn('[wildcat] shuttle park failed', err);
    }
  }

  /** inbound from the coast bearing, 2.6 km out (or at the coast if nearer), cruising toward the pad */
  private spawnInbound(): void {
    const H = this.host();
    if (!H) return this.go('pad', WC.shuttlePadS);
    const f = this.s.f;
    const o = this.ctx.origin.offset;
    const d = Math.min(2600, this.cd);
    const v = WC.shuttleKmh / 3.6;
    _q.set(f.ax + this.bx * d - o.x, Math.max(WC.shuttleAlt, this.cay + 90), f.az + this.bz * d - o.z);
    _p.set(-this.bx * v, 0, -this.bz * v);
    try {
      const h = H.spawnOther(TYPE, _q, Math.atan2(-this.bx, -this.bz), true, _p, false);
      h.setPilot('hover');
      this.heli = h;
      this.go('in', 0);
    } catch (err) {
      console.warn('[wildcat] shuttle inbound failed', err);
      this.go('pad', WC.shuttlePadS);
    }
  }

  private drop(): void {
    const h = this.heli;
    this.heli = null;
    if (h && !h.disposed && h.pilot !== 'player') this.host()?.remove(h);
  }

  /**
   * The autopilot: horizontal velocity toward (tx, tz) capped at vMax (slowing on the approach), altitude ty, nose on
   * the track (or on (fx, fz) when given and slow). Cyclic = speed feed-forward + velocity error.
   */
  private fly(h: Heli, tx: number, ty: number, tz: number, vMax: number, fx: number, fz: number): void {
    const I = h.input;
    const dx = tx - h.pos.x, dz = tz - h.pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const want = Math.min(vMax, d * 0.16);
    const vdx = d > 0.5 ? (dx / d) * want : 0;
    const vdz = d > 0.5 ? (dz / d) * want : 0;
    const sy = Math.sin(h.heading), cy = Math.cos(h.heading);
    const vTop = h.spec.topKmh / 3.6;
    const ex = vdx - h.vel.x, ez = vdz - h.vel.z;
    const ffF = (vdx * sy + vdz * cy) / vTop, ffR = (-vdx * cy + vdz * sy) / vTop;
    const eF = ex * sy + ez * cy, eR = -ex * cy + ez * sy;
    I.cyclicY = clamp(ffF * 1.1 + eF * 0.06, -1, 1);
    I.cyclicX = clamp(ffR * 1.1 + eR * 0.06, -1, 1);
    const vH = len2(h.vel.x, h.vel.z);
    const yawT = d > 40 ? Math.atan2(dx, dz) : fx || fz ? Math.atan2(fx, fz) : h.heading;
    I.yaw = vH < 14 ? -clamp(wrap(yawT - h.heading) * 1.4, -1, 1) : 0;
    const dy = ty - h.pos.y;
    I.up = dy > 2 ? clamp(dy / 25, 0.15, 1) : 0;
    I.down = dy < -2 ? clamp(-dy / 25, 0.15, 1) : 0;
    I.collective = -1;
    I.dash = false;
  }

  /** settle straight down (the assist flares near the ground) */
  private sink(h: Heli): void {
    const I = h.input;
    // centred stick: the hover assist cancels the drift by itself
    I.cyclicX = 0;
    I.cyclicY = 0;
    I.yaw = 0;
    I.up = 0;
    I.down = 0.35;
    I.collective = -1;
  }

  dispose(): void {
    // never pull the heli out from under the player
    const h = this.heli;
    this.heli = null;
    if (h && !h.disposed && h.pilot !== 'player') this.host()?.remove(h);
  }
}
