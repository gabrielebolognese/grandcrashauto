/**
 * T7-N06 · GYRE: the orbiting four-engine gunship. Become ▸ Planes ▸ "Gyre gunship" (mode 'gyre'): a P04 sky plane
 * adopted and flown on a perfect left-hand circle 2 500 m above any point, you at the stabilised sensor camera (locked
 * on the crosshair point, the city turning below), three side guns (25 mm gatling, 40 mm autocannon, 105 mm howitzer:
 * X01 defs, a ballistic solver leads every round), brass rain, the thermal eye (CSS filter on the canvas + an instanced
 * heat layer), pylon lock (the orbit follows a train / ship / bus), SAMs + flares and the slow-mo long fall, AI
 * gunships (Spawn ▸ Planes), map ▸ "Gunship orbit here". See docs/part4/T7-N06.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { GCFG } from './config';
import { GyreSystem } from './System';
import type { GyreGun, GyreView, ThermalMode } from './types';
import './types';

const NAME = 'gyre';
let sys: GyreSystem | null = null;

registerFeature({ name: NAME, ids: ['T7-N06'], slot: 'postCamera', order: -1, create: (ctx) => (sys = new GyreSystem(ctx)) });

registerPlayable({
  id: 'gyre', name: 'Gyre gunship', icon: '🛩', group: 'Planes', mode: 'gyre', feature: NAME, air: true, minAgl: 1000, cruise: 133,
  get: () => {
    if (!sys) throw new Error('the gyre feature is off');
    return sys.playable();
  },
});

registerSpawnable({
  id: 'gyre.ai', name: 'Gyre (AI, circles here)', icon: '🛩', group: 'Planes', feature: NAME, cost: { bodies: 1, draws: 3 }, footprint: 2000,
  spawn: (at, ctx) => {
    if (!sys) return null;
    const o = ctx.origin.offset;
    const rep = sys.ai(at.position.x + o.x, at.position.z + o.z);
    if (rep.startsWith('error')) return null;
    const g = sys.ais[sys.ais.length - 1];
    return {
      get alive() {
        return g.alive;
      },
      get position() {
        return g.plane()?.pos ?? null;
      },
      despawn: () => {
        const s = sys;
        if (!s) return;
        const i = s.ais.indexOf(g);
        if (i >= 0) s.ais.splice(i, 1);
        g.remove();
      },
    };
  },
});

registerMapAction({
  id: 'gyre.orbit',
  label: (_t, ctx) => (ctx.game.mode === 'gyre' ? 'Move the gunship orbit here' : 'Gunship orbit here'),
  icon: '🛩',
  targets: ['ground', 'place', 'ship', 'vehicle'],
  feature: NAME,
  order: 30,
  tone: 'danger',
  aliases: ['gunship', 'gyre'],
  doc: 'become the Gyre gunship circling this point at 2 500 m (in the gunship: the orbit moves here) (T7-N06)',
  when: () => !!sys,
  run: (t) => {
    if (!sys) return 'error: the gunship is off';
    if (sys.active) return sys.orbit(t.ax, t.az);
    void sys.become({ x: t.ax, z: t.az });
    return '🛩 gunship inbound';
  },
});

registerGodItem({
  id: 'gyre.become', tab: 'chaos', section: 'Airstrikes', label: 'Gyre gunship over here (become it)', icon: '🛩', feature: NAME, kind: 'button',
  onPress: () => void sys?.become(),
  command: 'gyre here',
});
registerGodItem({
  id: 'gyre.threat', tab: 'chaos', section: 'Airstrikes', label: 'Air defences (SAMs vs gunships)', icon: '🛡', feature: NAME, kind: 'toggle',
  get: () => !!sys?.threat.on,
  set: (v) => {
    if (sys) sys.threat.setOn(!!v, sys.player);
  },
  command: 'gyre threat on',
});

registerCodex({
  id: 'T7-N06', title: 'Gyre gunship', pitch: 'Circle any city at 2 500 m and own everything under the crosshair. Press T: the world glows.', category: 'Air', feature: NAME,
  controls: {
    pc: 'Become → Planes → Gyre gunship (or map → any point → Gunship orbit here). Mouse = crosshair (click to capture the pointer), LMB / J = fire, RMB / I = zoom step (2× · 6× · 20×), wheel / [ ] = gun (25 · 40 · 105 mm), T = thermal (white-hot · black-hot · off), W/S = orbit altitude, A/D = orbit radius, G = pylon lock (again = release), Space = re-centre the orbit on the crosshair, H = flares, C = sensor → outside → wing → ground view, F = bail out of the ramp, X = the long fall, R = a fresh gunship.',
    pad: 'Right stick = crosshair, left stick = altitude / radius, FIRE, ALT = zoom, WHEEL = gun, SPECIAL1 thermal, SPECIAL2 pylon lock, SPECIAL3 flares, UP = re-centre, CAM = view.',
    phone: 'Drag on the right = crosshair, FIRE / ALT (zoom) / the weapon chip = gun, r1 THERMAL, r2 LOCK, r3 FLARES, r4 ORBIT ⌖ (re-centre), ⚙ chip = altitude / radius sliders.',
  },
  actions: ['gyre.thermal', 'gyre.lock', 'gyre.flares', 'weapon.fire', 'weapon.alt'],
  tryIt: 'gyre downtown 2500; wait 3; gyre thermal white; gyre gun 105',
});

// ───────────────────────────── video maker ─────────────────────────────
const GUN_WORD: Record<string, GyreGun> = { '25': 'gatling', gatling: 'gatling', '40': 'cannon', cannon: 'cannon', '105': 'howitzer', howitzer: 'howitzer' };

function becomeCmd(ctx: GameContext, args: string[]): string {
  const S = sys!;
  const nums: number[] = [];
  const words = args.slice();
  while (words.length && Number.isFinite(+words[words.length - 1]) && nums.length < 4) nums.unshift(+words.pop()!);
  let at: { x: number; z: number } | undefined;
  let alt: number | undefined, r: number | undefined;
  if (!words.length && nums.length >= 2) {
    at = { x: nums[0], z: nums[1] };
    alt = nums[2];
    r = nums[3];
  } else {
    alt = nums[0];
    r = nums[1];
    if (words.length && words[0] !== 'here' && words[0] !== 'me') {
      const f = S.findTarget(words);
      if (!f) return `error: no place "${words.join(' ')}" (places lists them)`;
      at = { x: f.ax, z: f.az };
    }
  }
  if (S.active) {
    const o = ctx.origin.offset;
    const f = ctx.control.active.focus;
    const p = at ?? { x: S.aimAX, z: S.aimAZ };
    void f;
    void o;
    return S.orbit(p.x, p.z, alt, r);
  }
  void S.become(at, alt, r).then((rep) => ctx.events.emit('toast', { text: rep, ms: 1800 }));
  return `🛩 becoming the Gyre gunship${at ? ` over ${Math.round(at.x)} ${Math.round(at.z)}` : ''}…`;
}

registerAgentCommand(
  'gyre',
  (args, _raw, ctx) => {
    if (!sys) return 'error: the gyre feature is off';
    const S = sys;
    const a0 = args[0] ?? 'here';
    const rest = args.slice(1);
    switch (a0) {
      case 'gun': {
        const g = GUN_WORD[rest[0] ?? ''];
        if (!g) return 'error: gyre gun 25|40|105';
        if (!S.active) return 'error: not in the gunship (gyre here)';
        ctx.weapons?.select(`gyre.${g}`);
        return `🔫 ${rest[0]} mm`;
      }
      case 'fire': {
        const w = rest.slice();
        let n: number | undefined;
        if (w.length && Number.isFinite(+w[w.length - 1]) && !(w.length === 2 && Number.isFinite(+w[0]))) n = +w.pop()!;
        const cur = ctx.weapons?.current?.id ?? 'gyre.gatling';
        const gun: GyreGun = cur === 'gyre.cannon' ? 'cannon' : cur === 'gyre.howitzer' ? 'howitzer' : 'gatling';
        return S.fire(gun, w, n);
      }
      case 'thermal': {
        const m = (rest[0] ?? 'white') as ThermalMode;
        if (m !== 'white' && m !== 'black' && m !== 'off') return 'error: gyre thermal white|black|off';
        return S.thermal(m);
      }
      case 'lock':
        return S.lock(rest);
      case 'view': {
        const v = (rest[0] ?? 'sensor') as GyreView;
        if (!['sensor', 'outside', 'wing', 'ground'].includes(v)) return 'error: gyre view sensor|outside|wing|ground';
        if (!S.active) return 'error: not in the gunship';
        return S.setView(v);
      }
      case 'threat':
        return S.threat.setOn(rest[0] !== 'off', S.player);
      case 'flares':
        return S.threat.flares(S.player);
      case 'fall':
        return S.fall();
      case 'alt':
      case 'altitude':
        if (!S.player) return 'error: not in the gunship';
        S.player.altT = Math.max(GCFG.altMin, Math.min(GCFG.altMax, +(rest[0] ?? GCFG.alt) || GCFG.alt));
        return `◎ altitude → ${S.player.altT} m`;
      case 'radius':
      case 'r':
        if (!S.player) return 'error: not in the gunship';
        S.player.rT = Math.max(GCFG.rMin, Math.min(GCFG.rMax, +(rest[0] ?? GCFG.r) || GCFG.r));
        return `◎ radius → ${S.player.rT} m`;
      case 'recentre':
      case 'recenter':
        return S.recentre();
      case 'ai': {
        const o = ctx.origin.offset;
        if (!rest.length || rest[0] === 'here') {
          const f = ctx.control.active.focus;
          return S.ai((f?.x ?? 0) + o.x, (f?.z ?? 0) + o.z);
        }
        const f = S.findTarget(rest);
        if (!f) return `error: no place "${rest.join(' ')}"`;
        return S.ai(f.ax, f.az);
      }
      case 'info':
        return JSON.stringify(S.info());
      default:
        return becomeCmd(ctx, args);
    }
  },
  'gyre [here|<place>|x z] [alt] [radius] · become the orbiting gunship (or move its orbit) · gyre gun 25|40|105 · gyre fire <nearest car|bus|truck|train|ship|tower|place> [n] · gyre thermal white|black|off · gyre lock <words>|off · gyre view sensor|outside|wing|ground · gyre threat on|off · gyre flares · gyre fall · gyre alt N · gyre radius N · gyre ai [here|<place>] · gyre info (T7-N06)',
  { feature: NAME, aliases: ['gunship'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);
