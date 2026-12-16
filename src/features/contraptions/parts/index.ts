import type { KitType } from '../defs';
import type { Kit } from '../Kit';
import { Cannons } from './Cannon';
import { CarWalls } from './CarWall';
import { LoopAssist } from './LoopAssist';
import { Pads } from './Pads';
import { Towers } from './Towers';

/**
 * G08 · Prefab parts (moving / sensing pieces of a prefab). Each module adds a maker to `kit.makers` (and its shared
 * manager to `kit.subs`); a type that needs a part is only registered as a spawnable once its maker exists (PART_TYPES).
 */
export const NEEDS_PART: ReadonlySet<KitType> = new Set<KitType>(['towerrow', 'carwall', 'cannon', 'boostpad', 'trampoline']);

/** Types whose part maker is installed below. */
export const PART_TYPES: ReadonlySet<KitType> = new Set<KitType>(['towerrow', 'carwall', 'cannon', 'boostpad', 'trampoline']);

export function installParts(kit: Kit): void {
  const towers = new Towers(kit);
  kit.subs.push({ init: () => towers.init(), postStep: () => towers.postStep(), update: () => towers.update(), dispose: () => towers.dispose() });
  kit.makers.set('towerrow', (pf) => towers.make(pf));

  const walls = new CarWalls(kit);
  kit.subs.push({ dispose: () => walls.dispose() });
  kit.makers.set('carwall', (pf) => walls.make(pf));

  const cannons = new Cannons(kit);
  kit.subs.push({ dispose: () => cannons.dispose() });
  kit.makers.set('cannon', (pf) => cannons.make(pf));

  const pads = new Pads(kit);
  kit.subs.push({ init: () => pads.init(), fixedUpdate: (dt) => pads.tick(dt), update: (_dt, real) => pads.update(real), dispose: () => pads.dispose() });
  kit.makers.set('boostpad', (pf) => pads.make(pf, 'boost'));
  kit.makers.set('trampoline', (pf) => pads.make(pf, 'tramp'));

  const loop = new LoopAssist(kit);
  kit.makers.set('loop', (pf) => loop.make(pf));
}
