/**
 * B12-b · Cap-top village + spore research station (mushroom forest, ring 2).
 *  - THE VILLAGE: on some 215–320 m parasols (seeded: the same ones every visit), 6–10 round huts with mushroom-cap
 *    roofs sit on a wooden deck that follows the dome (no trampoline on the deck: cars and planes can stop there),
 *    string lights from a lantern pole to every roof, two rope ladders down the stem, a windsock. Huts are D01
 *    destructibles (ram / shoot one: it collapses, roof off, walls tumbling).
 *  - THE FELL: `giant fell` the parasol (or `capvillage fell`): the deck splinters, every hut leans and skids
 *    downhill, then goes over the rim one after another and tumbles 250 m into the stems (lit windows at night).
 *  - THE STATION: a lab dome, a sampling mast, three glass spore tanks (they burst in green clouds) and the SPORE
 *    LIFT: drive onto the glowing vent and it throws your car over the rim onto the village deck.
 * Commands: capvillage [go|lift|fly|station|fell|smash|status] · places: Cap-top Village, Spore Research Station.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { giantSite } from '../../terrain/giants/gen';
import type { GiantInfo } from '../../terrain/giants/Giants';
import '../../terrain/api';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { parasolsJob, type ParasolInfo } from '../biome-mushrooms/parasols';
import '../../terrain/events';
import { CFG } from './config';
import { Station } from './Station';
import { HutPools, Village, siteOf, type VillageSite } from './Village';

const NAME = 'capvillage';

declare module '../../core/events' {
  interface GameEvents {
    /** B12-b: the Spore Lift threw the car (LOCAL vent position). */
    'capvillage.lift': { position: THREE.Vector3 };
    /** B12-b: a village parasol started to fall: its huts slide off (ABSOLUTE cap centre). */
    'capvillage.fall': { id: string; ax: number; az: number; huts: number };
  }
}

const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

function shareOf(num: number): number {
  return (hash32(Math.floor(num / 65536), num % 65536, 7121) >>> 0) / 4294967296;
}

