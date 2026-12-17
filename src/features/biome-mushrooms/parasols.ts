/**
 * ASK-T1-mxrac92h · sliced parasol search for place providers (B12 mushrooms, B12-b capvillage).
 *
 * `giants.ensureAround` / `giants.list` from a place provider ran every giant rule over 9 km on the main thread after
 * each teleport (seconds). Here only the parasol rule's cells are computed, one cell per `yield` (cached routes only,
 * like giantsAround's peek), so a `lazyPlaces` search spreads them over the ctx.tasks budget. Sites the live giants
 * system knows as fallen / falling are dropped (no ensureAround: `near` reads loaded sites only).
 */
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { giantRuleSitesJob, GREC } from '../../terrain/giants/gen';
import type { GiantInfo } from '../../terrain/giants/Giants';
import '../../terrain/api';

/** A parasol record as GiantInfo + its yaw / scale (no `giantSite` lookup needed: that one may hit a cold route). */
export type ParasolInfo = GiantInfo & { yaw: number; scale: number };

/** Parasol giants within `radius` m of the ABSOLUTE point, as GiantInfo (state 'standing'), nearest first. */
export function* parasolsJob(ctx: GameContext, ax: number, az: number, radius: number, out: ParasolInfo[]): Generator<void, void, void> {
  const recs: Float64Array[] = [];
  yield* giantRuleSitesJob((R) => R.model === 'parasol', ax, az, radius, CONFIG.game.seed, recs);
  let down: Set<string> | null = null;
  try {
    const G = ctx.terrain?.giants;
    if (G && ctx.origin) {
      for (const g of G.near(ax - ctx.origin.offset.x, az - ctx.origin.offset.z, radius)) {
        if (g.state !== 'standing') (down ??= new Set()).add(g.id);
      }
    }
  } catch {
    /* best effort */
  }
  for (const r of recs) {
    if (r.length < GREC) continue;
    const id = Math.round(r[0]).toString(36);
    if (down?.has(id)) continue;
    const dx = r[2] - ax;
    const dz = r[4] - az;
    out.push({ id, kind: 'parasol', biome: 'mushrooms', ax: r[2], ay: r[3], az: r[4], height: r[7], distance: Math.sqrt(dx * dx + dz * dz), bearing: 0, state: 'standing', radius: 0, yaw: r[5], scale: r[6] });
  }
  out.sort((a, b) => a.distance - b.distance);
}
