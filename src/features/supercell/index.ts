import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { crosshairGround, SUPERCELL_DOC, supercellCommand } from './commands';
import { registerSupercellChaos } from './chaos';
import { HAIL_NAMES, INTENSITIES, SC, STEER_MODES, type Intensity, type SteerMode } from './config';
import { Supercell } from './Storm';

/**
 * T4-N01 · Supercell (T4). Tab → Chaos → Supercell (intensity, form it at the crosshair, Hunt me / Wander / Follow
 * the road, tornado now, downburst at the crosshair, hail size, ride it, end); Tab → Spawn → Storms → Supercell
 * (crosshair; U repeats). Drive into the dust band ahead of the core and the updraft takes you (the hailstone ride).
 * API: ctx.features.supercell (spawn / end / setMode / setHail / tornado / startRide / bursts.trigger / status).
 */

let sys: Supercell | null = null;
let nextIntensity: Intensity = 'severe';
let nextMode: SteerMode = 'target';
const SECTION = 'Supercell';
const _p = new THREE.Vector3();

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error') ? text : `⛈️ ${text}`, ms: 2600 });
}

registerFeature({
  name: 'supercell',
  ids: ['T4-N01'],
  slot: 'fx',
  order: 3,
  create(ctx: GameContext) {
    sys = new Supercell(ctx);
    ctx.input.registerAction('supercell.skip', {
      label: 'Drop the hailstone now (riding the supercell)',
      pad: ['INTERACT'],
      modes: ['car', 'plane', 'foot'],
      when: () => !!sys && sys.ride.busy,
    });
    ctx.ui.addButton({
      id: 'supercell.skip',
      slot: 'context',
      label: 'SKIP',
      icon: '🧊',
      modes: 'all',
      priority: 8,
      touchOnly: true,
      visible: () => !!sys && sys.ride.busy,
      onPress: () => sys?.ride.skip(),
    });
    return sys;
  },
});

/** Form one at a LOCAL point (the storm comes from upwind toward it). */
function formAt(ctx: GameContext, at: THREE.Vector3, intensity: Intensity, mode: SteerMode): string {
  const S = sys;
  if (!S) return 'error: no supercell system';
  return S.spawn({ intensity, at, mode, source: 'god' });
}

// ── Spawn → Storms ──
for (const intensity of INTENSITIES) {
  registerSpawnable({
    id: `supercell.${intensity}`,
    name: `Supercell: ${intensity === 'monster' ? 'MONSTER' : intensity} (${SC.sizes[intensity].core / 1000} km core)`,
    icon: '⛈️',
    group: 'Storms',
    feature: 'supercell',
    cost: { bodies: SC.boulderCaps.high, draws: 9 },
    footprint: SC.sizes[intensity].core * 2,
    spawn(at, ctx) {
      const S = sys;
      if (!S) return null;
      const p = at.position.clone();
      if (at.how === 'front') {
        const me = playerPose(ctx);
        p.copy(me.position).addScaledVector(me.forward, 600);
      }
      formAt(ctx, p, intensity, nextMode);
      say(ctx, `A ${intensity} supercell is forming 3 km upwind${nextMode === 'hunt' ? ': it hunts you' : ''}`);
      return {
        get alive() {
          return S.active;
        },
        get position() {
          if (!S.active) return null;
          const o = ctx.origin.offset;
          return new THREE.Vector3(S.ax - o.x, S.groundY, S.az - o.z);
        },
        despawn() {
          S.end();
        },
      };
    },
  });
}

