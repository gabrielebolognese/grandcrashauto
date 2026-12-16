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
    'perf [start | stop | reset | show | hide | json] · developer tool: frame time, JS ms per system / feature, draw calls, triangles, bodies (p50 / p95). "perf" alone = the summary, show = live graph (if frames stutter, report "perf" with the scene)',
  );
  registerAgentState('perf', (ctx) => {
    const p = ctx.perf;
    if (!p.enabled || !p.count) return { on: p.enabled };
    return { on: true, frameMs: round1(p.last(p.frameMs)), jsMs: round1(p.last(p.jsMs)), calls: p.last(p.calls), hud: perfHudVisible() };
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
    default:
      return 'error: perf [start | stop | reset | show | hide | json]';
  }
}

const round1 = (v: number) => Math.round(v * 10) / 10;
