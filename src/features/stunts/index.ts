/**
 * R05 · Stunt ramps everywhere (feature `stunts`, slot preVehicle, `ctx.features.stunts`).
 * Country kickers + stunt-park pads are placed by the road network (src/highway/net/features.ts, PURE); the parks'
 * meshes / colliders / loop assist, aimed launch ramps (gen.ts solver), rigged ramps and the commands live here.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { playerPose } from '../../game/coreCommands';
import type { Highways } from '../../highway/Highways';
import { countryStuntStats } from '../../highway/net/features';
import { leaveFlatWorld } from '../../world/flat';
import { AIM, LAYOUT, type AimedRamp } from './gen';
import { StuntsSystem, type RampInfo } from './Stunts';
import { len2 } from '../../core/math';

const NAME = 'stunts';
let sys: StuntsSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['R05'],
  slot: 'preVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new StuntsSystem(ctx);
    ctx.features.stunts = sys;
    return sys;
  },
});

const hwOf = (ctx: GameContext): Highways | null => (ctx.highways as unknown as Highways | undefined) ?? null;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const heading = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
const ICON: Record<RampInfo['kind'], string> = { kicker: '⛰️', mega: '🚀', park: '🌀', aimed: '🎯' };

function me(ctx: GameContext): { ax: number; az: number } {
  const p = playerPose(ctx);
  return { ax: p.position.x + ctx.origin.offset.x, az: p.position.z + ctx.origin.offset.z };
}

/** At full cover: the car at an ABSOLUTE point (y absolute), facing (dx, dz), at speed. */
function placeCar(ctx: GameContext, ax: number, ay: number, az: number, dx: number, dz: number, speed: number): void {
  leaveFlatWorld(ctx);
  const o = ctx.origin.offset;
  const yaw = Math.atan2(dx, dz);
  const hd = blankHandoff();
  hd.position.set(ax - o.x, ay, az - o.z);
  hd.yaw = yaw;
  hd.grounded = true;
  hd.agl = 0;
  hd.velocity.set(Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed);
  ctx.control.place(hd);
  ctx.fx.clearAll();
}

function enterCar(ctx: GameContext): void {
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
}

/** Run `go` once behind the fade (with a timer fallback when no fade runs). */
function behindFade(ctx: GameContext, go: () => void): void {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    try {
      go();
    } catch (err) {
      console.error('[stunts] ramp placement failed', err);
    }
  };
  ctx.ui.fade(once);
  window.setTimeout(once, 1500);
}

// ───────────────────────────── commands ─────────────────────────────
function cmdRamps(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: stunts not ready';
  if (args[0] === 'reset') return `ramps reset: ${sys.resetRamps()} rigged ramp(s) stand again`;
  const n = Math.max(1, Math.min(30, parseInt(args.find((a) => /^\d/.test(a)) ?? '10', 10)));
  const { ax, az } = me(ctx);
  const L = sys.list(ax, az, n);
  const lines = [`ramps near you (${L.length}; kinds: kicker = roadside kicker, mega = highway mega jump, park = stunt park (loop, half-pipe, corkscrew, step-up), aimed = launch ramp aimed at a landmark):`];
  for (const r of L) {
    const extra = r.kind === 'aimed' ? ` → ${r.target}${r.rigged ? ' · RIGGED' : ''}` : '';
    lines.push(`${ICON[r.kind]} ${r.kind} · ${r.id}${extra} · ${km(r.d)} away · heading ${heading(r.dx, r.dz)}°`);
  }
  if (!L.length) lines.push('none known yet (country roads stream in around you; aimed ramps are solved for landmarks within 6.5 km)');
  const la = sys.lastAimed;
  lines.push(la ? `last aimed launch: ${la.target} · ${la.bullseye ? 'bullseye' : 'missed'} · landed ${la.dist} m from it · ${la.airS} s in the air` : 'last aimed launch: none yet');
  return lines.join('\n');
}

