#!/usr/bin/env node
/**
 * A lane session reports the state of its task (the runner and the Stop hook read it).
 *   node scripts/lanes/task.mjs done ["note"]           task finished and landed (needs at least one land, or --nothing)
 *   node scripts/lanes/task.mjs blocked "why"           cannot finish: explain; the runner moves on
 *   node scripts/lanes/task.mjs followup ID "one-line spec"   add a follow-up task to THIS lane's queue (top)
 *   node scripts/lanes/task.mjs ask T5 "request"        ask another lane for something (goes to its queue, top)
 *   node scripts/lanes/task.mjs status                  print the lane state
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { laneFromBranch, laneState, setLaneState, queueFile, appendLine, CTRL, exists, acquireLock } from './paths.mjs';
import { join } from 'node:path';

const [cmd, a, b] = process.argv.slice(2);
const lane = laneFromBranch();
if (!lane) {
  console.error('task.mjs: run it from your lane worktree (branch lane/Tn).');
  process.exit(2);
}
const st = laneState(lane);

async function pushTop(targetLane, line) {
  const release = await acquireLock(`queue-${targetLane}`, lane, { log: () => {}, pollMs: 200 });
  const f = queueFile(targetLane);
  let q = exists(f) ? readFileSync(f, 'utf8') : `# ${targetLane} queue\n\n`;
  const lines = q.split('\n');
  const first = lines.findIndex((l) => /^- \[[ ~x!]\]/.test(l));
  const at = first >= 0 ? first : lines.length;
  lines.splice(at, 0, line);
  writeFileSync(f, lines.join('\n'));
  release();
}

switch (cmd) {
  case 'done': {
    const landedThisTask = (st.lands || []).some((l) => l.id === st.task && l.at >= (st.started || ''));
    if (!landedThisTask && !process.argv.includes('--nothing')) {
      console.error(`task.mjs: ${st.task} has not landed yet. Land it first (node scripts/lanes/land.mjs --title … --changelog …),`
        + ' or pass --nothing if this task genuinely needed no code change.');
      process.exit(1);
    }
    setLaneState(lane, { status: 'done', note: a || '' });
    console.log(`${lane} ${st.task}: done`);
    break;
  }
  case 'blocked':
    if (!a) {
      console.error('task.mjs blocked "why": a reason is required.');
      process.exit(1);
    }
    setLaneState(lane, { status: 'blocked', note: a });
    appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} BLOCKED ${lane} ${st.task}: ${a}`);
    console.log(`${lane} ${st.task}: blocked (${a})`);
    break;
  case 'followup':
    if (!a || !b) {
      console.error('task.mjs followup ID "one-line spec"');
      process.exit(1);
    }
    await pushTop(lane, `- [ ] ${a} ${b}`);
    console.log(`queued ${a} at the top of ${lane}`);
    break;
  case 'ask':
    if (!/^T[1-8]$/.test(a || '') || !b) {
      console.error('task.mjs ask T5 "what you need, with file names and why"');
      process.exit(1);
    }
    await pushTop(a, `- [ ] ASK-${lane}-${Date.now().toString(36)} from ${lane}: ${b}`);
    console.log(`asked ${a}`);
    break;
  case 'status':
  default:
    console.log(JSON.stringify(st, null, 2));
}
