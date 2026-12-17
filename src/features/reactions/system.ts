import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { REACT } from './config';
import { Threats } from './Threats';
import type { ReactionsApi, ReactionsStats } from './types';

/**
 * C08 · reactions & passengers (feature 'reactions'): the little human beats that sell every crash.
 *  - Threats: every heavy fast mover near the camera + the low fast hero → NpcSystem's dive-away (npcs.addThreat).
 *  - The action-movie save (NpcSystem.trySave → 'heroicSave'): near the camera a 0.6 s slow-mo + a toast.
 */
export class ReactionsSystem implements FeatureSystem, ReactionsApi {
  readonly name = 'reactions';
  readonly stats: ReactionsStats = { bails: 0, ejections: 0, pilotless: 0, passengers: 0, saves: 0, threats: 0 };
  private threats: Threats;
  private offs: (() => void)[] = [];
  private toastT = 0;
  private forcedScream = 0;
  private scream = 0;

  constructor(private ctx: GameContext) {
    this.threats = new Threats(ctx);
  }

  get screamLevel(): number {
    return this.scream;
  }

  init(): void {
    const { ctx } = this;
    this.threats.init();
    this.offs.push(
      ctx.events.on('heroicSave', (e) => this.onSave(e.position)),
    );
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.threats.dispose();
  }

  update(dt: number): void {
    this.threats.update(dt);
    this.stats.threats = this.threats.count;
    this.toastT -= dt;
    if (this.forcedScream > 0) this.forcedScream -= dt;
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
    return 'error: bail-outs are not built yet';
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
