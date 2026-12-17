/**
 * E09 · MOONFALL (T4). Break the moon. Drop it on something. Tab → Chaos → Moonfall (where I look / somewhere ahead,
 * size 1 / 3 / 8 km, time to impact), map → "🌕 Moonfall here", Spawn → Disasters → Moonfall (crosshair / map, U
 * repeats). Codex entry "Moonfall". Video maker: `moonfall …`, `gca.json().features.moonfall`. The runner is
 * Moonfall.ts (path.ts, Fragment.ts, Puffs.ts, Crater.ts, presets.ts = the W07 `moonfall` sky).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { len2 } from '../../core/math';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { MF } from './config';
import './events';
import { MoonfallSystem, type MoonfallStart } from './Moonfall';
import './presets';

const NAME = 'moonfall';

declare module '../../game/features' {
  interface FeatureMap {
    moonfall: MoonfallSystem;
  }
}

let sys: MoonfallSystem | null = null;
/** God-menu choices (session). */
let godSize = 3;
let godEta = 60;

registerFeature({
  name: NAME,
  ids: ['E09'],
  slot: 'fx',
  order: 8,
  create: (ctx: GameContext) => (sys = new MoonfallSystem(ctx)),
});

const _f = new THREE.Vector3();
const _o = new THREE.Vector3();

function ground(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Where the crosshair meets the ground (marching the camera ray up to 60 km), else `aheadKm` along the view. ABSOLUTE. */
function crosshairTarget(ctx: GameContext): { ax: number; az: number; hit: boolean } {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_f);
  _o.copy(cam.position);
  const off = ctx.origin.offset;
  if (_f.y < -0.002) {
    let prev = 0;
    let d = 40;
    for (let i = 0; i < 260 && d < 60000; i++) {
      const x = _o.x + _f.x * d, y = _o.y + _f.y * d, z = _o.z + _f.z * d;
      if (y <= ground(ctx, x, z)) {
        // refine between prev and d
        let lo = prev, hi = d;
        for (let k = 0; k < 8; k++) {
          const m = (lo + hi) / 2;
          const mx = _o.x + _f.x * m, my = _o.y + _f.y * m, mz = _o.z + _f.z * m;
          if (my <= ground(ctx, mx, mz)) hi = m;
          else lo = m;
        }
        return { ax: _o.x + _f.x * hi + off.x, az: _o.z + _f.z * hi + off.z, hit: true };
      }
      prev = d;
      d += Math.max(40, d * 0.035);
    }
  }
  const h = len2(_f.x, _f.z) || 1;
  const k = MF.aheadKm * 1000;
  return { ax: _o.x + (_f.x / h) * k + off.x, az: _o.z + (_f.z / h) * k + off.z, hit: false };
}

/** A point `km` ahead of you along your heading (± spread deg). ABSOLUTE. */
function aheadTarget(ctx: GameContext, km: number, spreadDeg = 0): { ax: number; az: number } {
  const me = playerPose(ctx);
  const off = ctx.origin.offset;
  const a = Math.atan2(me.forward.x, me.forward.z) + ((Math.random() * 2 - 1) * spreadDeg * Math.PI) / 180;
  return { ax: me.position.x + Math.sin(a) * km * 1000 + off.x, az: me.position.z + Math.cos(a) * km * 1000 + off.z };
}

const DOC =
  'moonfall [here | me | crosshair | ahead [KM] | random | at <X> <Z> | <X> <Z>] [SIZE_KM 1|3|8] [ETA_S 20..180] · also `size N`, `eta N` / `in N` · ' +
  'moonfall cancel (before impact: the fragment breaks up into a meteor shower) · moonfall status → {phase, eta, distKm, altKm, sizeKm, impact:{x,z}, crater} · ' +
  'moonfall rim (teleport to the crater rim) — the moon cracks, a SIZE km piece (default 3) breaks off and falls on the target (ABSOLUTE metres; default ' +
  '18 km ahead) in ETA s of game time (default 75): phases crack → approach → entry (plasma, a fire trail, the light swings toward it, tides: ' +
  'gravity ×0.7 within 10 km, wind, panic) → impact (white-out, fireball 1.3×D, 40 km shock ring, ejecta curtain, a minute of rock rain, a crater ' +
  'D in radius 0.2×D deep with a molten core; on the sea: a mega tsunami) → aftermath (impact winter 3 min). One at a time; R does not stop it.';

