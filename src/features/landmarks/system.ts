import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { defineFeatureConfig, type FeatureSystem } from '../../game/features';
import { GIANT_NAMES, type GiantSiteView } from '../../terrain/giants/Giants';
import { LANDMARK_TYPES } from '../../terrain/sites/landmarkTypes';
import { isLandmarkId, landmarkMetaOf, type LandmarkMeta } from '../../terrain/sites/lattice';
import { sitesInRect, structureType, structureTypes } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { townsInRect, type TownSite } from '../towns/gen';
import { Beacon, RuinSmoke } from './fx';
import { len2 } from '../../core/math';
import './landmarks.css';

/**
 * W05 · Landmarks, main-thread side. The sites themselves are W04 giants (src/terrain/sites → the giants job): this
 * system reads the live ones (`giants.extraSites()`), names them, suppresses the ones a higher tier owns (S01 wonders /
 * S03 farms through the structure lattice, S05 towns: cached lattices only, never a probe), and runs the moments:
 *  - DISCOVERY: the first pass within `discoverM` of a landmark fires the beacon (a 300 m light column for 4 s) and a
 *    name card; `landmarkDiscovered`;
 *  - the RUIN LOG: a landmark that breaks (fell / shatter, by anything) is logged with its name and place: map pin →
 *    a smoking ruin icon with a struck-through name, a smoke column for 10 minutes, a card, `landmarkDestroyed`.
 * The log lives until the world is restored (`damage.restored`), like W04's broken giants.
 */

export interface RuinEntry {
  key: string;
  num: number;
  name: string;
  type: string;
  ax: number;
  ay: number;
  az: number;
  /** Real time (s, system clock) it went down. */
  t: number;
}

export interface LiveLandmark {
  meta: LandmarkMeta;
  view: GiantSiteView;
  /** Horizontal distance from the player (m) and bearing (deg, 0 = north), at the last scan. */
  d: number;
  bearing: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** W05: first pass within 2 km of a landmark (key 'lm-<i>_<j>', name, type id). */
    landmarkDiscovered: { key: string; name: string; type: string };
    /** W05: a landmark broke (felled / shattered): LOCAL base position (a fresh vector). */
    landmarkDestroyed: { key: string; name: string; type: string; position: THREE.Vector3 };
  }
}

export const LM_CFG = defineFeatureConfig('landmarks', {
  /** First pass within this many m of a landmark = discovered. */
  discoverM: 2000,
  /** Beacon column height (m) and seconds. */
  beaconH: 300,
  beaconS: 4,
  /** A ruin smokes this long (s). */
  smokeS: 600,
  /** Card on screen (ms). */
  cardMs: 3200,
  /** Name card on discovery / ruin. */
  card: true,
});

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const compass = (deg: number) => COMPASS[Math.round(deg / 45) % 8];
export const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

class Card {
  private el: HTMLDivElement;
  private kicker: HTMLDivElement;
  private name: HTMLDivElement;
  private sub: HTMLDivElement;
  private tOut = 0;
  private tHide = 0;
  constructor() {
    const root = document.getElementById('ui-root') ?? document.body;
    this.el = document.createElement('div');
    this.el.className = 'lm-card';
    this.el.setAttribute('aria-live', 'polite');
    this.kicker = document.createElement('div');
    this.kicker.className = 'lm-kicker';
    this.name = document.createElement('div');
    this.name.className = 'lm-name';
    this.sub = document.createElement('div');
    this.sub.className = 'lm-sub';
    this.el.append(this.kicker, this.name, this.sub);
    root.append(this.el);
  }
  show(kicker: string, name: string, sub: string, color: string, ruin: boolean, ms: number): void {
    window.clearTimeout(this.tOut);
    window.clearTimeout(this.tHide);
    this.el.style.setProperty('--lm-c', color);
    this.kicker.textContent = kicker;
    this.name.textContent = name;
    this.sub.textContent = sub;
    this.el.classList.remove('on', 'out');
    this.el.classList.toggle('ruin', ruin);
    void this.el.offsetWidth;
    this.el.classList.add('on');
    this.tOut = window.setTimeout(() => {
      this.el.classList.remove('on');
      this.el.classList.add('out');
      this.tHide = window.setTimeout(() => this.el.classList.remove('out'), 850);
    }, ms);
  }
  hide(): void {
    window.clearTimeout(this.tOut);
    window.clearTimeout(this.tHide);
    this.el.classList.remove('on', 'out');
  }
  dispose(): void {
    this.hide();
    this.el.remove();
  }
}

