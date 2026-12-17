/**
 * T7-N08 · WILDCAT: offshore oil fields. A platform on four lattice legs in 150 m of water, two wellhead platforms,
 * the Wildcat Spirit FPSO + a shuttle tanker on a hose, supply boats, a heli on the pad, a pipeline on the seabed.
 * Blow the well (gas cloud → vapour cloud explosion → 120 m fire column raining burning oil), set the sea alight,
 * cut two legs and watch her topple, rupture the pipeline (the boiling sea sinks ships), snuff the column with a bomb.
 * See docs/part4/T7-N08.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { registerMapMarkers, type MapMarker } from '../../ui/map/live';
import { FLOAT_HOOKS } from '../ships/ShipFloat';
import { WildcatSystem } from './System';
import type { FieldRec } from './Fields';
import type { LegId } from './types';
import { WildcatCam, type WildcatView } from './views';
import './types';

const NAME = 'wildcat';
let sys: WildcatSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T7-N08'],
  slot: 'postVehicle',
  order: 16,
  create: (ctx) => {
    sys = new WildcatSystem(ctx);
    FLOAT_HOOKS.aerated = (x, z) => (sys ? sys.aerated(x, z) : 1);
    ctx.events.on('teleport.arrived', (e) => {
      if (e.id === 'wildcat.night') ctx.env.setTime?.(23);
    });
    return sys;
  },
});

// ─────────────────────────────── fly there ───────────────────────────────

/** Become a heli (unless flying already) 600 m out, 200 m up, nose on the platform. */
function flyTo(ctx: GameContext, f: FieldRec, night = false): string {
  const S = sys;
  if (!S) return 'error: wildcat is off';
  S.ensure(f);
  const o = ctx.origin.offset;
  const foc = ctx.control.active.focus ?? ctx.engine.camera.position;
  let dx = foc.x + o.x - f.ax, dz = foc.z + o.z - f.az;
  const d = Math.sqrt(dx * dx + dz * dz);
  if (d < 1) {
    dx = -0.6;
    dz = 0.8;
  } else {
    dx /= d;
    dz /= d;
  }
  const x = Math.round(f.ax + dx * 600), z = Math.round(f.az + dz * 600);
  const hdg = Math.round(((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360);
  const mode = ctx.game.mode;
  const air = mode === 'heli' || mode === 'plane' || mode === 'hero';
  const pre = air ? '' : 'become heli.mantis; wait 0.5; ';
  if (night) ctx.env.setTime?.(23);
  void ctx.commands.run(`${pre}teleport at ${x} ${z} agl 200 heading ${hdg}`);
  return `🛢️ to ${f.name} (${Math.round(f.depth)} m of water)${night ? ' at night' : ''}`;
}

// ─────────────────────────────── places + map ───────────────────────────────

registerPlace((ctx: GameContext): PlaceDef[] => {
  const S = sys;
  if (!S) return [];
  const o = ctx.origin.offset;
  const foc = ctx.control.active.focus ?? ctx.engine.camera.position;
  const n = S.index.nearest(foc.x + o.x, foc.z + o.z) ?? S.index.firstField();
  const out: PlaceDef[] = [
    { id: 'wildcat.field', name: `Oil field (${n.name})`, icon: '🛢️', category: 'site', feature: NAME, ax: n.ax + 420, az: n.az + 420, arrive: { agl: 200, heading: 315 }, blurb: 'A production platform, its FPSO and a shuttle tanker: blow the well, set the sea alight, topple the rig.' },
    { id: 'wildcat.night', name: `Oil field (night) · ${n.name}`, icon: '🌃', category: 'site', feature: NAME, ax: n.ax - 420, az: n.az + 420, arrive: { agl: 200, heading: 45 }, blurb: 'The field lit up like a floating city (the clock jumps to 23:00).' },
  ];
  for (const f of S.index.list) {
    if (f === n || out.length > 5) continue;
    out.push({ id: `wildcat.${f.id}`, name: `Oil field ${f.name}`, icon: '🛢️', category: 'site', feature: NAME, ax: f.ax + 420, az: f.az + 420, arrive: { agl: 200, heading: 315 } });
  }
  return out;
});

const mk: MapMarker[] = [];
const mkOut: MapMarker[] = [];
registerMapMarkers({
  id: 'wildcat.fields',
  feature: NAME,
  kind: 'vehicle',
  list: () => {
    mkOut.length = 0;
    const S = sys;
    if (!S) return mkOut;
    S.index.list.forEach((f, i) => {
      const m = (mk[i] ??= { id: '', kind: 'vehicle', ax: 0, az: 0, heading: 0, name: '' });
      const st = S.state(f);
      m.id = `wildcat.${f.id}`;
      m.ax = f.ax;
      m.az = f.az;
      m.heading = 0;
      m.name = `${f.name} oil field`;
      m.icon = st === 'fire' ? '🔥' : '🛢️';
      m.color = st === 'fire' ? '#ff6a1a' : '#e9b42a';
      m.length = 120;
      m.sub = `Platform · ${Math.round(f.depth)} m of water · ${st}${f.seaR > 20 ? ` · sea burning ${Math.round(f.seaR)} m` : ''}`;
      m.hit = st === 'down';
      m.ref = f;
      mkOut.push(m);
    });
    return mkOut;
  },
});

const isField = (r: unknown): r is FieldRec => !!r && typeof r === 'object' && 'seaR' in (r as object) && 'legs' in (r as object);

registerMapAction({
  id: 'wildcat.fly', label: 'Fly me there (heli)', icon: '🚁', targets: ['vehicle'], feature: NAME, order: 5, primary: true, tone: 'primary',
  aliases: ['oilfield', 'rig'], doc: 'a helicopter 600 m off this oil field, 200 m up (T7-N08)',
  when: (t) => isField(t.ref),
  run: (t, ctx) => (isField(t.ref) ? flyTo(ctx, t.ref) : 'error: not an oil field'),
});
registerMapAction({
  id: 'wildcat.blow', label: 'Blow the well', icon: '⚠️', targets: ['vehicle'], feature: NAME, order: 30, tone: 'danger',
  doc: 'blow out this oil field\'s well (gas cloud → explosion → fire column) (T7-N08)',
  when: (t) => isField(t.ref),
  run: (t) => (sys && isField(t.ref) ? sys.blowout(t.ref.id) : 'error'),
  toast: 'all',
});

// ─────────────────────────────── god menu ───────────────────────────────

const GOD: [string, string, string, string, () => string, number?][] = [
  ['fly', 'Fly to the nearest oil field', '🚁', 'wildcat nearest', () => (sys ? flyTo(sys.ctx, sys.field() ?? sys.index.firstField()) : '')],
  ['night', 'Oil field at night', '🌃', 'wildcat night', () => (sys ? flyTo(sys.ctx, sys.field() ?? sys.index.firstField(), true) : '')],
  ['blowout', 'Blow out (nearest well)', '⚠️', 'wildcat blowout', () => sys?.blowout() ?? ''],
  ['ignite', 'Ignite the gas', '🔥', 'wildcat ignite', () => sys?.ignite() ?? ''],
  ['sea', 'Burning sea now', '🌊', 'wildcat sea 600', () => sys?.sea(undefined, 600) ?? ''],
  ['topple', 'Topple the rig', '🏗️', 'wildcat topple', () => sys?.topple() ?? '', 1],
  ['rupture', 'Rupture the pipeline (boiling sea)', '🫧', 'wildcat rupture', () => sys?.rupture() ?? ''],
  ['snuff', 'Snuff it (big charge at the well)', '🧯', 'wildcat snuff', () => sys?.snuff(undefined, true) ?? ''],
  ['reset', 'Reset field', '♻️', 'wildcat reset', () => sys?.reset() ?? ''],
];
for (const [id, label, icon, command, fn, hold] of GOD) {
  registerGodItem({ id: `wildcat.${id}`, tab: 'chaos', section: 'Oil field', label, icon, feature: NAME, kind: 'button', hold, command, onPress: () => sys?.toast(fn()) });
}

// ─────────────────────────────── codex ───────────────────────────────

registerCodex({
  id: 'T7-N08', title: 'Wildcat oil fields', pitch: 'Floating cities of steel and fire. Blow the well, set the sea alight, then cap it with a bomb.', category: 'World', feature: NAME,
  controls: {
    pc: '< (the key left of Z) or Numpad * = WELL ⚠ within 600 m of a platform: blow out → ignite → snuff. Every weapon works: hit the wellbay (drilling end) to blow it, cut two legs to topple the rig, a big charge within 15 m of the fire column\'s base snuffs it. F boards the supply boats / FPSO / tanker / the heli on the pad. Shoot the dark crude sheen on the water (`wildcat sheen`) and it all goes up; fuel barrels and tanker slicks on the water feed the burning sea. Watch the lifeboats drop off the quarters at the alarm and the crew shuttle land every 4 minutes.',
    pad: 'D-pad ↑ (SPECIAL3) on a field = WELL ⚠ (car / on foot / heli); weapons as usual.',
    phone: 'WELL ⚠ context button on a field; God ▸ Chaos ▸ Oil field for everything else.',
  },
  actions: ['wildcat.well', 'wildcat.wellPad'],
  tryIt: 'wildcat nearest; wait 6; wildcat blowout',
});

// ─────────────────────────────── video maker ───────────────────────────────

const VIEWS: WildcatView[] = ['orbit', 'deck', 'sea', 'top'];
registerAgentCommand(
  'wildcat',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the wildcat feature is off';
    const a0 = (args[0] ?? 'nearest').toLowerCase();
    const rest = args.slice(1);
    switch (a0) {
      case 'nearest':
      case 'go':
        return flyTo(ctx, S.field() ?? S.index.firstField());
      case 'night':
        return flyTo(ctx, S.field() ?? S.index.firstField(), true);
      case 'blowout':
      case 'blow':
        return S.blowout();
      case 'ignite':
      case 'spark':
        return S.ignite();
      case 'sea':
        return S.sea(undefined, rest[0] ? +rest[0] : undefined);
      case 'topple': {
        const leg = (rest[0] ?? 'ne').toLowerCase() as LegId;
        if (!['ne', 'nw', 'se', 'sw'].includes(leg)) return 'error: wildcat topple ne|nw|se|sw';
        return S.topple(undefined, leg);
      }
      case 'rupture':
        return S.rupture(undefined, rest[0] ? +rest[0] : undefined);
      case 'snuff':
      case 'cap':
        return S.snuff(undefined, true);
      case 'reset':
        return S.reset();
      case 'view':
      case 'cam': {
        const v = (rest[0] ?? 'orbit').toLowerCase();
        if (v === 'off') {
          if (ctx.cameraRig.override?.owner === 'wildcat.view') ctx.cameraRig.setOverride?.(null);
          return '🎥 view off';
        }
        if (!VIEWS.includes(v as WildcatView)) return 'error: wildcat view orbit|deck|sea|top|off';
        const f = S.field();
        if (!f) return 'error: no field';
        ctx.cameraRig.setOverride?.(new WildcatCam(S, f, v as WildcatView));
        return `🎥 ${v} on ${f.name}`;
      }
      case 'ships': {
        const f = S.field();
        const s = f ? S.site(f) : null;
        if (!s?.life) return 'error: the field is not built (wildcat nearest first)';
        const n = Math.max(1, Math.min(8, +(rest[0] ?? 3) || 3));
        return `⚓ ${s.life.addBoats(n)} more boats on the field`;
      }
      case 'sheen':
      case 'slick': {
        // N08-b: crude on the water 250 m downstream of the platform joins the sea (sheen = unlit: shoot it)
        const f = S.field();
        if (!f) return 'error: no oil field';
        const burn = a0 === 'slick';
        const r = Math.max(10, Math.min(120, +(rest[0] ?? 40) || 40));
        const a = f.yaw + 2.2;
        S.feedSea(f.ax + Math.sin(a) * 250, f.az + Math.cos(a) * 250, r, burn, burn ? 'slick' : 'sheen');
        return burn ? `🔥 a burning slick joins ${f.name}'s sea (now ${Math.round(f.seaR)} m)` : `🛢️ a crude sheen spreads ${Math.round(f.seaR)} m on the water off ${f.name} · any spark lights it (4 min)`;
      }
      case 'abandon':
      case 'evacuate': {
        const f = S.field();
        const s = f ? S.site(f) : null;
        if (!s?.life) return 'error: the field is not built (wildcat nearest first)';
        s.life.evac.alarm();
        return `🚨 ${f!.name}: ABANDON PLATFORM · the crew run for the lifeboats (they drop in ~7 s), the rest jump`;
      }
      case 'shuttle':
      case 'heli': {
        const f = S.field();
        const s = f ? S.site(f) : null;
        if (!s?.life) return 'error: the field is not built (wildcat nearest first)';
        return s.life.shuttle.call();
      }
      case 'list':
        return S.fields().map((f) => `${f.id} · ${f.name} · ${f.x} ${f.z} · ${f.depth} m · ${f.state}${f.realised ? ' · built' : ''}`).join('\n') || 'no fields yet';
      case 'info':
        return JSON.stringify(S.info());
      default: {
        const f = S.index.byId(a0) ?? S.index.byId(`f${a0}`);
        if (f) return flyTo(ctx, f);
        return 'error: wildcat [nearest|<n>|night] · blowout · ignite · sea [m] · topple [ne|nw|se|sw] · rupture [valve 0–5] · snuff · reset · view orbit|deck|sea|top|off · ships <n> · sheen|slick [m] · shuttle · abandon · list · info';
      }
    }
  },
  'wildcat [nearest|<n>|night] (a heli 600 m off an oil field, 200 m up) · wildcat blowout (gas cloud → it ignites in 4–8 s or on any spark → 120 m fire column) · wildcat ignite · wildcat sea [radius m] (burning sea now) · wildcat topple [ne|nw|se|sw] (cut two legs: the platform goes over) · wildcat rupture [valve] (boiling sea: ships sink in it) · wildcat snuff (a big charge at the column base caps the well) · wildcat reset · wildcat view orbit|deck|sea|top|off · wildcat ships <n> · wildcat sheen [m] (unlit crude on the water: any spark lights it) · wildcat slick [m] (a burning slick joins the sea) · wildcat abandon (the general alarm: lifeboats drop, crew jump and swim) · wildcat shuttle (the crew heli, next leg now: off the pad to the coast, or in from the coast) · wildcat list|info (T7-N08)',
  { feature: NAME, aliases: ['oilfield', 'rig'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);
