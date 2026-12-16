import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, type PlaceDef } from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import { ERUPT_DOC, ERUPTION_DOC, eruptCommand, eruptionCommand } from './commands';
import { EC } from './config';
import { CRATERDIVE_DOC, craterdiveCommand } from './diveCommands';
import { EruptionSystem } from './Eruption';
import './types';
import { groundAbs } from './volcanoes';

/**
 * E01 · Volcano eruption (T4): wake a volcano: unrest, the blast, a 12 km ash column with violet lightning, a lava
 * fountain, lava bombs, pyroclastic flows down the fall lines, and the paroxysm that blows the summit apart into a
 * caldera. Tab → Chaos → Volcano; Spawn → Volcano (U repeats); `erupt` / `eruption` commands. Volcanoes come from B09
 * (ctx.features.volcanoes) or, until it lands, rise out of the ground (W06 cones). API: ctx.features.eruption.
 * E02 · Dive into the volcano (craterDive.ts): fly (or drive) into a crater's lava lake; the volcano answers. Codex
 * E02, `craterdive`, places "Crater rim".
 */

let sys: EruptionSystem | null = null;

registerFeature({
  name: 'eruption',
  ids: ['E01', 'E02'],
  slot: 'fx',
  order: 3,
  create(ctx: GameContext) {
    sys = new EruptionSystem(ctx);
    return sys;
  },
});

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : r.replace(/^ok:\s*/, '🌋 '), ms: 2600 });
};

// ── Tab → Chaos → Volcano ──
const GOD: { id: string; label: string; icon: string; cmd: string }[] = [
  { id: 'eruption.puff', label: 'Erupt nearest: puff (lava fountain)', icon: '🌋', cmd: 'erupt nearest puff' },
  { id: 'eruption.eruption', label: 'Erupt nearest: ERUPTION', icon: '🌋', cmd: 'erupt nearest eruption' },
  { id: 'eruption.paroxysm', label: 'Erupt nearest: PAROXYSM (blow it apart)', icon: '💥', cmd: 'erupt nearest paroxysm' },
  { id: 'eruption.raise', label: 'Raise a volcano ahead', icon: '⛰️', cmd: 'eruption raise big' },
  { id: 'eruption.raiseHuge', label: 'Raise a HUGE volcano ahead', icon: '🗻', cmd: 'eruption raise huge' },
  { id: 'eruption.island', label: 'Volcanic island: PAROXYSM (flank into the sea + tsunami)', icon: '🌊', cmd: 'erupt island paroxysm' },
  { id: 'eruption.raiseIsland', label: 'Raise a volcanic island offshore', icon: '🏝️', cmd: 'eruption raise island' },
  { id: 'eruption.flank', label: 'Drop the nearest flank into the sea', icon: '⛰️', cmd: 'eruption flank nearest me' },
  { id: 'eruption.beach', label: 'Go to the shore facing the volcanic island', icon: '🏖️', cmd: 'eruption go beach island car' },
  { id: 'eruption.go', label: 'Fly to the nearest volcano', icon: '✈️', cmd: 'eruption go air' },
  // E02 · dive into the volcano
  { id: 'eruption.dive', label: 'Crater dive: JUMBO into the lava lake (autopilot)', icon: '🛬', cmd: 'craterdive jumbo nearest 450' },
  { id: 'eruption.diveProp', label: 'Crater dive: prop plane (the volcano coughs)', icon: '🛩️', cmd: 'craterdive prop nearest' },
  { id: 'eruption.elevator', label: 'Volcano elevator: skim the crater (airliner)', icon: '⬆️', cmd: 'craterdive airliner nearest skim' },
  { id: 'eruption.diveCar', label: 'Car on the crater rim: over the edge', icon: '🚗', cmd: 'craterdive car' },
  { id: 'eruption.stop', label: 'Calm the volcanoes', icon: '🧯', cmd: 'eruption stop' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Volcano',
    label: g.label,
    icon: g.icon,
    feature: 'eruption',
    kind: 'button',
    onPress: () => {
      const ctx = sys?.ctx;
      if (!ctx) return;
      const w = g.cmd.split(' ');
      say(ctx, w[0] === 'erupt' ? eruptCommand(sys, w.slice(1)) : w[0] === 'craterdive' ? craterdiveCommand(sys, w.slice(1), ctx) : eruptionCommand(sys, w.slice(1), ctx));
    },
    command: g.cmd,
  });
}

