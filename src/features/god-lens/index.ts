/**
 * T2-N21 · Sky lens (T2): a 400 m magnifying glass hangs under the clouds and focuses the real sun (G10's sun direction)
 * into a white-hot point that writes fire across the world: grass ignites, asphalt glows and cools to black glass, sand
 * turns to glass, the Needle slices concrete (D01 'beam'), cars cook off in chains, planes crossing the cone burn.
 * Prism mode = 7 coloured beams sweeping a circle (by night: the Moon Prism, cold beams that frost). Shoot it, ram it
 * or blast it and the lens shatters into falling panes whose caustics still burn. Files: Lens.ts (system, input, beams,
 * planes, shatter flow, director), Heat.ts (20 Hz grid + effects + cook-offs), Marks.ts (ground decals), Shatter.ts
 * (panes), Looks.ts (shaders), Sound.ts, config.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { LC } from './config';
import { LENS_ACTION, LensSystem, type LensApi } from './Lens';

const NAME = 'lens';

declare module '../../game/features' {
  interface FeatureMap {
    lens: LensApi;
  }
}

let sys: LensSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N21'],
  slot: 'postVehicle',
  order: 16,
  create: (ctx: GameContext) => {
    sys = new LensSystem(ctx);
    ctx.features.lens = sys;
    return sys;
  },
});

/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: () => string | undefined): void {
  window.setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
}

function widthOf(word: string): number {
  const i = LC.widthNames.findIndex((n) => n.toLowerCase() === word);
  if (i >= 0) return LC.widths[i];
  if (word === 'wide') return LC.widths[2];
  return Number(word);
}

// ─────────────────────────────── god menu: World → Sky lens ───────────────────────────────
const SEC = 'Sky lens';
registerGodItem({ id: 'lens.summon', tab: 'world', section: SEC, label: 'Summon the sky lens', icon: '🔍', feature: NAME, kind: 'button', onPress: () => soon(() => (sys ? (sys.up ? sys.dismiss() : sys.summon(null)) : undefined)), command: 'lens summon ahead 200' });
registerGodItem({ id: 'lens.needle', tab: 'world', section: SEC, label: 'Needle (2 m: slices towers)', icon: '🔥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.setWidth(LC.widths[0])), command: 'lens width needle' });
registerGodItem({ id: 'lens.torch', tab: 'world', section: SEC, label: 'Torch (8 m)', icon: '🔥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.setWidth(LC.widths[1])), command: 'lens width torch' });
registerGodItem({ id: 'lens.wide', tab: 'world', section: SEC, label: 'Wide burn (25 m)', icon: '☀', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.setWidth(LC.widths[2])), command: 'lens width burn' });
registerGodItem({ id: 'lens.warm', tab: 'world', section: SEC, label: 'Warm (80 m: a whole park smoulders)', icon: '🌅', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.setWidth(LC.widths[3])), command: 'lens width warm' });
registerGodItem({ id: 'lens.prism', tab: 'world', section: SEC, label: 'Prism (7 coloured beams)', icon: '🌈', feature: NAME, kind: 'toggle', get: () => sys?.mode === 'prism', set: (v) => sys && sys.toast(sys.setMode(v ? 'prism' : 'lens')), command: 'lens prism on' });
registerGodItem({ id: 'lens.burnAhead', tab: 'world', section: SEC, label: 'Burn 150 m ahead (10 s)', icon: '🔥', feature: NAME, kind: 'button', onPress: () => soon(() => (sys ? burnAhead(sys, 150, 10) : undefined)), command: 'lens burn on ahead 150' });
registerGodItem({ id: 'lens.write', tab: 'world', section: SEC, label: 'Write GOD WAS HERE in fire', icon: '✍', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.write('GOD WAS HERE', null, LC.writeSize)), command: 'lens write GOD WAS HERE size 60' });
registerGodItem({ id: 'lens.shatter', tab: 'world', section: SEC, label: 'Shatter the lens', icon: '💥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.shatter()), command: 'lens shatter' });
registerGodItem({
  id: 'lens.intensity', tab: 'world', section: SEC, label: 'Intensity', icon: '☀', feature: NAME, kind: 'slider', min: 0.25, max: 2, step: 0.25,
  get: () => sys?.status().intensity ?? 1,
  set: (v) => sys?.setIntensity(Number(v)),
  command: 'lens intensity 1.5',
});

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N21',
  title: 'Sky lens',
  pitch: 'A 400 m magnifying glass in the clouds. Focus the sun, write fire across the city, then shatter it.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Numpad ÷ tap = summon the lens over the crosshair (it glides in from the sun) / dismiss it · hold Numpad ÷ or the left mouse while it is up = BURN at the crosshair · while burning: wheel = width (Needle 2 m · Torch 8 m · Burn 25 m · Warm 80 m), Shift+wheel = intensity, Alt+wheel = prism circle · Ctrl + Numpad ÷ = Lens / Prism · no numpad: ☰ GOD → World → Sky lens, then hold the left mouse',
    pad: 'View + RB (POWER) when the lens was the last god power: tap = summon / dismiss, hold = burn at the screen centre (right stick aims) · while held: D-pad ↑/↓ width, ←/→ Lens / Prism',
    phone: '☰ GOD → World → Sky lens: 🔍 Summon, 🔥 Needle / Torch, ☀ Wide burn, 🌈 Prism, 💥 Shatter · then hold the 🔍 BURN button and drag to aim · tap the chip under the crosshair = width, long-press = Prism · map: tap ground → 🔍 Burn here, a place → 🔍 Burn this place, draw a line → 🔥 Burn along this line',
  },
  actions: [LENS_ACTION, 'god.power'],
  tryIt: 'time 12; teleport city; lens summon ahead 200; wait 2; lens width torch; lens burn on ahead 150; wait 8; lens prism on; wait 6; lens shatter',
  caption: { pc: 'Tap Numpad ÷, then hold the left mouse on a busy road', pad: 'View + RB, then hold it on a road', phone: '☰ → World → Sky lens, then hold 🔍' },
  icon: '🔍',
});

registerAgentState(NAME, () => (sys ? sys.status() : { off: true }));

// ─────────────────────────────── map ───────────────────────────────
registerMapAction({
  id: 'lens.here',
  label: '🔍 Burn here',
  icon: '🔍',
  targets: ['ground'],
  feature: NAME,
  order: 40,
  tone: 'danger',
  toast: 'all',
  aliases: ['burnhere', 'lenshere'],
  doc: 'summon the sky lens and hold its focus on the spot for 6 s',
  run: (t: MapTarget) => (sys ? sys.holdAt(t.ax, t.az) : 'error: the lens is off'),
});
registerMapAction({
  id: 'lens.place',
  label: '🔍 Burn this place',
  icon: '🔍',
  targets: ['place'],
  feature: NAME,
  order: 40,
  tone: 'danger',
  toast: 'all',
  aliases: ['burnplace'],
  doc: 'the sky lens traces a burning ring round the place once',
  run: (t: MapTarget) => (sys ? sys.outline(t.ax, t.az, 70) : 'error: the lens is off'),
});
registerMapAction({
  id: 'lens.line',
  label: (t: MapTarget) => (t.points && t.points.length >= 2 ? '🔥 Burn along this line' : null),
  icon: '🔥',
  targets: ['line'],
  feature: NAME,
  order: 32,
  tone: 'danger',
  toast: 'all',
  aliases: ['burnline'],
  doc: 'the sky lens focus walks the stroke at 40 m/s: a burnt line across the map',
  run: (t: MapTarget) => (sys ? sys.line(t.points ?? []) : 'error: the lens is off'),
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'lens [summon] [here | ahead N | at <ax> <az> | <place words>] (the lens glides in over it from the sun) · ' +
  'lens burn [on|off] [at <ax> <az> | ahead N] (no point = follow the crosshair) · lens width needle|torch|burn|warm|<m> · ' +
  'lens intensity <0.25..2> · lens line <ax> <az> <bx> <bz> … (the focus walks it at 40 m/s) · lens ring [r] [<place> | at <ax> <az>] · ' +
  'lens hold [ahead N | at <ax> <az>] (burn one spot 6 s) · lens prism [on|off] · lens hit <points> (craze it; ≥ 800 shatters) · ' +
  'lens write <TEXT> [size N] [at <ax> <az>] (the focus writes it in fire, letters N m tall, reading across your view) · ' +
  'lens shatter · lens dismiss · lens status';

function burnAhead(s: LensSystem, d: number, seconds: number): string {
  const p = s.aheadLocal(d, new THREE.Vector3());
  const o = s.ctx.origin.offset;
  return s.holdAt(p.x + o.x, p.z + o.z, seconds);
}

/** Parse `here | ahead N | at X Z | <place words>` from args[i..] → ABSOLUTE point (or null = default). */
function where(s: LensSystem, a: string[], i: number, ctx: GameContext): { ax: number; az: number } | null | string {
  const o = ctx.origin.offset;
  const w = a[i];
  if (w === undefined) return null;
  if (w === 'here') {
    const p = s.aheadLocal(0, ctx.engine.camera.position.clone());
    return { ax: p.x + o.x, az: p.z + o.z };
  }
  if (w === 'ahead') {
    const d = Number(a[i + 1] ?? 150);
    const p = s.aheadLocal(Number.isFinite(d) ? d : 150, ctx.engine.camera.position.clone());
    return { ax: p.x + o.x, az: p.z + o.z };
  }
  if (w === 'at') {
    const x = Number(a[i + 1]);
    const z = Number(a[i + 2]);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: at <ax> <az>';
    return { ax: x, az: z };
  }
  const t = ctx.commands.findTarget(a.slice(i));
  if (!t) return `error: no place "${a.slice(i).join(' ')}"`;
  return { ax: t.x, az: t.z };
}