function speedArg(args: string[], d: number): number {
  const i = args.indexOf('speed');
  const v = i >= 0 ? parseFloat(args[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? Math.max(0, Math.min(150, v)) : d;
}

function cmdRamp(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: stunts not ready';
  const S = sys;
  const what = (args[0] ?? 'nearest').toLowerCase();
  // P05's Atlas rear ramp kept its words (`ramp open|close`): heli registers it as `heliramp`
  if (what === 'open' || what === 'close' || what === 'up' || what === 'down') return ctx.commands.run(`heliramp ${args.join(' ')}`);
  if (what === 'reset') return `ramps reset: ${S.resetRamps()} rigged ramp(s) stand again`;
  const { ax, az } = me(ctx);
  const all = S.list(ax, az, 400);
  const parkKinds = ['loop', 'halfpipe', 'half-pipe', 'corkscrew', 'park', 'stepup', 'step-up'];
  // ── aimed / rigged (solve now when none is known)
  if (what === 'aimed' || what === 'rigged' || what.startsWith('aim-')) {
    let pick: AimedRamp | null = null;
    const want = (r: AimedRamp) => (what === 'rigged' ? r.rigged : what.startsWith('aim-') ? r.id === what : true);
    const near = (list: readonly AimedRamp[]) => {
      let best: AimedRamp | null = null, bd = Infinity;
      for (const r of list) {
        if (!want(r)) continue;
        const d = len2(r.toeX - ax, r.toeZ - az);
        if (d < bd) {
          bd = d;
          best = r;
        }
      }
      return best;
    };
    pick = near(S.known);
    if (!pick) {
      S.solveNow(ax, az, what === 'rigged' ? 12 : 4);
      pick = near(S.known);
    }
    if (!pick) return what === 'rigged' ? 'error: no rigged ramp solved near you (1 aimed ramp in 5 is rigged: try `ramp aimed`, or teleport elsewhere)' : 'error: no aimed ramp near you (no landmark / wonder within 6.5 km with a clear 600 m run-up: teleport elsewhere)';
    const r = pick;
    const speed = speedArg(args, 60);
    enterCar(ctx);
    behindFade(ctx, () => {
      S.ensureAim(r);
      const d = AIM.len + 420 - AIM.len; // 500 m before the lip
      placeCar(ctx, r.toeX - r.dx * d, r.toeY + r.grade * d + 0.9, r.toeZ - r.dz * d, r.dx, r.dz, speed);
    });
    return `launching at ${r.target.name} (${r.target.label}) · ramp ${r.id}${r.rigged ? ' · RIGGED (the ramp blows up behind you)' : ''} · car 500 m before the lip at ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h) · run-up refills turbo · predicted flight ${km(r.range)} / ${r.flightT.toFixed(1)} s, aim assist on · lip ${km(len2(r.lipX - ax, r.lipZ - az))} from you`;
  }
  // ── stunt park pieces
  if (parkKinds.includes(what) || what.startsWith('park:')) {
    const info = what.startsWith('park:') ? all.find((r) => r.id === what) : all.find((r) => r.kind === 'park');
    const pk = info ? S.park(info.id) : null;
    if (!info || !pk) return 'error: no stunt park routed near you (they sit beside country roads, ~1 per 26 km of road: `ramps` lists them, or drive on)';
    const kind = what === 'half-pipe' ? 'halfpipe' : what === 'step-up' ? 'stepup' : what.startsWith('park:') ? 'loop' : what;
    const spot: Record<string, [number, number, number]> = {
      loop: [LAYOUT.loop.u - 90, LAYOUT.loop.v0, 25],
      park: [LAYOUT.loop.u - 90, LAYOUT.loop.v0, 25],
      halfpipe: [LAYOUT.half.u0 - 10, LAYOUT.half.v, 16],
      corkscrew: [LAYOUT.half.u1 + 1, LAYOUT.cork.v, 22],
      stepup: [LAYOUT.slab.u0 + 6, LAYOUT.step.v, 20],
    };
    const [u, v, sp] = spot[kind] ?? spot.loop;
    const speed = speedArg(args, sp);
    enterCar(ctx);
    behindFade(ctx, () => {
      S.ensurePark(pk);
      placeCar(ctx, pk.ox + u * pk.ux - v * pk.uz, pk.y + 0.9, pk.oz + u * pk.uz + v * pk.ux, pk.ux, pk.uz, speed);
    });
    return `stunt park ${pk.id} · ${kind} run-in at ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h)${kind === 'loop' ? ' · the loop needs ≥ 17 m/s (assisted above that)' : ''} · ${km(info.d)} from you`;
  }
  // ── kickers / mega jumps / an id / nearest
  const info = what === 'nearest' ? all[0] : what === 'kicker' || what === 'mega' ? all.find((r) => r.kind === what) : all.find((r) => r.id === what);
  if (!info) return `error: no ${what === 'nearest' ? 'ramp' : what} known near you (\`ramps\` lists them)`;
  if (info.kind === 'aimed') return cmdRamp([info.id, ...args.slice(1)], _raw, ctx);
  if (info.kind === 'park') return cmdRamp([info.id, ...args.slice(1)], _raw, ctx);
  const hw = hwOf(ctx);
  if (!hw) return 'error: no road network';
  const speed = speedArg(args, info.kind === 'mega' ? 60 : 42);
  const back = info.kind === 'mega' ? 500 : 110;
  enterCar(ctx);
  behindFade(ctx, () => {
    const x = info.ax - info.dx * back, z = info.az - info.dz * back;
    const near = hw.nearestRoad(x, z, 60);
    const o = ctx.origin.offset;
    hw.debugFlush(1500, x - o.x, z - o.z);
    const y = near ? hw.roadY(near.r, near.s, near.l) : ctx.world.groundHeightAt(x - o.x, z - o.z);
    placeCar(ctx, x, y + 0.9, z, info.dx, info.dz, speed);
  });
  return `${info.kind} ${info.id} · car ${back} m before it at ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h) · ${km(info.d)} from you`;
}

registerAgentCommand('ramps', cmdRamps, 'ramps [n] | ramps reset · nearest ramps: id, kind (kicker / mega / park / aimed), target, distance + the last aimed launch (bullseye or the miss distance)', { feature: NAME });
registerAgentCommand(
  'ramp',
  cmdRamp,
  'ramp <id|nearest|kicker|mega|loop|halfpipe|corkscrew|stepup|park|aimed|rigged|reset> [speed N] · the car on the run-up, aligned, at N m/s (aimed: 500 m before the lip, default 60; the run-up refills turbo, the flight is aim-assisted onto the target) · ramp open|close = the Atlas helicopter rear ramp (heliramp)',
  { feature: NAME },
);

registerAgentState('ramps', () => (sys ? { ...sys.state(), country: { ...countryStuntStats } } : null));

// ───────────────────────────── places ─────────────────────────────
registerPlace((ctx) => {
  if (!sys) return [];
  const { ax, az } = me(ctx);
  const out: PlaceDef[] = [];
  for (const r of sys.list(ax, az, 60)) {
    if (r.kind === 'park') {
      const pk = sys.park(r.id);
      if (!pk) continue;
      const u = LAYOUT.loop.u - 90, v = LAYOUT.loop.v0;
      out.push({ id: `ramp-${r.id.replace(/[^a-z0-9_-]/gi, '_')}`, name: 'Stunt park (loop)', icon: '🌀', category: 'road', feature: NAME, ax: pk.ox + u * pk.ux - v * pk.uz, az: pk.oz + u * pk.uz + v * pk.ux, ay: pk.y + 1, yaw: Math.atan2(pk.ux, pk.uz), blurb: 'Loop, half-pipe, corkscrew, step-up and kickers beside a country road', arrive: { speed: 22, heading: heading(pk.ux, pk.uz) } });
    }
  }
  for (const r of sys.known.slice(0, 16)) {
    const d = 420;
    out.push({ id: `ramp-${r.id.replace(/[^a-z0-9_-]/gi, '_')}`, name: `Launch ramp → ${r.target.name}`, icon: '🎯', category: 'road', feature: NAME, ax: r.toeX - r.dx * d, az: r.toeZ - r.dz * d, ay: r.toeY + r.grade * d + 1, yaw: r.yaw, blurb: `${r.rigged ? 'RIGGED · ' : ''}aimed ${km(r.range)} at the ${r.target.label.toLowerCase()}`, arrive: { speed: 60, heading: heading(r.dx, r.dz) } });
  }
  return out;
});

// ───────────────────────────── god menu + Codex ─────────────────────────────
const run = (cmd: string) => void gctx?.commands.run(cmd);
registerGodItem({ id: 'stunts.aimed', tab: 'world', section: 'Stunt ramps', label: 'Launch ramp aimed at a landmark (306 km/h)', icon: '🎯', feature: NAME, kind: 'button', onPress: () => run('ramp aimed speed 85'), command: 'ramp aimed speed 85' });
registerGodItem({ id: 'stunts.rigged', tab: 'world', section: 'Stunt ramps', label: 'Rigged launch ramp (it blows up behind you)', icon: '💣', feature: NAME, kind: 'button', onPress: () => run('ramp rigged speed 85'), command: 'ramp rigged speed 85' });
registerGodItem({ id: 'stunts.loop', tab: 'world', section: 'Stunt ramps', label: 'Stunt park: the 14 m loop', icon: '🌀', feature: NAME, kind: 'button', onPress: () => run('ramp loop speed 25'), command: 'ramp loop speed 25' });
registerGodItem({ id: 'stunts.halfpipe', tab: 'world', section: 'Stunt ramps', label: 'Stunt park: half-pipe', icon: '🛹', feature: NAME, kind: 'button', onPress: () => run('ramp halfpipe speed 17'), command: 'ramp halfpipe speed 17' });
registerGodItem({ id: 'stunts.kicker', tab: 'world', section: 'Stunt ramps', label: 'Nearest roadside kicker', icon: '⛰️', feature: NAME, kind: 'button', onPress: () => run('ramp kicker speed 45'), command: 'ramp kicker speed 45' });
registerGodItem({ id: 'stunts.reset', tab: 'world', section: 'Stunt ramps', label: 'Rebuild blown-up ramps', icon: '🔁', feature: NAME, kind: 'button', onPress: () => run('ramps reset'), command: 'ramps reset' });

registerCodex({
  id: 'R05',
  title: 'Stunt ramps everywhere',
  pitch: 'Loops, half-pipes and ramps aimed at wonders. Kickers in shoulder pockets on country roads, stunt parks with a 14 m loop, and 20 m launch ramps aimed at landmarks (one in five is rigged to blow).',
  category: 'Roads',
  feature: NAME,
  controls: { pc: 'Shift turbo · Q / E barrel rolls in the air', pad: 'BOOST turbo · bumpers barrel rolls', phone: 'TURBO · BARREL ROLL (appears in the air)' },
  tryIt: `ramp aimed speed 85`,
});
