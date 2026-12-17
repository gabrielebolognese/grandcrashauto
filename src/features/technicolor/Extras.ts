import type { GameContext } from '../../game/contracts';
import type { TechnicolorSystem } from './index';

/**
 * T8-N05 · everything around the paint layer: the rainbow mushroom + fallout, paint weapons, powder clouds, the
 * colour festival and powder balloons. Slice 1: the hooks the system calls (filled in by the next slices).
 */
export class Extras {
  constructor(private ctx: GameContext, private sys: TechnicolorSystem) {}

  init(): void {
    void this.ctx;
    void this.sys;
  }

  rainbowMushroom(_x: number, _y: number, _z: number): void {}

  wash(): void {}

  update(_dt: number): void {}

  uiUpdate(_realDt: number): void {}

  state(): Record<string, unknown> {
    return {};
  }

  dispose(): void {}
}
