/**
 * T7-N04 · ABYSS: hunter submarines, keel-breaking torpedoes, the sea-launched missile salvo. Become ▸ Ships ▸
 * Marlin / Kraken (mode 'sub'), dive under any sea or giant lake (the world turns green-blue: fog, god rays, caustics,
 * bubbles, the surface from below, muffled sound), torpedoes that lift a ship on a gas bubble and break her back,
 * the Kraken's 16-silo ripple, sonar + pings, the Leviathan decoy, AI hunter groups with depth charges, the wreck
 * garden. See docs/part4/T7-N04.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, type PlaceDef } from '../../game/registry';
import { AB } from './config';
import { AbyssSystem } from './System';
import type { AbyssWeapon, SubCamMode, SubKind } from './types';
import './types';
import { registerMapAction } from '../../ui/map/actions';

const NAME = 'abyss';
let sys: AbyssSystem | null = null;

registerFeature({ name: NAME, ids: ['T7-N04'], slot: 'postVehicle', order: 15, create: (ctx) => (sys = new AbyssSystem(ctx)) });
// the sub camera (a second slot of the feature, no ids: T7-N04 is claimed by `abyss`)
registerFeature({
  name: 'abysscam',
  slot: 'postCamera',
  order: -2,
  create: (ctx) => ({
    name: 'abysscam',
    init() {},
    update() {
      sys?.camera(ctx.engine.realDt);
    },
  }),
});

for (const kind of ['marlin', 'kraken'] as SubKind[]) {
  registerPlayable({
    id: `sub.${kind}`, name: kind === 'kraken' ? 'Kraken missile sub' : 'Marlin attack sub', icon: kind === 'kraken' ? '🚀' : '🐟', group: 'Ships', mode: 'sub', feature: NAME,
    get: () => {
      if (!sys) throw new Error('the abyss feature is off');
      return sys.playable(kind);
    },
  });
}

registerSpawnable({
  id: 'sub.surfacing', name: 'Submarine (surfacing beside you)', icon: '🐟', group: 'Ships', feature: NAME, cost: { bodies: 0, draws: 3 }, footprint: 140,
  spawn: (at) => {
    if (!sys) return null;
    const p = sys.spawnParked(Math.random() < 0.5 ? 'marlin' : 'kraken', at.position.x, at.position.z, at.yaw);
    if (!p) return null;
    const S = sys;
    return {
      get alive() {
        return p.alive;
      },
      get position() {
        return p.alive ? p.model.root.position : null;
      },
      despawn: () => S.dropParked(p),
    };
  },
});

registerSpawnable({
  id: 'sub.hunters', name: 'Hostile hunter group (2 Corsairs + a Marlin)', icon: '⚓', group: 'Ships', feature: NAME, cost: { bodies: 2, draws: 8 }, footprint: 3000,
  spawn: (_at, ctx) => {
    if (!sys) return null;
    const rep = sys.hunters.spawn(3);
    if (rep.startsWith('error')) return null;
    ctx.events.emit('toast', { text: rep, ms: 2400 });
    const S = sys;
    return {
      get alive() {
        return S.hunters.count > 0;
      },
      get position() {
        return null;
      },
      despawn: () => S.hunters.clear(),
    };
  },
});

registerPlace((ctx: GameContext): PlaceDef[] => {
  const S = sys;
  if (!S) return [];
  const out: PlaceDef[] = [];
  const w = S.wrecks.deepest();
  if (w) out.push({ id: 'abyss.wrecks', name: `Wreck garden (${w.name}, ${Math.round(w.depth)} m)`, icon: '⚓', category: 'site', feature: NAME, ax: w.ax + 150, az: w.az + 150, blurb: 'Your deepest wreck on the seabed: dive (Become a sub) and tour the garden.' });
  else {
    // the seeded field (searched once, then cached): the old wrecks lie on the seabed from now on
    const c = S.wrecks.seedField();
    if (c) out.push({ id: 'abyss.wrecks', name: 'Wreck garden (old wrecks off the south coast)', icon: '⚓', category: 'site', feature: NAME, ax: c.ax + 150, az: c.az + 150, blurb: 'A seeded wreck field: Become a sub here and dive.' });
  }
  out.push({ id: 'abyss.harbour', name: 'Kraken in the harbour (off the city beach)', icon: '🚀', category: 'site', feature: NAME, ax: 0, az: 1400, blurb: 'Deep water off the city: `sub kraken harbour` surfaces the missile boat here.' });
  void ctx;
  return out;
});

registerGodItem({
  id: 'abyss.strike', tab: 'chaos', section: 'Airstrikes', label: 'Sea-launched strike on this city (Kraken ripple ×16)', icon: '🚀', feature: NAME, kind: 'button',
  onPress: () => void strikeHere(),
  command: 'sub strike',
});
registerGodItem({
  id: 'abyss.strikeNuke', tab: 'chaos', section: 'Airstrikes', label: 'Sea-launched NUCLEAR missile on this city', icon: '☢', feature: NAME, kind: 'button', hold: 1.2,
  onPress: () => void strikeHere(true),
  command: 'sub strike nuke',
});
registerGodItem({
  id: 'abyss.hunters', tab: 'world', section: 'Ships', label: 'Hostile hunter group (they hunt your sub)', icon: '⚓', feature: NAME, kind: 'button',
  onPress: () => sys?.toast(sys.hunters.spawn(3)),
  command: 'hunters 3',
});
registerGodItem({
  id: 'abyss.surfacing', tab: 'world', section: 'Ships', label: 'Submarine surfacing beside you (F to board)', icon: '🐟', feature: NAME, kind: 'button',
  onPress: () => {
    const S = sys;
    if (!S) return;
    const f = S.ctx.control.active.focus;
    if (f) S.toast(S.spawnParked('marlin', f.x + 60, f.z + 60, 0) ? '🐟 a Marlin surfaces beside you · F to board' : '⚠ no water here');
  },
  command: 'sub surfacing',
});

registerMapAction({
  id: 'abyss.strike',
  label: (_t, ctx) => (ctx.game.mode === 'sub' ? 'Silo ripple ×16 here' : 'Sea-launched strike here'),
  icon: '🚀',
  targets: ['ground', 'place', 'ship', 'vehicle'],
  feature: NAME,
  order: 32,
  tone: 'danger',
  aliases: ['silo', 'kraken'],
  doc: 'a Kraken surfaces in the nearest sea and ripples 16 missiles onto this point (in the Kraken: the ripple goes here) (T7-N04)',
  when: () => !!sys,
  run: (t) => {
    void strikeHere(false, t.ax, t.az).then((r) => sys?.toast(r));
    return '🚀 sea-launched strike…';
  },
});

/** God menu / `sub strike` / map: a Kraken surfaces in the nearest sea and ripples 16 at the point (ABSOLUTE). */
async function strikeHere(nuke = false, tax?: number, taz?: number): Promise<string> {
  const S = sys;
  if (!S) return 'error: abyss is off';
  const ctx = S.ctx;
  const o = ctx.origin.offset;
  const f = ctx.control.active.focus ?? ctx.engine.camera.position;
  const ax = tax ?? f.x + o.x, az = taz ?? f.z + o.z;
  if (!(S.active && S.kind === 'kraken')) {
    const lx = ax - o.x, lz = az - o.z;
    const w = S.findWater(lx, lz, 30, 8000, 300);
    if (!w) return 'error: no sea within 8 km of there';
    S.setPending({ ax: w.x + o.x, az: w.z + o.z, depth: 20 });
    const rep = await ctx.control.become('sub.kraken');
    if (rep.startsWith('error')) return rep;
  }
  const r = S.salvo(nuke ? 1 : 16, ax, az, nuke);
  S.toast(r);
  return r;
}

