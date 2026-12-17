/**
 * E07 · Lava meets the sea (T4): pour lava anywhere. It flows downhill (steepest descent of the live terrain), crusts
 * over and cools to black basalt, burns forests, cars and buildings in its way, and where it reaches the sea or a lake
 * the water explodes into steam, throws black spatter and glowing bombs, glows and boils, and a new black delta grows
 * seaward that you can drive onto. Tab → Spawn → Volcano → Lava flow (U repeats); E01 eruptions leak flank flows in
 * their waning stage; `lava …` command; Codex E07. API: ctx.features.lava (LavaSystem).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import type { EruptionSystem } from '../eruption/Eruption';
import { LAVA } from './config';
import { LavaSystem } from './LavaSystem';

let sys: LavaSystem | null = null;

declare module '../../game/features' {
  interface FeatureMap {
    lava: LavaSystem;
  }
}

registerFeature({
  name: 'lava',
  ids: ['E07'],
  slot: 'fx',
  order: 4, // after E01 (order 3): its puffs + bombs exist
  create(ctx: GameContext) {
    sys = new LavaSystem(ctx);
    return sys;
  },
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();

/** The crosshair point (camera ray → physics, else a terrain march), LOCAL. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  _o.copy(cam.position);
  let dist = -1;
  try {
    const hit = ctx.physics.raycast(_o, _d, 3000);
    if (hit) dist = hit.toi;
  } catch {
    dist = -1;
  }
  if (dist < 0) {
    for (let s = 20; s < 4000; s += 20) {
      _e.copy(_o).addScaledVector(_d, s);
      if (_e.y <= ctx.world.groundHeightAt(_e.x, _e.z)) {
        dist = s;
        break;
      }
    }
  }
  if (dist < 0) dist = 300;
  return out.copy(_o).addScaledVector(_d, dist);
}

const num = (s: string | undefined): number => (s === undefined ? NaN : Number(s));

/** `lava island`: a rate-2 source 600 m uphill of the sea on the nearest volcanic island (raised if none), you hover over the coast. */
function lavaIsland(ctx: GameContext, S: LavaSystem): string {
  const er = ctx.features.eruption as unknown as EruptionSystem | undefined;
  if (!er) return 'error: needs E01 (eruption) for the volcanic island';
  const off = ctx.origin.offset;
  const c = ctx.engine.camera.position;
  const cx = c.x + off.x, cz = c.z + off.z;
  let rec = er.volcanoes(cx, cz, 40000).find((r) => r.island) ?? null;
  if (!rec) {
    const spot = er.seaSpot();
    rec = spot ? er.raise(spot.ax, spot.az, 'island') : null;
  }
  if (!rec) return 'error: no volcanic island within 40 km and no sea to raise one';
  // the shore facing you
  const a = Math.atan2(cx - rec.ax, cz - rec.az);
  const sx = Math.sin(a), sz = Math.cos(a);
  let shore = -1;
  for (let d = rec.craterR * 1.2; d < rec.coneR * 2.2; d += 30) {
    const w = ctx.terrain?.waterInfo?.(rec.ax + sx * d - off.x, rec.az + sz * d - off.z);
    if (w && w.kind !== 'none' && w.depth > 0.6) {
      shore = d;
      break;
    }
  }
  if (shore < 0) shore = rec.coneR;
  const ds = Math.max(rec.craterR * 1.15, shore - 600);
  const src = S.pour(rec.ax + sx * ds, rec.az + sz * ds, 2, 120, 'island');
  if (!src) return 'error: lava not ready';
  // hover 250 m up, 900 m out to sea, facing the island
  const hx = rec.ax + sx * (shore + 900), hz = rec.az + sz * (shore + 900);
  const heading = Math.round((((Math.atan2(-sx, sz) * 180) / Math.PI) + 360) % 360);
  void ctx.commands.run(`become heli.mantis; teleport at ${Math.round(hx)} ${Math.round(hz)} agl 250 heading ${heading}`);
  return `ok: lava on ${rec.name}: source at ${Math.round(src.ax)} ${Math.round(src.az)}, ${Math.round(shore - ds)} m above the sea (rate 2, 120 s); hovering off the coast`;
}

export const LAVA_DOC =
  'lava <here|crosshair|<X> <Z>> [rate 0.3..3] [seconds 10..300] · lava island (a rate-2 flow on a volcanic island, you hover off its coast) · ' +
  'lava stop [last|now] · lava clear · lava status → {sources, lobes, frontKm, steamBlasts, newLandM2, basaltRows, chunks, b09Contact}';

function lavaCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S || !S.mesh) return 'error: lava not ready';
  const a0 = args[0] ?? 'crosshair';
  if (a0 === 'status') return `ok: ${JSON.stringify({ ...S.status(), fronts: S.fronts() })}`;
  if (a0 === 'stop') {
    const n = S.stop(args[1] !== 'last', args[1] === 'now');
    return n ? `ok: ${n} source${n > 1 ? 's' : ''} stopped (the fronts creep on, then cool)` : 'ok: no lava flowing';
  }
  if (a0 === 'clear') {
    S.clearAll();
    return 'ok: lava cleared (deltas stay until a world restore)';
  }
  if (a0 === 'island' || a0 === 'sea') return lavaIsland(ctx, S);
  const off = ctx.origin.offset;
  let ax: number, az: number, rest: string[];
  if (a0 === 'here' || a0 === 'me') {
    const p = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    ax = p.x + off.x;
    az = p.z + off.z;
    rest = args.slice(1);
  } else if (a0 === 'crosshair' || a0 === 'aim') {
    crosshair(ctx, _e);
    ax = _e.x + off.x;
    az = _e.z + off.z;
    rest = args.slice(1);
  } else if (Number.isFinite(num(args[0])) && Number.isFinite(num(args[1]))) {
    ax = num(args[0]);
    az = num(args[1]);
    rest = args.slice(2);
  } else return `error: ${LAVA_DOC}`;
  const rate = Number.isFinite(num(rest[0])) ? num(rest[0]) : LAVA.rate;
  const secs = Number.isFinite(num(rest[1])) ? num(rest[1]) : LAVA.seconds;
  const s = S.pour(ax, az, rate, secs, 'command');
  if (!s) return 'error: lava not ready';
  return `ok: lava source ${s.id} at ${Math.round(ax)} ${Math.round(az)} (ABSOLUTE), rate ${s.rate}, ${s.seconds} s`;
}

// ── Spawn → Volcano → Lava flow (crosshair / map point; U repeats) ──
registerSpawnable({
  id: 'lava.flow',
  name: 'Lava flow (pours downhill from here)',
  icon: '🌋',
  group: 'Volcano',
  feature: 'lava',
  cost: { bodies: 0, draws: 0 },
  footprint: 60,
  spawn(at, ctx) {
    const S = sys;
    if (!S) return null;
    const s = S.pour(at.position.x + ctx.origin.offset.x, at.position.z + ctx.origin.offset.z, LAVA.rate, LAVA.seconds, 'spawn');
    if (!s) return null;
    const id = s.id;
    const p = new THREE.Vector3();
    return {
      get alive() {
        return s.on && s.id === id;
      },
      get position() {
        return s.on && s.id === id ? p.set(s.ax - ctx.origin.offset.x, ctx.world.groundHeightAt(s.ax - ctx.origin.offset.x, s.az - ctx.origin.offset.z), s.az - ctx.origin.offset.z) : null;
      },
      despawn() {
        if (s.on && s.id === id) s.emitting = false;
      },
    };
  },
});

// ── Tab → Chaos → Volcano ──
const GOD: { id: string; label: string; icon: string; cmd: string }[] = [
  { id: 'lava.crosshair', label: 'Lava flow at the crosshair (rate 2)', icon: '🌋', cmd: 'lava crosshair 2 90' },
  { id: 'lava.island', label: 'Lava meets the sea (volcanic island, hover off the coast)', icon: '♨️', cmd: 'lava island' },
  { id: 'lava.stop', label: 'Stop the lava sources', icon: '🧯', cmd: 'lava stop' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Volcano',
    label: g.label,
    icon: g.icon,
    feature: 'lava',
    kind: 'button',
    onPress: () => {
      const ctx = sys?.ctx;
      if (!ctx) return;
      const r = lavaCommand(g.cmd.split(' ').slice(1), ctx);
      if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error:\s*/, '⚠ '), ms: 2400 });
    },
    command: g.cmd,
  });
}

registerAgentCommand('lava', (w, _raw, ctx) => lavaCommand(w, ctx), LAVA_DOC, { feature: 'lava', aliases: ['lavaflow'] });
registerAgentState('lava', () => (sys ? sys.status() : null));

registerCodex({
  id: 'E07',
  title: 'Lava meets the sea',
  pitch: 'Pour lava anywhere. Where it hits the sea, the sea explodes.',
  category: 'Disasters',
  feature: 'lava',
  controls: {
    pc: 'Tab → Spawn → Volcano → Lava flow, aim and place it at the crosshair (U places another). It runs downhill, crusts black with glowing cracks, burns trees, cars and buildings; at the water it explodes into steam and builds new black land you can drive onto. Tab → Chaos → Volcano → "Lava meets the sea" sets up a volcanic island and hovers you off its coast. Erupting volcanoes leak lava flows on their own as they calm down. Fly a plane through a steam plume: it kicks you upward and beads the canopy with droplets. Cooled lava stays as black basalt fields.',
    pad: 'GOD → Spawn → Volcano → Lava flow, FIRE places it at the crosshair; AGAIN repeats. GOD → Chaos → Volcano → Lava meets the sea.',
    phone: '☰ GOD → Spawn → Volcano → Lava flow (screen centre); the ↻ AGAIN chip places another. ☰ GOD → Chaos → Volcano → Lava meets the sea.',
  },
  tryIt: 'lava island',
});
