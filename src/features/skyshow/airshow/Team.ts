import type { GameContext } from '../../../game/contracts';

/** Y14 · air show teams (slice 2). */
export class AirShows {
  constructor(private ctx: GameContext) {}
  init(): void {}
  fixedUpdate(_dt: number): void {}
  update(_dt: number): void {}
  uiUpdate(_realDt: number): void {}
  resetAll(): void {}
  dispose(): void {}
  state(): unknown {
    return { teams: 0, ctx: !!this.ctx };
  }
}
