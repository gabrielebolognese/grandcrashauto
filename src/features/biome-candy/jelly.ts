import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CC } from './config';
import type { CandySound } from './sound';

/**
 * B18 · the jelly wobble: after every blast in the sugarlands the squashy things around it (gumdrops, marshmallows,
 * jelly cubes, cupcake cottages, cotton candy) jiggle: a damped sine squash-and-stretch of their instance matrices
 * (W03-b's scatter wobble, ≤ 64 at once through the T4 hook `terrain.scatterWobble`), restored exactly after ~1.5 s.
 * The things inside the blast's own reach break (squash) as usual; the jiggle reaches `wobbleMul` × further. Low quality:
 * only blasts within `lowWobbleRange` of the camera.
 */

const WOBBLY = ['candy.gumdrop', 'candy.marshmallow', 'candy.jelly', 'candy.cupcake', 'candy.cotton', 'candy.lollipop'];

type Wobbler = { scatterWobble?(model: string, center: THREE.Vector3, radius: number, strength: number, max?: number): number };

export class JellyWobble {
  stats = { blasts: 0, wobbled: 0 };

  constructor(
    private ctx: GameContext,
    private sound: CandySound,
  ) {}

  /** A blast (LOCAL centre, damage reach m). Returns how many things started wobbling. */
  onBlast(pos: THREE.Vector3, radius: number): number {
    const T = this.ctx.terrain as unknown as Wobbler | undefined;
    if (!T?.scatterWobble) return 0;
    const cam = this.ctx.engine.camera.position;
    const dc = pos.distanceTo(cam);
    if (this.ctx.quality.level === 'low' && dc > CC.lowWobbleRange) return 0;
    const R = Math.max(12, Math.min(260, radius * CC.wobbleMul));
    let n = 0;
    for (const m of WOBBLY) {
      try {
        n += T.scatterWobble(m, pos, R, 0.3, CC.wobbleMax);
      } catch {
        /* model not loaded */
      }
    }
    this.stats.blasts++;
    this.stats.wobbled += n;
    if (n) this.sound.squeak(dc);
    return n;
  }
}
