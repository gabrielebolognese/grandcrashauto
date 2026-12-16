import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { RAG_CFG } from './config';
import { GLUE } from './people';
import { RagdollSystem } from './system';
import type { IRagdolls } from './types';

/**
 * C03 · Ragdolls: every person hit by anything (cars, blasts, planes, other flying bodies) becomes a pooled 13-particle
 * verlet body drawn through the pedestrian meshes, flails while airborne, bounces, crumples, settles into a frozen
 * pose (free), is thrown again by the next blast or car, and finally gets back up. Public API: ctx.ragdolls (./types).
 */

declare module '../../game/features' {
  interface FeatureMap {
    ragdolls: IRagdolls;
  }
}

const NAME = 'ragdolls';
let sys: RagdollSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['C03'],
  // postCamera, before 'characters' (order 0): bodies are culled with this frame's camera and our pose rows ride the
  // characters pool's per-frame upload
  slot: 'postCamera',
  order: -1,
  create(ctx: GameContext) {
    sys = new RagdollSystem(ctx);
    ctx.ragdolls = sys;
    ctx.features.ragdolls = sys;
    return sys;
  },
});

// ───────────────────────────── video maker: `ragdoll …` ─────────────────────────────
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _n = new THREE.Vector3();
const _M = new THREE.Matrix4();
const REFS = new Float64Array(16);
/** Centre of the last `ragdoll here` block (LOCAL), so `ragdoll blast` / `launch` find the people. */
let block: THREE.Vector3 | null = null;
let blockOff = new THREE.Vector3();

/** Where the screen centre ray meets the world (LOCAL), else a point 40 m ahead on the ground. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  cam.updateMatrixWorld();
  _o.setFromMatrixPosition(cam.matrixWorld);
  cam.getWorldDirection(_d);
  let dist = -1;
  try {
    const hit = ctx.physics.raycast(_o, _d, 2000);
    if (hit) dist = hit.toi;
  } catch {
    dist = -1;
  }
  if (dist < 0) {
    for (let s = 5; s < 2000; s += 5) {
      out.copy(_o).addScaledVector(_d, s);
      if (out.y <= ctx.world.groundHeightAt(out.x, out.z)) {
        dist = s;
        break;
      }
    }
  }
  if (dist < 0) {
    out.copy(_o).addScaledVector(_d.setY(0).normalize(), 40);
    out.y = ctx.world.groundHeightAt(out.x, out.z);
    return out;
  }
  return out.copy(_o).addScaledVector(_d, dist);
}

/** The people's spot: the last `ragdoll here` block when it's within 250 m (and `here` wasn't overridden), else the crosshair. */
function target(ctx: GameContext, words: string[], out: THREE.Vector3): THREE.Vector3 {
  const off = ctx.origin.offset;
  if (!words.includes('crosshair') && block) {
    out.set(block.x + blockOff.x - off.x, block.y, block.z + blockOff.z - off.z);
    _o.setFromMatrixPosition(ctx.engine.camera.matrixWorld);
    if (out.distanceTo(_o) < 250) return out;
  }
  return crosshair(ctx, out);
}

function num(words: string[], key: string, def: number): number {
  const i = words.indexOf(key);
  if (i >= 0 && i + 1 < words.length) {
    const v = Number(words[i + 1]);
    if (Number.isFinite(v)) return v;
  }
  return def;
}

