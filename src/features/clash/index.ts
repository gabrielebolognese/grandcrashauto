/**
 * T8-N12 · Clash: two armies of 4 000 a side charge across a field (arrows, flaming catapults, the human catapult,
 * siege towers), and you are the third side; wreck enough of them and the truce makes both armies charge YOU.
 * Feature 'clash' (slot postVehicle) = ctx.features.clash. Spawn ▸ People ▸ Clash, God ▸ World ▸ Clash, the ⚔ chip,
 * the `clash` command, `teleport clash front`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider,
  type PlaceDef, type SpawnHandle,
} from '../../game/registry';
import { CLASH } from './config';
import { ClashSystem, type ClashStats } from './ClashSystem';
import { THEMES, type ClashTheme } from './Render';
import { BS, SIDE_NAMES, UNIT } from './Army';

const NAME = 'clash';

/** Public API (ctx.features.clash). Positions LOCAL. */
export interface ClashApi {
  start(o: { x: number; z: number; dirX: number; dirZ: number; n?: number; theme?: ClashTheme; dusk?: boolean; cam?: boolean }): string;
  charge(): string;
  volley(): string;
  catapults(human?: boolean): string;
  /** 'iron' | 'ember' | 'none'. */
  side(s: 'iron' | 'ember' | 'none'): string;
  truce(): string;
  end(): string;
  stats(): ClashStats;
  readonly alive: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    clash: ClashApi;
  }
}

let sys: ClashSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N12'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => {
    const s = (sys = new ClashSystem(ctx));
    ctx.features.clash = {
      start: (o) => s.start(o),
      charge: () => s.charge(),
      volley: () => s.volley(),
      catapults: (h) => s.catapults(!!h),
      side: (w) => s.side(w === 'iron' ? 0 : w === 'ember' ? 1 : -1),
      truce: () => s.truce(),
      end: () => s.end(),
      stats: () => s.stats(),
      get alive() {
        return s.alive;
      },
    };
    return s;
  },
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();

/** The crosshair point (LOCAL) + the flat view direction. */
function crosshair(ctx: GameContext): { x: number; z: number; dx: number; dz: number } {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  _o.copy(cam.position);
  const h = ctx.control.handoff();
  let dx = _d.x, dz = _d.z;
  const l = Math.sqrt(dx * dx + dz * dz);
  if (l < 1e-3) {
    dx = Math.sin(h.yaw);
    dz = Math.cos(h.yaw);
  } else {
    dx /= l;
    dz /= l;
  }
  let x = h.position.x + dx * 160, z = h.position.z + dz * 160;
  const hit = ctx.physics.raycast(_o, _d, 700);
  if (hit && hit.toi > 30) {
    x = _o.x + _d.x * hit.toi;
    z = _o.z + _d.z * hit.toi;
  }
  // the lines run along your view: keep their near end ~70 m ahead of you
  const ahead = (x - h.position.x) * dx + (z - h.position.z) * dz;
  const want = 240;
  if (ahead < want) {
    x += dx * (want - ahead);
    z += dz * (want - ahead);
  }
  return { x, z, dx, dz };
}

function sizeOf(ctx: GameContext, n?: number): number {
  return n ?? (ctx.quality.isMobile ? CLASH.perSidePhone : CLASH.perSide);
}

function startHere(ctx: GameContext, n?: number, theme?: ClashTheme, dusk?: boolean): string {
  const s = sys;
  if (!s) return 'error: the clash feature is off';
  const c = crosshair(ctx);
  ctx.events.emit('perf.prewarm', { key: 'clash' });
  return s.start({ x: c.x, z: c.z, dirX: c.dx, dirZ: c.dz, n: sizeOf(ctx, n), theme, dusk });
}

function toast(ctx: GameContext, r: string): void {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `⚔ ${r.replace(/^clash: /, '')}`, ms: 2800 });
}

function ctxOf(s: ClashSystem): GameContext {
  return s.ctx;
}