// ─────────────────────────────── codex ───────────────────────────────
registerCodex({
  id: 'T7-N04', title: 'Abyss', pitch: "Dive under any sea. Torpedoes don't punch holes: they lift a ship and break its back.", category: 'Vehicles', feature: NAME,
  controls: {
    pc: 'Become → Ships → Marlin / Kraken (or F beside a surfaced sub). W/S throttle bands (back · stop · ⅓ · ⅔ · flank), A/D rudder, Space / Ctrl dive planes (hold = steeper), Shift flank boost, hold B = EMERGENCY BLOW (breach), V sonar ping, H Leviathan decoy, LMB / J fire, hold RMB / I = periscope (deep: sonar waterfall), wheel / [ ] = torpedo · wire-guided · silos ×1 ×4 ×16 (Kraken) · decoy · mine, G torpedo cam → wreck cam, C views, R fresh boat, X scuttle, F back to the shore.',
    pad: 'Left stick throttle + rudder, RT / LT dive planes, A flank, RB fire, LB periscope, D-pad ↓ weapon, D-pad ← ping, D-pad → blow (hold), D-pad ↑ decoy, L3 torpedo cam.',
    phone: 'Move stick (up / down = throttle, sideways = rudder), drag to look, ▲ UP / ▼ DOWN (hold), PING, BLOW (hold the ring), DECOY, TORP CAM, FIRE / ALT (periscope) / the weapon chip. A depth gauge sits under the mode card.',
  },
  actions: ['abyss.ping', 'abyss.blow', 'abyss.decoy', 'abyss.cam', 'weapon.fire', 'weapon.alt'],
  tryIt: 'ship spawn liner ahead 900; sub marlin 15; wait 2; torpedo liner',
});

