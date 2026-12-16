/**
 * P03 · Jet weapons (T7): cannons with a lead-computing gunsight, heat-seekers, rocket pods, bombs and flares for the
 * three fighter jets; every hit on a plane damages the part it hits (breakup.damagePart, src/plane/breakup/partDamage.ts:
 * engines burn and tear off, wings split, tails come off, fuselages break in two). The weapons themselves are X01 defs
 * (src/features/weapons); this feature owns the jet side: loadout per jet, gunsight, flares, stores, cluster, bomb cam.
 * Slot postCamera after X01 (order 5): the gunsight and the lead pip read this frame's camera and X01's aim.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { partDamageCommand } from '../../plane/breakup/partDamage';
import type { JetTypeId } from '../../plane/types';
import { missileSystem } from '../weapons/compat';
import { JetWeapons } from './JetWeapons';
import { len2 } from '../../core/math';

const NAME = 'jetweapons';

declare module '../../game/features' {
  interface FeatureMap {
    jetweapons: JetWeapons;
  }
}

let sys: JetWeapons | null = null;
registerFeature({
  name: NAME,
  ids: ['P03'],
  slot: 'postCamera',
  order: 5,
  create: (ctx) => {
    sys = new JetWeapons(ctx);
    ctx.features.jetweapons = sys;
    return sys;
  },
});

const JETS: Record<string, JetTypeId> = { viper: 'viper', fighter: 'viper', hammerhead: 'hammerhead', striker: 'hammerhead', wraith: 'wraith', stealth: 'wraith' };

/**
 * TRY IT: a jet (default Hammerhead) 600 m behind an airliner 1,500 m over the ground, matching its speed, with a
 * second airliner 3 km ahead for the heat-seeker. Both airliners are fresh sky planes flying straight on.
 */
function setup(ctx: GameContext, type: JetTypeId): string {
  const sky = ctx.skyTraffic;
  const ms = missileSystem(ctx);
  if (!sky || !ms) return 'error: no sky traffic';
  if (ctx.game.state === 'paused') ctx.game.resume();
  else if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.state !== 'driving') return 'error: cannot start a flight now';
  // along the camera's heading from where you are
  const cam = ctx.engine.camera;
  const dir = cam.getWorldDirection(new THREE.Vector3());
  let fx = dir.x, fz = dir.z;
  const fl = len2(fx, fz);
  if (fl < 1e-3) {
    fx = 0;
    fz = -1;
  } else {
    fx /= fl;
    fz /= fl;
  }
  const from = ctx.planes.active ? ctx.planes.state.position : ctx.vehicle.active ? ctx.vehicle.state.position : cam.position;
  const ax = from.x + fx * 900, az = from.z + fz * 900;
  const alt = ms.groundAt(ax, az) + 1500;
  const speed = 150;
  const yaw = Math.atan2(fx, fz);
  const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, 0, 'YXZ'));
  const vel = new THREE.Vector3(fx * speed, 0, fz * speed);
  const a = sky.adopt({ type: 'airliner', pos: new THREE.Vector3(ax, alt, az), quat, vel });
  const bx = ax + fx * 3000, bz = az + fz * 3000;
  sky.adopt({ type: 'airliner', pos: new THREE.Vector3(bx, Math.max(alt, ms.groundAt(bx, bz) + 1200), bz), quat: quat.clone(), vel: vel.clone() });
  const jx = ax - fx * 600, jz = az - fz * 600;
  const agl = Math.max(300, alt - ms.groundAt(jx, jz));
  if (ctx.game.mode !== 'plane') {
    const C = ctx.control as unknown as { becomeNow?: (id: string, o?: { agl?: number; speed?: number }) => string };
    if (C.becomeNow) C.becomeNow(`plane.${type}`, { agl, speed: speed + 5 });
    else void ctx.control.become(`plane.${type}`, { agl, speed: speed + 5 });
  }
  if (ctx.walker.active) ctx.walker.stop();
  ms.interceptor.stop('', true);
  ctx.planes.spawnAir?.(type, jx, jz, agl, fx, fz, speed + 5);
  return `${type} 600 m behind airliner #${a} at ${Math.round(alt)} m, a second airliner 3 km ahead — "weapon cannon; trigger 2" or "weapon aam; trigger alt 1.2; trigger tap"`;
}

