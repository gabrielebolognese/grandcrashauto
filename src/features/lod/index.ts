/**
 * Z04 · Impostors & giant LOD: the feature face of the core LOD service (src/core/Lod.ts = ctx.lod, src/core/Impostor.ts).
 * Creates ctx.lod, evaluates it once per rendered frame (uiUpdate: after the camera), re-bases the impostor cards on
 * origin shifts, draws the home city's far skyline (skyline.ts, D02 "the skyline remembers"), the `lod` command
 * (stats / on / off / tint / demo / skyline), the `?lod` tint and gca.json().features.lod.
 * Decision (T7, 2026-12-17): no second "far pass": W04 already renders the horizon through the far squash (vertices
 * past 0.6 × camera far pulled inside it, monotonic depth, haze) and every horizon owner (terrain ring, ocean, giants,
 * wonders, biomes) is built on it. ctx.lod's default material and the impostor cards use that same squash, so a card
 * or a far mesh 40 km out costs one instance in an existing draw, with no extra scene traversal on phones.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerTargetProvider } from '../../game/registry';
import { LOD_NAMES, LodService, type LodLevel } from '../../core/Lod';
import { LOD } from './config';
import { homeCitySkyline, Skyline, type SkylineBox, type SkylineHandle, type SkylineOpts } from './skyline';
import { SpireDemo } from './demo';
import { FarTowns } from './farTowns';
import { SHIPS_CFG } from '../ships/config';

const NAME = 'lod';

/** ctx.features.lod: far skylines for any city (S05 towns, lake / neon / mega cities…). */
export interface LodApi {
  /**
   * Put a city on the horizon: its tall parts (ABSOLUTE boxes, tallest first, capped by quality) as ONE far-skyline
   * draw that fills in exactly where the camera far plane clips your real buildings (per-building hand-off), with
   * night windows. `handle.fell(lot)` drops a building to a stump (or pass opts.damageSet = your D02 set name),
   * `handle.dispose()` when the city unloads. Cheap: one geometry, built once (≈ 1 ms per 1,000 boxes).
   */
  skyline(owner: string, boxes: readonly SkylineBox[], opts?: SkylineOpts): SkylineHandle;
}

declare module '../../game/features' {
  interface FeatureMap {
    lod: LodApi;
  }
}

class LodFeature implements FeatureSystem, LodApi {
  readonly name = NAME;
  readonly service: LodService;
  readonly home: Skyline;
  private skylines: Skyline[] = [];
  readonly demo: SpireDemo;
  readonly towns: FarTowns;
  private offs: (() => void)[] = [];
  /** ?lod=<level>: a spire 3 km ahead once driving (+ 1 s), forced to that level (the one-look check). */
  private bootDemo: LodLevel | -1 | null = null;
  private bootT = 0;

  constructor(private ctx: GameContext) {
    this.service = new LodService(ctx, () => LOD);
    ctx.lod = this.service;
    this.home = homeCitySkyline(ctx);
    this.skylines.push(this.home);
    this.demo = new SpireDemo(ctx);
    this.towns = new FarTowns(ctx);
  }

  init(): void {
    const { ctx } = this;
    this.offs.push(ctx.events.on('originShift', () => {
      this.service.onOriginShift();
      this.towns.onOriginShift();
    }));
    try {
      const q = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
      if (q?.has('lod')) {
        this.service.tint = true;
        const v = q.get('lod') ?? '';
        if (v) this.bootDemo = levelArg(v);
      }
    } catch {
      /* no location */
    }
    this.home.init();
    this.towns.init();
  }

  skyline(owner: string, boxes: readonly SkylineBox[], opts?: SkylineOpts): SkylineHandle {
    const list = boxes.slice();
    const sk = new Skyline(this.ctx, owner, () => list, opts);
    sk.init();
    this.skylines.push(sk);
    const skylines = this.skylines;
    return {
      fell: (lot) => sk.fell(lot),
      stand: (lot) => sk.stand(lot),
      get count() {
        return sk.count;
      },
      dispose: () => {
        const i = skylines.indexOf(sk);
        if (i >= 0) skylines.splice(i, 1);
        sk.dispose();
      },
    };
  }

