import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand,
  registerAgentState,
  registerCodex,
  registerGodItem,
  registerPlace,
  registerSpawnable,
  registerTargetProvider,
  type PlaceDef,
} from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { MAW_LABEL, MAW_SIZES, MC, type MawSize } from './config';
import { MawSystem } from './Maw';
import { surfaceY } from './shape';

/**
 * T4-N02 · The Maw: a drivable whirlpool (600 m – 2 km) anywhere there is water. Its walls are a real collider (drive
 * the wall of death), it drags boats, ships, debris and you into orbit and down to the throat, and what it swallows
 * flies out of a 300 m Blowhole kilometres away. On a lake "Drain" pulls the whole lake down the plughole (stranded
 * boats, wrecks on the bed) and it comes back as a converging ring wave. API ctx.features.maw (MawSystem: open / close
 * / startDrain / spout / feed / escape / setBlowhole / status), command `maw …`, Codex T4-N02.
 */

declare module '../../game/features' {
  interface FeatureMap {
    maw: MawSystem;
  }
}

let sys: MawSystem | null = null;
let nextSize: MawSize = 'maw';

registerFeature({
  name: 'maw',
  ids: ['T4-N02'],
  slot: 'preVehicle', // forces before the vehicle step
  create(ctx: GameContext) {
    sys = new MawSystem(ctx);
    ctx.ui.addButton({
      id: 'maw.escape',
      slot: 'context',
      label: 'ESCAPE',
      icon: '🌀',
      modes: 'all',
      priority: 7,
      touchOnly: true,
      visible: () => !!sys && sys.caught,
      onPress: () => {
        if (sys) say(sys.ctx, sys.escape());
      },
    });
    return sys;
  },
});

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `🌀 ${r.replace(/^ok:\s*/, '')}`, ms: 3000 });
};

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();

/** The crosshair point on the world / water (LOCAL), else `fallback` m ahead of the player. */
function crosshair(ctx: GameContext, out: THREE.Vector3, fallback: number): THREE.Vector3 {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  let hitT = Infinity;
  try {
    const hit = ctx.physics.raycast(_o, _d, 4000, groups(G.ALL, G.WORLD));
    if (hit) hitT = hit.toi;
  } catch {
    /* no physics */
  }
  // the water plane (rays over the sea hit nothing solid)
  for (let t = 4; t < Math.min(hitT, 6000); t *= 1.15) {
    _c.copy(_o).addScaledVector(_d, t);
    const w = ctx.terrain?.waterAt?.(_c.x, _c.z);
    const gy = ctx.world.groundHeightAt(_c.x, _c.z);
    if ((w !== null && w !== undefined && _c.y <= w) || _c.y <= gy) return out.set(_c.x, _c.y, _c.z);
  }
  if (hitT < Infinity) return out.copy(_o).addScaledVector(_d, hitT);
  return ahead(ctx, fallback, out);
}

function ahead(ctx: GameContext, m: number, out: THREE.Vector3): THREE.Vector3 {
  const me = playerPose(ctx);
  return out.copy(me.position).addScaledVector(me.forward, m);
}

const SIZE_WORDS: Record<string, MawSize> = { whirl: 'whirl', small: 'whirl', maw: 'maw', medium: 'maw', abyss: 'abyss', big: 'abyss', huge: 'abyss' };

function openAt(s: MawSystem, p: THREE.Vector3, size: MawSize): string {
  nextSize = size;
  return s.open(p.x, p.z, size);
}

// ── commands (the video maker) ──
const DOC =
  'maw [whirl|maw|abyss] [here|ahead [m]|crosshair|at <place>] · maw feed [n] · maw drain · maw spout · maw blowhole [on|off] · ' +
  'maw close [now] · maw escape · maw status · T4-N02: a whirlpool opens on the nearest open water (whirl 600 m / maw 1.2 km / abyss 2 km ' +
  'across, 30 % as deep): drive on its walls (a real collider), everything that floats orbits down to the throat and flies out of the ' +
  'Blowhole 2–6 km away. Default: maw size, ahead (rim + 250 m). drain = a lake empties to its bed (sea: a 4 km 30 m drawdown), close = ' +
  '15 s spin-down + the refill wave. e.g. `maw abyss ahead`, `maw maw here`, `maw feed 3`, `teleport maw`, `fly … target blowhole`';

