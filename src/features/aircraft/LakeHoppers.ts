import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { len2, len3 } from '../../core/math';
import { lakesInRect, type Lake } from '../../terrain/gen/height';
import { lakeName } from '../../terrain/gen/water';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import { ACFG } from './config';

/**
 * P07-b · LAKE HOPPERS: Gullwing seaplanes as AI sky traffic over the lakes. Each one is a real sky plane
 * (`skyTraffic.adopt`: same visual, colliders, breakup and damage as every other sky plane: shoot it, ram it, nuke it)
 * flown by our own kinematic controller (`skyTraffic.control`): it joins a 4° final into the wind, touches down on the
 * water with a spray burst, planes off, turns round, idles bobbing on the lake, then runs its take-off in a sheet of
 * spray, climbs out and flies on to the next lake within 12 km (lake hopping), or away. State is ABSOLUTE (x/z): no
 * origin-shift handler. Cap by quality (1 / 2 / 3) × sky-traffic density; lakes R ≥ 165 m within 5 km of the camera.
 */

type Phase = 'arrive' | 'final' | 'roll' | 'taxi' | 'dwell' | 'takeoff' | 'climb';

interface Hopper {
  id: number;
  lake: Lake;
  name: string;
  phase: Phase;
  /** ABSOLUTE x/z, absolute y, heading (yaw, 0 = +Z), speed (m/s), vertical speed, attitude. */
  x: number;
  z: number;
  y: number;
  hdg: number;
  v: number;
  vy: number;
  pitch: number;
  bank: number;
  /** Landing direction (unit, into the wind) and the threshold point (ABSOLUTE). */
  dx: number;
  dz: number;
  tx: number;
  tz: number;
  /** Phase clock, dwell length, next spray, next terrain sample, terrain floor (abs y). */
  t: number;
  dwell: number;
  sprayT: number;
  floorT: number;
  floor: number;
  /** Root height above the water while floating. */
  rest: number;
  /** Lakes landed on, go-arounds. */
  hops: number;
  ga: number;
  /** Circuit: on the outbound leg (arrive), its side (±1). */
  out: boolean;
  side: number;
  ctrl: SkyCtrl;
  done: boolean;
}

const VAPP = 34;
const VCRUISE = 52;
const VR = 31;
const TAXI = 5;
const GLIDE = Math.tan((4 * Math.PI) / 180);
const CLIMB = Math.tan((11 * Math.PI) / 180);
const MIN_R = 165;
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _vel = new THREE.Vector3();
const _p = new THREE.Vector3();
const _sv = new THREE.Vector3();
const _bt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const ZERO_V: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _lakes: Lake[] = [];

export class LakeHoppers {
  readonly list: Hopper[] = [];
  readonly stats = { spawned: 0, landings: 0, takeoffs: 0, goArounds: 0, shotDown: 0 };
  private manageT = 2;
  private seq = 0;

  constructor(private ctx: GameContext) {}

  private cap(): number {
    const sky = this.ctx.skyTraffic;
    if (!sky || !ACFG.lakePlanes.on) return 0;
    const d = sky.density;
    if (d <= 0) return 0;
    const q = this.ctx.quality.level;
    const base = q === 'low' ? 1 : q === 'high' ? 3 : 2;
    return Math.max(1, Math.min(ACFG.lakePlanes.max, Math.round(base * Math.min(2, d))));
  }

