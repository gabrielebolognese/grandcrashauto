import { defineFeatureConfig } from '../../game/features';

/**
 * P02 · SHOOT DOWN, cockpit side (CONFIG.features.shootdown, live in ?debug). The intercept autopilot's own numbers
 * (slot, braking, CINE…) are CONFIG.missiles.intercept (src/missiles/Intercept.ts).
 *  - coneDeg: a plane within this angle of the view centre gets the candidate diamond; range: … within this distance (m).
 */
export const SD = defineFeatureConfig('shootdown', { coneDeg: 15, range: 25000 });
