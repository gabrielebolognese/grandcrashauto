import type { GameContext } from '../../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../../game/registry';
import { JET_TYPES, type JetTypeId } from '../../../plane/types';
import { len2 } from '../../../core/math';
import { SHIP_SPECS } from '../config';
import { yawToHeading, type ShipRec, type ShipsSystem } from '../Ships';
import { DOMINION } from '../models/designs/supercarrier';

/**
 * SH04 · mega ships: places (Colossus Aurelia, Dominion deck / approach), commands (`megahorn`), Codex, agent state.
 * Registered from the ships feature's index (feature 'ships' claims SH04).
 */

const NAME = 'ships';

/** ABSOLUTE point of a root-space (x, z) on a record (yaw rotation about +Y; port = +X). */
function onShip(r: ShipRec, x: number, z: number): { x: number; z: number } {
  const c = Math.cos(r.yaw);
  const s = Math.sin(r.yaw);
  return { x: r.ax + x * c + z * s, z: r.az - x * s + z * c };
}

function nearestOf(sys: ShipsSystem, ctx: GameContext, type: 'megaliner' | 'supercarrier' | 'driftcity'): ShipRec | null {
  const mine = sys.player.rec;
  if (mine && mine.type === type) return mine;
  const o = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  const cx = cam.x + o.x;
  const cz = cam.z + o.z;
  let best: ShipRec | null = null;
  let bd = Infinity;
  for (const r of sys.recs) {
    if (r.dead || r.type !== type || r.kind === 'wreck') continue;
    const d = len2(r.ax - cx, r.az - cz);
    if (d < bd) {
      bd = d;
      best = r;
    }
  }
  return best;
}