  private ground(ax: number, az: number): number {
    const o = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Every 2 s: drop the gone / shot ones, retire far ones, top up near lakes. */
  update(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    const sky = this.ctx.skyTraffic;
    // shot on the water: the wreck gets the breakup's water forces (sinks) again
    if (sky) for (const h of this.list) {
      const p = sky.byId(h.id);
      if (p && p.hit && p.tracked?.floating) p.tracked.floating = false;
    }
    this.manageT -= dt;
    if (this.manageT > 0) return;
    this.manageT = 2;
    if (!sky) return;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = cam.x + o.x, cz = cam.z + o.z;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const h = this.list[i];
      const p = sky.byId(h.id);
      if (!p || p.gone || p.hit || h.done) {
        if (p && p.hit && !h.done) this.stats.shotDown++;
        this.list.splice(i, 1);
        continue;
      }
      if (len2(h.x - cx, h.z - cz) > ACFG.lakePlanes.despawnR) {
        sky.control(h.id, null);
        sky.remove(h.id);
        this.list.splice(i, 1);
      }
    }
    const cap = this.cap();
    if (this.list.length >= cap) return;
    // the nearest free lake big enough to land on, 600 m … 5 km from the camera (a docked one only out of sight)
    const R = ACFG.lakePlanes.lakeR;
    _lakes.length = 0;
    lakesInRect(cx - R, cz - R, cx + R, cz + R, CONFIG.game.seed, _lakes);
    let best: Lake | null = null;
    let bd = Infinity;
    for (const L of _lakes) {
      if (L.R < MIN_R) continue;
      const d = len2(L.x - cx, L.z - cz);
      if (d < 600 || d > R || d >= bd) continue;
      if (this.list.some((h) => h.lake === L)) continue;
      best = L;
      bd = d;
    }
    if (best) this.spawn(best, bd > 1800 && this.seq % 2 === 1 ? 'dwell' : 'arrive');
  }

  /** A Gullwing for lake L: on its way in (arrive: 2.5–3.5 km out on the far side from you) or idling on the water. */
  spawn(L: Lake, phase: 'arrive' | 'final' | 'dwell'): Hopper | null {
    const sky = this.ctx.skyTraffic;
    if (!sky) return null;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = cam.x + o.x, cz = cam.z + o.z;
    const k = this.seq++;
    const h = this.newHopper(L, k);
    this.aimLanding(h);
    if (phase === 'dwell') {
      h.phase = 'dwell';
      h.x = L.x + h.dx * L.R * 0.35;
      h.z = L.z + h.dz * L.R * 0.35;
      h.hdg = Math.atan2(-h.dx, -h.dz);
      h.v = 0;
      h.dwell = 8 + (k % 5) * 4;
      h.y = L.level + h.rest;
    } else {
      // on the extended centre line, far enough that it flies the whole approach (≥ 1.4 km from you)
      let back = phase === 'final' ? 1600 : 2600 + (k % 3) * 400;
      const side = phase === 'final' ? 0 : (k % 2 ? 1 : -1) * 700;
      for (let it = 0; it < 4; it++) {
        const px = h.tx - h.dx * back - h.dz * side, pz = h.tz - h.dz * back + h.dx * side;
        if (len2(px - cx, pz - cz) > 1400 || phase === 'final') break;
        back += 900;
      }
      h.x = h.tx - h.dx * back - h.dz * side;
      h.z = h.tz - h.dz * back + h.dx * side;
      h.hdg = Math.atan2(h.dx, h.dz);
      h.v = phase === 'final' ? VAPP + 4 : VCRUISE;
      h.floor = this.ground(h.x, h.z);
      h.y = Math.max(L.level + 30 + back * GLIDE, h.floor + 120);
      h.phase = phase;
    }
    _e.set(0, h.hdg, 0);
    _q.setFromEuler(_e);
    _p.set(h.x - o.x, h.y, h.z - o.z);
    _vel.set(Math.sin(h.hdg) * h.v, 0, Math.cos(h.hdg) * h.v);
    const id = sky.adopt({ type: 'seaplane', pos: _p, quat: _q, vel: _vel });
    h.id = id;
    const p = sky.byId(id);
    if (!p) return null;
    p.name = h.name;
    const fl = p.visual.floats;
    if (fl) {
      let lo = 0;
      for (const q of fl.points) lo = Math.min(lo, q.y);
      h.rest = -lo - fl.sag * 0.6;
    }
    if (h.phase === 'dwell') h.y = L.level + h.rest;
    if (!sky.control(id, h.ctrl)) {
      sky.remove(id);
      return null;
    }
    this.lights(p, h.phase !== 'dwell');
    this.list.push(h);
    this.stats.spawned++;
    return h;
  }

