import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { clamp } from '../../core/math';
import { focusPose } from '../damage/agent';
import type { CraterSystem } from './CraterSystem';
import { CRATERS } from './config';
import type { MarkKind } from './types';

export const CRATER_DOC =
  'crater ahead 60 r 25 [molten|glass|scorch|burnscar|glitter|lightning|dirt] [rim H] [depth D] [fire] [cut|nocut] [quiet] · ' +
  'crater here 8 · crater at X Z r 30 (X Z absolute) · crater 70 28 (r depth, just ahead) · crater row 6 [r 10] [spacing 30] · ' +
  'crater fill [0..1] (rain ponds now) · crater list · crater stats · crater clear · ' +
  'crater cap [2..24|auto] (how many stay; over it the smallest goes, never the biggest) · crater expect R (error unless a crater of R m or more is there)';

const KINDS: readonly string[] = ['scorch', 'crater', 'molten', 'glass', 'burnscar', 'glitter', 'lightning', 'dirt', 'lava'];

const _p = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Vector3();

const num = (s: string | undefined): number => {
  const v = parseFloat(s ?? '');
  return Number.isFinite(v) ? v : NaN;
};

function fmt(ctx: GameContext, x: number, z: number): string {
  const o = ctx.origin.offset;
  return `abs ${Math.round(x + o.x)} ${Math.round(z + o.z)}`;
}

function biggest(sys: CraterSystem): string {
  const b = sys.biggest();
  return b ? `biggest: #${b.id} r ${b.r.toFixed(1)} m at abs ${Math.round(b.ax)} ${Math.round(b.az)}` : 'no craters now';
}

