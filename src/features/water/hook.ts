/**
 * O01 · tiny dependency-free hook other lanes read (no imports: safe from any module).
 * `carFloat` = the water feature runs the car's water timeline (skip → float 4 s → sink 8 s with bubbles → reset),
 * so the vehicle skips its instant deep-water reset (PlayerVehicle, marked T3 hook). False when the feature is off.
 */
export const WATER_HOOK = { carFloat: false };
