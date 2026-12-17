/**
 * ASK-T2 · GULLIVER: the T2-N10 size ray works on people. Grow a passer-by into a 14 m giant who strolls down the
 * boulevard (every step a thud, dust, people popped off their feet, cars crushed under the sole; cars crash into the
 * shins), shrink one to an ant and watch it pop; ME bigger on foot makes YOU the giant (footPlayable hook).
 * Code: Gulliver.ts (proxies, stomps, threats), NpcSystem person-scale API (src/npc), Walker.setScale (src/walk).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { registerScalable } from '../god-size/registry';
import { GulliverSystem, type Person } from './Gulliver';
import { GV } from './config';
import './types';

const NAME = 'gulliver';
let sys: GulliverSystem | null = null;

registerFeature({ name: NAME, ids: ['ASK-T2-gulliver'], slot: 'preVehicle', order: 5, create: (ctx) => (sys = new GulliverSystem(ctx)) });

registerScalable<Person>({
  id: 'walkers',
  feature: NAME,
  order: 5,
  pick: (o, d, maxDist) => sys?.pick(o, d, maxDist) ?? null,
  match: (body) => sys?.byBody(body.handle) ?? null,
  scaleOf: (p) => sys?.scaleOf(p) ?? 1,
  setScale: (p, s) => !!sys && sys.setScale(p, s),
  alive: (p) => !!sys && sys.alive(p),
  despawn: (p) => sys?.despawn(p),
  bodyOf: (p) => p.body,
  objectOf: () => null,
  label: (p) => (p.ref > 0 ? 'person' : 'ragdoll'),
  anchored: true,
});

registerCodex({
  id: 'ASK-T2-gulliver',
  title: 'Gulliver: giant people',
  pitch: 'Zap a passer-by ×8 and they stroll down the boulevard as a 14 m giant: every step a thud, cars crushed underfoot. Or zap yourself.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Size ray (5) on a person: ×2 per zap, hold 5 = keeps growing · from ×1.8 their shins are solid (crash into them), from ×3 every step thuds and pops people up, from ×4 the sole crushes cars · on foot: the ray\'s ME bigger mode (mouse wheel while 5 is held) makes YOU the giant',
    pad: 'View + RB (POWER) on a person with the size ray as the last god power; View + RT / LT = grow / shrink',
    phone: '☰ GOD → World → Size ray: 📏 Grow ahead on a person · 🦖 Make me huge while on foot',
  },
  actions: ['god.power'],
  tryIt: 'teleport city; become foot; wait 1; gulliver 8; wait 6; gulliver me 6',
  icon: '🧍',
});

function focusOf(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const f = ctx.control?.active?.focus ?? null;
  return f ? out.copy(f) : out.copy(ctx.engine.camera.position);
}

const _f = new THREE.Vector3();
const _near = new Float64Array(16);

function grow(ctx: GameContext, k: number, n: number): string {
  const size = ctx.features.size;
  if (!sys || !size) return 'error: the size ray is off';
  const c = focusOf(ctx, _f);
  const got = ctx.npcs.peopleNear?.(c.x, c.z, 90, Math.min(16, Math.max(1, n * 2)), _near) ?? 0;
  if (!got) return 'error: nobody within 90 m (teleport city)';
  let done = 0;
  const out: string[] = [];
  for (let i = 0; i < got && done < n; i++) {
    const p = sys.person(_near[i], -1);
    if (!p?.body) continue;
    const r = size.sizeBody(p.body.handle, 'set', k, 'sky');
    if (r.startsWith('error')) continue;
    out.push(r);
    done++;
  }
  return done ? `🧍 ${done} ${done === 1 ? 'person' : 'people'} → ×${k} (${out[0]})` : 'error: nobody could be sized';
}

function command(w: string[], ctx: GameContext): string {
  const sub = (w[0] ?? '').toLowerCase();
  const size = ctx.features.size;
  if (sub === 'status' || sub === 'info') return JSON.stringify(sys?.json() ?? { off: true });
  if (sub === 'reset') return size ? size.reset('all') : 'error: the size ray is off';
  if (sub === 'me') {
    if (!size) return 'error: the size ray is off';
    const k = Number(w[1] ?? 6);
    return size.me('set', k > 0 ? k : 6);
  }
  if (sub === 'crowd') {
    const k = Number(w[1] ?? 6);
    const n = Math.round(Number(w[2] ?? 5));
    return grow(ctx, k > 0 ? Math.min(24, k) : 6, n > 0 ? Math.min(8, n) : 5);
  }
  const k = Number(sub || 8);
  if (!(k > 0)) return 'error: gulliver [k] | crowd [k] [n] | me [k] | reset | status';
  return grow(ctx, Math.min(24, k), 1);
}

const DOC =
  'gulliver [k=8] · the nearest person (≤ 90 m) grows to ×k through the size ray (k < 1 shrinks; below ×0.05 they pop) · ' +
  'gulliver crowd [k=6] [n=5] · the n nearest · gulliver me [k=6] · you on foot (become foot first) · gulliver reset · gulliver status';
registerAgentCommand('gulliver', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['bigperson'] });
registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

export { GV };
