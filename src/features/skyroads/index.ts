/**
 * T2-N15 · Sky roads (T2): paint a stunt road through the sky or pave one as you drive / fly, with loops, corkscrews,
 * gaps, boost strips and kicker endings; send traffic down it and blow it up under them.
 * Files: SkyRoads.ts (system: roads, build animation, grip, traffic, input), Road.ts (one road: segments, streamed
 * colliders, D01 destructibles, pylons, chunk meshes), Path.ts (pure road model), Mesh.ts (chunk geometry + flip
 * shader), Grip.ts (deck press / loop top-up / traffic steering), Paver.ts (pave as you go), Destruction.ts (breaks,
 * hinges, debris), Painter.ts (the brush), Presets.ts, Code.ts (share codes), Sound.ts, config.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { decodeSpec, encodeSpec } from './Code';
import { SR } from './config';
import { Painter } from './Painter';
import type { ElementSpec, Ending, RoadSpec } from './Path';
import { PRESETS } from './Presets';
import { PAVE_ACTION, SkyRoads, type SkyRoadsApi } from './SkyRoads';

const NAME = 'skyroads';

declare module '../../game/features' {
  interface FeatureMap {
    skyroads: SkyRoadsApi;
  }
}

let sys: SkyRoads | null = null;
let painter: Painter | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N15'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => {
    const s = new SkyRoads(ctx);
    sys = s;
    painter = new Painter(s);
    s.painter = painter;
    s.openSheet = () => ctx.features.god?.open?.('world') ?? 'error: no god menu';
    s.codeOf = (r) => encodeSpec(r.spec);
    s.loadCode = (c) => decodeSpec(c);
    ctx.features.skyroads = s;
    return s;
  },
});

function toast(r: string | undefined): void {
  sys?.toast(r);
}

// ─────────────────────────────── god menu: World → Sky roads ───────────────────────────────
const SEC = 'Sky roads';
for (const p of PRESETS) {
  registerGodItem({ id: `skyroads.preset.${p.id}`, tab: 'world', section: SEC, label: p.label, icon: p.icon, feature: NAME, kind: 'button', onPress: () => toast(sys?.preset(p.id)), command: `skyroad preset ${p.id}` });
}
registerGodItem({
  id: 'skyroads.paveArm', tab: 'world', section: SEC, label: '🛣 Pave as I go (hold the 🛣 button)', icon: '🛣', feature: NAME, kind: 'toggle',
  get: () => !!sys?.armed,
  set: (v) => {
    if (!sys) return;
    sys.armed = !!v;
    sys.ctx.features.god?.usePower?.(NAME);
    toast(v ? '🛣 armed: hold 🛣 (or F9) to pave a road from your vehicle' : '🛣 button hidden');
  },
  command: 'skyroad pave on',
});
registerGodItem({ id: 'skyroads.paint', tab: 'world', section: SEC, label: '✏️ Paint a road', icon: '✏️', feature: NAME, kind: 'button', onPress: () => toast(painter?.open()), command: 'skyroad paint' });
registerGodItem({ id: 'skyroads.traffic', tab: 'world', section: SEC, label: '🚗 Send traffic', icon: '🚗', feature: NAME, kind: 'button', onPress: () => toast(sys?.traffic(0, 16)), command: 'skyroad traffic 16' });
registerGodItem({ id: 'skyroads.break', tab: 'world', section: SEC, label: '💥 Break the middle', icon: '💥', feature: NAME, kind: 'button', onPress: () => toast(sys?.breakAt(0, 0.5)), command: 'skyroad break at 0.5' });
registerGodItem({ id: 'skyroads.clear', tab: 'world', section: SEC, label: '🧹 Clear roads', icon: '🧹', feature: NAME, kind: 'button', onPress: () => toast(sys?.clear()), command: 'skyroad clear' });

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N15',
  title: 'Sky roads',
  pitch: 'Pave the sky. Drive your flight path.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'hold F9 = pave a road as you drive (W/S pitch it up / down, A/D turn + bank it) or fly (it follows your real path, rolls included) · Shift+F9 = paint (drag on the ground, wheel = height 0–400 m, 1 loop · 2 corkscrew · 3 gap · 4 boost, Enter builds) · Ctrl+F9 = presets · aim at a road + Delete = remove it',
    pad: 'View + RB (POWER) when Sky roads was the last god power: hold = pave (triggers pitch the head) · presets, traffic, break and paint in View → World → Sky roads',
    phone: '☰ GOD → World → Sky roads: preset cards, 🛣 Pave as I go (then hold 🛣), ✏️ Paint a road, 🚗 Send traffic, 💥 Break the middle, 🧹 Clear · map: drag a line → 🛣 Sky road / 🎢 Coaster along this line',
  },
  actions: [PAVE_ACTION, 'god.power'],
  tryIt: 'teleport city; wait 1; skyroad preset tower',
  caption: { pc: 'Hold F9 while you drive or fly', pad: 'View + RB, hold', phone: '☰ → World → Sky roads' },
  icon: '🛣',
} as Parameters<typeof registerCodex>[0]);

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

registerBookmarkPart(NAME, () => {
  if (!sys) return '';
  return sys.list
    .filter((r) => !r.paving)
    .map((r) => `skyroad load ${encodeSpec(r.spec)}`)
    .join('\n');
});

// ─────────────────────────────── map: line → a road ───────────────────────────────
function lineRoad(t: MapTarget, ctx: GameContext, coaster: boolean): string {
  const s = sys;
  if (!s) return 'error: sky roads are off';
  const pts = t.points ?? [];
  if (pts.length < 2) return 'error: draw a line first';
  const o = ctx.origin.offset;
  const step = Math.max(1, Math.ceil(pts.length / 24));
  const sel = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
  const g0 = ground(ctx, sel[0].ax - o.x, sel[0].az - o.z);
  let L = 0;
  for (let i = 1; i < sel.length; i++) L += Math.sqrt((sel[i].ax - sel[i - 1].ax) ** 2 + (sel[i].az - sel[i - 1].az) ** 2);
  const alt = coaster ? 60 : 120;
  const ramp = Math.max(250, L * 0.25);
  const ctrl: number[] = [];
  let acc = 0;
  for (let i = 0; i < sel.length; i++) {
    if (i) acc += Math.sqrt((sel[i].ax - sel[i - 1].ax) ** 2 + (sel[i].az - sel[i - 1].az) ** 2);
    const u = Math.min(1, acc / ramp);
    const sm = u * u * (3 - 2 * u);
    const g = ground(ctx, sel[i].ax - o.x, sel[i].az - o.z);
    const y = i === 0 ? g0 + 0.06 : Math.max(g + 20 * sm, g0 + alt * sm);
    ctrl.push(sel[i].ax, y, sel[i].az);
  }
  const elements: ElementSpec[] = [{ kind: 'boost', at: 0.02, len: 40 }];
  if (coaster) {
    const n = Math.max(1, Math.floor(L / 400));
    for (let i = 1; i <= n; i++) elements.push({ kind: i % 3 === 2 ? 'corkscrew' : 'loop', at: Math.min(0.95, (i * 400) / Math.max(L, 1)), r: 22 });
  }
  return s.build(ctrl, { elements, ending: 'kicker', name: coaster ? 'coaster' : 'map line' });
}

function ground(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

registerMapAction({
  id: 'skyroads.line', label: '🛣 Sky road along this line', icon: '🛣', targets: ['line'], feature: NAME, order: 32, toast: 'all',
  aliases: ['skyroad', 'skyroads'], doc: 'a sky road along the line: rises to 120 m, ends in a kicker',
  run: (t, ctx) => lineRoad(t, ctx, false),
});
registerMapAction({
  id: 'skyroads.coaster', label: '🎢 Coaster along this line', icon: '🎢', targets: ['line'], feature: NAME, order: 33, toast: 'all',
  aliases: ['coaster'], doc: 'a sky road along the line with a loop / corkscrew every 400 m',
  run: (t, ctx) => lineRoad(t, ctx, true),
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'skyroad preset tower|loops|drop|bay|spiral · skyroad along <ax> <az> [y] <ax> <az> [y] … [alt A] [loop at 0.4] [corkscrew at 0.6] [gap at 0.8 len 120] [boost at 0.1] [end kicker|wall|into <place>] · ' +
  'skyroad ahead <m> [up <m>] [loop] [corkscrew] [gap] [boost] · skyroad pave on|off · skyroad paint · skyroad traffic [id] [n] · skyroad break [id] [at 0.5] · ' +
  'skyroad code [id] · skyroad load <code> · skyroad remove <id> · skyroad clear · skyroad list';

registerAgentCommand('skyroad', (w, raw, ctx) => command(w, raw, ctx), DOC, { feature: NAME, aliases: ['skyroads'] });

function num(x: string | undefined): number {
  return x === undefined ? NaN : Number(x);
}

function command(w: string[], raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: sky roads are off';
  const verb = w[0] ?? 'list';
  switch (verb) {
    case 'list':
    case 'status':
      return JSON.stringify(s.json());
    case 'preset':
      return s.preset(w[1] ?? '');
    case 'tower':
    case 'loops':
    case 'drop':
    case 'bay':
    case 'spiral':
      return s.preset(verb);
    case 'pave': {
      const on = w[1] !== 'off' && w[1] !== 'stop' && !(w[1] === undefined && s.paving);
      return s.pave(on);
    }
    case 'paint':
      return painter?.open() ?? 'error: no painter';
    case 'traffic': {
      const a = num(w[1]), b = num(w[2]);
      if (Number.isFinite(a) && Number.isFinite(b)) return s.traffic(a, b);
      return s.traffic(0, Number.isFinite(a) ? a : 12);
    }
    case 'break': {
      let id = 0;
      let at = 0.5;
      for (let i = 1; i < w.length; i++) {
        if (w[i] === 'at' && Number.isFinite(num(w[i + 1]))) at = num(w[++i]);
        else if (Number.isFinite(num(w[i]))) id = num(w[i]);
      }
      return s.breakAt(id, at);
    }
    case 'code':
      return s.code(num(w[1]));
    case 'load': {
      const m = /\bload\s+(\S+)/i.exec(raw);
      return m ? s.load(m[1]) : 'error: skyroad load <code>';
    }
    case 'remove':
    case 'delete':
      return Number.isFinite(num(w[1])) ? s.remove(num(w[1])) : 'error: skyroad remove <id>';
    case 'clear':
      return s.clear();
    case 'ahead':
      return ahead(w.slice(1), ctx, s);
    case 'along':
      return along(w.slice(1), ctx, s);
    default:
      return `error: ${DOC}`;
  }
}

/** Shared element / ending words: loop at F, corkscrew at F, gap at F len L, boost at F, end kicker|wall|into <place>. */
function parseMods(w: string[], ctx: GameContext): { elements: ElementSpec[]; ending: Ending; into: RoadSpec['into']; rest: string[]; err: string | null } {
  const elements: ElementSpec[] = [];
  let ending: Ending = 'kicker';
  let into: RoadSpec['into'] = null;
  const rest: string[] = [];
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (x === 'loop' || x === 'corkscrew' || x === 'gap' || x === 'boost') {
      const e: ElementSpec = { kind: x, at: NaN };
      while (i + 1 < w.length) {
        if (w[i + 1] === 'at' && Number.isFinite(num(w[i + 2]))) {
          e.at = num(w[i + 2]);
          i += 2;
        } else if ((w[i + 1] === 'len' || w[i + 1] === 'length') && Number.isFinite(num(w[i + 2]))) {
          e.len = num(w[i + 2]);
          i += 2;
        } else if ((w[i + 1] === 'r' || w[i + 1] === 'radius') && Number.isFinite(num(w[i + 2]))) {
          e.r = num(w[i + 2]);
          i += 2;
        } else break;
      }
      elements.push(e);
    } else if (x === 'end' || x === 'ending') {
      const k = w[i + 1];
      if (k === 'kicker' || k === 'wall' || k === 'none') {
        ending = k;
        i++;
      } else if (k === 'into') {
        const words = w.slice(i + 2);
        i = w.length;
        const t = ctx.commands.findTarget(words);
        if (!t) return { elements, ending, into, rest, err: `error: no place "${words.join(' ')}"` };
        let y = NaN;
        try {
          y = ctx.commands.aimAt(t.x, t.z) ?? NaN;
        } catch {
          /* none */
        }
        if (!Number.isFinite(y)) y = ground(ctx, t.x - ctx.origin.offset.x, t.z - ctx.origin.offset.z) + 20;
        into = { x: t.x, y: y * 0.7 + ground(ctx, t.x - ctx.origin.offset.x, t.z - ctx.origin.offset.z) * 0.3, z: t.z };
        ending = 'into';
      }
    } else rest.push(x);
  }
  // spread elements without a position evenly
  const free = elements.filter((e) => !Number.isFinite(e.at));
  free.forEach((e, j) => (e.at = (j + 1) / (free.length + 1)));
  return { elements, ending, into, rest, err: null };
}

