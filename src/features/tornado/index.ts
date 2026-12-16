import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { groundAt } from '../meteors/util';
import { TORNADO_DOC, tornadoCommand } from './commands';
import { TC, TORNADO_SIZES, type TornadoSize } from './config';
import { TornadoSystem } from './Tornado';

/**
 * F07 · Tornadoes (T4). Tab → Spawn → Tornadoes (small / big / monster, crosshair; U repeats), Tab → Chaos → Tornado
 * (size, chase me, firenado, end). API: ctx.features.tornado (spawn / end / steer / status) for F06 chaos, X doomsday.
 */

let sys: TornadoSystem | null = null;
/** God-menu choices for the next tornado. */
let nextSize: TornadoSize = 'big';
let chaseNext = false;

registerFeature({
  name: 'tornado',
  ids: ['F07'],
  slot: 'preVehicle',
  create(ctx: GameContext) {
    sys = new TornadoSystem(ctx);
    ctx.features.tornado = sys;
    return sys;
  },
});

const NAMES: Record<TornadoSize, string> = { small: 'Tornado: small (25 m core)', big: 'Tornado: big (60 m core)', monster: 'Tornado: MONSTER (140 m core)' };
const _p = new THREE.Vector3();

for (const size of TORNADO_SIZES) {
  registerSpawnable({
    id: `tornado.${size}`,
    name: NAMES[size],
    icon: '🌪️',
    group: 'Tornadoes',
    feature: 'tornado',
    cost: { bodies: 0, draws: 2 },
    footprint: TC.sizes[size].rc * 3,
    spawn(at, ctx) {
      const S = sys;
      if (!S) return null;
      const p = at.position.clone();
      if (at.how === 'front') {
        // "in front" means a safe 400 m ahead: you watch it come
        const me = playerPose(ctx);
        p.copy(me.position).addScaledVector(me.forward, TC.ahead);
      }
      p.y = groundAt(ctx, p.x, p.z);
      const id = S.spawn({ at: p, size, chase: chaseNext, source: 'spawn' });
      return {
        get alive() {
          return !!S.positionOf(id, _p);
        },
        get position() {
          return S.positionOf(id, new THREE.Vector3());
        },
        despawn() {
          S.end(id);
        },
      };
    },
  });
}

// ── Tab → Chaos → Tornado ──
registerGodItem({
  id: 'tornado.size',
  tab: 'chaos',
  section: 'Tornado',
  label: 'Size',
  icon: '🌪️',
  feature: 'tornado',
  kind: 'choice',
  options: TORNADO_SIZES.map((s) => ({ value: s, label: s === 'monster' ? 'MONSTER' : s })),
  get: () => nextSize,
  set: (v) => {
    if (TORNADO_SIZES.includes(v as TornadoSize)) nextSize = v as TornadoSize;
  },
  command: 'tornado big',
});
registerGodItem({
  id: 'tornado.spawn',
  tab: 'chaos',
  section: 'Tornado',
  label: 'Tornado 400 m ahead',
  icon: '🌪️',
  feature: 'tornado',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (!S) return;
    const r = tornadoCommand(S, [nextSize, 'ahead', String(TC.ahead), ...(chaseNext ? ['chase'] : [])], S.ctx);
    S.ctx.events.emit('toast', { text: r.startsWith('error') ? r : `🌪️ A ${nextSize} tornado is touching down ahead${chaseNext ? ': it is coming for you' : ''}`, ms: 2200 });
  },
  command: 'tornado big ahead 400',
});
registerGodItem({
  id: 'tornado.chase',
  tab: 'chaos',
  section: 'Tornado',
  label: 'Chase me (else wander)',
  icon: '🎯',
  feature: 'tornado',
  kind: 'toggle',
  get: () => chaseNext,
  set: (v) => {
    chaseNext = !!v;
    sys?.setChase(chaseNext);
  },
  command: 'tornado chase',
});
registerGodItem({
  id: 'tornado.firenado',
  tab: 'chaos',
  section: 'Tornado',
  label: 'FIRENADO (monster, chasing you)',
  icon: '🔥',
  feature: 'tornado',
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (!S) return;
    tornadoCommand(S, ['monster', 'ahead', '320', 'chase', 'fire'], S.ctx);
    S.ctx.events.emit('toast', { text: '🔥🌪️ FIRENADO: a pillar of fire is coming for you', ms: 2400 });
  },
  command: 'tornado monster ahead 320 chase fire',
});
registerGodItem({
  id: 'tornado.end',
  tab: 'chaos',
  section: 'Tornado',
  label: 'End tornadoes',
  icon: '🏳️',
  feature: 'tornado',
  kind: 'button',
  onPress: () => sys?.endAll(false),
  command: 'tornado off',
});

// ── F06 chaos catalogue (Wild+) ──
registerChaosEvent({
  id: 'tornado',
  title: 'Tornado',
  icon: '🌪️',
  feature: 'tornado',
  weight: 2,
  minLevel: 2,
  cooldown: 120,
  place: 'land',
  range: [600, 1400],
  rangeFlying: [800, 2500],
  favour: true,
  headline: (w) => `TORNADO touching down ${w.label}`,
  needs: () => !!sys,
  run(ctx, w, o) {
    const S = sys;
    if (!S) return null;
    const size: TornadoSize = TORNADO_SIZES.includes(o.variant as TornadoSize) ? (o.variant as TornadoSize) : o.power >= 1.4 ? 'monster' : o.power >= 0.9 ? 'big' : 'small';
    const p = w.position.clone();
    p.y = groundAt(ctx, p.x, p.z);
    const id = S.spawn({ at: p, size, chase: w.near && o.level >= 3, source: 'chaos' });
    const pos = new THREE.Vector3();
    return {
      duration: TC.sizes[size].life + TC.ropeS,
      get position() {
        return S.positionOf(id, pos);
      },
      alive: () => !!S.positionOf(id, pos),
      cancel: () => S.end(id),
      headline: size === 'monster' ? `MONSTER TORNADO ${w.label}` : undefined,
    };
  },
});

// ── video maker ──
registerAgentCommand('tornado', (w, _raw, ctx) => tornadoCommand(sys, w, ctx), TORNADO_DOC, { feature: 'tornado', aliases: ['tornadoes', 'twister'] });
registerAgentState('tornado', () => sys?.status() ?? []);

registerCodex({
  id: 'F07',
  title: 'Tornadoes',
  pitch: 'A funnel that throws cars, cows and you kilometres away.',
  category: 'Disasters',
  feature: 'tornado',
  controls: {
    pc: 'Tab → Spawn → Tornadoes → small / big / MONSTER, placed at the crosshair (or 400 m ahead); U repeats it. Tab → Chaos → Tornado: size, "Tornado 400 m ahead", Chase me toggle, FIRENADO, End tornadoes. Drive into it: it lifts you to the ceiling and flings you out. R ends every tornado.',
    pad: 'GOD → Spawn → Tornadoes → pick a size, FIRE places it at the crosshair. GOD → Chaos → Tornado for chase / firenado / end.',
    phone: '☰ GOD → Spawn → Tornadoes → pick a size, then tap the screen. ☰ → Chaos → Tornado for chase / firenado / end. No HUD button.',
  },
  tryIt: 'become car.muscle; farms go; weather storm; wait 2; tornado big ahead 400 chase; wait 3; gas 6',
});
