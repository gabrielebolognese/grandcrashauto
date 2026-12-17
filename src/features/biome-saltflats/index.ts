/**
 * B11 · Mirror salt flats (ring 2, due east): the live module of the salt flats (def
 * src/terrain/biomes/defs/b11-saltflats.ts, geometry src/terrain/gen/saltflats.ts, the mirror itself =
 * the terrain shader's 'mirror' ground style in src/terrain/material.ts).
 *  - reflect.ts: the planar reflection (clouds, vehicles, fx, towers mirrored under you) while the flats fill the view.
 *  - strip.ts: the Speed Strip (20 km dead straight, 10 lanes, timing gates with flip boards, "STRIP 312 km/h").
 *  - joust.ts: the mirror joust (a fuel tanker / bus / jumbo coming at you down the strip).
 *  - mirage.ts: the noon mirage city floating on the horizon.
 *  - shatter.ts: blasts crack the crust into hexagon plates.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { saltLevelAt } from '../../terrain/gen/saltflats';
import '../../terrain/api';
import { CFG } from './config';

const NAME = 'saltflats';
const _f = new THREE.Vector3();

export class SaltFlats implements FeatureSystem {
  readonly name = NAME;
  /** salt-flat weight within 3 km of the camera (0..1), refreshed twice a second */
  weight = 0;
  /** the live module is awake (the flats are near) */
  near = false;
  private weightT = 0;

  constructor(readonly ctx: GameContext) {}

  init(): void {}

  /** ABSOLUTE focus (player / camera). */
  here(out = _f): THREE.Vector3 {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const o = ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  /** The mirror plane's level under an ABSOLUTE point (m). */
  levelAt(ax: number, az: number): number {
    return saltLevelAt(ax, az, CONFIG.game.seed);
  }

  update(dt: number): void {
    this.weightT -= dt;
    if (this.weightT <= 0) {
      this.weightT = 0.5;
      this.weight = this.ctx.terrain?.biomeWeightNear?.('saltflats', 3000) ?? 0;
      this.near = this.weight > CFG.nearWeight;
    }
  }

  dispose(): void {}
}

let sys: SaltFlats | null = null;
registerFeature({
  name: NAME,
  ids: ['B11'],
  slot: 'fx',
  create: (ctx) => (sys = new SaltFlats(ctx)),
});

declare module '../../game/features' {
  interface FeatureMap {
    saltflats: SaltFlats;
  }
}

// ─────────────────────────────── commands / state / codex ───────────────────────────────

registerAgentCommand(
  'saltflats',
  (_args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the salt flats module is not running';
    const p = S.here();
    const w = ctx.terrain?.biomeWeightNear?.('saltflats', 3000) ?? 0;
    const lv = S.levelAt(p.x, p.z);
    return [
      `🪞 salt-flat weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go saltflats: ring 2, due east)'} · mirror level here ${lv.toFixed(2)} m`,
      'commands: biome go saltflats',
    ].join('\n');
  },
  'saltflats · the B11 status: salt-flat weight around you, the mirror plane level',
  { feature: NAME, aliases: ['mirrorflats'] },
);

registerAgentState(NAME, (ctx) => {
  const S = sys;
  if (!S) return { on: false };
  const p = S.here();
  return {
    near: S.near,
    weight: Math.round((ctx.terrain?.biomeWeightNear?.('saltflats', 3000) ?? 0) * 100) / 100,
    level: Math.round(S.levelAt(p.x, p.z) * 100) / 100,
  };
});

registerCodex({
  id: 'B11',
  title: 'Mirror salt flats',
  pitch: 'Drive on the sky: 20 km of mirror and a ten-lane strip for head-ons. Due east in the uncanny ring the world goes blank and perfect: a white salt plain flat to the centimetre under a film of water that mirrors the whole sky — you drive on clouds, through pink at sunset, inside a sphere of stars at night. Pastel evaporation ponds and white salt piles at the edges, lonely signal towers blinking red.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Mirror salt flats.',
    pad: 'No new buttons: GOD → Teleport → Biomes → Mirror salt flats.',
    phone: 'No new buttons: ☰ GOD → Teleport → Biomes → Mirror salt flats.',
  },
  tryIt: 'time 18:45; weather clear; biome go saltflats',
});
