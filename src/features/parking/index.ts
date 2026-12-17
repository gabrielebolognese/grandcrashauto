/**
 * T5-N02 · Vertigo + parking decks (feature `parking`, slot postVehicle, `ctx.features.parking`): a 40-storey open
 * helix car park in the start city (134 m, a concrete corkscrew round a glass elevator core, ~1 300 parked cars, a
 * roof ski jump aimed at the tallest downtown tower), smaller decks in the towns, every floor a D03 slab on 4 column
 * rings: lose a side and the floors above tilt and POUR their cars out; lose all four and they pancake. Any shake
 * starts the car-alarm wave up the tower.
 * Files: gen.ts (pure models) · geo.ts · helixMesh.ts · Deck.ts · Cars.ts · Elevator.ts · Alarm.ts · sound.ts ·
 * ParkingSystem.ts · config.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { PARKING } from './config';
import { HX } from './gen';
import { ParkingSystem } from './ParkingSystem';
import type { Deck } from './Deck';
import type { TownLayout } from '../towns/gen';

const NAME = 'parking';

declare module '../../core/events' {
  interface GameEvents {
    /** A deck was built (Vertigo at boot, town decks with their town). */
    'parking.loaded': { deck: string; name: string; floors: number };
    /** Floors of a deck started to fall (lowest floor index, count). */
    'parking.fall': { deck: string; floor: number; floors: number };
    /** The car-alarm wave started (why: blast | shock | collapse | quake | column | crash | rail | fall | command). */
    'parking.alarm': { deck: string; why: string };
    /** The elevator set off. */
    'parking.lift': { deck: string; dir: 'up' | 'down' };
    /** A car left the roof ski jump (m/s). */
    'parking.launch': { deck: string; speed: number };
  }
}

/** Public API (ctx.features.parking). */
export interface ParkingApi {
  readonly deckCount: number;
  /** Drop the nearest deck (charges on 3 sides of floor `floor`'s column ring). */
  dropDeck(floor?: number): string;
  /** Car-alarm wave on the nearest deck. */
  alarmWave(): string;
  /** S05 hook (TownSystem.build): lots the town must not build (its parking deck stands there). */
  claimTown(L: TownLayout, taken: readonly number[]): number[];
  /** T5-N05: build a town-style deck at an ABSOLUTE street-level point (28 × 40 m, `floors`); id or null. */
  addDeckAbs(id: string, name: string, ax: number, az: number, y0: number, yaw: number, seed: number, floors: number): string | null;
  /** Remove a deck built with addDeckAbs (or any deck by id). */
  remove(id: string): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    parking: ParkingApi;
  }
}

let sys: ParkingSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T5-N02'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    const s = new ParkingSystem(ctx);
    sys = s;
    s.dropDeck = (floor?: number) => dropCmd(ctx, floor ?? 12, 0.3);
    s.alarmWave = () => alarmCmd();
    // phone / pad context button: skip the elevator wait
    const btn = ctx.ui.addButton({
      id: 'parking.lift', slot: 'context', label: '⬆ ROOF', icon: '🛗', modes: ['car', 'foot'], priority: 4,
      visible: () => {
        const e = sys?.vertigo?.elevator;
        if (!e || e.state === 'broken') return false;
        const show = (e.riding && (e.state === 'bottom' || e.state === 'top')) || (!!e.near && e.near !== e.state && (e.state === 'bottom' || e.state === 'top'));
        if (show) btn.setLabel(e.riding ? (e.state === 'bottom' ? '⬆ ROOF' : '⬇ STREET') : 'CALL LIFT');
        return show;
      },
      onPress: () => {
        const e = sys?.vertigo?.elevator;
        if (e) toast(ctx, e.go());
      },
    });
    return s;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────
const toast = (ctx: GameContext, text: string): void => {
  ctx.events.emit('toast', { text });
};
const headingOf = (dx: number, dz: number): number => ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;

/** ABSOLUTE place on a deck: deck axis angle a (rad), radius r, height y above the street, facing (deck angle) f. */
function deckPlace(d: Deck, a: number, r: number, y: number, face: number): { ax: number; az: number; ay: number; heading: number } {
  const m = d.m, c = Math.cos(m.yaw), s = Math.sin(m.yaw);
  const lx = Math.cos(a) * r, lz = Math.sin(a) * r;
  const fx = Math.cos(face), fz = Math.sin(face);
  const wx = lx * c + lz * s, wz = -lx * s + lz * c;
  const hx = fx * c + fz * s, hz = -fx * s + fz * c;
  return { ax: m.ax + wx, az: m.az + wz, ay: m.y0 + y, heading: headingOf(hx, hz) };
}