export class LandmarksSystem implements FeatureSystem {
  readonly name = 'landmarks';
  /** Discovered site keys (this session; restore keeps them: you have seen it). */
  readonly discovered = new Set<string>();
  /** The ruin log (key → entry), until a world restore. */
  readonly ruins = new Map<string, RuinEntry>();
  /** Live landmarks (rebuilt by the scan, nearest first). */
  readonly live: LiveLandmark[] = [];
  readonly stats = { live: 0, suppressed: 0, discovered: 0, destroyed: 0, smoking: 0 };
  private metas = new Map<number, LandmarkMeta>();
  private suppressed = new Set<number>();
  private beacon: Beacon | null = null;
  private smoke: RuinSmoke | null = null;
  private card: Card | null = null;
  private scanT = 0;
  private hooked = false;
  private clock = 0;
  private readonly SS: StructureSite[] = [];
  private tierN = -1;
  private bigTypes: string[] = [];
  private smallTypes: string[] = [];
  private bigR = 0;
  private readonly TS: TownSite[] = [];
  private readonly _v = new THREE.Vector3();
  private readonly off: (() => void)[] = [];
  private readonly pool: LiveLandmark[] = [];
  private readonly byD = (a: LiveLandmark, b: LiveLandmark) => a.d - b.d;

  constructor(private readonly ctx: GameContext) {
    // the giants' toasts name landmarks by their label
    for (const t of LANDMARK_TYPES) GIANT_NAMES[t.model] = t.label;
  }

  init(): void {
    const { ctx } = this;
    this.beacon = new Beacon(ctx);
    this.smoke = new RuinSmoke(ctx);
    ctx.engine.scene.add(this.beacon.mesh, this.smoke.mesh);
    this.beacon.warm();
    this.smoke.warm();
    if (typeof document !== 'undefined' && LM_CFG.card) this.card = new Card();
    this.off.push(
      ctx.events.on('damage.restored', (e) => this.restore(e.near ?? null, e.radius)),
      ctx.events.on('stateChanged', (e) => {
        if (e.to === 'title' || e.to === 'menu' || e.to === 'garage') this.card?.hide();
      }),
    );
    this.hook();
  }

  /** Install the W04 hooks (the terrain may come up after us). */
  private hook(): void {
    const G = this.ctx.terrain?.giants;
    if (!G || this.hooked) return;
    this.hooked = true;
    G.extraFilter = (num, ax, az) => this.allowed(num, ax, az);
    G.onBroken = (id, num, how) => this.broken(id, num, how);
  }

  dispose(): void {
    const G = this.ctx.terrain?.giants;
    if (G) {
      if (G.onBroken) G.onBroken = null;
      if (G.extraFilter) G.extraFilter = null;
    }
    for (const f of this.off) f();
    this.off.length = 0;
    this.beacon?.dispose();
    this.smoke?.dispose();
    this.card?.dispose();
    this.beacon = null;
    this.smoke = null;
    this.card = null;
  }