class CapVillage implements FeatureSystem {
  readonly name = NAME;
  pools: HutPools | null = null;
  site: VillageSite | null = null;
  village: Village | null = null;
  station: Station | null = null;
  /** Ids adopted by a command when no parasol qualified nearby (session). */
  readonly forced = new Set<string>();
  falls = 0;
  private scanT = 0;
  private pinT = 0;
  private restoreReq = false;
  private offs: (() => void)[] = [];
  private readonly _f = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    this.pools = new HutPools(ctx);
    this.offs.push(
      ctx.events.on('giantFall', (e) => this.onFall(e.id, e.dirX, e.dirZ)),
      ctx.events.on('physicsBudget.cleanup', () => this.village?.cleanup()),
    );
    const off = ctx.damage?.onRestore((o) => !o?.near && (this.restoreReq = true)); // T1 hook (HEALTH-1207-b): a partial restore (one chain site) is not ours
    if (off) this.offs.push(off);
  }

  qualifies(g: GiantInfo): boolean {
    if (g.kind !== 'parasol' || g.extra) return false;
    if (this.forced.has(g.id)) return true;
    if (g.height < CFG.minH || g.height > CFG.maxH) return false;
    const num = parseInt(g.id, 36);
    return Number.isFinite(num) && shareOf(num) < CFG.share;
  }

  focusAbs(): { x: number; z: number; lx: number; lz: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, z: f.z + o.z, lx: f.x, lz: f.z };
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (this.pinT > 0) this.pinT -= dt;
    if ((this.scanT -= dt) <= 0) {
      this.scanT = 1;
      try {
        this.scan();
      } catch (err) {
        reportError('[capvillage] scan failed', err);
      }
    }
    if (this.pools) this.pools.glow.color.setScalar(0.7 + 0.9 * GLOBAL_UNIFORMS.uNight.value);
    this.village?.update(dt);
    this.station?.update(dt, this.village);
    void ctx;
  }

  private scan(): void {
    const ctx = this.ctx;
    const G = ctx.terrain?.giants;
    if (!G) return;
    const f = this.focusAbs();
    const S = this.site;
    if (S) {
      const d = Math.sqrt((f.x - S.ax) ** 2 + (f.z - S.az) ** 2);
      const busy = this.village?.busy ?? false;
      if (d > CFG.dropR && !busy && this.pinT <= 0) {
        this.teardown();
      } else {
        // a world restore (or the parasol standing again): rebuild in place
        if (this.restoreReq && !busy) {
          this.restoreReq = false;
          const g = G.get(S.id);
          if (g) this.buildFor(g);
          return;
        }
        if (this.village?.fallen && !busy) {
          const g = G.get(S.id);
          if (g && g.state === 'standing') this.buildFor(g);
        }
        return;
      }
    }
    this.restoreReq = false;
    if ((ctx.terrain.biomeWeightNear?.('mushrooms', CFG.buildR + 1500) ?? 1) <= 0) return;
    for (const g of G.near(f.lx, f.lz, CFG.buildR)) {
      if (!this.qualifies(g)) continue;
      this.buildFor(g);
      return;
    }
  }

  buildFor(g: GiantInfo): void {
    this.teardown();
    const ctx = this.ctx;
    if (!this.pools) return;
    const num = parseInt(g.id, 36);
    const rec = Number.isFinite(num) ? giantSite(num, CONFIG.game.seed) : null;
    const yaw = rec ? rec[5] : 0;
    const scale = rec ? rec[6] : g.height / 266;
    const site = (this.site = siteOf(g.id, num, g.ax, g.ay, g.az, yaw, scale, g.height));
    try {
      this.station = new Station(ctx, site, this.pools.glow);
      this.station.build();
    } catch (err) {
      reportError('[capvillage] station build failed', err);
    }
    if (g.state !== 'standing') return;
    try {
      this.village = new Village(ctx, this.pools, site);
      this.village.build();
    } catch (err) {
      reportError('[capvillage] village build failed', err);
    }
  }

  teardown(): void {
    this.village?.dispose();
    this.station?.dispose();
    this.village = null;
    this.station = null;
    this.site = null;
  }

  private onFall(id: string, dirX: number, dirZ: number): void {
    const V = this.village;
    if (!V || V.site.id !== id || V.fallen) return;
    const ctx = this.ctx;
    const huts = V.standing;
    V.fall(dirX, dirZ);
    this.falls++;
    const S = V.site;
    ctx.events.emit('capvillage.fall', { id, ax: S.cx, az: S.cz, huts });
    ctx.events.emit('toast', { text: `🛖 THE CAP TILTS: ${huts} huts sliding off`, ms: 2200 });
    const f = this.focusAbs();
    if ((f.x - S.cx) ** 2 + (f.z - S.cz) ** 2 < 1400 * 1400) {
      try {
        ctx.game.slowMo(0.45, 1.4);
      } catch {
        /* optional */
      }
    }
  }

  /** The qualifying parasol of a list (nearest first), else the one nearest 262 m tall (adopted: `forced`). */
  pickFrom<T extends GiantInfo>(list: readonly T[]): T | null {
    let pick = list.find((g) => this.qualifies(g)) ?? null;
    if (!pick) {
      let bd = Infinity;
      for (const g of list) {
        const d = Math.abs(g.height - 262);
        if (g.height < 400 && d < bd) {
          bd = d;
          pick = g;
        }
      }
      if (pick) this.forced.add(pick.id);
    }
    return pick;
  }

  /** The village site for a command: the live one, else the nearest qualifying parasol (adopting one if none). */
  findSite(build: boolean): VillageSite | null {
    if (this.site) return this.site;
    const ctx = this.ctx;
    const G = ctx.terrain?.giants;
    if (!G) return null;
    const f = this.focusAbs();
    let ax = f.x, az = f.z;
    if ((ctx.terrain.biomeWeightNear?.('mushrooms', 2000) ?? 0) <= 0) {
      const b = ctx.terrain.findBiome?.('mushrooms', f.x, f.z);
      if (!b) return null;
      ax = b.ax;
      az = b.az;
    }
    try {
      G.ensureAround(ax, az);
    } catch {
      /* best effort */
    }
    const pick = this.pickFrom(G.list(300, ax, az).filter((g) => g.kind === 'parasol' && !g.extra && g.state === 'standing'));
    if (!pick) return null;
    if (!build) {
      const num = parseInt(pick.id, 36);
      const rec = giantSite(num, CONFIG.game.seed);
      return siteOf(pick.id, num, pick.ax, pick.ay, pick.az, rec ? rec[5] : 0, rec ? rec[6] : pick.height / 266, pick.height);
    }
    this.buildFor(pick);
    this.pinT = 10;
    return this.site;
  }

  status(): Record<string, unknown> {
    const S = this.site, V = this.village, T = this.station;
    return {
      site: S ? { id: S.id, height: Math.round(S.height), ax: Math.round(S.cx), az: Math.round(S.cz), top: Math.round(S.top) } : null,
      huts: V ? V.huts.length : 0,
      standing: V ? V.standing : 0,
      collapsed: V ? V.collapsed : 0,
      fallen: V ? V.fallen : false,
      falls: this.falls,
      launches: T ? T.launches : 0,
      labDown: T ? T.labDown : false,
      tanksDown: T ? T.tanksDown : 0,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.teardown();
    this.pools?.dispose();
    this.pools = null;
  }
}

