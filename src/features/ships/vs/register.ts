import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../../game/registry';
import { registerMapAction } from '../../../ui/map/actions';
import { SHIP_SPECS } from '../config';
import { ALL_PLANE_TYPES, type PlaneTypeId } from '../../../plane/types';
import { DECK_GEO } from './Arrestor';
import type { ShipsSystem } from '../Ships';
import { AIMS, aimWorld, defaultAim, pickShip, ramAim, shipSource, type AimKey } from './ShipTargets';

/**
 * SH05 · planes vs ships: commands (`ramship` = `ram ship …`, `shootship` = `shoot ship …`, `land carrier`), map
 * actions (RAM / LAND on a ship card), the X01 ship lock source, Codex, agent state. Registered from the ships index.
 */

const NAME = 'ships';
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();

export function registerVs(getSys: () => ShipsSystem | null, getCtx: () => GameContext | null): void {
  const run = (c: string) => void getCtx()?.commands.run(c);

  const ramCmd = (a: string[], _raw: string, ctx: GameContext): string => {
    const sys = getSys();
    const M = ctx.missiles;
    if (!sys || !M?.ramShip) return 'error: the ships feature is off';
    if (a[0] === 'off' || a[0] === 'stop') return M.ramShip(null);
    if (ctx.game.mode !== 'plane' || !ctx.planes.active || ctx.planes.crashed) return 'error: fly a plane first (fly jumbo over sea agl 35 speed 120), then ram ship nearest';
    const r = pickShip(ctx, sys, a[0] === 'aim' ? 'nearest' : a[0]);
    if (!r) return 'error: no ship (ship spawn liner ahead 2000, or ships to list them)';
    const ai = a.indexOf('aim');
    const want = (ai >= 0 ? a[ai + 1] : '') as AimKey;
    const key: AimKey = (AIMS as readonly string[]).includes(want) ? want : defaultAim(r);
    const rep = M.ramShip(ramAim(ctx, sys, r.id, key), `${SHIP_SPECS[r.type].name} (${key})`);
    if (rep.startsWith('error')) return rep;
    aimWorld(sys, r, key, _p);
    const d = ctx.planes.state.position.distanceTo(_p);
    return `${rep} · #${r.id} ${SHIP_SPECS[r.type].kind}, ${(d / 1000).toFixed(1)} km · aim ${key} (bow|bridge|mid|stern|funnel|deckpark|stacks) · "ram ship off" to stop`;
  };
  registerAgentCommand('ramship', ramCmd, 'ramship <id|nearest|type> [aim bow|bridge|mid|stern|funnel|deckpark|stacks] · ramship off — the RAM autopilot dives your plane into a ship, leading it (same as "ram ship …")', { feature: NAME });

  const shootCmd = (a: string[], _raw: string, ctx: GameContext): string => {
    const sys = getSys();
    const W = ctx.weapons;
    if (!sys || !W) return 'error: ships or weapons are off';
    const r = pickShip(ctx, sys, a[0]);
    if (!r || !r.rail) return 'error: no ship near enough (within ~1.5 km of the camera it becomes real)';
    const n = Math.max(1, Math.min(6, Number(a.find((x) => /^\d+$/.test(x)) ?? 2)));
    const ai = a.indexOf('aim');
    const want = (ai >= 0 ? a[ai + 1] : '') as AimKey;
    const key: AimKey = (AIMS as readonly string[]).includes(want) ? want : 'mid';
    const src = shipSource(ctx, getSys);
    const list: import('../../weapons/types').WeaponTarget[] = [];
    aimWorld(sys, r, key, _p, _v);
    src.collect(_p, 50, list);
    const tgt = list.find((t) => t.key === `ship:${r.id}`) ?? null;
    if (!tgt) return 'error: that ship has no lock point yet';
    aimWorld(sys, r, key, tgt.pos, tgt.vel);
    // an air-defence salvo from the camera's side, 1.4 km out and 260 m up
    const cam = ctx.engine.camera.position;
    _d.set(cam.x - _p.x, 0, cam.z - _p.z);
    if (_d.lengthSq() < 1) _d.set(1, 0, 0);
    _d.normalize();
    for (let i = 0; i < n; i++) {
      const from = _p.clone().addScaledVector(_d, 1400).add(new THREE.Vector3((i - (n - 1) / 2) * 40, 260 + i * 15, 0));
      const dir = _p.clone().sub(from).normalize();
      W.spawnProjectile({ weapon: 'homing', position: from, dir, target: tgt, speed: 320 });
    }
    return `🚀 ${n} seeker missile${n > 1 ? 's' : ''} at #${r.id} ${SHIP_SPECS[r.type].name} (${key}): they hole her (flooding rises: "ship sink ${r.id}")`;
  };
  registerAgentCommand('shootship', shootCmd, 'shootship <id|nearest|type> [n 1..6] [aim …] — an air-defence salvo of seeker missiles homes on a ship and holes it (same as "shoot ship …")', { feature: NAME });

  const landCmd = (a: string[], _raw: string, ctx: GameContext): string => {
    const sys = getSys();
    if (!sys) return 'error: the ships feature is off';
    const w = a[0] === 'carrier' || a[0] === 'ship' || a[0] === 'on' ? a.slice(1) : a;
    const typeWord = w.find((x) => (ALL_PLANE_TYPES as readonly string[]).includes(x) || x === 'trainer');
    const flying = ctx.game.mode === 'plane' && ctx.planes.active && !ctx.planes.crashed ? ctx.planes.state.type : null;
    const type = (typeWord === 'trainer' ? 'prop' : typeWord) as PlaneTypeId | undefined;
    const pt: PlaneTypeId = type ?? flying ?? 'prop';
    const pick = w.find((x) => x !== typeWord && x !== 'auto' && x !== 'manual');
    let r = pick && pick !== 'nearest' ? sys.rec(pick.replace('#', '')) : null;
    if (!r) {
      // the nearest real (near) carrier of either kind
      const me = ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.state.position : ctx.engine.camera.position;
      let bd = 6000 * 6000;
      for (const q of sys.recs) {
        if (q.dead || !q.rail || q.rail.piece || !DECK_GEO[q.type]) continue;
        if (pick && pick !== 'nearest' && q.type !== pick) continue;
        const d = me.distanceToSquared(q.rail.curP);
        if (d < bd) {
          bd = d;
          r = q;
        }
      }
    }
    if (!r || !r.rail || !DECK_GEO[r.type]) {
      if (a.includes('__retry')) return 'error: no carrier could be spawned here (look at the sea)';
      return ctx.commands.run(`ship spawn carrier ahead 1800 speed 12; wait 2; land carrier nearest ${pt} __retry`);
    }
    return sys.mega.carrier.approach(r, pt, !w.includes('manual'));
  };
  // T1 hook (HEALTH-676): 'land' belongs to O02 islands, which hands 'land carrier …' over to this one
  registerAgentCommand('landcarrier', landCmd, 'landcarrier (= land carrier) [id|nearest|carrier|supercarrier] [prop|trainer|bizjet|airliner|jumbo|viper|hammerhead|wraith] [manual] — you on final 2.6 km astern of a carrier on the 3.5° glide path; the LSO autopilot flies the ball down to a wire (stick = take over; manual = you fly). No carrier near: one is spawned ahead. Over 90 m/s (or a jumbo) the wire snaps', { feature: NAME });

  const waveCmd = (a: string[], _raw: string, ctx: GameContext): string => {
    const sys = getSys();
    if (!sys) return 'error: the ships feature is off';
    const nums = a.map(Number).filter((x) => Number.isFinite(x));
    const h = Math.max(1, Math.min(60, nums[0] ?? 15));
    const sp = Math.max(5, Math.min(200, nums[1] ?? 40));
    const DIRS: Record<string, [number, number]> = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0] };
    const from = DIRS[a.find((x) => DIRS[x]) ?? 's'];
    const cam = ctx.engine.camera.position;
    // it starts 3 km out on that side and runs toward (and past) the camera
    const origin = { x: cam.x + from[0] * 3000, z: cam.z + from[1] * 3000 };
    const n = sys.applyWave({ x: -from[0], z: -from[1] }, h, sp, origin);
    return `🌊 a ${Math.round(h)} m wave at ${Math.round(sp)} m/s from 3 km ${a.find((x) => DIRS[x]) ?? 's'}: ${n} near ship${n === 1 ? '' : 's'} will be picked up (first in ~${Math.round(3000 / sp)} s)`;
  };
  registerAgentCommand('shipwave', waveCmd, 'shipwave [height m 1..60] [speed m/s] [from n|e|s|w] — a wave front (the E04 / F04 hook) starts 3 km out and runs past the camera: every near ship surfs it (off the rails, small ones thrown ashore)', { feature: NAME });

  // ── map: RAM / LAND on a ship card ──
  registerMapAction({
    id: 'ships.ram',
    label: 'RAM',
    icon: '💥',
    targets: ['ship'],
    feature: NAME,
    order: 20,
    when: (t, ctx) => !!t.id && !!getSys()?.rec(t.id) && ctx.game.mode === 'plane' && ctx.planes.active && !ctx.planes.crashed,
    run: (t, ctx) => (t.id ? ramCmd([t.id], '', ctx) : 'error: no ship'),
    doc: 'flying: the RAM autopilot dives your plane into this ship',
  });
  registerMapAction({
    id: 'ships.land',
    label: 'LAND',
    icon: '🛬',
    targets: ['ship'],
    feature: NAME,
    order: 21,
    when: (t) => {
      const r = t.id ? getSys()?.rec(t.id) : null;
      return !!r && (r.type === 'supercarrier' || r.type === 'carrier');
    },
    run: (t, ctx) => (t.id ? ctx.commands.run(`land carrier ${t.id}`) : 'error: no ship'),
    doc: 'you on final behind this carrier, the approach assist flies the ball down to a wire',
  });

  registerAgentState('shipvs', () => {
    const sys = getSys();
    if (!sys) return null;
    return { hits: sys.hits.info(), trap: sys.mega.carrier.lastTrap, arrest: sys.mega.carrier.arrestInfo() };
  });

  registerGodItem({ id: 'ships.ramNearest', tab: 'world', section: 'Ships', label: 'Ram the nearest ship (flying)', icon: '💥', feature: NAME, kind: 'button', onPress: () => run('ram ship nearest'), command: 'ram ship nearest' });
  registerGodItem({ id: 'ships.landCarrier', tab: 'world', section: 'Ships', label: 'Trainer: land on the carrier (wires)', icon: '🪝', feature: NAME, kind: 'button', onPress: () => run('land carrier nearest prop'), command: 'land carrier nearest prop' });
  registerGodItem({ id: 'ships.snapWire', tab: 'world', section: 'Ships', label: 'Jumbo onto the carrier (wire snaps)', icon: '🧨', feature: NAME, kind: 'button', onPress: () => run('land carrier nearest jumbo'), command: 'land carrier nearest jumbo' });
  registerGodItem({ id: 'ships.throughLiner', tab: 'world', section: 'Ships', label: 'Jumbo through a liner', icon: '🛳️', feature: NAME, kind: 'button', onPress: () => run(THROUGH), command: THROUGH });

  registerCodex({
    id: 'SH05',
    title: 'Plane vs ship',
    pitch: 'Ram them, land on them, avalanche their cargo into the sea. Fly a jumbo low across the water into a cruise liner: the nose goes in one side of the superstructure and the fireball blows out of the other, cushions and paper spilling from the cabins, burning wreckage on the pool deck and the whole liner heeling under the blow. Hit hard enough and the upper block is torn clean off. Hulls take holes and flood, fuel sets two sections burning, a hit on the waterline of a small ship snaps it in two. Or do it right: line up on the carrier, the hook drops by itself, catch the third wire and stop in 100 m while the ship sails on under you. Come in too fast and the wire snaps, whipping across the deck through the parked jets. Dive into a container ship and its stacks avalanche into the sea: boxes bobbing everywhere, and sometimes one bursts into a fleet of rubber ducks.',
    category: 'Vehicles',
    feature: NAME,
    controls: {
      pc: 'Fly as usual · N map → tap a ship → RAM (the autopilot dives into it) or LAND (carriers) · G gear on approach; the hook drops by itself near a carrier · Tab → World → Ships: Ram the nearest ship / Jumbo through a liner',
      pad: 'Fly as usual · MAP → ship → RAM / LAND · GOD → World → Ships',
      phone: 'Flight controls unchanged · ☰ MAP → ship card → RAM or LAND · ☰ GOD → World → Ships',
    },
    tryIt: 'day; weather clear; land carrier nearest prop',
  });
}

/** The filmable "Through the liner" setup. */
export const THROUGH = 'day; fly jumbo over sea agl 35 speed 120; wait 1; ship spawn liner ahead 3000 speed 8; wait 1; ram ship nearest aim bridge; cam chase';
