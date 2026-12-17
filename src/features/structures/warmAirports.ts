/**
 * ASK-T1-mxr2b6m4 · the 9 km airport cells around a rect, placed one per step (see warmRegion.ts). Own module: lattice.ts
 * imports it, and warmRegion.ts imports the pad features' gens, which import lattice.ts (a cycle would hit its TDZ).
 */
import type { GameContext } from '../../game/contracts';
import { CELL as AP_CELL, airportCellKnown, airportSiteAtCell } from '../airports/gen';

/**
 * ASK-T1-mxrih38l: the airport placement worker, installed by a feature that has the GameContext
 * (`ctx.airports.prefetchCells`): true = every listed cell is placed, false = requested (call again later), null = no
 * worker (place on the main thread). ONE cold cell placed here was a 30–120 ms step (clearOfHighways builds the cold
 * highway lattice around it): the neonforest.scan / structures hitches of T1's Z09-s teleport timing.
 */
export const AIRPORT_PREFETCH: { fn: ((cells: readonly number[]) => boolean | null) | null } = { fn: null };

/**
 * Bumped each time a warm job yields only to wait for the worker: a slice loop that sees it change ends its slice
 * (instead of spinning through its time budget re-asking). Read with `warmWaitTick()`.
 */
const WAIT = { n: 0 };
export function warmWaitTick(): number {
  return WAIT.n;
}

/** A worker that doesn't answer a cell within this (ms) → that cell is placed on the main thread (the old path). */
const WORKER_WAIT_MS = 15000;

/**
 * Airport cells only (structure placement: `settle` lists airport sites around every candidate): the cold cells go to
 * the placement worker (the job yields while it works), else each is placed in its own step.
 */
export function* warmAirportsJob(minX: number, minZ: number, maxX: number, maxZ: number): Generator<void, void, void> {
  // ± 1 cell: the pad hook / insideAirportPad look at the neighbours
  const i0 = Math.floor(minX / AP_CELL) - 1, i1 = Math.floor(maxX / AP_CELL) + 1;
  const j0 = Math.floor(minZ / AP_CELL) - 1, j1 = Math.floor(maxZ / AP_CELL) + 1;
  let cold: number[] | null = null;
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) if (!airportCellKnown(i, j)) (cold ??= []).push(i, j);
  if (!cold) return;
  const pf = AIRPORT_PREFETCH.fn;
  if (pf) {
    const t0 = performance.now();
    for (;;) {
      let r: boolean | null;
      try {
        r = pf(cold);
      } catch {
        r = null;
      }
      if (r !== false) break; // all placed (true) or no worker (null: the main-thread loop below)
      if (performance.now() - t0 > WORKER_WAIT_MS) break;
      WAIT.n++;
      yield;
    }
  }
  for (let k = 0; k + 1 < cold.length; k += 2) {
    const i = cold[k], j = cold[k + 1];
    if (airportCellKnown(i, j)) continue;
    yield; // a fresh slice for the placement
    try {
      airportSiteAtCell(i, j);
    } catch {
      /* the real query reports it */
    }
    yield;
  }
}

/** Route `warmAirportsJob`'s cold cells through `ctx.airports` (the placement worker). Idempotent. */
export function installAirportPrefetch(ctx: GameContext): void {
  AIRPORT_PREFETCH.fn = (cells) => {
    const a = ctx.airports;
    return a ? a.prefetchCells(cells) : null;
  };
}