function command(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the ragdolls feature is off';
  const sub = (args[0] ?? 'status').toLowerCase();
  const words = args.slice(1).map((w) => w.toLowerCase());
  const plain = words.filter((w) => /^-?\d+(\.\d+)?$/.test(w)).map(Number);
  switch (sub) {
    case 'here': {
      const npcs = ctx.npcs;
      if (!npcs.holdBlock) return 'error: no pedestrians in this build';
      const n = Math.max(1, Math.min(120, Math.round(plain[0] ?? 30)));
      const dist = Math.max(4, Math.min(400, plain[1] ?? 15));
      const cam = ctx.engine.camera;
      cam.updateMatrixWorld();
      _o.setFromMatrixPosition(cam.matrixWorld);
      cam.getWorldDirection(_d);
      _d.y = 0;
      if (_d.lengthSq() < 1e-6) _d.set(0, 0, -1);
      _d.normalize();
      _p.copy(_o).addScaledVector(_d, dist + Math.sqrt(n) * 0.45);
      _p.y = ctx.world.groundHeightAt(_p.x, _p.z);
      const yaw = Math.atan2(_o.x - _p.x, _o.z - _p.z);
      const made = npcs.holdBlock(_p.x, _p.z, n, yaw);
      block = _p.clone();
      blockOff = ctx.origin.offset.clone();
      return made > 0 ? `ok: ${made} people standing in a block ${dist.toFixed(0)} m ahead (calm, ready to be hit)` : 'error: no free pedestrians';
    }
    case 'launch': {
      const npcs = ctx.npcs;
      if (!npcs.knockNearest) return 'error: no pedestrians in this build';
      const n = Math.max(1, Math.min(200, Math.round(plain[0] ?? 20)));
      const speed = Math.max(2, Math.min(RAG_CFG.capBlast, num(words, 'speed', 35)));
      target(ctx, words, _p);
      const k = npcs.knockNearest(_p, n, speed);
      return k > 0 ? `ok: launched ${k} people outward at ~${speed.toFixed(0)} m/s` : 'error: nobody standing near the crosshair (ragdoll here 30 first)';
    }
    case 'blast': {
      const radius = Math.max(2, Math.min(400, num(words, 'radius', plain[0] ?? 20)));
      // default: the pile lands inside the radius (≈ 16 m/s at 20 m), so a second `ragdoll blast` throws it again
      const speed = Math.max(2, Math.min(RAG_CFG.capBlast, num(words, 'speed', 8 + radius * 0.4)));
      target(ctx, words, _p);
      const people = ctx.npcs.ragdollBlast?.(_p, radius, speed) ?? 0;
      const bodies = sys.impulseAt(_p, radius, speed, 0.55);
      sys.showBlast(_p, radius);
      return `ok: ragdoll blast r=${radius.toFixed(0)} m at ${speed.toFixed(0)} m/s: ${people} people + ${bodies} lying bodies thrown`;
    }
    case 'bomb':
    case 'bombs':
    case 'stick': {
      // X04 charges on people's backs: they run off screaming, the crowd scatters, then `detonate` (timed: 5 s)
      const ex = ctx.features.explosives;
      if (!ex) return 'error: the explosives feature (X04) is off';
      const npcs = ctx.npcs;
      if (!npcs.peopleNear || !npcs.personFrame) return 'error: no pedestrians in this build';
      const n = Math.max(1, Math.min(12, Math.round(plain[0] ?? 3)));
      const kind = words.some((w) => w.startsWith('stick')) ? 'stickyBomb' : words.some((w) => w.startsWith('time')) ? 'timedBomb' : 'c4';
      target(ctx, words, _p);
      const k = npcs.peopleNear(_p.x, _p.z, 40, n, REFS);
      if (!k) return 'error: nobody standing near the crosshair (ragdoll here 30 first)';
      GLUE.alarm = !words.includes('calm');
      let stuck = 0;
      try {
        for (let j = 0; j < k; j++) {
          if (!npcs.personFrame(REFS[j], _M)) continue;
          // between the shoulder blades (torso frame: +Y up the spine, +Z out of the chest), facing back
          _q.set(0, 0.34, -0.13).applyMatrix4(_M);
          _n.set(0, 0.15, -1).transformDirection(_M);
          if (ex.place(kind, _q, _n)) stuck++;
        }
      } finally {
        GLUE.alarm = true;
      }
      const what = kind === 'c4' ? 'C4 bricks' : kind === 'timedBomb' ? 'timed bombs (5 s)' : 'sticky bombs';
      const then = kind === 'timedBomb' ? 'they go off by themselves' : `then: detonate ${kind === 'c4' ? 'c4' : 'sticky'}`;
      return stuck > 0 ? `ok: ${stuck} ${what} stuck on people's backs${words.includes('calm') ? '' : ' (they run off screaming, the crowd scatters)'}; ${then}` : 'error: X04 could not place the charges';
    }
    case 'freeze':
    case 'ice': {
      // X06 freeze without the bomb: bodies hold their pose as ice, standing people become statues
      const radius = Math.max(2, Math.min(300, num(words, 'radius', plain[0] ?? 25)));
      const seconds = Math.max(0.5, Math.min(60, num(words, 'seconds', plain[1] ?? 8)));
      target(ctx, words, _p);
      const bodies = sys.freezeWithin(_p, radius, seconds);
      const people = ctx.npcs.freezePeople?.(_p, radius, seconds, Math.round(num(words, 'max', 24))) ?? 0;
      return `ok: ice r=${radius.toFixed(0)} m for ${seconds.toFixed(1)} s: ${bodies} bodies held, ${people} people turning to statues (blast or ram them to shatter; \`ragdoll shatter\`)`;
    }
    case 'shatter':
    case 'thaw': {
      const shatter = sub === 'shatter';
      const radius = Math.max(1, Math.min(2000, num(words, 'radius', plain[0] ?? 400)));
      target(ctx, words, _p);
      const n = sys.thawWithin(_p, radius, shatter);
      return `ok: ${n} iced bodies ${shatter ? 'shattered' : 'thawed'}`;
    }
    case 'clear':
      sys.clear();
      return 'ok: every body handed back';
    case 'status':
    case 'stats':
      return JSON.stringify(sys.json());
    default:
      return 'error: ragdoll here [N] [dist] | launch [N] [speed V] | blast [radius R] [speed V] [crosshair] | bomb [N] [c4|timed|sticky] [calm] | freeze [radius R] [seconds S] [max N] | shatter [radius R] | thaw [radius R] | clear | status';
  }
}

