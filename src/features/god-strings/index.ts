/**
 * T2-N09 · God strings (T2): tie anything to anything with ROPE (slack, a max length), STEEL (rigid) or BUNGEE (a
 * spring). Overloads snap with a whip crack and flailing loose ends; a building on the end of a pulled cable topples
 * toward the pull; a cable strung between two world points is a CLOTHESLINE that flips cars and cuts plane wings.
 * Files: Strings.ts (system: joints, load, snaps, clotheslines, tower pulls, input, render), Ends.ts (what an end is:
 * crosshair / me / sky plane / place / nearest), Ribbon.ts (1 draw for every cable + 1 for the hooks), Strands.ts
 * (verlet loose ends), Sound.ts, config.ts (CONFIG.features.strings).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { KINDS, KIND_ICON, STR, type StringKind } from './config';
import { End, endPos, groundAt, handleEnd, meEnd, nearestBodies, pickAhead, playerBody, pointEnd, skyEnd } from './Ends';
import { Strings, TIE_ACTION, type Str, type StringsApi } from './Strings';
import { missileSystem } from '../weapons/compat';

const NAME = 'strings';

declare module '../../game/features' {
  interface FeatureMap {
    strings: StringsApi;
  }
}

let sys: Strings | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N09'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => {
    sys = new Strings(ctx);
    ctx.features.strings = sys;
    return sys;
  },
});

// ─────────────────────────────── god menu: World → Strings ───────────────────────────────
const SEC = 'Strings';
registerGodItem({ id: 'strings.hookAhead', tab: 'world', section: SEC, label: "Hook what's ahead", icon: '🪝', feature: NAME, kind: 'button', onPress: () => toast(sys?.hookAhead()), command: 'string hook ahead' });
registerGodItem({ id: 'strings.hookMe', tab: 'world', section: SEC, label: 'Hook me', icon: '🪝', feature: NAME, kind: 'button', onPress: () => toast(sys?.hookMe()), command: 'string hook me' });
registerGodItem({ id: 'strings.tieAhead', tab: 'world', section: SEC, label: "Tie to what's ahead", icon: '🔗', feature: NAME, kind: 'button', onPress: () => toast(sys?.tieAhead()), command: 'string tie ahead' });
registerGodItem({
  id: 'strings.kind', tab: 'world', section: SEC, label: 'String kind', icon: '🪢', feature: NAME, kind: 'choice',
  options: KINDS.map((k) => ({ value: k, label: `${KIND_ICON[k]} ${k.toUpperCase()}` })),
  get: () => sys?.kind ?? 'rope',
  set: (v) => sys?.setKind(String(v) as StringKind),
  command: 'string kind steel',
});
registerGodItem({ id: 'strings.slack', tab: 'world', section: SEC, label: 'Length (× the distance)', icon: '📏', feature: NAME, kind: 'slider', min: 1, max: 3, step: 0.1, get: () => sys?.slack ?? STR.slack, set: (v) => sys?.setSlack(Number(v)), command: 'string slack 1.5' });
registerGodItem({ id: 'strings.strength', tab: 'world', section: SEC, label: 'Strength ×', icon: '💪', feature: NAME, kind: 'slider', min: 0.1, max: 10, step: 0.1, get: () => STR.strength, set: (v) => (STR.strength = Number(v)), command: 'string strength 2' });
registerGodItem({ id: 'strings.unbreakable', tab: 'world', section: SEC, label: 'Unbreakable strings', icon: '♾', feature: NAME, kind: 'toggle', get: () => STR.unbreakable, set: (v) => (STR.unbreakable = !!v), command: 'string unbreakable on' });
registerGodItem({ id: 'strings.chain', tab: 'world', section: SEC, label: 'Chain mode (each tie adds a link)', icon: '⛓', feature: NAME, kind: 'toggle', get: () => !!sys?.chainMode, set: (v) => sys?.setChain(!!v), command: 'string chain on' });
registerGodItem({ id: 'strings.cans', tab: 'world', section: SEC, label: 'Wedding cans: 6 cars on your tail', icon: '🥫', feature: NAME, kind: 'button', onPress: () => toast(run('chain me nearest car x6')), command: 'string chain me nearest car x6' });
registerGodItem({ id: 'strings.cutAll', tab: 'world', section: SEC, label: 'Cut all', icon: '✂', feature: NAME, kind: 'button', onPress: () => toast(sys?.cut('all')), command: 'string cut all' });

function toast(r: string | undefined): void {
  const c = sys?.ctx ?? null;
  if (!c || !r) return;
  c.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 1800 });
}

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N09',
  title: 'God strings',
  pitch: 'Tie anything to anything. Then pull.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: '9 hooks what is under the crosshair (nothing there = you), 9 again ties it to what you look at now · Shift+9 = rope / steel / bungee · mouse wheel while 9 is held = length (taut → 3×) · hold 9 = cut the string you look at (or all within 40 m) · Alt+9 = chain mode (every tie adds a link from the last one) · a cable between two world points is a clothesline',
    pad: 'View + RB (POWER) when strings were the last god power: tap = hook / tie, hold = cut · kind, length, strength and chain mode in View → World → Strings',
    phone: '☰ GOD → World → Strings: 🪝 Hook what’s ahead / Hook me, kind ROPE · STEEL · BUNGEE, ✂ Cut all · then 🔗 Tie to what’s ahead · on the map: drag a line → 🔗 String a cable here (two towers = a clothesline)',
  },
  actions: [TIE_ACTION, 'god.power'],
  tryIt: 'teleport city; wait 1; string clothesline tallest to nearest tower; wait 1; string chain me nearest car x6',
  caption: { pc: 'Press 9 on something, then 9 on something else', pad: 'View + RB on something, then again on another', phone: '☰ → World → Strings → 🪝 Hook, then 🔗 Tie' },
  icon: '🔗',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// ─────────────────────────────── map: line → a cable ───────────────────────────────
registerMapAction({
  id: 'strings.line',
  label: '🔗 String a cable here',
  icon: '🔗',
  targets: ['line'],
  feature: NAME,
  order: 30,
  toast: 'all',
  aliases: ['string', 'cable', 'clothesline'],
  doc: 'a cable (the current kind) between the things at both ends of the line (else ground points; two towers = a clothesline)',
  run: (t: MapTarget, ctx: GameContext) => {
    const s = sys;
    if (!s) return 'error: the strings feature is off';
    const pts = t.points ?? [];
    if (pts.length < 2) return 'error: draw a line first';
    const a = mapEnd(ctx, pts[0].ax, pts[0].az);
    const b = mapEnd(ctx, pts[pts.length - 1].ax, pts[pts.length - 1].az);
    const r = s.tie(a, b, s.kind);
    if (typeof r === 'string') return r;
    return `${KIND_ICON[r.kind]} ${r.kind}: ${r.a.label} ↔ ${r.b.label}, ${Math.round(r.length)} m${r.cloth ? ' · a CLOTHESLINE' : ''}`;
  },
});

const _p = new THREE.Vector3();
/** The thing at an ABSOLUTE map point: a body within 25 m, a sky plane within 400 m, else a world point (roof / 1.2 m). */
function mapEnd(ctx: GameContext, ax: number, az: number): End {
  const e = new End();
  const o = ctx.origin.offset;
  const x = ax - o.x, z = az - o.z;
  _p.set(x, groundAt(ctx, x, z) + 2, z);
  const near = nearestBodies(ctx, 'thing', _p, 25, 1, new Set());
  if (near.length && handleEnd(ctx, near[0], e)) return e;
  const tr = missileSystem(ctx)?.traffic;
  let best = -1;
  let bd = 400;
  for (const p of tr?.planes ?? []) {
    if (p.gone || p.down) continue;
    const d = Math.sqrt((p.pos.x - x) ** 2 + (p.pos.z - z) ** 2);
    if (d < bd) {
      bd = d;
      best = p.id;
    }
  }
  if (best >= 0 && skyEnd(ctx, best, e)) return e;
  return pointEnd(ctx, ax, az, NaN, e);
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'string <a> to <b> [rope|steel|bungee] [length L|taut|slack] · an end = me | ahead | nearest car|bus|truck|plane|prop | #<sky id> | sky nearest | at <ax> <az> [alt A] | <place> [top] [alt A] · ' +
  'string chain <a> nearest <car|bus|…> xN [kind] (wedding cans) · string clothesline <place> to <place> [alt A] [kind] · string hook <end> · string tie <end> · ' +
  'string cut [all|near|<id>] · string list · string kind rope|steel|bungee · string slack 1..3 · string strength N · string unbreakable on|off · string chain on|off';

registerAgentCommand('string', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['strings', 'tie'] });