registerAgentCommand(
  'maw',
  (w, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: maw not ready';
    const v = w[0] ?? '';
    if (v === 'status') return JSON.stringify(s.status());
    if (v === 'close' || v === 'stop' || v === 'end') {
      if (w[1] === 'now') {
        s.endNow();
        return 'ok: closed';
      }
      return s.close();
    }
    if (v === 'feed') return s.feed(Math.max(1, Math.min(8, parseInt(w[1] ?? '3', 10) || 3)));
    if (v === 'drain') return s.startDrain();
    if (v === 'spout' || v === 'waterspout') return s.spout();
    if (v === 'escape') return s.escape();
    if (v === 'blowhole') return s.setBlowhole(w[1] === 'off' ? false : w[1] === 'on' ? true : !s.blow.on);
    // open
    let size: MawSize = 'maw';
    for (const a of w) if (SIZE_WORDS[a]) size = SIZE_WORDS[a];
    const R = MC.radius[size];
    const p = ahead(ctx, R + 250, new THREE.Vector3());
    for (let k = 0; k < w.length; k++) {
      const a = w[k];
      if (a === 'here' || a === 'me') p.copy(playerPose(ctx).position);
      else if (a === 'crosshair' || a === 'aim') crosshair(ctx, p, R + 250);
      else if (a === 'ahead') {
        const m = parseFloat(w[k + 1] ?? '');
        if (Number.isFinite(m)) k++;
        ahead(ctx, Number.isFinite(m) ? m : R + 250, p);
      } else if (a === 'at') {
        const t = ctx.commands.findTarget(w.slice(k + 1));
        if (!t) return `error: no place "${w.slice(k + 1).join(' ')}"`;
        const o = ctx.origin.offset;
        p.set(t.x - o.x, 0, t.z - o.z);
        break;
      }
    }
    return openAt(s, p, size);
  },
  DOC,
  { feature: 'maw', aliases: ['whirlpool'] },
);

registerAgentState('maw', () => (sys ? sys.status() : null));

// ── targets: "maw" / "whirlpool" (the throat), "blowhole" ──
registerTargetProvider((words) => {
  const s = sys;
  if (!s || !s.alive) return null;
  const w0 = words[0];
  if (w0 === 'maw' || w0 === 'whirlpool' || w0 === 'throat') return { x: s.ax, z: s.az, name: 'the Maw' };
  if (w0 === 'blowhole') {
    const o = s.ctx.origin.offset;
    return { x: s.blow.x + o.x, z: s.blow.z + o.z, name: 'the Blowhole' };
  }
  return null;
}, 'maw');

// ── places: teleport maw (onto the rim, rolling toward the throat), teleport blowhole (above it) ──
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  const s = sys;
  if (!s || !s.alive) return [];
  const o = ctx.origin.offset;
  const R = s.shape.R;
  // on the upper wall on your side, facing along the flow: you drop onto the funnel and ride it
  const me = ctx.engine.camera.position;
  let dx = me.x - s.shape.cx, dz = me.z - s.shape.cz;
  const d = Math.sqrt(dx * dx + dz * dz) || 1;
  dx /= d;
  dz /= d;
  const lx = s.shape.cx + dx * R * 0.85, lz = s.shape.cz + dz * R * 0.85;
  const sign = s.dirSign;
  const heading = (((Math.atan2(dz * sign, dx * sign) * 180) / Math.PI) + 360) % 360;
  let agl = 30;
  try {
    agl = Math.max(4, surfaceY(s.shape, lx, lz) + 10 - ctx.world.groundHeightAt(lx, lz));
  } catch {
    /* world not ready */
  }
  return [
    { id: 'maw', name: 'The Maw (on the wall)', icon: '🌀', category: 'custom', feature: 'maw', ax: lx + o.x, az: lz + o.z, arrive: { agl, speed: 40, heading }, blurb: 'Drop onto the funnel wall and ride it' },
    { id: 'blowhole', name: 'The Blowhole', icon: '⛲', category: 'custom', feature: 'maw', ax: s.blow.x + o.x + 300, az: s.blow.z + o.z, arrive: { agl: 220, heading: 270 }, blurb: 'Where the Maw spits everything out' },
  ];
}, { feature: 'maw' }));

// ── Spawn → The Maw (needs water at the crosshair; U repeats) ──
registerSpawnable({
  id: 'maw',
  name: 'The Maw (whirlpool, needs water)',
  icon: '🌀',
  group: 'Disasters',
  feature: 'maw',
  cost: { bodies: 0, draws: 4 },
  footprint: 1200,
  spawn(at) {
    const s = sys;
    if (!s) return null;
    const r = openAt(s, at.position, nextSize);
    if (r.startsWith('error')) {
      say(s.ctx, r);
      return null;
    }
    return {
      get alive() {
        return s.alive;
      },
      get position() {
        return s.alive ? new THREE.Vector3(s.shape.cx, s.shape.still, s.shape.cz) : null;
      },
      despawn() {
        s.endNow();
      },
    };
  },
});

