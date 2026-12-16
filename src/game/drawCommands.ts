import { auditFrame, auditOwnerText, auditText, type AuditReport } from '../core/drawAudit';
import { poolStats } from '../core/InstancedPool';
import { sharedMaterialStats } from '../core/materials';
import { setXray, xrayOn } from '../ui/debug/xray';
import type { GameContext } from './contracts';
import { registerAgentCommand, registerAgentState } from './registry';

/**
 * Z03 · Draw-call audit commands (developer tools, not in the stable video-maker contract). Owner: T1.
 *   draws [n] [tris]   → one audited frame: top n owners (draws / tris / shadow / programs) + flags
 *   draws <owner>      → that owner in detail: what draws (object paths), its flags
 *   draws flags        → only the flags (instance me, merge me, share me, casters, budgets, untagged)
 *   draws json         → the whole report as JSON (scripts/perf/audit.mjs)
 *   xray [on|off]      → the audit as a look: tinted by owner, labels, red boxes = instance me (also ?xray)
 */

let installed = false;
let last: AuditReport | null = null;

/** The last audit (debug panel). */
export function lastAudit(): AuditReport | null {
  return last;
}

/** Audit one frame now (debug panel, commands). */
export function runAudit(ctx: GameContext): AuditReport {
  last = auditFrame(ctx);
  return last;
}

function poolLine(): string {
  const p = poolStats();
  const m = sharedMaterialStats();
  return `InstancedPool: ${p.pools} pool${p.pools === 1 ? '' : 's'} · ${p.instances} / ${p.capacity} instances · shared materials ${m.count}`;
}

export function installDrawCommands(): void {
  if (installed) return;
  installed = true;
  registerAgentCommand(
    'draws',
    (args, _raw, ctx) => {
      const a = args.map((x) => x.toLowerCase());
      if (a[0] === 'json') return JSON.stringify(runAudit(ctx));
      const r = runAudit(ctx);
      if (a[0] === 'flags') return r.flags.length ? r.flags.map((f) => `[${f.kind}] ${f.owner}: ${f.text}${f.objects?.length ? ` (e.g. ${f.objects.slice(0, 3).join(' · ')})` : ''}`).join('\n') : 'no flags: every kind is drawn once per LOD';
      if (a[0] && !/^\d+$/.test(a[0]) && a[0] !== 'tris') return auditOwnerText(r, a[0]);
      const n = Math.max(1, Math.min(200, parseInt(a.find((x) => /^\d+$/.test(x)) ?? '30', 10)));
      return `${auditText(r, n, a.includes('tris') ? 'tris' : 'draws')}\n${poolLine()}`;
    },
    'draws [n] [tris] | <owner> | flags | json · developer tool (Z03): audits ONE frame: draw calls / triangles / shadow draws / shader programs per owner (the feature or module that added it) + flags: "instance me" (the same mesh drawn ≥ 4× separately), "merge me", "share me" (identical materials), too many shadow casters, owners over their draw budget, untagged objects',
    { aliases: ['drawaudit'] },
  );
  registerAgentCommand(
    'xray',
    (args, _raw, ctx) => {
      const w = (args[0] ?? '').toLowerCase();
      const on = w === 'on' ? true : w === 'off' ? false : !xrayOn();
      setXray(ctx, on);
      return on ? 'x-ray on: every object tinted by its draw-call owner, labels = draws per owner, red boxes = should be instanced ("xray off")' : 'x-ray off';
    },
    'xray [on | off] · developer tool (Z03): the draw audit as a look: every object tinted by owner, its draw count floating over it, red boxes around meshes that should be instanced (doubles draws while on; also ?xray)',
  );
  registerAgentState('draws', () => (last ? { at: last.at.slice(11, 19), main: last.mainDraws, shadow: last.shadowDraws, flags: last.flags.length, top: last.byOwner[0]?.owner ?? '', xray: xrayOn() } : { xray: xrayOn() }));
}
