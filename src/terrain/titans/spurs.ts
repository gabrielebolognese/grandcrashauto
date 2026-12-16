import { CONFIG } from '../../config';
import { registerSpurSource, type SpurGate, type SpurSource } from '../../highway/net/spurs';
import { TITAN, titanCell, titanCellKnown, titanLandmarkCell, titanLandmarkCellKnown, titanLayout, titansPossibleInRect } from './gen';
import { landmarkGates, type LandmarkGate } from './landmarks';
import { spiralFoot, titanRoad, titanRoadKnown } from './road';

/**
 * B16-b · The titan forest's R01 spur source (PURE, worker-safe, ABSOLUTE): the road network gets an access spur to
 * the foot of every city titan's spiral road (the ramp's ground end, leaving straight down the root gap away from the
 * trunk), so the forest's roads lead to the trunks and up them.
 *
 * Registered in every thread that builds the network (src/highway/net/net.ts imports this file: T4 hook). Workers
 * (terrain corridor carving) compute the feet on demand (biome test + layout + ~150 terrain probes per city titan,
 * memoized per thread); the main thread's `known` queries only read what its own sliced jobs already computed
 * (the titans system walks the city titans near the focus: src/features/biome-titans/Titans.ts `stepRoads`), so a
 * Highways refresh never probes the terrain. Same pure inputs → the same gates on every thread.
 *
 * Landmarks (src/terrain/titans/landmarks.ts): the fallen titan bridge's two deck ends, the hollow stump's entrance
 * road and the Root Gate's two road ends are spur gates too (keys `g:tl.<key>.<a|b>`), so the network runs into each
 * of them; the live module builds the road pieces between them (the deck on the spine, the road under the arch).
 */

/** The spiral road's foot lies within this distance of the trunk axis (ramp ≤ 2.5 km + the turn and flare). */
const FOOT_REACH = 3300;

const clean = (s: string) => s.replace(/[>,]/g, '_');

const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out, known) => {
  const R = FOOT_REACH;
  if (!titansPossibleInRect(minX - R, minZ - R, maxX + R, maxZ + R)) return;
  const seed = CONFIG.game.seed;
  const C = TITAN.cell;
  const i0 = Math.floor((minX - R) / C), i1 = Math.floor((maxX + R) / C);
  const j0 = Math.floor((minZ - R) / C), j1 = Math.floor((maxZ + R) / C);
  for (let i = i0; i <= i1; i++)
    for (let j = j0; j <= j1; j++) {
      const s = known ? titanCellKnown(i, j, seed) : titanCell(i, j, seed);
      if (!s || !s.city) continue;
      if (s.ax + R < minX || s.ax - R > maxX || s.az + R < minZ || s.az - R > maxZ) continue;
      const road = known ? titanRoadKnown(s) : titanRoad(s, titanLayout(s));
      if (!road) continue;
      const f = spiralFoot(s, road);
      if (!f || f.x < minX || f.x > maxX || f.z < minZ || f.z > maxZ) continue;
      const g: SpurGate = { key: `g:titan.${clean(s.key)}`, x: f.x, z: f.z, y: f.y, dirX: f.dirX, dirZ: f.dirZ, name: `${s.name} Spiral Road` };
      out.push(g);
    }
  // B16-b landmarks: their road ends lie within ~650 m of the centre (the lattice cells are the titans')
  const LR = 700;
  const li0 = Math.floor((minX - LR) / C), li1 = Math.floor((maxX + LR) / C);
  const lj0 = Math.floor((minZ - LR) / C), lj1 = Math.floor((maxZ + LR) / C);
  for (let i = li0; i <= li1; i++)
    for (let j = lj0; j <= lj1; j++) {
      const L = known ? titanLandmarkCellKnown(i, j, seed) : titanLandmarkCell(i, j, seed);
      if (!L) continue;
      for (const e of landmarkGates(L, LG)) {
        if (e.x < minX || e.x > maxX || e.z < minZ || e.z > maxZ) continue;
        out.push({ key: `g:tl.${clean(L.key)}.${e.tag}`, x: e.x, z: e.z, y: e.y, dirX: e.dirX, dirZ: e.dirZ, name: L.name });
      }
    }
};
const LG: LandmarkGate[] = [];
registerSpurSource(SOURCE);
