import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { newWaterInfo } from '../../terrain/gen/water';
import { registerChaosEvent } from '../chaos/registry';
import { TC } from './config';
import { TsunamiSystem } from './Tsunami';

/**
 * E04 · Tsunami (T4). Hit the sea hard enough and the sea comes back for the city: a dome over the impact, a ring
 * running out low and fast, the sea pulling back off the beach, a wall standing up near the shore with a curling lip,
 * the surge rolling through the streets carrying cars, people and boats, then the backwash dragging it all to sea.
 * Sources: big blasts / giant meteors / heavy plane impacts on deep water, Tab → Chaos → Tsunami, Spawn → Tsunami,
 * chaos, E01 flank slides, E08 apocalypse. API: ctx.features.tsunami.spawn({ x, z, A0 }) (LOCAL).
 */

let sys: TsunamiSystem | null = null;

registerFeature({
  name: 'tsunami',
  ids: ['E04'],
  slot: 'fx',
  order: 4,
  create(ctx: GameContext) {
    sys = new TsunamiSystem(ctx);
    return sys;
  },
});

const WI = newWaterInfo();
/** Depth (m) of sea / lake (no rivers) at an ABSOLUTE point. */
function seaDepth(ctx: GameContext, ax: number, az: number): number {
  const off = ctx.origin.offset;
  try {
    const I = ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, WI);
    if (!I || I.kind === 'none' || I.kind === 'river') return 0;
    return Math.max(0, I.depth);
  } catch {
    return 0;
  }
}

const _dir = new THREE.Vector3();

/** The deepest sea point on rings around (ax, az): 6 km first, then 4.5, 8, 3, 11, 15 km. ABSOLUTE or null. */
function nearestSea(ctx: GameContext, ax: number, az: number, minDepth = 30, rings = [6000, 4500, 8000, 3000, 11000, 15000]): { ax: number; az: number } | null {
  ctx.engine.camera.getWorldDirection(_dir);
  const a0 = Math.atan2(_dir.z, _dir.x);
  for (const d of rings) {
    let best = -1, bx = 0, bz = 0;
    for (let k = 0; k < 32; k++) {
      const a = a0 + (k / 32) * Math.PI * 2;
      const x = ax + Math.cos(a) * d, z = az + Math.sin(a) * d;
      const dep = seaDepth(ctx, x, z);
      if (dep >= minDepth && dep > best) {
        best = dep;
        bx = x;
        bz = z;
      }
    }
    if (best > 0) return { ax: bx, az: bz };
  }
  return null;
}

/** Open water ahead of the camera (horizontal march 0.5–15 km), ABSOLUTE or null. */
function seaAhead(ctx: GameContext, minDepth = 20): { ax: number; az: number } | null {
  const off = ctx.origin.offset;
  const c = ctx.engine.camera.position;
  ctx.engine.camera.getWorldDirection(_dir);
  _dir.y = 0;
  if (_dir.lengthSq() < 1e-6) _dir.set(0, 0, -1);
  _dir.normalize();
  for (let d = 500; d <= 15000; d += 500) {
    const x = c.x + off.x + _dir.x * d, z = c.z + off.z + _dir.z * d;
    if (seaDepth(ctx, x, z) >= minDepth) return { ax: x, az: z };
  }
  return null;
}

/** Where the crosshair meets the water (sea level ray), else open water ahead. ABSOLUTE or null. */
function seaCrosshair(ctx: GameContext): { ax: number; az: number } | null {
  const off = ctx.origin.offset;
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_dir);
  const level = ctx.env.activeWater?.level ?? 0;
  if (_dir.y < -0.005) {
    const t = (cam.position.y - level) / -_dir.y;
    if (t > 0 && t < 25000) {
      const x = cam.position.x + _dir.x * t + off.x, z = cam.position.z + _dir.z * t + off.z;
      if (seaDepth(ctx, x, z) >= 3) return { ax: x, az: z };
    }
  }
  return seaAhead(ctx, 10);
}

/** Water near an ABSOLUTE point (the point itself, else the closest ring point ≤ 3 km). */
function seaNear(ctx: GameContext, ax: number, az: number): { ax: number; az: number } | null {
  if (seaDepth(ctx, ax, az) >= 3) return { ax, az };
  return nearestSea(ctx, ax, az, 15, [500, 1000, 2000, 3000]);
}