  /** Boxes / shown / felled over every skyline. */
  skylineStats(): { cities: number; boxes: number; shown: number; felled: number } {
    let boxes = 0, shown = 0, felled = 0;
    for (const s of this.skylines) {
      boxes += s.count;
      if (s.shown) shown++;
      felled += s.felled;
    }
    return { cities: this.skylines.length, boxes, shown, felled };
  }

  uiUpdate(realDt: number): void {
    if (this.ctx.engine.view.scene !== this.ctx.engine.scene) return; // garage: another scene is drawn
    if (this.bootDemo !== null && this.ctx.game.state === 'driving' && (this.bootT += realDt) > 1) {
      this.service.forceAll = this.bootDemo;
      this.bootDemo = null;
      console.log('[lod] ' + this.demo.place(3));
    }
    this.service.tick(performance.now() / 1000);
    for (let i = 0; i < this.skylines.length; i++) this.skylines[i].tick(realDt);
    this.towns.tick(realDt);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.demo.dispose();
    this.towns.dispose();
    for (const s of this.skylines) s.dispose();
    this.skylines.length = 0;
    this.service.dispose();
    if (this.ctx.lod === this.service) this.ctx.lod = undefined;
  }
}

let sys: LodFeature | null = null;
registerFeature({ name: NAME, ids: ['Z04'], slot: 'fx', order: 50, create: (ctx) => (sys = new LodFeature(ctx)) });

function levelArg(v: string | undefined): LodLevel | -1 {
  const t = (v ?? '').toLowerCase();
  if (t === 'full' || t === '0' || t === 'near') return 0;
  if (t === 'mid' || t === '1') return 1;
  if (t === 'far' || t === '2') return 2;
  if (t.startsWith('imp') || t === 'card' || t === '3') return 3;
  return -1;
}

function skyLine(): string {
  if (!sys) return '';
  const k = sys.skylineStats();
  return `skylines ${k.cities} (${k.boxes} boxes, ${k.shown} drawn now, ${k.felled} felled)`;
}

function townLine(): string {
  if (!sys) return '';
  const t = sys.towns.stats;
  return `far towns ${LOD.towns.on ? t.towns : 'OFF'} (${t.buildings} buildings, ${t.known} towns remembered)${t.error ? ` · last error: ${t.error}` : ''}`;
}

function statsLine(): string {
  if (!sys) return 'lod: off';
  const s = sys.service.stats;
  const lv = s.levels.map((n, i) => `${LOD_NAMES[i]} ${n}`).join(' · ');
  const im = s.impostor;
  return (
    `lod ${sys.service.enabled ? 'on' : 'OFF'}${sys.service.tint ? ' (tint)' : ''}: ${s.entries} entries (${lv}), ${s.pools} pools, ` +
    `eval ${s.evalMs.toFixed(3)} ms · impostors ${im.baked}/${im.kinds} kinds baked, ${im.cards} cards, ${im.pages} atlas page(s), bake ${im.bakeMs.toFixed(0)} ms total · ` +
    `${skyLine()} · ${townLine()} · demo spires ${sys.demo.count}` +
    (sys.demo.count ? ` (levels ${sys.demo.levels().map((l) => LOD_NAMES[+l] ?? l).join(', ')})` : '')
  );
}

