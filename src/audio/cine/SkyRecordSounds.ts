import type { Held, Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';

const SOUND = 343;
type Loop = { h: Held; f: AudioParam; g: AudioParam; r: AudioParam | null };

/**
 * T8-N09 · Thousand-Way sound (IAudio.cineSkyRecord): the jump ships' drone over the city (held, follows the
 * nearest ship), the freefall wind bed of 400 bodies (held at the formation, louder close in), the whoop out of the
 * doors, the bloom = a ripple of positioned canopy snaps (token bucket: the nearest few dozen, distance-delayed), the
 * camera plane's shutter, flutters of wraps, the rip of a jet through the picture, cheers at the drop zone.
 * Positions LOCAL, re-sent every frame by the feature (no shift needed).
 */
export class SkyRecordSounds {
  private drone: Loop | null = null;
  private wind: Loop | null = null;
  private droneSeen = 0;
  private windSeen = 0;
  private snaps = 8;
  private cheers = 2;
  private clock = 0;
  readonly stats = { snaps: 0, dropped: 0, whoops: 0, shutters: 0, cheers: 0, rips: 0 };

  constructor(
    private readonly sfx: Sfx,
    private readonly listener: Listener,
  ) {}

  private delay(p: Vec3Like): number {
    const L = this.listener.pos;
    const dx = p.x - L.x, dy = p.y - L.y, dz = p.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) / SOUND;
  }

  /** The nearest jump ship this frame (null = none); k 0..1 throttle. */
  ships(p: Vec3Like | null, k: number): void {
    if (!p) return;
    this.droneSeen = this.clock;
    if (!this.drone || this.drone.h.dead) this.drone = this.sfx.skyHeld('drone', p);
    const d = this.drone;
    if (!d) return;
    d.h.pos.set(p.x, p.y, p.z);
    const now = this.sfx.now;
    d.g.setTargetAtTime(0.55 * k, now, 0.3);
    d.f.setTargetAtTime(220 + 160 * k, now, 0.3);
  }

  /** The freefall roar at the formation centre: level 0..1 (the feature scales it by how many fall and how near). */
  windBed(p: Vec3Like | null, level: number): void {
    if (!p || level <= 0.01) return;
    this.windSeen = this.clock;
    if (!this.wind || this.wind.h.dead) this.wind = this.sfx.skyHeld('wind', p);
    const w = this.wind;
    if (!w) return;
    w.h.pos.set(p.x, p.y, p.z);
    const now = this.sfx.now;
    w.g.setTargetAtTime(Math.min(0.6, level * 0.6), now, 0.4);
    w.f.setTargetAtTime(500 + 900 * level, now, 0.4);
  }

  whoop(p: Vec3Like, k = 1): void {
    this.stats.whoops++;
    this.sfx.skyRecordFx('whoop', p, k, this.delay(p));
  }

  /** One canopy opening (bloom ripple): token bucket ~24/s, the far ones are dropped. */
  snap(p: Vec3Like, k = 1): void {
    if (this.snaps < 1) {
      this.stats.dropped++;
      return;
    }
    this.snaps -= 1;
    this.stats.snaps++;
    this.sfx.canopySnap(p, k);
  }

  shutter(p: Vec3Like): void {
    this.stats.shutters++;
    this.sfx.skyRecordFx('shutter', p, 1);
  }

  flutter(p: Vec3Like, k = 1): void {
    this.sfx.skyRecordFx('flutter', p, k, this.delay(p));
  }

  rip(p: Vec3Like, k = 1): void {
    this.stats.rips++;
    this.sfx.skyRecordFx('rip', p, k);
  }

  /** The drop-zone crowd cheering a landing (≤ 2/s). */
  cheer(p: Vec3Like, k = 0.7): void {
    if (this.cheers < 1) return;
    this.cheers -= 1;
    this.stats.cheers++;
    this.sfx.paradeFx('cheer', p, k, this.delay(p));
  }

  /** Real dt (Audio.update). */
  update(rdt: number): void {
    this.clock += rdt;
    this.snaps = Math.min(10, this.snaps + rdt * 24);
    this.cheers = Math.min(3, this.cheers + rdt * 2);
    if (this.drone && this.clock - this.droneSeen > 0.5) {
      this.drone.h.stop(1.2);
      this.drone = null;
    }
    if (this.wind && this.clock - this.windSeen > 0.5) {
      this.wind.h.stop(1.5);
      this.wind = null;
    }
  }

  state(): Record<string, unknown> {
    return { drone: !!this.drone, wind: !!this.wind, ...this.stats };
  }

  dispose(): void {
    this.drone?.h.stop(0.1);
    this.wind?.h.stop(0.1);
    this.drone = this.wind = null;
  }
}
