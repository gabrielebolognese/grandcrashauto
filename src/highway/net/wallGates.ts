import { CONFIG } from '../../config';
import { WALL, newPanel, panelAt, panelsInRect } from '../../terrain/gen/walls';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { H, checkSeed, onSeedChange } from './terrainSample';
import { registerSpurSource, type SpurGate, type SpurSource } from './spurs';

/**
 * ASK-T4 (B19) · Roads through the great-wall GATES (PURE, worker-safe, ABSOLUTE).
 *
 * Every seeded gate of a standing B19 wall panel (T4's lattice `src/terrain/gen/walls.ts`: ~7 % of the 500 m panels,
 * 40 × 60 m openings through 120 m of concrete) becomes TWO spur gates at the same point, the opening's centre on the
 * base line: `g:wall.<f>_<k>_<p>.a` leaving through one face, `.b` through the other (class 'country', a through road).
 * spurs.ts joins each to the nearest junction in front of its face; both run dead straight and flat for
 * `GATE_LIN` m (the tunnel half + a lead-out), so the two access roads meet end to end inside the gate and the nav
 * merges their end nodes (same point): A* routes straight through the wall. Junctions behind the face are refused
 * (`front`), so an access road never doubles back along / through the wall.
 * Panel existence = the live module's own test (src/features/biome-mega/walls.ts `isMega` + `check`): not a breach,
 * B19 dominant (weight share > 0.55) at the PANEL centre. The road height is the panel-centre ground (the live module
 * hangs the gate lintel off the same sample), so the deck sits on the gate floor.
 * Registered in every thread that builds the network (net.ts imports this file). Hash + one biome sample per gate
 * panel (memoized): cheap enough for the main thread's `known` asks.
 */

/** m: straight, flat lead of each access road from the gate centre (half the wall + 70 m out of the face). */
const GATE_LIN = WALL.thick / 2 + 70;
/** Min cosine between the face normal and the direction to the target junction (≈ 66°). */
const GATE_FRONT = 0.4;

const MIX = newBiomeMix();
let megaIdx = -2;
const OK = new Map<string, boolean>();
onSeedChange(() => OK.clear());

function panelLive(key: string, ax: number, az: number, seed: number): boolean {
  let v = OK.get(key);
  if (v === undefined) {
    if (megaIdx === -2) megaIdx = biomeIndexOf('mega');
    if (megaIdx < 0) v = false;
    else {
      const m = sampleBiome(ax, az, seed, MIX);
      v = m.a === megaIdx && m.t < 0.45;
    }
    if (OK.size > 4000) OK.clear();
    OK.set(key, v);
  }
  return v;
}

const P = newPanel();
const TRIPLES: number[] = [];

const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out: SpurGate[]) => {
  if (CONFIG.highway.spur.wallGates === false) return;
  const seed = checkSeed();
  panelsInRect(seed, minX, minZ, maxX, maxZ, TRIPLES);
  for (let i = 0; i < TRIPLES.length; i += 3) {
    panelAt(seed, TRIPLES[i], TRIPLES[i + 1], TRIPLES[i + 2], P);
    if (P.breach || !Number.isFinite(P.gate)) continue;
    const x = P.ax + P.dx * P.gate;
    const z = P.az + P.dz * P.gate;
    if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
    const id = `${P.f}_${P.k}_${P.p}`;
    if (!panelLive(id, P.ax, P.az, seed)) continue;
    const y = H(P.ax, P.az);
    const name = 'Wall Gate';
    out.push({ key: `g:wall.${id}.a`, x, z, y, dirX: -P.nx, dirZ: -P.nz, name, cls: 'country', lin: GATE_LIN, front: GATE_FRONT });
    out.push({ key: `g:wall.${id}.b`, x, z, y, dirX: P.nx, dirZ: P.nz, name, cls: 'country', lin: GATE_LIN, front: GATE_FRONT });
  }
};
registerSpurSource(SOURCE);
