/**
 * T2-N18 · War table: rise into the sky, the world becomes a table. Box-select every car, truck, bus, tank, sky plane
 * and ship in view, right-click a tower: they all turn, drive (along the roads), fly or sail into it. Sync makes the
 * whole selection arrive at the same second (countdown, ground anticipation shot, slow-mo on contact). Double-click a
 * unit and you ARE it, in the middle of the charge. Files: Table.ts (system, input, picking, moments), Units.ts
 * (gather), Orders.ts (movers, routes, sync), Overlay.ts (rings / lines / markers: 3 draws), View.ts + wartable.css
 * (DOM), Sound.ts, config.ts; the camera is src/camera/TacticalRig.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { ORDER_KINDS, type OrderKind } from './Orders';
import { Table, type WarTableApi } from './Table';

const NAME = 'wartable';

declare module '../../game/features' {
  interface FeatureMap {
    wartable: WarTableApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N18: the war table went up / down. */
    'wartable.changed': { active: boolean };
    /** T2-N18: an order was given (ABSOLUTE target). */
    'wartable.order': { kind: string; ax: number; az: number; units: number; sync: boolean };
  }
}

let sys: Table | null = null;
let lastCtx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N18'],
  slot: 'postCamera',
  order: 30,
  create: (ctx: GameContext) => {
    sys = new Table(ctx);
    lastCtx = ctx;
    ctx.features.wartable = sys;
    return sys;
  },
});

// ─────────────────────────────── god menu: World → War table ───────────────────────────────
const SEC = 'War table';
/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: (s: Table) => string, ctx?: GameContext): void {
  const s = sys;
  if (!s) return;
  window.setTimeout(() => {
    const r = fn(s);
    if (r) ctxToast(r, ctx);
  }, 80);
}
function ctxToast(r: string, ctx?: GameContext): void {
  (ctx ?? lastCtx)?.events.emit('toast', { text: r.replace(/^error: /, '⚔ '), ms: 2400 });
}

registerGodItem({ id: 'wartable.open', tab: 'world', section: SEC, label: 'War table (End)', icon: '⚔️', feature: NAME, kind: 'button', onPress: () => soon((s) => s.toggle()), command: 'wartable on' });
registerGodItem({
  id: 'wartable.charge', tab: 'world', section: SEC, label: 'Everything here → ahead', icon: '🎯', feature: NAME, kind: 'button',
  onPress: () => soon((s) => {
    if (!s.active) s.enter();
    s.sync = true;
    const r = s.select(['all']);
    return r.startsWith('⚔ nothing') ? r : s.order('converge', ['ahead', '250']);
  }),
  command: 'wartable on; wartable select all; wartable sync on; wartable order converge ahead 250',
});
registerGodItem({
  id: 'wartable.sync', tab: 'world', section: SEC, label: 'Synchronised arrival', icon: '⏱', feature: NAME, kind: 'toggle',
  get: () => !!sys?.sync,
  set: (v) => {
    if (sys) sys.sync = !!v;
  },
  command: 'wartable sync on',
});

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N18',
  title: 'War table',
  pitch: 'Every car, ship and plane in the world, at your command. Make them all arrive at once.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'End = war table on / off · WASD / screen edges pan, wheel zoom (200 m – 6 km), Q/E or middle-drag rotate · left-drag = box select (Shift adds, Ctrl removes), click = select, double-click = BECOME it · right-click = order (a unit / building = attack, ground = move) · 1 Attack · 2 Converge · 3 Scatter · 4 Formation · 5 Kamikaze · 6 Halt · Y = Sync (all arrive together) · Space = ground shot · Ctrl+7/8/9 save a group, 7/8/9 recall, Tab cycles · C = centre on the selection',
    pad: 'View + B = on / off · left stick pan, right stick rotate / tilt, triggers zoom · A = select under the ring (hold A + left stick = box, double A = become) · X = order at the ring (hold X: D← converge, D→ scatter, D↑ kamikaze, D↓ halt, RB formation) · Y = Sync · B = deselect · LB / RB = groups',
    phone: '☰ GOD → World → War table (or the map: ⚔ War table here) · drag = pan, pinch = zoom, twist = rotate · long-press-drag = box select · tap a unit = select, double-tap = become · tap the ground = mark it, then the order bar: ⚔ 🎯 🔀 ▦ 💥 ✋, ⏱ Sync · the ⚔ chip = deselect',
  },
  actions: ['wartable.toggle'],
  tryIt: 'teleport city; spawn car x20 ahead 300; wait 1; wartable on; wartable select all; wartable sync on; wartable order converge ahead 200',
  caption: { pc: 'End, drag a box, right-click a tower', pad: 'View + B, hold A + stick, X', phone: '☰ → World → War table' },
  icon: '⚔️',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// ─────────────────────────────── map: ⚔ War table here / Send selection here ───────────────────────────────