/** `crater …` (args = the words after the verb). */
export function runCraterCommand(ctx: GameContext, sys: CraterSystem, args: string[]): string {
  const a = args.map((s) => s.toLowerCase());
  const sub = a[0] ?? '';
  if (sub === 'clear' || sub === 'reset') {
    const n = sys.stats.marks + sys.stats.craters;
    sys.clear();
    return `🧹 ${n} crater(s) / mark(s) gone (terrain cuts heal with Restore destruction: damage restore)`;
  }
  // FR-0017: the cap and a check for unattended films
  if (sub === 'cap' || sub === 'keep' || sub === 'max') {
    const w = a[1] ?? '';
    if (w === 'auto' || w === 'off') sys.setCap(null);
    else if (w === 'max' || w === 'all') sys.setCap(Infinity);
    else if (num(w) >= 1) sys.setCap(num(w));
    else if (w) return `error: crater cap needs a number (2..24), max or auto, not "${w}"`;
    return `craters kept: ${sys.capNow}${w === 'auto' || w === 'off' ? ` (quality ${ctx.quality.level})` : ''} · over it the smallest sinks first, never the biggest · ${biggest(sys)}`;
  }
  if (sub === 'expect') {
    const want = num(a[1] === 'r' ? a[2] : a[1]);
    if (!(want > 0)) return 'error: crater expect needs a radius in metres (crater expect 50)';
    const b = sys.biggest();
    return b && b.r >= want ? `✓ ${biggest(sys)}` : `error: no crater of r ${want} m or more · ${biggest(sys)}`;
  }
  if (sub === 'stats') {
    const s = sys.stats;
    return `craters ${s.craters} · marks ${s.marks} · rim colliders ${s.colliders} · ponds ${s.ponds} · terrain cuts ${s.cuts} · building ${s.pending} · merged ${s.merged} · sunk ${s.sunk} · cap ${sys.capNow} · ${biggest(sys)} · quality ${ctx.quality.level}`;
  }
  if (sub === 'fill' || sub === 'flood' || sub === 'rain') {
    const f = clamp(Number.isFinite(num(a[1])) ? num(a[1]) : 1, 0, 1);
    if (ctx.quality.level === 'low') return 'error: rain ponds are off on low quality';
    const n = sys.fill(f);
    return n ? `💧 ${n} crater(s) filled to ${Math.round(f * 100)} % (rain fills them by itself: weather rain, ~${Math.round(CRATERS.fillS / 60)} min to the max)` : 'no craters to fill (crater ahead 50 r 20 first)';
  }
  if (sub === 'list') {
    focusPose(ctx, _p, _f);
    const n = sys.nearest(_p.x, _p.z);
    if (!n) return `no craters (marks: ${sys.stats.marks})`;
    return `${sys.stats.craters} crater(s), ${sys.stats.marks} mark(s) · nearest: #${n.id} ${n.kind} r ${n.r.toFixed(1)} m, rim ${n.rim.toFixed(1)} m${n.cut ? ', real bowl (terrain cut)' : ', rim mesh + colliders'} · ${Math.round(n.d)} m away · pond ${Math.round(n.fill * 100)} %`;
  }

  // ── a crater ──
  let kind: string = 'crater';
  let r = NaN, rim = NaN, depth = NaN, ahead = NaN;
  let here = false, fire = false, quiet = false;
  let cut: boolean | undefined;
  let atX = NaN, atZ = NaN;
  let row = 0, spacing = NaN;
  const bare: number[] = [];
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === 'ahead') ahead = num(a[++i]);
    else if (w === 'here' || w === 'under') here = true;
    else if (w === 'at') {
      atX = num(a[++i]);
      atZ = num(a[++i]);
    } else if (w === 'r' || w === 'radius' || w === 'size') r = num(a[++i]);
    else if (w === 'rim') rim = num(a[++i]);
    else if (w === 'depth' || w === 'deep') depth = num(a[++i]);
    else if (w === 'spacing') spacing = num(a[++i]);
    else if (w === 'row' || w === 'line' || w === 'carpet') row = Math.round(num(a[++i]) || 6);
    else if (w === 'fire' || w === 'burning') fire = true;
    else if (w === 'cut' || w === 'real') cut = true;
    else if (w === 'nocut' || w === 'flat') cut = false;
    else if (w === 'quiet' || w === 'silent') quiet = true;
    else if (KINDS.includes(w)) kind = w;
    else if (Number.isFinite(num(w))) bare.push(num(w));
    else if (w) return `error: unknown word "${w}" · ${CRATER_DOC}`;
  }
  // terra's old syntax: crater [r] [depth]
  if (!Number.isFinite(r) && bare.length) r = bare[0];
  if (!Number.isFinite(depth) && bare.length > 1 && !Number.isFinite(ahead)) depth = bare[1];
  if (!Number.isFinite(r)) r = kind === 'scorch' || kind === 'burnscar' || kind === 'glitter' || kind === 'lightning' ? 4 : 20;
  r = clamp(r, 0.5, CRATERS.rcMax);

  focusPose(ctx, _p, _f);
  const flying = (() => {
    try {
      return _p.y - ctx.world.groundHeightAt(_p.x, _p.z) > 30;
    } catch {
      return false;
    }
  })();
  if (Number.isFinite(atX) && Number.isFinite(atZ)) {
    _p.set(atX - ctx.origin.offset.x, _p.y, atZ - ctx.origin.offset.z);
  } else if (!here && !flying) {
    // in front of you, far enough that you are not inside it (drive in)
    const d = Number.isFinite(ahead) ? ahead : r * 1.7 + 14;
    _p.addScaledVector(_f, d);
  }
  const n = clamp(row, 0, 24) || 1;
  const sp = Number.isFinite(spacing) ? spacing : r * 2.6;
  let made = 0;
  let last = -1;
  for (let i = 0; i < n; i++) {
    _q.copy(_p).addScaledVector(_f, i * sp);
    try {
      _q.y = ctx.world.groundHeightNear ? ctx.world.groundHeightNear(_q.x, _q.y + 2, _q.z) : ctx.world.groundHeightAt(_q.x, _q.z);
    } catch {
      /* keep y */
    }
    const id = sys.add({
      position: _q, radius: r, kind: kind as MarkKind, rim: Number.isFinite(rim) ? rim : undefined,
      depth: Number.isFinite(depth) ? depth : undefined, fire, cut, source: 'command',
    });
    if (id < 0) continue;
    made++;
    last = id;
    if (!quiet) blow(ctx, _q, r, kind);
  }
  if (!made) return `error: nothing made there (water? D04 disabled?) at ${fmt(ctx, _p.x, _p.z)}`;
  const info = sys.nearest(_p.x, _p.z);
  const what = info && info.id === last ? info : null;
  const scorch = !what || what.r < CRATERS.scorchBelow;
  const tail = scorch
    ? 'a scorch mark'
    : what!.cut
      ? `a real bowl cut into the terrain (rim ${what!.rim.toFixed(1)} m): drive down in and out the other side`
      : `rim ${what!.rim.toFixed(1)} m + colliders: hit it at speed to jump`;
  return `💥 ${n > 1 ? `${made} craters in a row, each ` : ''}${kind} r ${r.toFixed(1)} m ${here || flying ? (flying ? 'below you' : 'right here') : 'ahead'} (${fmt(ctx, _p.x, _p.z)}) · ${tail}`;
}

/** The blow that makes it (visual only: the crater command is not a weapon). */
function blow(ctx: GameContext, p: THREE.Vector3, r: number, kind: string): void {
  if (kind === 'glitter' || kind === 'burnscar') return;
  try {
    _q.set(p.x, p.y + 1.5, p.z);
    ctx.fx.explosionEx?.({ position: _q, radius: clamp(4 + r * 0.55, 4, 90), kind: 'impact', nearSurface: 'ground', light: true });
    ctx.fx.dust(_q, clamp(0.6 + r / 25, 0.6, 4));
    ctx.cameraRig.shake(clamp(0.25 + r / 120, 0.25, 1), 0.7);
  } catch {
    /* fx not ready */
  }
}
