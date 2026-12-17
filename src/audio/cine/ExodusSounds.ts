import type { GameContext } from '../../game/contracts';
import type { Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';

/**
 * T8-N06 · Exodus sound (IAudio.cineExodus): the horn chorus of the jam (positioned honks re-triggered near the
 * camera with pitch variety, a far "city of horns" thinned by distance), the car-alarm wave (a few voices riding
 * the wave front, not one per car), the crowd's panic bed, and the air-raid poles (SirenSounds.exodusRaid).
 * Everything LOCAL; distance-delayed by d / 343 through a tiny typed-array queue (no per-honk closures).
 */

const CAP = 32;

export class ExodusSounds {
  private qt = new Float64Array(CAP);
  private qx = new Float32Array(CAP);
  private qy = new Float32Array(CAP);
  private qz = new Float32Array(CAP);
  private qk = new Uint8Array(CAP); // 0 horn · 1 far horn · 2 alarm · 3 chirp
  private qn = 0;
  private p = { x: 0, y: 0, z: 0 };
  private now = 0;
  stats = { horns: 0, alarms: 0, chirps: 0, dropped: 0 };

  constructor(
    private ctx: GameContext,
    private sfx: Sfx,
    private listener: Listener,
    private panicBed: (dist: number, count: number) => void,
  ) {}

  /** A honk from a jam car (LOCAL); far = the distant bed (quieter, longer reach). */
  horn(pos: Vec3Like, far = false): void {
    this.queue(pos, far ? 1 : 0);
  }

  /** A car alarm at the wave front (LOCAL). */
  alarm(pos: Vec3Like): void {
    this.queue(pos, 2);
  }

  /** The chirp of an alarm arming when a car is shoved (LOCAL). */
  chirp(pos: Vec3Like): void {
    this.queue(pos, 3);
  }

  /** The fleeing crowd: `count` people at `dist` m (fed ~2 Hz). */
  crowd(dist: number, count: number): void {
    if (count > 6) this.panicBed(dist, count);
  }

  /** The air-raid poles (LOCAL x y z triples), null = all clear. */
  sirens(points: ArrayLike<number> | null): void {
    this.ctx.audio.cineSirens?.exodusRaid(points);
  }

  /** The emergency alert on your own phone (the three-pulse alert tone). */
  phoneAlert(): void {
    this.ctx.audio.cineSirens?.alert();
  }

  private queue(pos: Vec3Like, kind: number): void {
    if (this.qn >= CAP) {
      this.stats.dropped++;
      return;
    }
    const L = this.listener.pos;
    const dx = pos.x - L.x, dy = pos.y - L.y, dz = pos.z - L.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const i = this.qn++;
    this.qt[i] = this.now + d / 343;
    this.qx[i] = pos.x;
    this.qy[i] = pos.y;
    this.qz[i] = pos.z;
    this.qk[i] = kind;
  }

  update(rdt: number): void {
    this.now += rdt;
    for (let i = this.qn - 1; i >= 0; i--) {
      if (this.qt[i] > this.now) continue;
      const p = this.p;
      p.x = this.qx[i];
      p.y = this.qy[i];
      p.z = this.qz[i];
      const k = this.qk[i];
      // remove (swap with last)
      const j = --this.qn;
      this.qt[i] = this.qt[j];
      this.qx[i] = this.qx[j];
      this.qy[i] = this.qy[j];
      this.qz[i] = this.qz[j];
      this.qk[i] = this.qk[j];
      this.play(k, p);
    }
  }

  private play(k: number, p: Vec3Like): void {
    const s = this.sfx;
    try {
      if (k === 0 || k === 1) {
        const kind = Math.random() < 0.12 ? 3 : Math.random() < 0.5 ? 1 : Math.random() < 0.5 ? 0 : 2;
        const pattern = Math.floor(Math.random() * 4);
        const pitch = 0.88 + Math.random() * 0.26;
        if (k === 0) s.trafficHorn(p, kind, pattern, pitch, 0.55 + Math.random() * 0.3, 14, 900);
        else s.trafficHorn(p, kind, Math.random() < 0.6 ? 3 : pattern, pitch * 0.96, 0.4, 30, 2200);
        this.stats.horns++;
      } else if (k === 2) {
        s.alarm(p, 12, 900);
        this.stats.alarms++;
      } else {
        s.alarm(p, 6, 400);
        this.stats.chirps++;
      }
    } catch {
      /* audio not ready */
    }
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.qn; i++) {
      this.qx[i] -= dx;
      this.qz[i] -= dz;
    }
  }

  clear(): void {
    this.qn = 0;
  }
}
