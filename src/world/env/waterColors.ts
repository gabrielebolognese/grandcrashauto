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
