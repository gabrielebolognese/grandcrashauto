/**
 * P02 · SHOOT DOWN (T7). In a fighter jet, put any plane under your nose (or tap it on the map) and press L: the
 * autopilot converts onto its tail, brakes into a firing slot 250 m behind it, a CINE shot, then YOUR CONTROLS with the
 * target locked. The intercept lives in src/missiles/Intercept.ts (MissileSystem.shootDown / interceptor); this
 * feature is the cockpit side (diamond, keys, phone button, letterbox, callouts) + commands, Codex and agent state.
 * See docs/part4/P02.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { MissileSystem } from '../../missiles/MissileSystem';
import { JET_TYPES, type JetTypeId } from '../../plane/types';
import { ShootdownSystem } from './Shootdown';
import { len2 } from '../../core/math';

const NAME = 'shootdown';

let sys: ShootdownSystem | null = null;
/** The god item's onPress has no ctx argument: create() keeps one. */
let sysCtx: GameContext | null = null;
registerFeature({
  name: NAME, ids: ['P02'], slot: 'postCamera',
  create: (ctx) => {
    sysCtx = ctx;
    return (sys = new ShootdownSystem(ctx));
  },
});

const msOf = (ctx: GameContext) => (ctx.missiles as MissileSystem | undefined) ?? null;

/** Where "you" are for "nearest": the flown plane, else the camera. */
const myPos = (ctx: GameContext) => (ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.state.position : ctx.engine.camera.position);

function nearest(ctx: GameContext, pred: (p: SkyPlane) => boolean = () => true): SkyPlane | null {
  const ms = msOf(ctx);
  if (!ms) return null;
  const me = myPos(ctx);
  let best: SkyPlane | null = null, bd = Infinity;
  for (const p of ms.traffic.planes) {
    if (p.hit || !pred(p)) continue;
    const d = p.pos.distanceTo(me);
    if (d < bd) {
      bd = d;
      best = p;
    }
  }
  return best;
}

/** The agent's own autopilot holds / latched sticks would read as "pilot input" and cancel the intercept: drop them. */
function handOver(ctx: GameContext): void {
  for (const c of ['ap off', 'release']) {
    try {
      if (ctx.commands.has(c.split(' ')[0])) ctx.commands.exec(c);
    } catch {
      /* no agent */
    }
  }
}

/** TRY IT setup: a Viper 1,800 m up, 5 km behind and 1 km beside an airliner (else any plane), the diamond on it. */
function setup(ctx: GameContext, type: JetTypeId): string {
  const ms = msOf(ctx);
  if (!ms) return 'error: no sky traffic';
  if (ctx.game.state === 'paused') ctx.game.resume();
  else if (ctx.game.state !== 'driving') ctx.game.play();
  const p = nearest(ctx, (q) => q.type === 'airliner') ?? nearest(ctx, (q) => q.type === 'jumbo') ?? nearest(ctx);
  if (!p) return 'error: no sky traffic yet — try again in a second';
  let fx = p.vel.x, fz = p.vel.z;
  const fl = len2(fx, fz);
  if (fl < 5) {
    fx = Math.sin(p.yaw);
    fz = Math.cos(p.yaw);
  } else {
    fx /= fl;
    fz /= fl;
  }
  const x = p.pos.x - fx * 5000 - fz * 1000, z = p.pos.z - fz * 5000 + fx * 1000;
  const g = ms.groundAt(x, z);
  const agl = Math.max(300, p.pos.y - g);
  const speed = Math.max(200, p.vel.length() + 60);
  const P = ctx.planes;
  if (ctx.game.mode !== 'plane') {
    const C = ctx.control as unknown as { becomeNow?: (id: string, o?: { agl?: number; speed?: number }) => string };
    if (C.becomeNow) C.becomeNow(`plane.${type}`, { agl, speed });
    else void ctx.control.become(`plane.${type}`, { agl, speed });
  }
  if (ctx.walker.active) ctx.walker.stop();
  ms.interceptor.stop('', true);
  P.spawnAir?.(type, x, z, agl, fx, fz, speed);
  ms.interceptor.designated = p.id;
  ms.interceptor.designatedT = 0;
  if (sys) sys.cand = p.id;
  return `${type} ${Math.round(p.pos.y)} m up, 5 km behind and 1 km beside the ${p.name.split(' · ')[0]} (#${p.id}) — the diamond is on it: L (or "shootdown") flies you onto its tail`;
}