  /** A higher tier (S01 wonders / S03 farms / S05 towns) owns this footprint: the landmark steps aside. */
  private allowed(num: number, ax: number, az: number): boolean {
    if (this.suppressed.has(num)) return false;
    const meta = this.meta(num);
    const r = meta ? meta.type.radius : 100;
    let ok = true;
    try {
      // S01 tiers: the big ones (wonders) in a wide rect, the small ones (farms…) in a tight one; memo lookups only
      const all = structureTypes();
      if (all.length !== this.tierN) {
        this.tierN = all.length;
        this.bigTypes = all.filter((t) => t.radius > 1200).map((t) => t.id);
        this.smallTypes = all.filter((t) => t.radius <= 1200).map((t) => t.id);
        this.bigR = Math.max(0, ...all.map((t) => (t.radius > 1200 ? t.radius : 0)));
      }
      const S = this.SS;
      for (let pass = 0; pass < 2 && ok; pass++) {
        const types = pass ? this.smallTypes : this.bigTypes;
        if (!types.length) continue;
        const R = (pass ? 1300 : this.bigR) + r + 100;
        sitesInRect(ax - R, az - R, ax + R, az + R, CONFIG.game.seed, S, types, true);
        for (const s of S) {
          const rr = (structureType(s.type)?.radius ?? 500) + r + 100;
          if (len2(s.ax - ax, s.az - az) < rr) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        const T = this.TS;
        T.length = 0;
        townsInRect(ax - 1500, az - 1500, ax + 1500, az + 1500, T, true);
        for (const t of T) {
          if (len2(t.ax - ax, t.az - az) < Math.max(400, t.len * 0.6) + r) {
            ok = false;
            break;
          }
        }
      }
    } catch {
      ok = true; // a tier's lattice not ready: the landmark stands
    }
    if (!ok) {
      this.suppressed.add(num);
      this.stats.suppressed = this.suppressed.size;
    }
    return ok;
  }

  meta(num: number): LandmarkMeta | null {
    let m = this.metas.get(num);
    if (m) return m;
    const got = landmarkMetaOf(num);
    if (!got) return null;
    if (this.metas.size > 4000) this.metas.clear();
    this.metas.set(num, got);
    m = got;
    return m;
  }

  /** Player position, ABSOLUTE. */
  playerAbs(): { x: number; y: number; z: number } {
    const p = playerPose(this.ctx).position;
    const o = this.ctx.origin.offset;
    return { x: p.x + o.x, y: p.y, z: p.z + o.z };
  }

  update(_dt: number): void {
    if (!this.hooked) this.hook();
  }

  /** Every frame in every state: FX clocks, the 4 Hz scan + discovery. */
  uiUpdate(realDt: number): void {
    this.clock += realDt;
    this.beacon?.update(realDt);
    if (this.smoke) {
      this.smoke.update(realDt);
      this.stats.smoking = this.smoke.active();
    }
    this.scanT -= realDt;
    if (this.scanT > 0) return;
    this.scanT = 0.25;
    this.scan();
  }

  /** Rebuild the live list (+ discoveries). Commands call it right after a teleport. */
  scan(): void {
    const G = this.ctx.terrain?.giants;
    const L = this.live;
    L.length = 0;
    if (!G || !this.ctx.game || !this.ctx.origin) return;
    const p = this.playerAbs();
    const sites = G.extraSites();
    const driving = this.ctx.game.state === 'driving' && !this.ctx.features.normalworld?.on; // T5 hook (FR-0011): hidden = not discovered
    const lmAgl = p.y;
    for (let k = 0; k < sites.length; k++) {
      const v = sites[k];
      const meta = this.meta(v.num);
      if (!meta) continue;
      const dx = v.ax - p.x;
      const dz = v.az - p.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      // pooled entries (4 Hz × a few hundred sites: no garbage)
      let e = this.pool[L.length];
      if (!e) {
        e = { meta, view: v, d: 0, bearing: 0 };
        this.pool.push(e);
      }
      e.meta = meta;
      e.view = v;
      e.d = d;
      e.bearing = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
      L.push(e);
      if (driving && d < LM_CFG.discoverM && v.state === 'standing' && !this.discovered.has(meta.key) && lmAgl < v.ay + 4000) this.discover(meta, v, d);
    }
    L.sort(this.byD);
    this.stats.live = L.length;
  }

  private discover(meta: LandmarkMeta, v: GiantSiteView, d: number): void {
    this.discovered.add(meta.key);
    this.stats.discovered = this.discovered.size;
    const t = meta.type;
    const color = t.rule.glow ?? 0xffe39a;
    if (this.ctx.quality.level !== 'low') {
      this.beacon?.fire(v.ax, v.ay + v.height, v.az, LM_CFG.beaconH, Math.max(10, Math.min(30, v.height * 0.12)), color, LM_CFG.beaconS);
      const o = this.ctx.origin.offset;
      this.ctx.fx.flash?.(v.ax - o.x, v.ay + v.height + 20, v.az - o.z, 3, 2.5, 900);
    }
    this.card?.show('◆ Landmark discovered', meta.name, `${t.icon} ${t.label} · ${Math.round(v.height)} m · ${km(d)} away · ${this.discovered.size} found`, hex(color), false, LM_CFG.cardMs);
    this.ctx.events.emit('landmarkDiscovered', { key: meta.key, name: meta.name, type: t.id });
  }

  private broken(_id: string, num: number, how: 'fell' | 'shatter'): void {
    if (!isLandmarkId(num)) return;
    const meta = this.meta(num);
    if (!meta || this.ruins.has(meta.key)) return;
    const v = this.ctx.terrain?.giants?.extraSites().find((s) => s.num === num);
    if (!v) return;
    const e: RuinEntry = { key: meta.key, num, name: meta.name, type: meta.type.id, ax: v.ax, ay: v.ay, az: v.az, t: this.clock };
    this.ruins.set(meta.key, e);
    this.stats.destroyed = this.ruins.size;
    this.discovered.add(meta.key);
    // TODO(F10): fx.plume owns far plumes once it exists; until then our own column
    const plume = (this.ctx.fx as unknown as { plume?: (o: { position: THREE.Vector3; kind: string; height: number; width: number; life: number }) => void }).plume;
    const o = this.ctx.origin.offset;
    if (typeof plume === 'function') {
      try {
        plume.call(this.ctx.fx, { position: this._v.set(v.ax - o.x, v.ay, v.az - o.z), kind: 'smoke', height: Math.max(260, v.height * 2.4), width: Math.max(50, v.height * 0.45), life: LM_CFG.smokeS });
      } catch {
        this.smoke?.start(v.ax, v.ay, v.az, v.height, LM_CFG.smokeS, (num % 997) / 997);
      }
    } else this.smoke?.start(v.ax, v.ay, v.az, v.height, LM_CFG.smokeS, (num % 997) / 997);
    const verb = how === 'shatter' ? 'shattered' : 'brought down';
    this.card?.show('☠ Ruin logged', meta.name, `${meta.type.icon} ${meta.type.label} ${verb} · ${this.ruins.size} in the ruin log`, '#ff7a6b', true, LM_CFG.cardMs);
    this.ctx.events.emit('landmarkDestroyed', { key: meta.key, name: meta.name, type: meta.type.id, position: new THREE.Vector3(v.ax - o.x, v.ay, v.az - o.z) });
  }

  /** Seconds a ruin has been down (real time). */
  ruinAge(e: RuinEntry): number {
    return this.clock - e.t;
  }

  /** D01 restore: everything (or only the ruins within `radius` of a LOCAL point: a partial restore). */
  private restore(near: THREE.Vector3 | null, radius?: number): void {
    if (near && radius && radius > 0) {
      const o = this.ctx.origin.offset;
      for (const [k, e] of this.ruins) if (len2(e.ax - o.x - near.x, e.az - o.z - near.z) < radius) this.ruins.delete(k);
    } else {
      this.ruins.clear();
      this.smoke?.clear();
    }
    this.stats.destroyed = this.ruins.size;
  }

  /** Fire the beacon at a live landmark now (`landmark beacon`). */
  flare(l: LiveLandmark): void {
    const t = l.meta.type;
    this.beacon?.fire(l.view.ax, l.view.ay + l.view.height, l.view.az, LM_CFG.beaconH, Math.max(10, Math.min(30, l.view.height * 0.12)), t.rule.glow ?? 0xffe39a, LM_CFG.beaconS);
  }
}

const hex = (c: number) => `#${(c & 0xffffff).toString(16).padStart(6, '0')}`;
