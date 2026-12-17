import { CONFIG } from '../../config';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newSeaInfo, seaSigned } from '../../terrain/gen/geo';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { fallLines as pureFallLines, ventPoints as pureVents, volcanoById, volcanoSitesInRect, type VolcanoPhase, type VolcanoSite } from '../../terrain/gen/volcano';

/**
 * B09 · the volcano registry: gen/volcano.ts hash sites whose centre (and summit) lie in pure volcanic land on dry
 * ground become REGISTERED volcanoes (ABSOLUTE records, the shape E01's `B09Like` duck type reads). Crater numbers are
 * measured from the live terrain once (sampleTerrain: modifiers included) and again after a blow-out.
 */

export interface VolcanoRecord {
  id: string;
  name: string;
  ax: number;
  az: number;
  baseY: number;
  coneR: number;
  peakY: number;
  craterR: number;
  rimY: number;
  craterFloorY: number;
  lavaY: number;
  state: VolcanoPhase;
  /** 8 summit sectors (blowApart slides them) */
  sectors: boolean;
  island: false;
  type: 'strato';
  /** the summit is gone (a caldera since blowApart, until a world restore) */
  blown: boolean;
}

interface Entry {
  rec: VolcanoRecord;
  site: VolcanoSite;
  measured: boolean;
  lines: number[][] | null;
}

const MIX = newBiomeMix();
const SEA = newSeaInfo();
const INFO = newInfo();
let volcIdx = -2;