function ahead(w: string[], ctx: GameContext, s: SkyRoads): string {
  const m = parseMods(w, ctx);
  if (m.err) return m.err;
  let len = 600;
  let up = 60;
  for (let i = 0; i < m.rest.length; i++) {
    const v = num(m.rest[i]);
    if (m.rest[i] === 'up' && Number.isFinite(num(m.rest[i + 1]))) up = num(m.rest[++i]);
    else if (Number.isFinite(v)) len = v;
  }
  len = Math.max(80, Math.min(s.maxLen(), len));
  const o = ctx.origin.offset;
  const cam = ctx.engine.camera;
  let x: number, y: number, z: number, yaw: number;
  if (ctx.game.mode === 'car' && ctx.vehicle.chassis) {
    const st = ctx.vehicle.state;
    x = st.position.x;
    z = st.position.z;
    yaw = Math.atan2(st.forward.x, st.forward.z);
  } else {
    const f = ctx.control.active.focus ?? cam.position;
    x = f.x;
    z = f.z;
    const d = cam.getWorldDirection(new THREE.Vector3());
    yaw = Math.atan2(d.x, d.z);
  }
  y = ground(ctx, x, z);
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  const ctrl: number[] = [];
  const N = 5;
  for (let i = 0; i <= N; i++) {
    const d = 25 + ((len - 25) * i) / N;
    const u = i / N;
    const sm = Math.min(1, u * 1.6);
    ctrl.push(x + o.x + fx * d, y + 0.06 + up * sm * sm * (3 - 2 * sm), z + o.z + fz * d);
  }
  return s.build(ctrl, { elements: m.elements, ending: m.ending, into: m.into, name: 'ahead' });
}