registerAgentCommand(
  'jetweapons',
  (args, _raw, ctx) => {
    const k = args[0] ?? 'info';
    if (k === 'setup' || k === 'try') return setup(ctx, JETS[args[1] ?? ''] ?? 'hammerhead');
    if (!sys) return 'error: jet weapons not ready';
    if (k === 'incoming' || k === 'missile') {
      const n = parseInt(args[1] ?? '1', 10);
      const d = parseFloat(args[2] ?? '1800');
      return sys.incoming(Number.isFinite(n) ? n : 1, Number.isFinite(d) ? Math.max(300, Math.min(6000, d)) : 1800);
    }
    const i = sys.info();
    return JSON.stringify(i);
  },
  'jetweapons setup [viper|hammerhead|wraith] — the Codex demo: a jet 600 m behind an airliner at 1,500 m + a second one 3 km ahead · jetweapons incoming [n] [m] — n heat-seekers (1–4) fired at you from m metres behind (default 1800): pop flares · jetweapons info — gunsight state (target, range, pip on the cross)',
  { feature: NAME, aliases: ['jw'] },
);

registerAgentCommand(
  'planedamage',
  (args, _raw, ctx) => partDamageCommand(ctx, args),
  'planedamage <part> <amount>[%] [explosion|bullet|electric|fire|impact|beam] — damage one part of the plane you fly (also "damage <part> <amount>"): engine HP = 100 × size (airliner 100, jumbo 140, jets 80); engine ≥ 35 % fire, 100 % torn off; wings / tail / fuselage break at 100 % · planedamage list',
  { feature: NAME, aliases: ['hurt', 'pdamage'] },
);

registerAgentCommand(
  'flares',
  (args) => (sys ? sys.flaresCommand(args[0]) : 'error: jet weapons not ready'),
  'flares [wings] — a flare burst (6 decoys fanned out behind you; hostile heat-seekers within 2 km divert with p 0.75) · flares wings = ANGEL WINGS: 24 flares in two curling arcs (any plane you fly)',
  { feature: NAME },
);

registerAgentCommand(
  'bombcam',
  (args) => (sys ? sys.bombCamCommand(args[0]) : 'error: jet weapons not ready'),
  'bombcam [off] — BOMB CAM: ride your last bomb down to the ground (a cluster: the middle of its carpet), hold on the blast, back (in game: hold ALT with a bomb selected)',
  { feature: NAME, aliases: ['bomb-cam'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'P03',
  title: 'Jet weapons',
  pitch: 'Cannon, heat-seekers, rocket pods, bombs and flares; every hit breaks the part it hits.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'J / left mouse fire · I / right mouse alt (cannon: zoom · heat-seeker / guided bomb: hold until locked, then fire · bombs: hold = BOMB CAM) · [ ] / wheel / hold Z pick a weapon · put the round pip on the target (box turns green in range) · bombs land on the impact cross at the end of the fall line · H flares (hold 1 s = ANGEL WINGS)',
    pad: 'FIRE · ALT (hold = lock / bomb cam) · WHEEL = weapons · D-pad → flares (hold = angel wings) · line the gun cross up with the pip',
    phone: 'FIRE (hold = cannon stream) · ALT (hold = lock / BOMB CAM) · WEAPON (tap = next, hold = wheel) · FLARES (right column; hold = angel wings)',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel', 'jet.flares', 'jet.flaresPad'],
  tryIt: 'jetweapons setup hammerhead; wait 0.6; weapon cannon',
});