// ── Tab → Chaos → The Maw ──
for (const size of MAW_SIZES) {
  registerGodItem({
    id: `maw.${size}`,
    tab: 'chaos',
    section: 'The Maw',
    label: `${MAW_LABEL[size]}: on the water at the crosshair`,
    icon: size === 'abyss' ? '🕳️' : '🌀',
    feature: 'maw',
    kind: 'button',
    onPress: () => {
      const s = sys;
      if (!s) return;
      say(s.ctx, openAt(s, crosshair(s.ctx, new THREE.Vector3(), MC.radius[size] + 250), size));
    },
    command: `maw ${size} crosshair`,
  });
}
registerGodItem({
  id: 'maw.drain',
  tab: 'chaos',
  section: 'The Maw',
  label: 'Drain (lakes empty to the bed; seas pull back 4 km)',
  icon: '🕳️',
  feature: 'maw',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.startDrain()),
  command: 'maw drain',
});
registerGodItem({
  id: 'maw.blowhole',
  tab: 'chaos',
  section: 'The Maw',
  label: 'Blowhole (spits it all out kilometres away)',
  icon: '⛲',
  feature: 'maw',
  kind: 'toggle',
  get: () => !!sys?.blow.on,
  set: (v) => {
    if (sys) say(sys.ctx, sys.setBlowhole(!!v));
  },
  command: 'maw blowhole on',
});
registerGodItem({
  id: 'maw.spout',
  tab: 'chaos',
  section: 'The Maw',
  label: 'Waterspout out of the throat (40 s, lightning)',
  icon: '🌪️',
  feature: 'maw',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.spout()),
  command: 'maw spout',
});
registerGodItem({
  id: 'maw.feed',
  tab: 'chaos',
  section: 'The Maw',
  label: 'Feed it: the nearest 3 ships steam in',
  icon: '🚢',
  feature: 'maw',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.feed(3)),
  command: 'maw feed 3',
});
registerGodItem({
  id: 'maw.close',
  tab: 'chaos',
  section: 'The Maw',
  label: 'Close (spins down in 15 s)',
  icon: '⏹️',
  feature: 'maw',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.close()),
  command: 'maw close',
});

// ── chaos: a whirlpool opens on the water near you ──
registerChaosEvent({
  id: 'maw',
  title: 'The Maw',
  icon: '🌀',
  feature: 'maw',
  weight: 1,
  minLevel: 2,
  cooldown: 300,
  place: 'water',
  range: [600, 3000],
  rangeFlying: [800, 3000],
  headline: (w) => `Whirlpool opens ${w.label}`,
  run(_ctx, where, o) {
    const s = sys;
    if (!s) return null;
    const size: MawSize = o.variant && SIZE_WORDS[o.variant] ? SIZE_WORDS[o.variant] : o.power > 1.3 ? 'abyss' : o.power < 0.8 ? 'whirl' : 'maw';
    const r = s.open(where.position.x, where.position.z, size);
    if (r.startsWith('error')) return null;
    o.after(70, where.position, () => {
      if (s.alive && s.phase !== 'closing') s.close();
    });
    return { duration: 90, alive: () => s.alive, cancel: () => void s.close() };
  },
});

registerCodex({
  id: 'T4-N02',
  title: 'The Maw',
  pitch: 'A whirlpool that swallows ships, drains lakes and spits everything back out.',
  category: 'Disasters',
  feature: 'maw',
  controls: {
    pc: 'Tab → Chaos → The Maw → Whirl 600 m / Maw 1.2 km / Abyss 2 km: it opens on the water at the crosshair (or the nearest open water); Tab → Spawn → Disasters → The Maw, U repeats. Drive onto the walls: they are solid, keep the throttle down. Page options: Drain, Blowhole on / off, Waterspout, Feed it, Close.',
    pad: 'GOD → Chaos → The Maw, FIRE places at the crosshair. Drive / fly / sail into it.',
    phone: '☰ GOD → Chaos → The Maw → tap a size. While it has you, an ESCAPE 🌀 button kicks you outward (25 m/s, once per 8 s).',
  },
  tryIt: 'teleport harbour; ship spawn liner ahead 600; maw abyss ahead; wait 4; maw feed 3; car muscle; cam director',
});
