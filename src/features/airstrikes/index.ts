/**
 * X05 · AIRSTRIKES (T7), first slice: the ARTILLERY BARRAGE and its U02 map entry points. The designator weapon,
 * cruise missiles, the Sky Lance and STRIKE CAM are the rest of X05 (docs/part4/X05.md); P06's bomber registers its
 * own line action next to this one.
 *  - Map (U02): draw a line (right-drag / long-press + drag) → "🎯 Artillery · n" walks shells down it; a ground /
 *    place card → "🎯 Artillery here" (centred on the spot, walking away from you); a ship card (SH01 markers) →
 *    "🎯 Shell it" (each shell aims at the ship's predicted position, stern to bow).
 *  - God menu Chaos → Airstrikes: where you look · draw the line on the map (`map.pickLine`) · tap a spot
 *    (`map.pickPoint`) · cease fire. Spawn menu: "Artillery barrage" (G04 at the crosshair / on the map).
 *  - Video maker: `strike artillery <here | me | x z | place> [heading deg] [length m] [count n]`,
 *    `strike artillery line x1 z1 x2 z2 …`, `strike cancel`, `strike`; `map act artillery …` / `map act artilleryline line …`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { mapMarkers } from '../../ui/map/live';
import { lineLength, type MapPoint } from '../../ui/map/pick';
import { Artillery, type ArtilleryInfo, type BarrageOpts } from './Artillery';
import { ACFG } from './config';
import { len2 } from '../../core/math';

const NAME = 'airstrikes';
const DEG = Math.PI / 180;

/** ctx.features.airstrikes: the strike API (P06 / X05's later slices / other lanes call it). */
export interface AirstrikesApi {
  /** Walk a barrage down an ABSOLUTE line. Report ("error: …" on failure). */
  artillery(o: BarrageOpts): string;
  /** Stop every barrage (shells in the air still land). */
  cancel(): number;
  info(): ArtilleryInfo;
}

declare module '../../game/features' {
  interface FeatureMap {
    airstrikes: AirstrikesApi;
  }
}

class AirstrikesFeature implements FeatureSystem, AirstrikesApi {
  readonly name = NAME;
  readonly arty: Artillery;

  constructor(readonly ctx: GameContext) {
    this.arty = new Artillery(ctx);
  }

  init(): void {
    this.arty.init();
  }

  update(dt: number): void {
    this.arty.update(dt);
  }

  dispose(): void {
    this.arty.dispose();
  }

  artillery(o: BarrageOpts): string {
    return this.arty.call(o);
  }

  cancel(): number {
    return this.arty.cancel();
  }

  info(): ArtilleryInfo {
    return this.arty.info();
  }
}

let sys: AirstrikesFeature | null = null;

registerFeature({
  name: NAME,
  ids: ['X05'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new AirstrikesFeature(ctx);
    return sys;
  },
});

// ─────────────────────────────── geometry helpers (ABSOLUTE) ───────────────────────────────

const _o = new THREE.Vector3();
const _f = new THREE.Vector3();
const _me = new THREE.Vector3();

/** Compass heading (deg, 0 = north / −Z, 90 = east / +X) the camera looks along. */
function camHeading(ctx: GameContext): number {
  ctx.engine.camera.getWorldDirection(_f);
  return ((Math.atan2(_f.x, -_f.z) / DEG) % 360 + 360) % 360;
}

/** Where the crosshair is: the camera ray's hit (≤ 3 km), else the ground 250 m ahead. ABSOLUTE. */
function lookPoint(ctx: GameContext): MapPoint {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_f);
  _o.copy(cam.position);
  const hit = ctx.weapons?.hitscan(_o, _f, 3000, ctx.weapons.host?.excludeBody ?? null);
  const off = ctx.origin.offset;
  if (hit) return { ax: hit.point.x + off.x, az: hit.point.z + off.z };
  const h = len2(_f.x, _f.z) || 1;
  return { ax: _o.x + (_f.x / h) * 250 + off.x, az: _o.z + (_f.z / h) * 250 + off.z };
}

