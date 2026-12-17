/**
 * T2-N13 · Petrify (T2): turn a moment into a statue, then smash it. F6 at the crosshair (wheel = size, Ctrl = material,
 * Shift = around you, tap on a statue = thaw), pad View + RB (POWER) when petrify was the last god power, phone ☰ →
 * World → Petrify + the 🗿 button, map "Petrify here". Marble / gold / glass / ice; frozen fireballs; shatters into
 * pooled shards (gold = coins); thaw resumes everything; Midas touch turns what your vehicle touches to gold.
 * Files: Petrify.ts (system), Materials.ts, Shards.ts, Fireball.ts, Plaques.ts, Sound.ts, config.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { missileSystem } from '../weapons/compat';
import { MAT_ICON, MATS, PF, isMat, type PetMat } from './config';
import { PULSE_ACTION, Petrify, type PetrifyApi } from './Petrify';

const NAME = 'petrify';

declare module '../../game/features' {
  interface FeatureMap {
    petrify: PetrifyApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N13: a pulse finished: a statue group stands (LOCAL centre). */
    'petrify.statue': { id: number; position: THREE.Vector3; radius: number; material: string; objects: number; fireballs: number };
  }
}

let sys: Petrify | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N13'],
  slot: 'postVehicle',
  order: 6,
  create: (ctx: GameContext) => {
    sys = new Petrify(ctx);
    ctx.features.petrify = sys;
    return sys;
  },
});

/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: () => string | undefined): void {
  window.setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
}