// ─────────────────────────────── video maker ───────────────────────────────
const CAMS: Record<string, SubCamMode> = { chase: 'chase', periscope: 'periscope', scope: 'periscope', torpedo: 'torpedo', torp: 'torpedo', wreck: 'wreck' };

registerAgentCommand(
  'sub',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the abyss feature is off';
    const a0 = args[0] ?? 'marlin';
    const rest = args.slice(1);
    switch (a0) {
      case 'marlin':
      case 'kraken': {
        if (rest[0] === 'harbour' || rest[0] === 'harbor') {
          const o = ctx.origin.offset;
          const f = S.findWater(0 - o.x, 1400 - o.z, 25, 3000, 150);
          if (!f) return 'error: no deep water off the city';
          S.setPending({ ax: f.x + o.x, az: f.z + o.z, depth: 0, yaw: Math.PI });
          void ctx.control.become(`sub.${a0}`);
          return `🌊 ${a0} surfacing in the harbour`;
        }
        const d = rest.length && Number.isFinite(+rest[0]) ? +rest[0] : undefined;
        void S.become(a0 as SubKind, d).then((r) => S.toast(r, 1600));
        return `🌊 becoming the ${a0}${d !== undefined ? ` at ${d} m` : ''}…`;
      }
      case 'surface':
        return S.surface();
      case 'dive':
      case 'depth':
        return S.dive(+(rest[0] ?? AB.periscope) || AB.periscope);
      case 'blow':
        return S.blow();
      case 'ping':
        return S.ping();
      case 'decoy':
        return S.decoy();
      case 'mine':
        return S.mine();
      case 'speed':
      case 'throttle': {
        const w = rest[0] ?? '';
        const map: Record<string, number> = { back: 0, astern: 0, stop: 1, slow: 2, third: 2, half: 3, full: 4, flank: 4 };
        const b = map[w] ?? (Number.isFinite(+w) ? Math.max(0, Math.min(4, +w)) : NaN);
        if (b !== b) return 'error: sub speed back|stop|slow|half|flank';
        S.ctl.band = b;
        return `⚙ ${['BACK', 'STOP', '⅓', '⅔', 'FLANK'][b]}`;
      }
      case 'course':
      case 'heading': {
        const p = S.player;
        if (!p) return 'error: not in a sub';
        const deg = +(rest[0] ?? NaN);
        if (!Number.isFinite(deg)) {
          p.sim.courseHold = NaN;
          return 'course off';
        }
        // compass deg (0 = north = −Z) → yaw (0 = +Z)
        p.sim.courseHold = ((180 - deg) * Math.PI) / 180;
        return `🧭 course ${deg}°`;
      }
      case 'torpedo':
      case 'wire':
        return S.fire(a0 as AbyssWeapon, rest);
      case 'silo':
      case 'salvo': {
        const n = Number.isFinite(+rest[0]) ? +rest[0] : 16;
        const words = Number.isFinite(+rest[0]) ? rest.slice(1) : rest;
        const nuke = words[0] === 'nuke';
        const t = S.resolveTarget(nuke ? words.slice(1) : words);
        if (!t) return `error: no target "${words.join(' ')}"`;
        return S.salvo(n, t.ax, t.az, nuke);
      }
      case 'strike':
        void strikeHere(rest[0] === 'nuke').then((r) => S.toast(r));
        return `🚀 sea-launched ${rest[0] === 'nuke' ? 'NUCLEAR ' : ''}strike on this city…`;
      case 'surfacing': {
        const f = ctx.control.active.focus;
        if (!f) return 'error: no position';
        const p = S.spawnParked(rest[0] === 'kraken' ? 'kraken' : 'marlin', f.x + 60, f.z + 60, 0);
        return p ? '🐟 a sub surfaces beside you · F to board' : 'error: no water here';
      }
      case 'info':
        return JSON.stringify(S.info());
      default: {
        const n = +a0;
        if (Number.isFinite(n)) return S.dive(n);
        return 'error: sub marlin|kraken [depth] · sub kraken harbour · sub surface|blow|ping|decoy|mine · sub dive N · sub speed stop|slow|half|flank · sub course <deg> · sub torpedo <words> · sub silo 1|4|16 <words> · sub strike [nuke] · sub surfacing · sub info';
      }
    }
  },
  'sub [marlin|kraken] [depth m] · become a submarine and dive (sub kraken harbour = surface off the city) · sub surface|blow|ping|decoy|mine · sub dive N · sub speed stop|slow|half|flank · sub course <deg> · sub torpedo <words|#id> · sub silo 1|4|16 [nuke] <words> (Kraken: ripple salvo) · sub strike [nuke] (god: a Kraken surfaces and ripples 16 at this city) · sub surfacing (a boardable sub beside you) · sub info (T7-N04)',
  { feature: NAME, aliases: ['submarine'] },
);

