/**
 * T3 · W07 · Biome skies & perpetual night — the god-menu / video-maker side of env's sky overrides
 * (src/world/env/skyOverride.ts does the work inside the Environment). Some lands bring their own sky regardless of the
 * clock: the Neon Realm is eternal night (retro sun, ringed planet), the Storm Realm a black storm with constant
 * lightning, the Volcanic Lands a red ash sky, the tundra aurora curtains. Here: `biomesky` commands, God → Time &
 * Weather → Sky (Auto / World only / force a preset), Teleport → Biomes "<sky> border" places (3 km outside the realm,
 * 300 m up, facing in), the HUD toast when a forced / pushed sky takes over, gca.json().features.sky, Codex W07.
 */
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { BIOMES, biomeIndexOf } from '../../terrain/biomes/registry';
import { biomeSearchKm, newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { hasSkyPreset, skyPreset, skyPresetIds, type SkyOverride, type SkyOverrideHandle } from '../../world/env/skyOverride';
import { len2 } from '../../core/math';

const NAME = 'biomesky';

const bearing = (dx: number, dz: number) => ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const r2 = (x: number) => Math.round(x * 100) / 100;

/** The env's sky runtime (duck-typed: the Environment owns it). */
function runtime(ctx: GameContext): SkyOverride | null {
  return (ctx.env as unknown as { skyOverride?: SkyOverride }).skyOverride ?? null;
}

function playerAbs(ctx: GameContext): { x: number; z: number } {
  const p = playerPose(ctx).position;
  const o = ctx.origin.offset;
  return { x: p.x + o.x, z: p.z + o.z };
}

// ─────────────────────────────── the system: toasts ───────────────────────────────

class BiomeSkySystem implements FeatureSystem {
  readonly name = NAME;
  private offs: (() => void)[] = [];
  /** Handles pushed by the `biomesky push` command, per preset. */
  readonly pushed = new Map<string, SkyOverrideHandle>();

  constructor(readonly ctx: GameContext) {}

  init(): void {
    this.offs.push(
      this.ctx.events.on('skyOverride', (e) => {
        // the biome title card (W02) already announces realms; forced / pushed skies get a toast
        if (this.ctx.game.state !== 'driving') return;
        if (e.dominant && e.source !== 'biome') this.ctx.events.emit('toast', { text: `${e.label ?? e.dominant} · the sky takes over`, ms: 2200 });
        else if (!e.dominant && e.previous && CONFIG.env.skyOverride.force !== 'auto') this.ctx.events.emit('toast', { text: '🌍 World sky', ms: 1600 });
      }),
    );
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    const env = this.ctx.env;
    for (const h of this.pushed.values()) env.releaseSkyOverride?.(h, 1);
    this.pushed.clear();
  }
}

let sys: BiomeSkySystem | null = null;
registerFeature({ name: NAME, ids: ['W07'], slot: 'fx', create: (ctx) => (sys = new BiomeSkySystem(ctx)) });

// ─────────────────────────────── borders: where a sky realm begins ───────────────────────────────

const MIX = newBiomeMix();

/**
 * Biome indices whose sky is `presetId`: the shared preset, or an inline biome sky with the preset's signature sky
 * feature (B08 arctic's own sky has the aurora curtains → the aurora border).
 */
function biomesOf(ctx: GameContext, presetId: string): number[] {
  const rt = runtime(ctx);
  const P = skyPreset(presetId);
  if (!rt || !P) return [];
  const sig = Object.entries(P.features ?? {}).filter(([, w]) => (w ?? 0) > 0).map(([k]) => k);
  const out: number[] = [];
  for (const b of rt.biomeSkies()) {
    const fx = (rt.presetOf(b.sky)?.features ?? {}) as Record<string, number | undefined>;
    if (b.sky === presetId || (b.sky.startsWith('biome.') && sig.some((k) => (fx[k] ?? 0) > 0))) out.push(biomeIndexOf(b.biome));
  }
  return out.filter((i) => i >= 0);
}

function realmWeight(ax: number, az: number, idx: number[]): number {
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  let w = 0;
  for (const i of idx) w += weightOf(m, i);
  return w;
}

/**
 * The nearest realm border of a sky preset from an ABSOLUTE point: the realm's nearest site (W02 findBiome), then a
 * bisection on the realm weight along the line to you; the start point is `outside` m beyond the border on your side,
 * facing in. ABSOLUTE result.
 */
function borderOf(ctx: GameContext, presetId: string, ax: number, az: number, outside = 3000): { ax: number; az: number; heading: number; dist: number; biome: string } | null {
  const idx = biomesOf(ctx, presetId);
  if (!idx.length) return null;
  let best: { ax: number; az: number; d: number; key: string } | null = null;
  for (const i of idx) {
    const key = BIOMES[i].key;
    const s = ctx.terrain?.findBiome?.(key, ax, az, biomeSearchKm());
    if (!s) continue;
    const d = len2(s.ax - ax, s.az - az);
    if (!best || d < best.d) best = { ax: s.ax, az: s.az, d, key };
  }
  if (!best) return null;
  let ox = ax;
  let oz = az;
  // already inside: walk away from the site until outside (≤ 300 km)
  let dx = ax - best.ax;
  let dz = az - best.az;
  let len = len2(dx, dz);
  if (len < 1) {
    dx = 1;
    dz = 0;
    len = 1;
  }
  dx /= len;
  dz /= len;
  if (realmWeight(ox, oz, idx) >= 0.5) {
    let t = 0;
    while (t < 300000 && realmWeight(ax + dx * t, az + dz * t, idx) >= 0.5) t += 2000;
    ox = ax + dx * t;
    oz = az + dz * t;
  }
  // bisect site (inside) → o (outside)
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 32; i++) {
    const m = 0.5 * (lo + hi);
    if (realmWeight(best.ax + (ox - best.ax) * m, best.az + (oz - best.az) * m, idx) >= 0.5) lo = m;
    else hi = m;
  }
  const bx = best.ax + (ox - best.ax) * hi;
  const bz = best.az + (oz - best.az) * hi;
  let ux = ox - best.ax;
  let uz = oz - best.az;
  const ul = len2(ux, uz) || 1;
  ux /= ul;
  uz /= ul;
  const sx = bx + ux * outside;
  const sz = bz + uz * outside;
  return { ax: sx, az: sz, heading: bearing(-ux, -uz), dist: len2(sx - ax, sz - az), biome: best.key };
}

