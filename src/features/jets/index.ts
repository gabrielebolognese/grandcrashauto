/**
 * P01 · 3 fighter jets (T7): Viper (Saltworks V-1), Hammerhead (Brightwater HX-2), Wraith (Lumen W-9).
 * The jets are plane types in src/plane (designs + template vocabulary, flight model jet block in CONFIG.planes,
 * afterburner / speed brake / Mach / cook-off in PlaneSystem). This feature adds Become + Spawn entries, the pad /
 * phone controls, the video-maker commands, the Codex entry and gca.json().features.jets. See docs/part4/P01.md.
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlayable, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { planePlayable } from '../../game/control/planePlayable';
import { JET_TYPES, isJet, type JetTypeId, type PlaneTypeId } from '../../plane/types';
import { JET_INFO, JetsSystem } from './Jets';

const NAME = 'jets';

let sys: JetsSystem | null = null;
registerFeature({ name: NAME, ids: ['P01'], slot: 'postVehicle', create: (ctx) => (sys = new JetsSystem(ctx)) });
void sys;

for (const t of JET_TYPES) {
  const I = JET_INFO[t];
  registerPlayable({
    id: `plane.${t}`, name: `${I.name} (${I.maker})`, icon: '✈', group: 'Jets', mode: 'plane', feature: NAME, air: true,
    minAgl: 200, cruise: I.cruise, get: (ctx) => planePlayable(ctx, t),
  });
  const pos = new THREE.Vector3();
  registerSpawnable({
    id: `jet.${t}`, name: `${I.name} (parked)`, icon: '✈', group: 'Jets', feature: NAME, cost: { bodies: 1, draws: 1 }, footprint: 12,
    spawn(at, ctx): SpawnHandle | null {
      const P = ctx.planes;
      if (!P.parkAt?.(t, { pos: at.position, yaw: at.yaw })) return null;
      return {
        get alive() {
          return !!P.parkedPosition?.(t);
        },
        get position() {
          const p = P.parkedPosition?.(t);
          return p ? pos.copy(p) : null;
        },
        despawn() {
          P.parkAt?.(t, null);
        },
      };
    },
  });
}

const typeArg = (w: string | undefined): PlaneTypeId | null => {
  const k = (w ?? '').toLowerCase();
  const map: Record<string, PlaneTypeId> = {
    viper: 'viper', fighter: 'viper', hammerhead: 'hammerhead', striker: 'hammerhead', wraith: 'wraith', stealth: 'wraith',
    prop: 'prop', jet: 'bizjet', bizjet: 'bizjet', airliner: 'airliner', jumbo: 'jumbo',
  };
  return map[k] ?? null;
};

registerAgentCommand(
  'afterburner',
  (args, _raw, ctx) => {
    const P = ctx.planes;
    if (!isJet(P.currentType ?? null)) return 'error: fly a jet first (fly viper | hammerhead | wraith)';
    const on = args[0] !== 'off';
    if (!P.setAfterburner?.(on)) return 'error: no afterburner right now (crashed?)';
    return on ? `afterburner ON — full throttle, the ${P.currentType} accelerates toward ${JET_INFO[P.currentType as JetTypeId].topKmh} km/h` : 'afterburner off (full dry power at most)';
  },
  'afterburner on|off — light / cut the jet\'s afterburner (throttle past 92 %): blue-white cone with shock diamonds, ×1.55–1.65 thrust',
  { feature: NAME, aliases: ['ab', 'reheat'] },
);

registerAgentCommand(
  'speedbrake',
  (args, _raw, ctx) => {
    const P = ctx.planes;
    if (!isJet(P.currentType ?? null)) return 'error: fly a jet first';
    const s = args[0] === 'off' ? 0 : Math.max(0, Math.min(30, parseFloat(args[0] ?? '2') || 2));
    P.speedBrakeFor?.(s);
    return s > 0 ? `speed brake out for ${s} s (panel opens on the spine, ≈ 9 m/s² at 900 km/h)` : 'speed brake in';
  },
  'speedbrake [seconds | off] — open the jet\'s spine speed brake for N s (default 2)',
  { feature: NAME },
);

registerAgentCommand(
  'hook',
  (args, _raw, ctx) => {
    const P = ctx.planes;
    if (!isJet(P.currentType ?? null) || !P.setHook) return 'error: fly a jet first';
    const down = args[0] !== 'up';
    P.setHook(down);
    return `tail hook ${down ? 'down' : 'up'}`;
  },
  'hook down|up — lower / raise the jet\'s tail hook (carrier traps are SH05)',
  { feature: NAME },
);

registerAgentCommand(
  'runway',
  (args, _raw, ctx) => {
    const t = typeArg(args[0]) ?? 'viper';
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving' || !ctx.planes.startOnRunway) return 'error: cannot start a flight now';
    ctx.planes.startOnRunway(t);
    if (isJet(t)) ctx.events.emit('toast', { text: '🔥 Full throttle = AFTERBURNER (Shift / RT / AB chip)', ms: 3200 });
    return `${t} lined up on the runway, engines at 60 % — full throttle for the afterburner`;
  },
  'runway [viper|hammerhead|wraith|prop|jet|airliner|jumbo] — lined up on the start airport\'s runway, engines spooled (default viper)',
  { feature: NAME },
);

registerAgentState('jets', (ctx) => {
  const P = ctx.planes;
  const s = P.state;
  const t = P.currentType ?? null;
  return {
    flying: isJet(t) ? t : null,
    afterburner: +(s.afterburner ?? 0).toFixed(2),
    speedBrake: +(s.speedBrake ?? 0).toFixed(2),
    mach: +(s.mach ?? 0).toFixed(2),
    kmh: Math.round(s.airspeedKmh),
    hook: +(s.hook ?? 0).toFixed(2),
    blast: Math.round(P.jetBlast?.reach ?? 0),
  };
});

registerCodex({
  id: 'P01',
  title: 'Fighter jets',
  pitch: 'Three original jets in the shelters of every airport: Viper rolls, Hammerhead bombs, Wraith outruns everything. Their afterburner blast throws whatever stands behind them.',
  category: 'Vehicles',
  feature: NAME,
  controls: {
    pc: 'W/S pitch · A/D roll (held = endless roll) · Q/E rudder · Shift/Ctrl throttle — past 92 % = AFTERBURNER · B in the air = speed brake (on the ground: wheel brakes) · G gear · 1–2 explode engines · M/T explode middle/tail · weapons: mouse/J fire, I alt, wheel/Z',
    pad: 'Left stick fly · RT/LT throttle (full = afterburner) · A (BOOST) hold = afterburner, on a stopped jet = AIRBORNE · B (BRAKE) = speed brake / wheel brakes · RB/LB fire/alt · D-pad ↓ weapons',
    phone: 'Stick + throttle on the left (top 8 % of the slider = red AB zone) · SPEED BRAKE (hold) on the right · 🔥 AB chip in the top bar · FIRE / ALT / WEAPON as usual',
  },
  actions: ['jets.afterburner', 'jets.speedbrake'],
  tryIt: 'runway viper',
});
