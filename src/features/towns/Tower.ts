import type { Town, TownSystem } from './TownSystem';

/**
 * S05 · A town's water tower at runtime. Slice A: drawn by the kit (static). TODO(S05-C): D03 structure (foot, 4 legs,
 * tank), leg shot → topple toward it, tank burst → flood down the main street.
 */
export class TownTower {
  constructor(
    readonly sys: TownSystem,
    readonly town: Town,
  ) {}

  update(_dt: number): void {}

  setPhysics(_on: boolean): void {}

  dispose(): void {}
}
