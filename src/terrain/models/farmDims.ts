/**
 * B02 · farm model dimensions shared by the builders (main thread), the farmland def (workers: PURE, no three.js)
 * and the live module (collapse segments, the sails' hub).
 */
/** Silo: body height / total height, roof height / total height, stacked body sections, radius = height / RATIO. */
export const SILO_BODY = 0.82;
export const SILO_ROOF = 0.14;
export const SILO_SECTIONS = 3;
export const SILO_RADIUS_RATIO = 8;
/** Smock mill: the cap top at scale 1 (m) and where the sails' hub sits (model space, faces +Z). */
export const WINDMILL_HEIGHT = 19.5;
export const WINDMILL_HUB: [number, number, number] = [0, 17.7, 3.75];
/** Sails span at scale 1 (m). */
export const SAILS_SPAN = 21;