// ─────────────────────────────── spawn ───────────────────────────────
function handle(s: ClashSystem): SpawnHandle {
  return {
    get alive() {
      return s.alive;
    },
    get position() {
      return s.front(new THREE.Vector3());
    },
    despawn: () => void s.end(),
  };
}
const SPAWNS: { id: string; name: string; n?: number; theme?: ClashTheme; dusk?: boolean }[] = [
  { id: 'clash.battle', name: 'Clash (4 000 a side)' },
  { id: 'clash.small', name: 'Clash (1 000 a side)', n: 1000 },
  { id: 'clash.huge', name: 'Clash (8 000 a side)', n: 8000 },
  { id: 'clash.dusk', name: 'Clash at dusk (fire arrows)', dusk: true },
  { id: 'clash.robots', name: 'Clash: robots (cannons)', theme: 'robots' },
  { id: 'clash.toys', name: 'Clash: toy soldiers (cork boulders)', theme: 'toys' },
  { id: 'clash.bones', name: 'Clash: skeletons', theme: 'bones' },
  { id: 'clash.snow', name: 'Clash: snowmen (snowballs)', theme: 'snow' },
];
for (const sp of SPAWNS) {
  registerSpawnable({
    id: sp.id, name: sp.name, icon: '⚔', group: 'People', feature: NAME, cost: { draws: 11, bodies: 12 }, footprint: 450,
    spawn(at, ctx) {
      const s = sys;
      if (!s) return null;
      const h = ctx.control.handoff();
      let dx = at.position.x - h.position.x, dz = at.position.z - h.position.z;
      const l = Math.sqrt(dx * dx + dz * dz);
      if (l < 5) {
        dx = Math.sin(at.yaw);
        dz = Math.cos(at.yaw);
      } else {
        dx /= l;
        dz /= l;
      }
      // the field centre far enough ahead that the lines start in front of you
      const ahead = Math.max(l, 240);
      const r = s.start({ x: h.position.x + dx * ahead, z: h.position.z + dz * ahead, dirX: dx, dirZ: dz, n: sizeOf(ctx, sp.n), theme: sp.theme, dusk: sp.dusk });
      toast(ctx, r);
      if (r.startsWith('error')) return null;
      return handle(s);
    },
  });
}

// ─────────────────────────────── god menu (World ▸ Clash) ───────────────────────────────
const SECTION = 'Clash';
const god = (id: string, label: string, icon: string, command: string, fn: (s: ClashSystem) => string) =>
  registerGodItem({
    id: `clash.${id}`, tab: 'world', section: SECTION, label, icon, feature: NAME, kind: 'button', command,
    onPress: () => {
      const s = sys;
      if (s) toast(ctxOf(s), fn(s));
    },
  });
god('spawn', 'Clash here (4 000 a side)', '⚔', 'clash 4000', (s) => startHere(ctxOf(s)));
god('spawnDusk', 'Clash at dusk', '🌇', 'clash 4000 dusk', (s) => startHere(ctxOf(s), undefined, undefined, true));
god('charge', 'Charge now', '📯', 'clash charge', (s) => s.charge());
god('volley', 'Volley', '🏹', 'clash volley', (s) => s.volley());
god('catapults', 'Catapults', '☄', 'clash catapult', (s) => s.catapults(false));
god('human', 'Human catapult', '🤸', 'clash catapult human', (s) => s.catapults(true));
god('truce', 'Truce (they all charge you)', '🏳', 'clash truce', (s) => s.truce());
god('end', 'End the battle', '🧹', 'clash end', (s) => s.end());
registerGodItem({
  id: 'clash.side', tab: 'world', section: SECTION, label: 'Join a side', icon: '🛡', feature: NAME, kind: 'choice', command: 'clash side iron',
  options: [
    { value: 'none', label: 'Third side' },
    { value: 'iron', label: 'Iron (blue)' },
    { value: 'ember', label: 'Ember (red)' },
  ],
  get: () => (sys && sys.playerSide >= 0 ? SIDE_NAMES[sys.playerSide] : 'none'),
  set: (v) => {
    const s = sys;
    if (s) toast(ctxOf(s), s.side(v === 'iron' ? 0 : v === 'ember' ? 1 : -1));
  },
});
registerGodItem({
  id: 'clash.theme', tab: 'world', section: SECTION, label: 'Next battle theme', icon: '🎭', feature: NAME, kind: 'choice', command: 'clash 4000 robots',
  options: THEMES.map((t) => ({ value: t, label: t })),
  get: () => nextTheme,
  set: (v) => {
    nextTheme = (THEMES as readonly string[]).includes(String(v)) ? (v as ClashTheme) : 'legion';
  },
});
let nextTheme: ClashTheme = 'legion';
god('spawnTheme', 'Clash here (theme above)', '🎭', 'clash 4000 <theme>', (s) => startHere(ctxOf(s), undefined, nextTheme));