registerAgentCommand(
  'ragdoll',
  command,
  'ragdoll here [N=30] [dist=15] (N calm people in a tight block ahead, ready to be hit) · ragdoll launch [N=20] [speed 35] (the N nearest people fly outward) · ragdoll blast [radius 20] [speed 16] [crosshair] (a pure ragdoll blast, no fire: at the last `here` block, else the crosshair; the pile lands inside the radius so a second blast throws it again) · ragdoll bomb [N=3] [c4|timed|sticky] [calm] (X04 charges stuck on the backs of the N people nearest the last `here` block / crosshair: they run off screaming and the crowd scatters; then `detonate`, timed ones go off in 5 s; the charges ride the bodies through the flight) · ragdoll freeze [radius 25] [seconds 8] [max 24] (X06 ice without the bomb: flying / lying bodies hold their pose, standing people become ice statues in a frost wave; any blast, a ragdoll blast or a car shatters them, else they crumple when it thaws) · ragdoll shatter [radius 400] / ragdoll thaw (end the ice now) · ragdoll clear · ragdoll status → {active, frozen, iced, launched, styles}',
  { feature: NAME },
);

registerAgentState(NAME, () => (sys ? sys.json() : null));

registerCodex({
  id: 'C03',
  title: 'Ragdolls',
  pitch: 'Every person flies, bounces and crumples for real, then gets back up.',
  category: 'People',
  feature: NAME,
  controls: {
    pc: 'Nothing to press: hit people with anything (car, blast, plane, another flying body). K = slow-mo makes it sing. They lie where they fell until the next blast throws the pile again, then they get up. A sticky bomb / C4 / timed bomb thrown at someone sticks to them: they run off screaming and it rides their body through the blast. A freeze bomb turns everyone in reach into ice statues (mid-flight too): ram or blast one and it shatters.',
    pad: 'Nothing to press: hit people with anything. SLOWMO button for bullet time. Throw a sticky bomb at someone: it stays on them. Freeze bomb = ice statues, ram them to shatter.',
    phone: 'Nothing to press: hit people with anything. ⏱ chip for slow-mo. Fewer bodies at once, same feel. Sticky bombs stick to people. Freeze bombs make ice statues.',
  },
  tryIt: 'become car; ragdoll here 40 120; autoslowmo on',
});
