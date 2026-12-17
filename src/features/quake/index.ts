import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import '../chaos/catalog'; // its built-in quake fallback registers first: ours overrides it
import { groundAt } from '../meteors/util';
import { QUAKE_DOC, quakeCommand, SINK_DOC, sinkCommand } from './commands';
import { QC, type SinkSize } from './config';
import { QuakeSystem } from './Quake';
import './types';

/**
 * F13 · Earthquakes & sinkholes (T4). Tab → Chaos → Earthquakes & sinkholes (magnitude slider, here / crosshair,
 * sinkholes small / big / giant at the crosshair), Tab → Spawn → Disasters → Sinkhole (U repeats), the chaos director
 * (quake Mayhem+, sinkhole Wild+), `quake` / `sinkhole` commands. API: ctx.features.quake.
 */

let sys: QuakeSystem | null = null;
let godMag = QC.defaultMag;

registerFeature({
  name: 'quake',
  ids: ['F13'],
  slot: 'preVehicle',
  create(ctx: GameContext) {
    sys = new QuakeSystem(ctx);
    return sys;
  },
});

const toast = (ctx: GameContext, r: string, ok?: string): void =>
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error: /, '') : (ok ?? r.split(' · ')[0]), ms: 2600 });

// ── Tab → Chaos → Earthquakes & sinkholes ──
const SECTION = 'Earthquakes & sinkholes';
registerGodItem({
  id: 'quake.magnitude',
  tab: 'chaos',
  section: SECTION,
  label: 'Earthquake magnitude',
  icon: '📈',
  feature: 'quake',
  kind: 'slider',
  min: QC.mag[0],
  max: QC.mag[1],
  step: 0.5,
  get: () => godMag,
  set: (v) => {
    godMag = typeof v === 'number' ? v : parseFloat(String(v)) || QC.defaultMag;
  },
  command: 'quake <M>',
});
const god = (id: string, label: string, icon: string, run: () => string, command: string, ok?: (r: string) => string) =>
  registerGodItem({
    id: `quake.${id}`,
    tab: 'chaos',
    section: SECTION,
    label,
    icon,
    feature: 'quake',
    kind: 'button',
    onPress: () => {
      const S = sys;
      if (!S) return;
      const r = run();
      toast(S.ctx, r, r.startsWith('error') ? undefined : ok?.(r));
    },
    command,
  });
god('here', 'Earthquake right here', '🫨', () => quakeCommand(sys, [String(godMag), 'here'], sys!.ctx), 'quake 8 here', () => `🫨 Magnitude ${godMag.toFixed(1)}… hold on`);
god('aim', 'Earthquake at the crosshair', '🎯', () => quakeCommand(sys, [String(godMag), 'crosshair'], sys!.ctx), 'quake 8 crosshair', () => `🫨 Magnitude ${godMag.toFixed(1)} at the crosshair`);
for (const s of ['small', 'big', 'giant'] as const) {
  god(`sink.${s}`, `Sinkhole (${s}) at the crosshair`, s === 'giant' ? '🕳️' : '⚫', () => sinkCommand(sys, [s, 'crosshair'], sys!.ctx), `sinkhole ${s} crosshair`, () => '🕳️ The ground is cracking…');
}
god('under', 'Sinkhole under my car', '😱', () => sinkCommand(sys, ['big', 'under'], sys!.ctx), 'sinkhole big under car', () => '😱 Floor it!');
god('stop', 'Stop the quake', '🛑', () => quakeCommand(sys, ['stop'], sys!.ctx), 'quake stop');
god('close', 'Close the sinkholes', '🧱', () => sinkCommand(sys, ['clear'], sys!.ctx), 'sinkhole clear');

// ── Tab → Spawn → Disasters → Sinkhole (crosshair; U repeats) ──
for (const s of ['small', 'big', 'giant'] as const) {
  registerSpawnable({
    id: `quake.sinkhole.${s}`,
    name: `Sinkhole (${s})`,
    icon: '🕳️',
    group: 'Disasters',
    feature: 'quake',
    cost: { bodies: 0, draws: 1 },
    footprint: QC.sinkhole.sizes[s] * 2.4,
    spawn(at, ctx) {
      const S = sys;
      if (!S) return null;
      const p = at.position.clone();
      p.y = groundAt(ctx, p.x, p.z);
      const id = S.sinkhole(p, s, 'spawn');
      if (id < 0) return null;
      const live = () => S.sinks.pits.find((x) => x.id === id) ?? null;
      const pos = new THREE.Vector3();
      return {
        get alive() {
          return !!live();
        },
        get position() {
          const x = live();
          if (!x) return null;
          const o = ctx.origin.offset;
          return pos.set(x.ax - o.x, x.y0, x.az - o.z);
        },
        despawn() {
          const x = live();
          if (x) S.sinks.close(x);
        },
      };
    },
  });
}

