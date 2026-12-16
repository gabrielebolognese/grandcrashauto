import type { GameContext } from '../../game/contracts';
import type { Town } from './TownSystem';

/**
 * S05 · Parked cars of the loaded towns. Slice A: placements only (gen.ts `parked`). TODO(S05-B): instanced cars
 * (traffic material) with sleeping D01-pushable bodies near the player.
 */
export class TownCars {
  constructor(readonly ctx: GameContext) {}

  init(): void {}

  add(_t: Town): void {}

  remove(_t: Town): void {}

  setNear(_t: Town, _on: boolean): void {}

  update(_dt: number): void {}

  onReset(): void {}

  dispose(): void {}
}