const BORDER_PRESETS = ['neon', 'storm', 'volcanic', 'aurora'];
const borderCache: { x: number; z: number; list: PlaceDef[] } = { x: NaN, z: NaN, list: [] };

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin || !ctx.terrain?.findBiome) return [];
  const p = playerAbs(ctx);
  if (borderCache.list.length && len2(p.x - borderCache.x, p.z - borderCache.z) < 20000) return borderCache.list;
  const out: PlaceDef[] = [];
  for (const id of BORDER_PRESETS) {
    let b: ReturnType<typeof borderOf> = null;
    try {
      b = borderOf(ctx, id, p.x, p.z);
    } catch {
      b = null;
    }
    if (!b) continue;
    const label = skyPreset(id)?.label ?? id;
    out.push({
      id: `sky.${id}-border`,
      name: `${label.replace(/^\S+\s/, '')} border`,
      icon: label.split(' ')[0] ?? '🌌',
      category: 'biome',
      feature: NAME,
      ax: b.ax,
      az: b.az,
      blurb: `3 km outside the ${b.biome} sky, 300 m up, facing in · ${km(b.dist)} away`,
      arrive: { agl: 300, speed: 250, heading: Math.round(b.heading) },
    });
  }
  borderCache.x = p.x;
  borderCache.z = p.z;
  borderCache.list = out;
  return out;
}, { feature: NAME }));

// ─────────────────────────────── video-maker commands ───────────────────────────────

function status(ctx: GameContext): Record<string, unknown> {
  const env = ctx.env;
  const rt = runtime(ctx);
  return {
    dominant: env.sky?.dominant ?? null,
    weights: rt?.weightsRounded() ?? {},
    total: r2(env.sky?.total ?? 0),
    night: r2(env.nightFactor),
    clockHours: r2(env.clockHours ?? 0),
    stormEffective: r2(env.stormEffective ?? env.weather?.storm ?? 0),
    lightningRate: r2(env.lightningRate ?? 1),
    force: CONFIG.env.skyOverride.force,
    pushed: rt?.handleCount() ?? 0,
  };
}

// T4 hook (W07 presets): agent words and setForce are lowercased; camelCase ids (impactWinter, meteorSky, bloodRed) resolve
function presetId(s: string): string {
  if (hasSkyPreset(s)) return s;
  const l = String(s ?? '').toLowerCase();
  return skyPresetIds().find((id) => id.toLowerCase() === l) ?? s;
}

function setForce(v: string): string {
  const s = String(v ?? '').toLowerCase().trim();
  const val = s === '' || s === 'none' || s === 'auto' ? 'auto' : s === 'off' || s === 'world' ? 'off' : presetId(s); // T4 hook (W07 presets)
  if (val !== 'auto' && val !== 'off' && !hasSkyPreset(val)) return `error: no sky preset "${s}" (${skyPresetIds().join(', ')}, auto, off)`;
  CONFIG.env.skyOverride.force = val;
  return val;
}

