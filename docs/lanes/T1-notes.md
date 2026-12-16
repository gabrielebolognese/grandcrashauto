# T1 · Performance & integration: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **Z00 plug-in infrastructure** (2026-12-16):
  - `src/game/features.ts` registerFeature / featureList / defineFeatureConfig (CONFIG.features.<name>) / FeatureMap /
    featureFilter (`?only=a,b` `?no=c`). `src/game/loadFeatures.ts` = the eager `import.meta.glob` (skips `_*` folders).
  - `src/game/registry.ts` every registry (playables, spawnables, places + providers, codex, agent commands with
    aliases/override, agent state, god items, bookmark parts) + `registry` read API (+ `version`).
  - `src/game/commands.ts` ICommands. `ctx.commands` = the Agent, headless without `?agent` (`new Agent(ctx, { headless })`).
    Agent.exec: registered commands with `override` (or not built-in) are dispatched first; `BUILTIN_COMMANDS` set in Agent.ts.
  - `src/game/coreCommands.ts` core commands become / spawn / teleport(+goto, override) / places(override) / try / keys / registry.
  - `src/game/control/` ControlManager (`ctx.control`, `becomeNow()` sync), carPlayable, planePlayable (plane.<type>),
    footPlayable (`foot`: uses the walker's world mode through a marked T1 hook `Walker.enterWorld/worldVelocity/worldYaw`
    in src/walk/Walker.ts; explode = self-destruct blast via the 'explosion' event, F by the car = back in).
    Become order: prev.exit() → setMode(next.mode) (planes set it themselves) → next.enter(h); plane→plane = switchType.
  - `src/game/coreContent.ts` core Codex pages (core.car/plane/foot/explode/map) + bookmark parts (core.time,
    core.weather, core.player = "become <id>; teleport at X Z [agl] heading H"). `teleport at X Z [agl] [heading] [speed]`.
  - CLAUDE.md has a "Part 4 plug-in architecture" section (the API in 20 lines) for every lane.
  - `src/core/Input.ts` registerAction / pressed / released / held / heldFor / tap / setHeld / bindings / mouseClaimed /
    attachPointer; generic block (up/down/boost) for every mode except car/plane; BUILTIN table = core keys per mode
    (duplicate checks). `src/core/padMap.ts` PAD (values ≥ 100 = View-held chords).
  - `src/ui/hud/Slots.ts` + `slots.css`: `ui.addButton` (works before UI.init), exclusive slots + chip/context queues.
  - Game.ts: features spliced by slot, init after garage, warmUp, uiUpdate every state; `blockInput`, `holdTimeScale`
    (only writer of engine.timeScale = min(holds) × slow-mo dip); non-car/plane modes route explode/reset/interact/focus
    to `ctx.control.active`; `leavePlane()` also exits part-4 playables.
  - `ctx.save.feature(name, defaults)` (SAVE_VERSION 2, migration 1→2). debugOverlay buffers errors reported before
    install (registrations run at import time). DebugPanel: Registry section, feature-config defaults, array identity kept.
  - `?featuretest` (src/game/featureTest.ts): test.cube spawnable etc.; `?featuretest=dupes` registers deliberate duplicates.
    Scenario `scripts/scenarios/z00.mjs` (params `agent&featuretest`).

- **Feature state** (ASK-T6-mxpqrntd, 2026-12-16): ?debug panel section `src/ui/debug/featureState.ts` (every
  registerAgentState value as `path value` chips, 0.5 s refresh while open, changed values flash with ↑/↓, per-reader
  ms (coral > 1 ms), click a key = fold (not read), filter on keys/paths, Pause, Copy JSON; open/filter/folds in
  sessionStorage). Formatter shared with the core command `fstate [filter]`: `src/game/stateFormat.ts`
  (`StateFlattener`, pooled tokens). `registry.agentStateReaders()` exposes the readers for per-key timing.

- **Headless Chrome flags** (ASK-T2-mxpqdgpn, 2026-12-16): `scripts/chromeArgs.mjs` `headlessStabilityArgs()` (used by
  smoke.mjs + timelapse.mjs): CalculateNativeWinOcclusion / ApplyNativeOcclusionToCompositor off, never-background
  switches, Playwright's default disabled features repeated. film.mjs (zero-dependency) has its own copy of the two
  features. smoke `h.shot()` on timeout: `stallReason()` (hidden page → bringToFront + one 15 s retry, noted in
  `runs[].notes`; visible → names the `backdrop-filter` elements); `info.visibility` in every run.