function along(w: string[], ctx: GameContext, s: SkyRoads): string {
  const m = parseMods(w, ctx);
  if (m.err) return m.err;
  let alt = 120;
  const nums: number[] = [];
  for (let i = 0; i < m.rest.length; i++) {
    if (m.rest[i] === 'alt' && Number.isFinite(num(m.rest[i + 1]))) alt = num(m.rest[++i]);
    else if (Number.isFinite(num(m.rest[i]))) nums.push(num(m.rest[i]));
  }
  // triples (ax ay az… as "ax az y") only when the count says so unambiguously
  const triples = nums.length % 3 === 0 && nums.length % 2 !== 0;
  const per = triples ? 3 : 2;
  if (nums.length < per * 2) return 'error: skyroad along <ax> <az> [y] <ax> <az> [y] … (at least 2 points)';
  const o = ctx.origin.offset;
  const ctrl: number[] = [];
  const n = Math.floor(nums.length / per);
  const g0 = ground(ctx, nums[0] - o.x, nums[1] - o.z);
  for (let i = 0; i < n; i++) {
    const ax = nums[i * per], az = nums[i * per + 1];
    const g = ground(ctx, ax - o.x, az - o.z);
    const y = triples ? nums[i * per + 2] : i === 0 ? g0 + 0.06 : Math.max(g + 15, g0 + alt);
    ctrl.push(ax, y, az);
  }
  void SR;
  return s.build(ctrl, { elements: m.elements, ending: m.ending, into: m.into, name: 'along' });
}
