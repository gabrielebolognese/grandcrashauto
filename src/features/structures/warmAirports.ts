/**
 * ASK-T1-mxr2b6m4 · the 9 km airport cells around a rect, placed one per step (see warmRegion.ts). Own module: lattice.ts
 * imports it, and warmRegion.ts imports the pad features' gens, which import lattice.ts (a cycle would hit its TDZ).
 */
import { CELL as AP_CELL, airportCellKnown, airportSiteAtCell } from '../airports/gen';

/**
 * Airport cells only (structure placement: `settle` lists airport sites around every candidate): each cold cell is
 * placed in its own step (3–15 ms) instead of several inside one candidate's probes.
 */
export function* warmAirportsJob(minX: number, minZ: number, maxX: number, maxZ: number): Generator<void, void, void> {
  // ± 1 cell: the pad hook / insideAirportPad look at the neighbours
  const i0 = Math.floor(minX / AP_CELL) - 1, i1 = Math.floor(maxX / AP_CELL) + 1;
  const j0 = Math.floor(minZ / AP_CELL) - 1, j1 = Math.floor(maxZ / AP_CELL) + 1;
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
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
