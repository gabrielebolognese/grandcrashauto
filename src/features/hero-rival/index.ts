/**
 * H09 · RIVAL FIGHTER VANTOR (owner T8). An original rival with the hero's powers: ash-grey hair tied back, a black
 * sleeveless vest with silver trim, crimson forearm wraps, a crimson aura. He drops out of the sky onto a plaza and the
 * fight is on: punch exchanges that send one of you through three towers, ki blasts whose misses keep going into the
 * city, a crimson Nova Beam that cuts airliners in half (and clashes with yours), cars and planes thrown at you, and at
 * 25 % a ship heaved out of the harbour. Two bars at the top: his HP, your STAGGER (no death: at 100 you are knocked
 * out of the sky, you get up, you go again). Spawn → Rival fighter, or `rival spawn`. See docs/part4/H09.md.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import './config';
import type { RivalSystem } from './Rival';
import './types';

const NAME = 'rival';
let sys: RivalSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H09'],
  slot: 'postCamera',
  // after the hero (−2), his forms (−1.6), beams (−1.5) and combos (−1.4): the hero's step of this tick is done;
  // before the C01 pool (0) uploads the body rows
  order: -1.2,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { RivalSystem } = await import('./Rival');
    return {
      default: (ctx: GameContext) => {
        sys = new RivalSystem(ctx);
        return sys;
      },
    };
  },
});

registerSpawnable({
  id: 'rival',
  name: 'Rival fighter (Vantor)',
  icon: '⚔',
  group: 'Characters',
  feature: NAME,
  cost: { draws: 4 },
  footprint: 40,
  spawn: (at) => {
    const s = sys;
    if (!s) return null;
    const p = at.position.clone();
    if (!s.spawn(p)) return null;
    const serial = s.stats.spawns;
    return {
      get alive() {
        return s.active && s.stats.spawns === serial;
      },
      get position() {
        return s.active && s.stats.spawns === serial ? s.center : null;
      },
      despawn: () => {
        if (s.active && s.stats.spawns === serial) s.off();
      },
    };
  },
});

registerCodex({
  id: 'H09',
  title: 'Rival: Vantor',
  pitch: 'A rival with your powers: beam clashes, punches through towers, missed shots that down planes.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'Your hero controls (H01–H08): FIRE near him = combos (Shift+FIRE uppercut, V after it = blink behind, FIRE = hammer-fist), hold FIRE = Storm Rush, right mouse = Nova Beam (fire it into his = a beam clash), V = blink / dodge. Spawn him: god menu Spawn → Rival fighter, or `rival spawn`.',
    pad: 'Your hero buttons: RT near him = combos (hold = Storm Rush), LT = Nova Beam, D-pad ← / → double tap = dodge. Spawn him from the god menu (Spawn → Rival fighter).',
    phone: 'Your hero buttons: PUNCH near him = combos (hold = Storm Rush), ⚡ = Nova Beam, BLINK = blink / dodge. His HP and your STAGGER bars sit under the top bar. Spawn him from the god menu (Spawn → Rival fighter).',
  },
  actions: ['weapon.fire', 'weapon.alt'],
  tryIt: 'day; become hero; hero at downtown agl 2; wait 1; traffic dense; rival spawn at downtown',
});

registerGodItem({
  id: 'rival.spawn',
  tab: 'chaos',
  section: 'Hero',
  label: 'Rival fighter Vantor (in front of you)',
  icon: '⚔',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    sys?.ctx.commands.run('rival spawn');
  },
  command: 'rival spawn',
});

registerGodItem({
  id: 'rival.off',
  tab: 'chaos',
  section: 'Hero',
  label: 'Send the rival away',
  icon: '✋',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    sys?.off();
  },
  command: 'rival off',
});

registerAgentCommand(
  NAME,
  (args) => (sys ? sys.command(args) : 'error: the rival feature is off'),
  'rival spawn [at <place>] | off | hp <0-100> | difficulty easy|normal|brutal | status | beam | throw [car|plane] | heave | form crimson|eclipse — VANTOR, a rival with the hero\'s powers (fight him as the hero)',
  { feature: NAME, aliases: ['vantor'] },
);

registerAgentState(NAME, () => (sys ? sys.agentState() : null));

void THREE;
