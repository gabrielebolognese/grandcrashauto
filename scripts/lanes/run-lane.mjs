#!/usr/bin/env node
/**
 * One terminal = one lane runner. It loops until stopped: take the next task → run a FRESH Claude session in the
 * lane worktree → check the outcome (done / blocked / unfinished) → next task. Empty queue → invent new features.
 *
 *   node scripts/lanes/run-lane.mjs T3            (from any directory; uses C:/gca/T3)
 *   node scripts/lanes/run-lane.mjs T3 --once     (one task, then exit: for dry runs)
 *
 * Control (live, no restart): C:/gca/control/config.json (model, effort, effortBig, permissionMode, smokeSlots, pushEveryMin,
 * freezeAt, paused: ["T3"]), queues/Tn.md (edit freely), inbox.md ("- [T3] text" goes to T3; untagged lines are
 * triaged by T1's runner), a file control/STOP pauses every runner between tasks.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import {
  CTRL, LANES, LANE_NAMES, config, worktree, queueFile, logDir, laneState, setLaneState, ensureDir, appendLine, git,
  readJson, writeJson, acquireLock, refereeAlive,
} from './paths.mjs';

const lane = process.argv[2];
if (!LANES.includes(lane)) {
  console.error(`usage: node scripts/lanes/run-lane.mjs <${LANES.join('|')}> [--once]`);
  process.exit(2);
}
const ONCE = process.argv.includes('--once');
const WT = worktree(lane);
const CLAUDE = process.env.CLAUDE_BIN
  || 'C:/Users/there/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe';
const C = { dim: '\x1b[2m', b: '\x1b[1m', r: '\x1b[0m', red: '\x1b[31m', grn: '\x1b[32m', yel: '\x1b[33m', cyn: '\x1b[36m', mag: '\x1b[35m' };
const now = () => new Date().toLocaleTimeString('en-GB', { hour12: false });
const say = (s, col = C.cyn) => console.log(`${col}[${now()} ${lane}]${C.r} ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const title = (t) => process.stdout.write(`\x1b]0;${t}\x07`);

if (!existsSync(WT)) {
  say(`worktree ${WT} is missing: run scripts/lanes/setup.ps1 first.`, C.red);
  process.exit(1);
}

// ---------------------------------------------------------------- queue
const QRE = /^- \[([ ~x!\-])\] (\S+)\s*(.*?)\s*(⟨[^⟩]*⟩)?\s*$/;

async function withQueue(l, fn) {
  const release = await acquireLock(`queue-${l}`, lane, { log: () => {}, pollMs: 200 });
  try {
    const f = queueFile(l);
    const q = existsSync(f) ? readFileSync(f, 'utf8') : `# ${l} queue (${LANE_NAMES[l]})\n\n`;
    const out = fn(q);
    if (typeof out === 'string' && out !== q) writeFileSync(f, out);
  } finally {
    release();
  }
}

function parseTasks(q) {
  return q.split('\n').map((line, i) => {
    const m = QRE.exec(line);
    return m ? { i, mark: m[1], id: m[2], note: m[3] || '', line } : null;
  }).filter(Boolean);
}

async function markTask(id, mark, status) {
  await withQueue(lane, (q) => {
    const lines = q.split('\n');
    const t = parseTasks(q).find((x) => x.id === id);
    if (!t) return q;
    lines[t.i] = `- [${mark}] ${t.id}${t.note ? ' ' + t.note : ''}${status ? ` ⟨${status}⟩` : ''}`;
    return lines.join('\n');
  });
}

async function pushTop(l, line) {
  await withQueue(l, (q) => {
    const lines = q.split('\n');
    const first = lines.findIndex((x) => QRE.test(x));
    lines.splice(first >= 0 ? first : lines.length, 0, line);
    return lines.join('\n');
  });
}

function specPath(id) {
  const p = join(WT, 'docs', 'part4', `${id}.md`);
  return existsSync(p) ? p : null;
}

/**
 * Effort per task: config `effortBig` (xhigh) for big features and new models / textures, config `effort` (high) for
 * the rest (asks, health checks, follow-ups, small features). A queue line can force it with `#xhigh` / `#high` / `#max`.
 * Big = P0, or the spec's Touches line names model builders / textures / shaders / materials / meshes, or ≥ 7 files.
 */