function parse(ctx: GameContext, w: string[]): MoonfallStart | string {
  const o: MoonfallStart = { ax: NaN, az: NaN };
  const nums: number[] = [];
  let i = 0;
  const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));
  // a leading "<x> <z>" pair (ABSOLUTE)
  if (w.length >= 2 && Number.isFinite(num(w[0])) && Number.isFinite(num(w[1])) && Math.abs(num(w[0])) + Math.abs(num(w[1])) > 30) {
    o.ax = num(w[0]);
    o.az = num(w[1]);
    o.label = `${Math.round(o.ax)} ${Math.round(o.az)}`;
    i = 2;
  }
  for (; i < w.length; i++) {
    const a = w[i];
    if (a === 'here' || a === 'me') {
      const p = playerPose(ctx).position;
      const off = ctx.origin.offset;
      o.ax = p.x + off.x;
      o.az = p.z + off.z;
      o.label = 'you';
    } else if (a === 'crosshair' || a === 'there' || a === 'look') {
      const c = crosshairTarget(ctx);
      o.ax = c.ax;
      o.az = c.az;
      o.label = c.hit ? 'the crosshair' : `${MF.aheadKm} km ahead`;
    } else if (a === 'ahead') {
      const k = num(w[i + 1]);
      const km = Number.isFinite(k) && k > 0 && k < 400 ? (i++, k) : MF.aheadKm;
      const p = aheadTarget(ctx, km);
      o.ax = p.ax;
      o.az = p.az;
      o.label = `${km} km ahead`;
    } else if (a === 'random') {
      const km = 12 + Math.random() * 14;
      const p = aheadTarget(ctx, km, 50);
      o.ax = p.ax;
      o.az = p.az;
      o.label = `${Math.round(km)} km away`;
    } else if (a === 'at') {
      const x = num(w[i + 1]), z = num(w[i + 2]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: at <X> <Z> (ABSOLUTE metres)';
      o.ax = x;
      o.az = z;
      o.label = `${Math.round(x)} ${Math.round(z)}`;
      i += 2;
    } else if (a === 'size') {
      o.sizeKm = num(w[++i]);
    } else if (a === 'eta' || a === 'in') {
      o.eta = num(w[++i]);
    } else if (/^\d+(\.\d+)?(km)?$/.test(a)) nums.push(parseFloat(a));
    else if (/^\d+(\.\d+)?s$/.test(a)) o.eta = parseFloat(a);
    else if (a === 'km') continue;
    else return `error: unknown word "${a}" · ${DOC.split(' — ')[0]}`;
  }
  // bare numbers after the target: size (km) then eta (s)
  if (nums.length) {
    if (o.sizeKm === undefined) o.sizeKm = nums.shift();
    if (nums.length && o.eta === undefined) o.eta = nums.shift();
  }
  if (o.sizeKm !== undefined && !(o.sizeKm >= 0.5 && o.sizeKm <= 10)) return 'error: size 0.5–10 km (1 | 3 | 8)';
  if (o.eta !== undefined && !(o.eta >= MF.etaMin && o.eta <= MF.etaMax)) return `error: eta ${MF.etaMin}–${MF.etaMax} s`;
  if (!Number.isFinite(o.ax)) {
    const p = aheadTarget(ctx, MF.aheadKm);
    o.ax = p.ax;
    o.az = p.az;
    o.label = `${MF.aheadKm} km ahead`;
  }
  o.source = 'command';
  return o;
}

registerAgentCommand(
  NAME,
  (w, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: moonfall feature not loaded';
    const verb = w[0] ?? '';
    switch (verb) {
      case 'cancel':
      case 'stop':
      case 'abort':
        return S.cancel();
      case 'status':
        return JSON.stringify(S.status(true));
      case 'rim':
      case 'respawn':
        return S.respawnRim();
      case 'help':
      case '?':
        return DOC;
      default: {
        const o = parse(ctx, w);
        if (typeof o === 'string') return o;
        return S.start(o);
      }
    }
  },
  DOC,
  { feature: NAME },
);

registerAgentState(NAME, () => (sys ? sys.status(false) : null));

const say = (ctx: GameContext, r: string) => {
  if (r.startsWith('error')) ctx.events.emit('toast', { text: `⚠ ${r.slice(7)}`, ms: 2200 });
};

