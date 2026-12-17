import * as THREE from 'three';
import { registry } from '../../game/registry';
import { skySurface } from '../../missiles/ground';
import { HCFG } from './config';
import { CATS, DECK_Y, FLAK, HELI_SPOTS, JET_SPOTS, LAND, deckHalfW } from './model';
import type { Halcyon } from './Halcyon';
import type { CatapultPose } from '../../plane/PlaneSystem';
import type { PlaneTypeId } from '../../plane/types';

/**
 * T7-N02 · what stands on a Halcyon's deck: eight parked jets, two helicopters on the aft pads, the deck crew and the
 * six flak heads. Everything is deck-local while it stands; past `slideDeg` of deck tilt it slides down the slope
 * (gravity in the deck frame, sliding friction) and over the edge it becomes a ballistic world object that tumbles to
 * the ground and blows up there (jets), splashes, or just lands (crew). Drawn by the system's instanced meshes.
 */

export const ST_PARKED = 0;
export const ST_SLIDE = 1;
export const ST_FALL = 2;
export const ST_GONE = 3;
/** Launched / boarded (the deck spot is empty). */
export const ST_TAKEN = 4;

export interface DeckItem {
  st: number;
  x: number;
  z: number;
  yaw: number;
  vx: number;
  vz: number;
  /** Home spot (restock). */
  hx: number;
  hz: number;
  hyaw: number;
  readonly wp: THREE.Vector3;
  readonly wv: THREE.Vector3;
  readonly wq: THREE.Quaternion;
  readonly wav: THREE.Vector3;
  t: number;
}

export interface FlakHead {
  yaw: number;
  pitch: number;
  cool: number;
}

const _g = new THREE.Vector3();
const _qi = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _bt = { x: 0, y: 0, z: 0 };
const _br = { x: 0, y: 0, z: 0, w: 1 };

function item(x: number, z: number, yaw: number): DeckItem {
  return { st: ST_PARKED, x, z, yaw, vx: 0, vz: 0, hx: x, hz: z, hyaw: yaw, wp: new THREE.Vector3(), wv: new THREE.Vector3(), wq: new THREE.Quaternion(), wav: new THREE.Vector3(), t: 0 };
}

export class Deck {
  readonly jets: DeckItem[] = JET_SPOTS.map(([x, z, y]) => item(x, z, y));
  readonly helis: DeckItem[] = HELI_SPOTS.map(([x, z, y]) => item(x, z, y));
  readonly crew: DeckItem[] = [];
  readonly flak: FlakHead[] = FLAK.map((f) => ({ yaw: Math.atan2(f.x, 0.001) * 0.5, pitch: 0.2, cool: Math.random() }));
  /** Deck tilt (deg) from the gravity vector in the deck frame. */
  tilt = 0;
  private launchQ: number[] = [];
  private launchT = 0;
  readonly stats = { slid: 0, fell: 0, launched: 0, ragdolls: 0 };

  constructor(readonly ship: Halcyon) {
    const n = ship.ctx.quality.level === 'low' ? Math.ceil(HCFG.crew / 2) : HCFG.crew;
    for (let i = 0; i < n; i++) {
      const j = JET_SPOTS[i % JET_SPOTS.length];
      const a = (i * 2.39996) % (Math.PI * 2);
      const r = i < 8 ? 9 : 5;
      this.crew.push(item(j[0] + Math.sin(a) * r * 0.6 - Math.sign(j[0]) * 6, j[1] + Math.cos(a) * r, a + Math.PI));
    }
  }

  get jetsLeft(): number {
    let n = 0;
    for (const j of this.jets) if (j.st === ST_PARKED) n++;
    return n;
  }

  /** Every jet takes off (staggered 0.7 s) as an AI escort; the helis lift off the aft pads. */
  launchAll(): void {
    for (let i = 0; i < this.jets.length; i++) if (this.jets[i].st === ST_PARKED && !this.launchQ.includes(i)) this.launchQ.push(i);
    this.launchT = 0.2;
    const S = this.ship;
    const types = ['heli.mantis', 'heli.skyline'];
    this.helis.forEach((h, k) => {
      if (h.st !== ST_PARKED) return;
      h.st = ST_TAKEN;
      const def = registry.spawnable(types[k % types.length]);
      if (!def) return;
      S.toWorld(_p.set(h.x, DECK_Y + 10, h.z), _p);
      try {
        def.spawn({ position: _p.clone(), yaw: S.heading, velocity: S.vel.clone(), how: 'sky' }, S.ctx);
      } catch {
        /* the heli feature is off */
      }
    });
  }

