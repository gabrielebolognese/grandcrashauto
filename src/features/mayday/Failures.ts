import * as THREE from 'three';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { PlaneSystem } from '../../plane/PlaneSystem';
import type { PlaneFailures, PlaneVisual } from '../../plane/types';
import { MCFG } from './config';
import type { FailureKind, FailurePreset } from './types';

const ALL: FailureKind[] = ['engines', 'hydraulics', 'fuel', 'tail'];

/** random = two different failures; anything else = itself. */
export function resolvePreset(p: FailurePreset): FailureKind[] {
  if (p !== 'random') return [p];
  const a = ALL[Math.floor(Math.random() * ALL.length)];
  let b = a;
  while (b === a) b = ALL[Math.floor(Math.random() * ALL.length)];
  return [a, b];
}

export const FAILURE_LABEL: Record<FailureKind, string> = {
  engines: 'ENG FIRE', hydraulics: 'HYD FAIL', fuel: 'FUEL OUT', tail: 'TAIL TORN',
};

export const FAILURE_WORDS: Record<string, FailurePreset> = {
  engines: 'engines', engine: 'engines', fire: 'engines', hydraulics: 'hydraulics', hyd: 'hydraulics', hydraulic: 'hydraulics',
  fuel: 'fuel', tail: 'tail', random: 'random',
};

const _v = new THREE.Vector3();

/**
 * T7-N05 · failures on the player's flight: writes `PlaneSystem.failures` (authority, lag, rudder, slip, thrust, gear
 * free fall, spoilers) and sets the plane up (engine fires through explodeEngine(i, failure), the fin torn away with its
 * torn caps + smoke, the gear locked up). The fuel-out spool-down runs in update().
 */
export class Failures {
  kinds: FailureKind[] = [];
  readonly f: PlaneFailures = { ctl: 1, lag: 0, yaw: 1, slip: 0, thrust: 1, gearFreeFall: false, gearS: 8, drag: 0 };
  private fuelT = -1;
  private tailTrail: TrailHandle | null = null;

  constructor(private ctx: GameContext) {}

  apply(ps: PlaneSystem, kinds: FailureKind[]): void {
    const f = this.f;
    f.ctl = 1;
    f.lag = 0;
    f.yaw = 1;
    f.slip = 0;
    f.thrust = 1;
    f.gearFreeFall = false;
    f.gearS = MCFG.gearFreeS;
    f.drag = 0;
    this.kinds = kinds.slice();
    this.fuelT = -1;
    this.stopTrail();
    ps.failures = f;
    ps.gearLock = 0; // no auto gear: belly landing unless G drops it
    const visual = ps.currentTracked?.visual ?? null;
    for (const k of kinds) {
      if (k === 'engines') {
        const n = visual?.engines.length ?? 2;
        for (let i = 1; i <= n; i++) ps.explodeEngine(i, true);
      } else if (k === 'hydraulics') {
        f.ctl = MCFG.hydCtl;
        f.lag = MCFG.hydLag;
        f.gearFreeFall = true;
      } else if (k === 'fuel') this.fuelT = 0;
      else if (k === 'tail') {
        f.yaw = 0;
        f.slip = MCFG.tailSlipDeg * THREE.MathUtils.DEG2RAD;
        if (visual) this.tearFin(visual);
      }
    }
  }

  /** The fin is gone (hidden + torn caps), smoke pours from the stump. Not a breakup tail loss (no explosion timer). */
  private tearFin(visual: PlaneVisual): void {
    const fin = visual.partByName.fin;
    if (!fin) return;
    for (const j of visual.joints) if (j.a === 'fin' || j.b === 'fin') visual.showBreak(j.id);
    fin.object.visible = false;
    const host = visual.partByName.fuselageRear ?? visual.partByName.tailCone ?? null;
    fin.object.getWorldPosition(_v);
    this.ctx.fx.debrisBurst?.({ position: _v.clone(), velocity: new THREE.Vector3(0, 2, -20), count: 14, size: 1.2, kind: 'panel' });
    if (host && this.ctx.fx.attachTrail) {
      const off = host.object.worldToLocal(_v.clone());
      this.tailTrail = this.ctx.fx.attachTrail(host.object, off, { fire: 0.15, smoke: 0.9, size: Math.max(1.2, visual.dims.span * 0.04) });
    }
  }

  /** Every frame while the mayday flies: fuel starvation spools the engines down over fuelSpoolS. */
  update(dt: number): void {
    if (this.fuelT >= 0) {
      this.fuelT += dt;
      this.f.thrust = Math.max(0, 1 - this.fuelT / Math.max(1, MCFG.fuelSpoolS));
    }
  }

  get fuelLeft(): number {
    return this.f.thrust;
  }

  stopTrail(): void {
    this.tailTrail?.stop();
    this.tailTrail = null;
  }

  labels(): string[] {
    return this.kinds.map((k) => FAILURE_LABEL[k]);
  }
}