function effortFor(task, cfg) {
  const tag = /#(low|medium|high|xhigh|max)\b/.exec(task.note || '');
  if (tag) return tag[1];
  const big = cfg.effortBig || cfg.effort;
  const p = specPath(task.id);
  if (!p) return cfg.effort;
  const head = readFileSync(p, 'utf8').slice(0, 1500);
  const pr = /Priority:\s*(P\d)/.exec(head)?.[1];
  const touches = /Touches:([^\n]*)/.exec(head)?.[1] ?? '';
  const files = (touches.match(/`[^`]+`/g) || []).reduce((a, s) => a + (s.match(/,/g) || []).length + 1, 0);
  const visual = /models\/builders|texture|shader|material|\.glsl|Models?\.ts|mesh/i.test(touches);
  return pr === 'P0' || visual || files >= 7 ? big : cfg.effort;
}

function specPriority(id) {
  const p = specPath(id);
  if (!p) return null;
  const m = /Priority:\s*(P\d)/.exec(readFileSync(p, 'utf8').slice(0, 800));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- inbox + health (between tasks)
async function pullInbox() {
  const f = join(CTRL, 'inbox.md');
  if (!existsSync(f)) return;
  const release = await acquireLock('inbox', lane, { log: () => {}, pollMs: 200 });
  try {
    const lines = readFileSync(f, 'utf8').split('\n');
    let changed = false;
    for (let i = 0; i < lines.length; i++) {
      const m = /^- \[(T[1-8])\]\s+(.+)$/.exec(lines[i]);
      if (m && m[1] === lane) {
        await pushTop(lane, `- [ ] IN-${Date.now().toString(36)}${i} ${m[2].trim()}`);
        lines[i] = `- [→${lane}] ${m[2].trim()}`;
        changed = true;
        say(`inbox → queue: ${m[2].trim().slice(0, 90)}`, C.mag);
      }
    }
    if (changed) writeFileSync(f, lines.join('\n'));
  } finally {
    release();
  }
}

/** T1 only: tag untagged inbox lines with a lane, using a quick cheap model call. */
async function triageInbox() {
  const f = join(CTRL, 'inbox.md');
  if (lane !== 'T1' || !existsSync(f)) return;
  const lines = readFileSync(f, 'utf8').split('\n');
  const todo = lines.map((l, i) => ({ l, i })).filter((x) => /^- (?!\[)(.+)/.test(x.l));
  if (!todo.length) return;
  const lanesTxt = Object.entries(LANE_NAMES).map(([k, v]) => `${k}: ${v}`).join('\n');
  const prompt = `Assign each request to the ONE terminal that should do it.\nTerminals:\n${lanesTxt}\n`
    + 'See docs/SPEC-PART4.md for ownership if unsure. Requests:\n'
    + todo.map((x, n) => `${n}: ${x.l.slice(2)}`).join('\n')
    + '\nAnswer ONLY with JSON: [{"n":0,"lane":"T3"},…]';
  const r = spawnSync(CLAUDE, ['-p', '--model', 'sonnet', '--effort', 'low', '--output-format', 'json', '--strict-mcp-config', '--no-chrome', '--tools', 'Read,Grep,Glob'], {
    cwd: WT, input: prompt, encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
  });
  try {
    const res = JSON.parse(r.stdout).result;
    const arr = JSON.parse(res.slice(res.indexOf('['), res.lastIndexOf(']') + 1));
    const release = await acquireLock('inbox', lane, { log: () => {}, pollMs: 200 });
    try {
      const cur = readFileSync(f, 'utf8').split('\n');
      for (const { n, lane: L } of arr) {
        const x = todo[n];
        if (x && /^T[1-8]$/.test(L) && cur[x.i] === x.l) cur[x.i] = `- [${L}] ${x.l.slice(2)}`;
      }
      writeFileSync(f, cur.join('\n'));
    } finally {
      release();
    }
    say(`triaged ${arr.length} inbox request(s)`, C.mag);
  } catch {
    say('inbox triage failed (will retry later)', C.yel);
  }
}

async function maybeHealth(cfg) {
  if (lane !== 'T1') return;
  const log = join(CTRL, 'landed.log');
  const n = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
  const h = readJson(join(CTRL, 'health.json'), { last: 0 });
  // Z11: while the merge referee runs it checks every merge itself and files FIX- tasks: no periodic check session
  if (cfg.referee.on && refereeAlive()) {
    if (h.last !== n) writeJson(join(CTRL, 'health.json'), { last: n });
    return;
  }
  if (n - h.last >= cfg.healthEveryLands) {
    await pushTop('T1', `- [ ] HEALTH-${n} integration health check after ${n} lands (see docs/part4/Z11.md)`);
    writeJson(join(CTRL, 'health.json'), { last: n });
    say(`queued HEALTH-${n}`, C.mag);
  }
}

/** Before each task: bring the lane branch up to date with main when it's clean (new specs, other lanes' work). */
function syncWithMain() {
  const rb = git(['rev-parse', '--git-path', 'rebase-merge'], WT).out;
  if (rb && existsSync(join(WT, rb))) return 'rebase in progress';
  if (git(['status', '--porcelain'], WT).out) {
    git(['add', '-A'], WT);
    git(['commit', '-q', '-m', `wip(${lane}): between tasks`], WT);
  }
  if (git(['merge-base', '--is-ancestor', 'main', 'HEAD'], WT).code === 0) return 'up to date';
  const r = git(['rebase', 'main'], WT);
  if (r.code !== 0) {
    git(['rebase', '--abort'], WT);
    return 'conflicts with main (the session will hit them at land time)';
  }
  return 'rebased on main';
}

// ---------------------------------------------------------------- prompts
function frozen(cfg) {
  return cfg.freezeAt && Date.now() >= Date.parse(cfg.freezeAt);
}

function buildPrompt(task, cfg) {
  const spec = specPath(task.id);
  const head = [
    `Terminal ${lane} · ${LANE_NAMES[lane]} · worktree ${WT} (branch lane/${lane})`,
    `Task: ${task.id}${task.note ? ' · ' + task.note : ''}`,
    `Started ${new Date().toISOString()}${cfg.freezeAt ? ` · feature freeze at ${cfg.freezeAt}` : ''}`,
  ];
  const r = git(['rev-parse', '--git-path', 'rebase-merge'], WT).out;
  if (r && existsSync(join(WT, r))) head.push('WARNING: your worktree has a rebase in progress (a previous land hit a conflict). Finish it first: resolve, `git add`, `git rebase --continue`.');
  const st = laneState(lane);
  if (st.unfinished) head.push(`Note: the previous task ${st.unfinished} ended unfinished; its work in progress is committed on your branch. Finish it as part of this task if it's small, otherwise make sure it doesn't break anything (or \`git revert\` it) and queue a follow-up.`);

  if (task.id === 'INVENT') {
    return head.join('\n') + `

Your queue is empty. Invent the next features for your terminal. Read docs/SPEC-PART4.md (direction: god-mode
destruction sandbox, endless world from realistic to absurd, cinematic, nothing gated, phone + PC), skim the specs in
docs/part4/ and C:/gca/control/landed.log to see what exists.
Then invent 3 features that would make the user say "uhh, let me crash into that": more destruction, more spectacle,
more things to do, inside your terminal's ownership. Write each as a full spec docs/part4/${lane}-N<2 digits>.md in the
same format as the other specs (at least 2,000 characters), queue each with
\`node scripts/lanes/task.mjs followup <ID> "one-line pitch"\`, land the spec files
(\`node scripts/lanes/land.mjs --title "Specs: …" --changelog "Planned: …"\`), then \`node scripts/lanes/task.mjs done\`.`;
  }
  if (task.id === 'POLISH') {
    return head.join('\n') + `

Feature freeze: no new features. Review your terminal's features (docs/lanes/${lane}-notes.md lists them) in the code,
fix bugs, polish visuals, feel, sound and phone controls, and cut perf costs (at most one smoke run in this task).
Land each fix. Check that every feature has a Codex entry and an endpoint fragment. Then \`node scripts/lanes/task.mjs done\`.`;
  }
  if (task.id.startsWith('HEALTH-')) {
    return head.join('\n') + `

Integration health check (your Z11 duty), the only regular test of the run. Run \`npm run build\` and ONE smoke run
(\`node scripts/smoke.mjs --tag health --mobile --seconds 3\`: default scenario, desktop + phone), read the JSON (page
errors, overlay errors, draw calls, triangles) and the screenshots once, read C:/gca/control/alerts.md, and check
public/endpoint.md stays coherent. Fix what's broken. If another terminal's
land broke main badly and the fix isn't small, \`git revert\` that commit on your branch, land the revert, and
\`node scripts/lanes/task.mjs ask <Tn> "what broke and how to reproduce"\`. Move handled alerts to the bottom of
alerts.md under "## Handled". Then \`node scripts/lanes/task.mjs done\`.`;
  }
  return head.join('\n') + `

Spec: ${spec ? `docs/part4/${task.id}.md (read it completely first)` : `inline: ${task.note || '(none: infer from the ID and the lane notes)'}`}
Then read docs/SPEC-PART4.md and docs/lanes/${lane}-notes.md, and follow your system instructions: the work loop,
the definition of done, ownership, machine rules. Land playable slices early. When the acceptance list is met, update
your lane notes, land, and run \`node scripts/lanes/task.mjs done "note"\`.`;
}

// ---------------------------------------------------------------- one session
function settingsJson(cfg) {
  return JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${join(WT, 'scripts', 'lanes', 'stop-check.mjs').replace(/\\/g, '/')}"` }] }] },
    permissions: {
      allow: [
        'Bash(npm run typecheck*)', 'Bash(npm run build*)', 'Bash(node scripts/lanes/land.mjs*)', 'Bash(node scripts/lanes/task.mjs*)', 'Bash(node scripts/smoke.mjs*)', 'Bash(node scripts/*)', 'Bash(node --version)',
        'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git show*)', 'Bash(git add*)', 'Bash(git commit*)',
        'Bash(git rebase --continue*)', 'Bash(git rebase --abort*)', 'Bash(git revert*)', 'Bash(git stash*)', 'Bash(git restore*)',
        'Bash(git checkout -- *)', 'Bash(git rev-parse*)', 'Bash(git merge-base*)', 'Bash(git ls-files*)', 'Bash(git blame*)',
        'Read', 'Edit', 'Write', 'Glob', 'Grep',
      ],
      deny: [
        'Bash(git push*)', 'Bash(git reset --hard*)', 'Bash(git clean*)', 'Bash(git branch -D*)', 'Bash(git branch -d*)',
        'Bash(git worktree*)', 'Bash(git checkout main*)', 'Bash(git switch*)', 'Bash(npm install*)', 'Bash(npm i *)',
        'Bash(npm ci*)', 'Bash(rm -rf /*)', 'Bash(npx vite --port 5999*)',
      ],
    },
  });
}