registerAgentCommand(
  NAME,
  (args) => {
    if (!sys) return 'error: lod feature off (?no=lod)';
    const a = (args[0] ?? 'stats').toLowerCase();
    const s = sys.service;
    switch (a) {
      case 'stats':
      case 'info':
        return statsLine();
      case 'on':
      case 'off':
        s.enabled = a === 'on';
        s.forceAll = -1;
        return statsLine();
      case 'force': {
        const lv = levelArg(args[1]);
        s.forceAll = lv;
        return lv < 0 ? 'lod force off (automatic)' : `every entry forced to ${LOD_NAMES[lv as LodLevel]} (lod force off to undo)`;
      }
      case 'tint': {
        const v = (args[1] ?? '').toLowerCase();
        s.tint = v === 'on' ? true : v === 'off' ? false : !s.tint;
        return `lod tint ${s.tint ? 'on (mid green · far amber · impostor magenta)' : 'off'}`;
      }
      case 'demo': {
        const v = (args[1] ?? '').toLowerCase();
        if (v === 'clear') return `removed ${sys.demo.clear()} spire(s)`;
        if (args.length >= 3 && Number.isFinite(+args[1]) && Number.isFinite(+args[2])) return sys.demo.place(undefined, { x: +args[1], z: +args[2] });
        const km = v ? parseFloat(v) : undefined;
        return sys.demo.place(Number.isFinite(km as number) ? km : undefined);
      }
      case 'towns': {
        const v = (args[1] ?? '').toLowerCase();
        if (v === 'on' || v === 'off') LOD.towns.on = v === 'on';
        return townLine();
      }
      case 'ships': {
        const v = (args[1] ?? '').toLowerCase();
        if (v === 'on' || v === 'off') SHIPS_CFG.cards = v === 'on';
        return `far ships as impostor cards: ${SHIPS_CFG.cards ? 'on' : 'off (LOD meshes)'}`;
      }
      case 'skyline': {
        const v = (args[1] ?? '').toLowerCase();
        if (v === 'on' || v === 'off') LOD.skyline.on = v === 'on';
        else if (v === 'fell') {
          const lot = args[2] !== undefined ? parseInt(args[2], 10) : undefined;
          const r = sys.home.debugFell(Number.isFinite(lot as number) ? lot : undefined);
          return r < 0 ? 'no such lot on the skyline' : `lot ${r} felled on the far skyline`;
        }
        return `skyline ${LOD.skyline.on ? 'on' : 'off'}: home city ${sys.home.count} boxes, ${sys.home.shown ? 'drawn now' : 'nothing past the far plane'}, ${sys.home.felled} felled · ${skyLine()}`;
      }
      default:
        return 'usage: lod [stats|on|off|force <full|mid|far|impostor|off>|tint [on|off]|demo [km | x z | clear]|skyline [on|off|fell [lot]]|towns [on|off]|ships [on|off]]';
    }
  },
  'lod [stats|on|off|tint|demo [km|x z|clear]|skyline [on|off|fell]|towns [on|off]|ships [on|off]] · Z04 LOD + impostors: stats per level, freeze LOD (off = finest), ' +
    'tint levels, place the Lantern Spire test landmark km ahead (default 25), the home city far skyline, the far towns',
  { feature: NAME },
);

registerCodex({
  id: 'Z04',
  title: 'Towns on the horizon',
  pitch: 'Climb: far towns and the city skyline stand on the land for miles, ruins included.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Automatic: fly up out of the haze and look around. Pick a far town, fly there and it becomes the real one. Wreck it and the gaps stay visible from the air.',
    pad: 'Automatic: climb and look around.',
    phone: 'Automatic: climb and look around.',
  },
  tryIt: 'sunset; weather clear; fly jet agl 900 heading n',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  const s = sys.service.stats;
  return {
    on: sys.service.enabled, entries: s.entries, levels: s.levels.slice(), pools: s.pools, evalMs: +s.evalMs.toFixed(3),
    impostors: { kinds: s.impostor.kinds, baked: s.impostor.baked, cards: s.impostor.cards, pages: s.impostor.pages },
    skyline: sys.skylineStats(),
    towns: { ...sys.towns.stats },
    spires: sys.demo.levels().map((l) => LOD_NAMES[+l] ?? l),
  };
});

// `fly jet target spire` / `teleport spire`: the nearest Lantern Spire
registerTargetProvider((words, ctx) => {
  if (!sys || !sys.demo.count || !words.some((w) => w === 'spire' || w === 'lantern')) return null;
  const cam = ctx.engine.camera.position, o = ctx.origin.offset;
  const p = sys.demo.nearest(cam.x + o.x, cam.z + o.z);
  return p ? { x: p.x, z: p.z, name: 'Lantern Spire' } : null;
}, NAME);
