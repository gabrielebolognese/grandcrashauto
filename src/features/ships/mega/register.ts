import type { GameContext } from '../../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../../game/registry';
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

function nearestOf(sys: ShipsSystem, ctx: GameContext, type: 'megaliner' | 'supercarrier'): ShipRec | null {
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

export function registerMega(getSys: () => ShipsSystem | null): void {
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

  registerAgentState('mega', () => {
    const sys = getSys();
    if (!sys) return null;
    const one = (t: 'megaliner' | 'supercarrier') => {
      const r = sys.homeOf(t);
      return r ? { id: r.id, ax: Math.round(r.ax), az: Math.round(r.az), heading: Math.round(yawToHeading(r.yaw)), kn: Math.round(r.v / 0.514444), state: sys.stateOf(r) } : null;
    };
    return { megaliner: one('megaliner'), supercarrier: one('supercarrier'), megahorns: sys.mega.hornCount, searching: sys.homes.busy };
  });

  registerCodex({
    id: 'SH04',
    title: 'Mega ships',
    pitch: 'A 450 m liner, a supercarrier that launches jets: drive them, launch from them, sink them. The Colossus Aurelia is a floating city block: two white towers twenty decks high with a canyon of trees between them, a glass dome theatre on the bow, a waterpark with three spiral slides, forty lifeboats and a crowd on deck. Its MEGAHORN is heard 10 km away and rattles your camera from a kilometre. Scuttle it and it breaks twice: three pieces, three whirlpools. The Dominion supercarrier runs at 30 knots with 24 jets parked on deck.',
    category: 'Vehicles',
    feature: NAME,
    controls: {
      pc: 'Tab → Spawn → Ships → Colossus Aurelia / Dominion · Tab → Teleport → Colossus Aurelia, Dominion (deck), Dominion (approach) · drive them like any ship (F board, W/S telegraph, A/D rudder) · H on the mega-liner = MEGAHORN',
      pad: 'GOD → Spawn → Ships · GOD → Teleport → Colossus Aurelia / Dominion · at the helm D-pad → = MEGAHORN',
      phone: '☰ GOD → Spawn → Ships · ☰ GOD → Teleport → Colossus Aurelia / Dominion · at the helm: HORN = MEGAHORN',
    },
    actions: ['ship.horn'],
    tryIt: 'day; weather clear; teleport ships.megaliner; wait 3; megahorn',
  });
}
