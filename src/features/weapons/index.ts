import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerWeaponCommands } from './agent';
import { registerWeaponCodex } from './codex';
import type { IWeapons } from './types';
import { Weapons } from './Weapons';

export type { IWeapons, WeaponDef, WeaponHost, WeaponTarget, TargetSource, HostKind, FlightStep, LockSpec } from './types';

declare module '../../game/features' {
  interface FeatureMap {
    weapons: IWeapons;
  }
}

/**
 * X01 · Weapon system & wheel: `ctx.weapons` (optional member, see types.ts) + ctx.features.weapons.
 * Slot postCamera (not postVehicle): the aim ray and the crosshair use this frame's camera.
 */
export function createWeapons(ctx: GameContext): Weapons {
  const w = new Weapons(ctx);
  ctx.weapons = w;
  ctx.features.weapons = w;
  registerWeaponCommands(w);
  registerWeaponCodex(w);
  return w;
}

registerFeature({ name: 'weapons', ids: ['X01'], slot: 'postCamera', create: createWeapons });