function sizeOf(words: string[]): number | null {
  for (const w of words) {
    if (TC.sizes[w] !== undefined) return TC.sizes[w];
  }
  return null;
}

const DOC =
  'tsunami <here|crosshair|ahead|nearest-sea|<x> <z>> [small|big|mega|<A0 m>] · start a tsunami at a point on the sea / a lake ' +
  '(x z ABSOLUTE; nearest-sea = the deepest water ~6 km away (3–15 km); here = under the camera; crosshair = where you look at the water). ' +
  'Sizes: small A0 15 m, big 45, mega 160 (one mega at a time, 2 waves at most). tsunami status → {active, phase, maxAmplitude, ' +
  'openAmplitude, frontKm, landfallInS}. tsunami stop = calm the sea. tsunami auto off|on = impacts (nukes, giant meteors, ' +
  'heavy plane crashes) may not / may start one by themselves (missiles and bombs never do).';

function tsunamiCommand(words: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: tsunami feature not loaded';
  const w0 = words[0] ?? 'nearest-sea';
  if (w0 === 'status' || w0 === 'state') return JSON.stringify(S.status());
  if (w0 === 'stop' || w0 === 'clear' || w0 === 'calm') {
    (ctx.fx as unknown as { waterFx?: { clear(): void } | null }).waterFx?.clear(); // T7 hook (FR-0026): the ring waves of blasts and splashes too
    return `ok: ${S.stopAll()} tsunami(s) stopped, ring waves too`;
  }
  if (w0 === 'help') return DOC;
  if (w0 === 'auto') {
    if (words[1] === 'off' || words[1] === 'on') TC.sources = words[1] === 'on';
    else if (words[1] !== undefined) return 'error: tsunami auto on|off';
    return `ok: tsunami auto ${TC.sources ? 'on (nukes, giant meteors and heavy plane crashes at sea start one)' : 'off (only the command, the menus and scripted disasters start one)'}`;
  }
  const nums = words.filter((w) => /^-?\d+(\.\d+)?$/.test(w)).map(parseFloat);
  const named = sizeOf(words);
  let A0 = named ?? TC.sizes.big;
  let at: { ax: number; az: number } | null = null;
  const off = ctx.origin.offset;
  if (nums.length >= 2) {
    at = { ax: nums[0], az: nums[1] };
    if (nums.length >= 3 && named === null) A0 = nums[2];
  } else {
    if (nums.length === 1 && named === null) A0 = nums[0];
    const c = ctx.engine.camera.position;
    switch (w0) {
      case 'here':
        at = { ax: c.x + off.x, az: c.z + off.z };
        break;
      case 'crosshair':
      case 'aim':
        at = seaCrosshair(ctx);
        break;
      case 'ahead':
        at = seaAhead(ctx);
        break;
      default:
        at = nearestSea(ctx, c.x + off.x, c.z + off.z);
    }
  }
  if (!at || !Number.isFinite(at.ax) || !Number.isFinite(at.az)) return 'error: no open water (≥ 30 m deep) within 15 km: go to a coast or a big lake, or pass <x> <z>';
  return S.spawn({ x: at.ax, z: at.az, A0, abs: true, source: 'command' });
}

registerAgentCommand('tsunami', (w, _raw, ctx) => tsunamiCommand(w, ctx), DOC, { feature: 'tsunami', aliases: ['tsunamis'] });
registerAgentState('tsunami', () => (sys ? sys.status() : null));

// ── Tab → Chaos → Tsunami ──
const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : r.replace(/^ok:\s*/, '🌊 '), ms: 2600 });
};
const GOD: { id: string; label: string; icon: string; cmd: string }[] = [
  { id: 'tsunami.crosshair', label: 'Tsunami where you look at the sea (big)', icon: '🌊', cmd: 'tsunami crosshair big' },
  { id: 'tsunami.nearest', label: 'Tsunami from the nearest sea (big)', icon: '🌊', cmd: 'tsunami nearest-sea big' },
  { id: 'tsunami.mega', label: 'MEGA tsunami (160 m at the source)', icon: '🌊', cmd: 'tsunami nearest-sea mega' },
  { id: 'tsunami.small', label: 'Small tsunami (nearest sea)', icon: '〰️', cmd: 'tsunami nearest-sea small' },
  { id: 'tsunami.beach', label: 'Watch it from the beach (on foot, director on)', icon: '🏖️', cmd: 'teleport beach ground; walk; wait 2; tsunami nearest-sea big; director on' },
  { id: 'tsunami.stop', label: 'Calm the sea (stop the tsunamis)', icon: '🧘', cmd: 'tsunami stop' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Tsunami',
    label: g.label,
    icon: g.icon,
    feature: 'tsunami',
    kind: 'button',
    onPress: () => {
      const ctx = sys?.ctx;
      if (!ctx) return;
      if (g.cmd.includes(';')) {
        void ctx.commands.run(g.cmd);
        return;
      }
      say(ctx, tsunamiCommand(g.cmd.split(' ').slice(1), ctx));
    },
    command: g.cmd,
  });
}