registerAgentCommand(
  'shootdown',
  (args, _raw, ctx) => {
    const ms = msOf(ctx);
    if (!ms?.shootDown) return 'error: no sky traffic';
    const w = args;
    const wi = w.indexOf('with');
    const tw = wi >= 0 ? w[wi + 1] ?? '' : '';
    const type = (JET_TYPES as readonly string[]).includes(tw) ? (tw as JetTypeId) : undefined;
    if (wi >= 0 && !type) return 'error: with viper | hammerhead | wraith';
    const si = w.indexOf('slot');
    const slot = si >= 0 ? parseFloat(w[si + 1] ?? '') : NaN;
    const k = w[0] ?? '';
    if (k === 'off' || k === 'cancel' || k === 'stop') return ms.shootDown(null);
    if (k === 'setup' || k === 'try') return setup(ctx, type ?? 'viper');
    let id: number;
    if (k === 'nearest' || k === '' || k === 'with' || k === 'slot') {
      const cand = sys?.cand ?? null;
      const p = k === '' && cand !== null ? ms.interceptor.target(cand) : nearest(ctx);
      if (!p) return 'error: no sky plane to shoot down yet ("traffic" lists them)';
      id = p.id;
    } else if (k === 'halcyon' || k === 'carrier') {
      // N02-b: the nearest Halcyon → a firing slot behind (and outboard of) its first healthy fan pod
      const cam = ctx.engine.camera.position;
      let best: { id: number; d: number } | null = null;
      for (const t of ms.interceptor.externals([])) {
        if (t.hit) continue;
        const d = t.look.distanceTo(cam);
        if (!best || d < best.d) best = { id: t.id, d };
      }
      if (!best) return 'error: no Halcyon to shoot down (halcyon spawn here)';
      id = best.id;
    } else {
      id = parseInt(k.replace('#', ''), 10);
      if (!Number.isFinite(id)) return 'error: shootdown nearest | <plane #> | off | setup [with viper|hammerhead|wraith] [slot <m>]';
    }
    handOver(ctx);
    return ms.shootDown(id, { type, slot: Number.isFinite(slot) ? slot : undefined });
  },
  'shootdown nearest | <plane #> | halcyon | off | setup [with viper|hammerhead|wraith] [slot <m>] — SHOOT DOWN: the jet\'s autopilot converts onto the plane\'s tail, brakes into a firing slot 250 m behind it, a CINE shot, then YOUR CONTROLS with it locked (30–60 s). From the car / on foot you arrive in a jet 4 km behind it. "setup" = the Codex demo (5 km behind an airliner, diamond on it). "halcyon" = the nearest Halcyon flying carrier: a slot behind and outboard of its first healthy fan pod, the pod locked at the handover',
  { feature: NAME, aliases: ['intercept'] },
);

registerAgentState('intercept', (ctx) => {
  const ms = msOf(ctx);
  if (!ms) return null;
  const I = ms.interceptor;
  const cand = sys?.cand ?? null;
  if (!I.active) return { phase: 'off', candidate: cand, designated: I.designated, kills: sys?.kills ?? 0 };
  return {
    phase: I.phase, targetId: I.id, target: I.name, range: Math.round(I.range), slotErr: Math.round(I.slotErr),
    dv: +I.dv.toFixed(1), e: Math.round(I.lastE), t: +I.t.toFixed(1), slot: I.S, slow: I.slow,
    autopilot: ctx.planes.autopilotOn ?? false, cineT: I.phase === 'cine' ? +I.cineT.toFixed(2) : undefined,
    handT: I.phase === 'yours' ? +I.handT.toFixed(1) : undefined, lock: ctx.weapons?.lock.locked ?? false, kills: sys?.kills ?? 0,
  };
});

registerCodex({
  id: 'P02',
  title: 'Shoot down',
  pitch: 'Pick any plane, the jet flies you onto its tail, then it\'s yours to kill.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Look at a plane (diamond, < 25 km) · L = SHOOT DOWN / cancel (a civil plane becomes a Viper) · V = next plane · any stick = take over (L resumes) · after YOUR CONTROLS: mouse / J fire, I alt',
    pad: 'In a jet: D-pad ← = SHOOT DOWN / cancel · hold D-pad ← = next plane · move the stick = take over · RB fire, LB alt',
    phone: 'SHOOT DOWN (right column, shows the marked plane + distance; tap again = cancel; long press = next plane) · map: tap a sky plane → ✈ Shoot down (from the car or on foot too)',
  },
  actions: ['jet.shootDown', 'jet.shootDownPad'],
  tryIt: 'fly viper agl 1800 speed 250; wait 1; shootdown setup',
});

registerGodItem({
  id: 'shootdown.nearest', tab: 'weapons', section: 'Jets', label: 'SHOOT DOWN the nearest plane', icon: '🎯', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = sysCtx;
    if (!ctx) return;
    const p = nearest(ctx);
    const r = p ? msOf(ctx)?.shootDown(p.id) ?? 'error: no sky traffic' : 'error: no sky plane yet';
    ctx.events.emit('toast', { text: r.replace(/^error: /, ''), ms: 2200 });
  },
  command: 'shootdown nearest',
});

