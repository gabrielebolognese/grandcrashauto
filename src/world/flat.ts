import { reportError } from '../core/debugOverlay';
import type { GameContext } from '../game/contracts';

/**
 * G07 flat worlds (T2, src/features/flatworld): while the Terrain is suspended the Earth is hidden (city, terrain,
 * roads, airports, sites) and nothing of it may stand, drive, fly or blow up in the void. T5's streamers poll this
 * (one property read) and hide / clear / pause on the edge; the `worldProfile` event ('flat' | 'earth') says the same.
 * The protocol T2 relies on (keep it through refactors): `World.setSuspended`, `Highways.setSuspended` (+ its early
 * return in update), AirportSystem.update's unload-all block, and the query methods FlatWorld's QueryOverride shadows
 * per instance (world: groundHeightAt, groundHeightNear, surfaceAt, findRespawn, isDeepWater, oceanDistance,
 * isOnHighway, districtAt · highways: roadHeightAt, isOnHighway, inTunnel, restStopAt, findRespawn, isReady).
 */
export function earthHidden(ctx: GameContext): boolean {
  if (ctx.features.flatworld?.active) return true; // (also with ?no=terrain)
  const t = ctx.terrain as unknown as { suspended?: boolean; isSuspended?: boolean } | undefined;
  return !!t && !!(t.suspended ?? t.isSuspended);
}

/**
 * G07: an Earth-bound placement that runs its OWN fade (not G02's teleport, which does this itself) brings Earth back
 * first, at full cover, before it builds or places anything. No-op on Earth.
 */
export function leaveFlatWorld(ctx: GameContext): void {
  if (!earthHidden(ctx)) return;
  try {
    ctx.features.flatworld?.restoreEarth();
  } catch (err) {
    reportError('[world] back to Earth failed', err);
  }
}

/** Suffix for "nothing near you" answers of Earth-bound commands while a flat world is up. */
export function flatHint(ctx: GameContext): string {
  return earthHidden(ctx) ? ' · you are in a flat world: "earth" goes back' : '';
}