  /** Scramble one jet (hostile): returns the deck slot or -1. */
  scramble(): number {
    for (let i = 0; i < this.jets.length; i++) {
      if (this.jets[i].st !== ST_PARKED) continue;
      if (this.ship.sys.fighters.launch(this.ship, i, 'hostile')) {
        this.jets[i].st = ST_TAKEN;
        this.stats.launched++;
        return i;
      }
      return -1;
    }
    return -1;
  }

  restock(): void {
    for (const L of [this.jets, this.helis, this.crew]) {
      for (const it of L) {
        it.st = ST_PARKED;
        it.x = it.hx;
        it.z = it.hz;
        it.yaw = it.hyaw;
        it.vx = it.vz = 0;
      }
    }
    this.launchQ.length = 0;
  }

  update(dt: number): void {
    const S = this.ship;
    // gravity in the deck frame: its in-plane part is the slope
    _qi.copy(S.root.quaternion).invert();
    _g.set(0, -9.81, 0).applyQuaternion(_qi);
    const slope = Math.sqrt(_g.x * _g.x + _g.z * _g.z);
    this.tilt = (Math.asin(Math.min(1, slope / 9.81)) * 180) / Math.PI;
    const slide = this.tilt > HCFG.slideDeg;
    // staggered launches (abandon)
    if (this.launchQ.length) {
      this.launchT -= dt;
      if (this.launchT <= 0) {
        this.launchT = 0.7;
        const i = this.launchQ.shift()!;
        const j = this.jets[i];
        if (j.st === ST_PARKED && S.sys.fighters.launch(S, i, 'escort')) {
          j.st = ST_TAKEN;
          this.stats.launched++;
        }
      }
    }
    for (const j of this.jets) this.step(j, dt, slide, 0.06, false);
    for (const c of this.crew) this.step(c, dt, this.tilt > HCFG.slideDeg * 0.7, 0.12, true);
  }

  private step(it: DeckItem, dt: number, slide: boolean, mu: number, person: boolean): void {
    const S = this.ship;
    if (it.st === ST_PARKED) {
      if (person) {
        it.t += dt;
        it.yaw += Math.sin(it.t * 0.4 + it.hx) * dt * 0.3;
      }
      if (!slide || S.split) return;
      it.st = ST_SLIDE;
      it.vx = it.vz = 0;
      this.stats.slid++;
    }
    if (it.st === ST_SLIDE) {
      if (S.split) {
        it.st = ST_GONE;
        return;
      }
      // down the slope (people try to run up it: they lose past ~12°)
      let ax = _g.x * 0.85, az = _g.z * 0.85;
      if (person) {
        const s = Math.max(0.01, Math.sqrt(_g.x * _g.x + _g.z * _g.z));
        const run = Math.max(0, 3.2 - this.tilt * 0.12);
        ax -= (_g.x / s) * run;
        az -= (_g.z / s) * run;
        it.t += dt * 6;
      }
      it.vx += ax * dt;
      it.vz += az * dt;
      const v = Math.sqrt(it.vx * it.vx + it.vz * it.vz);
      if (v > 0.01) {
        const f = Math.min(v, mu * 9.81 * dt) / v;
        it.vx -= it.vx * f;
        it.vz -= it.vz * f;
      }
      it.x += it.vx * dt;
      it.z += it.vz * dt;
      if (!person) it.yaw += (it.vx * 0.004 - it.vz * 0.002) * dt * 10;
      if (Math.abs(it.x) > deckHalfW(it.z) + 1 || it.z < -213 || it.z > 217) this.overboard(it, person);
      return;
    }
    if (it.st === ST_FALL) {
      it.wv.y -= 9.81 * dt;
      it.wv.multiplyScalar(1 - 0.015 * dt);
      it.wp.addScaledVector(it.wv, dt);
      const a = it.wav.length();
      if (a > 1e-4) {
        _q.setFromAxisAngle(_v.copy(it.wav).divideScalar(a), a * dt);
        it.wq.premultiply(_q);
      }
      it.t -= dt;
      if (it.t > 0) return;
      it.t = 0.1;
      const gy = skySurface(S.ctx, it.wp.x, it.wp.z);
      if (it.wp.y < gy + 1.5) this.land(it, person, gy);
    }
  }

