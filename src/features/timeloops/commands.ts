import { registerAgentCommand } from '../../game/registry';
import type { TimeLoops } from './TimeLoops';

export const LOOPS_DOC =
  'loops take (start a take: rewind + 3-2-1 + record; again = end it) · loops end · loops go (rewind, every take plays again, you keep control) · ' +
  'loops watch (the same, you spectate: the director cuts between your past selves) · loops list · loops clear · loops remove N · loops mute N [on|off] · ' +
  'loops solo N · loops keep on|off (start new takes where you are; off = beside take 1) · loops world on|off (rewind the world too: buildings, glass, wrecks) · ' +
  'loops length 10–120 (s per take) · loops paradox on|off · loops panel (the take list) · `loops` = status';

export function registerLoopCommands(get: () => TimeLoops | null): void {
  registerAgentCommand(
    'loops',
    (args) => {
      const f = get();
      if (!f) return 'error: time loops are off (?no=timeloops)';
      return f.command(args);
    },
    LOOPS_DOC,
    { feature: 'timeloops', aliases: ['timeloops', 'timeloop'] },
  );
}