const roofPlace = (d: Deck) => deckPlace(d, HX.doorR, 8.5, d.F * d.m.floorH + 0.05, HX.doorR);
const streetPlace = (d: Deck) => deckPlace(d, HX.doorG, 31, 0.1, HX.doorG + Math.PI);
const liftPlace = (d: Deck) => deckPlace(d, 0, 0, (d.elevator?.y ?? 0) + 0.1, HX.doorR);

/** Place the player at an exact deck spot (ay honoured: the roof, the elevator). */
function placeAt(ctx: GameContext, id: string): string {
  return ctx.commands.exec(`teleport ${id}`);
}

function pickDeck(): Deck | null {
  if (!sys) return null;
  return sys.nearest() ?? sys.vertigo;
}

function dropCmd(ctx: GameContext, floor: number, stagger: number): string {
  const d = pickDeck();
  if (!d) return 'error: no parking deck loaded';
  if (!d.handle) return 'error: no structural collapse (D03) running';
  const k = Math.max(1, Math.min(d.F - 1, Math.round(floor)));
  const f = ctx.control?.active?.focus;
  const keep = f ? d.sideNearest(f.x, f.z) : 0;
  d.charge(k, keep, stagger);
  sys!.alarm.trigger(d, 'command');
  return `💥 ${d.m.name}: charges on floor ${k}'s columns, ${stagger}s apart (3 sides: the ${d.F - k + 1} floors above lean away from you and pour their cars out) · parking reset puts it back`;
}

