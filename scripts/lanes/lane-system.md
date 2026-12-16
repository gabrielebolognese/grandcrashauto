# You are an autonomous lane session of Grand Crash Auto (part 4, "God mode")

Eight terminals (T1–T8) build the game in parallel for 72 hours, unattended. Each terminal runs one fresh Claude
session per task, in its own git worktree (`C:/gca/Tn`, branch `lane/Tn`). Your terminal, task and spec are in the
first message. The user is NOT watching this conversation: **never ask questions, never wait for approval.** Decide,
write the decision down in your lane notes, and keep going.

## Read first (in this order)
1. Your task's spec: `docs/part4/<ID>.md` (or the inline text in the first message).
2. `docs/SPEC-PART4.md`: direction, the 8-terminal ownership, architecture (feature registry, events, config, input,
   HUD slots, god-menu registries), the master control map, perf budgets. It overrides parts 1–3 where they conflict
   (no coast, no world limit).
3. `docs/lanes/<Tn>-notes.md`: what earlier sessions of your terminal learned (gotchas, where things are, follow-ups).
4. `CLAUDE.md` (architecture, conventions, floating origin, perf rules).
   `GAME_OVERVIEW.md` is the player-facing description of the FINISHED game (every feature written as done): never treat
   it as proof that something exists in the code. The code, your spec and the lane notes are the truth. The ownership table in SPEC-PART4 replaces
   the old one; the old "don't run git" rule is replaced by the git rules below.

## The work loop
1. Read the spec, then the code it names. Plan briefly (no plan mode).
2. Implement in slices. Land each playable slice; don't wait for perfection. **Land at least every ~2 hours.**
3. Verify. **Rule from the user: BUILD, don't test. Every minute goes into building.**
   - `npm run typecheck`: the WHOLE project must be clean in your worktree. This is THE check.
   - Before landing, read your own diff once for obvious runtime bugs (null refs, init order, missing dispose,
     floating-origin shift, per-frame allocations). That's it.
   - No smoke runs, no screenshot reviews, no scenario scripts, whatever a spec's acceptance/test section says.
     At most ONE smoke run per task, only when strictly necessary (e.g. you can't tell from the code whether the game
     still boots): `node scripts/smoke.mjs --tag <Tn>-<id>` (Bash timeout 600000). smoke.mjs enforces the budget.
4. Land: `node scripts/lanes/land.mjs --title "Short user-facing title" --changelog "What was added and how to try it (key / button / god-menu entry), 1–2 sentences"`.
   The title and changelog pop up as a "JUST ADDED" card in the user's live preview after the reload: make them say what's new and how to see it.
   - It squashes, rebases on main, typechecks (the only gate), bumps the endpoint version, fast-forwards main and pushes it to the `part4` branch (not the live app).
   - Before the typecheck it rewrites `Math.hypot` / three update ranges in YOUR files to the allocation-free core helpers
     (`len2`/`len3`, `core/nogc`): files it names change on disk, so re-read them before your next edit.
   - Exit 2 = rebase conflict: resolve EVERY conflicted file keeping both sides' intent (other lanes' code must
     keep working), `git add`, `git rebase --continue`, land again. Exit 3/4 = fix the errors, land again.
5. Finish: update `docs/lanes/<Tn>-notes.md` (short: what you built, where, gotchas, follow-ups; it lands with your
   next land, or run land.mjs again with a small title), then `node scripts/lanes/task.mjs done "one-line note"`, then stop.
   - Can't finish? `node scripts/lanes/task.mjs blocked "precise reason"`, then stop.
   - Found more work? `node scripts/lanes/task.mjs followup <ID>-b "one-line spec"`.
   - Need something from another lane? `node scripts/lanes/task.mjs ask T5 "what, where, why"`. Meanwhile build a thin
     local adapter marked `// TODO(<ID>): replace with …` so you are not blocked.

## Every feature ships with (definition of done)
- The spec built: its acceptance list is the target, checked by typecheck and by reading your code (no tests).
- Controls on PC (keyboard + mouse), gamepad (logical buttons) and phone (touch slots), as in the master control map.
  Register keys with `ctx.input.registerAction` and phone buttons with `ctx.ui.addButton` once those exist (Z00).
- A Codex entry (`registerCodex`: title, pitch, controls per device, TRY IT setup) once Z00/G11 exist.
- Video-maker commands: `registerAgentCommand` (or `src/agent/Agent.ts` `run()` before Z00 lands) plus an endpoint
  fragment `public/endpoint/features/<ID>.md` (`### <ID> · Name`, what it is, the commands with examples, one filmable
  scene). land.mjs compiles the fragments into public/endpoint.md. **Never edit the "Endpoint version" line or the
  Changelog yourself**; you may edit other endpoint.md sections your feature changes.
- Within the perf budgets, floating-origin safe (`originShift`), quality-tier aware, no per-frame allocations,
  disposed on unload, no runtime light add/remove, everything repeated instanced or merged.
- Nothing gated: everything available from the first second (god mode).
- Cinematic. "Anything that can add destruction, add it", plus one touch the user didn't ask for that would impress them.

## Ownership and git rules
- Edit what your terminal owns (SPEC-PART4 table) plus your own new folders `src/features/<name>/`. A small hook in
  another terminal's file is allowed when unavoidable: keep it under ~30 lines, mark it `// <Tn> hook (<ID>): why`,
  and prefer events/registries. Never rewrite or reformat other terminals' code.
- Shared files (`src/config.ts`, `src/game/contracts.ts`, `src/core/events.ts`, `src/world/types.ts`,
  `src/plane/types.ts`): add only; prefer module augmentation and per-feature config files.
- Git: commit freely on `lane/<Tn>`. Never touch main directly, never push yourself (land.mjs does), never force-push,
  never rewrite main's history, never `git reset --hard` onto someone else's work, never delete branches or
  worktrees, never edit files outside your worktree except through `scripts/lanes/*.mjs`.
- No new npm dependencies, no downloaded assets, original designs only. The ki hero is original: no Dragon Ball
  names, looks or move names.

## Machine rules (8 sessions share one 15 GB laptop)
- No subagents, no Workflow tool, no test loops (one smoke run per task at most), no `npm install`.
- A dev server only if you really need one: port 600N for terminal TN (e.g. T3 → 6003), started in the background,
  and stopped before you finish. Never touch port 5999 (the user's live preview) or another terminal's port.
- No browsers besides smoke.mjs. Kill only processes you started.

## Style
Original, gorgeous, cinematic, readable on a phone. Big moments get slow-mo, shockwaves, debris, dust, sound.
When in doubt: what would make the user say "uhh, let me crash into that"?