  /** Over the edge: a world object with the ship's point velocity + its slide, tumbling. */
  private overboard(it: DeckItem, person: boolean): void {
    const S = this.ship;
    it.st = ST_FALL;
    S.toWorld(_p.set(it.x, DECK_Y + (person ? 0 : 1.6), it.z), it.wp);
    _v.set(it.vx, 0, it.vz).applyQuaternion(S.root.quaternion);
    it.wv.copy(S.vel).add(_v);
    _e.set(0, it.yaw, 0);
    it.wq.copy(S.root.quaternion).multiply(_q.setFromEuler(_e));
    it.wav.set((Math.random() - 0.5) * 2, (Math.random() - 0.5), (Math.random() - 0.5) * 2).multiplyScalar(person ? 3 : 0.9);
    it.t = 0.1;
    this.stats.fell++;
    // N02-b: a crew member near the camera goes over as a C03 ragdoll (arms flailing all the way down)
    if (person && this.ragdoll(it, it.wv, 0)) return;
    if (!person && S.sys.camNear(it.wp, 1500)) S.ctx.events.emit('toast', { text: '✈ A jet slides off the Halcyon’s deck…', ms: 1400 });
  }

  /**
   * N02-b · C03: deck crew member `it` (ST_PARKED / ST_SLIDE / ST_FALL) becomes a ragdoll with velocity `vel` (LOCAL
   * m/s) + `kick` m/s up; only within 1.5 km of the camera (the instanced figure goes on otherwise). true = launched.
   */
  ragdoll(it: DeckItem, vel: THREE.Vector3, kick: number): boolean {
    const S = this.ship;
    const R = S.ctx.ragdolls;
    if (!R || it.st === ST_GONE || it.st === ST_TAKEN) return false;
    if (it.st === ST_FALL) _p.copy(it.wp);
    else S.toWorld(_p.set(it.x, DECK_Y + 0.05, it.z), _p);
    if (!S.sys.camNear(_p, 1500)) return false;
    _e.setFromQuaternion(it.st === ST_FALL ? it.wq : S.root.quaternion, 'YXZ');
    const id = R.launch({
      look: 'crew', seed: (S.id * 97 + this.crew.indexOf(it) * 13) | 0,
      from: { x: _p.x, y: _p.y, z: _p.z, yaw: _e.y + (it.st === ST_FALL ? 0 : it.yaw), clip: it.st === ST_SLIDE ? 'run' : undefined, t: it.t % 1 },
      velocity: { x: vel.x, y: vel.y + kick, z: vel.z },
      spin: { x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 4 },
      owner: { kind: 'none', lieTime: Infinity },
      source: 'fall',
      conscious: true,
    });
    if (id < 0) return false;
    it.st = ST_GONE;
    this.stats.ragdolls++;
    return true;
  }

  /**
   * A blast at LOCAL `at` (a pod catching fire, the impact): crew within `r` m are thrown, harder the closer
   * (`dv` m/s at the centre, away from it, + the ship's velocity).
   */
  blastCrew(at: THREE.Vector3, r: number, dv: number): number {
    const S = this.ship;
    let n = 0;
    for (const c of this.crew) {
      if (c.st !== ST_PARKED && c.st !== ST_SLIDE) continue;
      S.toWorld(_p.set(c.x, DECK_Y + 1, c.z), _p);
      _v.subVectors(_p, at);
      const d = _v.length();
      if (d > r) continue;
      const k = dv * (1 - d / r) + 3;
      _v.multiplyScalar(k / Math.max(1, d));
      _v.y = Math.abs(_v.y) + k * 0.6;
      _v.add(S.vel);
      if (this.ragdoll(c, _v, 2)) n++;
    }
    return n;
  }

  private land(it: DeckItem, person: boolean, gy: number): void {
    const S = this.ship;
    const { ctx } = S;
    it.st = ST_GONE;
    it.wp.y = gy + 1;
    let water = false;
    try {
      const w = ctx.terrain?.waterAt?.(it.wp.x, it.wp.z);
      water = w !== null && w !== undefined && w >= gy - 0.2;
    } catch {
      water = false;
    }
    if (person) {
      ctx.fx.dust(it.wp, 0.6);
      return;
    }
    if (water) ctx.fx.splash?.({ position: it.wp, velocity: it.wv, size: 10 });
    ctx.fx.blast?.({ position: it.wp, velocity: it.wv, tier: 'medium', radius: 16, fireball: 11, source: 'halcyon.jet', sourceRef: S });
  }