function alarmCmd(): string {
  const d = pickDeck();
  if (!d || !sys) return 'error: no parking deck loaded';
  d.alarmT0 = -1;
  sys.alarm.trigger(d, 'command');
  return `🚨 ${d.m.name}: the car-alarm wave runs up ${d.F} floors at ${PARKING.alarm.speed} floors/s (${PARKING.alarm.duration} s)`;
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'parking [list | go roof|street|nearest|lift | lift | drop [floor N] [stagger S] | pancake [floor N] | alarm | fill 0..1 | spawn | reset | info] · Vertigo: a 40-floor helix car park downtown (134 m, glass elevator, roof ski jump aimed at the tallest tower, ~1 300 parked cars) · ' +
  'go roof = on the roof at the foot of the ski jump (gas: the catapult deck flings you at downtown) · go street = in front of the elevator door · lift = into the glass elevator and up (≈ 25 s; stop on the platform for 0.8 s does the same) · ' +
  'drop N = charges on 3 sides of floor N\'s column ring (0.3 s apart): everything above leans away from you, kinks and pours its cars out of the open sides · pancake N = all 4 sides: the top comes straight down and crushes floor after floor · alarm = the car-alarm wave (any blast / shock / quake / column crash within 300 m starts it too) · fill = re-park at that share · spawn = a 6-floor deck 45 m ahead (cars included; town decks: every town of ≥ 12 lots has one behind its main street) · reset = rebuild';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    if (!sys) return 'error: the parking feature is not running';
    const s = sys;
    const sub = args[0] ?? 'list';
    const v = s.vertigo;
    if (sub === 'go' || sub === 'tp') {
      const where = args[1] ?? 'street';
      if (where === 'nearest') {
        const d = pickDeck();
        if (!d) return 'error: no parking deck loaded';
        return placeAt(ctx, d === v ? 'parking-vertigo-street' : `parking-${d.m.id}`);
      }
      if (!v) return 'error: Vertigo is not built yet';
      if (where === 'roof' || where === 'top') return `${placeAt(ctx, 'parking-vertigo-roof')} · roof of Vertigo, the ski jump ahead (gas = catapult)`;
      if (where === 'lift' || where === 'elevator') return `${placeAt(ctx, 'parking-vertigo-lift')} · on the elevator platform`;
      return `${placeAt(ctx, 'parking-vertigo-street')} · Vertigo's elevator door ahead`;
    }
    if (sub === 'lift' || sub === 'elevator' || sub === 'ride') {
      const e = v?.elevator;
      if (!v || !e) return 'error: Vertigo is not built yet';
      if (e.riding) return e.go();
      if (e.state === 'broken') return 'error: the elevator is wrecked (parking reset)';
      e.pending = true;
      const r = placeAt(ctx, 'parking-vertigo-lift');
      return `${r} · 🛗 onto the glass elevator: it sets off as soon as you stand on it (${e.state === 'top' ? 'down to the street' : 'up 134 m, ≈ 25 s'})`;
    }
    if (sub === 'drop' || sub === 'pancake') {
      let floor = 12, stagger = 0.3;
      for (let i = 1; i < args.length; i++) {
        const n = parseFloat(args[i]);
        if (args[i] === 'floor' && Number.isFinite(parseFloat(args[i + 1] ?? ''))) floor = parseFloat(args[++i]);
        else if (args[i] === 'stagger' && Number.isFinite(parseFloat(args[i + 1] ?? ''))) stagger = parseFloat(args[++i]);
        else if (Number.isFinite(n)) floor = n;
      }
      if (sub === 'pancake') {
        const d = pickDeck();
        if (!d) return 'error: no parking deck loaded';
        d.charge(Math.max(1, Math.min(d.F - 1, Math.round(floor))), -1, stagger);
        s.alarm.trigger(d, 'command');
        return `💥 ${d.m.name}: all 4 sides of floor ${Math.round(floor)} blown: the top drops straight down and crushes floor after floor`;
      }
      return dropCmd(ctx, floor, stagger);
    }
    if (sub === 'alarm') return alarmCmd();
    if (sub === 'spawn' || sub === 'deck') {
      const f = ctx.control?.active?.focus;
      if (!f) return 'error: nothing in control';
      const yaw = Math.atan2(-ctx.engine.camera.matrixWorld.elements[8], -ctx.engine.camera.matrixWorld.elements[10]);
      const at = f.clone().set(f.x + Math.sin(yaw) * 45, f.y, f.z + Math.cos(yaw) * 45);
      const d = s.spawnDeck(at, yaw);
      return d ? `🅿️ a ${d.F}-floor parking deck (${d.carCount} cars) 45 m ahead · parking drop 3 · parking alarm` : 'error: deck failed';
    }
    if (sub === 'fill') {
      const d = pickDeck();
      const x = parseFloat(args[1] ?? '');
      if (!d) return 'error: no parking deck loaded';
      if (!Number.isFinite(x)) return 'error: parking fill 0..1';
      d.m.fill = Math.max(0, Math.min(1, x));
      s.cars.removeDeck(d);
      s.cars.addDeck(d);
      return `🚗 ${d.m.name} re-parked: ${d.carCount} cars (${Math.round(d.m.fill * 100)} %)`;
    }
    if (sub === 'reset' || sub === 'rebuild') {
      let n = 0;
      for (const d of s.decks.values()) {
        d.reset();
        n++;
      }
      return n ? `♻️ ${n} parking deck${n > 1 ? 's' : ''} rebuilt, every car back in its bay` : 'no deck loaded';
    }
    if (sub === 'info') {
      const d = pickDeck();
      if (!d) return 'no deck loaded';
      return JSON.stringify({ id: d.m.id, floors: d.F, cars: d.carCount, poured: d.poured, falling: d.falling, colliders: d.collidersOn, lift: d.elevator ? { state: d.elevator.state, y: Math.round(d.elevator.y) } : null, dist: Math.round(d.dist), pool: s.cars.stats });
    }
    const lines = [...s.decks.values()].sort((a, b) => a.dist - b.dist).slice(0, 8).map((d, i) => `  ${i + 1}. ${d.m.name} (parking-${d.m.id}) · ${Math.round(d.dist)} m · ${d.F} floors · ${d.carCount} cars${d.poured ? ` · ${d.poured} poured out` : ''}`);
    return [`🅿️ ${s.decks.size} parking deck${s.decks.size === 1 ? '' : 's'} loaded`, ...lines, '(parking go roof · parking lift · parking drop 18 · parking alarm)'].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['vertigo', 'carpark'] },
);

// ─────────────────────────────── targets / places ───────────────────────────────
registerTargetProvider((words) => {
  if (!sys) return null;
  const q = words.join(' ').trim().replace(/^the /, '');
  if (!['vertigo', 'car park', 'carpark', 'parking', 'parking deck', 'parking garage', 'parking tower'].includes(q)) return null;
  const d = q === 'vertigo' ? sys.vertigo : pickDeck();
  if (!d) return null;
  return { x: d.m.ax, z: d.m.az, name: d.m.name };
}, NAME);

registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      const v = sys?.vertigo;
      const out: PlaceDef[] = [];
      if (v) {
        const r = roofPlace(v), st = streetPlace(v), l = liftPlace(v);
        out.push({ id: 'parking-vertigo-roof', name: 'Vertigo (roof)', icon: '🅿️', category: 'city', feature: NAME, ax: r.ax, az: r.az, ay: r.ay, blurb: '134 m up, at the foot of the ski jump aimed at downtown', arrive: { heading: r.heading } });
        out.push({ id: 'parking-vertigo-street', name: 'Vertigo (street)', icon: '🅿️', category: 'city', feature: NAME, ax: st.ax, az: st.az, ay: st.ay, blurb: 'The 40-floor helix car park: the glass elevator door ahead', arrive: { heading: st.heading } });
        out.push({ id: 'parking-vertigo-lift', name: 'Vertigo elevator', icon: '🛗', category: 'city', feature: NAME, ax: l.ax, az: l.az, ay: l.ay, blurb: 'On the glass car elevator platform', arrive: { heading: l.heading } });
      }
      const n = sys?.nearest();
      if (n && n !== v) {
        const p = deckPlace(n, 0, n.m.hx + 6, 0.1, Math.PI);
        out.push({ id: `parking-${n.m.id}`, name: `${n.m.name} parking deck`, icon: '🅿️', category: 'site', feature: NAME, ax: p.ax, az: p.az, ay: p.ay, blurb: `${n.F}-floor parking deck`, arrive: { heading: p.heading } });
      }
      if (n) {
        const p = n === v && v ? streetPlace(v) : deckPlace(n, 0, n.m.hx + 6, 0.1, Math.PI);
        out.push({ id: 'parking-nearest', name: 'Nearest parking deck', icon: '🅿️', category: 'site', feature: NAME, ax: p.ax, az: p.az, ay: p.ay, blurb: n.m.name, arrive: { heading: p.heading } });
      }
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── god menu, codex, state ───────────────────────────────
const run = (cmd: string) => gctx?.commands.exec(cmd);
registerGodItem({ id: 'parking.roof', tab: 'world', section: 'Vertigo', label: 'Vertigo roof (ski jump)', icon: '🅿️', feature: NAME, kind: 'button', onPress: () => run('parking go roof'), command: 'parking go roof' });
registerGodItem({ id: 'parking.lift', tab: 'world', section: 'Vertigo', label: 'Ride the glass elevator', icon: '🛗', feature: NAME, kind: 'button', onPress: () => run('parking lift'), command: 'parking lift' });
registerGodItem({ id: 'parking.reset', tab: 'world', section: 'Vertigo', label: 'Rebuild the car parks', icon: '♻️', feature: NAME, kind: 'button', onPress: () => run('parking reset'), command: 'parking reset' });
registerGodItem({ id: 'parking.drop', tab: 'world', section: 'Destruction', label: 'Drop Vertigo', icon: '🅿️', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('parking drop 12'), command: 'parking drop 12' });
registerGodItem({ id: 'parking.pancake', tab: 'world', section: 'Destruction', label: 'Pancake Vertigo', icon: '🥞', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('parking pancake 30'), command: 'parking pancake 30' });
registerGodItem({ id: 'parking.alarm', tab: 'world', section: 'Destruction', label: 'Car-alarm wave', icon: '🚨', feature: NAME, kind: 'button', onPress: () => run('parking alarm'), command: 'parking alarm' });

function deckHandle(d: Deck | null): SpawnHandle | null {
  if (!d) return null;
  const id = d.m.id;
  return {
    get alive() {
      return !!sys?.decks.has(id);
    },
    get position() {
      return sys?.decks.get(id)?.root.position ?? null;
    },
    despawn: () => sys?.remove(id),
  };
}

registerSpawnable({
  id: 'parking.deck', name: 'Parking deck', icon: '🅿️', group: 'Props', feature: NAME, footprint: 24, cost: { bodies: 0, draws: 4 },
  spawn: (at) => deckHandle(sys?.spawnDeck(at.position, at.yaw) ?? null),
});

registerCodex({
  id: 'T5-N02', title: 'Vertigo', category: 'Places', feature: NAME,
  pitch: 'A 40-floor helix car park full of cars. Ride it up, launch off the roof, or drop it and watch the cars pour out.',
  controls: {
    pc: 'Drive up the helix, or stop on the glass elevator platform for a second: it takes you 134 m up · on the roof hold W down the striped ski jump (it catapults you at downtown) · any weapon / ram on a column ring',
    pad: 'Same: stop on the elevator platform (or the CALL LIFT / ⬆ ROOF context prompt) · RT down the ski jump · fire at the columns',
    phone: 'Stop on the elevator platform or tap ⬆ ROOF / CALL LIFT · gas down the ski jump · fire at the columns',
  },
  tryIt: 'parking go street; parking lift',
});

registerAgentState(NAME, () => {
  const s = sys;
  if (!s) return null;
  const v = s.vertigo;
  return {
    decks: s.decks.size,
    cars: s.cars.stats.cars,
    poured: s.cars.stats.poured,
    promoted: s.cars.liveCount,
    flying: s.cars.stats.flying,
    rubble: s.cars.stats.rubble,
    crushed: s.cars.stats.crushed,
    falling: [...s.decks.values()].reduce((n, d) => n + d.floorsDown.size, 0),
    alarm: s.alarm.active,
    lift: v?.elevator ? { state: v.elevator.state, y: Math.round(v.elevator.y), rides: v.elevator.rides } : null,
    launches: v?.launches ?? 0,
  };
});
