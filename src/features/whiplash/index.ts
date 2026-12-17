/**
 * T6-N14 · Whiplash: every car you touch couples on behind you with a steel cable; hard turns whip the tail through
 * the city, CUT flings them like a broken necklace, a supersonic tip CRACKS. Feature 'whiplash',
 * `ctx.features.whiplash` (IWhiplash).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { WHIP } from './config';
import { FEEL, WHIP_DOC, WhiplashSystem, type IWhiplash } from './Whiplash';

declare module '../../game/features' {
  interface FeatureMap {
    whiplash: IWhiplash;
  }
}

let sys: WhiplashSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'whiplash',
  ids: ['T6-N14'],
  slot: 'preVehicle',
  order: 7,
  create: (ctx) => {
    live = ctx;
    sys = new WhiplashSystem(ctx);
    return sys;
  },
});

registerAgentCommand('whiplash', (args) => (sys ? sys.command(args) : 'error: whiplash not created'), WHIP_DOC, { feature: 'whiplash', aliases: ['whip'] });
registerAgentState('whiplash', () => (sys ? sys.stats : null));

registerCodex({
  id: 'T6-N14', title: 'Whiplash', category: 'Chaos', feature: 'whiplash',
  pitch: 'Every car you touch couples on behind you. Turn hard: the tail is a whip. Switch Whiplash on and your car grows a glowing tow hitch: tap a bumper, get side-swiped, nudge a parked car, and it is grabbed by a steel cable and rolls along behind you; touch another and it couples behind that one. Thirty seconds of rush hour and you are pulling a 300 m train of forty cars and buses that snakes through every turn, slackens, bunches and snaps taut with a clank. Then flick it: handbrake and full lock at speed and the tail swings out wide, the last cars reaching several times your speed, sweeping the pavement like a scythe (lamp posts, parked cars batted into the air, shop windows, a bus through a lobby). CUT and every cable lets go at once: forty cars fan out like a broken necklace. Switch Clingtread on too and every link grips like you do: drive up a tower and the whole train follows you up the glass; let go and the necklace rains down the facade. Slam a link hard enough and its tank ruptures and burns; box trucks, campers and ice-cream vans burst into a fireball with a river of burning fuel, and the cars next to them cook off one after another. Whip it hard enough and the tip breaks the sound barrier: a supersonic CRACK, a white vapour ring, the tip car gone in a fireball and a cone of glass shattering for 150 m. "Everyone gets a chain" turns the traffic into snakes that whip each other.',
  controls: {
    pc: '= (Equal) = Whiplash on / off · touch cars to couple them · Space at speed + steer = whip the tail (a harder yaw = a harder whip) · hold Space 0.8 s while stopped = reel in · hold B = chain cam · Q + E together = CUT · M (Clingtread) = the chain climbs walls with you',
    pad: 'LB + RB together = on / off (no chain) or CUT (with a chain) · B (handbrake) + steer = whip · hold B while stopped = reel in · god menu (View) ▸ Chaos ▸ Whiplash',
    phone: 'WHIP chip in the top bar = on / off (shows CHAIN n · length · TIP speed) · WHIP button (tap = off, long-press = CUT; scissors while you tow) · god menu ▸ Chaos ▸ Whiplash',
  },
  actions: ['whiplash.toggle'],
  tryIt: 'teleport highway; whiplash grow 30; gas 1; wait 5; whiplash ignite',
});

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.run(cmd).replace(/^error: /, '⚠️ ').slice(0, 160), ms: 2600 });
};
registerGodItem({ id: 'whiplash.on', tab: 'chaos', section: 'Whiplash', label: 'Whiplash (cars you touch couple on behind you)', icon: '⛓️', feature: 'whiplash', kind: 'toggle', get: () => !!sys?.on, set: (v) => void sys?.setOn(!!v), command: 'whiplash on' });
registerGodItem({ id: 'whiplash.grow', tab: 'chaos', section: 'Whiplash', label: 'Give me a 40-car chain', icon: '🚃', feature: 'whiplash', kind: 'button', onPress: god('whiplash grow 40'), command: 'whiplash grow 40' });
registerGodItem({ id: 'whiplash.cut', tab: 'chaos', section: 'Whiplash', label: 'Cut!', icon: '✂️', feature: 'whiplash', kind: 'button', onPress: god('whiplash cut'), command: 'whiplash cut' });
registerGodItem({ id: 'whiplash.snakes', tab: 'chaos', section: 'Whiplash', label: 'Everyone gets a chain (AI snakes)', icon: '🐍', feature: 'whiplash', kind: 'button', onPress: god('whiplash snakes 6'), command: 'whiplash snakes 6' });
registerGodItem({
  id: 'whiplash.crack', tab: 'chaos', section: 'Whiplash', label: 'Crack speed (tip)', icon: '💥', feature: 'whiplash', kind: 'choice',
  options: [{ value: '340', label: 'Mach 1 (real)' }, { value: '200', label: '720 km/h' }, { value: '120', label: '430 km/h (easy)' }],
  get: () => String(WHIP.crackSpeed),
  set: (v) => {
    const n = Number(v) || 340;
    WHIP.crackSpeed = n;
    WHIP.softCrackSpeed = Math.min(120, n * 0.6);
  },
  command: 'whiplash crack 200',
});

registerGodItem({
  id: 'whiplash.feel', tab: 'chaos', section: 'Whiplash', label: 'Chain feel', icon: '🎚️', feature: 'whiplash', kind: 'choice',
  options: [{ value: 'stable', label: 'Stable tow' }, { value: 'whip', label: 'Whip (default)' }, { value: 'wild', label: 'Wild' }],
  get: () => {
    for (const k in FEEL) if (Math.abs(WHIP.linkSideGrip - FEEL[k].side) < 1e-3 && Math.abs(WHIP.whipAssist - FEEL[k].assist) < 1e-3) return k;
    return 'whip';
  },
  set: (v) => void sys?.command(['feel', String(v)]),
  command: 'whiplash feel wild',
});
registerGodItem({ id: 'whiplash.ignite', tab: 'chaos', section: 'Whiplash', label: 'Set the chain on fire', icon: '🔥', feature: 'whiplash', kind: 'button', onPress: god('whiplash ignite'), command: 'whiplash ignite' });
