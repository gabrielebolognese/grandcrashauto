/**
 * B10 · Swamp & bayou (ring 1, north-east): the live module of the swamp (def src/terrain/biomes/defs/b10-swamp.ts,
 * land src/terrain/gen/swamp.ts, wetland water src/terrain/gen/wetland.ts → O01).
 *  - mud.ts: the player's car sinks into the mud to the doors (V01 fallback) and gets swallowed when left stuck.
 *  - gasflash.ts: methane pockets bubble under the water; explosions ignite them: a fire sheet rolls over the water.
 *  - wisps.ts: after dark, pale lights lead you to the sunken riverboat (sites.ts); shot, they ignite the gas.
 * Zero cost away from the swamp (one biome-weight probe every 0.5 s).
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { noiseFor } from '../../terrain/gen/noise';
import { SWAMP_LAST, swampLand } from '../../terrain/gen/swamp';
import { wetlandAt } from '../../terrain/gen/wetland';
import '../../terrain/api';
import { CFG } from './config';
import { SwampGas } from './gasflash';
import { SwampMud } from './mud';
import { gasPocketsInRect, nearestRiverboat } from './sites';
import { SwampWisps } from './wisps';

const NAME = 'swamp';
const _f = new THREE.Vector3();

export class Swamp implements FeatureSystem {
  readonly name = NAME;
  /** swamp weight within 3 km of the camera (0..1), refreshed twice a second */
  weight = 0;
  /** the live module is awake (the swamp is near) */
  near = false;
  private weightT = 0;
  mud: SwampMud | null = null;
  gas: SwampGas | null = null;
  wisps: SwampWisps | null = null;

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    const near = () => this.near;
    this.mud = new SwampMud(ctx);
    this.gas = new SwampGas(ctx, near, (ax, az, r) => this.onBurn(ax, az, r));
    this.wisps = new SwampWisps(ctx, near, (ax, az) => {
      this.gas?.ignite(ax, az, true);
    });
  }

  /** The gas fire reached a circle (ABSOLUTE): structures there catch (the village, slice 3). */
  onBurn(_ax: number, _az: number, _r: number): void {
    /* village hook */
  }

  /** ABSOLUTE focus (player / camera). */
  here(out = _f): THREE.Vector3 {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const o = ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.weightT -= dt;
    if (this.weightT <= 0) {
      this.weightT = 0.5;
      this.weight = ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0;
      this.near = this.weight > CFG.nearWeight;
    }
    this.mud?.update(dt, this.near);
    this.gas?.update(dt);
    this.wisps?.update(dt);
  }

  dispose(): void {
    this.mud?.dispose();
    this.mud = null;
    this.gas?.dispose();
    this.gas = null;
    this.wisps?.dispose();
    this.wisps = null;
  }
}

let sys: Swamp | null = null;
let ctxRef: GameContext | null = null;
registerFeature({
  name: NAME,
  ids: ['B10'],
  // after the vehicle's update (the mud lowers the interpolated car root), before the camera
  slot: 'postVehicle',
  create: (ctx) => {
    ctxRef = ctx;
    return (sys = new Swamp(ctx));
  },
});

declare module '../../game/features' {
  interface FeatureMap {
    swamp: Swamp;
  }
}

