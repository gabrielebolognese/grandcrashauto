import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import { IceSystem, type IceApi } from './IceSystem';

/**
 * E06 · Glacier calving (T4): blue-white ice cliffs 40–80 m tall over the arctic sea. Shoot, bomb or crash into one:
 * a crack like a gunshot, a column the size of an apartment block leans out and falls into the sea (a huge splash,
 * an E04 wave), and rolls over as a brand-new iceberg (Rapier + O01 buoyancy: drivable, landable, capsizes when
 * tall). One front in three has a floating ice shelf pre-fractured into Voronoi cells: a big blast, a nuke or three
 * calvings in a minute crack it open in every direction (cyan lines racing at 120 m/s) and the floes drift apart,
 * tilting, sliding whatever stands on them into the water. Some shelves hide something frozen for a very long time.
 * Fronts: arctic shores (own lattice: B08's iceCliffsInRect has not landed) or `glacier raise` on ANY shore.
 * Codex E06, commands `calve`, `shelf`, `glacier` (T6 owns `ice`), API ctx.features.ice.
 */

declare module '../../game/features' {
  interface FeatureMap {
    ice: IceApi;
  }
}

let sys: IceSystem | null = null;

registerFeature({
  name: 'ice',
  ids: ['E06'],
  slot: 'fx',
  order: 6,
  create(ctx: GameContext) {
    sys = new IceSystem(ctx);
    return sys;
  },
});

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `🧊 ${r.replace(/^ok:\s*/, '')}`, ms: 2800 });
};

// ── commands (the video maker) ──
const CALVE_DOC =
  'calve [nearest|<frontId>] [count 1–16] · E06: the nearest glacier front drops `count` sea-face columns (crack now, a 1–2 s pause, ' +
  'the lean, in the sea ≈ 6–8 s later: splash, wave, a new iceberg). No front near? One rises on the nearest shore first. ' +
  'e.g. `calve`, `calve nearest 5`, `calve gf:-12:30 3`';
const SHELF_DOC =
  'shelf collapse [nearest|<frontId>] · shelf status · E06: the nearest ice shelf cracks open from its middle (cyan cracks at 120 m/s) ' +
  'and breaks into 24–60 floes that drift, tilt up to 35° and dump whatever stands on them into the sea (+ an E04 wave). ' +
  'No shelf near? A glacier with a shelf rises on the nearest shore first.';
const GLACIER_DOC =
  'glacier status | list | raise [shelf] [ufo|skeleton|bomber] | goto [front|shelf] [air|ground|along] [agl N] [as <vehicle>] | restore · ' +
  'E06 glacier fronts: status = {fronts, known, shelves, bergs, physical, floes, collapsing, secretFound}; raise = a front on the ' +
  'nearest sea shore (shelf = with an ice shelf, a kind = a frozen secret inside it); goto shelf ground = on the shelf facing the cliff, ' +
  'goto front ground = on top of the glacier facing the sea, air = 1.5 km out facing it, along = low along the face (as jet by default); ' +
  'restore = every front and shelf back as new.';

registerAgentCommand('calve', (w) => {
  if (!sys) return 'error: ice not ready';
  let target: string | undefined;
  let count = 1;
  for (const a of w) {
    if (/^\d+$/.test(a)) count = parseInt(a, 10);
    else target = a;
  }
  return sys.calve(target, count);
}, CALVE_DOC, { feature: 'ice' });

registerAgentCommand('shelf', (w) => {
  if (!sys) return 'error: ice not ready';
  const v = w[0] ?? 'status';
  if (v === 'status') return JSON.stringify(sys.status());
  if (v === 'collapse' || v === 'break') return sys.collapse(w[1]);
  return `error: ${SHELF_DOC}`;
}, SHELF_DOC, { feature: 'ice' });

registerAgentCommand('glacier', (w) => {
  if (!sys) return 'error: ice not ready';
  const v = w[0] ?? 'status';
  if (v === 'status') return JSON.stringify(sys.status());
  if (v === 'list') return sys.list();
  if (v === 'restore') {
    sys.restoreAll();
    return 'ok: every glacier front and ice shelf restored';
  }
  if (v === 'raise') {
    let egg = undefined as ReturnType<IceSystem['eggKindOf']>;
    for (const a of w.slice(1)) egg = sys.eggKindOf(a) ?? egg;
    const shelf = w.includes('shelf') || egg ? true : w.includes('noshelf') ? false : undefined;
    return sys.raise({ shelf, egg });
  }
  if (v === 'goto' || v === 'go') {
    const what = w.includes('shelf') ? 'shelf' : 'front';
    const how = w.includes('ground') || w.includes('car') ? 'ground' : w.includes('along') ? 'along' : 'air';
    let agl = 0;
    let as = '';
    for (let i = 1; i < w.length; i++) {
      if (/^\d+$/.test(w[i])) agl = parseInt(w[i], 10);
      if (w[i] === 'as' && w[i + 1]) as = w[i + 1];
    }
    if (!as && w.includes('car')) as = 'car';
    return sys.goto(what, how, agl, as);
  }
  return `error: ${GLACIER_DOC}`;
}, GLACIER_DOC, { feature: 'ice', aliases: ['glaciers'] });

