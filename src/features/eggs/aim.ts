import { BOWL, CARI, DOMINO, DUCK_ISLET, dominoLayout, SKULL, UFO_EGG, type EggKind } from './gen';
import type { EggSite } from '../../terrain/gen/islands';

/**
 * O03 · Aim points and arrival poses per kind (egg frame), pure: the target / aim providers and the places use them
 * without the egg being loaded.
 */

/** Aim point (x', y, z'): `fly … target <egg>` dives at it, lock-ons and the director look at it. */
export function eggAim(kind: EggKind): [number, number, number] {
  switch (kind) {
    case 'duck':
      return [0, 60, 0];
    case 'skull':
      // the left eye as you face it (−x'), at the face: the dive goes straight down the tunnel
      return [-SKULL.eyeX, SKULL.eyeY + 20 * Math.tan(SKULL.slope), SKULL.eyeZ + 20];
    case 'bowling':
      return [0, 25, BOWL.pinZ + 40];
    case 'pyramid':
      return [0, 140, 0];
    case 'ufo':
      return [0, 5 - UFO_EGG.craterD + UFO_EGG.sink + 30, 0];
    case 'dummy':
      return [0, 24 + 128, 0];
    case 'domino': {
      const L = dominoLayout(DOMINO.count);
      return [L[0], 12, L[1]];
    }
    case 'car':
      return [0, 12 + 30 + 20, CARI.roofZ];
  }
}

/** Arrival on the ground (x', z', facing x', facing z'). */
export function eggArrival(kind: EggKind): [number, number, number, number] {
  switch (kind) {
    case 'duck':
      return [0, DUCK_ISLET.z + 30, 0, 1];
    case 'skull':
      return [0, 330, 0, -1];
    case 'bowling':
      return [0, BOWL.startZ, 0, 1];
    case 'pyramid':
      return [0, 340, 0, -1];
    case 'ufo':
      return [0, 280, 0, -1];
    case 'dummy':
      return [0, 190, 0, -1];
    case 'domino': {
      const L = dominoLayout(DOMINO.count);
      const r = Math.sqrt(L[0] * L[0] + L[1] * L[1]);
      const k = (r + 38) / r;
      // stand just outside the spiral's outer end, facing the first domino
      return [L[0] * k, L[1] * k, -L[0] / r, -L[1] / r];
    }
    case 'car':
      return [0, 760, 0, -1];
  }
}

/** Egg frame → ABSOLUTE x / z. */
export function eggAbs(E: EggSite, x: number, z: number): { x: number; z: number } {
  return { x: E.ax + E.cy * x + E.sy * z, z: E.az - E.sy * x + E.cy * z };
}

/** Egg frame direction → ABSOLUTE direction. */
export function eggDir(E: EggSite, x: number, z: number): { x: number; z: number } {
  return { x: E.cy * x + E.sy * z, z: -E.sy * x + E.cy * z };
}
