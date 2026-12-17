import type * as THREE from 'three';
import { registerSkyPreset, type SkyPreset } from '../../world/env/skyOverride';
// F04 registers `impactWinter` (the aftermath sky, shared with E08 / E09) on import
import '../meteors/skies';

/**
 * E09 · W07 sky preset of the falling moon (registered on import: also in God → Time & Weather → Sky). Replace mode:
 * the fragment BECOMES the key light (the one env directional light swings toward it every frame through `aimMoonSky`,
 * shadows sweep away from it), the sky burns orange around it, the wind floor rises toward the impact. Colours sRGB.
 */
export const MOONFALL_SKY: SkyPreset = {
  id: 'moonfall',
  label: '🌕 Moonfall',
  mode: 'replace',
  sunElevation: 7,
  colors: {
    zenith: '#2a1430',
    skyMid: '#7a3236',
    horizon: '#ff8a3c',
    glow: '#ffd29a',
    fog: '#b8603c',
    ground: '#3a1c16',
    sunColor: '#ffb070',
    hemiSky: '#ffa070',
    hemiGround: '#5a2a22',
    cloudLit: '#ffa860',
    cloudShade: '#4a2030',
    waterDeep: '#2a1418',
    waterMid: '#5a2a24',
    waterShallow: '#8a4a34',
  },
  // no sun disk: the white-hot rock is the point the glow sits on
  numbers: { glowStrength: 3.2, sunDisk: 0, exposure: 1.05, stars: 0.15, bloomStrength: 0.7 },
  light: { azimuthDeg: 0, elevationDeg: 40, color: '#ffb070', intensity: 1.5, shadow: 0.9 },
  glowDir: { azimuthDeg: 0, elevationDeg: 40 },
  weatherFloor: { wind: 26, cover: 0.3 },
  fogFarMul: 0.9,
  cloudsMul: 0.8,
};

registerSkyPreset(MOONFALL_SKY);

const R2D = 180 / Math.PI;

/** Point the preset's light + glow along a world direction (unit, camera → fragment). No allocation. */
export function aimMoonSky(dir: THREE.Vector3, windMs: number): void {
  const az = Math.atan2(dir.x, -dir.z) * R2D;
  // an impact beyond your horizon still lights the sky from just above it
  const el = Math.min(84, Math.max(4, Math.asin(Math.max(-1, Math.min(1, dir.y))) * R2D));
  const L = MOONFALL_SKY.light!;
  L.azimuthDeg = az;
  L.elevationDeg = el;
  const G = MOONFALL_SKY.glowDir!;
  G.azimuthDeg = az;
  G.elevationDeg = Math.max(2, el * 0.85);
  MOONFALL_SKY.weatherFloor!.wind = windMs;
}
