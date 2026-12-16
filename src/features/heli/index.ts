/**
 * P05 · Helicopters (T7): Mantis AH-6 (attack), Atlas CH-9 (twin-rotor transport), Skyline 4 (news). Become them
 * anywhere (G03, group Helicopters), spawn them parked (or hovering pilotless), board one with F / FLY IT. One Rapier
 * body each, arcade flight model with hover assist, part damage (spin-out, autorotation), blade strikes with flying,
 * slicing blades, downwash, crash explosions. See docs/part4/P05.md and HeliSystem.ts.
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerCodex, registerGodItem, registerPlayable, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { HELI_SPECS } from './config';
import { HeliSystem } from './HeliSystem';
import { registerHeliAgent } from './agent';
import { HELI_TYPES } from './types';

const NAME = 'heli';
let sys: HeliSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['P05'],
  slot: 'postVehicle',
  create: (ctx) => (sys = new HeliSystem(ctx)),
});

// the camera runs after the rig (postCamera, before the director composes overrides on top)
registerFeature({
  name: 'helicam',
  slot: 'postCamera',
  order: -2,
  create: (ctx) => ({
    name: 'helicam',
    init() {},
    update() {
      sys?.camera(ctx.engine.realDt);
    },
  }),
});

const CRUISE: Record<string, number> = { mantis: 67, atlas: 61, skyline: 50 };
for (const t of HELI_TYPES) {
  const S = HELI_SPECS[t];
  registerPlayable({
    id: `heli.${t}`, name: `${S.name} · ${S.kind}`, icon: S.icon, group: 'Helicopters', mode: 'heli', feature: NAME,
    air: true, minAgl: 30, cruise: CRUISE[t],
    get: () => {
      if (!sys) throw new Error('the heli feature is off');
      return sys.playable(t);
    },
  });
  registerSpawnable({
    id: `heli.${t}`, name: `${S.name} (parked)`, icon: S.icon, group: 'Helicopters', feature: NAME, cost: { bodies: 1, draws: 4 },
    footprint: S.rotorD * 0.6,
    spawn(at, ctx): SpawnHandle | null {
      const s = sys;
      if (!s) return null;
      // in the air (sky spawns, flying when you spawn): it hovers pilotless; else parked on the ground
      const gy = s.groundAt(at.position.x, at.position.y + 3, at.position.z);
      const air = at.how === 'sky' || at.position.y > gy + 8;
      const h = s.spawnOther(t, at.position, at.yaw, air, at.velocity);
      void ctx;
      const pos = new THREE.Vector3();
      return {
        get alive() {
          return !h.disposed && !h.crashed;
        },
        get position() {
          return h.disposed ? null : pos.copy(h.visual.root.position);
        },
        despawn() {
          s.remove(h);
        },
      };
    },
  });
}

registerHeliAgent(() => sys);

registerCodex({
  id: 'P05', title: 'Helicopters', category: 'Vehicles', feature: NAME,
  pitch: 'Hover, strafe, rocket, and spin out in style; rotor blades slice whatever they hit.',
  controls: {
    pc: 'W/S/A/D cyclic (lean + strafe) · Space / Ctrl collective up / down · Q/E yaw · Shift dash · mouse / J fire, right mouse / I alt (Mantis chin gun follows your aim) · G special (Atlas ramp, Skyline NEWS CAM, Mantis gunner view) · F exit when landed · C camera · X explode',
    pad: 'left stick cyclic · right stick X yaw (Y camera) · RT / LT collective up / down · BOOST dash · FIRE / ALT / WHEEL weapons · SPECIAL1 ramp / NEWS CAM / gunner · INTERACT exit',
    phone: 'left stick cyclic · ▲ UP / ▼ DOWN (hold) · ⟲ ⟳ yaw (hold; over 15 m/s the nose follows your flight path by itself) · 💨 DASH · special (RAMP / NEWS / GUNNER) · FIRE / AIM / WEAPON as always',
  },
  actions: ['heli.yawLeft', 'heli.yawRight', 'heli.special'],
  tryIt: 'heli mantis agl 45; wait 1; spawn fleet.tanker ahead 150; wait 0.5; weapon rocketPod',
});

registerGodItem({
  id: 'heli.assist', tab: 'world', section: 'Helicopters', label: 'Hover assist (altitude hold, drift cancel)', icon: '🚁', feature: NAME, kind: 'toggle',
  get: () => sys?.assist ?? true,
  set: (v) => {
    if (!sys) return;
    sys.assist = !!v;
    if (sys.playerHeli) sys.playerHeli.assist = !!v;
  },
  command: 'heli assist on|off',
});
registerGodItem({
  id: 'heli.clear', tab: 'world', section: 'Helicopters', label: 'Clear parked / hovering helicopters', icon: '🧹', feature: NAME, kind: 'button',
  onPress: () => {
    const n = sys?.clearOthers() ?? 0;
    sys?.ctx.events.emit('toast', { text: `🧹 ${n} helicopters removed`, ms: 1400 });
  },
  command: 'heli clear',
});
registerGodItem({
  id: 'heli.newscam', tab: 'world', section: 'Helicopters', label: 'NEWS CAM: go live (Skyline)', icon: '📺', feature: NAME, kind: 'button',
  onPress: () => void sys?.ctx.commands.exec('newscam on'),
  command: 'newscam on',
});
registerGodItem({
  id: 'heli.spinout', tab: 'chaos', section: 'Helicopters', label: 'Shoot my tail rotor (spin-out)', icon: '🌀', feature: NAME, kind: 'button',
  onPress: () => void sys?.ctx.commands.exec('tailrotor off'),
  command: 'tailrotor off',
});
registerGodItem({
  id: 'heli.strike', tab: 'chaos', section: 'Helicopters', label: 'Rotor strike (blades fly)', icon: '🪓', feature: NAME, kind: 'button',
  onPress: () => void sys?.ctx.commands.exec('rotor strike'),
  command: 'rotor strike',
});
