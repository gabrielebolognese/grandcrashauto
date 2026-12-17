/**
 * T5-N07 · dry shelters under water (no imports: safe to import from any module). A Sea Tube's bores are dry air
 * 20–45 m under the sea: the water physics (T3 WaterSystem) and the underwater look (T7-N04 abyss Underwater) ask
 * `SHELTER.fn` with a LOCAL point and treat it as out of the water when it answers > 0.
 *  - 0 = not sheltered (the sea applies)
 *  - 1 = inside a dry bore (no water, no underwater look)
 *  - 2 = inside the glass gallery (dry, but the sea is right outside: the underwater look may stay on, softened)
 * The seatube feature installs it while a tube is built near you; a flooded stretch answers 0 (the sea is in).
 */
export const SHELTER: { fn: ((x: number, y: number, z: number) => number) | null } = { fn: null };
