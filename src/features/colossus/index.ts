import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable } from '../../game/registry';
import './config';
import './types';
import { COLOSSUS_DOC } from './agent';
import { ColossusSystem } from './ColossusSystem';
import { COLOSSUS } from './config';

/** T6-N03 · Colossus BW-1, the 240 m bucket-wheel excavator (src/features/colossus). */
let sys: ColossusSystem | null = null;

registerFeature({ name: 'colossus', ids: ['T6-N03'], slot: 'postCamera', order: 6, create: (ctx) => (sys = new ColossusSystem(ctx)) });

registerPlayable({
  id: 'colossus', name: 'Colossus BW-1 (bucket-wheel excavator)', icon: '🏗️', group: 'Machines', mode: 'colossus', feature: 'colossus',
  get: () => {
    if (!sys) throw new Error('colossus not created');
    return sys.playable();
  },
});

registerSpawnable({
  id: 'colossus.wheel', name: 'Runaway wheel (24 m, 400 t)', icon: '🛞', group: 'Props', feature: 'colossus', footprint: 14, cost: { bodies: 1, draws: 1 },
  spawn: (at) => {
    const w = sys?.spawnRunaway(at.position, at.yaw) ?? null;
    if (!w) return null;
    return {
      get alive() {
        return w.alive;
      },
      get position() {
        return w.alive ? w.position : null;
      },
      despawn: () => {
        w.remove();
        const i = sys?.runaways.indexOf(w) ?? -1;
        if (i >= 0) sys?.runaways.splice(i, 1);
      },
    };
  },
});

registerSpawnable({
  id: 'colossus.machine', name: 'Colossus BW-1 (parked)', icon: '🏗️', group: 'Machines', feature: 'colossus', footprint: 130, cost: { bodies: 1, draws: 7 },
  spawn: (at) => {
    if (!sys) return null;
    const s = sys;
    if (!s.spawn({ position: at.position, yaw: at.yaw })) return null;
    if (s.machine) s.machine.wheelOn = false;
    return {
      get alive() {
        return s.exists;
      },
      get position() {
        return s.exists && s.machine ? s.machine.pos : null;
      },
      despawn: () => undefined, // one machine: it stays (Become it, or spawn it elsewhere)
    };
  },
});

registerPlace(() => {
  const P = COLOSSUS.parked;
  return [{
    id: 'colossus.parked', name: 'Colossus (parked)', icon: '🏗️', category: 'site', feature: 'colossus', ax: P.ax + Math.sin(P.yaw + Math.PI / 2) * 60, az: P.az + Math.cos(P.yaw + Math.PI / 2) * 60,
    yaw: P.yaw, blurb: 'A 240 m bucket-wheel excavator waits by the quarry: Become ▸ Machines ▸ Colossus within 400 m boards it',
  }];
});

registerGodItem({
  id: 'colossus.eat', tab: 'world', section: 'Destruction', label: 'Colossus eats the tallest tower', icon: '🏗️', feature: 'colossus', kind: 'button',
  onPress: () => {
    sys?.ctx.commands.run('colossus here; colossus eat tallest; colossus cam wheel');
  },
});

registerCodex({
  id: 'T6-N03', title: 'Colossus', pitch: 'A 240 m digging machine that eats cities and drops its wheel.', category: 'Machines', feature: 'colossus',
  controls: {
    pc: 'Tab ▸ Become ▸ Machines ▸ Colossus · W/S crawl · A/D turn on the spot · mouse = camera, the boom slews where you look · Space / Ctrl boom up / down · Shift god gear · V wheel on/off · T spill the belt · hold G 1 s drop the wheel · X collapse · R whole again · C camera (chase · cab · wheel · belt ride)',
    pad: 'left stick drive · right stick camera / boom slew · UP / DOWN boom · BOOST god gear · SPECIAL1 wheel · SPECIAL2 spill · hold SPECIAL3 drop the wheel',
    phone: 'move stick + drag to look (the boom follows) · WHEEL · BOOM ▲ ▼ · SPILL · DROP (hold 1 s) · ⚡ GOD GEAR',
  },
  actions: ['colossus.wheel', 'colossus.spill', 'colossus.drop'],
  tryIt: 'teleport downtown; colossus here; colossus eat tallest',
});

registerAgentCommand('colossus', (args) => (sys ? sys.command(args) : 'error: colossus not created'), COLOSSUS_DOC, { feature: 'colossus' });
registerAgentState('colossus', () => (sys && (sys.exists || sys.runaways.length) ? sys.stats : null));