// ─────────────────────────────── places (teleport clash front / iron / ember / hill) ───────────────────────────────
registerPlace((ctx) => {
  const s = sys;
  if (!s || !s.alive || !s.A) return [];
  const F = s.F, A = s.A;
  const o = ctx.origin.offset;
  const out: PlaceDef[] = [];
  const heading = (dx: number, dz: number) => (Math.atan2(dx, -dz) * 180) / Math.PI;
  const f = s.front(_o) ?? _o.set(F.cx, 0, F.cz);
  const fu = F.uOf(f.x, f.z);
  // the front: at the end of the line, facing along it (W drives you down the whole front)
  const v0 = A.lineHalf + 70;
  const px = -F.az, pz = F.ax;
  out.push({ id: 'clash.front', name: 'Clash front', icon: '⚔', category: 'site', feature: NAME, ax: F.wx(fu, v0) + o.x, az: F.wz(fu, v0) + o.z, arrive: { heading: heading(-px, -pz) }, blurb: 'The end of the front line: drive along it' });
  for (let sd = 0; sd < 2; sd++) {
    const u = A.rearU[sd] + (sd === 0 ? -30 : 30);
    const fx = sd === 0 ? F.ax : -F.ax, fz = sd === 0 ? F.az : -F.az;
    out.push({ id: `clash.${SIDE_NAMES[sd]}`, name: `Clash ${SIDE_NAMES[sd]} lines`, icon: '🛡', category: 'site', feature: NAME, ax: F.wx(u, 0) + o.x, az: F.wz(u, 0) + o.z, arrive: { heading: heading(fx, fz) }, blurb: `Behind the ${SIDE_NAMES[sd]} archers` });
  }
  const hv = -(A.lineHalf + 95);
  out.push({ id: 'clash.hill', name: 'Clash hill', icon: '👀', category: 'site', feature: NAME, ax: F.wx(0, hv) + o.x, az: F.wz(0, hv) + o.z, arrive: { heading: heading(px, pz) }, blurb: 'The spectators\' hill' });
  out.push({ id: 'clash.sky', name: 'Clash sky', icon: '🦅', category: 'site', feature: NAME, ax: F.wx(-700, 0) + o.x, az: F.wz(-700, 0) + o.z, arrive: { agl: 120, speed: 120, heading: heading(F.ax, F.az) }, blurb: 'A low pass over the battle' });
  return out;
});
registerTargetProvider((words, ctx) => {
  const s = sys;
  if (!s || !s.alive || words[0] !== 'clash') return null;
  const o = ctx.origin.offset;
  const p = s.front(_o);
  if (!p) return null;
  return { x: p.x + o.x, z: p.z + o.z, name: 'the clash front' };
}, NAME);