// ─────────────────────────────── god menu: World → Petrify ───────────────────────────────
const SEC = 'Petrify';
const LABEL: Record<PetMat, string> = { marble: 'Marble', gold: 'Gold', glass: 'Glass', ice: 'Ice' };
for (const m of MATS) {
  registerGodItem({
    id: `petrify.${m}`,
    tab: 'world',
    section: SEC,
    label: `${LABEL[m]} (arm 🗿)`,
    icon: MAT_ICON[m],
    feature: NAME,
    kind: 'button',
    onPress: () =>
      soon(() => {
        const s = sys;
        if (!s) return undefined;
        s.midasChosen = true;
        s.armedTouch = true;
        s.setMaterial(m);
        return s.pulseAim();
      }),
    command: `petrify ahead 40 r 50 ${m}`,
  });
}
registerGodItem({ id: 'petrify.around', tab: 'world', section: SEC, label: 'Around me', icon: '🎯', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.around()), command: 'petrify around' });
registerGodItem({
  id: 'petrify.midas', tab: 'world', section: SEC, label: 'Midas touch (what you touch turns to gold)', icon: '✨', feature: NAME, kind: 'toggle',
  get: () => !!sys?.midas,
  set: (v) => {
    if (sys) sys.midas = !!v;
  },
  command: 'petrify midas on',
});
registerGodItem({
  id: 'petrify.size', tab: 'world', section: SEC, label: 'Petrify radius', icon: '⭕', feature: NAME, kind: 'choice',
  options: PF.radii.map((r) => ({ value: String(r), label: `${r} m` })),
  get: () => String(nearestRadius(sys?.radius ?? PF.radius)),
  set: (v) => {
    sys?.setRadius(Number(v));
    sys?.ctx.features.god?.usePower?.('petrify');
  },
  command: 'petrify r 100',
});
registerGodItem({ id: 'petrify.me', tab: 'world', section: SEC, label: 'Me too (you turn to stone as well)', icon: '🧍', feature: NAME, kind: 'toggle', get: () => !!sys?.meToo, set: (v) => sys && (sys.meToo = !!v), command: 'petrify me on' });
registerGodItem({ id: 'petrify.thawAll', tab: 'world', section: SEC, label: 'Thaw all', icon: '🔥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.thaw('all')), command: 'petrify thaw all' });
registerGodItem({ id: 'petrify.shatterAll', tab: 'world', section: SEC, label: 'Shatter all', icon: '💥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.shatter('all')), command: 'petrify shatter all' });
registerGodItem({ id: 'petrify.clear', tab: 'world', section: SEC, label: 'Clear statues', icon: '🧹', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.clear()), command: 'petrify clear' });
registerGodItem({
  id: 'petrify.button', tab: 'world', section: SEC, label: 'Show the 🗿 button (phone)', icon: '🗿', feature: NAME, kind: 'toggle',
  get: () => !!sys?.armedTouch,
  set: (v) => sys && (sys.armedTouch = !!v),
  command: 'petrify arm on',
});

function nearestRadius(r: number): number {
  let best = PF.radii[0];
  for (const x of PF.radii) if (Math.abs(x - r) < Math.abs(best - r)) best = x;
  return best;
}

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N13',
  title: 'Petrify',
  pitch: 'Turn a moment to stone. Then break it.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'F6 at the crosshair (hold = aim preview, mouse wheel = size 10 · 25 · 50 · 100 · 200 m, release = petrify) · Ctrl+F6 = material (marble → gold → glass → ice) · Shift+F6 = around you · tap F6 on a statue = THAW · ram, shoot or blow up a statue to shatter it · people and herd animals turn to stone too · the size ray (T2-N10) scales a whole statue · Me too: you become one and the camera circles you',
    pad: 'View + RB (POWER) when petrify was the last god power: hold = aim, D-pad ↑/↓ size, ←/→ material, LT = around you, release = petrify · tap on a statue = thaw',
    phone: '☰ GOD → World → Petrify: 🗿 Marble · 🏆 Gold · 💎 Glass · 🧊 Ice (each petrifies ahead and arms the 🗿 button), 🎯 Around me, ✨ Midas touch, 🔥 Thaw all, 🧹 Clear · 🗿 = petrify at the screen centre, long-press = size · map: 🗿 Petrify here',
  },
  actions: [PULSE_ACTION, 'god.power'],
  tryIt: 'teleport city; spawn car x12 ahead 40; wait 1; blast medium ahead 40; wait 0.5; petrify ahead 40 r 50 glass',
  caption: { pc: 'F6 on a pile-up, then ram it', pad: 'View + RB on a pile-up, then ram it', phone: '☰ → World → Petrify → 💎 Glass, then ram it' },
  icon: '🗿',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// ─────────────────────────────── places: the statue gallery ───────────────────────────────
const placesFn = (): PlaceDef[] => {
  const s = sys;
  if (!s) return [];
  return s.groups().map((g) => ({
    id: `statue.${g.id}`,
    name: g.title,
    icon: MAT_ICON[g.material],
    category: 'custom' as const,
    feature: NAME,
    ax: g.ax,
    az: g.az,
    ay: g.ay,
    blurb: `Statue #${g.id}: ${g.objects} object${g.objects === 1 ? '' : 's'}${g.fireballs ? ` + ${g.fireballs} frozen fireball${g.fireballs === 1 ? '' : 's'}` : ''} in ${g.material}`,
  }));
};
(placesFn as unknown as { feature: string }).feature = NAME;
registerPlace(placesFn);

// `spawn missile at statue`, `fly … target statue`, `teleport statue`
registerTargetProvider((words) => {
  const s = sys;
  if (!s || !words.some((w) => w === 'statue' || w === 'statues' || w.startsWith('statue.'))) return null;
  const list = s.groups();
  if (!list.length) return null;
  const idw = words.find((w) => /^#?\d+$/.test(w) || w.startsWith('statue.'));
  const id = idw ? Number(idw.replace('statue.', '').replace('#', '')) : NaN;
  let g = Number.isFinite(id) ? list.find((x) => x.id === id) : undefined;
  if (!g) {
    const me = s.me(new THREE.Vector3());
    const o = s.ctx.origin.offset;
    let bd = Infinity;
    for (const x of list) {
      const d = (x.ax - o.x - me.x) ** 2 + (x.az - o.z - me.z) ** 2;
      if (d < bd) {
        bd = d;
        g = x;
      }
    }
  }
  return g ? { x: g.ax, z: g.az, name: g.title } : null;
}, NAME);

// ─────────────────────────────── map actions ───────────────────────────────
registerMapAction({
  id: 'petrify.here',
  label: '🗿 Petrify here',
  icon: '🗿',
  targets: ['ground', 'place', 'plane'],
  feature: NAME,
  order: 36,
  toast: 'all',
  aliases: ['petrify', 'stone'],
  doc: 'a petrify pulse (100 m, the current material) on the spot / place / sky plane: everything there turns to a statue',
  when: (t) => !(t.id ?? '').startsWith('statue.'),
  run: (t: MapTarget, ctx: GameContext) => {
    const s = sys;
    if (!s) return 'error: the petrify feature is off';
    if (t.kind === 'plane' && t.id !== undefined) {
      const id = Number(t.id);
      const st = ctx.skyTraffic;
      const p = st && Number.isFinite(id) ? st.pin(id, 900) : null;
      const b = p ? missileSystem(ctx)?.traffic?.body(p) : null;
      if (b) {
        const tt = b.translation(new THREE.Vector3());
        return s.pulse(new THREE.Vector3(tt.x, tt.y, tt.z), 100);
      }
    }
    return pulseAbs(ctx, t.ax, t.az, NaN, 100, s.material);
  },
});

registerMapAction({
  id: 'petrify.thaw',
  label: '🔥 Thaw',
  icon: '🔥',
  targets: ['place'],
  feature: NAME,
  order: 5,
  primary: true,
  toast: 'all',
  aliases: ['thaw'],
  doc: 'thaw a statue (statue places): the crust cracks off, everything resumes with the velocity it had',
  when: (t) => (t.id ?? '').startsWith('statue.'),
  run: (t: MapTarget) => {
    const s = sys;
    if (!s) return 'error: the petrify feature is off';
    const id = Number((t.id ?? '').replace('statue.', ''));
    return Number.isFinite(id) ? s.thaw(id) : 'error: not a statue';
  },
});

/** A pulse at an ABSOLUTE x/z (alt NaN = the ground + a third of the radius). */
function pulseAbs(ctx: GameContext, ax: number, az: number, y: number, r: number, mat: PetMat): string {
  const s = sys;
  if (!s) return 'error: the petrify feature is off';
  const o = ctx.origin.offset;
  const x = ax - o.x, z = az - o.z;
  const g = groundAt(ctx, x, z);
  return s.pulse(new THREE.Vector3(x, Number.isFinite(y) ? y : g + Math.min(10, r * 0.2), z), r, mat);
}

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'petrify [here|ahead N|at <ax> <az> [y]|around|on <place>] [r R] [marble|gold|glass|ice] (no place = the crosshair) · ' +
  'petrify thaw [all|<id>|nearest] · petrify shatter [all|<id>|nearest] · petrify midas on|off · petrify me on|off · ' +
  'petrify material <m> · petrify r <m> · petrify arm on|off (the 🗿 button) · petrify clear · petrify list';

registerAgentCommand('petrify', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['statue', 'stone'] });

function target(w: string | undefined): number | 'all' | 'nearest' {
  if (!w || w === 'nearest' || w === 'near') return 'nearest';
  if (w === 'all') return 'all';
  const n = Number(w.replace('#', '').replace('statue.', ''));
  return Number.isFinite(n) ? n : 'nearest';
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the petrify feature is off';
  // modifiers anywhere: r R, a material word
  let r = NaN;
  let mat: PetMat | null = null;
  const words: string[] = [];
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if ((x === 'r' || x === 'radius') && Number.isFinite(Number(w[i + 1]))) r = Number(w[++i]);
    else if (isMat(x)) mat = x;
    else words.push(x);
  }
  const R = Number.isFinite(r) ? r : s.radius;
  const M = mat ?? s.material;
  const verb = words[0] ?? '';
  const p = new THREE.Vector3();
  switch (verb) {
    case 'list':
    case 'status':
      return JSON.stringify(s.json());
    case '':
    case 'crosshair':
    case 'there': {
      if (!words.length && !mat && Number.isFinite(r) && w.length <= 2) return s.setRadius(r);
      if (!words.length && mat && !Number.isFinite(r) && w.length === 1) return s.setMaterial(mat);
      s.aim(p);
      return s.pulse(p, R, M);
    }
    case 'here':
    case 'around':
    case 'me-around':
      return s.pulse(s.me(p), R, M, { around: true });
    case 'ahead': {
      const n = Number(words[1]);
      const d = Number.isFinite(n) && n > 0 ? n : 40;
      const me = s.me(new THREE.Vector3());
      const dir = new THREE.Vector3();
      ctx.engine.camera.getWorldDirection(dir);
      try {
        const f = ctx.vehicle.state?.forward;
        if (ctx.game.mode === 'car' && f && f.lengthSq() > 1e-6) dir.copy(f);
      } catch {
        /* no car */
      }
      dir.y = 0;
      if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
      dir.normalize();
      p.copy(me).addScaledVector(dir, d);
      const g = groundAt(ctx, p.x, p.z);
      p.y = Math.max(g + Math.min(8, R * 0.15), me.y);
      return s.pulse(p, R, M);
    }
    case 'at': {
      const ax = Number(words[1]), az = Number(words[2]), y = Number(words[3]);
      if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: petrify at <ax> <az> [y] [r R] [material]';
      return pulseAbs(ctx, ax, az, Number.isFinite(y) ? y : NaN, R, M);
    }
    case 'on': {
      const t = ctx.commands.findTarget(words.slice(1));
      if (!t) return `error: no place "${words.slice(1).join(' ')}"`;
      return pulseAbs(ctx, t.x, t.z, NaN, R, M);
    }
    case 'thaw':
      return s.thaw(target(words[1]));
    case 'shatter':
    case 'smash':
    case 'break':
      return s.shatter(target(words[1]));
    case 'midas':
      s.midas = words[1] !== 'off';
      if (mat) {
        s.midasChosen = true;
        s.material = mat;
      }
      return s.midas ? `✨ Midas touch: what your vehicle touches turns to ${s.midasChosen ? s.material : 'gold'} (a second hit bursts it)` : 'Midas touch off';
    case 'me':
      s.meToo = words[1] !== 'off';
      return s.meToo ? '🧍 me too: your own vehicle turns to stone in a pulse (any input thaws you)' : 'you stay flesh';
    case 'material':
    case 'mat':
      if (mat) {
        s.midasChosen = true;
        return s.setMaterial(mat);
      }
      return `error: petrify material ${MATS.join('|')}`;
    case 'size':
      return Number.isFinite(r) ? s.setRadius(r) : Number.isFinite(Number(words[1])) ? s.setRadius(Number(words[1])) : `error: petrify r <m>`;
    case 'arm':
      s.armedTouch = words[1] !== 'off';
      return s.armedTouch ? '🗿 button armed (phone fire slot)' : '🗿 button hidden';
    case 'clear':
      return s.clear();
    default:
      return `error: ${DOC}`;
  }
}