  private newHopper(L: Lake, k: number): Hopper {
    const L3 = 'ABCDEFGHJKLMNPRSTUVWXYZ';
    const key = Math.abs(L.key);
    const reg = `GW-${L3[(key * 7 + k * 3) % L3.length]}${L3[(key * 13 + k * 5) % L3.length]}${L3[(k * 11 + 3) % L3.length]}`;
    const h: Hopper = {
      id: -1, lake: L, name: `Gullwing seaplane ${reg} · ${lakeName(L)} hopper`, phase: 'arrive',
      x: 0, z: 0, y: 0, hdg: 0, v: 0, vy: 0, pitch: 0, bank: 0, dx: 0, dz: 1, tx: 0, tz: 0,
      t: 0, dwell: 15, sprayT: 0, floorT: 0, floor: 0, rest: 2.2, hops: 0, ga: 0, out: false, side: k % 2 ? 1 : -1, done: false,
      ctrl: null as unknown as SkyCtrl,
    };
    h.ctrl = (p, b, dt) => this.step(h, p, b, dt);
    return h;
  }

  /** Into the wind (calm: a seeded direction), threshold at the near shore (0.72 R before the centre). */
  private aimLanding(h: Hopper): void {
    const L = h.lake;
    const w = this.ctx.env.wind;
    let dx: number, dz: number;
    const ws = w ? len2(w.x, w.z) : 0;
    if (w && ws > 1.5) {
      dx = -w.x / ws;
      dz = -w.z / ws;
    } else {
      const a = ((Math.imul(L.key, 2654435761 | 0) >>> 0) / 4294967296) * Math.PI * 2;
      dx = Math.sin(a);
      dz = Math.cos(a);
    }
    h.dx = dx;
    h.dz = dz;
    h.tx = L.x - dx * L.R * 0.72;
    h.tz = L.z - dz * L.R * 0.72;
  }

  private lights(p: SkyPlane, landing: boolean): void {
    try {
      p.visual.setLights({ nav: true, strobe: true, beacon: true, landing });
    } catch {
      /* disposed */
    }
  }

  private splash(h: Hopper, size: number, up: number): void {
    const fx = this.ctx.fx;
    if (!fx.splash) return;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    _p.set(h.x - o.x, h.lake.level, h.z - o.z);
    if (len3(_p.x - cam.x, _p.y - cam.y, _p.z - cam.z) > 2500) return;
    _sv.set(Math.sin(h.hdg) * h.v * 0.5, up, Math.cos(h.hdg) * h.v * 0.5);
    fx.splash({ position: _p, velocity: _sv, size: size * (this.ctx.quality.current.particleScale ?? 1) });
  }

  /** Steer toward an ABSOLUTE point at ≤ rate rad/s; returns the turn rate used. */
  private steer(h: Hopper, px: number, pz: number, rate: number, dt: number): number {
    return this.turnTo(h, Math.atan2(px - h.x, pz - h.z), rate, dt);
  }

  private turnTo(h: Hopper, want: number, rate: number, dt: number): number {
    const e = wrap(want - h.hdg);
    const w = Math.max(-rate, Math.min(rate, e * 0.8));
    h.hdg = wrap(h.hdg + w * dt);
    return w;
  }

  /**
   * Line following by vector field: along (ux, uz) with the cross-track error `err` (m, along the normal (−dz, dx) of
   * the landing line) taken out over `look` m.
   */
  private follow(h: Hopper, ux: number, uz: number, err: number, rate: number, dt: number, look = 400): number {
    const c = Math.max(-700, Math.min(700, err));
    const vx = ux * look - h.dz * c, vz = uz * look + h.dx * c;
    return this.turnTo(h, Math.atan2(vx, vz), rate, dt);
  }