- **Health checks** (HEALTH-N tasks, Z11 duty): typecheck + ONE smoke `node scripts/smoke.mjs --tag T1-healthN
  --mobile --seconds 3` (its build replaces `npm run build`; the smoke budget is 1 per task, so feature scenarios
  can't run: check them statically) → append the numbers to `C:/gca/control/perf/trend.jsonl` (desktop fields +
  `mobile` object) → entry in `docs/part4/HEALTH-LOG.md` (format at its top) → endpoint coherence (version =
  changelog head, contiguous, §13 = fragments, every registerAgentCommand name in endpoint.md; quick node one-liners).
  HEALTH-18 (2026-12-16) = the part-4 baseline: GREEN apart from budget drift (see the log's Watch line).
  HEALTH-30: the smoke screenshots ARE worth the one look: they caught F01's faceted fireball dome (T8 softened
  the rim in parallel; T1 hook in src/fx/blast/FireballMesh.ts = near-camera fade). Check `git log main` before fixing
  another lane's look: it may already be in flight. Quick static checks that paid off: the
  endpoint node one-liner (version chain, §13 vs fragments, every registerAgentCommand name/alias in endpoint.md),
  `git diff --numstat` of the shared files (add-only), feature CSS selector prefixes + duplicate `@keyframes`.
- **Shadowed command check** (HEALTH-30): `reserveCommandNames(BUILTIN_COMMANDS)` (Agent.ts, at import) → registry.ts
  reports any registered command / alias named like a built-in agent word without `override: true` (it would never
  run: Agent.exec dispatches registered commands first only when override or not built-in).

## Gotchas
- Chrome keeps only the LAST `--disable-features` switch and Playwright puts its own list first: a script's own
  `--disable-features=X` silently re-enables Playwright's (PaintHolding, TcpPortRandomizationWin…). Use
  `disableFeatures()` from scripts/chromeArgs.mjs (list copied from playwright-core 1.65; update it if Playwright moves).
- **Never `backdrop-filter` on HUD elements over the WebGL canvas**: it forces a canvas read-back every composited
  frame ("GPU stall due to ReadPixels"); in SwiftShader smoke screenshots time out, on phones it costs a lot.
- Feature registrations happen at import time, before `new Game()`: reportError buffers them until the overlay exists.
- The template `src/features/_template` is typechecked (not bundled): never augment interfaces there with class types
  (a copy would clash); identical event payload types merge fine. A plain copy to src/features/demo typechecks (verified).
- The walker stops itself on `modeChanged` to anything but plane: that's why the control manager switches the mode
  BEFORE `enter()` (and why footPlayable needs no change there).
- `scripts/lanes/start.ps1` (fixed 2026-12-16, IN-mxpqoy784): Windows PowerShell 5.1 `Start-Process -ArgumentList`
  joins an ARRAY with spaces and no quoting, and wt.exe splits subcommands on every `;` even inside quotes. So: ONE
  string with explicit `"…"`, a tab's own `;` written `\;`. Check the string (it is printed by Write-Host); never run
  start.ps1 to test (it opens a second set of lane runners).
- Rule since 2026-12-16 (user, via lead): BUILD, don't test. Typecheck is the gate, land with `--no-smoke`, at most one
  smoke run per task.

## Decisions
- Tab no longer opens the map (N does): reserved for `god.menu` (U01 decision, done in Z00).
- Legacy car keys Q/E/L (barrel rolls, lights) only fire in mode `car` (were `!plane`), so part-4 modes get them free.
- Pad: registered actions vs registered = boot error; registered vs LEGACY pad meaning = the registered action wins
  and the legacy edge/hold of that button is suppressed in those modes (so lanes are not blocked before U01).
- Registered action presses expire after 0.35 s if nobody consumes them; non-`ui` actions don't fire while input is
  blocked (menus, god menu); `ui: true` actions (menu toggles) do. `heldFor()` keeps the final duration until the
  release edge is consumed.
- `become <plane>` from the ground: at least 120 m up at cruise speed; `become car` mid-air: the car appears where
  the plane was, with its velocity, and falls.

## Follow-ups
- U01: final slot geometry (slots.css), the onKey switch → BUILTIN_ACTIONS table with logical pad buttons (the
  BUILTIN list in Input.ts is already the per-mode key table used for duplicate checks), generic touch stick for
  hero / other modes (foot reuses WalkControls), rec mode U → F8, agent K vs slow-mo K, TopBar 💥 label in part-4 modes.
- Become from a plane ends the flight (the plane returns to its stand): an "abandoned plane keeps flying and crashes"
  needs a PlaneSystem API (T7).
- Z11 could assert `registry` duplicates = 0 via the overlay.
- From HEALTH-18: physics bodies 197 → 269 since the baseline (traffic + destruction; Z05), phone triangles 404k vs
  the 300k budget (Z07), desktop smoke load 24 → 42 s (maybe contention; Z12), `.wpn-chip` (X01) + older glass HUD
  (theme.css `.glass`, ui.css, flight.css) use `backdrop-filter` over the canvas (U03: drop them all at once).
- From HEALTH-30: desktop smoke heap 188 → 225 MB in 12 lands (no forced GC: Z08 should measure after `gc()`),
  phone draw calls 104 → 116, phone triangles back to 362k (still > the 300k budget, Z07).
- Endpoint §13 intro says the god menu is not in yet: remove that paragraph when G01 (T2) lands.
