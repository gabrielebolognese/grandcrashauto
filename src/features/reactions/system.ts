import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { REACT } from './config';
import { Threats } from './Threats';
import { BailOut } from './BailOut';
import { Passengers } from './Passengers';
import type { Walker } from '../../walk/Walker';
import type { ReactionsApi, ReactionsStats } from './types';

/**
 * C08 · reactions & passengers (feature 'reactions'): the little human beats that sell every crash.
 *  - Threats: every heavy fast mover near the camera + the low fast hero → NpcSystem's dive-away (npcs.addThreat).
 *  - The action-movie save (NpcSystem.trySave → 'heroicSave'): near the camera a 0.6 s slow-mo + a toast.
 *  - Bail-outs (BailOut): burning traffic cars ('traffic.carFire', T5 hook) → the driver dives out, runs, films.
 *  - Passengers: torn sky cabins spill C03 ragdolls (Passengers); the player's cabin is src/walk/Cabin.ts.
 *  - The scream bed: max(cabin level, torn sky cabins, `react scream`) → 'reactions.scream' ~10 Hz → Audio.
 */
export class ReactionsSystem implements FeatureSystem, ReactionsApi {
  readonly name = 'reactions';
  readonly stats: ReactionsStats = { bails: 0, ejections: 0, pilotless: 0, passengers: 0, saves: 0, threats: 0 };
  private threats: Threats;
  private bailOut: BailOut;
  private passengers: Passengers;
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
  }

  get screamLevel(): number {
    return this.scream;
  }

  init(): void {
    const { ctx } = this;
    this.threats.init();
    this.offs.push(
      ctx.events.on('heroicSave', (e) => this.onSave(e.position)),
      ctx.events.on('traffic.carFire', (e) => this.bailOut.onFire(e.car, e.seed, e.position)),
      ctx.events.on('explosion', (e) => this.bailOut.onBlast(e.position, e.radius)),
      ctx.events.on('originShift', ({ delta }) => {
        this.bailOut.shift(delta);
        this.passengers.shift(delta);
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
  }

  update(dt: number): void {
    this.threats.update(dt);
    this.stats.threats = this.threats.count;
    this.toastT -= dt;
    if (this.forcedScream > 0) this.forcedScream -= dt;
    this.bailOut.update(dt);
    this.passengers.update(dt);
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
    return false;
  }

  ejectSky(id?: number): string {
    void id;
    return 'error: ejections are not built yet';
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