let sys: CapVillage | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['B12-b'],
  slot: 'postVehicle',
  create: (ctx) => {
    gctx = ctx;
    return (sys = new CapVillage(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function capvillageCmd(args: string[], _raw: string, ctx: GameContext): string {
  const C = sys;
  if (!C) return 'error: capvillage is off';
  const sub = (args[0] ?? 'go').toLowerCase();
  if (sub === 'status') return JSON.stringify(C.status());
  const S = C.findSite(true);
  if (!S) return 'error: no village parasol found (the mushroom forest is ring 2, bearing 170°: biome go mushrooms)';
  const V = C.village;
  const T = C.station;
  if (sub === 'go' || sub === 'top' || sub === 'deck') {
    if (!V || V.fallen) return `error: the village parasol ${S.id} is down (giant restore / world restore brings it back)`;
    const a = (S.num % 360) * 0.0174533;
    const r = S.R * 0.12;
    const x = S.cx + Math.cos(a) * r, z = S.cz + Math.sin(a) * r;
    const y = V.deckY(r) + 4;
    return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} y ${Math.round(y)} heading ${headingOf(-Math.sin(a), Math.cos(a))} exact`) + ` · the cap-top village (${V.standing} huts, ${Math.round(S.height)} m up)`;
  }
  if (sub === 'lift') {
    if (!T) return 'error: no station';
    const dx = T.vx - S.ax, dz = T.vz - S.az;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    const x = T.vx + (dx / l) * 60, z = T.vz + (dz / l) * 60;
    return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} heading ${headingOf(-dx, -dz)} speed 12 exact`) + ' · drive straight onto the glowing vent: the Spore Lift throws you onto the village deck';
  }
  if (sub === 'fly' || sub === 'jet') {
    const a = ((S.num % 97) / 97) * Math.PI * 2;
    const x = S.cx + Math.cos(a) * 1300, z = S.cz + Math.sin(a) * 1300;
    return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(S.top + 30 - S.ay)} heading ${headingOf(S.cx - x, S.cz - z)} jet`) + ' · the village dead ahead: land on the deck (no trampoline there)';
  }
  if (sub === 'station') {
    if (!T) return 'error: no station';
    const dx = T.ax - S.ax, dz = T.az - S.az;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    const x = T.ax + (dx / l) * 45, z = T.az + (dz / l) * 45;
    return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} heading ${headingOf(-dx, -dz)} exact`) + ' · the spore research station (shoot a tank)';
  }
  if (sub === 'fell') {
    if (!V || V.fallen) return 'error: the village parasol is already down';
    return ctx.commands.exec(`giant fell ${S.id} ${args[1] ?? ''}`.trim()) + ' · the cap tilts: the huts slide off';
  }
  if (sub === 'smash') {
    if (!V || V.fallen) return 'error: no village standing';
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const h = V.nearestHut(f.x, f.z) ?? V.nearestHut(S.cx - o.x, S.cz - o.z);
    if (!h) return 'error: every hut is already down';
    V.smash(h);
    return `smashed a hut (${V.standing} left)`;
  }
  return 'error: capvillage [go | lift | fly | station | fell [n|e|s|w] | smash | status]';
}

registerAgentCommand(
  'capvillage',
  capvillageCmd,
  'capvillage [go] (drop onto the cap-top village deck: 6–10 huts on a 260 m parasol) · lift (your car 60 m from the Spore Lift vent, rolling at it: it throws you onto the deck) · fly (a jet 1.3 km out, level with the cap) · station (the spore research station) · fell [n|e|s|w] (fell the parasol: the huts slide off the tilting cap) · smash (knock the nearest hut over) · status',
  { feature: NAME, aliases: ['capvillages', 'mushroomvillage'] },
);

registerTargetProvider((words) => {
  const C = sys;
  if (!C) return null;
  const w = words.join(' ');
  if (/\b(cap ?village|mushroom village|village)\b/.test(w)) {
    const S = C.findSite(false);
    return S ? { x: S.cx, z: S.cz, name: 'the cap-top village' } : null;
  }
  if (/\b(spore station|research station|spore lab)\b/.test(w)) {
    const T = C.station;
    return T ? { x: T.ax, z: T.az, name: 'the spore research station' } : null;
  }
  return null;
});

registerAgentState(NAME, () => sys?.status() ?? { site: null });

// ─────────────────────────────── Teleport → places ───────────────────────────────

