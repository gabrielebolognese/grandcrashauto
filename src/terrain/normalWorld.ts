import * as THREE from 'three';

/**
 * T5 · FR-0011 · `film normalworld on`: the drawn land without its far fantasy silhouettes. Shader only (tiles + horizon
 * ring, src/terrain/material.ts): heights for physics, roads and queries are untouched.
 *  - far islands with a peak (volcanoes, cliffs, easter eggs) sink under the sea: discs LOCAL x / z, radius, amount 0..1;
 *  - land beyond x m from the camera flattens into low green hills (fully at y m).
 * The feature (src/features/normalworld) writes the values every frame while the switch is on; all zero = off.
 */
export const NW_ISLES = 12;

export const NORMAL_WORLD_UNIFORMS = {
  /** x = on (0/1), y / z = the flattening starts / is complete at this camera distance (m), w = height kept as it is (m). */
  uNwCfg: { value: new THREE.Vector4(0, 6500, 11000, 60) },
  uNwIsle: { value: Array.from({ length: NW_ISLES }, () => new THREE.Vector4(0, 0, 1, 0)) },
  /** Colour of the sunk discs (linear, the live ocean palette) and of the far hills. */
  uNwSea: { value: new THREE.Color(0x146c94) },
  uNwLand: { value: new THREE.Color(0x8fa46a) },
};

export const NW_VERT_PARS = /* glsl */ `
uniform vec4 uNwCfg;
uniform vec4 uNwIsle[${NW_ISLES}];
uniform vec3 uNwSea;
uniform vec3 uNwLand;
`;

/** After begin_vertex (the tiles' matrices only translate): moves `transformed.y`, tints vColor, leaves nwK (0..1). */
export const NW_VERT = /* glsl */ `
float nwK = 0.0;
if (uNwCfg.x > 0.5) {
  vec4 nwW = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    nwW = batchingMatrix * nwW;
  #endif
  nwW = modelMatrix * nwW;
  float nwSink = 0.0;
  for (int i = 0; i < ${NW_ISLES}; i++) {
    vec4 q = uNwIsle[i];
    if (q.w > 0.0) nwSink = max(nwSink, q.w * (1.0 - smoothstep(q.z * 0.9, q.z, distance(nwW.xz, q.xy))));
  }
  float nwFar = smoothstep(uNwCfg.y, uNwCfg.z, distance(nwW.xz, cameraPosition.xz));
  float nwY = nwW.y;
  // everything above w m folds into the next 80 m (monotonic: no cracks, no crossings)
  if (nwY > uNwCfg.w) nwY = mix(nwY, uNwCfg.w + 80.0 * (1.0 - exp(-(nwY - uNwCfg.w) / 80.0)), nwFar);
  float nwDry = smoothstep(0.0, 2.0, nwW.y);
  if (nwW.y > -6.0) nwY = mix(nwY, -6.0, nwSink);
  transformed.y += nwY - nwW.y;
  nwK = max(nwSink, nwFar * nwDry);
  #if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
    vColor.rgb = mix(vColor.rgb, uNwLand, nwFar * nwDry * 0.7);
    vColor.rgb = mix(vColor.rgb, uNwSea, nwSink);
  #endif
  #ifndef FLAT_SHADED
    vNormal = normalize(mix(vNormal, (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz, nwK));
  #endif
}
`;