function biomeskyCmd(args: string[], _raw: string, ctx: GameContext): string {
  const sub = args[0] ?? 'status';
  const env = ctx.env;
  if (sub === 'status') return JSON.stringify(status(ctx));
  if (sub === 'list') {
    const rt = runtime(ctx);
    const presets = skyPresetIds().map((id) => `${id} (${skyPreset(id)?.mode ?? 'tint'}) ${skyPreset(id)?.label ?? ''}`.trim());
    const biomes = rt?.biomeSkies().map((b) => `${b.biome} → ${b.sky}`) ?? [];
    return `presets: ${presets.join(' · ')}\nbiome skies: ${biomes.join(' · ') || 'none'}`;
  }
  if (sub === 'force') {
    const r = setForce(args[1] ?? 'auto');
    if (r.startsWith('error')) return r;
    return r === 'auto' ? 'sky: auto (biome skies, world clock elsewhere)' : r === 'off' ? 'sky: world only (no biome skies)' : `sky forced: ${skyPreset(r)?.label ?? r} (crossfade ~3 s; biomesky force auto to hand back)`;
  }
  if (sub === 'push') {
    const id = presetId(args[1] ?? ''); // T4 hook (W07 presets)
    if (!hasSkyPreset(id)) return `error: biomesky push <${skyPresetIds().join('|')}> [weight 0..1] [fade s]`;
    const w = args[2] !== undefined ? parseFloat(args[2]) : 1;
    const f = args[3] !== undefined ? parseFloat(args[3]) : 3;
    if (!Number.isFinite(w) || !Number.isFinite(f)) return 'error: biomesky push <preset> [weight 0..1] [fade s]';
    const prev = sys?.pushed.get(id);
    if (prev) env.releaseSkyOverride?.(prev, f);
    const h = env.pushSkyOverride?.(id, Math.max(0, Math.min(1, w)), Math.max(0.1, f)) ?? null;
    if (!h) return 'error: sky overrides unavailable';
    sys?.pushed.set(id, h);
    return `pushed ${id} at ${r2(w)} over ${r2(f)} s (biomesky release ${id})`;
  }
  if (sub === 'release') {
    const id = args[1] === undefined || args[1] === 'all' ? 'all' : presetId(args[1]); // T4 hook (W07 presets)
    const f = args[2] !== undefined ? parseFloat(args[2]) : 3;
    const fade = Number.isFinite(f) ? Math.max(0.1, f) : 3;
    let n = 0;
    if (sys) {
      for (const [k, h] of [...sys.pushed]) {
        if (id !== 'all' && k !== id) continue;
        env.releaseSkyOverride?.(h, fade);
        sys.pushed.delete(k);
        n++;
      }
    }
    if (id !== 'all' && !n) n = runtime(ctx)?.releasePreset(id, fade) ?? 0;
    return n ? `released ${id === 'all' ? `${n} override(s)` : id} over ${r2(fade)} s` : `error: nothing pushed for ${id}`;
  }
  if (sub === 'border' || sub === 'demo' || sub === 'go') {
    const id = args[1] && !/^\d/.test(args[1]) ? presetId(args[1]) : 'neon'; // T4 hook (W07 presets)
    if (!hasSkyPreset(id)) return `error: biomesky ${sub} <${BORDER_PRESETS.join('|')}>`;
    const p = playerAbs(ctx);
    const b = borderOf(ctx, id, p.x, p.z);
    if (!b) return `error: no biome with the ${id} sky within ${Math.round(biomeSearchKm())} km`;
    if (sub === 'border') return `${id} border start: ${Math.round(b.ax)} ${Math.round(b.az)} (absolute) · heading ${Math.round(b.heading)}° · ${km(b.dist)} away · ${b.biome}`;
    // TRY IT: world noon, a jet 3 km outside the border at 300 m heading in at 250 m/s → day to eternal night
    if (sub === 'demo') env.setTime?.(12);
    const jet = args.find((a) => ['wraith', 'viper', 'hammerhead', 'bizjet', 'jet', 'prop'].includes(a)) ?? 'wraith';
    const r = ctx.commands.run(`fly ${jet} at ${Math.round(b.ax)} ${Math.round(b.az)} agl 300 speed 250 heading ${Math.round(b.heading)}`);
    return `${sub === 'demo' ? 'world noon · ' : ''}${r} · the ${id} border is 3 km ahead`;
  }
  return 'error: biomesky status | list | force <preset|auto|off> | push <preset> [w] [fadeS] | release <preset|all> [fadeS] | border|go|demo [preset]';
}

