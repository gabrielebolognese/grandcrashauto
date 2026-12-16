/**
 * S07 · Chain-reaction sites (feature `chain`, slot fx): refineries, fuel depots, fireworks factories, power plants
 * (S01 lattice sites, built by the structure streamer), a gas station on every highway rest stop (Highways calls
 * `addGasStation` when the chunk builds) and spawnable fuel dumps. One hit starts a chain that walks the whole site for
 * ~30 s. Engine: Chain.ts · pure placement + kinds: gen.ts · layouts: layouts.ts · render: render.ts.
 * Public API: ctx.features.chain (ChainApi). Commands: `chains`, `chain ignite|go|watch|reset|dump|info`, `watch chain`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, type PlaceDef } from '../../game/registry';
import type { ICommands, CommandTarget } from '../../game/commands';
import { guaranteedStructureSites } from '../structures/lattice';
import { registerStructureBuilder, type StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { ChainSystem, GONE, INTACT, type ChainApi, type ChainSite } from './Chain';
import { CHAIN } from './config';
import { LATTICE_KINDS, SITE_ICON, SITE_LABEL, chainSitesInRect, kindOfType, typeId, type ChainNodeKind, type ChainSiteKind } from './gen';
import { len2 } from '../../core/math';

const NAME = 'chain';

declare module '../../game/features' {
  interface FeatureMap {
    chain: ChainApi;
  }
}

let sys: ChainSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S07'],
  slot: 'fx',
  create(ctx) {
    gctx = ctx;
    sys = new ChainSystem(ctx);
    ctx.features.chain = sys;
    return Object.assign(sys, { uiUpdate: () => wrapAgent(ctx) });
  },
});

// ─────────────────────────────── S01 builders ───────────────────────────────
function* none(): Generator<void, StructureInstance | null, void> {
  return null;
}
for (const k of LATTICE_KINDS) {
  registerStructureBuilder(typeId(k), {
    viewDistance: () => (CHAIN.view[k] ?? 5000) * (gctx?.quality.level === 'low' ? CHAIN.lowMul : 1),
    build: (site) => (sys ? sys.buildLattice(site) : none()),
  });
}

// ─────────────────────────────── words ───────────────────────────────
const KIND_WORDS: Record<string, ChainSiteKind> = {
  refinery: 'refinery', refineries: 'refinery', oil: 'refinery',
  depot: 'depot', 'fuel depot': 'depot', 'fuel': 'depot', tanks: 'depot', 'tank farm': 'depot', 'fuel farm': 'depot',
  fireworks: 'fireworks', firework: 'fireworks', 'fireworks factory': 'fireworks', 'firework factory': 'fireworks', fw: 'fireworks',
  power: 'power', 'power plant': 'power', 'power station': 'power', plant: 'power', 'cooling towers': 'power',
  gas: 'gas', 'gas station': 'gas', station: 'gas', petrol: 'gas', 'petrol station': 'gas', 'fuel station': 'gas', pumps: 'gas',
  dump: 'custom', 'fuel dump': 'custom',
};
const CHAIN_WORD = /^(chain|chains|chain site|chain sites|chain reaction|nearest chain|nearest chain site)$/;

const focusAbs = (ctx: GameContext) => {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
};

const fmtKm = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/** Lattice sites known around the focus (no terrain probes: cachedOnly), nearest first. */
function latticeNear(ctx: GameContext, r = 60000, cached = true): { site: StructureSite; dist: number }[] {
  const f = focusAbs(ctx);
  let list: StructureSite[] = [];
  try {
    list = chainSitesInRect(f.x - r, f.z - r, f.x + r, f.z + r, [], cached);
    // right after boot (the streamer's scan has not settled the cells yet): the guaranteed ones near the city
    if (!list.length) list = guaranteedStructureSites().filter((s) => kindOfType(s.type) !== null && Math.abs(s.ax - f.x) < r && Math.abs(s.az - f.z) < r);
  } catch {
    return [];
  }
  return list.map((site) => ({ site, dist: len2(site.ax - f.x, site.az - f.z) })).sort((a, b) => a.dist - b.dist);
}