/** A line of `len` m at compass `hdg` from `p` (or centred on it). */
function lineAt(p: MapPoint, hdg: number, len: number, centred: boolean): MapPoint[] {
  const dx = Math.sin(hdg * DEG);
  const dz = -Math.cos(hdg * DEG);
  const a = centred ? len / 2 : 0;
  return [
    { ax: p.ax - dx * a, az: p.az - dz * a },
    { ax: p.ax + dx * (len - a), az: p.az + dz * (len - a) },
  ];
}

/** Heading from you to an ABSOLUTE point (the camera's when you stand on it). */
function headingFromYou(ctx: GameContext, p: MapPoint): number {
  const off = ctx.origin.offset;
  if (sys?.arty.playerAt(_me)) {
    const dx = p.ax - (_me.x + off.x);
    const dz = p.az - (_me.z + off.z);
    if (len2(dx, dz) > 5) return ((Math.atan2(dx, -dz) / DEG) % 360 + 360) % 360;
  }
  return camHeading(ctx);
}

const clampLen = (m: number) => THREE.MathUtils.clamp(m, ACFG.artillery.minLength, ACFG.artillery.maxLength);
const countFor = (len: number) =>
  THREE.MathUtils.clamp(Math.round(len / Math.max(1, ACFG.artillery.spacing)), ACFG.artillery.minCount, ACFG.artillery.maxCount);

/** A barrage on a map target: ship = follow it along its hull; spot / place = centred, walking away from you. */
function onTarget(ctx: GameContext, t: MapTarget): string {
  if (!sys) return 'error: airstrikes are off';
  if (t.kind === 'ship' && t.id) {
    const m = mapMarkers.find(ctx, 'ship', t.id);
    if (!m) return `error: that ship is gone`;
    const L = Math.max(30, m.length ?? 120);
    return sys.artillery({
      points: lineAt({ ax: m.ax, az: m.az }, m.heading, L * 1.2, true),
      name: m.name || t.name,
      count: THREE.MathUtils.clamp(Math.round(L / 9), ACFG.artillery.minCount, 30),
      follow: { kind: 'ship', id: t.id, length: L },
    });
  }
  const p = { ax: t.ax, az: t.az };
  return sys.artillery({ points: lineAt(p, headingFromYou(ctx, p), ACFG.artillery.length, true), name: t.name || 'the spot' });
}

function report(ctx: GameContext, r: string): void {
  if (r.startsWith('error')) ctx.events.emit('toast', { text: `⚠ ${r.replace(/^error:?\s*/, '')}`, ms: 2200 });
}

// ─────────────────────────────── map actions (U02) ───────────────────────────────

registerMapAction({
  id: 'line.artillery',
  label: (t) => (t.points && t.points.length >= 2 ? `Artillery · ${countFor(Math.min(lineLength(t.points), ACFG.artillery.maxLength))}` : null),
  icon: '🎯',
  targets: ['line'],
  feature: NAME,
  order: 15,
  tone: 'danger',
  aliases: ['artilleryline', 'artyline'],
  doc: 'an unseen battery walks shells down the line: a ranging round (white smoke), then one shell every 0.5 s, start to end (X05)',
  when: () => !!sys,
  run: (t) => (sys ? sys.artillery({ points: t.points ?? [], name: 'your line' }) : 'error: airstrikes are off'),
});

registerMapAction({
  id: 'strike.artillery',
  label: (t) => (t.kind === 'ship' ? 'Shell it' : 'Artillery here'),
  icon: '🎯',
  targets: ['ground', 'place', 'ship'],
  feature: NAME,
  order: 25,
  tone: 'danger',
  aliases: ['artillery', 'arty'],
  doc: 'artillery barrage: 24 shells walking 400 m through the spot, away from you (a ship: every shell chases it, stern to bow) (X05)',
  when: () => !!sys,
  run: (t, ctx) => onTarget(ctx, t),
});

