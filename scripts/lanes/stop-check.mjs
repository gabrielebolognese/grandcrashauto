#!/usr/bin/env node
/**
 * Stop hook for lane sessions (installed by run-lane.mjs through --settings). A lane session may only end once its
 * task is done (landed) or blocked; otherwise the hook sends it back to work. Capped so it can never loop forever.
 */
import { laneState, setLaneState } from './paths.mjs';

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const lane = process.env.GCA_LANE;
  if (!lane) process.exit(0);
  const st = laneState(lane);
  if (st.status !== 'running') process.exit(0);
  const blocks = (st.stopBlocks || 0) + 1;
  if (blocks > 6) process.exit(0); // give up: the runner resumes or moves on
  setLaneState(lane, { stopBlocks: blocks });
  const landed = (st.lands || []).some((l) => l.id === st.task && l.at >= (st.started || ''));
  const reason = landed
    ? `Task ${st.task} has landed at least once but is not marked finished. If the spec's acceptance list is fully met, `
      + 'run `node scripts/lanes/task.mjs done "short note"` and update your lane notes. Otherwise keep going: next slice, '
      + 'verify, land again.'
    : `Task ${st.task} is not landed yet: don't stop. Continue the work loop: implement → typecheck → smoke + look at `
      + 'the screenshots → fix → `node scripts/lanes/land.mjs --title "…" --changelog "…"` → `node scripts/lanes/task.mjs done`. '
      + 'If it is truly impossible, run `node scripts/lanes/task.mjs blocked "precise reason"` and stop.';
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
});
