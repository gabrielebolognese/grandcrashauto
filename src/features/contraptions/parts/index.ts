import type { KitType } from '../defs';
import type { Kit } from '../Kit';

/**
 * G08 · Prefab parts (moving / sensing pieces of a prefab). Each module adds a maker to `kit.makers`; a type that
 * needs a part is only registered as a spawnable once its maker exists (PART_TYPES).
 */
export const NEEDS_PART: ReadonlySet<KitType> = new Set<KitType>(['towerrow', 'carwall', 'cannon', 'boostpad', 'trampoline']);

/** Types whose part maker is installed below. */
export const PART_TYPES: ReadonlySet<KitType> = new Set<KitType>([]);

export function installParts(_kit: Kit): void {
  // slice B / C parts register here
}
