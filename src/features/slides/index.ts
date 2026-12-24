import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { SLIDE_DOC, slideCommand } from './commands';
import { SC, type SlideKind } from './config';
import { isSnow, slopeQuick, thresholdOf, type SlopeOut } from './slope';
import { SlidesSystem } from './Slides';
import './types';

/**
 * E05 · Landslides & avalanches (T4). Any explosion ≥ 8 m (weapons, bombs, crashes, meteors) on a steep slope
 * releases one; Tab → Chaos → Avalanches & landslides (crosshair / face release / try it); Tab → Spawn → Slides
 * (crosshair, U repeats). API: ctx.features.slides (start / face / status / stopAll).
 */

let sys: SlidesSystem | null = null;

registerFeature({
  name: 'slides',
  ids: ['E05'],
  slot: 'fx',
  order: 4,
  create(ctx: GameContext) {
    sys = new SlidesSystem(ctx);
    return sys;
  },
});

// ── Tab → Spawn → Slides (crosshair; U repeats) ──
const KINDS: { id: string; kind: SlideKind; name: string; icon: string }[] = [
  { id: 'slides.avalanche', kind: 'snow', name: 'Avalanche (snow slab)', icon: '🏔️' },
  { id: 'slides.landslide', kind: 'rock', name: 'Landslide (rock face)', icon: '🪨' },
];
for (const K of KINDS) {
  registerSpawnable({
    id: K.id,
    name: K.name,
    icon: K.icon,
    group: 'Slides',
    feature: 'slides',
    cost: { bodies: 0, draws: 3 },
    footprint: 300,
    spawn(at, ctx) {
      const S = sys;
      if (!S) return null;
      const o = ctx.origin.offset;
      const p = at.position;
      let ax = p.x + o.x, az = p.z + o.z;
      if (at.how === 'front') {
        const me = playerPose(ctx);
        ax = me.position.x + me.forward.x * 400 + o.x;
        az = me.position.z + me.forward.z * 400 + o.z;
      }
      const id = S.start({ ax, az, kind: K.kind, snap: SC.snapR, source: 'spawn' });
      if (typeof id === 'string') {
        ctx.events.emit('toast', { text: `${K.icon} ${id}`, ms: 2200 });
        return null;
      }
      const pos = new THREE.Vector3();
      const live = () => S.slides.find((s) => s.id === id && s.state !== 'idle') ?? null;
      return {
        get alive() {
          return !!live();
        },
        get position() {
          const s = live();
          return s ? pos.copy(s.proxy.position) : null;
        },
        despawn() {
          /* a slide can't be called back: it runs out by itself (slide off ends them all) */
        },
      };
    },
  });
}

// ── Tab → Chaos → Avalanches & landslides ──
const god = (id: string, label: string, icon: string, cmd: string, toastOk?: string) =>
  registerGodItem({
    id: `slides.${id}`,
    tab: 'chaos',
    section: 'Avalanches & landslides',
    label,
    icon,
    feature: 'slides',
    kind: 'button',
    onPress: () => {
      const S = sys;
      if (!S) return;
      const r = slideCommand(S, cmd.split(' ').slice(1), cmd, S.ctx);
      S.ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error: /, '') : (toastOk ?? r.split(' · ')[0]), ms: 2600 });
    },
    command: cmd,
  });
god('avalanche', 'Avalanche at the crosshair', '🏔️', 'slide crosshair snow', '🏔️ The snow slab is cracking…');
god('landslide', 'Landslide at the crosshair', '🪨', 'slide crosshair rock', '🪨 The rock face is tearing loose…');
god('face', 'FACE RELEASE (the whole mountainside)', '⛰️', 'slide crosshair face');
god('try', 'Try it: outrun an avalanche', '🚗', 'slide try snow');
god('off', 'End slides', '🏳️', 'slide off');
registerGodItem({
  id: 'slides.auto', tab: 'chaos', section: 'Avalanches & landslides', label: 'Blasts & quakes release slides', icon: '💥', feature: 'slides', kind: 'toggle',
  get: () => sys?.auto ?? true,
  set: (v) => {
    if (sys) sys.auto = !!v;
  },
  command: 'slide auto off',
});

