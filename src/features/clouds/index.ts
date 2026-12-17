/**
 * F17 · Fly through clouds (T7, moved from T3): the commands, agent state, god items and Codex entry of the env
 * module's cloud flight (src/world/env/cloudFlight.ts, CloudDeck.ts, Clouds.ts). The work happens in the env; this
 * feature only exposes it (`clouds …`, `gca.json().features.clouds`, Tab → Time & Weather → Clouds).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { CloudDeck, DeckMode } from '../../world/env/CloudDeck';
import type { CloudFlight } from '../../world/env/cloudFlight';
import type { Clouds } from '../../world/env/Clouds';

const NAME = 'clouds';

interface EnvClouds {
  readonly cloudFlight?: CloudFlight | null;
  readonly cloudDeck?: CloudDeck | null;
  readonly cloudField?: Clouds | null;
}

let ctxRef: GameContext | null = null;

class CloudsFeature implements FeatureSystem {
  readonly name = NAME;
  constructor(readonly ctx: GameContext) {
    ctxRef = ctx;
  }
  init(): void {}
}

registerFeature({ name: NAME, ids: ['F17'], slot: 'fx', create: (ctx) => new CloudsFeature(ctx) });

function env(ctx: GameContext): EnvClouds {
  return ctx.env as unknown as EnvClouds;
}

const _p = new THREE.Vector3();

function status(ctx: GameContext): Record<string, unknown> {
  const e = env(ctx);
  const f = e.cloudFlight;
  const d = e.cloudDeck;
  const c = e.cloudField;
  return {
    inside: f ? Math.round(f.state.inside * 100) / 100 : 0,
    near: f ? Math.round(f.state.near * 100) / 100 : 0,
    kind: f?.state.kind ?? null,
    depth: f ? Math.round(f.state.depth * 100) / 100 : 0,
    holes: (c?.blastHoles ?? 0) + (d?.holeCount ?? 0),
    deck: d ? { mode: d.mode, on: d.mesh.visible, fade: Math.round(d.fade * 100) / 100, bottom: d.bottom, top: Math.round(d.topLevel), skimming: d.skimming, wake: d.wakeCount } : null,
    carved: c?.carved ?? 0,
    cells: c?.cellCount ?? 0,
    cellsAuto: f?.cellsAuto ?? true,
    tunnels: f?.stats.tunnels ?? 0,
    flashes: f?.stats.flashes ?? 0,
    severeDrops: f?.stats.severe ?? 0,
  };
}

function parseXZ(ctx: GameContext, w: string[]): { x: number; z: number } {
  const o = ctx.origin.offset;
  const x = parseFloat(w[0] ?? '');
  const z = parseFloat(w[1] ?? '');
  if (Number.isFinite(x) && Number.isFinite(z)) return { x: x - o.x, z: z - o.z };
  // "here": ahead of the camera so you see it (a cell 2.5 km ahead, a hole 300 m ahead)
  const cam = ctx.engine.camera;
  const fwd = cam.getWorldDirection(_p);
  const l = Math.sqrt(fwd.x * fwd.x + fwd.z * fwd.z) || 1;
  const ahead = w.includes('near') || w.includes('on') ? 0 : 1;
  return { x: cam.position.x + (fwd.x / l) * 2500 * ahead, z: cam.position.z + (fwd.z / l) * 2500 * ahead };
}

const DOC =
  'clouds [status | deck on|off|auto | cell here|<X> <Z>|clear|auto|off | hole here [radius] | tunnel] — F17 fly through clouds: status {inside, kind cumulus|cell|deck, depth, holes, deck, carved, cells}; deck = the sea of clouds (a stratocumulus slab 1,050–1,300 m: auto on overcast skies, on, off; skim its top to cut a wake); cell = a 3–5 km cumulonimbus tower (here = 2.5 km ahead of the camera, or at ABSOLUTE X Z) lit by lightning inside, violent turbulence; clear / auto / off = the storm cells (auto = they follow the storm); hole = punch a hole (default 200 m) in the clouds / deck 300 m ahead. Fly through a cumulus fast: wisps, droplets, bumps, a tunnel left behind';

function cmd(args: string[], _raw: string, ctx: GameContext): string {
  const e = env(ctx);
  const f = e.cloudFlight;
  const d = e.cloudDeck;
  const c = e.cloudField;
  if (!f || !d || !c) return 'error: the clouds are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(status(ctx));
  if (sub === 'deck' || sub === 'sea') {
    const m = (w[0] ?? 'on') as DeckMode;
    if (m !== 'on' && m !== 'off' && m !== 'auto') return `error: clouds deck on|off|auto`;
    d.mode = m;
    return m === 'on' ? `☁️ the sea of clouds forms: a slab from ${d.bottom} to ${d.top} m (climb through it, skim its top)` : m === 'off' ? '☁️ the sea of clouds clears' : '☁️ the sea of clouds follows the weather (overcast skies)';
  }
  if (sub === 'cell' || sub === 'cells' || sub === 'storm') {
    if (w[0] === 'clear' || w[0] === 'none') {
      c.clearCells();
      return '⛈️ storm cells cleared';
    }
    if (w[0] === 'auto') {
      f.cellsAuto = true;
      return '⛈️ storm cells follow the storm again';
    }
    if (w[0] === 'off') {
      f.cellsAuto = false;
      c.clearCells();
      return '⛈️ storm cells off';
    }
    const p = parseXZ(ctx, w[0] === 'here' ? w.slice(1) : w);
    c.spawnCell(p.x, p.z);
    f.cellsAuto = false;
    const o = ctx.origin.offset;
    return `⛈️ a cumulonimbus tower rises at ${Math.round(p.x + o.x)} ${Math.round(p.z + o.z)}: 3–5 km tall, lightning inside, violent turbulence (fly into it)`;
  }
  if (sub === 'hole') {
    const r = parseFloat(w.find((x) => /^\d/.test(x)) ?? '200');
    const cam = ctx.engine.camera;
    const fwd = cam.getWorldDirection(_p);
    const p = cam.position.clone().addScaledVector(fwd, 300);
    c.addBlastHole(p, Math.max(20, Math.min(2500, r)), 90);
    if (d.near(p, r)) d.addHole(p, Math.max(20, Math.min(2500, r)), 90);
    return `☁️ a ${Math.round(r)} m hole opens 300 m ahead (heals in 90 s)`;
  }
  return `error: clouds ${sub}? (${DOC})`;
}

registerAgentCommand('clouds', cmd, DOC, { feature: NAME, aliases: ['cloud'] });
registerAgentState('clouds', (ctx) => status(ctx));

const say = (text: string) => ctxRef?.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
const run = (c: string) => {
  if (ctxRef) say(ctxRef.commands.exec(c));
};

registerGodItem({
  id: 'clouds.deck',
  tab: 'time',
  section: 'Clouds',
  label: 'Sea of clouds',
  icon: '☁️',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'auto', label: 'Auto' },
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ],
  get: () => (ctxRef ? (env(ctxRef).cloudDeck?.mode ?? 'auto') : 'auto'),
  set: (v) => run(`clouds deck ${String(v)}`),
  command: 'clouds deck on',
});
registerGodItem({ id: 'clouds.cell', tab: 'time', section: 'Clouds', label: 'Spawn storm cell here', icon: '⛈️', feature: NAME, kind: 'button', command: 'clouds cell here', onPress: () => run('clouds cell here') });
registerGodItem({ id: 'clouds.clearCells', tab: 'time', section: 'Clouds', label: 'Clear storm cells', icon: '🌤️', feature: NAME, kind: 'button', command: 'clouds cell clear', onPress: () => run('clouds cell clear') });

registerCodex({
  id: 'F17',
  title: 'Flying through clouds',
  pitch:
    'Punch through a cloud and leave a tunnel. Surf the sea of clouds. Fly at a cumulus fast and wisps start streaming past the canopy, faster and faster, then you are inside: the light goes soft, grey at the base and bright toward the top, droplets bead on the windscreen, the plane bumps in the turbulence. Burst out the other side and the cloud keeps a tunnel where you went through, healing for a minute. On overcast days climb through the grey deck into a dazzling sea of clouds and skim its top: your belly cuts a wake. Storm cells are towers 3–5 km tall, black inside, lit from within by lightning, hail rattling on the airframe, violent turbulence and sudden drops (helicopters and the flying hero get bumped too). Explosions blow holes in clouds; a nuke punches a ring through the whole deck.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Just fly through clouds. Tab → Time & Weather → Clouds: Sea of clouds auto/on/off, Spawn storm cell here.',
    pad: 'Automatic; GOD → Time & Weather → Clouds.',
    phone: 'Automatic; ☰ GOD → Time & Weather → Clouds.',
  },
  tryIt: 'weather overcast; clouds deck on; fly airliner agl 900; climb; cam chase',
});