registerAgentCommand(
  'biomesky',
  biomeskyCmd,
  'biomesky [status] · {dominant, weights, night, clockHours, stormEffective} · biomesky force neon|storm|volcanic|aurora|auto|off (any registered preset; anywhere) · biomesky push <preset> [weight 0..1] [fadeS] / release <preset|all> [fadeS] · biomesky list · biomesky border|go|demo [preset] (a jet 3 km outside the realm, 300 m up, heading in; demo = world noon first)',
  { feature: NAME },
);

// H07 (asked by T8): cloud holes. `cloudhole [r] [seconds]` above the player · `cloudhole at <x> <z> [r] [s]` · `clear`.
type HoleEnv = { cloudHole?(ax: number, az: number, r: number, s: number): void; cloudHoles?(clear?: boolean): { x: number; z: number; r: number }[] };
registerAgentCommand(
  'cloudhole',
  (args, _raw, ctx) => {
    const env = ctx.env as unknown as HoleEnv;
    if (!env.cloudHole || !env.cloudHoles) return 'error: no cloud layer';
    if (args[0] === 'clear') {
      env.cloudHoles(true);
      return 'cloud holes closed';
    }
    if (args[0] === 'status' || args[0] === 'list') return JSON.stringify(env.cloudHoles());
    let ax: number, az: number, rest: string[];
    if (args[0] === 'at') {
      ax = Number(args[1]);
      az = Number(args[2]);
      rest = args.slice(3);
      if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: cloudhole at <x> <z> [radius] [seconds] (absolute)';
    } else {
      const p = playerPose(ctx).position;
      const o = ctx.origin?.offset;
      ax = p.x + (o?.x ?? 0);
      az = p.z + (o?.z ?? 0);
      rest = args;
    }
    const r = Math.max(50, Number(rest[0]) || 450);
    const s = Math.max(1, Number(rest[1]) || 60);
    env.cloudHole(ax, az, r, s);
    return `cloud hole r ${Math.round(r)} m at ${Math.round(ax)} ${Math.round(az)} (absolute), closes over ${Math.round(s)} s`;
  },
  'cloudhole [radius 450] [seconds 60] (a cloud-free disc above the player: blasts open in ~1 s, rim clouds shoved out, knits shut) · cloudhole at <x> <z> [r] [s] (absolute) · cloudhole status | clear',
  { feature: NAME },
);

registerAgentState('sky', (ctx) => {
  const s = status(ctx);
  return { dominant: s.dominant, weights: s.weights, night: s.night, stormEffective: s.stormEffective, force: s.force };
});

// ─────────────────────────────── God → Time & Weather → Sky ───────────────────────────────

registerGodItem({
  id: 'biomesky.mode',
  tab: 'time',
  section: 'Sky',
  label: 'Sky',
  icon: '🌌',
  feature: NAME,
  kind: 'choice',
  // a getter: presets registered later (G10 moods, F16 eclipse, E08/E09) show up too
  get options() {
    return [
      { value: 'auto', label: '🌍 Auto (biome skies)' },
      { value: 'off', label: '☀️ World only' },
      ...skyPresetIds().map((id) => ({ value: id, label: skyPreset(id)?.label ?? id })),
    ];
  },
  get: () => CONFIG.env.skyOverride.force,
  set: (v) => {
    setForce(String(v ?? 'auto'));
  },
  command: 'biomesky force <preset>|auto|off',
});

registerGodItem({
  id: 'biomesky.demo',
  tab: 'time',
  section: 'Sky',
  label: 'Fly into eternal night (neon border, noon)',
  icon: '🛩️',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    const ctx = sys?.ctx;
    if (!ctx) return;
    const r = biomeskyCmd(['demo', 'neon'], 'biomesky demo neon', ctx);
    if (r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
  },
  command: 'biomesky demo neon',
});

// ─────────────────────────────── Codex ───────────────────────────────

registerCodex({
  id: 'W07',
  title: 'Biome skies',
  pitch: 'Some lands bring their own sky: cross into the Neon Realm and it is night forever. A striped synthwave sun sits on the horizon, a ringed magenta planet hangs in the north, square stars come out and every window and neon edge below lights up, while the world clock still says noon. The Storm Realm turns the sky slate black with rain and lightning three times as often, the Volcanic Lands burn under a swollen red sun and an ash deck lit from below, the tundra gets aurora curtains. Fly back out and the day returns through a dusk.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Automatic · Tab → Time & Weather → Sky: Auto / World only / force Neon, Storm, Volcanic, Aurora',
    pad: 'Automatic · GOD → Time & Weather → Sky',
    phone: 'Automatic · ☰ GOD → Time & Weather → Sky (no HUD button)',
  },
  tryIt: 'biomesky demo neon',
});