// ─────────────────────────────── commands ───────────────────────────────

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the swamp module is not running';
    const p = S.here();
    const w = ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0;
    const seed = CONFIG.game.seed;
    const land = swampLand(noiseFor(seed), p.x, p.z, seed);
    const wet = wetlandAt(p.x, p.z);
    const o = ctx.origin.offset;
    const wi = ctx.terrain?.waterInfo?.(p.x - o.x, p.z - o.z);
    const od = ctx.terrain?.oceanDistance?.(p.x - o.x, p.z - o.z) ?? 0;
    const M = S.mud;
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'mud') {
      if (!M) return 'error: no mud module';
      return `🟫 mud: ${M.onMud ? 'ON (your wheels are in it)' : 'off'} · sunk ${M.sunk.toFixed(2)} m of ${CFG.mud.maxSink} · stuck ${M.stuckT.toFixed(1)} s (swallowed at ${CFG.mud.swallowS} s) · cars swallowed ${M.swallowed}`;
    }
    return [
      `🐊 swamp weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go swamp: ring 1, north-east)'} · wetland here ${wet ? 'yes' : 'no'}`,
      `land ${land.toFixed(2)} m · water ${wi && wi.kind !== 'none' ? `${wi.kind} ${wi.depth.toFixed(2)} m deep` : 'none'} · oceanDistance ${od.toFixed(1)} · bayou ${SWAMP_LAST.chan < 1e8 ? `${Math.round(SWAMP_LAST.chan)} m (half-width ${Math.round(SWAMP_LAST.chanW)})` : '—'} · pond ${SWAMP_LAST.pond < 2 ? `r/R ${SWAMP_LAST.pond.toFixed(2)}` : '—'}`,
      M ? `mud: ${M.onMud ? 'your wheels are in it' : 'not under you'} · sunk ${M.sunk.toFixed(2)} m · swallowed ${M.swallowed}` : '',
      S.gas ? `gas: ${S.gas.pockets.length} pockets bubbling near you · ${S.gas.burning} sheet(s) burning · ${S.gas.flashes} flashes` : '',
      S.wisps ? `wisps: ${S.wisps.phase}${S.wisps.boat ? ` → ${S.wisps.boat.name}` : ''}` : '',
      'commands: biome go swamp · swamp mud · gasflash · wisps',
    ]
      .filter(Boolean)
      .join('\n');
  },
  'swamp [mud] · B10 the swamp status: swamp weight around you, wetland water here (depth; oceanDistance > 0 on swamp water), the bayou / pond under you, the mud (sunk depth, cars swallowed) · mud = the mud state only. Mud: below 8 m/s off the roads your car settles into the mud to the doors (1.1 m) and drags; full throttle crawls it out onto firmer ground; left stuck without throttle for 10 s the swamp swallows it',
  { feature: NAME, aliases: ['bayou'] },
);

registerAgentCommand(
  'gasflash',
  (args, _raw, ctx) => {
    const S = sys;
    const G = S?.gas;
    if (!S || !G) return 'error: the swamp module is not running';
    if (!S.near) return 'error: no swamp near you (biome go swamp first: ring 1, north-east)';
    const p = S.here();
    const R = Math.max(40, Math.min(600, Number(args[0]) || 300));
    G.update(0);
    // the nearest pocket within R of you (or straight in front of you on the water)
    let best: { ax: number; az: number } | null = null;
    let bd = R * R;
    const list = gasPocketsInRect(p.x - R, p.z - R, p.x + R, p.z + R, [], 96);
    for (const q of list) {
      const d = (q.ax - p.x) ** 2 + (q.az - p.z) ** 2;
      if (d < bd && d > 25 * 25) {
        bd = d;
        best = q;
      }
    }
    if (!best) return `error: no gas pocket under the water within ${R} m (swamp water only: try the bayou or a lagoon)`;
    if (!G.ignite(best.ax, best.az, true)) return 'error: that pocket is not under water';
    const d = Math.sqrt(bd);
    const L = G.lastFlash;
    return `🔥 swamp gas ignites ${Math.round(d)} m away: a blue-orange fire sheet rolls across the water ${L ? Math.round(L.R) : 200} m in 3 s, setting the banks and every stilt house it reaches alight`;
  },
  'gasflash [r] · B10 ignite the nearest swamp-gas pocket (within r m, default 300) under the swamp water: a methane whump, then a fire sheet (methane-blue foot, orange tongues) rolls across the water surface 150–250 m in ~3 s, clipped to the water, then burns on along its edge: D05 fire seeds on the banks it reaches, stilt houses and reeds catch, floating fuel fires; slow-mo when you are close. Any explosion, beam or lightning over the swamp within ~45 m of a pocket does the same',
  { feature: NAME, aliases: ['swampgas'] },
);