  /** Flak heads track `target` (LOCAL) or scan; returns nothing (System fires the bursts). */
  aimFlak(target: THREE.Vector3 | null, dt: number): void {
    const S = this.ship;
    _qi.copy(S.root.quaternion).invert();
    for (let i = 0; i < this.flak.length; i++) {
      const f = this.flak[i];
      let yawT: number, pitchT: number;
      if (target) {
        S.toWorld(FLAK[i], _p);
        _v.copy(target).sub(_p).applyQuaternion(_qi);
        yawT = Math.atan2(_v.x, _v.z);
        pitchT = Math.atan2(_v.y, Math.sqrt(_v.x * _v.x + _v.z * _v.z));
      } else {
        yawT = Math.sin(S.age * 0.15 + i * 1.7) * 1.2 + (FLAK[i].x > 0 ? 1.3 : -1.3);
        pitchT = 0.25 + 0.15 * Math.sin(S.age * 0.2 + i);
      }
      let dy = yawT - f.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      f.yaw += THREE.MathUtils.clamp(dy, -1.2 * dt, 1.2 * dt);
      f.pitch += THREE.MathUtils.clamp(THREE.MathUtils.clamp(pitchT, -0.1, 1.3) - f.pitch, -0.8 * dt, 0.8 * dt);
    }
  }

  /** World muzzle of flak head i (LOCAL coords) and its aim direction. */
  flakMuzzle(i: number, pos: THREE.Vector3, dir: THREE.Vector3): void {
    const S = this.ship;
    const f = this.flak[i];
    _e.set(-f.pitch, f.yaw, 0);
    dir.set(0, 0, 1).applyEuler(_e).applyQuaternion(S.root.quaternion);
    S.toWorld(_p.copy(FLAK[i]).setY(DECK_Y + 2.6), pos).addScaledVector(dir, 6);
  }

  dispose(): void {
    this.launchQ.length = 0;
  }
}

// ─────────────────────────────── the player on the deck ───────────────────────────────

interface Ride {
  ship: Halcyon;
  phase: 'trap' | 'stop' | 'taxi' | 'hook' | 'stroke';
  x: number;
  z: number;
  yaw: number;
  /** Deck-relative velocity (deck frame). */
  vx: number;
  vz: number;
  rest: number;
  t: number;
  cat: number;
  x0: number;
  z0: number;
  yaw0: number;
  go: boolean;
  /** The throttle was back under 90 % once since the stop (a full throttle then launches). */
  armed: boolean;
}

/**
 * The player's plane and a Halcyon deck: the trap (any touchdown on the deck within trapSink / trapRel is caught by
 * the wire: PlaneSystem.rideFrom, a 28 m/s² pull-out), the stop (the ship heaves to while you're aboard), the taxi to
 * the nearest bow catapult and the stroke (catA to catV over the deck) — through PlaneSystem.launchFrom when you start
 * from a parked jet (F on foot next to one / `halcyon launch`).
 */
export class DeckPilot {
  ride: Ride | null = null;
  private readonly follow: (dt: number, out: CatapultPose) => boolean;
  stats = { traps: 0, launches: 0, lastTrap: '' };

  constructor(private sysShips: () => readonly Halcyon[]) {
    this.follow = (dt, out) => this.step(dt, out);
  }

