import * as THREE from 'three';

/**
 * O01: the palette's water colours after weather + biome (Environment writes them every frame). Lakes (terrain.lake
 * material) and river strips read them, so every body matches the ocean's turquoise-to-deep palette at any hour.
 */
export const WATER_COLORS = {
  deep: new THREE.Color(0x146c94),
  mid: new THREE.Color(0x2aa3c4),
  shallow: new THREE.Color(0x5cc8d6),
};

// ─────────────────────────────── O01 · liquid-light ripples (ASK-T4 B26) ───────────────────────────────

/**
 * Rings of light racing out across GLOWING water (BiomeDef.water.glow > 0, at night) from splashes, stone skips and
 * blasts: 4 pooled slots, LOCAL (x, z, front radius m, intensity). The river strips, lake polygons and the ocean grid
 * read the same uniform object; the shaders only add it where the water glows. The water feature adds / steps /
 * shifts them (src/features/water).
 */
export const WATER_RIPPLES = { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] };

/** GLSL: `uniform vec4 uGlowRip[4]` + `float glowRipples(vec2 localXZ)` (0 = none; ~1 on a fresh ring). */
export const GLSL_GLOW_RIPPLES = /* glsl */ `
uniform vec4 uGlowRip[4];
float glowRipples(vec2 p) {
  float r = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 q = uGlowRip[i];
    if (q.w <= 0.0) continue;
    float d = length(p - q.xy);
    float x = (d - q.z) / (2.5 + 0.12 * q.z);
    r += q.w * (exp(-x * x) + 0.3 * (1.0 - smoothstep(0.0, q.z + 1.0, d)));
  }
  return r;
}
`;

const RX = [0, 0, 0, 0];
const RZ = [0, 0, 0, 0];
const RT = [0, 0, 0, 0];
const RS = [0, 0, 0, 0];

/** A ring of light at a LOCAL point; strength ~0.5 (a crate) … 1 (a car) … 3 (a blast). Replaces the weakest slot. */
export function addWaterRipple(x: number, z: number, strength: number): void {
  let k = 0;
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const life = 2.6 + 0.8 * RS[i];
    const left = RS[i] > 0 ? RS[i] * (1 - RT[i] / life) : 0;
    if (left < best) {
      best = left;
      k = i;
    }
  }
  RX[k] = x;
  RZ[k] = z;
  RT[k] = 0;
  RS[k] = Math.max(0.05, Math.min(3, strength));
}

/** Age the rings (game seconds) and write the uniform. */
export function stepWaterRipples(dt: number): void {
  const U = WATER_RIPPLES.value;
  for (let i = 0; i < 4; i++) {
    const s = RS[i];
    if (s <= 0) {
      U[i].w = 0;
      continue;
    }
    RT[i] += dt;
    const life = 2.6 + 0.8 * s;
    if (RT[i] >= life) {
      RS[i] = 0;
      U[i].w = 0;
      continue;
    }
    const f = 1 - RT[i] / life;
    U[i].set(RX[i], RZ[i], RT[i] * (13 + 7 * s), s * f * f);
  }
}

/** Floating origin moved the world by −(dx, dz). */
export function shiftWaterRipples(dx: number, dz: number): void {
  for (let i = 0; i < 4; i++) {
    RX[i] -= dx;
    RZ[i] -= dz;
    WATER_RIPPLES.value[i].x -= dx;
    WATER_RIPPLES.value[i].y -= dz;
  }
}

/** Forget every ring (reset / dispose). */
export function clearWaterRipples(): void {
  for (let i = 0; i < 4; i++) {
    RS[i] = 0;
    WATER_RIPPLES.value[i].w = 0;
  }
}
