import type { GameContext } from './contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from './registry';

/**
 * Z05 · The physics budget's commands, agent state, god-menu button and Codex page. Owner: T1.
 *   bodies            → the counters (awake / asleep / frozen / tracked per owner, step ms, guard); also `physics stats`
 *   cleanup [owner]   → removes what can be removed (wrecks / graveyards of owners that support it) for a clean take
 */

let installed = false;

export function cleanupWorld(ctx: GameContext, owner?: string): string {
  const n = ctx.physicsBudget.cleanup(owner, ctx.events);
  if (!owner) ctx.fx.clearAll(); // fires and smoke of what was just removed
  ctx.physics.pruneTags(); // Z08: tags of colliders the owners removed straight through Rapier
  const s = ctx.physicsBudget.stats;
  return `cleanup${owner ? ` ${owner}` : ''}: ${n} bodies removed by the budget (+ owners' own wrecks) · now ${s.active} awake · ${s.frozen} frozen · ${s.total} tracked`;
}

export function installPhysicsCommands(ctx: GameContext): void {
  if (installed) return;
  installed = true;
  registerAgentCommand(
    'bodies',
    (args, _raw, c) => (args[0] === 'json' ? JSON.stringify(c.physicsBudget.stats) : c.physicsBudget.report()),
    'bodies [json] · the physics budget: awake bodies vs the quality cap, asleep, frozen (settled wrecks turned static: they stay for the session), tracked per owner, physics step ms (p95) and the death-spiral guard (also "physics stats")',
    { aliases: ['physics-stats'] },
  );
  registerAgentCommand(
    'cleanup',
    (args, _raw, c) => cleanupWorld(c, args[0]),
    'cleanup [owner] · removes wrecks and frozen rubble for a clean take (they otherwise stay in the world for the whole session) and clears fires / smoke; with an owner only that feature\'s bodies',
    { aliases: ['clean'] },
  );
  registerAgentState('physics', (c) => {
    const s = c.physicsBudget.stats;
    const st = c.colliders.stats;
    return { active: s.active, cap: s.cap, asleep: s.asleep, frozen: s.frozen, total: s.total, stepMs: Math.round(s.stepP95 * 100) / 100, guard: s.guardSubSteps, graves: s.graves, gravePieces: s.gravePieces, streamed: st.live, streamedOf: st.entries };
  });
  registerGodItem({
    id: 'core.cleanup', tab: 'world', section: 'Physics', label: 'Clean up world', icon: '🧹', feature: 'core', kind: 'button',
    onPress: () => {
      cleanupWorld(ctx);
      ctx.events.emit('toast', { text: '🧹 World cleaned up: wrecks and rubble removed', ms: 2500 });
    },
    command: 'cleanup',
  });
  registerCodex({
    id: 'core.physicsBudget', title: 'Nothing is ever cleaned up', category: 'Basics', feature: 'core',
    pitch: 'Wrecks freeze where they died: the world keeps every scar. Blow up a convoy, fly away, come back an hour later: the burnt-out trucks are still there. Hit them with a big blast and they fly again.',
    controls: {
      pc: 'nothing to press · god menu (Tab) → World → Clean up world',
      pad: 'nothing to press · View → World → Clean up world',
      phone: 'nothing to press · ☰ → World → Clean up world',
    },
    tryIt: 'teleport highway; spawn fleet.random x30 ahead 120; wait 1; spawn explosives.barrel x20 ahead 120; wait 2; blast medium ahead 120',
  });
}