// ── Spawn → Volcano (at the crosshair / a map point; U repeats) ──
const off = (ctx: GameContext, p: THREE.Vector3) => ({ ax: p.x + ctx.origin.offset.x, az: p.z + ctx.origin.offset.z });
registerSpawnable({
  id: 'volcano.raise',
  name: 'Volcano (rises here)',
  icon: '⛰️',
  group: 'Volcano',
  feature: 'eruption',
  cost: { bodies: 0, draws: 0 },
  footprint: EC.raise.big[0],
  spawn(at, ctx) {
    const S = sys;
    if (!S) return null;
    const a = off(ctx, at.position);
    const rec = S.raise(a.ax, a.az, 'big');
    if (!rec) {
      ctx.events.emit('toast', { text: '⚠ No room for a volcano there (city, airport or another cone)', ms: 2400 });
      return null;
    }
    const p = new THREE.Vector3();
    return {
      get alive() {
        return !!S.local.get(rec.id);
      },
      get position() {
        return S.local.get(rec.id) ? p.set(rec.ax - ctx.origin.offset.x, rec.peakY, rec.az - ctx.origin.offset.z) : null;
      },
      despawn() {
        S.stop(rec.id);
      },
    };
  },
});
registerSpawnable({
  id: 'volcano.island',
  name: 'Volcanic island (rises out of the sea here)',
  icon: '🏝️',
  group: 'Volcano',
  feature: 'eruption',
  cost: { bodies: 0, draws: 0 },
  footprint: EC.raise.island[0],
  spawn(at, ctx) {
    const S = sys;
    if (!S) return null;
    const a = off(ctx, at.position);
    const rec = S.raise(a.ax, a.az, 'island');
    if (!rec) {
      ctx.events.emit('toast', { text: '⚠ No room for an island there (too close to the city, the airport or another cone)', ms: 2400 });
      return null;
    }
    if (!rec.island) ctx.events.emit('toast', { text: '⛰️ Not much sea there: it rose as a coastal cone', ms: 2200 });
    const p = new THREE.Vector3();
    return {
      get alive() {
        return !!S.local.get(rec.id);
      },
      get position() {
        return S.local.get(rec.id) ? p.set(rec.ax - ctx.origin.offset.x, rec.peakY, rec.az - ctx.origin.offset.z) : null;
      },
      despawn() {
        S.stop(rec.id);
      },
    };
  },
});
registerSpawnable({
  id: 'volcano.wake',
  name: 'Wake volcano (erupt at the crosshair)',
  icon: '🌋',
  group: 'Volcano',
  feature: 'eruption',
  cost: { bodies: 8, draws: 4 },
  footprint: 6000,
  spawn(at, ctx) {
    const S = sys;
    if (!S) return null;
    const a = off(ctx, at.position);
    const rec = S.volcanoes(a.ax, a.az, 12000)[0] ?? S.raise(a.ax, a.az, 'big');
    if (!rec) {
      ctx.events.emit('toast', { text: '⚠ No volcano there and no room to raise one', ms: 2400 });
      return null;
    }
    say(ctx, S.erupt(rec.id, 'eruption'));
    const id = rec.id;
    const p = new THREE.Vector3();
    return {
      get alive() {
        return S.status().some((s) => s.id === id);
      },
      get position() {
        return p.set(rec.ax - ctx.origin.offset.x, rec.rimY, rec.az - ctx.origin.offset.z);
      },
      despawn() {
        S.stop(id);
      },
    };
  },
});