  /** The kinematic flight step (AirTraffic, every fixed step while it is ours). */
  private step(h: Hopper, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    if (dt <= 0) return;
    const L = h.lake;
    h.t += dt;
    const water = L.level + h.rest;
    let turn = 0;
    let onWater = false;
    // terrain floor ahead (2 Hz) while flying
    h.floorT -= dt;
    if (h.floorT <= 0) {
      h.floorT = 0.5;
      h.floor = Math.max(this.ground(h.x, h.z), this.ground(h.x + Math.sin(h.hdg) * 500, h.z + Math.cos(h.hdg) * 500));
    }
    const u = (h.x - h.tx) * h.dx + (h.z - h.tz) * h.dz; // along the landing line from the threshold
    const lat = -(h.x - h.tx) * h.dz + (h.z - h.tz) * h.dx;
    switch (h.phase) {
      case 'arrive': {
        // a race-track circuit by vector field: out on a parallel leg 900 m to the side until 2.8 km out, then an
        // intercept onto the extended centre line
        if (!h.out && u > -1500) h.out = true;
        if (h.out && u < -2800) h.out = false;
        if (h.out) turn = this.follow(h, -h.dx, -h.dz, h.side * 900 - lat, 0.16, dt);
        else turn = this.follow(h, h.dx, h.dz, -lat, 0.16, dt);
        h.v += Math.max(-1.2 * dt, Math.min(1.2 * dt, VAPP + 8 - h.v));
        const want = Math.max(L.level + 25 + -u * GLIDE, h.floor + 90);
        this.climbTo(h, Math.min(want, Math.max(L.level, h.floor) + 320), 5, dt);
        if (!h.out && u > -2200 && Math.abs(lat) < 90 && Math.abs(wrap(h.hdg - Math.atan2(h.dx, h.dz))) < 0.3) {
          h.phase = 'final';
          h.t = 0;
          this.lights(p, true);
        }
        break;
      }
      case 'final': {
        turn = this.follow(h, h.dx, h.dz, -lat, 0.12, dt, 300);
        h.v += Math.max(-1 * dt, Math.min(1 * dt, VAPP - h.v));
        const tdU = L.R * 0.08;
        let vt: number;
        if (u < tdU) {
          // the 4° glide path (feed-forward + correction), aiming 1 m over the water at the touchdown point
          const want = Math.max(water + 1 + (tdU - u) * GLIDE, u < -L.R * 0.2 ? h.floor + 25 : -1e9);
          vt = -h.v * GLIDE + (want - h.y) * 0.8;
        } else vt = -0.8; // the flare: settle onto the water
        vt = Math.max(-6, Math.min(6, vt));
        h.vy += Math.max(-3 * dt, Math.min(3 * dt, vt - h.vy));
        h.y += h.vy * dt;
        if ((Math.abs(lat) > 150 && u > -600) || (u > tdU && h.y > water + 8) || u > L.R * 0.9) this.goAround(h);
        else if (h.y <= water + 0.3) {
          h.phase = 'roll';
          h.t = 0;
          h.y = water;
          h.vy = 0;
          this.stats.landings++;
          this.splash(h, 3.2, 6);
          if (this.camNear(h, 1200)) this.ctx.events.emit('toast', { text: `🛬 ${h.name.split(' · ')[0]} touching down on ${lakeName(L)}`, ms: 1600 });
        }
        break;
      }
      case 'roll': {
        // decelerate to taxi speed by 0.5 R past the centre (hull drag: hard at first, then gentle)
        onWater = true;
        const stopU = L.R * 0.72 + L.R * 0.5;
        const left = Math.max(10, stopU - u);
        const dec = Math.max(1.5, Math.min(6, (h.v * h.v - TAXI * TAXI) / (2 * left)));
        h.v = Math.max(TAXI, h.v - dec * dt);
        turn = this.steer(h, L.x + h.dx * L.R, L.z + h.dz * L.R, 0.05, dt);
        this.spray(h, dt, h.v > 14 ? 1.6 : 0.8);
        if (h.v <= TAXI + 0.01) {
          h.phase = 'taxi';
          h.t = 0;
          this.lights(p, false);
        }
        break;
      }
      case 'taxi': {
        // a slow U-turn to face the take-off direction (back along the landing line)
        onWater = true;
        const back = Math.atan2(-h.dx, -h.dz);
        const e = wrap(back - h.hdg);
        turn = Math.sign(e || 1) * Math.min(0.3, Math.abs(e) * 2);
        h.hdg = wrap(h.hdg + turn * dt);
        h.v = TAXI;
        if (Math.abs(e) < 0.05 || h.t > 14) {
          h.phase = 'dwell';
          h.t = 0;
          h.dwell = 6 + ((h.id * 7) % 9);
        }
        break;
      }
      case 'dwell': {
        onWater = true;
        h.v = Math.max(0, h.v - dt * 1.5) || 0.6;
        // keep off the shore: drift back toward the middle
        const dc = len2(h.x - L.x, h.z - L.z);
        if (dc > L.R * 0.55) turn = this.steer(h, L.x, L.z, 0.15, dt);
        if (h.t > h.dwell) {
          // turn round into the take-off run (away from the near shore: the longest water ahead)
          const toC = Math.atan2(L.x - h.x, L.z - h.z);
          if (dc > L.R * 0.2) {
            const e = wrap(toC - h.hdg);
            if (Math.abs(e) > 0.12) {
              turn = Math.sign(e) * 0.3;
              h.hdg = wrap(h.hdg + turn * dt);
              h.v = TAXI;
              break;
            }
          }
          h.phase = 'takeoff';
          h.t = 0;
          this.lights(p, true);
        }
        break;
      }
      case 'takeoff': {
        const v0 = h.v;
        h.v = Math.min(VCRUISE, h.v + (h.v < VR ? 4 : 1.6) * dt);
        onWater = h.v < VR;
        if (onWater) this.spray(h, dt, h.v > 12 ? 2 : 1);
        else {
          if (v0 < VR) this.splash(h, 2.6, 5); // unstick
          h.vy = Math.min(h.v * CLIMB, h.vy + 3 * dt);
          h.y += h.vy * dt;
        }
        if (h.y > water + 40) {
          h.phase = 'climb';
          h.t = 0;
          this.stats.takeoffs++;
          this.lights(p, false);
          this.nextLake(h);
        }
        break;
      }
      case 'climb': {
        // straight on, climbing out to 300 m over the ground, then round onto the next lake's circuit
        h.v += Math.max(-1.5 * dt, Math.min(1.5 * dt, VCRUISE - h.v));
        this.climbTo(h, Math.max(L.level, h.floor) + 300, 4, dt);
        if (h.t > 15) {
          h.phase = 'arrive';
          h.t = 0;
          h.out = u > -1500;
        }
        break;
      }
    }
    if (!onWater) {
      // in the air: pitch with the climb, bank into the turn
      const pt = Math.asin(Math.max(-0.3, Math.min(0.3, h.vy / Math.max(20, h.v)))) + (h.phase === 'final' ? 0.05 : 0);
      h.pitch += (pt - h.pitch) * Math.min(1, dt * 2);
    }
    const bankT = onWater ? 0.03 * Math.sin(h.t * 0.9 + h.id) : -Math.atan(Math.max(-0.6, Math.min(0.6, (turn * h.v) / 9.81)));
    h.bank += (bankT - h.bank) * Math.min(1, dt * (onWater ? 3 : 1.4));
    if (onWater) {
      h.y = water + 0.06 * Math.sin(h.t * 1.7 + h.id);
      const bob = 0.015 * Math.sin(h.t * 1.3 + h.id * 2);
      // planing: nose up on the step at speed, down on the water slow
      h.pitch += ((h.v > 12 ? 0.07 : h.v > 3 ? 0.03 : 0) + bob - h.pitch) * Math.min(1, dt * 2);
    }
    h.x += Math.sin(h.hdg) * Math.cos(h.pitch) * h.v * dt;
    h.z += Math.cos(h.hdg) * Math.cos(h.pitch) * h.v * dt;
    // write the body: rotation + the velocity that lands it exactly on the state at the end of the step
    const o = this.ctx.origin.offset;
    const t = b.translation(_bt);
    const idt = 1 / dt;
    _e.set(-h.pitch, h.hdg, h.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(ZERO_V, true);
    p.vel.set((h.x - o.x - t.x) * idt, (h.y - t.y) * idt, (h.z - o.z - t.z) * idt);
    if (p.vel.lengthSq() > 250000) {
      // teleported far (origin quirks): put it there instead of a 500 m/s streak
      b.setTranslation({ x: h.x - o.x, y: h.y, z: h.z - o.z }, true);
      p.vel.set(Math.sin(h.hdg) * h.v, h.vy, Math.cos(h.hdg) * h.v);
      p.interp.reset(b);
    }
    b.setLinvel(p.vel, true);
    // P07 float gear: on (or just over) the water the breakup leaves the intact body alone (no ditching outcome)
    if (p.tracked) p.tracked.floating = h.y < water + 12;
    p.yaw = h.hdg;
    p.bank = h.bank;
    p.turn = turn;
    p.speed = Math.max(1, h.v);
    p.alt = h.y;
  }

  private climbTo(h: Hopper, want: number, maxVs: number, dt: number): void {
    const vt = Math.max(-maxVs, Math.min(maxVs, (want - h.y) * 0.5));
    h.vy += Math.max(-2 * dt, Math.min(2 * dt, vt - h.vy));
    h.y += h.vy * dt;
  }

  private spray(h: Hopper, dt: number, size: number): void {
    h.sprayT -= dt;
    if (h.sprayT > 0) return;
    h.sprayT = 0.22;
    this.splash(h, size, 2 + h.v * 0.12);
  }

  private goAround(h: Hopper): void {
    h.phase = 'climb';
    h.vy = Math.max(h.vy, 0);
    h.t = 0;
    h.ga++;
    this.stats.goArounds++;
  }

  /** Lake hopping: the next lake big enough within 2.5–12 km (nobody else's), else on the same lake again later. */
  private nextLake(h: Hopper): void {
    const L = h.lake;
    const R = 12000;
    _lakes.length = 0;
    lakesInRect(L.x - R, L.z - R, L.x + R, L.z + R, CONFIG.game.seed, _lakes);
    let best: Lake | null = null;
    let bd = Infinity;
    for (const M of _lakes) {
      if (M === L || M.R < MIN_R) continue;
      const d = len2(M.x - L.x, M.z - L.z);
      if (d < 2500 || d > R) continue;
      if (this.list.some((o) => o !== h && o.lake === M)) continue;
      // prefer what lies ahead
      const ahead = (M.x - h.x) * Math.sin(h.hdg) + (M.z - h.z) * Math.cos(h.hdg);
      const score = d - ahead * 0.5;
      if (score < bd) {
        bd = score;
        best = M;
      }
    }
    h.hops++;
    h.vy = Math.min(h.vy, 4);
    if (best) {
      h.lake = best;
      this.aimLanding(h);
    } else {
      // round the circuit and back onto this lake (the threshold stays)
      this.aimLanding(h);
    }
  }

  private camNear(h: Hopper, r: number): boolean {
    const o = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    return len2(h.x - o.x - c.x, h.z - o.z - c.z) < r;
  }

  /** `seaplanes here`: one on a 1.6 km final to the nearest lake (≤ 15 km). Report text. */
  here(): string {
    const sky = this.ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const cx = cam.x + o.x, cz = cam.z + o.z;
    const R = 15000;
    _lakes.length = 0;
    lakesInRect(cx - R, cz - R, cx + R, cz + R, CONFIG.game.seed, _lakes);
    let best: Lake | null = null;
    let bd = Infinity;
    for (const L of _lakes) {
      if (L.R < MIN_R) continue;
      const d = len2(L.x - cx, L.z - cz);
      if (d < bd) {
        bd = d;
        best = L;
      }
    }
    if (!best) return 'error: no lake ≥ 330 m across within 15 km (try teleport to a lake)';
    if (this.ctx.game.state !== 'driving') this.ctx.game.play();
    const h = this.spawn(best, 'final');
    if (!h) return 'error: the sky refused the plane';
    return `🛩 ${h.name.split(' · ')[0]} on a 1.6 km final to ${lakeName(best)} (#${h.id}, lake centre ${Math.round(best.x)} ${Math.round(best.z)}, ${Math.round(bd)} m from you) · touchdown in ≈ 45 s · teleport ${Math.round(best.x + best.R)} ${Math.round(best.z)} to watch from the shore`;
  }

  /** Report text. */
  info(): string {
    if (!this.list.length) return `no seaplanes on the lakes now (cap ${this.cap()}) · seaplanes here = one on final to the nearest lake`;
    const o = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    return this.list.map((h) => `#${h.id} ${h.name}: ${h.phase} · ${Math.round(len2(h.x - o.x - c.x, h.z - o.z - c.z))} m from you · ${Math.round(h.v * 3.6)} km/h · ${Math.round(h.y - h.lake.level)} m over the water · hops ${h.hops}`).join('\n');
  }

  state(): Record<string, unknown> {
    return { ...this.stats, now: this.list.map((h) => ({ id: h.id, phase: h.phase, lake: lakeName(h.lake), kmh: Math.round(h.v * 3.6), agl: Math.round(h.y - h.lake.level) })) };
  }

  /** Hand every hopper back (removed from the sky). */
  clear(): void {
    const sky = this.ctx.skyTraffic;
    for (const h of this.list) {
      h.done = true;
      if (sky) {
        sky.control(h.id, null);
        sky.remove(h.id);
      }
    }
    this.list.length = 0;
  }

  dispose(): void {
    this.clear();
  }
}