// ── F06 chaos catalogue: replaces the built-in quake fallback, adds sinkholes ──
registerChaosEvent({
  id: 'quake',
  title: 'Earthquake',
  icon: '🫨',
  feature: 'quake',
  weight: 1.2,
  minLevel: 3,
  cooldown: 70,
  place: 'land',
  range: [150, 700],
  rangeFlying: [300, 1500],
  override: true,
  needs: () => !!sys,
  run(_ctx, w, o) {
    const S = sys;
    if (!S) return null;
    const v = parseFloat(o.variant);
    const mag = Number.isFinite(v) && v >= 4 ? Math.min(9, v) : Math.min(9, 5.8 + 0.5 * o.level + Math.random() * 0.8);
    const id = S.start({ magnitude: mag, position: w.position, source: 'chaos' });
    const dur = QC.durBase + QC.durPerMag * (mag - 4);
    return {
      duration: dur + 2,
      alive: () => S.status().active,
      cancel: () => void S.stopAll(),
      headline: `EARTHQUAKE! Magnitude ${mag.toFixed(1)} ${w.label}`,
      ref: id,
    };
  },
});

registerChaosEvent({
  id: 'sinkhole',
  title: 'Sinkhole',
  icon: '🕳️',
  feature: 'quake',
  weight: 1.4,
  minLevel: 2,
  cooldown: 60,
  place: 'road',
  range: [50, 450],
  nearMiss: true,
  needs: () => !!sys,
  headline: (w) => `SINKHOLE swallows the street ${w.label}`,
  run(ctx, w, o) {
    const S = sys;
    if (!S) return null;
    const size: SinkSize = o.variant === 'small' || o.variant === 'big' || o.variant === 'giant' ? o.variant : o.power < 0.9 ? 'small' : o.power < 1.35 ? 'big' : 'giant';
    const p = w.position.clone();
    p.y = groundAt(ctx, p.x, p.z);
    const id = S.sinkhole(p, size, 'chaos');
    if (id < 0) return null;
    return {
      duration: 20,
      alive: () => S.sinks.pits.some((x) => x.id === id),
      headline: size === 'giant' ? `A GIANT SINKHOLE opens ${w.label}` : `SINKHOLE swallows the street ${w.label}`,
      ref: id,
    };
  },
});

// ── video maker ──
registerAgentCommand('quake', (w, _raw, ctx) => quakeCommand(sys, w, ctx), QUAKE_DOC, { feature: 'quake', aliases: ['earthquake'] });
registerAgentCommand('sinkhole', (w, _raw, ctx) => sinkCommand(sys, w, ctx), SINK_DOC, { feature: 'quake' });
registerAgentState('quake', () => {
  const s = sys?.status();
  return s ? { active: s.active, magnitude: s.magnitude, a: s.a, phase: s.phase, bodies: s.bodies, collapsed: s.collapsed, faults: s.faults, sinkholes: s.sinkholes } : null;
});

registerCodex({
  id: 'F13',
  title: 'Earthquakes & sinkholes',
  pitch: 'The ground shakes the city down, or swallows the street.',
  category: 'Disasters',
  feature: 'quake',
  controls: {
    pc: 'Tab → Chaos → Earthquakes & sinkholes: set the magnitude (4–9), then "Earthquake right here" or "at the crosshair"; sinkholes small / big / giant at the crosshair, or under your car. Tab → Spawn → Disasters → Sinkhole places one at the crosshair, U repeats it. The chaos director throws both at Wild+ (sinkholes) and Mayhem+ (quakes). R stops a quake.',
    pad: 'GOD → Chaos → Earthquakes & sinkholes (FIRE confirms; sinkholes aim at the crosshair), GOD → Spawn → Disasters → Sinkhole.',
    phone: '☰ GOD → Chaos → Earthquakes & sinkholes (sinkholes open where the screen centre points), ☰ → Spawn → Disasters → Sinkhole.',
  },
  tryIt: 'teleport downtown; wait 2; quake 8 here',
});
