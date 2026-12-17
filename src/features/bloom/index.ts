import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand,
  registerAgentState,
  registerAimProvider,
  registerCodex,
  registerGodItem,
  registerSpawnable,
  registerTargetProvider,
} from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { BloomSystem } from './Bloom';
import { BLOOM_COLORS, BLOOM_SIZES, type BloomColor, type BloomSize } from './config';

/**
 * T4-N03 · Bloom: a glowing seed falls, the ground cracks in a star and a lobed front of hexagonal crystal spires races
 * outward (down the streets first), launching and skewering cars, impaling and toppling buildings, felling trees, and
 * leaving a field of drivable crystal ramps around a 300 m crown spire. Honk near it (H / SING / any blast or gunfire)
 * and it resonates until the whole field shatters outward in a 5 s slow-mo chain, the crown falling last in 3 pieces.
 * API ctx.features.bloom (plant / dormant / resonate / clearAll / status), command `bloom …`, Codex T4-N03.
 */

declare module '../../game/features' {
  interface FeatureMap {
    bloom: BloomSystem;
  }
}

let sys: BloomSystem | null = null;

registerFeature({
  name: 'bloom',
  ids: ['T4-N03'],
  slot: 'postVehicle',
  create(ctx: GameContext) {
    sys = new BloomSystem(ctx);
    ctx.ui.addButton({
      id: 'bloom.sing',
      slot: 'context',
      label: 'SING',
      icon: '🔔',
      modes: 'all',
      priority: 6,
      touchOnly: true,
      visible: () => !!sys && sys.nearEdge < 150,
      onHold: (down) => {
        if (sys) sys.singHeld = down;
      },
    });
    return sys;
  },
});

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `💎 ${r.replace(/^ok:\s*/, '')}`, ms: 2600 });
};

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();

/** The crosshair point on the world (LOCAL), else 120 m ahead of the player. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(_o, _d, 1500, groups(G.ALL, G.WORLD));
    if (hit) return out.copy(_o).addScaledVector(_d, hit.toi);
  } catch {
    /* no physics */
  }
  for (let t = 4; t < 1500; t *= 1.2) {
    _c.copy(_o).addScaledVector(_d, t);
    const gy = ctx.world.groundHeightAt(_c.x, _c.z);
    if (_c.y <= gy) return out.set(_c.x, gy, _c.z);
  }
  return ahead(ctx, 120, out);
}

function ahead(ctx: GameContext, m: number, out: THREE.Vector3): THREE.Vector3 {
  const me = playerPose(ctx);
  return out.copy(me.position).addScaledVector(me.forward, m);
}

const SIZE_WORDS: Record<string, BloomSize> = { patch: 'patch', small: 'patch', bloom: 'bloom', medium: 'bloom', plague: 'plague', big: 'plague', huge: 'plague', crystal: 'plague' };
let nextSize: BloomSize = 'bloom';

function plantAt(s: BloomSystem, p: THREE.Vector3, size: BloomSize, color?: BloomColor): string {
  const id = s.plant(p.x, p.z, size, color);
  if (!id) return 'error: bloom not ready';
  const o = s.ctx.origin.offset;
  return `ok: bloom seed ${id} (${size}, ${color ?? s.color}) falling on ${Math.round(p.x + o.x)} ${Math.round(p.z + o.z)}: the front reaches ${s.fields.find((f) => f.id === id)?.R ?? 0} m`;
}

// ── commands (the video maker) ──
const DOC =
  'bloom [patch|bloom|plague] [here|ahead [m]|crosshair|at <place>] [mixed|amethyst|teal|rose|neon] · bloom freeze [on|off] · ' +
  'bloom sing [seconds] · bloom shatter · bloom clear · bloom status · bloom color <c> · T4-N03: a crystal seed falls (≈ 5 s), a lobed ' +
  'front grows hexagonal spires 2–120 m (150 / 450 / 900 m radius, faster down streets) around a crown spire (300 m, or 140 m for a patch) ' +
  'that launch / skewer cars, impale buildings and fell trees; leaning spires are ramps. Hold the horn (or `bloom sing 4`) within 150 m ' +
  'and the field resonates until it shatters in a slow-mo chain, the crown falling in 3 pieces. Default place: 120 m ahead. ' +
  'e.g. `bloom bloom ahead amethyst`, `bloom plague here teal`, `bloom patch at airport`, `bloom sing 4`';

