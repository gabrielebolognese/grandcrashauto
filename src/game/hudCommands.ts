import type { GameContext, HudDensity, ReticleState } from './contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from './registry';

/**
 * U03 · Minimal cinematic HUD: commands, agent state, god item, Codex. Owner: T1.
 *   hud [full|minimal|clean]        → HUD density (settings.hudDensity); no word = report
 *   hud reticle dot|cross|lockbox [lock 0..1] [x y] | none → show the weapon reticle (filming / checks)
 *   hud shock                       → the HUD takes a hit (jolt + glass crack), as from a big blast nearby
 *   cinematic [on|off]              → letterbox + clean frame (owner 'agent'); no word = report
 */
let installed = false;
const DENSITIES: readonly HudDensity[] = ['full', 'minimal', 'clean'];

export function installHudCommands(ctx: GameContext): void {
  if (installed) return;
  installed = true;
  const density = () => ctx.settings.values.hudDensity;
  const ui = () => ctx.ui as typeof ctx.ui & { cinematicOwners?(): string[]; hudShock?(): void };

  registerAgentCommand(
    'hud',
    (args) => {
      const w = args[0];
      if (!w) return `hud ${density()} · cinematic ${ctx.ui.cinematic ? 'on' : 'off'}`;
      if ((DENSITIES as readonly string[]).includes(w)) {
        ctx.settings.set({ hudDensity: w as HudDensity });
        return `hud ${w}`;
      }
      if (w === 'reticle') {
        const kind = (args[1] ?? 'cross') as ReticleState['kind'];
        if (!['none', 'dot', 'cross', 'lockbox'].includes(kind)) return 'error: hud reticle dot|cross|lockbox [lock] [x y] | none';
        const nums = args.slice(2).map(Number).filter((n) => Number.isFinite(n));
        const r: ReticleState = { kind };
        if (kind === 'lockbox') r.lock = nums.length % 2 === 1 ? nums.shift()! : 1;
        if (nums.length >= 2) {
          r.x = nums[0];
          r.y = nums[1];
        }
        ctx.ui.setReticle(r);
        return `reticle ${kind}${r.lock !== undefined ? ` lock ${r.lock}` : ''}${r.x !== undefined ? ` at ${r.x} ${r.y}` : ''}`;
      }
      if (w === 'shock') {
        ui().hudShock?.();
        return 'hud shock';
      }
      return 'error: hud full|minimal|clean | reticle … | shock';
    },
    'hud [full|minimal|clean] — HUD density (minimal = fades while you fly / drive fast, clean = only the essentials); hud reticle dot|cross|lockbox [lock] [x y]|none; hud shock',
    { feature: 'ui' },
  );

  registerAgentCommand(
    'cinematic',
    (args) => {
      const w = args[0];
      if (w === 'on' || w === 'off') {
        ctx.ui.setCinematic('agent', w === 'on');
        return `cinematic ${w}`;
      }
      if (!w) return `cinematic ${ctx.ui.cinematic ? 'on' : 'off'} · owners ${ui().cinematicOwners?.().join(' ') || '-'}`;
      return 'error: cinematic on|off';
    },
    'cinematic [on|off] — letterbox bars + a clean frame (every HUD layer fades); the director, replays, nukes and big slow-mo moments do it on their own',
    { feature: 'ui', aliases: ['letterbox'] },
  );

  registerAgentState('hud', () => ({
    density: density(),
    cinematic: !!ctx.ui.cinematic,
    owners: ui().cinematicOwners?.() ?? [],
  }));

  registerGodItem({
    id: 'core.hudDensity', tab: 'world', section: 'Screen', label: 'HUD', icon: '🎬', feature: 'core', kind: 'choice',
    options: [
      { value: 'full', label: 'Full' },
      { value: 'minimal', label: 'Minimal' },
      { value: 'clean', label: 'Clean' },
    ],
    get: () => density(),
    set: (v) => {
      if ((DENSITIES as readonly string[]).includes(String(v))) ctx.settings.set({ hudDensity: String(v) as HudDensity });
    },
    command: 'hud clean',
  });

  registerCodex({
    id: 'core.cleanScreen', title: 'Clean screen', category: 'Basics', feature: 'core',
    pitch: 'The HUD gets out of the way: it fades while you fly and vanishes for the big shots.',
    controls: {
      pc: 'F8 hides every button · god menu → World → HUD (Full / Minimal / Clean) · any key brings it back',
      pad: 'any button shows the HUD for 3 s · hold View to see all of it',
      phone: 'tap empty screen to show the controls · ☰ GOD and MAP never fade away',
    },
    tryIt: 'hud minimal; fly airliner agl 400; wait 4; cinematic on; tail',
  });
}