registerAgentState('ice', () => sys?.stateJson() ?? null);

// ── Tab → Chaos → Ice ──
const GOD: { id: string; label: string; icon: string; run: (s: IceSystem) => string; command: string }[] = [
  { id: 'ice.calve', label: 'Calve glacier (nearest)', icon: '🧊', run: (s) => s.calve(undefined, 1), command: 'calve nearest' },
  { id: 'ice.calve5', label: 'Calve 5 columns, one after another', icon: '🏔️', run: (s) => s.calve(undefined, 5), command: 'calve nearest 5' },
  { id: 'ice.collapse', label: 'Collapse ice shelf (nearest)', icon: '💥', run: (s) => s.collapse(), command: 'shelf collapse nearest' },
  { id: 'ice.raise', label: 'Raise a glacier on the nearest shore', icon: '🗻', run: (s) => s.raise({}), command: 'glacier raise' },
  { id: 'ice.raiseShelf', label: 'Raise a glacier with an ice shelf', icon: '🧊', run: (s) => s.raise({ shelf: true }), command: 'glacier raise shelf' },
  { id: 'ice.gotoShelf', label: 'Truck onto the nearest ice shelf', icon: '🚚', run: (s) => s.goto('shelf', 'ground', 0, 'truck'), command: 'glacier goto shelf ground as truck' },
  { id: 'ice.gotoAlong', label: 'Fly low along the ice front (jet)', icon: '✈️', run: (s) => s.goto('front', 'along', 60, 'jet'), command: 'glacier goto front along' },
  { id: 'ice.restore', label: 'Restore glaciers and shelves', icon: '♻️', run: (s) => (s.restoreAll(), 'ok: glaciers restored'), command: 'glacier restore' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Ice',
    label: g.label,
    icon: g.icon,
    feature: 'ice',
    kind: 'button',
    onPress: () => {
      const s = sys;
      if (!s) return;
      say(s.ctx, g.run(s));
    },
    command: g.command,
  });
}

// ── Teleport → Places: glacier fronts (seen from the sea) + found secrets ──
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys) return [];
  void ctx;
  const out: PlaceDef[] = [];
  for (const p of sys.placeList()) {
    out.push({ id: `ice.${p.id}`, name: `${p.name}${p.shelf ? ' (ice shelf)' : ''}`, icon: '🏔️', category: 'site', feature: 'ice', ax: p.ax, az: p.az, arrive: { agl: 150, heading: p.heading } });
  }
  for (const s of sys.secrets) out.push({ id: `ice.secret.${s.id}`, name: `Frozen: ${s.name}`, icon: '❄️', category: 'site', feature: 'ice', ax: s.ax, az: s.az, arrive: { agl: 120 } });
  return out;
});

// ── chaos: a glacier lets go (only when a front stands near you) ──
registerChaosEvent({
  id: 'calving',
  title: 'Glacier calving',
  icon: '🧊',
  feature: 'ice',
  weight: 0.6,
  minLevel: 2,
  cooldown: 120,
  favour: false,
  needs: () => !!sys && sys.hasFrontNear(),
  place(ctx, _req, out) {
    if (!sys || !sys.nearestFace(out.position)) return false;
    const c = ctx.engine.camera.position;
    out.dir.set(out.position.x - c.x, 0, out.position.z - c.z);
    out.dist = out.dir.length();
    out.dir.normalize();
    out.road = null;
    out.water = true;
    out.near = false;
    out.label = `${(out.dist / 1000).toFixed(1)} km away`;
    return true;
  },
  headline: (w) => `GLACIER CALVING ${w.label}: columns of ice falling into the sea`,
  run() {
    const s = sys;
    if (!s) return null;
    const r = s.calve(undefined, 3);
    if (r.startsWith('error')) return null;
    return { duration: 14 };
  },
});

registerCodex({
  id: 'E06',
  title: 'Calving & ice shelves',
  pitch: 'Shoot the glacier: a building of ice falls into the sea.',
  category: 'Disasters',
  feature: 'ice',
  controls: {
    pc: 'Shoot, bomb or crash into an ice cliff (arctic shores, or Tab → Chaos → Ice → Raise a glacier): one rocket drops a column. Big blasts, nukes or three calvings in a minute collapse an ice shelf into drifting floes. Tab → Chaos → Ice → Calve glacier / Collapse ice shelf (nearest). Arctic fronts also calve on their own.',
    pad: 'Your weapons on the ice cliff; GOD → Chaos → Ice → Calve / Collapse.',
    phone: 'FIRE at the ice cliff; ☰ GOD → Chaos → Ice → Calve / Collapse.',
  },
  tryIt: 'glacier goto shelf ground as truck; wait 5; strike carpet me',
});