registerAgentCommand(
  'torpedo',
  (args) => {
    const S = sys;
    if (!S) return 'error: the abyss feature is off';
    const wire = args[0] === 'wire';
    return S.fire(wire ? 'wire' : 'torpedo', wire ? args.slice(1) : args.length ? args : ['nearest']);
  },
  'torpedo <ship type|nearest|#id|place> · torpedo wire <…> · from your sub: runs at 70 km/h, homes after 600 m, goes off under the keel → big hulls lift, sag and snap in two (T7-N04)',
  { feature: NAME },
);

registerAgentCommand(
  'hunters',
  (args) => {
    const S = sys;
    if (!S) return 'error: the abyss feature is off';
    if (args[0] === 'off' || args[0] === 'clear') {
      S.hunters.clear();
      return '⚓ hunters called off';
    }
    return S.hunters.spawn(+(args[0] ?? 3) || 3);
  },
  'hunters [n 1–3] · a hostile hunter group (Corsairs with depth charges + an AI Marlin with torpedoes) hunts your sub · hunters off (T7-N04)',
  { feature: NAME },
);

registerAgentCommand(
  'subcam',
  (args) => {
    const S = sys;
    if (!S) return 'error: the abyss feature is off';
    if (!S.active) return 'error: not in a sub';
    const m = CAMS[args[0] ?? 'chase'];
    if (!m) return 'error: subcam chase|periscope|torpedo|wreck';
    S.cam.set(m);
    if (m === 'periscope' && Number.isFinite(+args[1])) S.zoom = Math.max(0, Math.min(2, +args[1]));
    return `🎥 ${m}`;
  },
  'subcam chase|periscope [zoom 0–2]|torpedo|wreck · the sub cameras (torpedo = ride your last torpedo, wreck = follow the last ship you broke to the seabed) (T7-N04)',
  { feature: NAME },
);

registerAgentCommand(
  'wrecks',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the abyss feature is off';
    if (args[0] === 'seed' || (!S.wrecks.count && args[0] === 'go')) {
      const c = S.wrecks.seedField();
      if (!c) return 'error: no deep sea off the south coast';
      if (args[0] === 'go') void ctx.commands.run(`teleport ${Math.round(c.ax)} ${Math.round(c.az)}`);
      return `⚓ seeded wreck field at ${Math.round(c.ax)} ${Math.round(c.az)}`;
    }
    if (args[0] === 'go') {
      const w = S.wrecks.deepest() ?? S.wrecks.list[0];
      if (!w) return 'error: no wrecks';
      void ctx.commands.run(`teleport ${Math.round(w.ax + 120)} ${Math.round(w.az + 120)}`);
      return `⚓ to the ${w.name} (${Math.round(w.depth)} m)`;
    }
    if (!S.wrecks.count) return '⚓ no wrecks yet (sink something in deep water, or: wrecks seed)';
    return S.wrecks.list.map((w, i) => `${i + 1}. ${w.name} · ${Math.round(w.depth)} m · ${Math.round(w.ax)} ${Math.round(w.az)}`).join('\n');
  },
  'wrecks · list the wreck garden (every ship sunk in deep water stays on the seabed) · wrecks go (teleport above the deepest) · wrecks seed (a seeded wreck field off the south coast) (T7-N04)',
  { feature: NAME },
);

registerAgentState(NAME, () => sys?.info() ?? null);