registerMapAction({
  id: 'wartable.here',
  label: '⚔ War table here',
  icon: '⚔️',
  targets: ['ground', 'place', 'vehicle', 'plane', 'ship'],
  feature: NAME,
  order: 60,
  toast: 'all',
  aliases: ['wartable', 'table'],
  doc: 'open the war table over this point',
  run: (t: MapTarget) => {
    const s = sys;
    if (!s) return 'error: the war table is off';
    if (s.active) s.leave();
    return s.enter(t.ax, t.az);
  },
});
registerMapAction({
  id: 'wartable.send',
  label: (_t, ctx) => {
    const n = (ctx.features.wartable?.json().selected as number | undefined) ?? 0;
    return n > 0 ? `⚔ Send ${n} here` : null;
  },
  icon: '⚔️',
  targets: ['ground', 'place', 'plane', 'ship', 'vehicle'],
  feature: NAME,
  order: 61,
  toast: 'all',
  aliases: ['send', 'charge'],
  doc: 'the war table selection converges here (synchronised if Sync is on)',
  run: (t: MapTarget) => {
    const s = sys;
    if (!s) return 'error: the war table is off';
    return s.order('converge', ['at', String(Math.round(t.ax)), String(Math.round(t.az))]);
  },
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'wartable on|off|toggle [at <ax> <az>] · wartable select all|cars|trucks|buses|tanks|planes|ships|traffic|spawned|none [near <ax> <az>|near ahead N|near <place>] [r R] · ' +
  'wartable order attack|converge|scatter|formation|kamikaze|halt [<place words>|at <ax> <az>|ahead N|me|cursor] · wartable sync on|off · ' +
  'wartable become [nearest|<id>] · wartable cam high|low|<height>|go|selection · wartable release (every order back to its owner) · wartable units · wartable status';

registerAgentCommand('wartable', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['wt', 'rts'] });

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  lastCtx = ctx;
  if (!s) return 'error: the war table is off';
  const verb = w[0] ?? 'status';
  const rest = w.slice(1);
  switch (verb) {
    case 'on':
    case 'open':
    case 'up': {
      if (rest[0] === 'at' && Number.isFinite(Number(rest[1])) && Number.isFinite(Number(rest[2]))) {
        if (s.active) s.leave();
        return s.enter(Number(rest[1]), Number(rest[2]));
      }
      return s.enter();
    }
    case 'off':
    case 'close':
    case 'down':
      return s.leave();
    case 'toggle':
      return s.toggle();
    case 'select':
    case 'sel':
      return s.select(rest);
    case 'order':
    case 'go': {
      const k = (rest[0] ?? '') as OrderKind;
      if (!ORDER_KINDS.includes(k)) return `error: wartable order ${ORDER_KINDS.join('|')} [target]`;
      return s.order(k, rest.slice(1));
    }
    case 'sync': {
      const v = rest[0];
      s.sync = v === 'off' || v === '0' || v === 'false' ? false : v === 'toggle' ? !s.sync : true;
      return `sync ${s.sync ? 'ON: the next order arrives all at once' : 'off'}`;
    }
    case 'become':
      void s.become(rest).then((r) => ctxToast(r, ctx));
      return 'becoming…';
    case 'cam':
    case 'camera':
      return s.cam(rest);
    case 'release':
    case 'free':
      return s.release();
    case 'units':
      return JSON.stringify(s.units().slice(0, 60));
    case 'status':
    case 'json':
      return JSON.stringify(s.json());
    default:
      if (ORDER_KINDS.includes(verb as OrderKind)) return s.order(verb as OrderKind, rest);
      return `error: ${DOC}`;
  }
}
