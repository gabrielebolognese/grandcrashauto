# The 8 terminals (lanes)

For 72 hours, 8 terminals build part 4 in parallel on this PC. Each terminal runs `scripts/lanes/run-lane.mjs Tn`,
a loop that starts a **fresh Claude session per task** in the lane's own git worktree and never stops.

```
C:\gca\control\              outside git: the control room
  queues\T1.md … T8.md       task queues: edit freely, order = priority; [ ] todo [~] running [x] done [!] blocked [-] skipped
  inbox.md                   "- [T3] text" → straight to T3 · "- text" → sorted by T1's runner
  config.json                model, effort, permissionMode, smokeSlots, heavySlots, pushEveryMin, pushBranch, freezeAt, paused
  state\Tn.json              current task, status, lands
  landed.log  alerts.md  perf\trend.jsonl  logs\Tn\*.jsonl  locks\
  STOP                       create this file to pause every runner between tasks
C:\gca\T1 … T8               worktrees, branches lane/T1 … lane/T8 (own node_modules; dev ports 6001–6008)
OneDrive\…\crashgame         main: NOBODY edits it; land.mjs fast-forwards it; the live preview on :5999 serves it
```

## The task cycle
1. The runner takes the first `[ ]` line of its queue (inbox items and health checks are inserted at the top).
2. It starts `claude -p` (fresh context; model/effort/permissions from config.json; the system prompt is appended
   from `scripts/lanes/lane-system.md`; no MCP servers; a Stop hook keeps the session working until its task is
   landed or blocked).
3. The session reads its spec, implements, verifies (typecheck only: user rule "build, don't test"; at most one smoke run per task), lands with
   `node scripts/lanes/land.mjs`, updates `docs/lanes/Tn-notes.md`, and runs `node scripts/lanes/task.mjs done`.
4. Unfinished? The runner resumes the same session (up to `maxResumes`); on a usage limit it waits for the reset.
   If it's still unfinished, the WIP is committed on the lane branch and the next task is told about it.
5. Empty queue: an INVENT session writes 3 new specs for the lane and queues them. After `freezeAt`: P2 tasks are
   skipped and empty queues run POLISH sessions (bugs, feel, phone, perf).

## Landing (`scripts/lanes/land.mjs`)
Squash the lane branch → rebase on main → typecheck (the gate; `--build`/`--smoke` opt-in) + boot-order check
(`src/terrain/smoke/cycles.mjs`, ~5 s: import cycle read at load = dev server stuck at 0 %; exit 3) → [machine-wide land lock] catch
up if main moved → one commit with the endpoint bump (version + changelog + generated features section from
`public/endpoint/features/*.md`) → fast-forward main → push to GitHub branch `part4` (throttled; never origin main, which is the live Netlify app) → record. Exit 2 = rebase conflict (resolve in
the worktree, `git rebase --continue`, land again), 3 = typecheck or boot-order crash, 4 = build/smoke, 5 = main checkout dirty.

## Machine limits (one 15 GB laptop)
`scripts/lanes/slot.mjs` lets at most `HEAVY_SLOTS` (2) typecheck/build jobs run at once machine-wide
(`npm run typecheck` and `npm run build` go through it); smoke runs are limited by `SMOKE_SLOTS`. No subagents in
lane sessions.

## Commands
- Setup or repair (idempotent): `powershell -ExecutionPolicy Bypass -File scripts\lanes\setup.ps1`
- Start all 8 + a status tab: `powershell -ExecutionPolicy Bypass -File scripts\lanes\start.ps1`
- One terminal by hand: `node C:\Users\there\OneDrive\Desktop\crashgame\scripts\lanes\run-lane.mjs T3`
- Status: `node scripts/lanes/status.mjs --watch`
- Pause all: create `C:\gca\control\STOP` · pause one: `"paused": ["T3"]` in config.json · stop one: Ctrl+C in its
  tab (its task goes back to the queue).
