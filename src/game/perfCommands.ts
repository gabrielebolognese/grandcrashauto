import type { PerfSummary } from '../core/Perf';
import { PerfHud } from '../ui/debug/PerfHud';
import type { GameContext } from './contracts';
import { registerAgentCommand, registerAgentState } from './registry';

/**
 * Z01 · The `perf` command (gca language, developer tool) and the ?perfhud overlay switch. Owner: T1.
 *   perf               → p50 / p95 summary + top systems (text)
 *   perf start | stop  → recording on / off (on by default with ?perf ?perfhud ?debug)
 *   perf reset         → new measurement window (warm up, reset, measure, read: scripts/perf/suite.mjs)
 *   perf show | hide   → the live graph overlay (PerfHud)
 *   perf json          → the whole summary as JSON (= gca.perf())
 *   perf hitches [n]   → Z02: the last n hitch records (frame > 33 ms; phones 50) with their culprit
 *   perf marks         → Z02: the last perf marks (explosions, origin shifts, commands, Become…)
 *   perf shift         → Z02: what the last floating-origin shift cost, part by part
 */

let hud: PerfHud | null = null;
let installed = false;

/** Show / hide the live graph (creates it on first use; showing also starts recording). */
export function showPerfHud(ctx: GameContext, on: boolean): boolean {
  if (on) {
    ctx.perf.start();
    hud ??= new PerfHud(ctx);
    hud.show(true);
  } else hud?.show(false);
  return !!hud?.visible;
}

export function perfHudVisible(): boolean {
  return !!hud?.visible;
}

/** gca.perf(): the summary (also `perf json`). */
export function perfSummary(ctx: GameContext): PerfSummary {
  return ctx.perf.summary();
}

export function installPerfCommands(): void {
  if (installed) return;
  installed = true;
  registerAgentCommand(
    'perf',
    perfCmd,
    'perf [start | stop | reset | show | hide | json | hitches [n] | marks | shift] · developer tool: frame time, JS ms per system / feature, draw calls, triangles, bodies (p50 / p95). "perf" alone = the summary, show = live graph, hitches = the last stutters with their culprit (shader, GC, physics, upload or the system / feature), shift = what the last origin shift cost (if frames stutter, report "perf hitches" with the scene)',
  );
  registerAgentState('perf', (ctx) => {
    const p = ctx.perf;
    if (!p.enabled || !p.count) return { on: p.enabled };
    return { on: true, frameMs: round1(p.last(p.frameMs)), jsMs: round1(p.last(p.jsMs)), calls: p.last(p.calls), hud: perfHudVisible(), hitches: p.hitchCount };
  });
}

function perfCmd(args: string[], _raw: string, ctx: GameContext): string {
  const p = ctx.perf;
  switch (args[0] ?? '') {
    case '':
    case 'summary':
      return p.text();
    case 'start':
    case 'on':
      p.start();
      return 'perf: recording ("perf" reads it, "perf reset" starts a new window)';
    case 'stop':
    case 'off':
      p.stop();
      return 'perf: stopped';
    case 'reset':
      p.reset();
      p.start();
      return 'perf: new window';
    case 'show':
    case 'hud':
      showPerfHud(ctx, true);
      return 'perf: live graph on (top-left; "perf hide")';
    case 'hide':
      showPerfHud(ctx, false);
      return 'perf: live graph off';
    case 'json':
      return JSON.stringify(p.summary());
    case 'hitches':
    case 'hitch': {
      const n = Math.max(1, Math.min(64, parseInt(args[1] ?? '12', 10) || 12));
      return [`hitches: ${p.hitchCount} in this window${p.enabled ? '' : ' (perf off: "perf start")'}`, ...p.hitchLines(n)].join('\n');
    }
    case 'marks':
      return p.marks(16).join('\n') || 'no marks yet';
    case 'shift': {
      const c = ctx.origin.lastCost;
      if (!c) return 'no origin shift yet (they happen every ~2 km)';
      return `origin shift ${c.total} ms (budget 8) · bodies ${c.bodies} (${c.bodyCount}) · colliders ${c.colliders} (${c.colliderCount} parentless) · scene ${c.scene} · CityData ${c.data} · listeners ${c.listeners}: ${c.top.map((x) => `${x[0]} ${x[1]}`).join(', ')}`;
    }
    default:
      return 'error: perf [start | stop | reset | show | hide | json | hitches [n] | marks | shift]';
  }
}

const round1 = (v: number) => Math.round(v * 10) / 10;
