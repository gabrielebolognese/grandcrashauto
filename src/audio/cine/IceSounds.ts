import type { GameContext } from '../../game/contracts';
import type { Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';
import { CINE } from './config';

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

export interface IceSoundStats {
  booms: number;
  pings: number;
  clinks: number;
  plunges: number;
  songs: number;
  dropped: number;
}

/**
 * F11 · thin ice (T6 ask ASK-T6-mxr5q77v, T6-N05 events). While `active` (= CINE.ice.enabled), T6's boomSound /
 * pingSound hand their calls to boom() / ping() here (a T8 hook in thinice/sound.ts); 'thinice.break' /
 * 'thinice.through' come in as events (Audio.ts). T6's ridge / through creaks (Creaks 'ice') and its break crunch stay.
 *  - boom: the real sound of lake ice. On (or near) the sheet the crack arrives THROUGH the ice first (1500 m/s) as a
 *    dispersive chirp: high first, gliding down, longer the farther it travelled (the "pew-oww" whale song racing
 *    under your tyres), echoed lower off the shores; then the air report at d / 343 (crack, pew, boom).
 *  - ping: each crack tip racing on, a tiny pew, ice-borne first when you stand on it.
 *  - sing: after big cracks the lake keeps singing: far quiet chirps around the last crack, fading over seconds.
 *  - through: a splash, a gulp, bubbles glugging up; if it was YOU, the world goes dark and muffled
 *    (CineMix.muffle) and slabs knock overhead.
 * Allocation-free per frame; the sing centre is LOCAL and shifted on 'originShift'.
 */
export class IceSounds {
  private boomTok = 4;
  private pingTok = 4;
  private clinkTok = 2;
  private sing = 0;
  private singT = 0;
  private sx = 0;
  private sy = 0;
  private sz = 0;
  private readonly p: Vec3Like = { x: 0, y: 0, z: 0 };
  private readonly stats: IceSoundStats = { booms: 0, pings: 0, clinks: 0, plunges: 0, songs: 0, dropped: 0 };

  constructor(
    private readonly ctx: GameContext,
    private readonly sfx: Sfx,
    private readonly listener: Listener,
  ) {}

  /** True while F11 voices the ice (T6's boomSound / pingSound hand over then). */
  get active(): boolean {
    return CINE.ice.enabled;
  }

  private dist(pos: Vec3Like): number {
    const L = this.listener.pos;
    const dx = pos.x - L.x, dy = pos.y - L.y, dz = pos.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  private onIce(pos: Vec3Like): boolean {
    return Math.abs(this.listener.pos.y - pos.y) < CINE.ice.boom.onIce;
  }

  /** A crack starts (LOCAL position, k 0.3..1.5 = how big). */
  boom(pos: Vec3Like, k: number): void {
    if (!CINE.ice.enabled || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;
    k = clamp(k || 0.5, 0.2, 1.6);
    const S = CINE.ice.sing;
    this.sing = Math.min(1.5, this.sing + S.gain * k);
    this.sx = pos.x;
    this.sy = pos.y;
    this.sz = pos.z;
    if (this.boomTok < 1) {
      this.stats.dropped++;
      return;
    }
    this.boomTok--;
    if (this.voiceBoom(pos, k, 1)) this.stats.booms++;
  }

  private voiceBoom(pos: Vec3Like, k: number, level: number): boolean {
    const B = CINE.ice.boom;
    const d = this.dist(pos);
    const iceAt = this.onIce(pos) ? d / Math.max(300, B.iceSpeed) : -1;
    const chirp = Math.min(B.maxChirp, 0.35 + d * B.dispersion) * (0.85 + 0.3 * Math.min(1, k));
    try {
      return this.sfx.iceBoom(pos, k, iceAt, d / 343, chirp, B.echoes, B.level * level, B.ref * (0.7 + 0.5 * k), B.maxDist);
    } catch {
      return false;
    }
  }

  /** A crack tip racing on (LOCAL). */
  ping(pos: Vec3Like): void {
    if (!CINE.ice.enabled || this.pingTok < 1) return;
    this.pingTok--;
    const P = CINE.ice.ping;
    const d = this.dist(pos);
    const delay = this.onIce(pos) ? d / Math.max(300, CINE.ice.boom.iceSpeed) : d / 343;
    try {
      if (this.sfx.icePing(pos, delay, P.level, P.ref, P.maxDist)) this.stats.pings++;
    } catch {
      /* audio not ready */
    }
  }

  /** 'thinice.break': floes knock together over the black water. */
  onBreak(e: { position: Vec3Like; floes: number }): void {
    if (!CINE.ice.enabled || this.clinkTok < 1) return;
    this.clinkTok--;
    const C = CINE.ice.clink;
    try {
      if (this.sfx.iceClink(e.position, 3 + Math.min(10, e.floes || 0), 1.4, C.level, C.ref, C.maxDist, this.dist(e.position) / 343)) this.stats.clinks++;
    } catch {
      /* audio not ready */
    }
  }

  /** 'thinice.through': something heavy went in (player = you: the muffled plunge under the sheet). */
  onThrough(e: { position: Vec3Like; player: boolean; mass: number }): void {
    if (!CINE.ice.enabled) return;
    const P = CINE.ice.plunge;
    const k = clamp((e.mass || 1500) / 8000, 0.3, 1.5);
    try {
      if (e.player) {
        this.ctx.audio.cineMix?.muffle(P.muffle, P.cutoff, P.db);
        if (this.sfx.icePlunge(null, k, true, P.level, P.ref, P.maxDist, 0)) this.stats.plunges++;
        // under the sheet the lake's song carries: it keeps singing around you
        this.sing = Math.max(this.sing, 1);
        this.sx = e.position.x;
        this.sy = e.position.y;
        this.sz = e.position.z;
        this.singT = 0.3;
      } else if (this.sfx.icePlunge(e.position, k, false, P.level, P.ref * (0.8 + 0.4 * k), P.maxDist, this.dist(e.position) / 343)) this.stats.plunges++;
    } catch {
      /* audio not ready */
    }
  }

  /** Per frame (real dt); live = the world simulates (driving / title / menu). */
  update(rdt: number, live: boolean): void {
    const B = CINE.ice.boom;
    this.boomTok = Math.min(B.burst, this.boomTok + rdt * B.perSecond);
    const P = CINE.ice.ping;
    this.pingTok = Math.min(P.burst, this.pingTok + rdt * P.perSecond);
    const C = CINE.ice.clink;
    this.clinkTok = Math.min(C.burst, this.clinkTok + rdt * C.perSecond);
    if (this.sing <= 0) return;
    const S = CINE.ice.sing;
    this.sing = Math.max(0, this.sing - rdt * S.decay);
    if (!live || !CINE.ice.enabled || this.sing < S.min) return;
    this.singT -= rdt;
    if (this.singT > 0) return;
    this.singT = rnd(S.every[0], S.every[1]) / Math.min(1.5, 0.5 + this.sing);
    // a far chirp somewhere on the sheet around the last crack
    const a = Math.random() * Math.PI * 2;
    const r = rnd(S.near, S.far);
    const p = this.p;
    p.x = this.sx + Math.cos(a) * r;
    p.y = this.sy;
    p.z = this.sz + Math.sin(a) * r;
    if (this.voiceBoom(p, rnd(0.3, 0.6) * Math.min(1, this.sing), S.level)) this.stats.songs++;
  }

  shift(dx: number, dz: number): void {
    this.sx -= dx;
    this.sz -= dz;
  }

  clear(): void {
    this.sing = 0;
  }

  state(): { active: boolean; sing: number } & IceSoundStats {
    return { active: this.active, sing: Math.round(this.sing * 100) / 100, ...this.stats };
  }

  /** `sound ice boom|ping|plunge|clink|sing|under [DIST]` ahead of the camera (on the camera's height: on the ice). */
  test(kind: string, dist: number): string {
    const L = this.listener.pos;
    const f = this.listener.fwd;
    const fl = Math.sqrt(f.x * f.x + f.z * f.z) || 1;
    const p = this.p;
    p.x = L.x + (f.x / fl) * dist;
    p.y = L.y - 1.5;
    p.z = L.z + (f.z / fl) * dist;
    if (kind === 'ping') {
      for (let i = 0; i < 6; i++) {
        p.x += (f.x / fl) * 8;
        p.z += (f.z / fl) * 8;
        this.pingTok = 1;
        this.ping(p);
      }
      return `🧊 a crack tip racing away ${dist} m ahead`;
    }
    if (kind === 'clink') {
      this.clinkTok = 1;
      this.onBreak({ position: p, floes: 8 });
      return `🧊 floes knocking ${dist} m ahead`;
    }
    if (kind === 'plunge' || kind === 'under') {
      const under = kind === 'under';
      this.onThrough({ position: p, player: under, mass: under ? 1500 : 20000 });
      return under ? '🧊 you went through: muffled, bubbles, slabs knocking overhead' : `🧊 a truck goes through the ice ${dist} m ahead (arrives ${(dist / 343).toFixed(1)} s late)`;
    }
    if (kind === 'sing') {
      this.sing = 1.3;
      this.sx = p.x;
      this.sy = p.y;
      this.sz = p.z;
      this.singT = 0;
      return `🧊 the lake sings around a point ${dist} m ahead`;
    }
    this.boomTok = Math.max(1, this.boomTok);
    this.boom(p, 1.2);
    const B = CINE.ice.boom;
    return `🧊 the ice cracks ${dist} m ahead: through the ice at ${(dist / B.iceSpeed).toFixed(2)} s (a ${Math.min(B.maxChirp, 0.35 + dist * B.dispersion).toFixed(1)} s chirp), through the air at ${(dist / 343).toFixed(1)} s`;
  }
}
