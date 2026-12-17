import * as THREE from 'three';
import { BOWL, CARI, DOMINO, dominoLayout, UFO_EGG, type EggKind } from './gen';
import { Painter } from './paint';
import { COL, dummyPieces, paintBall, paintCarDetails, paintDuck, paintLane, paintLighthouse, paintPin, paintPlinth, paintPyramidSection, paintSaucerHalf, paintSkullLo, pinSpots, PYR_SECTIONS } from './models';

/**
 * O03 · Far silhouettes (egg frame, ≤ ~800 triangles each, vertex colours, one Mesh per egg): what you see from
 * 3.5–13 km before the near model streams in. Shared per kind.
 */
export function farGeometry(kind: EggKind): THREE.BufferGeometry {
  const p = new Painter();
  switch (kind) {
    case 'duck':
      paintDuck(p, true);
      break;
    case 'skull':
      paintSkullLo(p);
      break;
    case 'bowling': {
      paintLane(p, true);
      for (const [x, z] of pinSpots()) paintPin(p, x, z, true);
      p.at(new THREE.Matrix4().makeTranslation(0, 26, BOWL.rampZ1 + 20), (q) => paintBall(q, true));
      break;
    }
    case 'pyramid':
      for (let s = 0; s < PYR_SECTIONS; s++) paintPyramidSection(p, null, s, true);
      break;
    case 'ufo': {
      const m = new THREE.Matrix4().makeRotationZ(UFO_EGG.tilt).setPosition(0, 5 - UFO_EGG.craterD + UFO_EGG.sink, 0);
      p.at(m, (q) => {
        paintSaucerHalf(q, null, -1, true);
        paintSaucerHalf(q, null, 1, true);
      });
      break;
    }
    case 'dummy': {
      paintPlinth(p, true);
      for (const piece of dummyPieces(true)) piece.paint(p, p);
      break;
    }
    case 'domino': {
      // every 6th domino as a block (the spiral reads from afar)
      const L = dominoLayout(DOMINO.count);
      for (let i = 0; i < DOMINO.count; i += 6) p.box(L[i * 3], 3 + DOMINO.h / 2, L[i * 3 + 1], DOMINO.w / 2, DOMINO.h / 2, DOMINO.t, COL.ivory, L[i * 3 + 2]);
      break;
    }
    case 'car': {
      for (const s of [-1, 1]) {
        p.at(new THREE.Matrix4().makeTranslation(s * CARI.lightX, 12, CARI.lightZ), (q) => paintLighthouse(q, null, true));
      }
      paintCarDetails(p, null, true);
      break;
    }
  }
  return p.build() ?? new THREE.BufferGeometry();
}
