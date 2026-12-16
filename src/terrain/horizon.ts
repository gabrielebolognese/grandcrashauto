import * as THREE from 'three';
import { CONFIG } from '../config';

/**
 * W04 · Giant-scale horizon: the shared far-distance machinery of every terrain-family material (tiles, the horizon
 * ring, the ocean, giants).
 *  - FAR_SQUASH: any vertex farther than `0.6·far` is pulled radially (along its view ray, so screen positions don't
 *    change) to `s + (L − s)(1 − e^(−(d − s)/k))`, L = 0.86·far (inside the env sky sphere at 0.9·far). Monotonic, so
 *    depth order is kept; camera near/far stay as the rig sets them (≤ 14 km), no log depth. Everything drawn that far
 *    away must use it (terrain, ring, ocean, giants) or the squashed land covers it.
 *  - Aerial perspective (`hazeAmount`): today's near haze (view distance × hazeMul, weather takeover, thin air up
 *    high) PLUS the horizon haze (e-folding = horizon × 0.42 × the camera biome's fog distanceMul, altitude falloff
 *    4 km), tall points (> 1 km) capped at 82 % so giants and peaks always read. Monotonic in distance (no fog rings).
 * The uniform OBJECTS are shared by every material (written once per frame by `updateHorizonUniforms`).
 */
export const HORIZON_UNIFORMS = {
  /** x = squash start, y = squash limit, z = falloff (m) */
  uTSquash: { value: new THREE.Vector3(1e6, 1e6 + 1, 1000) },
  /** x = haze mul, y = terrain view distance incl. altitude boost (m), z = squash enabled (0/1), w = base (ground) view distance */
  uTHaze: { value: new THREE.Vector4(0.62, 2200, 1, 0) },
  /** x = horizon haze e-folding (m), y = max haze of tall points, z = altitude falloff (m), w = horizon on (0/1) */
  uHHaze: { value: new THREE.Vector4(12600, 0.82, 4000, 0) },
};

/** GLSL: `vec4 farSquash(vec4 mvPosition)` → the squashed view-space position (project it yourself). */
export const FAR_SQUASH_PARS = /* glsl */ `
uniform vec3 uTSquash;
vec4 farSquash(vec4 mv) {
  float fsd = length(mv.xyz);
  if (fsd > uTSquash.x) {
    float fsd2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(fsd - uTSquash.x) / uTSquash.z));
    mv.xyz *= fsd2 / fsd;
  }
  return mv;
}
`;

/**
 * GLSL: `float hazeAmount(float d, float camY, float pY, float fogFar)` → 0..1 aerial perspective of a point `d` m
 * away at height pY (camera at camY; fogFar = the env's fog far, short in dense weather). Declares uTHaze + uHHaze.
 */
export const HAZE_AMOUNT_PARS = /* glsl */ `
uniform vec4 uTHaze;
uniform vec4 uHHaze;
float hazeAmount(float d, float camY, float pY, float fogFar) {
  // near air follows the terrain view distance; dense weather fog / cloud whiteout (short env fog) takes over
  float hd = uTHaze.y * uTHaze.x;
  float wf = 1.0 - smoothstep(0.3, 0.75, fogFar / max(uTHaze.w, 1.0));
  hd = mix(hd, max(fogFar * 0.55, 22.0), wf);
  float hz = 1.0 - exp(-pow(d / hd, 1.7));
  // thinner air: less haze along rays that stay high (camera and point altitude)
  float ha = max(0.0, 0.5 * (camY + pY));
  hz *= exp(-ha / 2600.0);
  if (uHHaze.w > 0.5) {
    // W04 horizon air: thin, long (30–90 km), coloured by the env fog (the camera biome's tint)
    float hh = (1.0 - exp(-d / uHHaze.x)) * exp(-ha / uHHaze.z);
    hz = max(hz, hh);
    // tall silhouettes (giants, peaks) always read, except in dense weather fog
    hz = min(hz, mix(1.0, uHHaze.y, smoothstep(300.0, 1000.0, pY) * (1.0 - wf)));
  } else {
    // no horizon ring: the loaded terrain fades out completely at its view distance
    hz = max(hz, smoothstep(uTHaze.y * 0.82, uTHaze.y, d));
  }
  return clamp(hz, 0.0, 1.0);
}
`;

/** Horizon distance (m) for a quality level and the camera height above the ground (W04 spec: × (1 + agl/3000), cap). */
export function horizonDistance(level: string, agl: number): number {
  const H = CONFIG.terrain.horizon;
  if (H.overrideKm > 0) return H.overrideKm * 1000;
  const base = level === 'low' ? H.distance.low : level === 'high' ? H.distance.high : H.distance.medium;
  return Math.min(H.cap, base * (1 + Math.max(0, agl) / H.altitudeRef));
}

/**
 * Once per frame (Terrain): squash + haze uniforms from the camera far plane, the terrain view distance, the horizon
 * distance and the camera biome's fog distance multiplier.
 */
export function updateHorizonUniforms(far: number, viewDistance: number, baseViewDistance: number, horizon: number, biomeFar: number): void {
  const U = HORIZON_UNIFORMS;
  const H = CONFIG.terrain.horizon;
  const on = H.on ? 1 : 0;
  U.uTHaze.value.x = CONFIG.terrain.hazeMul;
  U.uTHaze.value.y = viewDistance;
  U.uTHaze.value.z = 1;
  U.uTHaze.value.w = baseViewDistance;
  const start = far * 0.6;
  const limit = far * 0.86; // inside the env sky sphere (0.9 × far)
  const reach = on ? Math.max(viewDistance, horizon, CONFIG.terrain.ring.outer) : Math.max(viewDistance, CONFIG.terrain.ring.outer);
  U.uTSquash.value.set(start, limit, Math.max(200, (reach - start) / 3.2));
  U.uHHaze.value.set(Math.max(500, horizon * H.hazeEfold * Math.max(0.2, biomeFar)), H.tallMaxHaze, H.altFalloff, on);
}