/** A loaded site from a phrase: its id / key, a kind word, 'nearest', or nothing (nearest). */
function resolveLoaded(words: string[]): ChainSite | null {
  if (!sys) return null;
  const q = words.join(' ').trim().replace(/^the /, '');
  const all = sys.nearest();
  if (!q || q === 'nearest' || CHAIN_WORD.test(q)) return all.find((e) => e.site.kind !== 'gas')?.site ?? all[0]?.site ?? null;
  const exact = all.find((e) => sys!.idOf(e.site) === q || e.site.key === q || `chain-${e.site.key}` === q);
  if (exact) return exact.site;
  const kind = KIND_WORDS[q.replace(/^nearest /, '')];
  if (kind) return all.find((e) => e.site.kind === kind)?.site ?? null;
  return all.find((e) => e.site.name.toLowerCase().includes(q))?.site ?? null;
}

/** A lattice site (loaded or not) from a phrase. */
function resolveLattice(ctx: GameContext, words: string[]): { site: StructureSite; dist: number } | null {
  const q = words.join(' ').trim().replace(/^the /, '').replace(/^chain-/, '');
  const near = latticeNear(ctx);
  if (!q || q === 'nearest' || CHAIN_WORD.test(q)) return near[0] ?? null;
  const exact = near.find((e) => e.site.key === q);
  if (exact) return exact;
  const kind = KIND_WORDS[q.replace(/^nearest /, '')];
  if (kind) return near.find((e) => kindOfType(e.site.type) === kind) ?? null;
  return near.find((e) => e.site.name.toLowerCase().includes(q)) ?? null;
}