  /** Per frame: look for a plane touching down on a deck. */
  check(ctx: Halcyon['ctx']): void {
    if (this.ride) {
      if (this.ride.ship.split || this.ride.ship.dead) this.ride = null;
      return;
    }
    const P = ctx.planes as unknown as { active: boolean; crashed: boolean; onCatapult?: boolean; rideFrom?: (f: (dt: number, out: CatapultPose) => boolean) => boolean; state: { position: THREE.Vector3; velocity?: THREE.Vector3; type: PlaneTypeId } };
    if (ctx.game.mode !== 'plane' || !P.active || P.crashed || P.onCatapult || !P.rideFrom) return;
    const pos = P.state.position;
    for (const S of this.sysShips()) {
      if (S.split || !S.real || S.falling) continue;
      const rest = this.restOf(ctx, P.state.type);
      if (!S.onDeck(pos, rest + 2.5, _p)) continue;
      if (_p.x < LAND.x0 - 12 || _p.x > LAND.x1 + 12) continue;
      const pv = P.state.velocity;
      if (!pv) continue;
      _qi.copy(S.root.quaternion).invert();
      _v.copy(pv).sub(S.vel).applyQuaternion(_qi);
      if (-_v.y > HCFG.trapSink || _v.length() > HCFG.trapRel) continue;
      const R: Ride = { ship: S, phase: 'trap', x: _p.x, z: _p.z, yaw: Math.atan2(_v.x, Math.max(0.1, _v.z)), vx: _v.x, vz: _v.z, rest, t: 0, cat: -1, x0: 0, z0: 0, yaw0: 0, go: false, armed: false };
      if (!P.rideFrom(this.follow)) return;
      this.ride = R;
      S.heaveTo = true;
      this.stats.traps++;
      this.stats.lastTrap = `${Math.round(_v.length())} m/s relative, sink ${(-_v.y).toFixed(1)}`;
      ctx.game.holdTimeScale('halcyon.trap', 0.45);
      setTimeout(() => ctx.game.holdTimeScale('halcyon.trap', null), 900);
      ctx.events.emit('toast', { text: '🪝 TRAPPED on the Halcyon · the wire has you · full throttle = catapult · F = walk the deck', ms: 3200 });
      S.sys.sound.trap(pos);
      return;
    }
  }

  private readonly rests = new Map<string, number>();

  /** Wheels-to-centre height of the plane you fly (measured once per type from its visual). */
  private restOf(ctx: Halcyon['ctx'], type?: PlaneTypeId | null): number {
    const t = type ?? (ctx.planes.state as unknown as { type: PlaneTypeId | null }).type ?? 'viper';
    const k = this.rests.get(t);
    if (k !== undefined) return k;
    const vis = (ctx.planes as unknown as { visual?: { root: THREE.Object3D } | null }).visual;
    if (!vis) return 2;
    vis.root.updateMatrixWorld();
    const bb = new THREE.Box3().setFromObject(vis.root);
    const h = Math.max(1.2, Math.min(6, vis.root.position.y - bb.min.y + 0.1));
    this.rests.set(t, h);
    return h;
  }

  /** Start in a parked jet of deck slot `slot` (taxi → catapult). False if the planes system is busy. */
  launchFrom(ctx: Halcyon['ctx'], S: Halcyon, slot: number, type: PlaneTypeId): boolean {
    const P = ctx.planes as unknown as { launchFrom?: (t: PlaneTypeId, f: (dt: number, out: CatapultPose) => boolean) => boolean };
    if (!P.launchFrom) return false;
    const j = S.deck.jets[slot];
    const R: Ride = { ship: S, phase: 'taxi', x: j.x, z: j.z, yaw: j.yaw, vx: 0, vz: 0, rest: 1.9, t: 0, cat: -1, x0: j.x, z0: j.z, yaw0: j.yaw, go: false, armed: true };
    this.pickCat(R);
    this.ride = R;
    if (!P.launchFrom(type, this.follow)) {
      this.ride = null;
      return false;
    }
    j.st = ST_TAKEN;
    S.heaveTo = false;
    R.rest = this.restOf(ctx);
    ctx.events.emit('toast', { text: '🛫 Taxiing to the Halcyon’s bow catapult… full throttle = LAUNCH', ms: 2600 });
    return true;
  }

  /** `halcyon land`: the plane you fly stands on the deck at (x, z), stopped (the ship heaves to). */
  forceStop(ctx: Halcyon['ctx'], S: Halcyon, x: number, z: number): boolean {
    const P = ctx.planes as unknown as { rideFrom?: (f: (dt: number, out: CatapultPose) => boolean) => boolean };
    if (!P.rideFrom) return false;
    if (this.ride) this.cancel();
    const R: Ride = { ship: S, phase: 'stop', x, z, yaw: 0, vx: 0, vz: 0, rest: this.restOf(ctx), t: 0, cat: -1, x0: x, z0: z, yaw0: 0, go: false, armed: false };
    if (!P.rideFrom(this.follow)) return false;
    this.ride = R;
    S.heaveTo = true;
    return true;
  }

  /** `catapult` / full throttle: fire the shuttle (taxis first if needed). */
  go(): boolean {
    const R = this.ride;
    if (!R) return false;
    R.go = true;
    if (R.phase === 'stop') this.toTaxi(R);
    return true;
  }