// ─────────────────────────────── codex ───────────────────────────────
registerCodex({
  id: 'T8-N12', title: 'Clash', category: 'People', feature: NAME,
  pitch: 'Two armies charge. You are the third side.',
  controls: {
    pc: 'Tab ▸ Spawn ▸ People ▸ Clash (at the crosshair, the armies side-on to your view; 1 000 / 4 000 / 8 000 a side, dusk, robots, toys, bones, snow) · Tab ▸ World ▸ Clash: Charge now, Volley, Catapults, Human catapult, Join a side, Truce, End · fight with whatever you are (car, truck, jet, hero, weapons) · the ⚔ chip: click = the front-line camera, hold = charge now',
    pad: 'GOD ▸ Spawn ▸ People ▸ Clash · GOD ▸ World ▸ Clash for Charge / Volley / Truce / Join',
    phone: '☰ GOD ▸ Spawn ▸ People ▸ Clash · the ⚔ CLASH chip shows both armies (tap = director cam on the front, hold = charge)',
  },
  tryIt: 'clash 4000 dusk nocam; clash charge; become trucks.dump; teleport clash front; wait 9; gas 15',
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'clash [n] [legion|robots|toys|bones|snow] [here|at <place>] [dusk] [nocam] · clash charge · clash volley · clash catapult [human] · clash side iron|ember|none · ' +
  'clash truce · clash rout iron|ember · clash wreck [catapult|tower] · clash cam · clash end · clash stats · T8-N12 Clash: two armies of n a side (default 4 000, phones 1 000, up to 8 000) ' +
  'deploy 600 m apart across the flattest field near the crosshair (or the place), side-on to your view: shield blocks, spear lines, three archer lines, cavalry wedges on the wings, ' +
  'four catapults (one throws soldiers) and a rolling siege tower per side, banners, spectators on a hill. They bang their shields to the war drums, the horn, a banner falls, they CHARGE ' +
  '(auto after 11 s, or clash charge), meet in a line of impact (slow motion), fight in pairs, fall, rout by morale; arrow volleys every 8 s (fire arrows at dusk), flaming boulders. ' +
  'You are the third side: anything you drive / fly / are flings them, their arrows stick in your car (hedgehog), blocks within 120 m charge you. Scatter 600 (or wreck 2 siege engines, or clash truce): ' +
  'both armies turn, form one crescent round you and charge; get out the far side (or drop 300 more) = the champion ending (they cheer you). side = join Iron / Ember (your side cheers your kills and skips the truce). ' +
  'teleport clash front | iron | ember | hill | sky.';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the clash feature is off';
    const a = args.map((x) => x.toLowerCase());
    const w = a[0] ?? '';
    if (w === 'stats' || w === 'state' || w === 'status') return `clash: ${JSON.stringify(s.stats())}`;
    if (w === 'end' || w === 'off' || w === 'clear') return s.end();
    if (w === 'charge' || w === 'go') return s.charge();
    if (w === 'volley' || w === 'arrows') return s.volley();
    if (w === 'catapult' || w === 'catapults') return s.catapults(a[1] === 'human' || a[1] === 'humans');
    if (w === 'truce') return s.truce();
    if (w === 'cam' || w === 'camera') {
      if (!s.alive) return 'error: no battle';
      s.startCam(s.phase === 'standoff' ? 'standoff' : 'front');
      return 'clash: the battle camera (C takes it back)';
    }
    if (w === 'side' || w === 'join') {
      const v = a[1] ?? 'none';
      return s.side(v === 'iron' || v === 'blue' ? 0 : v === 'ember' || v === 'red' ? 1 : -1);
    }
    if (w === 'rout') {
      const v = a[1] ?? 'ember';
      return s.rout(v === 'iron' || v === 'blue' ? 0 : 1);
    }
    if (w === 'wreck') {
      if (!s.alive) return 'error: no battle';
      const kind = a[1] === 'tower' ? 'tower' : a[1] === 'catapult' ? 'catapult' : undefined;
      const h = ctx.control.handoff();
      return s.siege.wreckNearest(h.position.x, h.position.z, kind) ? `clash: the nearest ${kind ?? 'siege engine'} is wrecked` : 'error: nothing left to wreck';
    }
    // clash [n] [theme] [here|at <place>] [dusk] [nocam]
    let n: number | undefined;
    let theme: ClashTheme | undefined;
    let dusk = false, cam: boolean | undefined;
    let rest: string[] = [];
    for (let k = 0; k < a.length; k++) {
      const x = a[k];
      const num = Number(x.replace(/k$/, '')) * (x.endsWith('k') ? 1000 : 1);
      if (Number.isFinite(num) && x !== '') n = num;
      else if ((THEMES as readonly string[]).includes(x)) theme = x as ClashTheme;
      else if (x === 'robot') theme = 'robots';
      else if (x === 'toy') theme = 'toys';
      else if (x === 'skeletons' || x === 'skeleton') theme = 'bones';
      else if (x === 'snowmen' || x === 'snowman') theme = 'snow';
      else if (x === 'dusk' || x === 'night') dusk = true;
      else if (x === 'nocam') cam = false;
      else if (x === 'cam') cam = true;
      else if (x === 'here') rest = [];
      else if (x === 'at') {
        rest = a.slice(k + 1).filter((y) => y !== 'dusk' && y !== 'nocam' && !(THEMES as readonly string[]).includes(y));
        break;
      }
    }
    let x: number, z: number, dx: number, dz: number;
    if (rest.length) {
      const t = ctx.commands.findTarget(rest);
      if (!t) return `error: no place "${rest.join(' ')}"`;
      const h = ctx.control.handoff();
      x = t.x - ctx.origin.offset.x;
      z = t.z - ctx.origin.offset.z;
      dx = x - h.position.x;
      dz = z - h.position.z;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= l;
      dz /= l;
    } else {
      const c = crosshair(ctx);
      x = c.x;
      z = c.z;
      dx = c.dx;
      dz = c.dz;
    }
    ctx.events.emit('perf.prewarm', { key: 'clash' });
    return s.start({ x, z, dirX: dx, dirZ: dz, n: sizeOf(ctx, n), theme, dusk, cam });
  },
  DOC,
  { feature: NAME, aliases: ['battle', 'armies'] },
);

registerAgentState(NAME, () => {
  const s = sys;
  if (!s || !s.alive) return { on: false };
  const st = s.stats();
  const A = s.A!;
  let fighting = 0;
  for (const b of A.blocks) if (b.state === BS.fight && b.unit !== UNIT.archer) fighting++;
  return { ...st, fightingBlocks: fighting };
});