function villagePlaces(C: CapVillage, S: VillageSite): PlaceDef[] {
  const out: PlaceDef[] = [];
  out.push({ id: 'capvillage.village', name: 'Cap-top Village', icon: '🛖', category: 'biome', feature: NAME, ax: S.cx, az: S.cz, ring: 2, blurb: `round huts on a ${Math.round(S.height)} m parasol (capvillage · capvillage fell)`, arrive: { agl: Math.round(S.top - S.ay + 8), heading: 0 } });
  const T = C.station;
  const sx = T ? T.ax : S.ax + S.R + 34, sz = T ? T.az : S.az;
  out.push({ id: 'capvillage.station', name: 'Spore Research Station', icon: '🧪', category: 'biome', feature: NAME, ax: sx + 40, az: sz, ring: 2, blurb: 'lab dome, spore tanks, the Spore Lift onto the village (capvillage lift)', arrive: { agl: 2, heading: 270 } });
  return out;
}

// ASK-T1-mxrac92h: the live village answers at once; otherwise the cache, and a new region is searched in ctx.tasks
// steps after the arrival (lazyPlaces: findBiome, then the parasol cells one by one, no giants.ensureAround).
const lazyVillage = lazyPlaces({
  feature: NAME,
  reuse: 5000,
  maxAge: 60,
  ready: (ctx) => !!sys && !!ctx.origin && !!ctx.terrain,
  steps: function* (ctx: GameContext, fx: number, fz: number): PlaceSteps {
    const C = sys;
    if (!C) return [];
    let ax = fx, az = fz;
    if ((ctx.terrain.biomeWeightNear?.('mushrooms', 2000) ?? 0) <= 0) {
      const b = ctx.terrain.findBiome?.('mushrooms', fx, fz);
      if (!b) return [];
      ax = b.ax;
      az = b.az;
    }
    yield;
    const list: ParasolInfo[] = [];
    yield* parasolsJob(ctx, ax, az, 9000, list);
    const pick = C.pickFrom(list.slice(0, 300));
    if (!pick) return [];
    const S = siteOf(pick.id, parseInt(pick.id, 36), pick.ax, pick.ay, pick.az, pick.yaw, pick.scale, pick.height);
    return villagePlaces(C, S);
  },
});
let liveKey = '';
let liveList: PlaceDef[] = [];
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const C = sys;
      if (!C || !ctx.origin) return [];
      const S = C.site;
      if (S) {
        const key = `${S.id}|${C.station ? 1 : 0}`;
        if (key !== liveKey) {
          liveKey = key;
          liveList = villagePlaces(C, S);
        }
        return liveList;
      }
      return lazyVillage(ctx);
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── God menu + Codex ───────────────────────────────

const run = (cmd: string) => () => {
  const ctx = gctx;
  if (!ctx) return;
  const r = ctx.commands.run(cmd);
  if (typeof r === 'string' && r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
};
registerGodItem({ id: 'capvillage.go', tab: 'world', section: 'Mushroom forest', label: 'Cap-top village (drop onto the deck)', icon: '🛖', feature: NAME, kind: 'button', onPress: run('capvillage go'), command: 'capvillage go' });
registerGodItem({ id: 'capvillage.lift', tab: 'world', section: 'Mushroom forest', label: 'Spore Lift (car launch onto the cap)', icon: '🚀', feature: NAME, kind: 'button', onPress: run('capvillage lift'), command: 'capvillage lift' });
registerGodItem({ id: 'capvillage.fell', tab: 'world', section: 'Mushroom forest', label: 'Fell the village parasol (huts slide off)', icon: '🪓', feature: NAME, kind: 'button', onPress: run('capvillage fell'), command: 'capvillage fell' });
registerGodItem({ id: 'capvillage.station', tab: 'world', section: 'Mushroom forest', label: 'Spore research station', icon: '🧪', feature: NAME, kind: 'button', onPress: run('capvillage station'), command: 'capvillage station' });

registerCodex({
  id: 'B12-b',
  title: 'Cap-top village',
  pitch: 'Round huts on a 260 m mushroom: get up there with the Spore Lift, then fell the parasol and watch the village slide off.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → World → Mushroom forest → Cap-top village / Spore Lift / Fell the village parasol. Teleport → Places → Cap-top Village. Drive onto the glowing vent at the station to be launched.',
    pad: 'GOD → World → Mushroom forest. Drive onto the glowing vent at the station (RT) to be launched onto the cap.',
    phone: '☰ GOD → World → Mushroom forest. Drive onto the glowing vent at the station to be launched onto the cap.',
  },
  tryIt: 'day; capvillage lift; wait 2; gas',
});
