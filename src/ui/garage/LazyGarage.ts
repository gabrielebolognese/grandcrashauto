import type { GameContext, IGarage } from '../../game/contracts';
import type { CarBuild } from '../../vehicle/CarBuild';
import type { Garage } from './Garage';

type FactoryOrder = { build: CarBuild; defId?: string; color?: string } | null;

/** What other modules call on ctx.garage beyond IGarage (duck-typed there): a new one must be passed on here too. */
type Outside = Pick<Garage, 'openShowroom' | 'openFactoryOrder' | 'showroomPick' | 'drive'>;

/**
 * Z12 · ctx.garage: the garage (studio scene, its shaders, the whole customization UI) is its own chunk. It arrives in
 * idle time after the title, on the first open, or during boot for recordings and `?car=` share links. Everything
 * else in the game talks to this small stand-in; Game.openGarage waits for `ready`.
 */
export class LazyGarage implements IGarage, Outside {
  readonly name = 'garage';
  private real: Garage | null = null;

  constructor(private readonly ctx: GameContext) {}

  async init(): Promise<void> {
    const { ctx } = this;
    const lazy = ctx.lazy;
    if (!lazy) return this.fetch();
    lazy.addChunk('garage', 'garage', () => this.fetch());
    if (lazy.eager || new URLSearchParams(location.search).has('car')) await lazy.load('garage');
  }

  private async fetch(): Promise<void> {
    if (this.real) return;
    const { Garage } = await import('./Garage');
    this.real = this.ctx.perf.run('garage', () => {
      const g = new Garage(this.ctx);
      g.init();
      return g;
    });
  }

  get ready(): boolean {
    return !!this.real;
  }

  get isOpen(): boolean {
    return !!this.real?.isOpen;
  }

  open(): void {
    this.real?.open();
  }

  close(): void {
    this.real?.close();
  }

  update(dt: number): void {
    this.real?.update(dt);
  }

  dispose(): void {
    this.real?.dispose();
  }

  /** S04: opened from a showroom door. */
  openShowroom(o: { name: string; site: number }): void {
    this.with((g) => g.openShowroom(o));
  }

  /** T6-N09: the gigafactory's line order. */
  openFactoryOrder(cb: (o: FactoryOrder) => void): void {
    this.with((g) => g.openFactoryOrder(cb));
  }

  /** S04: `showroom pick …` / `showroom drive` (only while it is open, so it is loaded). */
  showroomPick(...a: Parameters<Garage['showroomPick']>): string {
    return this.real ? this.real.showroomPick(...a) : 'error: the garage is not open';
  }

  drive(): void {
    this.real?.drive();
  }

  private with(fn: (g: Garage) => void): void {
    if (this.real) return fn(this.real);
    void this.ctx.lazy?.load('garage', () => this.real && fn(this.real));
  }
}
