/**
 * T6-N05 · Thin Ice: tiny dependency-free hook the player car reads (no imports: safe from src/vehicle).
 * `gripAt(x, y, z, mass)` = the tyre grip multiplier on ice at a LOCAL contact point (0 = not on ice).
 *
 * Several features provide grip (thin ice, the arctic biome, wet mall floors), and some of them chain by wrapping
 * whatever `gripAt` held ("prev") and re-wrapping every frame when they are not the head: two such wrappers end up
 * calling each other forever (stack overflow in every wheel ray). So `gripAt` is a registry behind a setter: setting a
 * function ADDS it as a provider (once), reading it returns ONE combined function (first provider with grip > 0 wins).
 * The combined function is re-entrancy guarded: a provider calling its saved "prev" (= the combined function) gets 0
 * instead of recursing. Setting null clears every provider; setting the combined function back is a no-op.
 */
type GripFn = (x: number, y: number, z: number, mass: number) => number;

const providers: GripFn[] = [];
let busy = false;
const combined: GripFn = (x, y, z, mass) => {
  if (busy) return 0;
  busy = true;
  try {
    for (let i = 0; i < providers.length; i++) {
      const g = providers[i](x, y, z, mass);
      if (g > 0) return g;
    }
    return 0;
  } finally {
    busy = false;
  }
};

export const ICE_HOOK = {
  get gripAt(): null | GripFn {
    return providers.length ? combined : null;
  },
  set gripAt(fn: null | GripFn) {
    if (fn === null) {
      providers.length = 0;
      return;
    }
    if (fn === combined || providers.includes(fn)) return;
    providers.push(fn);
  },
};
