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
  - `src/game/control/` ControlManager (`ctx.control`, `becomeNow()` sync), carPlayable, planePlayable (plane.<type>).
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

## Gotchas
- **Never `backdrop-filter` on HUD elements over the WebGL canvas**: it forces a canvas read-back every composited
  frame ("GPU stall due to ReadPixels"); in SwiftShader smoke screenshots time out, on phones it costs a lot.
- Feature registrations happen at import time, before `new Game()`: reportError buffers them until the overlay exists.
- The template `src/features/_template` is typechecked (not bundled): never augment interfaces there with class types
  (a copy would clash); identical event payload types merge fine.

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
- U01: final slot geometry (slots.css), BUILTIN pad table (logical buttons), generic touch stick for hero/foot modes,
  rec mode U → F8, agent K vs slow-mo K, the core `foot` playable (needs a ground walker; src/walk is T8's).
- Z11 could assert `registry` duplicates = 0 via the overlay.