// ── God menu: Chaos → Moonfall ──
registerGodItem({
  id: 'moonfall.crosshair',
  tab: 'chaos',
  section: 'Moonfall',
  label: '🌕 MOONFALL where I look',
  icon: '🌕',
  feature: NAME,
  kind: 'button',
  hold: 1,
  onPress: () => {
    const S = sys;
    if (!S) return;
    const c = crosshairTarget(S.ctx);
    say(S.ctx, S.start({ ax: c.ax, az: c.az, sizeKm: godSize, eta: godEta, label: c.hit ? 'the crosshair' : `${MF.aheadKm} km ahead`, source: 'god' }));
  },
  command: 'moonfall crosshair 3 60',
});
registerGodItem({
  id: 'moonfall.random',
  tab: 'chaos',
  section: 'Moonfall',
  label: 'Moonfall somewhere ahead (12–26 km)',
  icon: '🎲',
  feature: NAME,
  kind: 'button',
  hold: 1,
  onPress: () => {
    const S = sys;
    if (!S) return;
    const km = 12 + Math.random() * 14;
    const p = aheadTarget(S.ctx, km, 50);
    say(S.ctx, S.start({ ax: p.ax, az: p.az, sizeKm: godSize, eta: godEta, label: `${Math.round(km)} km away`, source: 'god' }));
  },
  command: 'moonfall random 3 60',
});
registerGodItem({
  id: 'moonfall.size',
  tab: 'chaos',
  section: 'Moonfall',
  label: 'Fragment size',
  icon: '🪨',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: '1', label: '1 km' },
    { value: '3', label: '3 km' },
    { value: '8', label: '8 km (!)' },
  ],
  get: () => String(godSize),
  set: (v) => {
    const n = Number(v);
    if (n >= 0.5 && n <= 10) godSize = n;
  },
});
registerGodItem({
  id: 'moonfall.eta',
  tab: 'chaos',
  section: 'Moonfall',
  label: 'Time to impact (s)',
  icon: '⏳',
  feature: NAME,
  kind: 'slider',
  min: 30,
  max: 120,
  step: 5,
  get: () => godEta,
  set: (v) => {
    const n = Number(v);
    if (Number.isFinite(n)) godEta = Math.max(30, Math.min(120, n));
  },
});
registerGodItem({
  id: 'moonfall.cancel',
  tab: 'chaos',
  section: 'Moonfall',
  label: 'Cancel moonfall (it breaks up)',
  icon: '🌘',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (S) say(S.ctx, S.cancel());
  },
  command: 'moonfall cancel',
});
registerGodItem({
  id: 'moonfall.rim',
  tab: 'chaos',
  section: 'Moonfall',
  label: 'Go to the crater rim',
  icon: '🕳️',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (S) say(S.ctx, S.respawnRim());
  },
  command: 'moonfall rim',
});

registerMapAction({
  id: 'moonfall.here',
  label: () => '🌕 Moonfall here',
  icon: '🌕',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 62,
  tone: 'danger',
  aliases: ['moonfall'],
  run: (t) => {
    const S = sys;
    if (!S) return 'error: moonfall feature not loaded';
    return S.start({ ax: t.ax, az: t.az, sizeKm: godSize, eta: godEta, label: t.name || 'the map point', source: 'map' });
  },
});

// ── Spawn → Disasters → Moonfall (crosshair / map point; U repeats) ──
registerSpawnable({
  id: 'moonfall',
  name: 'Moonfall (a 3 km piece of the moon)',
  icon: '🌕',
  group: 'Disasters',
  feature: NAME,
  cost: { bodies: 0, draws: 4 },
  footprint: 6000,
  spawn(at, ctx) {
    const S = sys;
    if (!S) return null;
    const off = ctx.origin.offset;
    const r = S.start({ ax: at.position.x + off.x, az: at.position.z + off.z, sizeKm: godSize, eta: godEta, label: 'the marked spot', source: 'spawn' });
    say(ctx, r);
    if (r.startsWith('error')) return null;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return S.flying;
      },
      get position() {
        return S.flying ? pos.set(S.ax - ctx.origin.offset.x, 0, S.az - ctx.origin.offset.z) : null;
      },
      despawn() {
        if (S.flying) S.cancel();
      },
    };
  },
});

registerCodex({
  id: 'E09',
  title: 'Moonfall',
  pitch: 'Break the moon. Drop it on something. The moon cracks, a 3 km piece breaks off and grows until it fills the sky, the light of the world swings toward it, the tides go wrong, then a white-out, a fireball kilometres wide, a 40 km shock ring and a crater with a molten heart.',
  category: 'Disasters',
  feature: NAME,
  controls: {
    pc: 'Tab → Chaos → Moonfall: hold "MOONFALL where I look" (or "somewhere ahead"); pick the fragment size (1 / 3 / 8 km) and the time to impact (30–120 s) first. N map → right-click a point → 🌕 Moonfall here. Tab → Spawn → Disasters → Moonfall, U repeats. Tab → Chaos → Cancel moonfall before it hits (it breaks up into a meteor shower). O = director cam, K = slow-mo.',
    pad: 'GOD → Chaos → Moonfall (hold A on "where I look": the crosshair). MAP → pick a point → Moonfall here. GOD → Chaos → Cancel moonfall. DIRECTOR = director cam.',
    phone: '☰ GOD → Chaos → press and hold 🌕 MOONFALL where I look, or MAP → tap a point → 🌕 Moonfall here. ☰ → Chaos → Cancel moonfall. 🎬 chip = director cam. Caught in it? Tap RESPAWN AT THE CRATER RIM.',
  },
  tryIt: 'teleport downtown; become foot; wait 2; director on; moonfall ahead 18 3 45',
});