function summarizeTool(c) {
  const i = c.input || {};
  const s = i.command || i.file_path || i.pattern || i.path || i.description || JSON.stringify(i);
  return String(s).replace(/\s+/g, ' ').slice(0, 150);
}

function runSession(task, cfg, resume) {
  return new Promise((resolve) => {
    const sid = resume || randomUUID();
    const common = [
      '-p', '--model', cfg.model, '--effort', effortFor(task, cfg), '--permission-mode', cfg.permissionMode,
      '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--no-chrome', '--add-dir', CTRL,
      '--append-system-prompt-file', join(WT, 'scripts', 'lanes', 'lane-system.md'), '--settings', settingsJson(cfg),
    ];
    const args = resume ? [...common, '--resume', sid] : [...common, '--session-id', sid, '-n', `${lane} ${task.id}`];
    const input = resume
      ? `Continue task ${task.id} where you left off. Check \`git status\` and your lane state (node scripts/lanes/task.mjs status). `
        + 'Finish, verify, land, then run task.mjs done (or blocked with a precise reason).'
      : buildPrompt(task, cfg);
    ensureDir(logDir(lane));
    const logf = createWriteStream(join(logDir(lane), `${new Date().toISOString().replace(/[:.]/g, '-')}-${task.id}.jsonl`));
    say(`${resume ? 'resuming' : 'starting'} session ${sid.slice(0, 8)} for ${C.b}${task.id}${C.r} · effort ${effortFor(task, cfg)}`);
    const child = spawn(CLAUDE, args, {
      cwd: WT,
      env: { ...process.env, GCA_LANE: lane, GCA_TASK: task.id, SMOKE_SLOTS: String(cfg.smokeSlots), HEAVY_SLOTS: String(cfg.heavySlots ?? 2) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    current = child;
    child.stdin.end(input);
    let buf = '';
    let result = null;
    let errText = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        logf.write(line + '\n');
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o.type === 'assistant') {
          for (const c of o.message?.content || []) {
            if (c.type === 'text' && c.text.trim()) console.log(`${C.r}${c.text.trim()}\n`);
            else if (c.type === 'tool_use') console.log(`${C.dim}  ▸ ${c.name} ${summarizeTool(c)}${C.r}`);
          }
        } else if (o.type === 'user') {
          for (const c of o.message?.content || []) {
            if (c.type === 'tool_result' && c.is_error) {
              const t = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join(' ') : String(c.content || '');
              console.log(`${C.red}  ✗ ${t.replace(/\s+/g, ' ').slice(0, 160)}${C.r}`);
            }
          }
        } else if (o.type === 'result') {
          result = o;
          const mins = ((o.duration_ms || 0) / 60000).toFixed(1);
          say(`session ended: ${o.subtype}${o.is_error ? ' (error)' : ''} · ${o.num_turns ?? '?'} turns · ${mins} min`, o.is_error ? C.red : C.grn);
        }
      }
    });
    child.stderr.on('data', (d) => {
      errText += d;
      logf.write(JSON.stringify({ stderr: String(d) }) + '\n');
    });
    child.on('exit', (code) => {
      current = null;
      logf.end();
      const text = `${result?.result || ''} ${errText}`;
      const limited = /usage limit|limit reached|quota|rate.?limit|429|overloaded|529/i.test(text) && (result?.is_error || code !== 0);
      const m = /\|(\d{10})\b/.exec(text) || /resets?\D{0,20}(\d{10})/.exec(text);
      resolve({ sid, code, result, limited, resetAt: m ? Number(m[1]) * 1000 : 0, errText });
    });
  });
}