registerAgentCommand(
  'lens',
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the sky lens is off';
    const a = args;
    const v = a[0] ?? 'summon';
    switch (v) {
      case 'status':
        return JSON.stringify(s.status());
      case 'dismiss':
      case 'off':
        return s.dismiss();
      case 'shatter':
        return s.shatter();
      case 'hit': {
        const n = Number(a[1] ?? 300);
        return s.hit(Number.isFinite(n) ? n : 300);
      }
      case 'width': {
        const w = widthOf(a[1] ?? '');
        return s.setWidth(w);
      }
      case 'intensity':
        return s.setIntensity(Number(a[1]));
      case 'prism': {
        const on = a[1] !== 'off';
        return s.setMode(on ? 'prism' : 'lens');
      }
      case 'mode':
        return s.setMode(a[1] === 'prism' ? 'prism' : 'lens');
      case 'burn': {
        let i = 1;
        let on = true;
        if (a[1] === 'on') i = 2;
        else if (a[1] === 'off') on = false;
        if (!on) return s.burn(false);
        const p = where(s, a, i, ctx);
        if (typeof p === 'string') return p;
        return s.burn(true, p);
      }
      case 'hold': {
        const p = where(s, a, 1, ctx);
        if (typeof p === 'string') return p;
        if (!p) {
          const q = s.aheadLocal(150, ctx.engine.camera.position.clone());
          return s.holdAt(q.x + ctx.origin.offset.x, q.z + ctx.origin.offset.z);
        }
        return s.holdAt(p.ax, p.az);
      }
      case 'write':
      case 'text': {
        // the text comes from `raw` (the command language lowercases words); trailing `size N` / `at X Z` options
        const m = /\b(?:write|text)\s+(.*)$/i.exec(_raw);
        let txt = m ? m[1] : a.slice(1).join(' ');
        let size = LC.writeSize;
        let at: { ax: number; az: number } | null = null;
        const sm = /\s+size\s+(\d+(?:\.\d+)?)/i.exec(txt);
        if (sm) {
          size = Math.max(10, Math.min(400, Number(sm[1])));
          txt = txt.replace(sm[0], '');
        }
        const am = /\s+at\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/i.exec(txt);
        if (am) {
          at = { ax: Number(am[1]), az: Number(am[2]) };
          txt = txt.replace(am[0], '');
        }
        const qm = /^\s*["'](.*)["']\s*$/.exec(txt);
        if (qm) txt = qm[1];
        return s.write(txt, at, size);
      }
      case 'line': {
        const pts: { ax: number; az: number }[] = [];
        for (let i = 1; i + 1 < a.length; i += 2) {
          const x = Number(a[i]);
          const z = Number(a[i + 1]);
          if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: lens line <ax> <az> <bx> <bz> …';
          pts.push({ ax: x, az: z });
        }
        return s.line(pts);
      }
      case 'ring': {
        let r = 70;
        let i = 1;
        if (Number.isFinite(Number(a[1]))) {
          r = Number(a[1]);
          i = 2;
        }
        let p = where(s, a, i, ctx);
        if (typeof p === 'string') return p;
        if (!p) {
          const q = s.aheadLocal(150, ctx.engine.camera.position.clone());
          p = { ax: q.x + ctx.origin.offset.x, az: q.z + ctx.origin.offset.z };
        }
        return s.outline(p.ax, p.az, Math.max(10, Math.min(600, r)));
      }
      case 'summon':
      case 'on': {
        const p = where(s, a, 1, ctx);
        if (typeof p === 'string') return p;
        return s.summon(p);
      }
      default: {
        // `lens <place words>` / `lens here` / `lens ahead 200` / `lens at x z`
        const p = where(s, a, 0, ctx);
        if (typeof p === 'string') return `error: ${DOC}`;
        return s.summon(p);
      }
    }
  },
  DOC,
  { feature: NAME, aliases: ['skylens'] },
);
