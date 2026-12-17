import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { REACT } from './config';
import { Threats } from './Threats';
import { BailOut } from './BailOut';
import { Passengers } from './Passengers';
import type { Walker } from '../../walk/Walker';
import { Eject } from './Eject';
import { Pilotless } from './Pilotless';
import { isJet } from '../../plane/types';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { ReactionsApi, ReactionsStats } from './types';

/**
 * C08 · reactions & passengers (feature 'reactions'): the little human beats that sell every crash.
 *  - Threats: every heavy fast mover near the camera + the low fast hero → NpcSystem's dive-away (npcs.addThreat).
 *  - The action-movie save (NpcSystem.trySave → 'heroicSave'): near the camera a 0.6 s slow-mo + a toast.
 *  - Bail-outs (BailOut): burning traffic cars ('traffic.carFire', T5 hook) → the driver dives out, runs, films.
 *  - Passengers: torn sky cabins spill C03 ragdolls (Passengers); the player's cabin is src/walk/Cabin.ts.
 *  - Ejections (Eject): hold F / INTERACT 0.5 s in a jet (phone: EJECT chip), AI jets hit near the camera, `react
 *    eject`; the empty jet flies on, then dives into the nearest building / tower / crowd (Pilotless).
 *  - The scream bed: max(cabin level, torn sky cabins, `react scream`) → 'reactions.scream' ~10 Hz → Audio.
 */
export class ReactionsSystem implements FeatureSystem, ReactionsApi {
  readonly name = 'reactions';
  readonly stats: ReactionsStats = { bails: 0, ejections: 0, pilotless: 0, passengers: 0, saves: 0, threats: 0 };
  private threats: Threats;
  private bailOut: BailOut;
  private passengers: Passengers;
  private eject: Eject;
  private pilotless: Pilotless;
  private holdT = 0;
  private touchEject = false;
  private aiT = 0;
  private ejected = new Set<number>();
  private screamT = 0;
  private screamEv = { level: 0, position: new THREE.Vector3() };
  private offs: (() => void)[] = [];
  private toastT = 0;
  private forcedScream = 0;
  private scream = 0;

  constructor(private ctx: GameContext) {
    this.threats = new Threats(ctx);
    this.bailOut = new BailOut(ctx);
    this.passengers = new Passengers(ctx);
    this.eject = new Eject(ctx);
    this.pilotless = new Pilotless(ctx);
  }

  /** Flying a jet in the air (the eject hold / chip). */
  inJet(): boolean {
    const { ctx } = this;
    const P = ctx.planes;
    return ctx.game.mode === 'plane' && P.active && !ctx.walker.active && isJet(P.currentType ?? null) && !P.state.onGround && P.state.altitudeAgl > 12;
  }

  /** The phone chip shows when the jet is hurt (an engine out / burning, a part lost, a split). */
  jetDamaged(): boolean {
    if (!this.inJet()) return false;
    const P = this.ctx.planes;
    const s = P.state;
    if (P.crashed || s.damage.split || s.damage.tailLost || s.damage.drag > 0.02) return true;
    for (const e of s.engines) if (e.status !== 'ok') return true;
    return (P.currentTracked?.brokenJoints.size ?? 0) > 0;
  }

  touchEjectNow(): void {
    this.touchEject = true;
  }

  get screamLevel(): number {
    return this.scream;
  }