export function registerMega(getSys: () => ShipsSystem | null, getCtx: () => GameContext | null): void {
  const run = (c: string) => void getCtx()?.commands.run(c);
  registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
    const sys = getSys();
    if (!sys || !ctx.origin) return [];
    const out: PlaceDef[] = [];
    const liner = sys.homeOf('megaliner') ?? nearestOf(sys, ctx, 'megaliner');
    if (liner) {
      // 520 m off her port beam, level with the canyon, facing her
      const p = onShip(liner, 520, 40);
      out.push({
        id: 'ships.megaliner', name: 'Colossus Aurelia', icon: '🛳️', category: 'site', feature: NAME, ax: p.x, az: p.z,
        blurb: 'the 450 m mega-liner: two towers, a canyon of trees, a glass dome, a waterpark',
        arrive: { agl: 60, heading: Math.round(yawToHeading(liner.yaw + Math.PI / 2)) },
      });
    }
    const carrier = sys.homeOf('supercarrier') ?? nearestOf(sys, ctx, 'supercarrier');
    if (carrier) {
      const level = carrier.level;
      const deck = onShip(carrier, 8, 10);
      out.push({
        id: 'ships.dominion.deck', name: 'Dominion (deck)', icon: '⚓', category: 'site', feature: NAME, ax: deck.x, az: deck.z,
        ay: level + DOMINION.deckY - SHIP_SPECS.supercarrier.T + 1.2,
        blurb: 'on the supercarrier\'s flight deck, 24 jets parked: F at a jet = board → catapult',
        arrive: { heading: Math.round(yawToHeading(carrier.yaw)) },
      });
      // down the angled deck's axis, 3.2 km out
      const A = DOMINION.angle;
      const app = onShip(carrier, -14 - Math.sin(A) * 3000, -206 - Math.cos(A) * 3000);
      out.push({
        id: 'ships.dominion.approach', name: 'Dominion (approach)', icon: '✈️', category: 'site', feature: NAME, ax: app.x, az: app.z,
        blurb: '3 km astern of the Dominion, 250 m up: line up on the angled deck',
        arrive: { agl: 250, heading: Math.round(yawToHeading(carrier.yaw + A)), speed: 75 },
      });
    }
    const dc = sys.homeOf('driftcity') ?? nearestOf(sys, ctx, 'driftcity');
    if (dc) {
      const p = onShip(dc, 1500, 200);
      out.push({
        id: 'ships.driftcity', name: 'Driftcity', icon: '🏙️', category: 'site', feature: NAME, ax: p.x, az: p.z,
        blurb: 'a 1.6 km floating city in the far seas: 30 towers, a harbour, a runway down its spine',
        arrive: { agl: 220, heading: Math.round(yawToHeading(dc.yaw + Math.PI / 2)) },
      });
      // 5 km out behind the stern on the runway's line, landing toward the bow
      const a = onShip(dc, 0, -800 - 5000);
      out.push({
        id: 'ships.driftcity.approach', name: 'Driftcity (runway approach)', icon: '🛬', category: 'site', feature: NAME, ax: a.x, az: a.z,
        blurb: 'lined up on Driftcity\'s 1,200 m runway, 5 km out, 350 m up',
        arrive: { agl: 350, heading: Math.round(yawToHeading(dc.yaw)), speed: 85 },
      });
    }
    return out;
  }, { feature: NAME }));

  registerAgentCommand('megahorn', (_a, _raw, ctx) => {
    const sys = getSys();
    if (!sys) return 'error: the ships feature is off';
    const r = nearestOf(sys, ctx, 'megaliner');
    if (!r) return 'error: no mega-liner (ship spawn megaliner ahead 900, or teleport ships.megaliner)';
    sys.blow(r, true, 1);
    return sys.mega.lastHorn;
  }, 'megahorn · the nearest Colossus Aurelia (or yours) blows its MEGAHORN: 4 s, heard 10 km away, the camera shakes within 1 km, glass bursts within 300 m', { feature: NAME });

  /** the near supercarrier (rail) with a deck, else null */
  const nearCarrier = (sys: ShipsSystem, ctx: GameContext): ShipRec | null => {
    const r = nearestOf(sys, ctx, 'supercarrier');
    return r && r.rail && !r.rail.piece ? r : null;
  };
  const jetWord = (w: string | undefined): JetTypeId | null => (w && (JET_TYPES as readonly string[]).includes(w) ? (w as JetTypeId) : null);

  const carrierCmd = (a: string[], _raw: string, ctx: GameContext): string => {
    const sys = getSys();
    if (!sys) return 'error: the ships feature is off';
    const C = sys.mega.carrier;
    const verb = a[0] ?? 'info';
    if (verb === 'info') return JSON.stringify(C.info());
    const r = nearCarrier(sys, ctx);
    if (!r) {
      const home = sys.homeOf('supercarrier');
      if (home && verb !== 'reset') return ctx.commands.run(`teleport ships.dominion.deck; wait 3; carrier ${a.join(' ')}`);
      return 'error: no supercarrier near (teleport ships.dominion.deck, or ship spawn supercarrier ahead 900)';
    }
    const deck = C.decks.get(r.id);
    if (verb === 'launch') {
      const n = Number(a.find((w) => /^\d+$/.test(w)) ?? 6);
      return C.launchAll(r, n, jetWord(a.find((w) => !!jetWord(w))));
    }
    if (verb === 'strike') {
      const t = ctx.commands.findTarget(a.slice(1));
      if (!t) return 'error: carrier strike <place> (downtown, beach, airport, a tower, x z…)';
      return C.strike(r, t.x, t.z, t.name);
    }
    if (!deck) return 'error: the deck is not loaded yet (wait a second)';
    if (verb === 'reset') {
      C.restore(deck);
      return 'deck park restored: 24 jets';
    }
    if (verb === 'cookoff' || verb === 'fire') return C.ignite(deck);
    if (verb === 'land' || verb === 'approach' || verb === 'trap') return C.approach(r, jetWord(a[1]) ?? 'viper', verb !== 'approach');
    if (verb === 'defence' || verb === 'defense') {
      C.defence = a[1] === 'off' ? false : a[1] === 'on' ? true : !C.defence;
      return `point defence ${C.defence ? 'ON: the 4 mounts fire at planes diving at her within 2 km' : 'off'}`;
    }
    return 'error: carrier launch [n] [viper|hammerhead|wraith] · carrier strike <place> · carrier defence on|off · carrier cookoff · carrier land|approach [jet] · carrier reset · carrier info';
  };
  registerAgentCommand('carrier', carrierCmd, 'carrier launch [n] [viper|hammerhead|wraith] (AI jets off the catapults, 2 every 8 s, forming a vee that flies past the island) · carrier strike <place> (the vee flies there and dives in) · carrier defence on|off (point defence: 4 mounts fire at planes diving at her within 2 km) · carrier cookoff (a parked jet catches fire: the deck park cooks off one by one, the deck floods) · carrier land [viper|hammerhead|wraith] (you in a jet on final 2.2 km astern, the LSO autopilot flies it down onto an arresting wire: TRAPPED, slow-mo, then full throttle = taxi to a catapult) · carrier approach [jet] (the same, you fly it: hook drops by itself) · carrier reset (24 jets back) · carrier info', { feature: NAME });

  registerAgentCommand('catapult', (a, _raw, ctx) => {
    const hal = ctx.features.halcyon?.catapult(); // T7-N02: on a Halcyon deck / its trap the Halcyon's catapult fires
    if (hal) return hal;
    const sys = getSys();
    if (!sys) return 'error: the ships feature is off';
    const r = nearCarrier(sys, ctx);
    if (!r) {
      if (sys.homeOf('supercarrier')) return ctx.commands.run(`teleport ships.dominion.deck; wait 3; catapult ${a.join(' ')}`);
      return 'error: no supercarrier (ship spawn supercarrier ahead 900)';
    }
    const deck = sys.mega.carrier.decks.get(r.id);
    if (!deck) return 'error: the deck is not loaded yet (wait a second)';
    return sys.mega.carrier.playerLaunch(deck, -1, 3);
  }, 'catapult · you in a jet on the Dominion\'s free bow catapult, launched after 3 s (75 m/s off the deck)', { feature: NAME });

  registerGodItem({ id: 'ships.launchAll', tab: 'world', section: 'Ships', label: 'Carrier: launch all (6 jets)', icon: '🛫', feature: NAME, kind: 'button', onPress: () => run('carrier launch 6'), command: 'carrier launch 6' });
  registerGodItem({ id: 'ships.strike', tab: 'world', section: 'Ships', label: 'Carrier strike downtown', icon: '🎯', feature: NAME, kind: 'button', onPress: () => run('carrier strike downtown'), command: 'carrier strike downtown' });
  registerGodItem({
    id: 'ships.pd', tab: 'world', section: 'Ships', label: 'Carrier point defence', icon: '🛡️', feature: NAME, kind: 'toggle',
    get: () => !!getSys()?.mega.carrier.defence,
    set: (v) => {
      const s2 = getSys();
      if (s2) s2.mega.carrier.defence = !!v;
    },
    command: 'carrier defence on|off',
  });
  registerGodItem({ id: 'ships.trap', tab: 'world', section: 'Ships', label: 'Me: trap landing on the carrier', icon: '🪝', feature: NAME, kind: 'button', onPress: () => run('carrier land'), command: 'carrier land' });
  registerGodItem({ id: 'ships.jetCat', tab: 'world', section: 'Ships', label: 'Me: jet on the catapult', icon: '✈️', feature: NAME, kind: 'button', onPress: () => run('catapult'), command: 'catapult' });

  // SH04-b · Driftcity's towers topple
  const towerCmd = (a: string[], _raw: string, ctx: GameContext): string => {
    const sys = getSys();
    if (!sys) return 'error: the ships feature is off';
    const T = sys.mega.towers;
    const verb = a[0] ?? 'info';
    if (verb === 'info') return JSON.stringify(T.info());
    const r = nearestOf(sys, ctx, 'driftcity');
    if (!r || !r.rail) {
      if (sys.homeOf('driftcity') && verb !== 'rebuild') return ctx.commands.run(`teleport ships.driftcity; wait 4; driftcity ${a.join(' ')}`);
      return 'error: no Driftcity near (teleport ships.driftcity, or ship spawn driftcity ahead 2000)';
    }
    if (verb === 'rebuild' || verb === 'reset') return `Driftcity rebuilt: ${T.rebuild(r)} towers back up`;
    if (verb === 'topple' || verb === 'domino' || verb === 'all') {
      const w = a[1] ?? (verb === 'topple' ? 'tallest' : '');
      if (verb === 'all' || w === 'all') return T.toppleAll(r);
      const n = Number(w);
      const pick = Number.isFinite(n) && n >= 1 ? n - 1 : w === 'random' ? -2 : -1;
      return T.command(r, pick, verb === 'domino');
    }
    return 'error: driftcity topple [n|tallest|random|all] · driftcity domino · driftcity rebuild · driftcity info';
  };
  registerAgentCommand('driftcity', towerCmd, 'driftcity topple [n|tallest|random|all] (a Driftcity tower goes over across the runway: stub stays, 2–7 segments tumble, dust, glass, slow-mo; falling segments knock other towers over) · driftcity domino (the tallest falls into its neighbours) · driftcity rebuild (every tower back, rubble cleared) · driftcity info (JSON: fallen per ship, segments, counts, last)', { feature: NAME });
  registerGodItem({ id: 'ships.driftTopple', tab: 'world', section: 'Ships', label: 'Driftcity: topple the tallest tower', icon: '🏙️', feature: NAME, kind: 'button', onPress: () => run('driftcity topple tallest'), command: 'driftcity topple tallest' });
  registerGodItem({ id: 'ships.driftDomino', tab: 'world', section: 'Ships', label: 'Driftcity: domino the skyline', icon: '🀱', feature: NAME, kind: 'button', onPress: () => run('driftcity domino'), command: 'driftcity domino' });
  registerGodItem({ id: 'ships.driftRebuild', tab: 'world', section: 'Ships', label: 'Driftcity: rebuild towers', icon: '🏗️', feature: NAME, kind: 'button', onPress: () => run('driftcity rebuild'), command: 'driftcity rebuild' });

  registerAgentState('mega', () => {
    const sys = getSys();
    if (!sys) return null;
    const one = (t: 'megaliner' | 'supercarrier' | 'driftcity') => {
      const r = sys.homeOf(t);
      return r ? { id: r.id, ax: Math.round(r.ax), az: Math.round(r.az), heading: Math.round(yawToHeading(r.yaw)), kn: Math.round(r.v / 0.514444), state: sys.stateOf(r) } : null;
    };
    return { megaliner: one('megaliner'), supercarrier: one('supercarrier'), driftcity: one('driftcity'), megahorns: sys.mega.hornCount, searching: sys.homes.busy, carrier: sys.mega.carrier.info(), towers: sys.mega.towers.info() };
  });

  registerCodex({
    id: 'SH04',
    title: 'Mega ships',
    pitch: 'A 450 m liner and a supercarrier that launches jets: drive them, launch from them, sink them. The Colossus Aurelia is a floating city block: two white towers twenty decks high with a canyon of trees between them, a glass dome theatre on the bow, a waterpark with three spiral slides, forty lifeboats and a crowd on deck. Its MEGAHORN is heard 10 km away and rattles your camera from a kilometre. Scuttle it and it breaks twice: three pieces, three whirlpools. The Dominion supercarrier runs at 30 knots with 24 jets parked on deck: walk up to one and press F, it taxis onto a catapult, the blast deflector rises, steam hisses, full throttle and you are flung off the bow at 270 km/h. Order a launch and six jets roar off two by two and form a vee overhead, then fly past the island at 60 m; send them on a strike and they dive into the target one after another. Set the deck park on fire and the jets cook off one by one, blowing apart and holing the deck until she floods. Come back in a jet and the hook drops by itself: catch a wire and you are slammed to a stop in a slow-mo beat while the deck crew cheers, then full throttle taxis you straight back onto a catapult. Out in the far seas, Driftcity\'s thirty towers can be knocked over: hit one hard enough and it topples across the runway in pieces, and the falling pieces knock its neighbours over like dominoes.',
    category: 'Vehicles',
    feature: NAME,
    controls: {
      pc: 'Tab → Teleport → Colossus Aurelia / Dominion (deck) / Dominion (approach) · Tab → Spawn → Ships · F next to a parked jet = board → taxi → catapult → Shift to full throttle = LAUNCH · H at the Aurelia\'s helm = MEGAHORN · Tab → World → Ships: Carrier launch all / strike / me on the catapult / trap landing / Driftcity topple, domino, rebuild · land a jet on the angled deck = trap (hook is automatic)',
      pad: 'X (INTERACT) next to a parked jet = board · RT throttle to full = LAUNCH (also after a trap landing) · GOD → World → Ships: launch all, strike, jet on the catapult, trap landing, Driftcity towers',
      phone: 'JET button next to a parked jet · throttle slider to full or the LAUNCH chip = launch · ☰ GOD → World → Ships: launch all, strike, jet on the catapult, trap landing, Driftcity towers',
    },
    actions: ['ship.horn'],
    tryIt: 'day; weather clear; catapult',
  });
}