// ── Spawn → Tsunami (at the crosshair / a map point; U repeats) ──
registerSpawnable({
  id: 'tsunami',
  name: 'Tsunami (on the water here)',
  icon: '🌊',
  group: 'Disasters',
  feature: 'tsunami',
  cost: { bodies: 0, draws: 2 },
  footprint: 4000,
  spawn(at, ctx) {
    const S = sys;
    if (!S) return null;
    const off = ctx.origin.offset;
    const p = seaNear(ctx, at.position.x + off.x, at.position.z + off.z);
    if (!p) {
      ctx.events.emit('toast', { text: '⚠ No sea or lake there: aim at the water (or use Tab → Chaos → Tsunami → nearest sea)', ms: 2600 });
      return null;
    }
    const r = S.spawn({ x: p.ax, z: p.az, A0: TC.sizes.big, abs: true, source: 'spawn' });
    say(ctx, r);
    if (r.startsWith('error')) return null;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return S.active > 0;
      },
      get position() {
        return S.active > 0 ? pos.set(p.ax - ctx.origin.offset.x, 0, p.az - ctx.origin.offset.z) : null;
      },
      despawn() {
        S.stopAll();
      },
    };
  },
});

// ── F06 chaos: a wave from the sea (Mayhem+), mega at Apocalypse ──
registerChaosEvent({
  id: 'tsunami',
  title: 'Tsunami',
  icon: '🌊',
  feature: 'tsunami',
  weight: 0.5,
  minLevel: 3,
  cooldown: 900,
  favour: false,
  needs: () => !!sys && sys.active === 0,
  place(ctx, _req, out) {
    const off = ctx.origin.offset;
    const c = ctx.engine.camera.position;
    const s = nearestSea(ctx, c.x + off.x, c.z + off.z, 30, [6000, 8000, 4500]);
    if (!s) return false;
    out.position.set(s.ax - off.x, 0, s.az - off.z);
    out.dir.set(out.position.x - c.x, 0, out.position.z - c.z);
    out.dist = out.dir.length();
    out.dir.normalize();
    out.road = null;
    out.water = true;
    out.near = false;
    out.label = `${(out.dist / 1000).toFixed(0)} km offshore`;
    return true;
  },
  headline: (w) => `TSUNAMI WARNING: a wave is coming from ${w.label}`,
  run(ctx, w, o) {
    const S = sys;
    if (!S) return null;
    const A0 = o.level >= 4 ? TC.sizes.mega : o.level >= 3 ? 60 : TC.sizes.big;
    const r = S.spawn({ x: w.position.x, z: w.position.z, A0 });
    if (r.startsWith('error')) return null;
    return { duration: 150, alive: () => S.active > 0, cancel: () => S.stopAll() };
  },
});

registerCodex({
  id: 'E04',
  title: 'Tsunami',
  pitch: 'Hit the sea hard enough and the sea comes back for the city.',
  category: 'Disasters',
  feature: 'tsunami',
  controls: {
    pc: 'A nuke, a giant meteor or a heavy plane crash in deep water starts one (missiles and bombs only splash and send out rings). Tab → Chaos → Tsunami: where you look at the sea, from the nearest sea, MEGA, small, "Watch it from the beach". Tab → Spawn → Disasters → Tsunami at the crosshair (or a map point), U repeats. Stand on the beach: the sea pulls back, then the wall comes. Drive onto the face and it throws you inland; a boat on it surfs.',
    pad: 'GOD → Chaos → Tsunami; GOD → Spawn → Disasters → Tsunami, FIRE confirms the crosshair point.',
    phone: '☰ GOD → Chaos → Tsunami (no HUD button); ☰ → Spawn → Disasters → Tsunami, then tap the sea or a map point.',
  },
  tryIt: 'teleport beach ground; walk; wait 2; tsunami nearest-sea big; director on',
});