function siteLine(s: ChainSite, dist: number): string {
  const c = sys!.counts(s);
  const st = s.active ? (c.burning ? ' · 🔥 BURNING' : ' · smouldering') : c.exploded ? ' · burnt' : '';
  return `${SITE_ICON[s.kind]} ${sys!.idOf(s)} · ${s.name} · ${fmtKm(dist)} · ${s.nodes.length} nodes: ${c.intact} intact / ${c.burning} burning / ${c.exploded} exploded${st}`;
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'chains — chain-reaction sites near you (refineries, fuel depots, fireworks factories, power plants, gas stations): id, nodes intact/burning/exploded · ' +
  'chain ignite <id|nearest|refinery|depot|fireworks|power|gas> [node #|kind] — light one (the reaction walks the site for ~30 s) · ' +
  'chain go <id|kind> [air] — teleport to its gate (air: 600 m out, 250 m up) · chain watch [id] (= watch chain) — director orbit over the chain · ' +
  'chains reset — rebuild every burnt site (near and far) · chain dump — spawn a fuel dump ahead · chain info <id> · ' +
  'chain far — the far view: sites drawn as silhouettes out to 8–15 km, beacons, smoke columns, burnt sites remembered · ' +
  'chain burn <id|kind|nearest|all> — set dressing: a site out of reach goes up from afar (burnt silhouettes + its smoke column on the horizon; a loaded one is lit for real)';

function cmd(args: string[], raw: string, ctx: GameContext): string {
  if (!sys) return 'error: chain sites are off (?no=chain)';
  const S = sys;
  const plural = /^\s*chains\b/i.test(raw);
  const a0 = args[0] ?? '';
  if (a0 === 'reset' || a0 === 'restore') {
    const s = args.length > 1 ? resolveLoaded(args.slice(1)) : null;
    S.restore(s ?? undefined);
    return s ? `♻️ ${s.name} rebuilt` : `♻️ ${S.sites.size} chain site${S.sites.size === 1 ? '' : 's'} rebuilt`;
  }
  if (plural || a0 === '' || a0 === 'list') return listSites(ctx);
  switch (a0) {
    case 'ignite':
    case 'light':
    case 'start':
    case 'fire': {
      let words = args.slice(1);
      let node: number | undefined;
      // trailing node: an index or a node kind ("chain ignite refinery 3", "chain ignite depot sphere")
      const last = words[words.length - 1] ?? '';
      const asNum = /^#?\d+$/.test(last) && words.length > 1 ? parseInt(last.replace('#', ''), 10) : NaN;
      let nodeKind: ChainNodeKind | null = null;
      if (Number.isFinite(asNum)) {
        node = asNum;
        words = words.slice(0, -1);
      } else if (words.length > 1 && NODE_KINDS.includes(last as ChainNodeKind)) {
        nodeKind = last as ChainNodeKind;
        words = words.slice(0, -1);
      }
      const s = resolveLoaded(words);
      if (!s) {
        const far = resolveLattice(ctx, words);
        if (far) return `error: ${far.site.name} is ${fmtKm(far.dist)} away and not loaded: chain go ${far.site.key} first`;
        return 'error: no chain site near you (chains lists them; chain go fireworks takes you to one)';
      }
      if (nodeKind) node = s.nodes.find((n) => n.spec.kind === nodeKind && n.state === INTACT)?.i;
      return S.ignite(s, node);
    }
    case 'go':
    case 'goto':
    case 'teleport':
      return goSite(ctx, args.slice(1));
    case 'watch':
      return watchChain(ctx, args.slice(1));
    case 'far':
    case 'horizon':
      return farReport(ctx);
    case 'burn':
    case 'ablaze':
      return burnCmd(ctx, args.slice(1));
    case 'dump':
    case 'spawn': {
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      const fw = ctx.vehicle?.active ? ctx.vehicle.state.forward : ctx.engine.camera.getWorldDirection(new THREE.Vector3());
      const yaw = Math.atan2(fw.x, fw.z) || 0;
      const p = new THREE.Vector3(f.x + Math.sin(yaw) * 70, 0, f.z + Math.cos(yaw) * 70);
      p.y = ctx.world.groundHeightAt(p.x, p.z);
      const s = S.spawnDump(p, yaw);
      return s ? `🛢️ ${s.name} spawned 70 m ahead (${S.idOf(s)}): shoot it, crash into it, or chain ignite ${S.idOf(s)}` : 'error: could not spawn';
    }
    case 'info': {
      const s = resolveLoaded(args.slice(1));
      if (!s) return 'error: no such loaded site (chains)';
      const by = new Map<string, number[]>();
      for (const n of s.nodes) {
        const k = n.spec.kind;
        const v = by.get(k) ?? [0, 0, 0];
        v[n.state === INTACT ? 0 : n.state === GONE ? 2 : 1]++;
        by.set(k, v);
      }
      const parts = [...by.entries()].map(([k, v]) => `${k} ${v[0]}/${v[1]}/${v[2]}`).join(' · ');
      return `${s.name} (${S.idOf(s)}, ${SITE_LABEL[s.kind]}) · walk depth from the best start ${S.depthFrom(s, S.bestStart(s))} · pacing ×${s.pacing.toFixed(2)} · ${parts} (intact/burning/exploded)`;
    }
    default: {
      // "chain refinery" = ignite it
      const s = resolveLoaded(args);
      if (s) return S.ignite(s);
      return `error: ${DOC}`;
    }
  }
}

const NODE_KINDS: ChainNodeKind[] = ['tank', 'sphere', 'column', 'pipe', 'pump', 'buriedTank', 'crate', 'shed', 'magazine', 'transformer', 'boiler', 'canopy', 'tower'];

function listSites(ctx: GameContext): string {
  const S = sys!;
  const lines: string[] = [];
  const loaded = S.nearest();
  for (const e of loaded.slice(0, 12)) lines.push(siteLine(e.site, e.dist));
  const keys = new Set(loaded.map((e) => e.site.key));
  const far = latticeNear(ctx).filter((e) => !keys.has(e.site.key)).slice(0, 6);
  for (const e of far) {
    const k = kindOfType(e.site.type) ?? 'refinery';
    lines.push(`${SITE_ICON[k]} ${e.site.key} · ${e.site.name} · ${fmtKm(e.dist)} · not loaded${memoTag(e.site.key)} (chain go ${e.site.key})`);
  }
  if (!lines.length) return 'no chain sites known near you yet (they load within ~5 km; chain go fireworks finds the nearest)';
  return `💥 chain sites, nearest first:\n${lines.join('\n')}`;
}

/** ' · 🔥 burning' / ' · burnt' for a site the burn memory keeps. */
function memoTag(key: string): string {
  const m = sys?.memory.get(key);
  if (!m) return '';
  const rc = sys!.remoteState().find((r) => r.key === key);
  if (rc) return ` · 💥 going up ${rc.exploded}/${rc.total}`;
  return sys!.plumes.has(key) && sys!.clock - m.lastBlast < (CHAIN.plume.hold[m.kind] ?? 150) ? ' · 🔥 burning' : ' · burnt';
}

function farReport(ctx: GameContext): string {
  const S = sys!;
  const st = S.far.stats;
  const rows = S.far.describe();
  const lines = rows.slice(0, 10).map((r) => `${SITE_ICON[r.kind]} ${r.key} · ${r.name} · ${fmtKm(r.dist)} · ${r.drawn ? 'silhouette' : 'built near'}${memoTag(r.key)}`);
  const cols = S.plumes.describe(S.clock).map((p) => `${p.key} ${Math.round(p.alpha * 100)}%`);
  const remote = S.remoteState().map((r) => `${r.name} ${r.exploded}/${r.total}`);
  const head =
    `🔭 far view (radius ${fmtKm(st.radius || CHAIN.far.radius[ctx.quality.level ?? 'medium'] || 12000)}): ${rows.length} site${rows.length === 1 ? '' : 's'}, ` +
    `${st.shown} as silhouettes (${st.instances} parts) · ${S.glows.count} glow points (beacons, flare flames, fires) · ` +
    `smoke columns ${cols.length ? cols.join(', ') : 'none'}${S.plumes.stats.f10 ? ` (+${S.plumes.stats.f10} handed to F10)` : ''} · burnt sites remembered: ${S.memory.size}${remote.length ? ` · 💥 going up out of reach: ${remote.join(', ')}` : ''}`;
  if (!rows.length) return `${head}\n(no chain site settled within range yet: the lattice settles around you in a few seconds; chains lists the known ones)`;
  return `${head}\n${lines.join('\n')}`;
}

/** `chain burn <id|kind|nearest|all>`: set dressing from afar (loaded sites are lit for real). */
function burnCmd(ctx: GameContext, words: string[]): string {
  const S = sys!;
  const q = words.join(' ').trim();
  if (/^(all|every|everything|in view|all in view)$/.test(q)) {
    const R = CHAIN.far.radius[ctx.quality.level ?? 'medium'] ?? 12000;
    const list = latticeNear(ctx, R + 2000).filter((e) => e.dist <= R).slice(0, 12);
    if (!list.length) return 'error: no chain site within the far view yet (chains lists the known ones; the lattice settles in a few seconds)';
    const out = list.map((e) => `${S.burnRemote(e.site).startsWith('error') ? '⚠️' : '🔥'} ${e.site.name} (${fmtKm(e.dist)})`);
    return `🔥 ${list.length} chain site${list.length === 1 ? '' : 's'} ablaze: ${out.join(' · ')}`;
  }
  const loaded = q && !CHAIN_WORD.test(q) && q !== 'nearest' ? resolveLoaded(words) : null;
  if (loaded && loaded.source !== 'lattice') return S.ignite(loaded);
  const e = resolveLattice(ctx, words);
  if (!e) return `error: no ${q || 'chain'} site known within 60 km (chains)`;
  const r = S.burnRemote(e.site);
  return r.startsWith('error') ? r : `${r} · ${fmtKm(e.dist)} away: its smoke column stands on the horizon (chain far)`;
}

function goSite(ctx: GameContext, words: string[]): string {
  const air = words.includes('air') || words.includes('sky');
  const w = words.filter((x) => x !== 'air' && x !== 'sky');
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const loaded = resolveLoaded(w);
  const q = w.join(' ');
  // gas stations: only loaded ones (they live on the highway chunks)
  if (loaded && (loaded.kind === 'gas' || loaded.source === 'spawn' || KIND_WORDS[q] === 'gas')) {
    const fwd = loaded.layout.hz + 40;
    const p = sys!.toWorld(loaded, 0, 0, fwd, new THREE.Vector3());
    const heading = ((Math.atan2(loaded.ax - p.x, -(loaded.az - p.z)) * 180) / Math.PI + 360) % 360;
    return tp.go({ name: loaded.name, icon: SITE_ICON[loaded.kind], ax: p.x, az: p.z, heading }, { alt: air ? 250 : 'ground', heading });
  }
  const e = resolveLattice(ctx, w);
  if (!e) return `error: no ${q || 'chain'} site known within 60 km (chains)`;
  const s = e.site;
  const k = kindOfType(s.type) ?? 'refinery';
  const g = s.gate;
  if (air || !g) {
    // 600 m out, looking at it
    const a = s.yaw + Math.PI * 0.75;
    const x = s.ax + Math.sin(a) * 600, z = s.az + Math.cos(a) * 600;
    const heading = ((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI + 360) % 360;
    return tp.go({ name: s.name, icon: SITE_ICON[k], ax: x, az: z, heading }, { alt: air ? 250 : 'ground', heading });
  }
  return tp.go({ name: s.name, icon: SITE_ICON[k], ax: g.ax, az: g.az, heading: g.heading }, { alt: 'ground', heading: g.heading });
}

let lastWatched: ChainSite | null = null;

function watchChain(ctx: GameContext, words: string[]): string {
  if (!sys) return 'error: chain sites are off';
  let s = words.length ? resolveLoaded(words) : null;
  if (!s) {
    // the burning one first, else the nearest
    s = sys.nearest((x) => x.active)[0]?.site ?? lastWatched ?? resolveLoaded([]);
  }
  if (!s || s.disposed) return 'error: no chain site loaded near you';
  lastWatched = s;
  const d = ctx.director;
  if (!d?.cut) return 'error: the director camera is off (?no=director)';
  const p = sys.toLocal(s, s.layout.aim.x, s.layout.aim.y, s.layout.aim.z, new THREE.Vector3());
  const r = Math.min(380, Math.max(60, s.radius * 0.9));
  return d.cut(p, { kind: 'orbit', radius: r, seconds: 35 });
}

registerAgentCommand('chain', cmd, DOC, { feature: NAME, aliases: ['chains'] });

/**
 * `watch chain` (the built-in `watch` is the missiles' spectator command): a thin runtime wrapper on exec, like the
 * wonders' findTarget adapter. TODO(Z00): a sub-command registry for built-in words.
 */
function wrapAgent(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __s07?: boolean }) | undefined;
  if (cmds && !cmds.__s07) wrapCommands(ctx, cmds);
  const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __s07?: boolean }) | undefined;
  if (tw && !tw.__s07 && typeof tw.aimAt === 'function') {
    const oa = tw.aimAt.bind(tw);
    tw.aimAt = (ax: number, az: number) => {
      const l = lastAim;
      if (l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40) return l.y;
      return oa(ax, az);
    };
    tw.__s07 = true;
  }
}