// ── Tab → Chaos → Supercell ──
registerGodItem({
  id: 'supercell.intensity',
  tab: 'chaos',
  section: SECTION,
  label: 'Intensity',
  icon: '⛈️',
  feature: 'supercell',
  kind: 'choice',
  options: INTENSITIES.map((s) => ({ value: s, label: s === 'monster' ? 'MONSTER' : s === 'severe' ? 'Severe' : 'Strong' })),
  get: () => nextIntensity,
  set: (v) => {
    if (INTENSITIES.includes(v as Intensity)) nextIntensity = v as Intensity;
  },
  command: 'supercell monster crosshair',
});
registerGodItem({
  id: 'supercell.spawn',
  tab: 'chaos',
  section: SECTION,
  label: 'Form it at the crosshair',
  icon: '🌩️',
  feature: 'supercell',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (!S) return;
    const ctx = S.ctx;
    if (!crosshairGround(ctx, _p)) {
      const me = playerPose(ctx);
      _p.copy(me.position).addScaledVector(me.forward, 1500);
    }
    formAt(ctx, _p, nextIntensity, nextMode);
    say(ctx, `A ${nextIntensity} supercell forms 3 km upwind of the crosshair and moves toward it`);
  },
  command: 'supercell severe crosshair',
});
registerGodItem({
  id: 'supercell.mode',
  tab: 'chaos',
  section: SECTION,
  label: 'Behaviour',
  icon: '🎯',
  feature: 'supercell',
  kind: 'choice',
  options: [
    { value: 'target', label: 'Toward the crosshair' },
    { value: 'hunt', label: 'Hunt me' },
    { value: 'wander', label: 'Wander' },
    { value: 'road', label: 'Follow the road' },
  ],
  get: () => (sys?.active ? sys.mode : nextMode),
  set: (v) => {
    if (!(STEER_MODES as readonly string[]).includes(String(v))) return;
    nextMode = v as SteerMode;
    if (sys?.active) sys.setMode(nextMode);
  },
  command: 'supercell hunt',
});
registerGodItem({
  id: 'supercell.hail',
  tab: 'chaos',
  section: SECTION,
  label: 'Hail size (0 natural · 1 pea · 2 golf · 3 baseball · 4 boulder)',
  icon: '🧊',
  feature: 'supercell',
  kind: 'slider',
  min: 0,
  max: 4,
  step: 1,
  get: () => (sys?.hailForced === null || !sys ? 0 : sys.hailForced + 1),
  set: (v) => {
    const n = Math.round(Number(v));
    sys?.setHail(n <= 0 ? null : n - 1);
  },
  command: 'supercell hail boulder',
});
registerGodItem({
  id: 'supercell.tornado',
  tab: 'chaos',
  section: SECTION,
  label: 'Drop a tornado now',
  icon: '🌪️',
  feature: 'supercell',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (S) say(S.ctx, S.tornado(false));
  },
  command: 'supercell tornado',
});
registerGodItem({
  id: 'supercell.cycle',
  tab: 'chaos',
  section: SECTION,
  label: 'Cycle the wall cloud',
  icon: '🌀',
  feature: 'supercell',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (S) say(S.ctx, S.occlude());
  },
  command: 'supercell cycle',
});
registerGodItem({
  id: 'supercell.downburst',
  tab: 'chaos',
  section: SECTION,
  label: 'Downburst at the crosshair',
  icon: '💨',
  feature: 'supercell',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (!S) return;
    const at = crosshairGround(S.ctx, _p);
    say(S.ctx, S.bursts.trigger(at) ? 'DOWNBURST: the sky falls on the crosshair' : 'error: aim at the ground');
  },
  command: 'supercell downburst here',
});
registerGodItem({
  id: 'supercell.ride',
  tab: 'chaos',
  section: SECTION,
  label: 'Ride the updraft (become the hailstone)',
  icon: '🧊',
  feature: 'supercell',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (S) say(S.ctx, S.startRide());
  },
  command: 'supercell ride',
});
registerGodItem({
  id: 'supercell.autoride',
  tab: 'chaos',
  section: SECTION,
  label: 'Driving into the inflow lifts you',
  icon: '🌀',
  feature: 'supercell',
  kind: 'toggle',
  get: () => SC.autoRide,
  set: (v) => {
    SC.autoRide = !!v;
  },
});
registerGodItem({
  id: 'supercell.end',
  tab: 'chaos',
  section: SECTION,
  label: 'End (it rains out)',
  icon: '🏳️',
  feature: 'supercell',
  kind: 'button',
  onPress: () => {
    sys?.end(false);
  },
  command: 'supercell end',
});

registerSupercellChaos(() => sys);

// ── video maker ──
registerAgentCommand('supercell', (w, _raw, ctx) => supercellCommand(sys, w, ctx), SUPERCELL_DOC, { feature: 'supercell', aliases: ['stormcell'] });
registerAgentState('supercell', () => sys?.status() ?? { active: false });

registerCodex({
  id: 'T4-N01',
  title: 'Supercell',
  pitch: 'A city-sized storm that hunts you: ice boulders, downbursts, tornadoes.',
  category: 'Disasters',
  feature: 'supercell',
  actions: ['supercell.skip'],
  controls: {
    pc: `Tab → Chaos → Supercell → pick the intensity (Strong / Severe / MONSTER) → "Form it at the crosshair": it forms 3 km upwind and moves toward it. Same page: Behaviour (Hunt me / Wander / Follow the road), hail size (${HAIL_NAMES.join(' → ')}), Drop a tornado now, Cycle the wall cloud, Downburst at the crosshair, Ride the updraft, End. Tab → Spawn → Storms → Supercell at the crosshair (U repeats). No new keys: drive into the dust band ahead of the core and the updraft lifts you; Enter drops the hailstone.`,
    pad: 'GOD → Chaos → Supercell (same options); GOD → Spawn → Storms, FIRE places it at the crosshair. Riding: INTERACT drops the hailstone at once.',
    phone: '☰ GOD → Chaos → Supercell, or ☰ → Spawn → Storms and tap the screen. Riding: the SKIP button drops the hailstone. No HUD button otherwise.',
  },
  tryIt: 'teleport highway; car muscle; supercell monster here hunt; wait 6; supercell hail boulder; wait 15; supercell ride',
});
