import type { GameContext } from '../../game/contracts';
import type { Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';
import { len3 } from '../../core/math';
import { CINE } from './config';

const SOUND = 343;
const KINDS = 4;
const LAUNCH = 0, WHISTLE = 1, BOOM = 2, CRACKLE = 3;
const KEYS = ['launch', 'whistle', 'boom', 'crackle'] as const;

/**
 * Y10 · Fireworks sound (IAudio.cineFireworks). The show calls it directly (LOCAL positions); each call is delayed by
 * distance / 343 on the audio clock inside the recipe (no queue), and thinned by a token bucket per kind.
 */
export class FireworkSounds {
  private readonly tokens = new Float32Array(KINDS);
  private readonly played = new Float64Array(KINDS);
  private readonly dropped = new Float64Array(KINDS);

  constructor(
    private readonly ctx: GameContext,
    private readonly sfx: Sfx,
    private readonly listener: Listener,
  ) {
    for (let k = 0; k < KINDS; k++) this.tokens[k] = 2;
  }

  get active(): boolean {
    return CINE.fireworks.enabled;
  }

  private take(k: number): boolean {
    if (!CINE.fireworks.enabled) return false;
    if (this.tokens[k] < 1) {
      this.dropped[k]++;
      return false;
    }
    this.tokens[k] -= 1;
    this.played[k]++;
    return true;
  }

  private delay(p: Vec3Like): number {
    const L = this.listener.pos;
    return len3(p.x - L.x, p.y - L.y, p.z - L.z) / SOUND;
  }

  launch(p: Vec3Like): void {
    if (!this.take(LAUNCH)) return;
    const c = CINE.fireworks.launch;
    this.sfx.fwLaunch(p, c.level, c.ref, c.maxDist, this.delay(p));
  }

  whistle(p: Vec3Like, dur: number): void {
    if (!this.take(WHISTLE)) return;
    const c = CINE.fireworks.whistle;
    this.sfx.fwWhistle(p, dur, c.level, c.ref, c.maxDist, this.delay(p));
  }

  /** sz 0.5..2 (shell calibre); salute = the white flash-bang. */
  boom(p: Vec3Like, sz: number, salute: boolean): void {
    // salutes jump the queue a little: the finale's bangs must be heard
    if (salute && this.tokens[BOOM] < 1) this.tokens[BOOM] += 0.5;
    if (!this.take(BOOM)) return;
    const c = CINE.fireworks.boom;
    this.sfx.fwBoom(p, sz, salute, c.level, c.ref * Math.sqrt(sz), c.maxDist, this.delay(p));
  }

  /** n pops spread over `spread` s, starting `after` s after the burst is heard. */
  crackle(p: Vec3Like, n: number, spread: number, after = 0): void {
    if (!this.take(CRACKLE)) return;
    const c = CINE.fireworks.crackle;
    this.sfx.fwCrackle(p, n, spread, c.level, c.ref, c.maxDist, this.delay(p) + after);
  }

  /** Real dt (Audio.update). */
  update(rdt: number): void {
    const C = CINE.fireworks;
    for (let k = 0; k < KINDS; k++) {
      const b = C[KEYS[k]];
      this.tokens[k] = Math.min(b.burst, this.tokens[k] + b.perSecond * rdt);
    }
  }

  state(): Record<string, number | boolean> {
    return {
      enabled: CINE.fireworks.enabled,
      launches: this.played[LAUNCH], whistles: this.played[WHISTLE], booms: this.played[BOOM], crackles: this.played[CRACKLE],
      dropped: this.dropped[0] + this.dropped[1] + this.dropped[2] + this.dropped[3],
    };
  }
}