function wrapCommands(ctx: GameContext, cmds: ICommands & { __s07?: boolean }): void {
  cmds.__s07 = true;
  if (typeof cmds.exec === 'function') {
    const orig = cmds.exec.bind(cmds);
    cmds.exec = (raw: string) => {
      const m = /^\s*watch\s+chain(?:s)?\b(.*)$/i.exec(String(raw ?? ''));
      if (m) return watchChain(ctx, m[1].trim().toLowerCase().split(/\s+/).filter(Boolean));
      return orig(raw);
    };
  }
  if (typeof cmds.findTarget === 'function') {
    const of = cmds.findTarget.bind(cmds);
    cmds.findTarget = (words: readonly string[]) => {
      try {
        const t = chainTarget(ctx, words);
        if (t) return t;
      } catch {
        /* fall through */
      }
      return of(words);
    };
  }
}

let lastAim: { x: number; y: number; z: number } | null = null;

/** `target refinery` / `fly hammerhead target fireworks in 12` / `target gas station`: the site's aim point. */
function chainTarget(ctx: GameContext, words: readonly string[]): CommandTarget | null {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '');
  if (!q) return null;
  const kind = KIND_WORDS[q.replace(/^nearest /, '')];
  const generic = CHAIN_WORD.test(q);
  const byId = [...sys.sites.values()].find((s) => sys!.idOf(s) === q || `chain-${s.key}` === q);
  if (!kind && !generic && !byId) return null;
  // the burning chain's next node first, so a strike lands on something still intact
  const s = byId ?? sys.nearest((x) => (kind ? x.kind === kind : x.kind !== 'gas'))[0]?.site ?? null;
  if (s) {
    // gas stations: the forecourt (pumps under the canopy); big sites: the next intact big node
    const n = s.kind === 'gas' ? null : (s.nodes.find((m) => m.state !== GONE && m.def.big) ?? s.nodes.find((m) => m.state !== GONE) ?? null);
    const x = n ? n.ax : s.ax, z = n ? n.az : s.az;
    const y = n ? n.ay + n.spec.hy * 0.5 : s.ay + s.layout.aim.y;
    lastAim = { x, y, z };
    return { x, z, name: s.name };
  }
  if (kind === 'gas' || kind === 'custom') return null;
  const e = latticeNear(ctx).find((x) => !kind || kindOfType(x.site.type) === kind);
  if (!e) return null;
  lastAim = { x: e.site.ax, y: e.site.ay + 15, z: e.site.az };
  return { x: e.site.ax, z: e.site.az, name: e.site.name };
}

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, x: 0, z: 0, list: [] as PlaceDef[] };

registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      if (!ctx.origin) return [];
      const now = performance.now();
      const f = focusAbs(ctx);
      if (now - placeCache.t < 3000 && len2(f.x - placeCache.x, f.z - placeCache.z) < 2000) return placeCache.list;
      const out: PlaceDef[] = [];
      for (const e of latticeNear(ctx).slice(0, 10)) {
        const s = e.site;
        const k = kindOfType(s.type);
        if (!k) continue;
        const g = s.gate;
        out.push({
          id: `chain-${s.key}`, name: s.name, icon: '💥', category: 'site', feature: NAME,
          ax: g ? g.ax : s.ax, az: g ? g.az : s.az, ring: s.ring,
          arrive: g ? { heading: g.heading } : { agl: 250 },
          blurb: `${SITE_ICON[k]} ${SITE_LABEL[k].toLowerCase()} · chain-reaction site · at its gate`,
        });
      }
      placeCache.t = now;
      placeCache.x = f.x;
      placeCache.z = f.z;
      placeCache.list = out;
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── state, spawn, god menu, codex ───────────────────────────────
registerAgentState('chains', () => {
  if (!sys) return null;
  const sites = sys.nearest().slice(0, 10).map((e) => {
    const c = sys!.counts(e.site);
    return { id: sys!.idOf(e.site), kind: e.site.kind, name: e.site.name, dist: Math.round(e.dist), nodes: e.site.nodes.length, ...c, active: e.site.active };
  });
  const sh = sys.shells as { active?: number; launched?: number; bursts?: number } | null;
  const f = sys.far.stats;
  const far = {
    radius: f.radius, sites: f.sites, silhouettes: f.shown, parts: f.instances, glows: sys.glows.count, columns: sys.plumes.count,
    columnsF10: sys.plumes.stats.f10, burnt: sys.memory.size, remote: sys.remoteState(),
  };
  return { ...sys.stats, loaded: sys.stats.sites, sites, far, shells: sh ? { flying: sh.active ?? 0, launched: sh.launched ?? 0, bursts: sh.bursts ?? 0 } : null };
});