// ─────────────────────────────── god menu (Chaos → Airstrikes) + Spawn ───────────────────────────────

const gctx = () => sys?.ctx ?? null;

registerGodItem({
  id: 'airstrikes.artillery.here', tab: 'chaos', section: 'Airstrikes', label: 'Artillery · where you look', icon: '🎯', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) report(ctx, ctx.commands.exec('strike artillery here'));
  },
  command: 'strike artillery here',
});

registerGodItem({
  id: 'airstrikes.artillery.line', tab: 'chaos', section: 'Airstrikes', label: 'Artillery · draw the line on the map', icon: '🗺', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (!ctx) return;
    // after the god menu has closed
    window.setTimeout(() => {
      const M = ctx.features.map;
      const ok = M?.pickLine(
        (pts) => {
          if (pts && sys) report(ctx, sys.artillery({ points: pts, name: 'your line' }));
        },
        { title: 'Draw the artillery line', icon: '🎯', hint: ctx.input.lastDevice === 'touch' ? 'Drag the line with one finger: the shells walk from its start to its end' : undefined },
      );
      if (!ok) report(ctx, 'error: the map cannot open now');
    }, 90);
  },
  command: 'strike artillery line 0 -200 0 -600',
});

registerGodItem({
  id: 'airstrikes.artillery.spot', tab: 'chaos', section: 'Airstrikes', label: 'Artillery · tap a spot on the map', icon: '📍', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (!ctx) return;
    window.setTimeout(() => {
      const ok = ctx.features.map?.pickPoint(
        (p) => {
          if (p) report(ctx, onTarget(ctx, { kind: 'ground', ax: p.ax, az: p.az, name: 'the spot' }));
        },
        { title: 'Where does the barrage land?', icon: '🎯' },
      );
      if (!ok) report(ctx, 'error: the map cannot open now');
    }, 90);
  },
  command: 'strike artillery 0 -400',
});

registerGodItem({
  id: 'airstrikes.cancel', tab: 'chaos', section: 'Airstrikes', label: 'Cease fire', icon: '🏳', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) ctx.commands.exec('strike cancel');
  },
  command: 'strike cancel',
});

registerSpawnable({
  id: 'strike.artillery', name: 'Artillery barrage', icon: '🎯', group: 'Airstrikes', feature: NAME, cost: { draws: 0 }, footprint: 200,
  spawn(at, ctx): SpawnHandle | null {
    if (!sys) return null;
    const off = ctx.origin.offset;
    const p = { ax: at.position.x + off.x, az: at.position.z + off.z };
    const hdg = ((((Math.atan2(Math.sin(at.yaw), -Math.cos(at.yaw)) / DEG) % 360) + 360) % 360);
    const r = sys.artillery({ points: lineAt(p, hdg, ACFG.artillery.length, true), name: 'the spot' });
    if (r.startsWith('error')) {
      report(ctx, r);
      return null;
    }
    const a = sys;
    return {
      get alive() {
        return a.info().active > 0;
      },
      get position() {
        return at.position;
      },
      despawn: () => void a.cancel(),
    };
  },
});

// ─────────────────────────────── video maker ───────────────────────────────

const STRIKE_DOC =
  'strike artillery [here | me | x z | <place>] [heading deg] [length m] [count n] | strike artillery line x1 z1 x2 z2 … | strike cancel | strike — ' +
  'an unseen battery walks shells down a line (ranging round with white smoke at ≈ 3.4 s, FIRE FOR EFFECT from ≈ 6.4 s, one shell every 0.5 s; ' +
  'defaults 24 shells, 400 m from the mark, heading = your camera). here = the crosshair, me = your own position (DANGER CLOSE). ABSOLUTE x z.';

const KEYS = new Set(['heading', 'hdg', 'length', 'len', 'count', 'shells', 'n']);

