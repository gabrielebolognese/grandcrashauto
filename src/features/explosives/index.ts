/**
 * X04 · Bombs & explosives (T7): sticky bombs, C4, timed bombs, proximity mines, the grenade launcher's detonator,
 * explosive barrels (+ rocket barrels) and the CHAIN CAM. Slot postCamera after X01 (0), P03 (5), X02 (6): X01 is
 * created first (our defs register in the constructor), and the ghost / arc read this frame's aim.
 * See docs/part4/X04.md and Explosives.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { barrelsCommand, chargesCommand, detonateCommand, placeCommand, setupCommand } from './agent';
import { K_C4, K_MINE } from './Charges';
import { XCFG } from './config';
import { Explosives } from './Explosives';
import './types';

export type { IExplosives, ExplosiveKind } from './types';

const NAME = 'explosives';
let sys: Explosives | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['X04'],
  slot: 'postCamera',
  order: 7,
  create: (ctx: GameContext) => {
    sys = new Explosives(ctx);
    gctx = ctx;
    ctx.features.explosives = sys;
    return sys;
  },
});

const notReady = 'error: explosives not ready';

registerAgentCommand(
  'place',
  (args, _raw, ctx) => (sys ? placeCommand(ctx, sys, args) : notReady),
  'place <c4 | sticky | timed | mine> [n] [line | base | here | field] — put n charges down: on the base of the building / structure / tree under the crosshair (base, auto when you aim at one), along the aim line 6 m out up to 8 m apart (line), in a ring around you (here) or scattered over a field ahead (field: minefields). Example: place c4 6 · place mine 12 field · then: detonate',
  { feature: NAME },
);

registerAgentCommand(
  'detonate',
  (args) => (sys ? detonateCommand(sys, args) : notReady),
  'detonate [all | c4 | sticky | timed | mine] — every live charge (of that kind) goes off in placement order, 0.08 s apart (stickies 0.05; game time, slow-mo slows the ripple); 5 or more at once roll the CHAIN CAM',
  { feature: NAME },
);

registerAgentCommand(
  'charges',
  (args) => (sys ? chargesCommand(sys, args) : notReady),
  'charges [clear] — the live charges (kind, what each sits on, its offset in that body\'s frame, mines armed, timed fuses) and the last ripple\'s blast times; clear = remove them all without a blast',
  { feature: NAME },
);

registerAgentCommand(
  'barrels',
  (args, _raw, ctx) => (sys ? barrelsCommand(ctx, sys, args) : notReady),
  'barrels [pyramid | stack | one [n] | boom | clear | info] — explosive barrels at the crosshair (pyramid = 30: 4×4 + 3×3 + 2×2 + 1, stack = 8, one = a row of n); boom = set off the one nearest the crosshair. 3 bullet hits, a 12 m/s knock, 2 s in a barrel fire or any blast sets one off; 20 % of shot ones fly as rocket barrels',
  { feature: NAME },
);

registerAgentCommand(
  'chaincam',
  (args) => {
    const a = (args[0] ?? '').toLowerCase();
    if (a === 'on' || a === 'off') XCFG.chainCam = a === 'on';
    else if (!a) XCFG.chainCam = !XCFG.chainCam;
    else return 'error: chaincam on|off';
    return `CHAIN CAM ${XCFG.chainCam ? 'on' : 'off'} (detonating ${XCFG.chainCamMin}+ charges at once: 0.3× slow-mo, cuts from charge to charge)`;
  },
  'chaincam on|off — the automatic CHAIN CAM when 5 or more charges go off at once (C skips it in game)',
  { feature: NAME },
);

registerAgentCommand(
  'explosives',
  (args, _raw, ctx) => {
    if (!sys) return notReady;
    const k = (args[0] ?? 'info').toLowerCase();
    if (k === 'setup' || k === 'try') return setupCommand(ctx, sys);
    return JSON.stringify(sys.info());
  },
  'explosives setup — the Codex demo: a 30-barrel pyramid 24 m ahead, 3 C4 at its foot, C4 in your hand (then "detonate", or "weapon grenadeLauncher; trigger tap") · explosives info — live charges, barrels, the last ripple, rocket barrels, fireballs per 0.25 s',
  { feature: NAME, aliases: ['x04'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'X04',
  title: 'Bombs & explosives',
  pitch: 'Stick it, place it, throw it, drop it, then press one button.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Pick Sticky bombs, C4, Timed bombs or Mines with the mouse wheel / [ ] / hold Z · J / left mouse throws (hold up to 1 s = farther: the dotted arc shows where it lands) or places (the ghost shows where: a surface within 4 m, under the car for C4, behind it for mines, out of the belly in a plane) · I / right mouse = DETONATE (that kind, in placement order) · the grenade launcher\'s right click sets off every charge · in a car, look sideways and the throw leaves the side window · shoot an explosive barrel 3 times (or ram it) · in the world editor, scale a barrel up (×10 max): it blows to scale · Tab ▸ Weapons ▸ Explosives',
    pad: 'WHEEL picks · FIRE throws / places (hold = farther) · ALT detonates · GOD ▸ Weapons ▸ Explosives',
    phone: 'WEAPON chip picks (it counts your charges: "C4 3/10") · FIRE throws / places (hold = farther) · BOOM (the ALT button) detonates · ☰ ▸ Weapons ▸ Explosives',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel', 'weapon.next'],
  tryIt: 'car; wait 1; explosives setup',
});

registerGodItem({
  id: 'explosives.detonate', tab: 'weapons', section: 'Explosives', label: 'Detonate every charge', icon: '💥', feature: NAME, kind: 'button',
  onPress: () => {
    sys?.detonate('all');
  },
  command: 'detonate',
});
registerGodItem({
  id: 'explosives.pyramid', tab: 'weapons', section: 'Explosives', label: 'Barrel pyramid (30) at the crosshair', icon: '🛢️', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: barrelsCommand(gctx, sys, ['pyramid']).slice(0, 90), ms: 2400 });
  },
  command: 'barrels pyramid',
});
registerGodItem({
  id: 'explosives.minefield', tab: 'weapons', section: 'Explosives', label: 'Minefield ahead (16 mines)', icon: '⭕', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: placeCommand(gctx, sys, ['mine', '16', 'field']).slice(0, 90), ms: 2400 });
  },
  command: 'place mine 16 field',
});
registerGodItem({
  id: 'explosives.setup', tab: 'weapons', section: 'Explosives', label: 'Barrel pyramid + 3 C4, C4 in hand', icon: '🧱', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: setupCommand(gctx, sys).slice(0, 90), ms: 2600 });
  },
  command: 'explosives setup',
});
registerGodItem({
  id: 'explosives.clear', tab: 'weapons', section: 'Explosives', label: 'Clear charges and barrels', icon: '🧹', feature: NAME, kind: 'button',
  onPress: () => {
    sys?.clear();
    sys?.barrelSys.clear();
  },
  command: 'charges clear; barrels clear',
});
registerGodItem({
  id: 'explosives.chaincam', tab: 'weapons', section: 'Explosives', label: 'CHAIN CAM (5+ charges at once)', icon: '🎬', feature: NAME, kind: 'toggle',
  get: () => XCFG.chainCam,
  set: (v) => (XCFG.chainCam = !!v),
  command: 'chaincam off',
});
registerGodItem({
  id: 'explosives.rockets', tab: 'weapons', section: 'Explosives', label: 'Rocket barrels (% of shot barrels)', icon: '🚀', feature: NAME, kind: 'slider',
  min: 0, max: 100, step: 5,
  get: () => Math.round(XCFG.barrels.rocketChance * 100),
  set: (v) => (XCFG.barrels.rocketChance = Math.max(0, Math.min(1, Number(v) / 100))),
});

// ── G04 spawnables (group Explosives) ──
// G06 editor: rotation (pitch / roll), per-axis scale and frozen BUILD spawns; the handles take live edits
// (setFrozen / setPose / setScale / bounds, see Barrels G06 editor ops) and an editor layout's barrels survive R
const barrelSpawn = (kind: 'one' | 'stack' | 'pyramid') => (at: SpawnAt): SpawnHandle | null => {
  if (!sys) return null;
  return sys.barrelSys.spawn(kind, at.position, at.yaw, {
    sky: at.how === 'sky', velocity: at.velocity, rotation: at.rotation, scale: at.scale, frozen: at.frozen, editor: at.owner === 'editor',
  });
};
registerSpawnable({ id: 'explosives.barrel', name: 'Explosive barrel', icon: '🛢️', group: 'Explosives', feature: NAME, cost: { bodies: 1, draws: 0 }, footprint: 0.9, spawn: barrelSpawn('one') });
registerSpawnable({ id: 'explosives.barrelStack', name: 'Barrel stack (8)', icon: '🛢️', group: 'Explosives', feature: NAME, cost: { bodies: 8, draws: 0 }, footprint: 1.8, spawn: barrelSpawn('stack') });
registerSpawnable({ id: 'explosives.barrelPyramid', name: 'Barrel pyramid (30)', icon: '🔺', group: 'Explosives', feature: NAME, cost: { bodies: 30, draws: 0 }, footprint: 3.2, spawn: barrelSpawn('pyramid') });

/** A charge as a spawnable (spawn explosives.mine x20 = a minefield; sky = dropped, it sticks where it lands). */
const chargeSpawn = (kind: number) => (at: SpawnAt): SpawnHandle | null => {
  const x = sys;
  if (!x) return null;
  const C = x.charges;
  const i = C.add(kind, at.position, new THREE.Vector3(0, 1, 0), null, -1);
  if (i < 0) return null;
  if (at.how === 'sky') C.drop(i, at.velocity ?? new THREE.Vector3(0, -2, 0));
  if (at.owner === 'editor') C.keep[i] = 1; // G06: R in an editor take keeps the layout's charges
  const seq = C.seq[i];
  const pos = new THREE.Vector3();
  return {
    get alive() {
      return C.alive[i] === 1 && C.seq[i] === seq;
    },
    get position() {
      return C.alive[i] === 1 && C.seq[i] === seq ? pos.set(C.px[i], C.py[i], C.pz[i]) : null;
    },
    despawn() {
      if (C.alive[i] === 1 && C.seq[i] === seq) C.remove(i);
    },
  };
};
registerSpawnable({ id: 'explosives.mine', name: 'Proximity mine', icon: '⭕', group: 'Explosives', feature: NAME, cost: { bodies: 0, draws: 0 }, footprint: 2.5, spawn: chargeSpawn(K_MINE) });
registerSpawnable({ id: 'explosives.c4', name: 'C4 charge', icon: '🧱', group: 'Explosives', feature: NAME, cost: { bodies: 0, draws: 0 }, footprint: 1.5, spawn: chargeSpawn(K_C4) });