registerSpawnable({
  id: 'chain.dump',
  name: 'Fuel dump (6 tanks)',
  icon: '🛢️',
  group: 'Explosives',
  feature: NAME,
  cost: { bodies: 0, draws: 0 },
  footprint: 45,
  spawn(at, ctx) {
    if (!sys) return null;
    const p = at.position.clone();
    p.y = ctx.world.groundHeightAt(p.x, p.z);
    const s = sys.spawnDump(p, at.yaw);
    if (!s) return null;
    const S = sys;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return !s.disposed && s.nodes.some((n) => n.state !== GONE);
      },
      get position() {
        return s.disposed ? null : S.toLocal(s, 0, 0, 0, pos);
      },
      despawn: () => S.removeSite(s),
    };
  },
});

registerGodItem({
  id: 'chain.ignite', tab: 'world', section: 'Chain sites', label: 'Light the nearest chain site', icon: '🔥', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.events.emit('toast', { text: cmd(['ignite'], 'chain ignite', gctx).replace(/^error: /, '⚠️ '), ms: 2600 }),
  command: 'chain ignite nearest',
});
registerGodItem({
  id: 'chain.reset', tab: 'world', section: 'Chain sites', label: 'Rebuild burnt chain sites', icon: '♻️', feature: NAME, kind: 'button',
  onPress: () => sys?.restore(),
  command: 'chains reset',
});
registerGodItem({
  id: 'chain.go-fireworks', tab: 'world', section: 'Chain sites', label: 'Go to the fireworks factory', icon: '🎆', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.commands.run('chain go fireworks'),
  command: 'chain go fireworks',
});
registerGodItem({
  id: 'chain.go-refinery', tab: 'world', section: 'Chain sites', label: 'Go to the nearest refinery', icon: '🏭', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.commands.run('chain go refinery'),
  command: 'chain go refinery',
});
registerGodItem({
  id: 'chain.skyshow', tab: 'chaos', section: 'Chain reactions', label: 'Night sky show (fireworks factory)', icon: '🎆', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.commands.run('night; chain go fireworks air; wait 7; chain ignite fireworks; wait 1; watch chain'),
  command: 'night; chain go fireworks air; wait 7; chain ignite fireworks; watch chain',
});
registerGodItem({
  id: 'chain.burn-all', tab: 'chaos', section: 'Chain reactions', label: 'Set every chain site in view ablaze', icon: '🌋', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.events.emit('toast', { text: cmd(['burn', 'all'], 'chain burn all', gctx).replace(/^error: /, '⚠️ ').slice(0, 140), ms: 3200 }),
  command: 'chain burn all',
});
registerGodItem({
  id: 'chain.dump', tab: 'chaos', section: 'Chain reactions', label: 'Fuel dump ahead', icon: '🛢️', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.commands.run('chain dump'),
  command: 'chain dump',
});

registerCodex({
  id: 'S07',
  title: 'Chain-reaction sites',
  pitch:
    'One spark, thirty seconds of explosions. Refineries, fuel depots, fireworks factories, power plants and the gas station at every highway rest stop: hit one tank and the fire walks through the whole site, tank after tank, with burning fuel pools, flying roofs, toppling columns and collapsing cooling towers. At night the fireworks factory fills the sky. ' +
    'You see them coming from 15 km: cooling towers, flare stacks and tank farms stand on the horizon, red beacons blinking at night, and a burning site keeps a smoke column you can see for kilometres. What you burnt stays burnt.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'No new keys: shoot (J / left mouse), bomb, crash or explode (X) near one. Tab → Teleport → Sites (💥), or Tab → World → Chain sites.',
    pad: 'FIRE, bombs, crashes. GOD → Teleport → Sites (💥) or GOD → World → Chain sites.',
    phone: 'FIRE / 💥 or crash into it. ☰ GOD → Teleport → Sites (💥); 💥 pins on the Map.',
  },
  tryIt: 'chain go refinery air; wait 7; chain ignite refinery; wait 1; watch chain',
  // S07-b: the far view (night beacons + columns on the horizon): `night; chain burn all; fly viper agl 1500`
});