registerAgentCommand(
  'wisps',
  (args) => {
    const W = sys?.wisps;
    if (!sys || !W) return 'error: the swamp module is not running';
    const a0 = (args[0] ?? 'on').toLowerCase();
    if (a0 === 'off' || a0 === 'stop') {
      W.stop();
      return '✨ the wisps go out';
    }
    if (a0 === 'info' || a0 === 'status') {
      const p = sys.here();
      const b = W.boat ?? nearestRiverboat(p.x, p.z, CFG.wisps.boatReach);
      return `✨ wisps ${W.phase}${W.forced ? ' (forced)' : ''} · popped ${W.popped} · reached their wreck ${W.arrivals}× · ${b ? `${b.name} ${Math.round(Math.sqrt((b.x - p.x) ** 2 + (b.z - p.z) ** 2))} m away` : 'no riverboat within reach'}`;
    }
    if (!sys.near) return 'error: no swamp near you (biome go swamp first)';
    return W.spawn(true);
  },
  'wisps [on|off|info] · B10 the will-o\'-the-wisps: eight pale blue lights drift ~70 m ahead of you over the water (they come out by themselves after dark in the swamp). Follow them: they drift on while you are within ~55 m, wait when you fall behind, come back if you lose them, and always lead to the nearest sunken riverboat, where they swirl up around the wreck and go out. Shoot one (bullet / blast / beam) and it pops into a flash that ignites the swamp gas under it',
  { feature: NAME, aliases: ['wisp'] },
);

// ─────────────────────────────── state ───────────────────────────────

registerAgentState(NAME, () => {
  const S = sys;
  if (!S) return { on: false };
  const M = S.mud;
  return {
    near: S.near,
    weight: Math.round(S.weight * 100) / 100,
    mud: M ? { on: M.onMud, sunk: Math.round(M.sunk * 100) / 100, stuck: Math.round(M.stuckT * 10) / 10, swallowing: M.swallowT !== 0, swallowed: M.swallowed } : null,
    gas: S.gas ? { pockets: S.gas.pockets.length, burning: S.gas.burning, flashes: S.gas.flashes } : null,
    wisps: S.wisps ? { phase: S.wisps.phase, popped: S.wisps.popped, arrivals: S.wisps.arrivals, boat: S.wisps.boat?.name ?? null } : null,
  };
});

// ─────────────────────────────── God → World → Swamp ───────────────────────────────

for (const it of [
  { id: 'go', label: 'Swamp & bayou', icon: '🐊', cmd: 'biome go swamp' },
  { id: 'gas', label: 'Ignite the swamp gas', icon: '🔥', cmd: 'gasflash' },
  { id: 'wisps', label: 'Wisps: follow the lights', icon: '✨', cmd: 'wisps' },
]) {
  registerGodItem({
    id: `swamp.${it.id}`,
    tab: 'world',
    section: 'Swamp',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = ctx.commands.exec(it.cmd);
      ctx.events.emit('toast', { text: out.split('\n').pop()!.slice(0, 120), ms: 2600 });
    },
  });
}

registerCodex({
  id: 'B10',
  title: 'Swamp & bayou',
  pitch: 'Foggy cypress water, sucking mud and swamp gas that burns on the water. North-east past the farmland the ground sinks into a drowned forest: bald cypresses with grey moss curtains stand in dark green water on their knees, bayous wind between them, lily pads and duckweed on the still water, fishing shacks on stilts, mist on the water morning and night, fireflies after dark. Drive off the road and the mud takes your car: it settles to the doors, and left there it is swallowed. Methane bubbles under the water: any explosion over it lights a blue-orange fire sheet that rolls 200 m across the swamp. After dark pale wisps drift between the cypresses — follow them to the sunken riverboat, or shoot one.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Swamp (or Tab → World → Swamp). Drive off the levee road into the mud: below 8 m/s the car sinks; floor it (W + Shift) to crawl out onto firmer ground.',
    pad: 'No new buttons: GOD → Teleport → Biomes → Swamp. Full throttle crawls a stuck car out of the mud.',
    phone: 'No new buttons: ☰ GOD → Teleport → Biomes → Swamp. Hold GAS to crawl a stuck car out of the mud.',
  },
  tryIt: 'time 22:00; biome go swamp; wait 4; gasflash',
});