/** Is an ABSOLUTE point pure volcanic land? */
export function volcanicAt(ax: number, az: number, slack = 0.06): boolean {
  if (volcIdx === -2) volcIdx = biomeIndexOf('volcanic');
  if (volcIdx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === volcIdx && m.t + m.u < slack;
}

const ground = (ax: number, az: number): number => sampleTerrain(ax, az, INFO, CONFIG.game.seed);

export class VolcanoRegistry {
  private entries = new Map<string, Entry | null>();
  private seed = CONFIG.game.seed;
  private readonly sites: VolcanoSite[] = [];

  /** The registered record of a site (null = not in pure volcanic land / too close to a sea). Memoized. */
  private entryOf(site: VolcanoSite): Entry | null {
    let e = this.entries.get(site.id);
    if (e !== undefined) return e;
    e = null;
    let ok = volcanicAt(site.ax, site.az) && seaSigned(site.ax, site.az, this.seed, SEA).c > 1800;
    if (ok) {
      // the summit zone must be volcanic all round (no border blend cutting the crater)
      const r = Math.max(1500, site.craterR * 4);
      for (let k = 0; k < 6 && ok; k++) {
        const a = (k / 6) * Math.PI * 2;
        ok = volcanicAt(site.ax + Math.cos(a) * r, site.az + Math.sin(a) * r, 0.12);
      }
    }
    if (ok) {
      e = {
        site,
        measured: false,
        lines: null,
        rec: {
          id: site.id,
          name: site.name,
          ax: site.ax,
          az: site.az,
          baseY: site.baseY,
          coneR: site.coneR,
          peakY: site.peakY,
          craterR: site.craterR,
          rimY: site.rimY,
          craterFloorY: site.craterFloorY,
          lavaY: site.lavaY,
          state: 'dormant',
          sectors: true,
          island: false,
          type: 'strato',
          blown: false,
        },
      };
    }
    this.entries.set(site.id, e);
    return e;
  }

  private check(): void {
    if (CONFIG.game.seed !== this.seed) {
      this.seed = CONFIG.game.seed;
      this.entries.clear();
    }
  }

  /** Registered volcanoes whose centre is within r m of an ABSOLUTE point, nearest first (r capped at 90 km). */
  near(ax: number, az: number, r: number): VolcanoRecord[] {
    this.check();
    const R = Math.min(Math.max(0, r), 90000);
    volcanoSitesInRect(ax - R, az - R, ax + R, az + R, this.seed, this.sites);
    const out: VolcanoRecord[] = [];
    const R2 = R * R;
    for (const s of this.sites) {
      const dx = s.ax - ax;
      const dz = s.az - az;
      const d2 = dx * dx + dz * dz;
      if (d2 > R2) continue;
      const e = this.entryOf(s);
      if (!e) continue;
      if (!e.measured && d2 < 30000 * 30000) this.measure(e);
      out.push(e.rec);
    }
    if (out.length > 1) out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
    return out;
  }

  /** Every record built so far (gca state / cleanup). */
  known(): VolcanoRecord[] {
    const out: VolcanoRecord[] = [];
    for (const e of this.entries.values()) if (e) out.push(e.rec);
    return out;
  }

  get(id: string): VolcanoRecord | null {
    this.check();
    const known = this.entries.get(id);
    if (known !== undefined) return known ? known.rec : null;
    const site = volcanoById(id, this.seed);
    const e = site ? this.entryOf(site) : null;
    return e ? e.rec : null;
  }

  entry(id: string): Entry | null {
    this.get(id);
    return this.entries.get(id) ?? null;
  }

  /** Crater numbers from the live terrain (modifiers included): rim = highest of 8 rim samples, floor = the centre. */
  measure(e: Entry): void {
    const r = e.rec;
    e.measured = true;
    try {
      if (r.blown) {
        // the caldera: floor in the middle, lava on the old pit, rim on the caldera wall
        const floor = ground(r.ax, r.az);
        let lake = -Infinity;
        let rim = -Infinity;
        for (let k = 0; k < 8; k++) {
          const a = (k / 8) * Math.PI * 2;
          lake = Math.max(lake, ground(r.ax + Math.cos(a) * e.site.craterR * 1.25, r.az + Math.sin(a) * e.site.craterR * 1.25));
          rim = Math.max(rim, ground(r.ax + Math.cos(a) * r.craterR * 1.45, r.az + Math.sin(a) * r.craterR * 1.45));
        }
        r.craterFloorY = floor;
        r.lavaY = Math.max(floor + 5, lake + 3);
        r.rimY = Math.max(rim, r.lavaY + 60);
        r.peakY = r.rimY;
        return;
      }
      const floor = ground(r.ax, r.az);
      let rim = -Infinity;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        rim = Math.max(rim, ground(r.ax + Math.cos(a) * r.craterR, r.az + Math.sin(a) * r.craterR));
      }
      if (Number.isFinite(floor) && Number.isFinite(rim) && rim > floor + 40) {
        r.craterFloorY = floor;
        r.lavaY = floor + 5;
        r.rimY = rim;
      }
    } catch {
      /* keep the pure numbers */
    }
  }

  setState(id: string, s: VolcanoPhase): void {
    const r = this.get(id);
    if (!r) return;
    if (r.blown && s !== 'dormant' && s !== 'blown') {
      // a blown volcano can still rumble / erupt from its caldera
      r.state = s;
      return;
    }
    r.state = r.blown && s === 'dormant' ? 'blown' : s;
  }

  /** Crater (the lava lake) + 3 flank vents: flat ABSOLUTE x, y, z triplets. */
  ventPoints(id: string): number[] {
    const e = this.entry(id);
    if (!e) return [];
    const v = pureVents(e.site, this.seed);
    v[1] = e.rec.lavaY;
    return v;
  }

  /** The 8 fall lines (rim → base along the gullies, ABSOLUTE [x, y, z, …]). Memoized. */
  fallLines(id: string): number[][] {
    const e = this.entry(id);
    if (!e) return [];
    if (!e.lines) e.lines = pureFallLines(e.site, this.seed, 50);
    return e.lines;
  }

  /** The summit is gone: the record becomes a caldera (3 × the crater, measured again once the modifier is in). */
  markBlown(id: string): VolcanoRecord | null {
    const e = this.entry(id);
    if (!e) return null;
    const r = e.rec;
    r.blown = true;
    r.state = 'blown';
    r.sectors = false;
    r.craterR = e.site.craterR * 2.1;
    e.lines = null;
    this.measure(e);
    return r;
  }

  /** World restore: every summit stands again. */
  restoreAll(): void {
    for (const e of this.entries.values()) {
      if (!e) continue;
      const r = e.rec;
      const s = e.site;
      r.blown = false;
      r.state = 'dormant';
      r.sectors = true;
      r.craterR = s.craterR;
      r.rimY = s.rimY;
      r.peakY = s.peakY;
      r.craterFloorY = s.craterFloorY;
      r.lavaY = s.lavaY;
      e.measured = false;
      e.lines = null;
    }
  }
}