registerAgentCommand(
  'bloom',
  (w, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: bloom not ready';
    const v = w[0] ?? 'bloom';
    if (v === 'status') return JSON.stringify(s.status());
    if (v === 'clear' || v === 'restore') {
      s.clearAll();
      return 'ok: every bloom field cleared';
    }
    if (v === 'shatter' || v === 'resonate') return s.resonate(w[1] ? parseInt(w[1], 10) || undefined : undefined);
    if (v === 'freeze') {
      s.frozen = w[1] === 'off' ? false : w[1] === 'on' ? true : !s.frozen;
      return `ok: growth ${s.frozen ? 'frozen' : 'running'}`;
    }
    if (v === 'sing') {
      const secs = w[1] ? parseFloat(w[1]) : 4;
      s.singCmd = Number.isFinite(secs) ? Math.max(0.2, Math.min(30, secs)) : 4;
      const f = s.nearestLiving();
      return f ? `ok: singing for ${s.singCmd.toFixed(1)} s (field ${f.id} at ${f.sing.toFixed(2)}; the horn sounds in a car; ~3 s within 150 m shatters it)` : 'ok: singing, but no living field is near';
    }
    if (v === 'color' || v === 'colour') {
      const c = w[1] as BloomColor;
      if (!BLOOM_COLORS.includes(c)) return `error: colours ${BLOOM_COLORS.join(' | ')}`;
      s.color = c;
      return `ok: next blooms are ${c}`;
    }
    // planting
    let size: BloomSize = 'bloom';
    let color: BloomColor | undefined;
    const p = ahead(ctx, 120, new THREE.Vector3());
    for (let k = 0; k < w.length; k++) {
      const a = w[k];
      if (SIZE_WORDS[a] && !(k === 0 && a === 'bloom' && w.length > 1 && SIZE_WORDS[w[1]])) size = SIZE_WORDS[a];
      else if (BLOOM_COLORS.includes(a as BloomColor)) color = a as BloomColor;
      else if (a === 'here' || a === 'me') p.copy(playerPose(ctx).position);
      else if (a === 'crosshair' || a === 'aim') crosshair(ctx, p);
      else if (a === 'ahead') {
        const m = parseFloat(w[k + 1] ?? '');
        if (Number.isFinite(m)) k++;
        ahead(ctx, Number.isFinite(m) ? m : 120, p);
      } else if (a === 'at') {
        const t = ctx.commands.findTarget(w.slice(k + 1));
        if (!t) return `error: no place "${w.slice(k + 1).join(' ')}"`;
        const o = ctx.origin.offset;
        p.set(t.x - o.x, 0, t.z - o.z);
        break;
      }
    }
    return plantAt(s, p, size, color);
  },
  DOC,
  { feature: 'bloom' },
);

registerAgentState('bloom', () => (sys ? sys.status() : null));

// ── target + aim providers: "bloom", "crown spire" ──
registerTargetProvider((words) => {
  const s = sys;
  if (!s || !s.fields.length) return null;
  const w0 = words[0];
  if (w0 !== 'bloom' && w0 !== 'crown') return null;
  const f = s.fields[s.fields.length - 1];
  return { x: f.cx, z: f.cz, name: w0 === 'crown' ? 'the crown spire' : `bloom field ${f.id}` };
}, 'bloom');

registerAimProvider((ax, az) => {
  const s = sys;
  if (!s || !s.fields.length) return null;
  const f = s.nearestAny(ax, az);
  if (!f || (f.cx - ax) ** 2 + (f.cz - az) ** 2 > 80 * 80) return null;
  return s.crownTip(f);
}, 'bloom');

// ── Spawn → Bloom seed (crosshair; U repeats) ──
registerSpawnable({
  id: 'bloom.seed',
  name: 'Bloom seed (crystal eruption, 450 m)',
  icon: '💎',
  group: 'Disasters',
  feature: 'bloom',
  cost: { bodies: 24, draws: 4 },
  footprint: 450,
  spawn(at) {
    const s = sys;
    if (!s) return null;
    const id = s.plant(at.position.x, at.position.z, nextSize);
    if (!id) return null;
    return {
      get alive() {
        return s.fields.some((f) => f.id === id && f.phase !== 'dead');
      },
      get position() {
        const f = s.fields.find((x) => x.id === id);
        if (!f) return null;
        const o = s.ctx.origin.offset;
        return new THREE.Vector3(f.cx - o.x, f.y0, f.cz - o.z);
      },
      despawn() {
        const f = s.fields.find((x) => x.id === id);
        if (f) s.removeField(f);
      },
    };
  },
});

