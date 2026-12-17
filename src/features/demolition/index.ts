/**
 * D07 · Controlled demolition (T6): demolition charges on a building's D02 bays / core, a preview that runs D02 / D03's
 * own rules, an armed countdown and the sequence (implosion, topple + domino, kink, fizzle). See docs/part4/D07.md and
 * Demolition.ts. Slot postVehicle after D01 / D02 / D03 (their state and the falling block's transform are this
 * frame's when the charges are drawn).
 */
import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { DEMO_DOC, demoCommand } from './agent';
import { Demolition } from './Demolition';
import './config';

/** ctx.features.demolition (D07). */
export interface IDemolition {
  readonly phase: 'plan' | 'countdown' | 'live';
  readonly total: number;
  /** Run a `demo …` command (words after "demo"). */
  command(args: string[]): string;
  /** Arm every wired building (countdown, then the sequence). */
  arm(): string;
  /** Remove every charge. Returns how many. */
  clearAll(): number;
  json(): Record<string, unknown>;
}

declare module '../../game/features' {
  interface FeatureMap {
    demolition: IDemolition;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** D07: a charge placed, the sequence armed, a charge group detonating, the outcome (IMPLOSION | TOPPLE | KINK | FIZZLE + compass), charges cleared. */
    demolition: { phase: 'placed' | 'armed' | 'detonate' | 'outcome' | 'clear'; lotId: number; outcome?: string; dir?: string; count?: number; position?: THREE.Vector3 };
  }
}

const NAME = 'demolition';
let sys: Demolition | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['D07'],
  slot: 'postVehicle',
  order: 20,
  create: (ctx: GameContext) => {
    gctx = ctx;
    sys = new Demolition(ctx);
    // the system IS the public API (Game sets ctx.features.demolition = the created system)
    const api: IDemolition = sys;
    ctx.features.demolition = api;
    return sys;
  },
});

const notReady = 'error: demolition not ready';

registerAgentCommand('demo', (args, _raw, ctx) => (sys ? demoCommand(ctx, sys, args) : notReady), DEMO_DOC, { feature: NAME, aliases: ['demolition'] });

registerAgentState(NAME, () => sys?.json() ?? null);

registerCodex({
  id: 'D07',
  title: 'Controlled demolition',
  pitch: 'Wire a tower, press the button, watch it drop. Or fall the wrong way.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Hold Z (or [ ]) → Demolition charges · aim at a building: the x-ray shows its bays (cyan) and concrete core (amber) · left mouse / J = snap a charge on the aimed bay (again = remove), Shift or close range at the middle of a face = the core · hold right mouse / I = the preview (IMPLOSION / TOPPLE → E / KINK / FIZZLE + a ghost of the fall), keep holding 0.6 s = ARM: sirens, 5 s, then the charges run up the building 90 ms apart · right mouse during the countdown aborts · the same charges stick on the great wall panels, arcology tiers, bridges, cranes and other structures (an outline, no x-ray; ~4 at the base drop a 2 km wall panel) · charges on one side only = it topples that way onto the next building (DOMINO) · Tab ▸ Weapons ▸ Demolition',
    pad: 'WHEEL → Demolition charges · FIRE = place on the aimed bay · hold ALT = preview, keep holding = arm · ALT in the countdown = abort · GOD ▸ Weapons ▸ Demolition',
    phone: 'WEAPON chip → Demolition charges (it counts them: "12/40") · FIRE = place at the crosshair · hold BOOM = preview, keep holding = arm · ☰ ▸ Weapons ▸ Demolition for presets (implode, topple, chain of 6)',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel', 'weapon.next'],
  tryIt: 'teleport downtown ground; walk; wait 1; demo target nearest; demo preset implode',
});

const toast = (text: string, ms = 2600) => gctx?.events.emit('toast', { text: text.slice(0, 110), ms });
const run = (cmd: string) => {
  if (!sys || !gctx) return;
  const r = gctx.commands.run(cmd);
  toast('🧨 ' + String(r).split('\n').pop());
};

registerGodItem({
  id: 'demolition.implode', tab: 'weapons', section: 'Demolition', label: 'Wire the nearest tower to IMPLODE', icon: '🏢', feature: NAME, kind: 'button',
  onPress: () => run('demo target nearest; demo preset implode'),
  command: 'demo target nearest; demo preset implode',
});
registerGodItem({
  id: 'demolition.topple', tab: 'weapons', section: 'Demolition', label: 'Wire it to TOPPLE east (domino)', icon: '↘️', feature: NAME, kind: 'button',
  onPress: () => run('demo target nearest; demo preset topple e'),
  command: 'demo target nearest; demo preset topple E',
});
registerGodItem({
  id: 'demolition.chain', tab: 'weapons', section: 'Demolition', label: 'Chain: 6 towers, one wave', icon: '🌊', feature: NAME, kind: 'button',
  onPress: () => run('demo chain 6'),
  command: 'demo chain 6',
});
registerGodItem({
  id: 'demolition.wall', tab: 'weapons', section: 'Demolition', label: 'Wire the nearest WALL panel / structure', icon: '🧱', feature: NAME, kind: 'button',
  onPress: () => run('demo struct nearest'),
  command: 'demo struct nearest',
});
registerGodItem({
  id: 'demolition.arcology', tab: 'weapons', section: 'Demolition', label: 'Wire an arcology\'s bottom tier (pancake)', icon: '🏛️', feature: NAME, kind: 'button',
  onPress: () => run('demo struct arcology tier 1'),
  command: 'demo struct arcology tier 1',
});
registerGodItem({
  id: 'demolition.arm', tab: 'weapons', section: 'Demolition', label: 'ARM (5 s countdown)', icon: '🚨', feature: NAME, kind: 'button',
  onPress: () => run('demo arm'),
  command: 'demo arm',
});
registerGodItem({
  id: 'demolition.clear', tab: 'weapons', section: 'Demolition', label: 'Remove every charge', icon: '🧹', feature: NAME, kind: 'button',
  onPress: () => run('demo clear'),
  command: 'demo clear',
});