function run(line: string): string {
  const c = sys?.ctx ?? null;
  if (!c) return 'error: the strings feature is off';
  return command(line.split(/\s+/).filter(Boolean), c);
}

const KIND_WORDS = new Set<string>(KINDS);

interface Mods {
  kind: StringKind | null;
  length: number;
  slack: number;
  alt: number;
  count: number;
  words: string[];
}

function mods(w: string[]): Mods {
  const m: Mods = { kind: null, length: NaN, slack: NaN, alt: NaN, count: 1, words: [] };
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (KIND_WORDS.has(x)) m.kind = x as StringKind;
    else if (x === 'taut') m.slack = 1;
    else if (x === 'slack') m.slack = 2;
    else if ((x === 'length' || x === 'len') && Number.isFinite(Number(w[i + 1]))) m.length = Number(w[++i]);
    else if (x === 'alt' && Number.isFinite(Number(w[i + 1]))) m.alt = Number(w[++i]);
    else if (/^x\d+$/.test(x)) m.count = Math.max(1, Math.min(24, Number(x.slice(1))));
    else m.words.push(x);
  }
  return m;
}

/** Parse one end from words. Error string or null. */
function parseEnd(ctx: GameContext, words: string[], out: End, alt: number, near: THREE.Vector3, skip: ReadonlySet<number>): string | null {
  const w0 = words[0] ?? '';
  if (!w0) return 'error: an end is missing (me | ahead | nearest car | #id | at X Z | <place>)';
  if (w0 === 'me' || w0 === 'you' || w0 === 'self' || w0 === 'player') return meEnd(ctx, out) ? null : 'error: you have no body to tie in this mode';
  if (w0 === 'ahead' || w0 === 'crosshair' || w0 === 'there' || w0 === 'aim') return pickAhead(ctx, out) ? null : 'error: nothing ahead';
  if (w0 === 'tallest' || ((w0 === 'nearest' || w0 === 'closest') && (words[1] === 'tower' || words[1] === 'building'))) {
    const t = towerNear(ctx, near, w0 === 'tallest');
    if (!t) return 'error: no building ≥ 15 m within 600 m';
    const o = ctx.origin.offset;
    pointEnd(ctx, t.x + o.x, t.z + o.z, alt, out);
    return null;
  }
  if (w0 === 'nearest' || w0 === 'closest' || w0 === 'near') {
    const what = words[1] ?? 'car';
    if (what === 'cow' || what === 'cows') return 'error: cows are not physical bodies yet: try a car, a bus or a plane';
    const h = nearestBodies(ctx, what, near, 800, 1, skip);
    if (!h.length || !handleEnd(ctx, h[0], out)) return `error: no ${what} within 800 m`;
    return null;
  }
  if (w0.startsWith('#') || ((w0 === 'sky' || w0 === 'flight' || w0 === 'plane') && words[1])) {
    const idw = w0.startsWith('#') ? w0.slice(1) : (words[1] ?? '').replace('#', '');
    if (idw === 'nearest') {
      const h = nearestBodies(ctx, 'plane', near, 20000, 1, skip);
      if (!h.length || !handleEnd(ctx, h[0], out)) return 'error: no sky plane near';
      return null;
    }
    const id = Number(idw);
    if (!Number.isFinite(id)) return `error: no sky plane "${idw}"`;
    return skyEnd(ctx, id, out) ? null : `error: sky plane #${id} is not in the sky`;
  }
  if (w0 === 'at') {
    const ax = Number(words[1]), az = Number(words[2]);
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: at <ax> <az> [alt A]';
    pointEnd(ctx, ax, az, alt, out);
    return null;
  }
  const rest = words.filter((x) => x !== 'top' && x !== 'the' && x !== 'of');
  const t = ctx.commands.findTarget(rest);
  if (!t) return `error: no place "${words.join(' ')}"`;
  pointEnd(ctx, t.x, t.z, alt, out);
  out.label = t.name;
  return null;
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the strings feature is off';
  const verb = w[0] ?? '';
  const me = playerBody(ctx);
  const near = new THREE.Vector3();
  if (me) {
    const t = me.translation();
    near.set(t.x, t.y, t.z);
  } else ctx.engine.camera.getWorldPosition(near);
  switch (verb) {
    case '':
    case 'list':
    case 'status':
      return JSON.stringify(s.json());
    case 'kind':
    case 'type': {
      const k = w[1] as StringKind;
      if (!KIND_WORDS.has(k)) return `error: string kind ${KINDS.join('|')}`;
      return s.setKind(k);
    }
    case 'rope':
    case 'steel':
    case 'bungee':
      if (w.length === 1) return s.setKind(verb);
      break;
    case 'slack':
    case 'length': {
      const v = Number(w[1]);
      if (!Number.isFinite(v)) return `error: string slack 1..${STR.slackMax}`;
      return s.setSlack(v);
    }
    case 'strength': {
      const v = Number(w[1]);
      if (!Number.isFinite(v) || v <= 0) return `strength × ${STR.strength}`;
      STR.strength = v;
      return `strength × ${v}: rope ${(2 * v).toFixed(1)} MN, steel ${(8 * v).toFixed(1)} MN, bungee ${(1.5 * v).toFixed(1)} MN`;
    }
    case 'unbreakable': {
      STR.unbreakable = w[1] !== 'off';
      return STR.unbreakable ? '♾ strings never snap' : 'strings snap again';
    }
    case 'cut': {
      const a = w[1] ?? 'near';
      if (a === 'all') return s.cut('all');
      if (a === 'near' || a === 'ahead') return s.cut('near');
      const id = Number(a.replace('#', ''));
      return Number.isFinite(id) ? s.cut(id) : 'error: string cut all|near|<id>';
    }
    case 'hook': {
      const m = mods(w.slice(1));
      const e = new End();
      const err = parseEnd(ctx, m.words.length ? m.words : ['ahead'], e, m.alt, near, new Set());
      return err ?? s.hookEnd(e);
    }
    case 'tie': {
      const m = mods(w.slice(1));
      if (!s.hooked) return 'error: nothing hooked: string hook <end> first (or string <a> to <b>)';
      const e = new End();
      const err = parseEnd(ctx, m.words.length ? m.words : ['ahead'], e, m.alt, near, new Set());
      if (err) return err;
      if (Number.isFinite(m.slack)) s.setSlack(m.slack);
      return s.tieTo(e, m.kind ?? s.kind, m.length);
    }
    case 'chain': {
      if (w[1] === 'on' || w[1] === 'off') return s.setChain(w[1] === 'on');
      const m = mods(w.slice(1));
      const ni = m.words.findIndex((x) => x === 'nearest' || x === 'closest');
      if (ni < 0) return 'error: string chain <a> nearest <car|bus|…> xN';
      const a = new End();
      const err = parseEnd(ctx, m.words.slice(0, ni).length ? m.words.slice(0, ni) : ['me'], a, m.alt, near, new Set());
      if (err) return err;
      const what = m.words[ni + 1] ?? 'car';
      endPos(ctx, a, near);
      const skip = new Set<number>();
      if (a.kind !== 'world') skip.add(a.body);
      const cands = nearestBodies(ctx, what, near, 800, m.count, skip);
      if (!cands.length) return `error: no ${what} within 800 m`;
      // greedy: from the first end, always the nearest remaining
      const order: number[] = [];
      const pos = new THREE.Vector3().copy(near);
      const left = cands.slice();
      const bp = new THREE.Vector3();
      while (left.length) {
        let bi = 0;
        let bd = Infinity;
        for (let i = 0; i < left.length; i++) {
          const b = ctx.physics.world.getRigidBody(left[i]);
          if (!b) continue;
          const t = b.translation();
          const d = bp.set(t.x, t.y, t.z).distanceToSquared(pos);
          if (d < bd) {
            bd = d;
            bi = i;
          }
        }
        const h = left.splice(bi, 1)[0];
        const b = ctx.physics.world.getRigidBody(h);
        if (!b) continue;
        const t = b.translation();
        pos.set(t.x, t.y, t.z);
        order.push(h);
      }
      let prev = a;
      let n = 0;
      for (const h of order) {
        const e = new End();
        if (!handleEnd(ctx, h, e)) continue;
        const r = s.tie(prev, e, m.kind ?? s.kind, NaN, true);
        if (typeof r === 'string') continue;
        prev = r.b;
        n++;
      }
      return n ? `🥫 chain of ${n} ${what}${n === 1 ? '' : 's'} tied behind ${a.label}: now go` : 'error: could not tie any';
    }
    case 'clothesline':
    case 'clothes':
    case 'line': {
      const m = mods(w.slice(1));
      let wa: string[];
      let wb: string[];
      const ti = m.words.indexOf('to');
      if (ti >= 0) {
        wa = m.words.slice(0, ti);
        wb = m.words.slice(ti + 1);
      } else if (m.words.length >= 2) {
        wa = [m.words[0]];
        wb = m.words.slice(1);
      } else return 'error: string clothesline <place> to <place> [alt A]';
      const a = new End();
      const b = new End();
      const e1 = clothEnd(ctx, wa, a, m.alt, near);
      if (e1) return e1;
      const e2 = clothEnd(ctx, wb, b, m.alt, near);
      if (e2) return e2;
      const r = s.tie(a, b, m.kind ?? 'steel', NaN);
      if (typeof r === 'string') return r;
      return `🧺 clothesline (${r.kind}) ${a.label} ↔ ${b.label}, ${Math.round(r.dist)} m at ${Math.round(r.a.pos.y)} / ${Math.round(r.b.pos.y)} m: fly or drive into it`;
    }
    default:
      break;
  }
  // string <a> to <b> …
  const m = mods(w);
  const ti = m.words.indexOf('to');
  if (ti < 0) return `error: ${DOC}`;
  const a = new End();
  const b = new End();
  const skip = new Set<number>();
  const e1 = parseEnd(ctx, m.words.slice(0, ti), a, m.alt, near, skip);
  if (e1) return e1;
  if (a.kind !== 'world') skip.add(a.body);
  const e2 = parseEnd(ctx, m.words.slice(ti + 1), b, m.alt, near, skip);
  if (e2) return e2;
  if (Number.isFinite(m.slack)) s.setSlack(m.slack);
  const r = s.tie(a, b, m.kind ?? s.kind, m.length);
  if (typeof r === 'string') return r;
  return report(r);
}