// ---------------------------------------------------------------- main loop
let current = null;
let currentTask = null;
let stopping = false;
async function shutdown() {
  if (stopping) process.exit(130);
  stopping = true;
  say('stopping: the current task goes back to the queue (press Ctrl+C again to force)', C.yel);
  if (current) current.kill();
  if (currentTask && !['INVENT', 'POLISH'].includes(currentTask.id)) await markTask(currentTask.id, ' ', 'interrupted');
  setLaneState(lane, { status: 'idle' });
  process.exit(130);
}
process.on('SIGINT', shutdown);
process.on('SIGBREAK', shutdown);

title(`${lane} · ${LANE_NAMES[lane]}`);
say(`runner up · ${LANE_NAMES[lane]} · worktree ${WT}`, C.b);

for (;;) {
  const cfg = config();
  if (existsSync(join(CTRL, 'STOP')) || (cfg.paused || []).includes(lane)) {
    title(`${lane} · paused`);
    await sleep(60_000);
    continue;
  }
  await pullInbox().catch(() => {});
  await triageInbox().catch(() => {});
  await maybeHealth(cfg).catch(() => {});
  say(`sync: ${syncWithMain()}`, C.dim);

  let task = null;
  const q = existsSync(queueFile(lane)) ? readFileSync(queueFile(lane), 'utf8') : '';
  for (const t of parseTasks(q).filter((x) => x.mark === ' ')) {
    if (frozen(cfg) && specPriority(t.id) === 'P2') {
      await markTask(t.id, '-', 'skipped: feature freeze');
      continue;
    }
    task = t;
    break;
  }
  if (!task) task = { id: frozen(cfg) ? 'POLISH' : 'INVENT', note: '' };

  currentTask = task;
  title(`${lane} · ${task.id}`);
  if (!['INVENT', 'POLISH'].includes(task.id)) await markTask(task.id, '~', `${lane} started ${now()}`);
  setLaneState(lane, { status: 'running', task: task.id, note: '', started: new Date().toISOString(), stopBlocks: 0 });

  let res = await runSession(task, cfg, null);
  let resumes = 0;
  for (;;) {
    const st = laneState(lane);
    if (st.status !== 'running') break;
    if (res.limited) {
      const wait = res.resetAt > Date.now() ? res.resetAt - Date.now() + 60_000 : 15 * 60_000;
      say(`usage limit / overload: waiting ${Math.round(wait / 60000)} min, then resuming`, C.yel);
      title(`${lane} · waiting (limit)`);
      await sleep(wait);
      res = await runSession(task, config(), res.sid);
      continue;
    }
    if (resumes >= (cfg.maxResumes ?? 2)) break;
    resumes++;
    res = await runSession(task, config(), res.sid);
  }

  const st = laneState(lane);
  const landsNow = (st.lands || []).filter((l) => l.id === task.id && l.at >= (st.started || ''));
  const landsTxt = landsNow.map((l) => `${l.hash} v${l.version}`).join(', ');
  if (st.status === 'done') {
    if (!['INVENT', 'POLISH'].includes(task.id)) await markTask(task.id, 'x', `done ${now()}${landsTxt ? ' · ' + landsTxt : ''}${st.note ? ' · ' + st.note : ''}`);
    setLaneState(lane, { status: 'idle', unfinished: null });
    say(`✔ ${task.id} done ${landsTxt}`, C.grn);
  } else if (st.status === 'blocked') {
    if (!['INVENT', 'POLISH'].includes(task.id)) await markTask(task.id, '!', `blocked: ${st.note}`);
    setLaneState(lane, { status: 'idle', unfinished: null });
    say(`✖ ${task.id} blocked: ${st.note}`, C.red);
  } else {
    git(['add', '-A'], WT);
    const dirty = git(['diff', '--cached', '--quiet'], WT).code !== 0;
    if (dirty) git(['commit', '-q', '-m', `wip(${lane}): ${task.id} (unfinished)`], WT);
    if (!['INVENT', 'POLISH'].includes(task.id)) await markTask(task.id, '!', `ended unfinished${landsTxt ? ' · landed ' + landsTxt : ''}`);
    setLaneState(lane, { status: 'idle', unfinished: dirty ? task.id : null });
    appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} UNFINISHED ${lane} ${task.id} (session ${res.sid}); WIP ${dirty ? 'committed on lane branch' : 'none'}`);
    say(`… ${task.id} ended unfinished (WIP kept on the branch)`, C.yel);
  }
  currentTask = null;
  if (ONCE) break;
  await sleep(3000);
}