function strikeCmd(args: string[], ctx: GameContext): string {
  const w = args.map((a) => a.toLowerCase());
  const sub = w[0] ?? 'status';
  if (!sys) return 'error: airstrikes are off';
  if (sub === 'status' || sub === 'info') {
    const i = sys.info();
    return i.active ? `🎯 ${i.active} barrage(s): ${i.names.join(', ')} · ${i.shellsLeft} shells to land · next in ${i.nextS} s` : '🎯 no barrage firing (strike artillery here)';
  }
  if (sub === 'cancel' || sub === 'off' || sub === 'stop' || sub === 'ceasefire') {
    const n = sys.cancel();
    return n ? `🏳 cease fire: ${n} barrage(s) stopped (shells in the air still land)` : 'no barrage firing';
  }
  if (sub === 'cruise' || sub === 'carpet' || sub === 'lance' || sub === 'skylance') return `error: strike ${sub} is not built yet (X05 later slices); strike artillery works now`;
  if (sub !== 'artillery' && sub !== 'arty') return `error: ${STRIKE_DOC}`;
  const rest = w.slice(1);
  let heading: number | null = null;
  let length = ACFG.artillery.length;
  let count: number | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (KEYS.has(k)) {
      const v = parseFloat(rest[i + 1] ?? '');
      i++;
      if (!Number.isFinite(v)) return `error: ${k} needs a number`;
      if (k === 'heading' || k === 'hdg') heading = ((v % 360) + 360) % 360;
      else if (k === 'length' || k === 'len') length = clampLen(v);
      else count = THREE.MathUtils.clamp(Math.round(v), ACFG.artillery.minCount, ACFG.artillery.maxCount);
    } else words.push(k);
  }
  if (words[0] === 'line') {
    const nums = words.slice(1).map(parseFloat);
    const pts: MapPoint[] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) pts.push({ ax: nums[i], az: nums[i + 1] });
    if (pts.length < 2) return 'error: strike artillery line x1 z1 x2 z2 [x3 z3 …] (ABSOLUTE)';
    return sys.artillery({ points: pts, name: 'the line', count });
  }
  let p: MapPoint;
  let name: string;
  const off = ctx.origin.offset;
  if (!words.length || words[0] === 'here' || words[0] === 'crosshair' || words[0] === 'there') {
    p = lookPoint(ctx);
    name = 'the crosshair';
  } else if (words[0] === 'me' || words[0] === 'player' || words[0] === 'you') {
    if (!sys.arty.playerAt(_me)) return 'error: no player position';
    p = { ax: _me.x + off.x, az: _me.z + off.z };
    name = 'your position';
  } else {
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: no place "${words.join(' ')}" (here | me | x z | a place name)`;
    p = { ax: t.x, az: t.z };
    name = t.name;
  }
  return sys.artillery({ points: lineAt(p, heading ?? camHeading(ctx), length, false), name, count });
}

registerAgentCommand('strike', (args, _raw, ctx) => strikeCmd(args, ctx), STRIKE_DOC, { feature: NAME, aliases: ['airstrike'] });

registerAgentState(NAME, () => {
  if (!sys) return null;
  const i = sys.info();
  return { barrages: i.active, shellsLeft: i.shellsLeft, nextS: i.nextS, called: sys.arty.fired };
});

registerCodex({
  id: 'X05',
  title: 'Artillery barrage',
  pitch: 'Draw a line on the map: a battery beyond the horizon walks shells down it, one every half second.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'N map → right-drag a line → 🎯 Artillery · right-click a spot → 🎯 Artillery here · Tab → Chaos → Airstrikes (where you look, draw on the map, tap a spot, cease fire)',
    pad: 'MAP → A on a spot → 🎯 Artillery here · GOD → Chaos → Airstrikes → draw on the map (A sets the start, A again the end, Y confirms)',
    phone: 'MAP → long-press + drag a line → 🎯 Artillery · long-press a spot → Artillery here · ☰ GOD → Chaos → Airstrikes',
  },
  tryIt: 'day; car; teleport downtown; wait 1; strike artillery here heading 90 length 500',
});