// ── F06 chaos: a dormant volcano within 20 km wakes up; at Mayhem+ a new one may rise out of the ground ──
const near = (ctx: GameContext, r: number) => {
  const c = ctx.engine.camera.position;
  return sys ? sys.volcanoes(c.x + ctx.origin.offset.x, c.z + ctx.origin.offset.z, r).filter((v) => sys!.rested(v.id) && v.state !== 'erupting') : [];
};
registerChaosEvent({
  id: 'eruption',
  title: 'Volcano eruption',
  icon: '🌋',
  feature: 'eruption',
  weight: 1,
  minLevel: 1,
  cooldown: 480,
  favour: false,
  needs: (ctx) => !!sys && near(ctx, 20000).length > 0,
  place(ctx, _req, out) {
    const v = near(ctx, 20000)[0];
    if (!v) return false;
    const o = ctx.origin.offset;
    out.position.set(v.ax - o.x, v.rimY, v.az - o.z);
    const c = ctx.engine.camera.position;
    out.dir.set(out.position.x - c.x, 0, out.position.z - c.z);
    out.dist = out.dir.length();
    out.dir.normalize();
    out.road = null;
    out.water = false;
    out.near = false;
    out.label = `on ${v.name}`;
    return true;
  },
  headline: (w) => `Eruption ${w.label}: evacuate the slopes`,
  run(ctx, w, o) {
    const S = sys;
    if (!S) return null;
    const off = ctx.origin.offset;
    const v = S.volcanoes(w.position.x + off.x, w.position.z + off.z, 2000)[0];
    if (!v) return null;
    const scale = o.variant === 'puff' || o.variant === 'paroxysm' ? o.variant : o.level >= 4 && Math.random() < 0.35 ? 'paroxysm' : o.level >= 2 ? 'eruption' : 'puff';
    const r = S.erupt(v.id, scale);
    if (r.startsWith('error')) return null;
    const id = v.id;
    return { duration: scale === 'puff' ? 40 : 170, alive: () => S.status().some((s) => s.id === id), cancel: () => S.stop(id) };
  },
});
registerChaosEvent({
  id: 'volcanobirth',
  title: 'A volcano rises',
  icon: '⛰️',
  feature: 'eruption',
  weight: 0.5,
  minLevel: 3,
  cooldown: 900,
  favour: false,
  needs: (ctx) => !!sys && !!ctx.terrain?.addModifier && (sys?.active ?? 1) === 0,
  place(ctx, _req, out) {
    const spot = sys?.raiseSpot('big');
    if (!spot) return false;
    const o = ctx.origin.offset;
    out.position.set(spot.ax - o.x, 0, spot.az - o.z);
    const c = ctx.engine.camera.position;
    out.dir.set(out.position.x - c.x, 0, out.position.z - c.z);
    out.dist = out.dir.length();
    out.dir.normalize();
    out.road = null;
    out.water = false;
    out.near = false;
    out.label = `${(out.dist / 1000).toFixed(0)} km ahead`;
    return true;
  },
  headline: (w) => `A VOLCANO IS RISING ${w.label}`,
  run(ctx, w) {
    const S = sys;
    if (!S) return null;
    const off = ctx.origin.offset;
    const rec = S.raise(w.position.x + off.x, w.position.z + off.z, Math.random() < 0.3 ? 'huge' : 'big');
    if (!rec) return null;
    S.erupt(rec.id, 'eruption', 4);
    const id = rec.id;
    return { duration: 180, alive: () => S.status().some((s) => s.id === id) || !S.status().length, cancel: () => S.stop(id) };
  },
});

// E01-b · Mayhem+: a volcanic island rises in the nearest sea and blows its flank into it (tsunami at your shore)
registerChaosEvent({
  id: 'islandparoxysm',
  title: 'Island paroxysm',
  icon: '🌊',
  feature: 'eruption',
  weight: 0.4,
  minLevel: 3,
  cooldown: 1200,
  favour: false,
  needs: (ctx) => !!sys && !!ctx.terrain?.addModifier && (sys?.active ?? 1) === 0 && !sys.slide.active && !sys.wave.on,
  place(ctx, _req, out) {
    const spot = sys?.seaSpot();
    if (!spot) return false;
    const o = ctx.origin.offset;
    out.position.set(spot.ax - o.x, 0, spot.az - o.z);
    const c = ctx.engine.camera.position;
    out.dir.set(out.position.x - c.x, 0, out.position.z - c.z);
    out.dist = out.dir.length();
    out.dir.normalize();
    out.road = null;
    out.water = true;
    out.near = false;
    out.label = `${(out.dist / 1000).toFixed(0)} km offshore`;
    return true;
  },
  headline: (w) => `A VOLCANO RISES FROM THE SEA ${w.label}: tsunami warning`,
  run(ctx, w) {
    const S = sys;
    if (!S) return null;
    const off = ctx.origin.offset;
    const rec = S.raise(w.position.x + off.x, w.position.z + off.z, 'island');
    if (!rec) return null;
    S.erupt(rec.id, 'paroxysm', 6);
    const id = rec.id;
    return { duration: 200, alive: () => S.status().some((s) => s.id === id) || S.slide.active || S.wave.on, cancel: () => S.stop(id) };
  },
});

// ── video maker ──
registerAgentCommand('erupt', (w) => eruptCommand(sys, w), ERUPT_DOC, { feature: 'eruption' });
registerAgentCommand('eruption', (w, _raw, ctx) => eruptionCommand(sys, w, ctx), ERUPTION_DOC, { feature: 'eruption', aliases: ['eruptions'] });
registerAgentState('eruption', (ctx) => {
  if (!sys) return null;
  const c = ctx.engine.camera.position;
  const v = sys.volcanoes(c.x + ctx.origin.offset.x, c.z + ctx.origin.offset.z, 30000);
  return {
    eruptions: sys.status(),
    volcanoesNear: v.length,
    nearest: v[0] ? { id: v[0].id, name: v[0].name, state: v[0].state, island: v[0].island } : null,
    source: sys.b09.available ? 'b09' : sys.o02.available ? 'o02+raised' : 'raised',
    slide: sys.slide.phase,
    wave: sys.wave.on ? sys.wave.status() : null,
    pumice: sys.pumice.count,
  };
});