/** Clothesline ends are always world points (a place / at X Z / nearest tower; ahead = the crosshair point). */
function clothEnd(ctx: GameContext, words: string[], out: End, alt: number, near: THREE.Vector3): string | null {
  const w0 = words[0] ?? '';
  if (w0 === 'ahead' || w0 === 'crosshair' || w0 === 'there') {
    pickAhead(ctx, out);
    if (out.kind !== 'world') {
      endPos(ctx, out, _p);
      const o = ctx.origin.offset;
      pointEnd(ctx, _p.x + o.x, _p.z + o.z, alt, out);
    }
    return null;
  }
  return parseEnd(ctx, words, out, alt, near, new Set());
}

const _hits: import('../damage/types').DestructibleHandle[] = [];
const _used = new Set<number>();
/** A building near you (D01 'building' handles, 600 m): the nearest one not used yet in this command, or the tallest. */
function towerNear(ctx: GameContext, near: THREE.Vector3, tallest: boolean): { x: number; z: number } | null {
  const D = ctx.damage;
  if (!D) return null;
  _hits.length = 0;
  const n = D.query(near, 600, _hits, ['building', 'structure']);
  let best: (typeof _hits)[number] | null = null;
  let score = -Infinity;
  for (let i = 0; i < n; i++) {
    const h = _hits[i];
    if (h.dead || _used.has(h.id) || (h.spec.height ?? 0) < 15) continue;
    const c = h.spec.center;
    const sc = tallest ? (h.spec.height ?? 0) : -c.distanceTo(near);
    if (sc > score) {
      score = sc;
      best = h;
    }
  }
  _hits.length = 0;
  if (!best) return null;
  _used.add(best.id);
  setTimeout(() => _used.delete(best.id), 0);
  return { x: best.spec.center.x, z: best.spec.center.z };
}

function report(r: Str): string {
  return `${KIND_ICON[r.kind]} #${r.id} ${r.kind}: ${r.a.label} ↔ ${r.b.label}, ${Math.round(r.length)} m${r.cloth ? ' · a CLOTHESLINE' : ''}`;
}