// ── F06 chaos catalogue (Wild+): a slope near you lets go ──
const _sl: SlopeOut = { gx: 0, gz: 0, deg: 0, h: 0 };
registerChaosEvent({
  id: 'avalanche',
  title: 'Avalanche / landslide',
  icon: '🏔️',
  feature: 'slides',
  weight: 1.5,
  minLevel: 2,
  cooldown: 150,
  favour: false,
  needs: () => !!sys,
  place(ctx, req, out) {
    // the steepest of ~40 probes in the band around you (a mountain within sight)
    const me = playerPose(ctx);
    const o = ctx.origin.offset;
    const flying = ctx.game.mode === 'plane';
    const band = req.range ?? (flying ? [800, 3000] : [500, 2200]);
    let best = -1, bx = 0, bz = 0, bk: SlideKind = 'rock';
    const at = req.at;
    for (let k = 0; k < 40; k++) {
      let x: number, z: number;
      if (at) {
        const a = Math.random() * Math.PI * 2, d = Math.random() * 300;
        x = at.x + Math.cos(a) * d + o.x;
        z = at.z + Math.sin(a) * d + o.z;
      } else {
        const a = Math.random() * Math.PI * 2, d = band[0] + Math.random() * (band[1] - band[0]);
        x = me.position.x + Math.cos(a) * d + o.x;
        z = me.position.z + Math.sin(a) * d + o.z;
      }
      slopeQuick(ctx, x, z, _sl);
      const kind: SlideKind = isSnow(ctx, x, z, _sl.h) ? 'snow' : 'rock';
      const s = _sl.deg - thresholdOf(kind);
      if (s < 0 || s <= best) continue;
      best = s;
      bx = x;
      bz = z;
      bk = kind;
    }
    if (best < 0) return false;
    out.position.set(bx - o.x, _sl.h, bz - o.z);
    out.position.y = ctx.terrain ? ctx.terrain.heightAt(out.position.x, out.position.z) : out.position.y;
    out.dir.set(out.position.x - me.position.x, 0, out.position.z - me.position.z);
    const dl = out.dir.length() || 1;
    out.dir.multiplyScalar(1 / dl);
    out.road = null;
    out.water = false;
    out.dist = dl;
    out.near = false;
    out.flying = flying;
    out.label = bk === 'snow' ? 'on a snowy face' : 'on the mountainside';
    return true;
  },
  headline: (w) => `AVALANCHE WARNING ${w.label}`,
  run(ctx, w, o) {
    const S = sys;
    if (!S) return null;
    const off = ctx.origin.offset;
    const ax = w.position.x + off.x, az = w.position.z + off.z;
    if (o.variant === 'face' || o.power >= 1.5) {
      const r = S.face(ax, az);
      if (r.startsWith('no ') || r.startsWith('too')) return null;
      return { duration: 60, headline: 'A WHOLE MOUNTAIN FACE gives way' };
    }
    const kind = o.variant === 'snow' || o.variant === 'rock' ? (o.variant as SlideKind) : undefined;
    const id = S.start({ ax, az, kind, width: 180 + 260 * Math.min(1.5, o.power), snap: 120, source: 'chaos' });
    if (typeof id === 'string') return null;
    const pos = new THREE.Vector3();
    const live = () => S.slides.find((s) => s.id === id && s.state !== 'idle') ?? null;
    return {
      duration: 60,
      get position() {
        const s = live();
        return s ? pos.copy(s.proxy.position) : null;
      },
      alive: () => !!live(),
      headline: S.slides.find((s) => s.id === id)?.kind === 'snow' ? `AVALANCHE ${w.label}` : `LANDSLIDE ${w.label}`,
    };
  },
});

// ── video maker ──
registerAgentCommand('slide', (w, raw, ctx) => slideCommand(sys, w, raw, ctx), SLIDE_DOC, { feature: 'slides', aliases: ['slides', 'avalanche', 'landslide'] });
registerAgentState('slides', () => {
  const s = sys?.status();
  return s ? { active: s.active, deposits: s.deposits, bodies: s.bodies, buried: s.buried, auto: sys?.auto ?? true } : null;
});

registerCodex({
  id: 'E05',
  title: 'Avalanches & landslides',
  pitch: 'Blow up a mountainside and the mountain comes down.',
  category: 'Disasters',
  feature: 'slides',
  controls: {
    pc: 'Any explosion (weapons, bombs, crashes, meteors) on a steep slope: snow ≥ 24°, rock ≥ 28°. A blast ≥ 60 m (nuke, mega bomb) releases the whole face. Tab → Chaos → Avalanches & landslides: at the crosshair, FACE RELEASE, "Try it". Tab → Spawn → Slides places one at the crosshair; U repeats it. Buried? Hold W to dig out, or R.',
    pad: 'Any big blast on a slope. GOD → Chaos → Avalanches & landslides (aims at the crosshair), GOD → Spawn → Slides. Buried: hold RT to dig out.',
    phone: 'Any big blast on a slope. ☰ GOD → Chaos → Avalanches & landslides (aims at the screen centre), ☰ → Spawn → Slides. Buried: hold the gas to dig out.',
  },
  tryIt: 'slide try snow',
});