  private pickCat(R: Ride): void {
    let best = 0, bd = Infinity;
    CATS.forEach((c, i) => {
      const d = (c[0] - R.x) ** 2 + (c[1] - R.z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    R.cat = best;
  }

  private toTaxi(R: Ride): void {
    R.phase = 'taxi';
    R.t = 0;
    R.x0 = R.x;
    R.z0 = R.z;
    R.yaw0 = R.yaw;
    this.pickCat(R);
  }

  /** The plane's pose on the deck this fixed step (PlaneSystem calls it); false = let go. */
  private step(dt: number, out: CatapultPose): boolean {
    const R = this.ride;
    if (!R) return false;
    const S = R.ship;
    const body = S.body;
    if (!body || S.split) {
      out.vel.copy(S.vel);
      this.ride = null;
      return false;
    }
    R.t += dt;
    const ctx = S.ctx;
    const thr = (ctx.planes as unknown as { throttleCmd?: number }).throttleCmd ?? 0;
    let lift = false;
    if (R.phase === 'trap') {
      const v = Math.sqrt(R.vx * R.vx + R.vz * R.vz);
      const dv = Math.min(v, 28 * dt);
      if (v > 0.01) {
        R.vx -= (R.vx / v) * dv;
        R.vz -= (R.vz / v) * dv;
      }
      R.x += R.vx * dt;
      R.z += R.vz * dt;
      R.x = THREE.MathUtils.clamp(R.x, -deckHalfW(R.z) + 8, deckHalfW(R.z) - 8);
      R.z = THREE.MathUtils.clamp(R.z, -200, 200);
      if (v - dv < 0.3) {
        R.phase = 'stop';
        R.t = 0;
      }
    } else if (R.phase === 'stop') {
      if (thr < 0.9) R.armed = true;
      if ((thr > 0.97 && R.armed && R.t > 1.5) || R.go) this.toTaxi(R);
    } else if (R.phase === 'taxi') {
      const c = CATS[R.cat];
      const k = Math.min(1, R.t / 3);
      const e = k * k * (3 - 2 * k);
      R.x = R.x0 + (c[0] - R.x0) * e;
      R.z = R.z0 + (c[1] - R.z0) * e;
      let dy = 0 - R.yaw0;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      R.yaw = R.yaw0 + dy * e;
      if (k >= 1) {
        R.phase = 'hook';
        R.t = 0;
        S.sys.sound.hook(S.toWorld(_p.set(c[0], DECK_Y, c[1]), _p));
      }
    } else if (R.phase === 'hook') {
      if (R.go || thr > 0.97 || R.t > 6) {
        R.phase = 'stroke';
        R.t = 0;
        R.vz = 0;
        S.toWorld(_p.set(CATS[R.cat][0], DECK_Y + 1, R.z), _p);
        ctx.fx.steam?.(_p, 9);
        S.sys.sound.stroke(_p);
      }
    } else {
      R.vz += HCFG.catA * dt;
      R.z += R.vz * dt;
      if (R.vz >= HCFG.catV || R.z >= CATS[R.cat][2]) lift = true;
    }
    // pose on the deck (body pose of this step)
    const t = body.translation(_bt);
    const r = body.rotation(_br);
    _q.set(r.x, r.y, r.z, r.w);
    out.pos.set(R.x, DECK_Y + R.rest, R.z).applyQuaternion(_q).add(_v.set(t.x, t.y, t.z));
    out.yaw = S.heading + R.yaw;
    out.pitch = S.pitch;
    out.vel.copy(S.vel);
    if (lift) {
      _v.set(Math.sin(R.yaw) * R.vz, 2.5, Math.cos(R.yaw) * R.vz).applyQuaternion(_q);
      out.vel.add(_v);
      out.pitch = S.pitch + 0.08;
      this.ride = null;
      S.heaveTo = false;
      this.stats.launches++;
      ctx.events.emit('toast', { text: '🚀 Off the Halcyon’s bow!', ms: 1400 });
      ctx.events.emit('vibrate', { pattern: [60, 30, 90] });
      return false;
    }
    return true;
  }

  /** The player left the plane / the ride ended elsewhere. */
  cancel(): void {
    const R = this.ride;
    if (R) R.ship.heaveTo = false;
    this.ride = null;
  }
}