// ── E02 · dive into the volcano ──
registerAgentCommand('craterdive', (w, _raw, ctx) => craterdiveCommand(sys, w, ctx), CRATERDIVE_DOC, { feature: 'eruption', aliases: ['volcanodive'] });
registerAgentState('craterdive', () => (sys ? sys.dive.status() : null));

// Teleport → Places → "Crater rim · <volcano>": on the edge of the lava lake, facing it (B09 lists its own rims)
const headingTo = (ax: number, az: number, bx: number, bz: number): number => (((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI) + 360) % 360;
let rimCache: { x: number; z: number; key: string; list: PlaceDef[] } | null = null;
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  const S = sys;
  if (!S || !ctx.game || !ctx.origin) return [];
  const c = ctx.engine.camera.position;
  const fx = c.x + ctx.origin.offset.x, fz = c.z + ctx.origin.offset.z;
  const recs = S.volcanoes(fx, fz, 60000);
  let key = '';
  for (let i = 0; i < recs.length && i < 6; i++) key += `${recs[i].id}:${Math.round(recs[i].rimY)},`;
  if (rimCache && rimCache.key === key && Math.abs(rimCache.x - fx) < 3000 && Math.abs(rimCache.z - fz) < 3000) return rimCache.list;
  const list: PlaceDef[] = [];
  for (let i = 0; i < recs.length && list.length < 6; i++) {
    const rec = recs[i];
    if (rec.source === 'b09') continue;
    const a = 2.4;
    const d = rec.craterR * 1.04;
    const ax = rec.ax + Math.sin(a) * d, az = rec.az + Math.cos(a) * d;
    list.push({
      id: `eruption.rim.${rec.id}`,
      name: `Crater rim · ${rec.name}`,
      icon: '🌋',
      category: 'site',
      feature: 'eruption',
      ax,
      az,
      ay: groundAbs(ctx, ax, az) + 1.5,
      blurb: `On the edge of ${rec.name}'s lava lake, ${Math.round(rec.rimY - rec.lavaY)} m below: drive over it, or fly out and dive in`,
      arrive: { heading: headingTo(ax, az, rec.ax, rec.az) },
    });
  }
  rimCache = { x: fx, z: fz, key, list };
  return list;
}, { feature: 'eruption' }));

registerCodex({
  id: 'E02',
  title: 'Fly into the volcano',
  pitch: 'Dive a plane into a lava lake. The volcano will answer.',
  category: 'Disasters',
  feature: 'eruption',
  controls: {
    pc: 'Just fly (W/S pitch, A/D bank, Shift/Ctrl throttle) into a glowing crater: past the rim the air turns orange and shimmers, the updraft kicks you up, the instruments flicker, the paint blisters and the engines catch fire; hit the lava lake and the volcano answers 3–6 s later (a big plane gets spat back out, burning). Skim just over the rim instead: the volcano elevator throws you up. Tab → Chaos → Volcano → Crater dive (autopilot: touch the stick to take over), or Tab → Teleport → Places → Crater rim and drive over the edge.',
    pad: 'Sticks as usual; GOD → Chaos → Volcano → Crater dive, or GOD → Teleport → Places → Crater rim.',
    phone: 'Flight controls as usual; ☰ GOD → Chaos → Volcano → Crater dive, or ☰ GOD → Teleport → Places → Crater rim.',
  },
  tryIt: 'time 21:00; craterdive jumbo nearest 420',
});

registerCodex({
  id: 'E01',
  title: 'Volcano eruption',
  pitch: 'Wake a volcano: lava bombs, ash lightning, burning avalanches, and if you push it, the whole mountain blows apart.',
  category: 'Disasters',
  feature: 'eruption',
  controls: {
    pc: 'Tab → Chaos → Volcano → Erupt nearest (puff / ERUPTION / PAROXYSM), Raise a volcano ahead, Fly to the nearest volcano, Calm the volcanoes. Volcanic island: PAROXYSM = an island rises in the nearest sea and its flank slides into it (tsunami + pumice rafts); "Go to the shore facing the volcanic island" to meet the wave. Tab → Spawn → Volcano → "Volcano (rises here)", "Volcanic island" or "Wake volcano" at the crosshair; U repeats. Or drop a big bomb / meteor / jumbo into a crater.',
    pad: 'GOD → Chaos → Volcano → Erupt nearest / Volcanic island; GOD → Spawn → Volcano, FIRE confirms the crosshair point.',
    phone: '☰ GOD → Chaos → Volcano → Erupt nearest / Volcanic island (no HUD button); ☰ → Spawn → Volcano, then tap the screen or a map point.',
  },
  tryIt: 'eruption go air; wait 4; erupt nearest eruption',
});