// ── Tab → Chaos → Bloom ──
const SIZE_LABEL: Record<BloomSize, string> = { patch: 'Patch (150 m)', bloom: 'Bloom (450 m)', plague: 'Crystal Plague (900 m)' };
for (const size of BLOOM_SIZES) {
  registerGodItem({
    id: `bloom.${size}`,
    tab: 'chaos',
    section: 'Bloom',
    label: `${SIZE_LABEL[size]}: seed on the crosshair`,
    icon: size === 'plague' ? '🔮' : '💎',
    feature: 'bloom',
    kind: 'button',
    onPress: () => {
      const s = sys;
      if (!s) return;
      nextSize = size;
      say(s.ctx, plantAt(s, crosshair(s.ctx, new THREE.Vector3()), size));
    },
    command: `bloom ${size} crosshair`,
  });
}
registerGodItem({
  id: 'bloom.resonate',
  tab: 'chaos',
  section: 'Bloom',
  label: 'Resonate: shatter the nearest field now',
  icon: '🔔',
  feature: 'bloom',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.resonate()),
  command: 'bloom shatter',
});
registerGodItem({
  id: 'bloom.freeze',
  tab: 'chaos',
  section: 'Bloom',
  label: 'Freeze growth',
  icon: '⏸️',
  feature: 'bloom',
  kind: 'toggle',
  get: () => !!sys?.frozen,
  set: (v) => {
    if (sys) sys.frozen = !!v;
  },
  command: 'bloom freeze',
});
registerGodItem({
  id: 'bloom.color',
  tab: 'chaos',
  section: 'Bloom',
  label: 'Colour',
  icon: '🎨',
  feature: 'bloom',
  kind: 'choice',
  options: BLOOM_COLORS.map((c) => ({ value: c, label: c === 'mixed' ? 'Amethyst + teal + rose' : c[0].toUpperCase() + c.slice(1) })),
  get: () => sys?.color ?? 'mixed',
  set: (v) => {
    if (sys && BLOOM_COLORS.includes(v as BloomColor)) sys.color = v as BloomColor;
  },
  command: 'bloom color teal',
});
registerGodItem({
  id: 'bloom.clear',
  tab: 'chaos',
  section: 'Bloom',
  label: 'Clear every bloom',
  icon: '🧹',
  feature: 'bloom',
  kind: 'button',
  onPress: () => {
    sys?.clearAll();
    if (sys) say(sys.ctx, 'ok: crystals cleared');
  },
  command: 'bloom clear',
});

// ── chaos: crystals erupt somewhere near you ──
registerChaosEvent({
  id: 'bloom',
  title: 'Crystal bloom',
  icon: '💎',
  feature: 'bloom',
  weight: 1,
  minLevel: 2,
  cooldown: 240,
  place: 'ground',
  range: [150, 700],
  nearMiss: true,
  headline: (w) => `Crystals erupt ${w.label}`,
  run(ctx, where, o) {
    const s = sys;
    if (!s) return null;
    const size: BloomSize = o.variant && SIZE_WORDS[o.variant] ? SIZE_WORDS[o.variant] : o.power > 1.3 ? 'plague' : o.power < 0.8 ? 'patch' : 'bloom';
    const id = s.plant(where.position.x, where.position.z, size);
    if (!id) return null;
    void ctx;
    return { duration: 40, alive: () => s.fields.some((f) => f.id === id && f.phase !== 'dead') };
  },
});

registerCodex({
  id: 'T4-N03',
  title: 'Bloom',
  pitch: 'Crystal spires erupt from the ground and spear the city. Honk to shatter them.',
  category: 'Disasters',
  feature: 'bloom',
  controls: {
    pc: 'Tab → Chaos → Bloom → Patch / Bloom / Crystal Plague: the seed falls on the crosshair (Tab → Spawn → Disasters → Bloom seed, U repeats). Drive up the leaning spires: they are ramps. Hold H (horn) within 150 m of a field: it sings, and after ~3 s it shatters. Rockets, blasts and gunfire feed the resonance too. Page options: Resonate, Freeze growth, Colour, Clear.',
    pad: 'GOD → Chaos → Bloom, FIRE places at the crosshair; hold the horn button near a field to make it sing.',
    phone: '☰ GOD → Chaos → Bloom → tap a size. Near a field a SING 🔔 button appears: hold it (it honks the horn) until the crystals shatter.',
  },
  tryIt: 'bloom bloom ahead 160 amethyst; wait 16; bloom sing 4',
});