  init(): void {
    const { ctx } = this;
    this.threats.init();
    this.eject.init();
    this.offs.push(
      ctx.events.on('heroicSave', (e) => this.onSave(e.position)),
      ctx.events.on('traffic.carFire', (e) => this.bailOut.onFire(e.car, e.seed, e.position)),
      ctx.events.on('explosion', (e) => this.bailOut.onBlast(e.position, e.radius)),
      ctx.events.on('originShift', ({ delta }) => {
        this.bailOut.shift(delta);
        this.passengers.shift(delta);
        this.eject.shift(delta);
        this.pilotless.shift(delta);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.bailOut.clear()),
    );
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.threats.dispose();
    this.bailOut.clear();
    this.passengers.clear();
    this.eject.dispose();
    this.pilotless.release();
  }

  update(dt: number): void {
    this.threats.update(dt);
    this.stats.threats = this.threats.count;
    this.toastT -= dt;
    if (this.forcedScream > 0) this.forcedScream -= dt;
    this.bailOut.update(dt);
    this.passengers.update(dt);
    this.eject.update(dt);
    this.pilotless.update();
    this.stats.ejections = this.eject.ejections;
    this.stats.pilotless = this.pilotless.made;
    // hold F / pad INTERACT 0.5 s in a jet = eject (the phone chip long-press sets touchEject)
    const inp = this.ctx.input;
    if (this.inJet() && (inp.isKeyDown('KeyF') || inp.padDown('INTERACT'))) {
      this.holdT += dt;
      if (this.holdT >= REACT.eject.holdS) {
        this.holdT = -1e9;
        this.ejectPlayer();
      }
    } else if (!inp.isKeyDown('KeyF') && !inp.padDown('INTERACT')) this.holdT = 0;
    if (this.touchEject) {
      this.touchEject = false;
      if (this.inJet()) this.ejectPlayer();
    }
    // AI jets hit near the camera: their pilots punch out
    this.aiT -= dt;
    if (this.aiT <= 0) {
      this.aiT = 0.25;
      this.autoEject();
    }
    this.stats.bails = this.bailOut.bails;
    const cab = (this.ctx.walker as unknown as Walker | undefined)?.cabinPeople;
    this.stats.passengers = this.passengers.thrown + (cab?.ragdolled ?? 0);
    this.updateScream(dt, cab?.screamLevel() ?? 0);
  }

  /** The scream bed: the loudest source wins, sent to Audio ~10 Hz while above 0. */
  private updateScream(dt: number, cabin: number): void {
    const { ctx } = this;
    const ps = this.passengers.spike * 0.85;
    const forced = this.forcedScream > 0 ? 0.6 + 0.4 * Math.abs(Math.sin(this.forcedScream * 1.7)) : 0;
    const k = Math.max(cabin, ps, forced);
    this.scream = k;
    this.screamT -= dt;
    if (k < 0.03 || this.screamT > 0) return;
    this.screamT = 0.1;
    const e = this.screamEv;
    e.level = k;
    if (forced >= k && forced > 0) {
      const cam = ctx.engine.camera;
      cam.getWorldDirection(e.position).multiplyScalar(4).add(cam.position);
    } else if (cabin >= ps && ctx.planes.active) e.position.copy(ctx.planes.state.position);
    else e.position.copy(this.passengers.where);
    ctx.events.emit('reactions.scream', e);
  }

  // ───────────────────────────── the action-movie save ─────────────────────────────
  private onSave(p: THREE.Vector3): void {
    const { ctx } = this;
    this.stats.saves++;
    const cam = ctx.engine.camera.position;
    if (cam.distanceToSquared(p) > REACT.saves.slowMoR * REACT.saves.slowMoR) return;
    ctx.game.slowMo(0.3, 0.6);
    if (this.toastT <= 0) {
      this.toastT = 4;
      ctx.events.emit('toast', { text: '🦸 Action-movie save! One grabbed the other and they dove clear', ms: 2200 });
    }
  }

  // ───────────────────────────── slices B / C (filled below) ─────────────────────────────
  ejectPlayer(): boolean {
    const { ctx } = this;
    if (!this.inJet()) return false;
    const sd = ctx.features.skydive;
    const P = ctx.planes;
    const visual = P.visual;
    if (!sd?.ejectTo || !visual) return false;
    const q = visual.root.quaternion.clone();
    const vel = P.state.velocity.clone();
    const eye = Eject.seatOf(visual, new THREE.Vector3());
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    if (up.y < 0.2) up.set(0, 1, 0);
    // you go up with the seat's whole kick at once (the walker's fall takes over), clear of the jet
    const start = eye.clone().addScaledVector(up, 2.5);
    const launch = vel.clone().multiplyScalar(0.8).addScaledVector(up, REACT.eject.rocketV);
    const yaw = Math.atan2(vel.x, vel.z);
    let skyId = -1;
    const off = ctx.events.on('planes.leftBehind', (e) => (skyId = e.skyId));
    let ok = false;
    try {
      ok = sd.ejectTo(start, launch, yaw);
    } finally {
      off();
    }
    if (!ok) return false;
    const sp = skyId >= 0 ? ctx.skyTraffic?.byId(skyId) ?? null : null;
    this.eject.start(sp?.visual ?? null, sp?.tracked ?? null, eye, vel, q, true);
    if (sp) this.pilotless.take(sp.id);
    ctx.game.slowMo(0.35, 0.9);
    ctx.events.emit('toast', { text: '⏏ EJECT! Space wingsuit · G chute — your jet flies on with nobody in it', ms: 2600 });
    return true;
  }

  ejectSky(id?: number): string {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    let p: SkyPlane | null = null;
    if (id !== undefined) p = sky.byId(id) ?? sky.pin(id);
    else {
      const cam = ctx.engine.camera.position;
      let bd = Infinity;
      for (const q of sky.all()) {
        if (q.gone || q.hit || !isJet(q.type) || this.ejected.has(q.id)) continue;
        const d = q.pos.distanceToSquared(cam);
        if (d < bd) {
          bd = d;
          p = q;
        }
      }
    }
    if (!p) return 'error: no jet in the sky near you (fly viper agl 600 to eject yourself)';
    if (!isJet(p.type)) return `error: flight ${p.id} is a ${p.type}, not a jet`;
    if (this.ejected.has(p.id)) return `error: jet ${p.id}'s pilot is already out`;
    if (!this.eject.ejectSky(p)) return 'error: too many ejections at once';
    this.ejected.add(p.id);
    const pl = !p.hit && this.pilotless.take(p.id);
    const d = Math.round(p.pos.distanceTo(ctx.engine.camera.position));
    return `jet ${p.id} (${p.type}, ${d} m away): canopy off, seat out, chute${pl ? '; the empty jet flies on 10–20 s, then dives into the nearest building or crowd' : ''}`;
  }

  /** AI jets hit within 2.5 km of the camera: their pilots eject (≤ 1 per jet). */
  private autoEject(): void {
    const sky = this.ctx.skyTraffic;
    if (!sky || this.eject.active >= REACT.eject.max) return;
    const cam = this.ctx.engine.camera.position;
    for (const p of sky.all()) {
      if (!p.hit || p.gone || !isJet(p.type) || this.ejected.has(p.id)) continue;
      if (p.hitT > 3 || p.pos.distanceToSquared(cam) > 2500 * 2500) continue;
      this.ejected.add(p.id);
      if (this.ejected.size > 256) this.ejected.clear();
      if (this.eject.ejectSky(p)) {
        // the moment: a beat of slow-mo when it is close
        if (p.pos.distanceToSquared(cam) < 600 * 600) this.ctx.game.slowMo(0.3, 0.8);
        break;
      }
    }
  }

  bail(): string {
    const { ctx } = this;
    const tr = ctx.features.traffic;
    if (!tr?.ignite) return 'error: no road traffic here (cars normal / jam here)';
    const at = ctx.control.handoff().position;
    const car = tr.ignite(at, 150);
    if (car < 0) return 'error: no traffic car within 150 m (try "jam here" first)';
    return 'a traffic car catches fire: its driver bails out in 1–3 s, runs 30–40 m, turns and films it';
  }

  forceScream(seconds: number): void {
    this.forcedScream = seconds;
  }

  status(): Record<string, unknown> {
    const d = this.ctx.npcs as unknown as { debug?: { evasions?: number; saves?: number; threats?: number } };
    return {
      ...this.stats,
      evasions: d.debug?.evasions ?? 0,
      tested: d.debug?.threats ?? 0,
      saves: REACT.saves.on ? 'on' : 'off',
      scream: +this.scream.toFixed(2),
    };
  }
}
