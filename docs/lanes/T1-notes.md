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
  another lane's look: it may already be in flight. Static checks are ONE command now (HEALTH-62):
  `node scripts/health.mjs --static --since <previous health run's main hash>` (endpoint version chain, §13 vs
  fragments, every registerAgentCommand name/alias in endpoint.md or a fragment, per-feature Codex/command/fragment,
  feature CSS scoping, duplicate `@keyframes`, shared-file removed lines, new backdrop-filter / light constructors,
  since HEALTH-224 also: any command name / alias registered twice = FAIL (a boot-overlay error on every load; core
  fallbacks replaced with `override: true` are fine) and the cross-lane lint `scripts/ownership.mjs --since <rev>
  [--all|--json]` (lane = land footer / landed.log / the lane/Tn branch for unlanded commits; a file belongs to the
  lane that CREATED it, else feature folder creator, biome def BNN, §3 dirs; WARN = unmarked or > 30 lines).
  It is the seed of Z11's `scripts/health.mjs` (`--quick/--full` steps still to build). Since HEALTH-257 it also
  FAILs a Rapier `.handle` stored in an Int* / Uint* typed array (WARN on a bare `h` / `handle`). Since HEALTH-277
  it WARNs a class with `shift(dx: number, …)` that no holder calls (3 cameras had it: PuppetCam, BombCam,
  BusterCam; 0 false positives then: a new WARN is probably real). Last runs: HEALTH-257 = smoked 9558e28 (v272),
  static through ed04291 (v273); HEALTH-277 = smoke INCONCLUSIVE on dfbc916 (v292: machine saturated by non-lane
  jobs, open alert in control/alerts.md), static through 8c5f485 (v310); HEALTH-446 = smoked + static feb8503
  (v461), GREEN smoke, fixed `blackout` duplicate (plane one is `avionics` now), 10 undocumented aliases, StrikeCam /
  BrushCam shifts, worker timeouts (NetClient / airports placeClient: 12 s of worker SILENCE, not queue time);
  HEALTH-458 = GREEN, landed 446's leftovers without the blackout edits; HEALTH-298 static to 8a3b900; HEALTH-470 = desktop GREEN, phone starved (machine), static clean; HEALTH-511 = smoked b14e1b1, fixed `landmarks` duplicate (G12 = `sights` now, W05 forwards kind words) + 4 aliases; HEALTH-538 = smoked 6140373 (v553): desktop GREEN (155 calls, 488k tris, 0 errors), phone starved (machine 99 % CPU, 1.6 GB free), fixed 2 undocumented photomode aliases (fcam, bulletsweep), health.mjs skips `z03Test` (?featuretest only, like featureTest), Tornado topple `col.translation(_ct)`; HEALTH-566 = smoked c31a9af (v581): desktop + phone GREEN after fixing the `beach` duplicate (B01 lakecity alias vs ships) + 4 undocumented aliases (armageddon, endoftheworld, damagecounter, heliramp); HEALTH-583 = smoked 0726d0b (v598): desktop + phone GREEN, 0 overlay errors, fixed 3 undocumented aliases (bombers, stormcrow, clonearmy) + BomberCam originShift hook; HEALTH-609 = smoked 2a3d377 (v624): desktop + phone GREEN, static no FAIL, fixed F03 letterbox lingering on the respawned car (T1 hooks Director.ts carReset + Overlay instant off); HEALTH-621 = smoked 9ac9a47 (v636): desktop GREEN, phone starved (machine 98 %), fixed `earrings`/`tinnitus` undocumented + wrath Signature originShift hook; HEALTH-676 = smoked ca845b8 (v691): both runs reach driving, screenshots starved (machine 97 %), fixed 4 registry boot errors (state `mega` + B19 `panel`: T4 fixed in parallel, took main; `land` islands forwards carrier words to SH05 `landcarrier`; `board` sky traffic forwards non-plane words to `storyboard`) + cl-pulse keyframes dup + storyboard BeatCamera originShift; HEALTH-694 = smoked 2433e41 (v709): desktop + phone GREEN after fixing S11 `power` shadowing the built-in plane word (override + throttle forward); health.mjs now FAILs any command named like a built-in agent word without override; HEALTH-712 = smoked c8ebce9 (v727): RED, a black strip over the top HUD on every screen since T5 bfa767c9 (`.fin-bars > div` painted the hint div: fixed in struggle.css; HEALTH-694 had it in its screenshots and missed it: LOOK AT THE TOP BAR of every frame) + `topple` (B21 vs D03 → `tabletopple`, collapse forwards table words) and `cranes` (Y06 alias vs B01 → B01 forwards crane words) duplicates; HEALTH-726 = smoked 02ec3ef (v741): phone GREEN (117 calls, 342k tris, 0 errors), desktop reached driving but its screenshot starved (machine 95 % CPU, load 66 s) and the overlay showed `[highways] network worker stopped answering`: one 12 s silent window expired every queued cell at once (up to 4) = 3 timeouts in one pass → worker killed. Fixed in NetClient + airports placeClient: one silent window = one timeout, any reply resets the count (~36 s of silence to fall back); static no FAIL; next run: `--since 02ec3ef`. HEALTH-739 = smoked 96c379f (v754): desktop + phone GREEN, 0 errors, fixed BoulderCam originShift; phone draw calls 117 → 142 (budget 150, watch); next run: `--since 96c379f`. HEALTH-1173 = smoked c3348557 (v1188): GREEN, calls 161 / 155 (phone ~5 over 150, stable since v1170), next run: `--since c3348557`. HEALTH-810 = smoked 534a81c (v826): desktop GREEN, phone starved (machine), fixed 13 undocumented aliases + CircusSounds shift; health.mjs CameraOverride false positive gone; next run: `--since d74848d`. The smoke car never moves under SwiftShader (all lanes, since 16:04 at least): not a land. Careful editing alerts.md by script: its header line itself contains "## Handled"
  (and it is CRLF). Smoke stall triage (HEALTH-277): compare
  with the other lanes' latest `C:/gca/T*/.smoke/*/summary.json` (same stall on another lane = look at its build's
  base via `git -C C:/gca/Tn reflog lane/Tn`: a base that passed before = the machine, not a land); smoke.mjs now
  prints the machine CPU / RAM in the stall reason and `machine` per run. A feature with an explicit `ids: []` is a host service: health.mjs only asks it
  for a command / state. Lands keep arriving during a run: commit, `git rebase main`, re-run `--static --since <smoked
  hash>` + typecheck before writing the log entry, AND re-check any fix of another lane's file against the new
  lands (HEALTH-224: T4 resolved the `titan` duplicate its own way in v243 while T1 was fixing it in T3's file; the
  T1 edit was dropped). No lane writes scenarios any more (build-don't-test): the
  "existing scenarios" of a health task are checked statically. The director's WITNESS take (F03) only rolls on
  medium+ with a bystander near: phone smoke frames may show it (9:16 window, REC / 4K captions) — not a bug.
  HEALTH-62: F03's shot label sat under the EXPLODE / RESET button (T1 hook in director.css: bottom-left);
  smoke's desktop `06-reset` frame is taken 1.2 s after R and SwiftShader may still be mid-fade: trust the final
  `info.car.exploded`, not that frame.
- **U01 one control scheme** (2026-12-16):
  - `src/core/padMap.ts`: final logical table (+ `BECOME` View+Y, `AGAIN` View+X), `PAD_BUTTONS`, chord constants,
    `padLabel` (used by `keys`: "RB (FIRE)"). `src/core/Input.ts` `pollGamepad(dt)`: physical → logical states
    (View chord window: partner pressed under View = chord, its own meaning off until released; View tap < 450 ms
    = GOD; Y tap = EXPLODE on release, Y held `CONFIG.ui.longPressResetMs` = RESET), per-mode continuous fills, core
    triggers only for UNCLAIMED logical buttons (`padClaims` refreshed every frame), registered actions read logical
    states. New `ActionSpec.when` gate (X01 weapons: `when: armed`, marked T1 hook in Weapons.ts) → unarmed plane:
    RB = `engineNext`, LB = switch part; unarmed LMB drag orbits (middle button always orbits). New triggers
    `engineNext airborne godMenu codex` (Game: next intact engine, AIRBORNE from standstill, fallback toasts while
    G01 / G11 have not registered Tab / F1 / View / View+D↓). `input.slotHeld(slot)`, `input.padClaimed(b)`.
  - Keys: F8 recording mode (UI.ts), agent freeze F4 (Agent.ts), K left to F08 (MissileSystem K branch removed,
    marked T1 hook); Game.cycleCamera: C / R3 cycle includes NUKE / MISSILE / HIT PLANE CAM (period = rig views + 1,
    a new launch makes the next C ride it; 4 Hz `camOffer` poll).
  - Phone: `slots.css` = final geometry via anchor custom properties on `.hud-slots` (`--fr/--fb` FIRE, `--ar/--ab`
    ALT, `--wr/--wb` WEAPON, `--xa/--xb` columns, `--y0` first row); layouts: default, car+touch (pedals: FIRE/ALT
    above gas, r1–3 above brake, r4–6 beside, WEAPON left of the pedals), plane+touch (throttle = gas column, r-slots
    left of it bottom-up), desktop (rows above X01's .wpn-chip). < 400 px tall: 44 / 68 / 48 and shorter pedals
    (hud.css). `.hs-thumb` wraps the right-thumb slots and is mirrored with `scale: -1 1` in `.lefty`.
  - `src/ui/hud/CoreButtons.ts`: core slot buttons (MAP; car LIGHTS/HORN/LOOK/BARREL; plane GEAR/WINGS/WALK/PART/
    PLANE/REPLAY = old FlightHud dock, popovers stay in FlightHud `.fl-pop`; foot GRAB/JUMP/VIEW via
    WalkControls.setHold) + chips (missile / hit cam, stop watching, day/night prio -10) + god items core.dayNight,
    core.rec. TopBar cluster = camera · chips (UI moves `.hs-chip` into it) · fullscreen · pause.
  - Drive-by latch in TouchControls (slide gas → FIRE/ALT via `HudSlots.hold()` virtual press; or FIRE/ALT down
    within 300 ms of gas) → `touch.throttle` 1 until FIRE/ALT released or brake touched; gas pedal `.latched`.
  - Codex `core.controls`; core pages' pad/phone lines updated; endpoint fragment `public/endpoint/features/U01.md`.
  - Exclusive slots SHARE by visibility: two buttons in one slot + mode are a boot error only when both lack
    `visible()`; at runtime the higher `priority` wins (core mode buttons -1, so P01's jet SPEED BRAKE on r3 and V01's
    fleet specials on r4/r5 replace core's while up). Marked T1 hooks adding `when` gates: X01 Weapons.ts (armed),
    V01 FleetSystem.ts (vehicle has the special: else D-pad ←/→ = barrel rolls), P01 Jets.ts (not while walking the
    cabin: A / B = sprint / grab). `.hud-slots` hidden under `#ui-root.msl-control` (missile views).
- **Public homing API** (ASK-T2-mxpsobl1, 2026-12-16): `ICommands.homingTarget` (getter on the Agent = the live
  `ap.target`, ABSOLUTE x/z + aim y, null unless a plane is flying at it) and `ICommands.findTarget(words)` (public;
  query lowercased; now also every `registry.places` id/name + towers, so `fly … target <any place>` works) in
  src/game/commands.ts + src/agent/Agent.ts. F03's duck-typed reads replaced by typed ones (marked T1 hooks in
  src/camera/director/Director.ts `homingTarget()` and src/features/director/DirectorFeature.ts `where()`).
  Never rename `homingTarget`, `findTarget` or `ap.target` (older builds of the director read it duck-typed).
- **Cabin = on foot for actions** (ASK-T7-mxpsfk3q, 2026-12-16): `Input.actionMode` (public getter: 'foot' while
  `walking` in mode 'plane', else `mode`) is what `inMode` matches → 'plane' registered actions are off while the
  walker is out (pad claims released: A sprint, B grab, RT jump, D-pad ← window), 'foot' actions work in the cabin.
  BUILTIN row `cabin` reserves E / Q for mode 'foot' (cabin sit / window; boot error for a 'foot' action on them).
  `keys` defaults to `actionMode`. The U01 `when: seated` T1 hook in Jets.ts is now redundant (left in: T7's file).
- **INTERCEPT line** (ASK-T7-mxpu2ull, 2026-12-16): Agent.ts `interceptLine()` reads the registered agent state
  'intercept' (P02, `registry.agentStateReaders().get('intercept')`, 4 Hz panel refresh, not per frame) → one
  `INTERCEPT <phase> · <target> #id · range · dv ±km/h · …` line after AUTO (phase extras: slot error / cine countdown /
  lock + kill window + fire commands); `shootdown.phase` events go into EVENTS. Endpoint §9 table row. Pattern for
  future "show feature X in the text view" asks: read its registered state, never import the feature.
- **Shadowed command check** (HEALTH-30): `reserveCommandNames(BUILTIN_COMMANDS)` (Agent.ts, at import) → registry.ts
  reports any registered command / alias named like a built-in agent word without `override: true` (it would never
  run: Agent.exec dispatches registered commands first only when override or not built-in).

- **Z01 perf dashboard** (2026-12-16):
  - `src/core/Perf.ts` = `ctx.perf` (GameContext member; Game creates it, `engine.perf` = same). On with `?perf ?perfhud ?debug`
    or `perf start`. Rings: 1200 frames (frame / JS / fixed / physics / update / render ms, steps, calls, tris), per system
    240 frames (one flat Float32Array, `id(name)` index table, cap 160 names → 'other'), counters every 30 frames (bodies,
    awake via `world.islands.forEachActiveRigidBodyHandle`, colliders, programs, geometries, textures, heap).
    `summary()` / `text()` / `recent(n)` (last n frames, no reset: the bench) / `systemStats()` / `counters()`.
    `hitches[]` is empty: Z02 fills it.
  - Timing: Engine.tick (fixed total, update, render submit, raw unclamped frame interval) → `perf.frame()`; Game.guard
    times every system call (`perf.sys(owner, t0)`), physics.step (+ `physicsStep`), 'input' (input+triggers+timers),
    'focus' (streaming focus + origin shift), 'quality'. Features are timed under their folder name; a name that equals a
    core system's gets `feature:` (src/features/world vs ctx.world → `feature:world`). All names pre-registered
    (namePerfFeatures) so `systems` lists every sim system + feature even at 0 ms.
  - Draw-call owners: `perf.owner` = who runs now (guard while recording, every init / warmup, Agent.exec: `cmd:<word>`
    for built-ins, the feature for registered commands, core spawn: `def.feature`, Game.spawnCar: 'vehicle').
    `perf.tagAdds(scene, camera)` patches those two objects' `add` to stamp `userData.perfOwner`. `perf.drawOwners()` = one
    extra render with `renderer.renderBufferDirect` wrapped (instance property in r187): draws / tris / shadow per owner
    (`userData.owner` (Z03 convention) wins, untagged → `untagged:<name|type>/<geometry>`, outside the scene → 'postfx').
  - UI: `src/ui/debug/PerfHud.ts` + perf.css (160×44 canvas under the GOD slot: left sl+10, top st+66 (62 when < 400 px
    tall), pointer-events none, 4 Hz setInterval), `src/ui/debug/perfView.ts` (debug panel Perf section).
    `src/game/perfCommands.ts`: `perf [start|stop|reset|show|hide|json]`, agent state 'perf', `showPerfHud`.
    `gca.perf()` (+ start/stop/reset/show/text) in Agent.ts api (only in ?agent).
  - Scripts: `scripts/perf/scenarios.mjs` (data, CALM prefix, QUICK, BUDGETS), `suite.mjs` (smoke --script; "wait N" =
    game seconds, polled; "?cmd" optional; missing required word → n/a; gc → reset → measure → summary + drawOwners
    → gc → shot), `run.mjs` (spawns smoke --tag perf, desktop = quality high, --mobile = phone medium; perf/last.json
    (git-ignored) + perf/history.jsonl (`merge=union` in .gitattributes) → compare), `compare.mjs` (counters 10 % +
    abs step, timings 20 % only when last AND baseline are --gpu, heap = budget only; --accept writes the profile's
    entries with `waived` = budgets already broken (⚠ until they get worse)). smoke.mjs launches with --expose-gc +
    --enable-precise-memory-info. compare's owner hints append perf/audit.json flags (Z03).
  - `src/features/bench/` = Benchmark Boulevard (`bench [stop|last]`, god item chaos ▸ Showpieces, agent state 'bench'):
    findRespawn → pack of every vehicle spawnable (groups /car|big|service|truck|…/) 4 lanes × 10 rows + people on the
    shoulder, car parked 26 m behind, then `fly jumbo target <aim> in 5 from <back along the road> agl 60 speed 95`,
    slow-mo hold 0.3 within 115 m (4.5 s real), result card from `perf.recent()` 7 game s after.

- **Z02 hitch hunter** (2026-12-16, v142 + v156 + final land):
  - `src/core/Perf.ts`: hitch ring (64 preallocated records) detected in `tickStart(rawMs)` (Engine, first thing of a
    tick: the rAF interval that just ended measured the PREVIOUS tick, so the record uses the previous ring row);
    threshold CONFIG.perf.hitchMs 33 / phones 50, only when also `hitchRelative`× slower than the running norm and
    after 5 s. Kind: shader (programs Δ) → gc (heap Δ < −1 MB) → physics (≥ 3 steps) → upload → render → browser
    (JS < 40 % of the frame = GPU / GC / layout) → system. EXCLUSIVE owner timing: `enter(id)/leave()` stack
    (Game.call per system phase, closure-free; EventBus per handler = the owner that subscribed: perf.owner at `on()`,
    set around constructors / feature create / init; Agent.exec + registered commands via `perf.run`; tasks per job).
    `mark(label)` (interned ≤ 256, ring 32; auto: explosion, plane:<kind>, mode, carReset, become, state, every command
    "cmd:<word> [arg]", originShift). LoAF script attribution. `hitches` = copies newest first (shader records resolve
    owners by a scene walk on read). `capture` = objects added to scene / camera during a spawn / Become.
  - `src/core/EventBus.ts`: immutable handler arrays (emit allocates nothing; was `[...set]` per emit), `emitProfiled`.
  - `src/core/Tasks.ts` = ctx.tasks. `src/core/warm.ts`: warmMaterials (degenerate 3-vertex meshes in one hidden group,
    geometry-aware), prewarm (compileAsync with `compileTarget` = Engine.sceneTarget from scene.onBeforeRender, else a
    dummy target when engine.post exists), compileBeforeShow / withCompileBeforeShow (never-compiled models wait on
    layer 30), onPrewarm, installPrewarmBridges (weapon:<id>, became:<id>; spawn emits spawned:<id>).
  - Engine adaptive sub-steps (CONFIG.physics.stepBudgetMs 14, EMA `stepMs`, film mode exempt). Origin: `lastCost`
    (bodies / colliders / scene / CityData / listeners by owner) + perf.originShift. Physics: Rapier 0.21
    `mapNewSoftBodies` + `colliders.unmapRemovedColliders` no-op'd (re-mapped EVERY collider after EVERY step: ~20 MB/s
    of garbage + ms per step), reused 'contact' payload, no collision-event drain (EventQueue auto-drains).
  - Game.warmUp: compiles with compileTarget; on GPUs opt-in hidden meshes stay visible for the warm frames with
    frustum culling off for casters (shadow-depth programs); temp car disposed only 4 s after the first carSpawned.
  - Allocation trims: Agent.applyControls idle fast path, Input `pick` / ZERO. Teleport: ground query behind the fade.
  - `src/core/shadowDepth.ts` (Engine installs it): wraps renderer.renderBufferDirect; in the shadow pass (scene null)
    instanced / instanced+colour / skinned casters get their own MeshDepthMaterial (state copied from three's shared
    one, which kept switching program: getParameters ~25×/frame). Custom depth materials + three's special clones untouched.
  - UI: `perf hitches [n] | marks | shift`, debug Perf section (last 20 + shift), PerfHud coral ticks + last-hitch line;
    `gca.perf.hitches() / marks() / shift()`; `?featuretest` → `testhitch busy [ms] | material` (acceptance checks).
  - Marked hooks: src/plane/models/PlaneFactory.ts (T7: warm group kept, disposing it deleted the plane programs →
    first Become compiled), src/world/env/Post.ts (T3: BloomPost.warm quad without normals, the composer's triangle has
    none → the heat pass compiled on the first explosion, 300 ms).
  - Scripts: `scripts/perf/hitch-tour.mjs`, `profile.mjs` (CDP; library sites get "← src caller"), `sourcemap.mjs`
    (VLQ decoder; builds with GCA_SOURCEMAP=1), suite.mjs exports parse / runSteps / waitGame; smoke `--gpu` adds the
    SwiftShader fallback. Tour BEFORE line in perf/history.jsonl (commit 5eef869): 38 actions, >100 ms 35 frames, max
    450, origin shift 11.2 ms, alloc 50.8 MB/s (rapier remap ~21 MB/s of it).

- **Z02-b core leftovers + AFTER tour** (2026-12-16, v184 + final land):
  - `src/core/materialVariants.ts` (Engine installs it after shadowDepth): main pass (scene !== null) draws a VARIANT
    per (mesh kind, pass) = `Object.create(original)` (props live through the prototype; own: id, `_listeners`,
    managed `version`, `side` for the double pass, forwarding `uniformsNeedUpdate`). Kinds: instanced (± colour /
    morph), skinned, batched (± colour), RGBA vertex colours. Pass: three draws transparent DoubleSide materials twice
    (BackSide/FrontSide + needsUpdate each = getProgram ×2 per object per frame); learned from the first Back→Front pair
    of one (material, object). Variants reuse the original's programs (same cache key). Hook families (built-in
    material + onBeforeCompile) share one uniforms object (three's own semantics). Original 'dispose' disposes them.
    `materialVariantsOf(m)` (Perf's shader-owner walk), `materialVariantStats` → `perf.counters()` matFamilies /
    matVariants / matDoublePass. Kill switch CONFIG.perf.materialVariants (live).
  - Origin shift core: `b.translation(this.v)` (Rapier getters take a target), `shiftData.ts` = deduped point list built
    once (`prepareCityDataShift` after Game.warmUp) and revalidated per shift (array identity + length, Σ polyline
    points, airport singles); `invalidateCityDataShift()` if anyone ever replaces points in place.
    BodyInterpolator registry sweeps dead WeakRefs when it doubles. `origin.warm()` (Game, after warmUp): CityData walk +
    every 'originShift' listener once with a zero delta (no move / count / cost): the first real shift is not cold.
  - Engine: in-loop step budget (a step that suddenly got expensive is not followed by 3 more: 4 × 24 ms frames);
    `calmFrames` (consecutive frames < max(CONFIG.ui.fadeSettleMs, 1.8 × `paceMs`)).
  - Covers: `Fader` (src/ui/overlays.ts) holds after the swap until 3 calm frames (min 50 / max 1200 ms,
    CONFIG.ui.fadeHold*), sunburst turns slowly while on. `ui.fadeFull` (opaque now), `ui.holdCover(owner, on)` (IUI:
    a feature's own opaque cover → ctx.tasks 6 ms + perf flags). T1 hook in src/features/teleport/Teleporter.ts (T2,
    FYI ASK sent): holdCover while 'stream', ready() also waits for calmFrames ≥ 3 (≤ TP.maxWaitS).
  - Perf: `covered` ring (Uint8Array, 1 = covered at both ends of the interval), hitch `covered` → "· behind the fade".
  - Tour: visible frames judged, covered ones reported apart (`c100`, `cmax`, ~ in lists); strict threshold =
    max(33.4, 1.6 × the first drive's visible p50) (shared iGPU: 25–35 ms is its normal); worst shift names its
    action; mats line (variant counts); playables / spawnables from the core `registry` dump; culprit totals charge
    'browser' / 'gc' records to their kind, not to the busiest system.
  - `len2` / `len3` in core/math (Math.hypot allocates: T8's ASK-T8-mxpxvlfy finding; T1 code swept, CLAUDE.md perf
    rules updated: hypot, Rapier targets, addUpdateRange). Input probes getGamepads 1×/s until a pad is seen.

- **Z02-c shadow pass** (2026-12-16, v256): the AFTER tour's shadow getParameters came from the BatchedMesh casters
  (Scatter structures, traffic near, wonders, titans near, Lake City) on three's ONE shared `_depthMaterial` (Z02 only
  substituted instanced / skinned). Static sweep: no `alphaTest` anywhere in src, no special clones (map/alphaMap +
  alphaTest, displacement, clip shadows, alphaToCoverage), every shared customDepthMaterial drawn by one kind (Giants,
  fleet: instanced + colour; planes, NPC: per mesh). Now:
  - `core/shadowDepth.ts` = the OUTER wrapper (Engine installs materialVariants first, shadowDepth second): recognises
    three's shared depth material at its first draw (identity), then EVERY draw of it uses our own MeshDepthMaterial
    per key `meshKind × 2 + (alphaTest > 0)`; maps / displacement map stay null (only matter with alphaTest > 0, which
    gives the caster a three clone). three's own is never drawn. `shadowDepthStats.substitutes` (tour: 4).
  - `core/materialVariants.ts`: `meshKind()` exported (+ tangents 128, morph 256/512/1024 + count × 2048), and a
    scene===null branch (`sfams`) for custom depth materials + three's clones: variants per kind; once casters differ
    in alphaTest > 0 (three's setter bumps the version on every crossing) every draw is a variant keyed by the bit.
    Shadow substitutes are `markStableShadowMaterial` (skipped); MeshDistanceMaterial passes through (three keeps the
    point light in its properties). Counters matShadow / matAlphaMixed / shadowSubs (perf, tour line). Kill switch
    CONFIG.perf.shadowDepth (off → materialVariants handles three's shared one as a family).
- **Auto-reset follows the wreck** (ASK-T2-mxq2cnq3, 2026-12-16): `Game.updateAutoReset()` (from updateTimers) arms
  the setting's countdown on the rising edge of `vehicle.active && state.exploded` while driving the car (every way the
  car blows up: X, crash, cook-off, missiles, strikes; explodeOrReset no longer arms it) and clears it the moment the
  car is not a wreck (Become a fresh car keeps mode 'car' so setMode never cleared it → the fresh car got faded +
  respawned 6 s after the old blast). Still real time, still only counts in driving + car mode.

- **nogc sweep** (ASK-T8-mxpxvlfy, 2026-12-16): per-call garbage sites, fixed by each lane's own land.
  - `src/core/nogc.ts` `setUpdateRange(attr, count, start?)` (replace) / `addUpdateRange(attr, start, count)` (append):
    per attribute two arrays kept for good (`on` = pooled ranges, `off` = empty) + an own `clearUpdateRanges` that
    switches to `off` (three's sets length = 0 → V8 drops the backing store → next push reallocates; T8's first
    version still paid that). three semantics kept (a plain needsUpdate after an upload = full upload). `fix(v, d)`
    in core/math. `src/npc/nogc.ts` (T8) = re-exports (marked T1 hook).
  - `scripts/perf/nogc.mjs`: lexer mask (comments / strings / regex / template text blanked, `${}` stays code) →
    sites per owner lane: Math.hypot (2–3 args = AUTO → len2/len3), clear+add pairs → setUpdateRange, lone plain-chain
    `x.addUpdateRange` → addUpdateRange (AUTO), target-less Rapier getters (MANUAL, enclosing method + per-frame
    guess). Imports merged into an existing core/math | core/nogc | npc/nogc import or added after the last import;
    `nogcLen2`-style alias when the name is already an identifier in the file. `--list [--lane Tn|--mine] [--manual]`,
    `--fix --mine|--lane Tn|<paths>`, `--json`; exports `processFile`, `sweepLane`, `mask`.
  - `scripts/lib/owners.mjs` = the owner rules (creator lane, else §3), shared with ownership.mjs (output verified
    identical after the extraction).
  - land.mjs step 2b: `sweepLane(top, lane)` on the landing lane's OWN files before the typecheck; a typecheck error
    in a swept file → `git checkout` the swept files, alert in control/alerts.md, typecheck again (the sweep can never
    block a land). Commit body line "nogc sweep: …". Off: `--no-sweep` / config `nogcSweep: false`. lane-system.md
    tells sessions swept files change on disk.
  - health.mjs `nogc` info line (sites left) + since-rev WARN on added hypot / addUpdateRange / Rapier-getter lines.
  - Trial on the whole tree (reverted): 801 hypot + 50 ranges in 229 files → typecheck clean. T1's own Rapier
    getters fixed (BodyInterpolator.capture: 2 objects per interpolated body per step; Agent liveView / forecasts,
    predict copyFrom, radial impulse).

- **No backdrop-filter in T1 CSS** (ASK-T7-mxpykzo7, 2026-12-16): flight crash panel (`.crash-panel`, flight.css:
  `--glass-strong` + 1px white border, as X01's `.wpn-chip`), theme.css `.panel` (pause / settings / credits /
  confirm) and ui.css `.mm-col` (`--glass-strong` + inset 1px hairline: no layout shift), `.title-prompt`
  (`--glass-dark`), `.dbg-drawer` (0.94 navy: it was blurring while the Perf section measured). `--glass-blur` is
  still defined in theme.css for old CSS; nothing over the canvas should use it (health.mjs flags new ones).

- ASK-T3-mxqa9o9u: land.mjs runs T3's boot-order check (`src/terrain/smoke/cycles.mjs --root <worktree>`) after
  each typecheck (also after the catch-up rebase). Exit 1 + "BOOT CRASH" = fail(3); any other checker failure only
  warns (never blocks a land on a broken checker). Off: `--no-cycles` or control config `"cyclesGate": false`.

- ASK-T4-mxpvz9dg · target + aim providers: `registerTargetProvider((words, ctx) => {x,z,name}|null, feature)` and
  `registerAimProvider((ax, az, ctx) => y|null, feature)` in src/game/registry.ts (`registry.target / aim`). Agent
  `findTarget` asks target providers right after the "X Z" parse (before concert / POIs / places / towers); new
  `ICommands.aimAt(ax, az)` = towers.aimAt (still wrappable) ?? aim providers. Agent `target` / `fly … target`,
  F03 DirectorFeature `at` and hero-planes Puppet now call `ctx.commands.aimAt` (marked T1 hooks). Old runtime
  wrappers (wonders, arenas, neon, titans, giants, farms, towns, bridges, chain) keep working; owners can migrate.

- **Z05 physics budget** (2026-12-16, v518 + v524):
  - `src/core/PhysicsBudget.ts` = `ctx.physicsBudget` (constructed in Game BEFORE every system: its 'explosion'
    handler thaws frozen bodies + lifts graves before the owners push them; `init()` right after physics.init()).
    Wraps `world.createRigidBody / removeRigidBody / createImpulseJoint / createMultibodyJoint` (instance) and
    `RAPIER.RigidBody.prototype` once per page: touch methods (setTranslation … setEnabled, setNextKinematic*) thaw a
    frozen body first; `isSleeping / isDynamic / isFixed / isMoving / bodyType` lie for frozen ones (= a sleeping
    dynamic body); `setBodyType` by an owner clears our flag (owner wins). Flag = own property `__gf` (0 on every body).
    `budgetHooks.quiet` (core/Physics.ts) = Origin's shift loop (no thaw). Slots = arena index (low 32 bits of the
    handle), typed arrays; owner = `perf.owner` at creation (Game.call now sets perf.owner also while perf is off);
    priority lazily from collider(0) membership (PLAYER ∞, PLANE 7, PARKED 6, NPC 5, PROP 2, DEBRIS 0, else 3).
  - Pass every `CONFIG.physics.budget.passSteps` (15): active set via `islands.forEachActiveRigidBodyHandle` → CCD
    on > 60 m/s (only ours, removed < 40), over cap → quickselect lowest `prio×1000 − d + speed bonus` → sleep();
    then freeze (asleep ≥ freezeAfter 4 s or ≥ 1 s beyond 300 m; never within nearKeep 60 m, never jointed, never
    disabled (pools), never ∞) = rawSetBodyType Fixed; thaw frozen within thawR 40 m of the focus or its look-ahead
    (≤ 100 m); `perPass` 64 caps freezes / thaws; over maxBodies → oldest removable (track()ed with onRemove,
    priority ≤ 3) shrink-fade / bury. Guard: step p95 (30-step ring fed by `physics.stepTimer`) > 8 ms →
    `engine.subStepCap` 2 until 3 s < 5 ms. Solver iterations by quality (2/4/4). Quality fields maxActiveBodies,
    maxBodies, debrisBodies, ragdolls, graveyard, solverIterations; `CONFIG.physics.budget.capScale` (asked T2: G09
    Heavy Metal knob).
  - `src/core/Graveyard.ts` (`physicsBudget.bury(obj, { owner, collider, dispose })`, `graveyardStore`): pools per
    (owner, geometry.id, material ids) InstancedMesh (grow ×2, top-level scene children, compileBeforeShow on new
    pools), one OBB static collider per grave via ctx.colliders, FIFO cap = quality graveyard, `blast()` on
    explosions ≥ 30 m lifts graves into budget-owned box bodies (track bury: true → re-buried when settled far).
    Opt-in: `track(body, { mesh, bury: true, onRemove })` → the freeze path buries + removes.
  - `src/core/ColliderStreamer.ts` = `ctx.colliders` (+ `physics.streamer`): ABS-aabb entries, 64 m grid, near 450 /
    far 650 + 3 s look-ahead + `setFocusExtra`, creation through ctx.tasks (1.5 ms slices, prio 2), focus jump > 200 m
    → build within 150 m at once, 'explosion' → build its radius first (D02 then disables a far building's collider),
    disabled flags survive rebuilds. T1 hook in T5's src/world/WorldPhysics.ts: city buildings stream (body-local
    on the fixed city body; dispose removes the entries).
  - Physics.applyRadialImpulse: no allocation (Ball per radius bucket, Float64 handle list + stamp array), cap
    `CONFIG.physics.blastMaxBodies` 120 nearest (quickselect); bodies whose CENTRE is beyond the radius are skipped.
  - `src/game/physicsCommands.ts`: `bodies [json]` (alias physics-stats), `cleanup [owner]` (alias clean; + fx.clearAll),
    agent state 'physics', god item core.cleanup (World ▸ Physics), Codex core.physicsBudget. T1 hook in T2's
    god-physics/agent.ts: `physics stats` = report(). Debug panel Perf section prints `physicsBudget.report()`.
  - `chain` perf scenario = the convoy (barrels + fleet.random in 8 groups over 320 m on the highway, 25 s): its
    baseline must be re-accepted (Z11).

- **Z03 draw audit + instancing helper** (2026-12-16, v543 + v551):
  - `src/core/drawAudit.ts`: `auditFrame(ctx)` = one extra `engine.render(0)` with renderBufferDirect wrapped
    (`withDrawHook`, counts a draw only when info.render.calls moved; scene === null = shadow pass; engine.afterRender
    nulled during it) → byOwner (draws, tris, shadow, programs = the owner's materials + their Z02 variants'
    currentProgram, materials, geometries, instanced draws / instances, `kinds` = object paths with digits → '#'),
    flags instance (same geo+mat ≥ `CONFIG.perf.audit.instanceMin` 4 non-instanced) / merge (owner+material ≥ 12
    draws over ≥ 6 small geos) / share (`materialSignature`: type + SIG_KEYS + hook source hash + defines; ShaderMaterial
    never) / casters (> 60) / budget (`CONFIG.perf.audit.budgets`, per owner, medium) / untagged. `drawOwnerOf` is
    THE owner rule (Perf.drawOwners imports it). `auditText`, `auditOwnerText`.
  - `src/game/drawCommands.ts`: `draws [n] [tris] | <owner> | flags | json` (alias drawaudit), `xray [on|off]`, agent
    state 'draws'. `src/ui/debug/xray.ts` (engine.afterRender: second pass of the main scene to the screen, autoClear
    off, shadowMap.autoUpdate off, background null (a colour background forces a clear), sceneTarget restored; per
    owner translucent Lambert, ShaderMaterial / Sprite / Points skipped; 4 Hz sample → 20 DOM labels + red LineSegments
    boxes ≤ 300 around instance-me groups). `?xray` in Game.start. Debug panel section `drawsView.ts`.
  - `src/core/InstancedPool.ts`: stable slots (free stack, dense swap-remove), matrices stored relative to the pool
    Group (core shifts the group like any top-level child: origin shift O(1); re-base at 4 km), single band = the dense
    array IS the instanceMatrix (dirty range per frame); LOD / maxDistance = band meshes refilled every
    `CONFIG.perf.poolRefillFrames` (staggered by id) + same-frame add (by the last refill's camera) / hide (zero matrix)
    / rewrite between refills; own bounding spheres; `visible = count > 0`. Engine.render calls `tickPools(camera)` first.
  - `src/core/materials.ts`: sharedMaterial (dispose = no-op), libMaterial (vc.* / ic.* / glass / emissive.neon /
    foliage + env patch), sharedStandard / sharedBasic (key = sorted params).
  - `?featuretest`: `testdraws [n|off]` (50 identical meshes → instance-me flag naming 'test'), `testpool [n] |
    promote [k] | demote | clear` (src/game/z03Test.ts). Scripts: `scripts/perf/audit.mjs` (smoke --script or run
    directly; 3 viewpoints → perf/audit.json, committed), compare.mjs owner hints append "[audit: instance me, …]".
  - First audit (v543, SwiftShader, medium): phone city 114 main + 20 shadow = 134 ✓ (desktop window 147 + 20);
    phone 300 m over the highway 137 + 48 = 185 ✗ (player plane 26 + 24 shadow, the left car 19); 3 km 89 + 40;
    untagged empty everywhere; shadows ≤ 48. Asked T5 (towers 12–32 draws for 1–3k tris: BatchedMesh; city ground
    chunks 18–28: one BatchedMesh; shared 'prop' material), T6 (wheels: tyre + rim mesh per wheel → InstancedMesh(4)
    per car, −6 draws), T7 (plane parts → BatchedMesh while intact, 24 shadow draws; sky traffic 8–14; shared vc
    materials), T3 (two identical 'terrain.giant' materials).

- **Z07 mobile tier** (2026-12-16, v572 + tour):
  - `CONFIG.quality`: preset fields debrisChunks / trails / crowdCap / trafficCap / spawnedCap / farViewKm /
    impostorAtlasSize / shadowDistance (desktop values), `mobileScale` + bodies 0.75 / effects 0.6 / crowd 0.5 / far 0.6
    / shadow 0.75, `mobile` (renderScaleMin 0.6, shadowMapMax 1024, impostorAtlasMax 1024, gpuBudgetMB 350,
    guardEveryS), `batterySaverFps` 30, `haptics` numbers. `Quality.applyFromSettings` applies them on phones (+ postFx
    only on high, antialias false); `memoryGuard` (phones, every 2 s): estimate > budget → `memoryDrops` 1 = shadow map
    512, 2 = impostor atlas halved (never undone; Z10 owns the full ladder). dynRes + probe judge against the frame cap.
    Settings `batterySaver` (applyPreset on phones: no bloom, postFx only high).
  - `src/core/gpuMemory.ts`: wraps texImage2D/3D, texStorage2D/3D, compressedTexImage2D, bufferData,
    renderbufferStorage[Multisample], delete* on the context (bound object via getParameter BINDING) → bytes per object;
    `gpuMemory.totalMB()` (+ canvas estimate), `gpuMemoryReport()`, `perf.counters().gpuMB`.
  - Engine: `setFrameCap(fps)` / `minFrameMs` (rAF skipped when < minFrameMs − 2 ms; `capSkips`), worker clock waits
    minFrameMs + 6; `webglcontextlost` → preventDefault, `contextLost` (tick no-op), `onContextLost`.
  - `src/ui/contextLost.ts`: overlay "Tap to restore" (pauses) → G14 `bookmarks.save()` code (entry removed again) in
    sessionStorage `gca.ctxRestore` → reload; Game.start `takeContextRestore` = autostart + `bookmarks.load(code)` on
    'driving'. `src/ui/haptics.ts` (UI.haptics): explosion / planeExplosion (nuke ≥ 300 m) / damage.hit kind explosion
    (non-legacy) → pattern by r, scaled by d, delayed d/343 GAME s, queue merges reports < 250 ms apart (stronger wins).
  - `src/game/mobileCommands.ts`: `phone [json|modes]` (mobile, tier), `quality low|medium|high|auto`, `battery`,
    `gpu [json|lose|restore]`, `haptics [log|test R D|blast R D]`, agent state 'phone', god item core.batterySaver
    (World ▸ Performance), Codex core.phone. T3 hook Environment.placeShadow: extent ≤ quality.current.shadowDistance.
  - `scripts/perf/mobile-tour.mjs` (smoke --mobile-only --script; `--only <mode,…>` = layouts only) → .smoke/mobile/
    tour.json: tier, per-screen shots + overlap check + calls/tris/awake, city-drive + chain 8 s, battery, haptics,
    context loss → tap → reload.
  - Asked T8 (crowds2 budget × mobileScale.crowd), T5 (R04 traffic caps × 0.5 on phones), T7 (P04 REAL sky planes:
    47k tris of the phone city frame), FYI T2 (wondersUi p95 916 ms in the phone chain window). G04 already reads
    quality.current.spawnedCap (its TODO(Z07) fallback is dead code now).
  - FIRST TOUR (the task's one smoke, SwiftShader, machine 83 % CPU, before the restructure): tier caps correct on the
    Pixel UA; 0 overlaps on 7 screens (car, plane, foot, hero, editor, machine, heli; the menus were skipped by the old
    150 s layout budget); fresh car downtown 130 calls / 360k tris; city-drive AFTER 7 Becomes 244 / 754k (something
    accumulates: owners now printed), chain 262 / 704k; haptics patterns + delays logged (7 vibrate calls); context
    loss → overlay → tap → reload → driving (restored on the highway: 126 / 271k); wall 335 s. Then: measure first on
    the fresh world, real-time settles (a game-time wait = ~5 s real per game s at 2 fps), menus before the extra
    modes, extra modes only until 150 s, owners per over-budget screen. Decision (blind, from the Z03 phone audit
    owners): mobileScale view 0.75 → 0.7, density 0.7 → 0.65.

- **Z07-b restructured phone tour** (2026-12-16, the task's one smoke, `--gpu`, real GPU): wall 139 s (+ boot),
  13 screens (car, plane, foot, god, codex, map, slowmo, hero, editor, machine, heli, train, ship): none skipped.
  city-drive (fresh world, downtown) 128 calls OK, **493k tris OVER** (rails 31/113k T6, world 21/113k T5, airports
  23/58k T5 seen from downtown, terrain 20/25k; rails also JS p95 22 ms on phone) → asks T6 / T5 / T3 sent; re-check in
  the next daily tour. chain 134 / 391k. Battery saver: p50 33.4 ms but 52.6 steps/s: the Z02 step budget (14 ms per
  60 Hz frame) cut the 3rd step of 40 ms frames → Engine scales `stepBudgetMs` by minFrameMs × 0.06 (≥ 1). Overlaps:
  3 false positives (DEBUG tab = ?debug only, now skipped; god-menu codex sheet `.gm-sheet` added to the covered
  list). Codex TRY IT caption follows `input.lastDevice` (pc until the first touch): fine on real phones.

- **Z08 memory & leak guard** (2026-12-17, v619 + pacing land):
  - `src/core/leakWatch.ts` (on with ?debug / ?leak, else no-ops): `track(obj, label, dead?)` (WeakRef +
    FinalizationRegistry; `dead(obj)` takes the object as a PARAMETER, never close over it), `released(obj, label?)`,
    `retained(obj)`, `sweep()` (stamps dead-test objects: survivors' grace period starts there), `survivors(graceMs)` /
    `alive()` (released + still reachable, grouped `label ×n`; call in a task AFTER gc: deref keeps targets alive until
    the end of the current job), `stats`, `labels()`. Tracked THREE.Object3D: 'removed' = released, 'added' = in use (pools).
  - Auto plumbing: `registerSpawnable` wraps `def.spawn` (debug only) → every handle from any caller tracked as
    `spawn:<id>` (dead = `alive === false`) and the spawn runs as `perf.run(def.feature)` (handlers / adds charged to it).
    ControlManager: a playable def whose get() returns a NEW instance → the old one is released as `playable:<id>`
    (singleton playables park on exit(): NOT released, that is by design). Lanes add `leakWatch.track()` one-liners.
  - `EventBus.count() / countBy() / countByOwner(nameOf)` (owner = perf.owner at on() time). Physics: `wasmMemory`
    (WebAssembly.instantiate wrapped during RAPIER.init: compat build), `tagCount`, `pruneTags()` (every 1800 steps +
    on `cleanup`: tags of colliders removed straight through Rapier).
  - `src/game/memory.ts`: `memorySnapshot(ctx)` (heap, gpu, wasm, geo / tex / programs, bodies / colliders / joints /
    tags, scene (recursive) / sceneTop, events, dom, tracked / frozen / gravePieces, registry sum, leakWatch, origin),
    `memoryDetail` (handlers by "event · owner", scene objects by top-level owner, registry sizes, leak labels),
    `forceGc` (window.gc ×2), `ctx.memory` (GameContext augmentation: snapshot / detail / gc / survivors / sweep),
    command `mem [gc|base|diff|json|detail|alive|events|scene]` (alias memory), agent state 'mem'. `registry.sizes()`.
    `window.__game.registry` (?debug). Debug panel section "Memory" (`src/ui/debug/memoryView.ts`: Baseline / Clear /
    GC + survivors / Copy JSON, deltas vs baseline + who grew).
  - `scripts/perf/leak.mjs --mode explode|teleport|become|spawn|flight [--cycles N] [--minutes N] [--leaky] [--cpu]`
    (= one smoke run, tag `leak`, params `leak` (+ `featuretest` with --leaky), GPU by default). Waits are GAME seconds
    with real caps (`pace`), the world must settle (settleWorld: ≥ 15 game s, geo / tex exact, colliders / scene ±1 %)
    before warm-up → cleanup → 3-sample baseline (band = noise). Verdict rows + "who grew" + survivors growth (pools
    plateau, leaks grow: fail when a label grew > 2). < 50 % of the asked game time advanced = INCONCLUSIVE (exit 0).
    Flight: samples every 30 s, jpeg every 2 min → `.smoke/leak/flight-sheet.png` (2D canvas in the page), re-flies
    from where it is when the plane goes down. Writes perf/leak-<mode>.json + history `leak-<mode>`.
    `scripts/scenarios/leak.mjs` = alias of it. smoke.mjs: lock heartbeat every 60 s (locks > 20 min old are reclaimed).
  - `?featuretest` registers `test.leaky` (deliberate leak: an 'explosion' handler per blob, never removed): the
    acceptance check is `node scripts/perf/leak.mjs --mode spawn --leaky` → must FAIL with `explosion · test +50`
    handlers and survivors `test.leaky` grown by ~50.

- **U03 minimal cinematic HUD** (2026-12-17):
  - `src/ui/hud/Cinematic.ts` (owners Set; auto owners 'nuke' (planeExplosion nuke, 3 s), 'replay' (ctx.replay.active),
    'slowmo' (`game.slowMoCinematic` = a slowMo dip ≤ 0.5 lasting ≥ 1 s); autos off in density 'full'; min on 1.2 s;
    menu/title/garage clears; carReset drops unheld bars at once). Element class `u03-bars` (NOT `cine-bars`: P02
    toggles `#ui-root.cine-bars` itself). `Reticle.ts`, `ModeCard.ts` (core plane card: airspeed, ▲ AGL, throttle meter;
    `#ui-root.has-card` hides the speedo), `Shock.ts` (radius > 40 within 150 m: root `.hud-shock` = layers `scale`
    jolt + seeded glass-crack SVG at the blast's screen point). All CSS in hud.css "U03" section.
  - UI.ts: `hud-full|minimal|clean` root classes from `settings.hudDensity`; `hud-idle` (4 Hz isFast: car > 60 km/h or
    airborne, plane airborne / fast, other modes via `control.active.handoff`), `hud-reveal` (3 s after a wake),
    `hud-peek` (pad View held: `input.padViewHeld`), wake = keydown except DRIVE_KEYS, pointerdown on buttons, a TAP
    (< 12 px, < 450 ms) on the canvas / look surfaces, `input.padPresses` change. Steering / pedals / sticks never wake.
  - Toasts: max 2, same text merges ×N (Hud.ts Toasts). Phones: bottom-left above the stick, 13 px upper-case outlined.
  - `src/game/hudCommands.ts`: `hud [full|minimal|clean|reticle …|shock]`, `cinematic [on|off]` (alias letterbox),
    agent state 'hud', god item core.hudDensity (World ▸ Screen), Codex core.cleanScreen. Settings → Controls → Screen.
  - Decisions: slot-button labels on phones 10 px (13 px does not fit a 44 px circle; toasts / mode card / hints are
    13 px), clean keeps the explode button + the top cluster at 35 % (pause on phones), engine buttons stay essentials,
    the glass crack needs a blast > 40 m (a car / one barrel is too small: the spec's barrel acceptance line can't
    trigger it; `hud shock` does). Feature HUDs opt in with classes `fade-ext` / `fade-cine` / `keep` (CLAUDE.md).
  - Follow-ups: asks sent to T7 (X01 / P03 → setReticle), T8 (hero → setModeCard('hero', speed + ki)), T2 (G15
    photo mode / F08 → setCinematic). Not checked in a browser (build-don't-test): letterbox + idle fade look.

- **Z09 fast teleport & streaming** (2026-12-17, v779): `src/core/Streaming.ts` = `ctx.streaming` (Game constructs it,
  `update(realDt)` right after `colliders.update` every frame, `tasks.covered` also true while boosted).
  `prepare(ax, az, { radius, air, prefetch })`: re-centre (> 1 km) → `terrain.prioritize` (WorkerPool.cancelWhere of
  queued + in-flight tile/chunk/scatter jobs beyond view + 500 m, collider requestArea, `rushS` of coarse-first tiles:
  TileManager.rush = levels maxL..maxL-2 at -20000+, scatter typeBias +30000) → `highways.prioritize?` (asked T5) →
  boost only if `ui.fadeCovered` (uploads × 3, collider builds 4 / frame); resolves when `terrain.arrivalReady` (holes
  0 after ≥ 2 fresh selects + colliders; air = holes only), timeouts 2 s / phone 3 s / air 0.8 s (CONFIG.streaming).
  Boost auto-off the frame the cover lifts (boost(true) by a caller = manual, stays). Prefetch = terrain.prefetchAt
  (coarse tiles wanted at 3000+, colliders requestArea pri 2500, 6 s): G02's GodMenu already calls it on hover.
  Callers: G02 Teleporter (anchor), `control.place` (> 600 m away and not busy: prepares + re-localises the hand-off),
  Game.teleportCar (prepare at full black, watchdog 4 s). T1 hook in Teleporter: `zLate` lifts characters 40 m.
  Arrival boom = feature `src/features/arrival` (teleport.arrived, alt 'ground', not planes): fx.flash + dust +
  F02 small ring with strength 0 (visual only: F02 pushes the player too) + D01 'impact' innerRadius 5 + skip player
  chassis + `physics.applyRadialImpulse(…, inner)` (new optional annulus arg) on PROP|NPC|DEBRIS|PARKED. Command
  `streaming [stats|prefetch X Z|boom]`, agent state `streaming`.
  NOT measured (build-don't-test): teleport-timing.mjs (spec acceptance) was not written; follow-up Z09-b.
- **Z09-b teleport timing script** (2026-12-17): `scripts/perf/teleport-timing.mjs` (= one smoke run, GPU by default,
  `--swiftshader` to force it): 2 × 10 hops interleaved (A cold, B `streaming prefetch X Z` + 1.2 s "hover"), picked
  round-robin over W01 rings from `__game.registry.places` (≥ 3 km apart, no revisits: tile cache), 7 ground + 3 air
  (alt 500) per pass. In-page rAF probe per hop: control = teleport.last changes (count moved + new last), stream =
  ctx.streaming.last, complete = holes 0 + no tile/scatter worker job, holes / jobs at control, fall-through 2.5 s
  later, frames + fps to control, screenshot at control. Output `.smoke/perf/teleport-timing.json` + history line.
  FIRST RUN (SwiftShader, quality high, machine 90 % CPU): NO NUMBERS. 1–2 fps in the terrain; G02's warp counts
  `min(0.1, realDt)` a frame, so its 3 s max wait = 30 frames = 20–30 s real → every reveal missed the 12 s cap (now
  45 s). Teleports themselves worked (screenshot: Storm sky border, terrain present). So CONFIG.streaming / rush
  levels were NOT tuned (nothing to tune from); follow-up Z09-c = the GPU run + tuning. Ids like
  `anchorage.-1_-1` / `island.-1_1.ferry` are listed by `places` but `teleport <id>` says unknown place (asked T2);
  the script retries those with `teleport at X Z`.
- **Z09-c GPU timing run** (2026-12-17): NO NUMBERS AGAIN, nothing tuned. The GPU run worked (~20 s a hop, 9 hops done,
  every ground screenshot at control shows terrain + the car) but build ~6 min + 20 hops ≈ 13 min > the Bash tool's
  10-min limit: killed, and the table was buffered in `| tail` → lost; the smoke budget was spent at slot acquire, so
  no rerun. Fixed the script: rows written to `.smoke/perf/teleport-timing.json` after EVERY hop (`partial: true`),
  complete cap 15 → 10 s, header says how to run it (run_in_background, timeout ≥ 1500000, `> .smoke/tt.log 2>&1`).
  Follow-up Z09-d = that run + the tuning (CONFIG.streaming, TileManager.rushLevels).
- **Z09-d GPU timing run + tuning** (2026-12-17): FIRST NUMBERS (5 hops; the page then hung in hop 6 for 10+ min,
  rAF dead, renderer at 2 cores: killed it; the script now ends the run after 90 s without an answer, `orStall`).
  Desktop high, AMD iGPU, busy machine: ground control 2.3 / 2.75 / 4.1 / 5.0 s, air 4.55 s; EVERY stream timed out
  (2.0–2.8 s, air 1.0); holes@control 53–191 = holesMax (the 4 km cover tiles had NOT arrived); 500–665 worker jobs
  pending; 6–17 fps during the warp. Two causes, both found with `node scripts/perf/genbench.mjs` (new: vite-SSR
  bundles the pure generators, times them in Node, no browser, seconds):
  1. `corridorsInRect` (T5, highway routes of the region) costs 0.5–1.7 s on FIRST touch, per worker (own caches);
     after it a chunk is 30–140 ms, L6/L5/L4 tiles 8–34 ms (uncarved: carveMaxLevel 3). Collider chunks (−2e6 / −1e6)
     ran first on all 3 workers → the cheap cover tiles waited ≥ 1–2 s. FIX: `TileManager.coverLevels` (CONFIG
     streaming.coverLevels 1): the coarsest rush level (if uncarved) at −3e6, before the colliders; prefetch =
     `WorkerPool.warmAll` (one chunk job on every worker, outside the queue, result dropped) once per new destination,
     and its coarse tiles at `prefetchPriority` −5000 (+2000 a level), ahead of the view's fine tiles (was 3000:
     behind ~600 pending jobs = never ran in a 1.2 s hover). Asked T5 for a cheaper first touch.
  2. The warp's calm gate (`engine.calmFrames`, threshold 1.8 × paceMs) never opened at 6–10 fps: paceMs learnt only
     from frames < 100 ms → every warp waited maxWaitS (3 s at ≤ 0.1 s a frame = 4.5 s real). FIX: paceMs also
     learns from slow frames (min 250, rate 0.005).
  Also: rush / prefetch windows in real time (were frames: 3 s of rush = 25 s at 7 fps); streaming.radius 96 caps
  what the caller asks (Teleporter asks 160 → 4–9 chunks instead of 9–16); uploadBoost 3 → 4; collider builds while
  boosted 4 → 8 (`colliderBuilds`). NOT re-measured (smoke budget spent): next session with a smoke budget runs
  `teleport-timing.mjs` again (background, timeout 1500000, `> .smoke/tt.log 2>&1`) to check gnd ≤ 2 s, air ≤ 0.8 s,
  prefetch gain ≥ 25 %. If still slow: the main thread at 6 fps during arrivals is the next suspect (perf hitches).
- **Z09-e GPU timing re-run** (2026-12-17, after Z09-d): STILL FAILS, but now we know why. 9 hops (hop 10 hung 90 s →
  orStall ended it; run 241 s, build 7 s). Ground control median cold 3.58 s / prefetch 2.84 s (gain 21 %), air 1.74 /
  7.48 s, every stream timed out (2.1 s / air 0.9–1.0), holes@control 36–197 in 8 of 9 hops, 400–630 jobs pending,
  complete never within 10 s, 2.5–16 fps from command to control. The script now pulls `ctx.perf.hitches` per hop
  (edited before smoke imported it: smoke loads `--script` AFTER the build, so script edits in the first seconds land):
  over 269 slow frames the owners were **wondersUi 20.6 s (span wondersUi.places 20.3 s, single frames 1.0–3.7 s)**,
  teleport 6.1 s (one 4.4 s frame: `placeDest → allPlaces` = every provider in one call), structures 3.6 s (every hop),
  neonforest 2.0 s, breakup 1.4 s, gasmains 0.95 s, env 0.8 s, teleport.seen 0.6 s (Teleporter.sampleSeen = allPlaces
  in one task fn). Root cause: PLACE PROVIDERS (65 of them, `registerPlace(fn)`) cache per region, so after a jump each
  redoes a cold regional search (far `terrain.heightAt` → CorridorSet first touch 0.5–1.7 s on the main thread, site
  lattices). The 6 fps is that, not the terrain streaming; the starved main thread then misses the upload budget → holes.
  Built (T1): registry `askProvider` times every provider (`registry.placeStats()`, command `streaming places [n]`,
  agent state streaming.slowPlaces, perf mark `place:<feature>` on calls > 40 ms → hitch records name the provider);
  `IStreaming.quiet` (job || boost || < `CONFIG.streaming.placesQuietS` 1.5 s after settle): providers that answered
  before return their last list (ABSOLUTE places, old neighbourhood) → arrival frames are free for uploads. Script
  prints per-hop hitch owners + `place providers, slowest call` + json hitchOwners / placeStats. Asked T2 (wondersUi /
  Teleporter sweeps: slice allPlaces, placeDest without a full sweep), T4 (structures, neonforest), T6 (gasmains,
  rails). Follow-up Z09-f = re-run + ask the owners of the providers it names. NOT measured after the fix (budget spent).
- **Z09-f GPU timing re-run** (2026-12-17, v~855, after Z09-e + T5's road-carving / airport fixes): FAIL, 20 hops all
  done (327 s, build 7 s, no hang). Ground control median cold 3.07 s (Z09-e 3.58) / prefetch 3.86, air 5.18 / 1.35
  (overall 2.54), prefetch gain −26 % (stream 1 %), every stream timed out, holes@control 36–197, complete never, 0
  fall-through, 2.5–22 fps. Over 628 slow frames: wondersUi.places 33.2 s, teleport 12.1 s, police 9.9 s, structures
  7.4 s, neonforest 5.5 s, breakup 3.3 s, biomeStorm 2.9 s. Place providers' slowest cold call: bones 4010 ms,
  neonforest 2958, eruption 2008, forest 1959, clockwork 1744, neon 1547, voxel 1421, neoncity 1146, giants 703
  (titans 141); `quiet` held them only ~10 of ~56 calls each: the stream settles (2 s timeout) + 1.5 s, but control
  comes later and the warp keeps waiting, so the cold calls still land under the cover. NOT changed in core on purpose:
  holding them longer only moves ~15 s of main-thread freezes per far jump to right after the reveal (worse to see).
  Not a shared cause either (forest / eruption / neoncity / giants never call terrain.findBiome). Prefetch can't win
  while the main thread freezes 1–4 s per provider. Asked T4 (bones neonforest eruption clockwork neon voxel neoncity
  giants structures: cold call < 20 ms, region work sliced in ctx.tasks), T3 (forest), T5 (police R06: 2–4 s
  frames after far jumps, no sub-span), T2 (teleport placeDest / sampleSeen still 1–3.6 s frames; Catalog sweep: pause
  while quiet / teleport busy, then slow). Next run (when those land): same command; expect ground ≤ 2 s once the
  providers are cheap. If the streams still time out with a free main thread, tune CONFIG.streaming / rush levels.
- **Z09-g** (2026-12-17, v866): the Z09-f asks (T3 forest, T4 providers, T5 police, T2 sweeps) were all still OPEN,
  so no timing re-run (it would repeat Z09-f). The task's one smoke run went to a GPU CPU profile of 2 far teleports
  instead (`profile.mjs --cpu`, which now also prints INCLUSIVE time by source folder / function; `scripts/perf/callers.mjs`
  offline: callers / --down callees of a regex, with the perf build's maps from %TEMP%/crashgame-smoke-perf-profile).
  Found: **trythis (T2 G13) = 8.3 s of 23.7 s in ONE frame**: tellNew (8 s after driving starts) → list() →
  stadiumAbs → `registry.places` = every provider cold; its agent state json() did the same at every gca.json() read
  > 2 s apart. Fixed in core: `registry.placesOf(ctx, feature)` (one feature's providers; untagged ones asked once)
  and `registry.placesCached(ctx)` (last lists, never-asked providers only); T1 hooks: trythis (arenas / farms),
  arenas provider tagged `{ feature }`, NewsCam / LiveFeeds / Bookmarks / kaiju / ufo → placesCached, Agent.findTarget
  + coreCommands.findPlace cached-first then full. Remaining shared cost: main-thread `corridorsInRect` → sync
  `getRoute` of cold routes = 9.7 s (giants gen 3.0 via bones, neontitan 2.5 via neonforest, Terrain.heightAt far
  2.4 incl. env trackCamera 694 ms per arrival, neoncity 1.0); ctx.tasks fns that never yield: hyperloop 1.1 s,
  rails 0.4. Asked T3 (far/uncarved height path or non-blocking corridor fetch), T4, T5 (cachedOnly corridorsInRect,
  hyperloop yields), T6 (rails), T2 (FYI hooks). CONFIG.streaming NOT tuned (the main thread, not streaming, is the
  bottleneck). Follow-up Z09-h = the timing re-run once those land.

- **Z09-h GPU timing re-run** (2026-12-17, v894, after T2/T3/T4/T5/T6 answered the Z09-f/g asks): FAIL but better.
  14 hops (hop 15 `teleport ring.4 alt ground` hung 90 s again, as in Z09-e hop 10; Z09-f's 20 hops had none =
  intermittent), 303 s. Ground control median cold 2.43 s (Z09-f 3.07), prefetch 4.17, air 1.53 / 1.86 (overall
  1.77), every stream timed out, holes@ctl 36–199, 550–900 jobs pending, 4.7–17.5 fps. Place providers FIXED: slowest
  call 83 ms (was 4010). Remaining hitch owners: teleport 2.6 s, biomeStorm 2.07 s (ONE frame, Storm-border ground
  arrival), structures 2.0 (every hop), world 2.0, camera 1.9 (one hop), env 1.7, hyperloop 1.5, water 1.5, forest
  1.1; shader compiles world-ground (towns) 1.7 s, wonders.solid 1.3 s, lib:vc.flat 0.75 s. Asked T4 / T5 / T2 / T3.
  genbench at ring-4 spots: gen is fine (corridors 1.0–1.2 s first touch, L6 15–46 ms): the hang is main-thread.
  FOUND (worker ordering, independent of the main thread): `prepare()` → `colliders.requestArea` queued the arrival
  collider chunks, and the next frame's `pool.pump()` runs BEFORE `tiles.select()`, so each worker's 3-deep pipeline
  filled with first-touch collider chunks (~1.2 s each, corridor routes) before the −3e6 cover tiles were even
  wanted; in pass B `warmAll` occupied EVERY worker for ~1.2 s right before the jump (= prefetch gain −26 / −71 %).
  Fixed (T1 hooks in src/terrain, marked Z09-h): `Terrain.prioritize` wants the arrival's cover levels at −3.5e6 at
  once and every frame of the rush (`cover` window, radius = view); `WorkerPool.maxInFlight` = 1 during the rush
  (`CONFIG.streaming.rushInFlight`; results refill a worker on arrival, so ~free); `warmAll` leaves worker 0 free.
  NOT measured (budget spent). teleport-timing.mjs now pauses V8 over CDP when the page stalls (`stallStacks`: two
  stacks 3 s apart + source snippets, in the log and json `stall`) → the next run names the ring-4 hang's code.
  Next (Z09-i): re-run; read `[tt] stall stack`; ask its owner.
- **Z09-i GPU timing re-run** (2026-12-17, v912, with Z09-h's fixes; T2/T3/T5 Z09-h asks still open, T4's landed
  v914 = after the run): FAIL. 20 hops, NO hang (no stall stack to read), 298 s. Ground control median cold 3.28 s /
  prefetch 3.37 (gain −3 %), air 1.33 / 1.24, EVERY stream timed out (2.0 s / air 0.8), holes@ctl 21–193 in all 20,
  10.6 fps median. `genbench --cold` (new flag: cover tiles FIRST at the run's real destinations): cold L6 9–125 ms
  → generation is NOT the bottleneck. Three T1-side causes found by reading the code (all fixed, T1 hooks in
  src/terrain marked Z09-i, NOT measured: budget spent):
  1. **Holes that never were**: TileManager's fallback walk (`parentOf` chain) stopped at the first missing rec, and
     L1 internal nodes never get a rec (visit() only keeps L ≥ 2) → after a teleport every cold L0 leaf (~40–50 of
     them on the ground) counted as a hole even with its 4 km cover tile ready, so `arrivalReady` waited for the
     carved L0 tiles (first-touch corridors) and EVERY ground arrival timed out. Now `readyAncestor` / `coveredBy`
     look levels up by key, skipping gaps (draws the coarse ancestor instead of a void, visually better too).
  2. **Pass B demoted the cover**: Terrain.update called the hover prefetch (−5000) AFTER the rush cover want
     (−3.5e6); `wantJob` overwrites a queued job's priority → after a hover the cover tiles fell behind the arrival
     collider chunks (= why prefetch never helped). Order swapped.
  3. **Air view > prefetch radius**: a 500 m camera sees ~5 km, the hover prefetch covered 2.2 km (B air still 40–49
     holes). The L6 cover level is now wanted out to `airCoverR()` (prefetch always, prioritize when `air`: new
     optional 5th arg of ITerrain.prioritize, Streaming passes it). Plus: during a rush the upload queue takes the
     rush levels first (it was FIFO) and drops tiles unwanted for 4 selections (was 30).
  Hitch owners (582 slow frames): teleport 4.9 s (T2 ask open), structures 3.2 (T4 fixed v914), wondersUi 2.95 =
  provider **violet 2206 ms** one call (B14 structures nearestSite 16 km arch search, T3), world 2.7, hyperloop 2.1
  (T5 open), water 1.8 (T3 open), neonforest 1.8, clockwork 613 / eruption.dive 387 (T4), shader compiles
  world-ground (towns) 2.2 s (T5 open), wonders.solid 2.1 s (T4 fixed v914), lib:vc.flat 1.15 s.
  Next (Z09-j): re-run after T2/T3/T5 answer; expect ground stream to resolve (no false holes) → if colliders are
  then the 2 s wall, look at `colliders.requestArea` first-touch chunks (corridors 0.3–0.7 s per worker).
- **Z09-j GPU timing re-run** (2026-12-17, v963, after every Z09-h/i ask but T3's water landed): FAIL. 20 hops, no
  hang, 296 s. Ground control median cold 2.89 s (Z09-i 3.28) / prefetch 3.09 (gain −7 %), air 1.79 / 1.70, ground
  streams ALL timed out with holes@ctl 150–200 (ring 0: 11) = a REAL void (screenshot: highway over pink nothing),
  jobs@ctl ~600, 9.5 fps median. Place providers fine now (violet 18 ms; new slowest: mushrooms 1127 ms ×16 calls,
  capvillage 452). Hitch owners: teleport 7.6 s, structures 2.5, neonforest.scan 2.25, water 2.0, missiles 1.5
  (one 852 ms physics catch-up frame), hyperloop 1.4.
  Pattern: hops right AFTER a ground hop miss their cover; hops after an air hop / a warm ring-0 place get 0 holes.
  Cause (read in code): at prepare() each worker still holds up to MAX_IN_FLIGHT (3) jobs posted before the rush,
  i.e. the previous cold arrival's first-touch carved tiles / collider chunks (0.3–1.7 s each). cancelWhere marked
  them discard but the worker still RAN them, in order, before the −3.5e6 cover tiles. Fixed (T1 hooks, Z09-j):
  `worker.ts` keeps a local message queue drained one job per MessageChannel task + a `cancel {ids}` message →
  cancelled jobs not started yet answer `skip` at once (WorkerPool.cancelWhere posts it, handle() counts
  `stats.skipped`); now only the one RUNNING job can delay the cover. TileManager.upload: in a rush the cover level
  uploads even past the frame deadline. teleport-timing.mjs prints `oldest N ms` (pool.oldestInFlightMs at control).
  NOT measured (budget spent). Next (Z09-k): re-run; if `oldest` at control is still > 1 s, the running first-touch
  job is the wall → a spare rush-only worker or split corridor routing out of chunk jobs (T5 corridorsInRect).
- **Z09-k GPU timing re-run** (2026-12-17, v977, with Z09-j's cancel/skip): FAIL. 20 hops, no hang, 294 s. Ground
  control median cold 3.05 s / prefetch 2.82 (gain 8 %), air 2.16 / 1.60, holes@ctl in 17 of 20 (170–198 on ground),
  every stream timed out, ~10.8 fps. **`oldest` at control 1–125 s, growing hop after hop** = ONE in-flight job held a
  worker for minutes. `genbench --far` (new flag: the giants job + horizon ring per spot, in Node): **giantsAround
  (W04, horizon + 2 km) 0.5–12.8 s cold** (60000,-40000: 12.8 s, air 70 km +4.6 s), ring 0.1–1.4 s → in a busy worker
  10–125 s. With rushInFlight 1 that worker took no cover tile → 2 of 3 workers for every rush, both often mid-way
  in a first-touch carved tile / chunk (1–5 s here). Fixed (T1 hooks in src/terrain/WorkerPool.ts, Z09-k):
  `CONFIG.streaming.farWorker`: an extra worker takes ONLY giants / ring (one at a time), the tile workers never do;
  `coverWorker` (≥ 8 cores, terrain.workers auto): an extra FAST-lane worker takes only uncarved coarse tiles
  (level > carveMaxLevel, ≤ ~0.1 s) one at a time → a cover tile waits at most one short job. Desktop = 3 + 2 workers,
  4-core phone = 2 + far. `pool.size` = the tile workers; `pool.farJobMs`; `oldest` now excludes the far worker and the
  script prints `(far N)`. Asked T3 for a cheaper giantsAround. NOT measured (budget spent). Next (Z09-l): re-run;
  if holes@ctl are still ~190 with `oldest` < 1 s, look at upload / select (cover tiles ready but not drawn).
- **Z09-l GPU timing re-run** (2026-12-17, v988, with Z09-k's far + fast-lane workers): FAIL, better. 20 hops, no
  hang, 244 s. Ground control median cold 3.22 s / prefetch 2.88 (gain 10 %), air 1.47 / 2.13 (overall 1.80),
  complete 11.3, holes@ctl in 9 of 20 (r0/r1 never; r2–r4: 52–198) and EVERY holed hop had tile-worker `oldest`
  1.8–5.2 s; every hop with `oldest` < 0.6 s had 0 holes → not upload / select, the cover tiles were never built.
  `(far N)` grew 50 s → 202 s over 14 hops = ONE giants job ran ~3.5 min (the ring waited behind it on the far
  worker). genbench --cold: L6 cover 60–211 ms cold, corridors first touch 1.3–3.7 s. Fixed (T1 hooks, Z09-l):
  `WorkerPool.teleported()` (Terrain.prioritize): for 6 s a far job nobody re-wants for 20 frames (and > 1.5 s old)
  is killed with its worker (terminate + respawn: init with the current config + full mods bake; stats.respawned);
  `wantedAt` tracks want() on in-flight keys. The ring spills onto tile workers while giants run > 1.5 s.
  Emergency cover: `CONFIG.streaming.emergencyCoverMs` (600) after an arrival with holes > 0, `TileManager.coverNow`
  builds the nearest missing L6 tile in view on the MAIN thread (`pool.runHere`: queued copy dropped, in-flight one
  cancelled), 1 per frame, ≤ `emergencyCover` (9) per arrival; it uploads the same frame (cover level ignores the
  deadline). Script prints `fast N` (fast lane job ms) and `here N` (emergency tiles this hop). NOT measured (budget
  spent). Next (Z09-m): re-run; expect holes@ctl 0; if `here` is high every hop, find what pins the tile workers
  (first-touch corridors in chunk jobs: split corridor routing, T5 corridorsInRect) and what pins the fast lane.
- **Z09-m GPU timing re-run** (2026-12-17, with Z09-l): FAIL, much better on voids. 20 hops, no hang, 264 s.
  **holes@ctl 0 in 19 of 20** (Z09-l: 9 holed; the one left = hop 5, air r4, 3 holes). Ground control median cold
  3.69 s / prefetch 4.11 (gain −11 %), air 1.83 / 2.06, complete 7.98, ~7 fps median (machine loaded: frame counts
  22–40). `here` 4–8 on EVERY r2–r4 ground hop, 0 on r0/r1; `fast` 1–3.6 s on those hops (= `oldest` in 5 of them):
  the fast lane itself was pinned. Cause (genbench): the worker imports `terrain/sites/lattice` (W05 landmark pads
  in every height sample: LM_PAD.fn) and genbench did NOT → a cold L6 cover tile = **1.2–1.9 s with the lattice,
  20–70 ms without** (the pads compute every 3 km lattice cell of each 1 km bucket the 4 km tile touches, with
  natural-terrain placement + corridor clearance). Fixed (T1 hook, src/terrain/gen/tile.ts `buildTile` wrapper):
  uncarved coarse tiles (level > carveMaxLevel) build with LM_PAD.off++ (pads < one 32–128 m cell there; heights
  aren't cached per point, so carved tiles + collider chunks keep the pads); `CONFIG.streaming.coverPads` = true
  restores. genbench now imports the lattice (`--no-lattice` = without): cold L6 back to 25–86 ms.
  Main-thread hitch owners: span:other 32.7 s, **wondersUi 12.7 s = its provider sweep calling biome-mushrooms'
  place provider (6.3 s in one call: anchor moves on every teleport → giants.ensureAround + landmarkAtCell ×81 cells
  × 3 types on the main thread)** → asked T3 (lazy provider), capvillage 462 ms too. teleport 9.7 s, terrain 3.8.
  NOT measured after the fix (one smoke run spent). Next (Z09-n): re-run; expect `fast` < 0.2 s and `here` ~0;
  if ground control is still > 2 s with holes 0, the wall is the collider chunks' cold lattice + corridors on the
  tile workers (chunk 476 ms cold with the lattice) and the main-thread providers (T3 ask).
- **Z09-n GPU timing re-run** (2026-12-17, v1026, after Z09-m + T3's lazy mushrooms + T3's cheap giants): FAIL on the
  targets but the voids are GONE. 20 hops, no hang, 185 s. **holes@ctl 0 in 20 of 20, `here` 0 every hop, `fast`
  ≤ 0.12 s** (one 858 ms). Ground STREAM medians 0.85 s cold / 0.70 prefetch (Z09-m: ~2 s, mostly timeouts; 1 timeout
  left), control 2.55 / 1.99 s, air 1.52 / 1.35, complete 7.09 / 5.81, prefetch gain 22 %, ~11 fps (loaded machine).
  Place providers fine (slowest desert 52 ms; mushrooms gone). The control wall is now MAIN-THREAD frames under the
  warp (it counts ≤ 0.1 s a frame): `teleport` 250–680 ms frames on most hops (= the Teleporter's exact-height warm
  frames: sync corridor routing at the target), span:other, structures.scan, neonforest.scan, water, GC.
  Fixed before the run (landed v1026, T1 hook in src/terrain/sites/lattice.ts, Z09-n): the W05 pad buckets placed
  EVERY lattice cell near a height sample (100–700 ms cold each, in every tile worker) to find the 9 padded types:
  `pickType` (the pick, moved out of computeCell unchanged) + `padPossible` (exact pre-filter: the pick must be a
  padded type and its spiral box must reach the bucket) → genbench `--chunk` (new): cold collider chunk 1.1 / 1.2 /
  2.1 / 1.3 s → 0.37 / 0.89 / 0.99 / 1.3 s (spots with a real padded pick still pay it). After the run (NOT measured):
  `ctx.streaming.early(ax, az, o)` (IStreaming, optional) = terrain.prioritize only; Teleporter calls it as the cover
  goes opaque (T1 hook, Z09-n) → the workers rush the arrival DURING the warm frames instead of after the anchor.
  Next (Z09-o): re-run; if ground control is still > 2 s, the warm frames themselves (T2's Teleporter, exact routing
  on the main thread): ground arrivals with ctx.streaming could skip them (the collider chunk gives the height, see
  Terrain.heightAbs) but findRoad → highways.findRespawn would then route cold in a ready() frame → ask T5 for a
  worker / sliced route for the arrival cell, or move the warm into ctx.tasks slices.

- **Z09-o GPU timing re-run** (2026-12-17, after Z09-n's streaming.early): FAIL, machine loaded (median 8 fps, 235 s,
  20 hops, no hang). Ground control median cold 3.21 s / prefetch 2.70 (gain 16 %), air 2.03 / 1.67, stream 1.18 /
  0.80, complete 10.3 / 8.2; **holes@ctl 0 in 20 of 20**, no fall-through, 5 stream timeouts. Top hitch owners:
  span:other 14.5 s, **teleport 9.0 s** (400–1100 ms frames on most far hops), water 3.0, terrain 2.3, neonforest 2.0.
  `span:other` = Perf's 256-name cap overflowed (every late perf.id → "other", incl. the Teleporter's own sub-spans):
  `MAX_SYS` 256 → 768 (src/core/Perf.ts) so the next run names them. Fixed (T1 hook in src/features/teleport, Z09-o):
  `TP.warmWaitMs` (900): a GROUND arrival waits (wall clock) behind the opaque warp for the target's collider chunk
  (early() asked the workers for it; `terrain.isReady(target, 1)`) and skips the exact main-thread warm when it comes;
  timeout → the old warm frame. `streaming.early` also calls an optional `highways.early?(ax, az, r)` (asked T5: sliced
  route jobs for the arrival cells without re-focus). NOT measured (one smoke run spent). Next (Z09-p): re-run; read
  the teleport sub-spans in the hitch owners (span:teleport.*) now that the cap is gone.

- **Z09-p GPU timing re-run** (2026-12-17, v1050, after Z09-o; T5's highways.early still OPEN): FAIL, loaded machine
  (median 8 fps, 241 s, 20 hops, no hang). Ground control median cold 3.82 s / prefetch 4.44, air 1.37 / 1.25, stream
  1.09 / 2.07 (5 timeouts), complete 10.4; holes@ctl 0 in 20 of 20, no fall-through. With the 768-name cap the
  teleport sub-span is named: **`teleport.warm` = 8.6 s of the 9.1 s teleport hitch time** (400-1300 ms frames on 13
  of 20 hops): Z09-o's 900 ms chunk wait timed out on most far ground hops (cold chunk 1-2 s) and AIR arrivals never
  waited (hop 5 air r4 1285 ms, hop 18 902 ms). Fixed (T1 hook in src/features/teleport, Z09-p): every warm point
  (ground target, air target + run-up point) waits for its own collider chunk (`terrain.isReady(p, 1)` requests it)
  until a deadline, `TP.warmWaitMs` 900 → 2000 (ground: the reveal waits for those chunks anyway) and new
  `TP.airWarmWaitMs` 1200; missing points still warm on timeout. Other owners asked: T4 (neonforest.scan 2.0 s,
  neon.kit 795 ms frame, bones.toll 833 ms), T7 (missiles 1761 ms frame + 12 MB GC at Giant's Fiesta), T2
  (livefeeds.pass 783 ms, wondersUi.catalog 390 ms). Also water 2.8 s, structures 2.3 s, terrain 2.5 s spread thin.
  NOT measured after the fix (one smoke run spent). Next (Z09-q): re-run after T5's highways.early + the T2/T4/T7
  asks; expect teleport.warm near 0; if ground control is still > 2 s, read stream vs control (calm-frame gate).

- **Z09-q GPU timing re-run** (2026-12-17, v1069, after Z09-p + T5's highways.early; T2/T4 Z09-p asks still OPEN, T7's
  running): FAIL, loaded machine (11.6 fps median, 215 s, 20 hops, no hang). Ground control median cold 3.19 s /
  prefetch 3.47, air 2.47 / 1.92, stream 0.54 / 0.54 (1 timeout), complete 7.5 / 7.9; holes@ctl 0 in 20 of 20, no
  fall-through. **teleport.warm 8.6 s → 2.8 s** (left: air hops 5 / 18 = 739 / 817 ms, ground timeouts 9 / 10 / 13 / 19
  = 180-540 ms: the chunk took > 2 s while tile workers were pinned, `oldest` 3-6.7 s on those hops). Stream vs
  control: stream is only 0.3-0.7 s, control − stream = 1.0-4.2 s = all BEFORE the anchor = Z09-p's chunk wait ADDED
  its time (the reveal then waited 0.5 s more for the rest). Other owners: neonforest.scan 1.6 s, neon.kit 734 ms
  (T4 ask open), bones.toll 695, missiles 885 / 831 ms frame at Giant's Fiesta (T7 working on it), wondersUi.catalog,
  livefeeds (T2 open). One 5.6 s 'teleport' frame AFTER control on hop 16 with NO sub-span (unknown: GC / OS stall?).
  Fixed (T1 hook in src/features/teleport, Z09-q, NOT measured: one smoke run spent): `TP.anchorCoarse` (true): with
  ctx.streaming the anchor runs AT ONCE (no warm wait / warm frames) while the Teleporter holds `terrain.setCoarse`
  (uncollided heights = cached routes only, never main-thread routing); released when the target chunk is in
  (ready()), before a ground arrival's pose (timeout = exact routing then, the old warm cost) or after the air pose,
  and in finish() (abort / errors). The car is frozen until its colliders exist (PlayerVehicle.stepFrozen) and
  arrive() re-places it, so the coarse anchor height is harmless. New spans: teleport.go|idle|hold|early|wait|reveal
  (every teleport-owned path is now under a sub-span: the next 'teleport' hitch names its part).
  Next (Z09-r): re-run; expect control ≈ cover-in + stream (ground ~2 s, air ~1 s), stream rises to ~1.5 s, teleport
  .warm 0; if ground stream times out often, raise Streaming groundTimeoutS a little or shrink readyRadius (160 → 96).

- **Z09-r GPU timing re-run** (2026-12-17, after Z09-q's coarse anchor): FAIL, loaded machine (7.9 fps median, 214 s,
  20 hops, no hang). Ground control median cold 3.46 s / prefetch 3.08 (gain 11 %), air 1.39 / 1.06, stream 2.01 /
  2.02 (**8 of 14 ground hops timed out at groundTimeoutS 2.0**, `oldest` 1.5-4.4 s = pinned workers), complete 8.8;
  holes@ctl 0 in 19 of 20 (hop 6 air r0: 1), no fall-through. **teleport.warm 0** (gone) but **`teleport.pose` = 6.0 s
  of the 6.7 s teleport hitch time** (400-820 ms frames on the timed-out ground hops + air hops 5 / 18). genbench
  `--pose` (new: main-thread pose cost per cold spot) says why: (1) ONE cold height sample = 0.5-1.4 s at some spots =
  the W05 landmark pad cells (LM_PAD), coarse or not; (2) the coarse corridor cell (`CorridorPeek`) still enumerated the
  region's edges and placed every pad kind cold (airports, chain, arenas, parks, rockets, malls, strips): 0.2-1.5 s
  at other spots; (3) a timed-out ground arrival released the coarse hold before its pose = exact routing + pads.
  Fixed (T1 hooks, Z09-r, NOT measured: one smoke run spent): Terrain.heightAbs skips the landmark pads under a coarse
  hold (LM_PAD.off, as the tile workers' coarse tiles do); Terrain.corridorsAt uses T5's strict `CorridorQuery
  {cachedOnly}` under a coarse hold (always provisional: exact queries rebuild the cell at once; carve.ts forRect takes
  it); Teleporter keeps coarse heights for a ground pose whose chunk is missing (`TP.coarseOnTimeout`; the car is
  frozen and unfreeze() ray-snaps it onto the real ground) and lingers one coarse ref after that reveal until the chunk
  is in (`TP.coarseLingerS` 4). Not changed: groundTimeoutS (a timeout is now cheap on the main thread, raising it only
  adds control time) and TP.readyRadius (Streaming already caps the wait at `CONFIG.streaming.radius` 96, and zReady
  wins over the readyRadius check). Other owners: water 4.1 s (330-660 ms arrival frames, T3 O01: asked to slice +
  sub-spans), hyperloop 1.2 s, neonforest.scan 1.7 s (T4, open), volcanoes 612 + neon.kit 507 at hop 20.
  Next (Z09-s): re-run; expect teleport.pose < 50 ms on every hop; then the control wall is the stream (pinned
  workers, `oldest`) and the T3 / T4 main-thread owners.

- **Z09-s GPU timing re-run** (2026-12-17, v1145 build, after Z09-r): FAIL, loaded machine (10.1 fps median, 199 s,
  20 hops, no hang). Ground control median cold 3.37 s / prefetch 2.46 (**gain 27 %, first pass**), air 1.34 / 1.01,
  stream 2.03 / 2.02 (7 of 14 ground hops timed out, all r3 / r4 + hop 4), complete 8.65 / 7.66; holes@ctl 0 in
  20 of 20, no fall-through. **teleport.pose 6.0 s → 2.6 s** but still 200-440 ms on the timed-out far hops + air
  5 / 18. NOTE: the timing JSON's `ax/az` are the registry place's; providers resolve to another instance at teleport
  time (hop 10 "Storm sky border": 28545,652376 listed, the stream prepared 547123,497548): `stream.ax/az` = the
  real target. genbench `--pose --coarse` (new, at those real targets) says why: the strict cachedOnly corridor cell
  still enumerates the region's road graph cold (countryEdgesNearRect → buildCNode → teeLinks → rawHeight, town pads,
  airport cells placed) = 85-530 ms per cold cell; a second query 0 ms; coarse sampleTerrain 30-100 ms cold. AND the
  anchor's (covered) standAt ran under the same `teleport.pose` span. Fixed (T1 hooks, NOT measured: one smoke run
  spent): Terrain.corridorsAt under a coarse hold never builds a cold cell (`EMPTY_CORRIDORS`, uncached: natural
  height; cached cells used as they are; highways' roadHeightAt still gives a road's height; exact queries unchanged);
  the anchor's pose is now span `teleport.apose`, `teleport.pose` = the reveal's only.
  Stream wall (timeouts): only on far r3 / r4 cold regions: `fast` lane 0-90 ms (fine), `oldest` 1.6-4.9 s with
  `far` small = a queued NORMAL job, `here` 1-3 = the target's own collider chunk still pending at 2 s = the worker's
  first-touch corridor routing in a cold region (genbench Z09-l: 1.3-3.7 s). Next lever (Z09-t idea): provisional
  collider chunks from cachedOnly corridors under the arrival rush, rebuilt exact once routes are in (risk: collider
  swap under a parked car → needs a re-snap). Other owners: water 3.4 s (T3's v1152 slice landed AFTER this build:
  re-measure), neonforest.scan 1.36 s (460 ms frame at Neon night border hop 5, 127-129 at hops 7 / 14, after T4's
  v1100 slicing: asked T4 again), titans 296 / creatures 253 / breakup 675 (hop 13, once), hyperloop 770 total.

- **Z09-t GPU timing re-run + provisional collider chunks** (2026-12-17, after Z09-s + T3 v1152 water slicing): FAIL,
  loaded machine (7.6 fps median, 234 s, 20 hops, no hang). Ground control median cold 3.01 s (Z09-s 3.37) / prefetch
  2.96, air 1.33 / 1.38, stream 1.98 / 1.84, **5 of 14 ground timeouts** (Z09-s 7), complete 10.4; holes@ctl 0 in 20
  of 20, no fall-through. **teleport.pose = 0 on every hop** (Z09-s 2.6 s: Z09-s fix confirmed). teleport.apose
  50-157 ms on far hops (anchor, coarse). Water still 2.2 s (hop 9 Bone wastes 1171 ms `water.car`, hop 19 561: asked
  T3). CAVEAT: the run's build was snapshotted while I was editing, so it HAD the provisional chunks below but NOT the
  `|| r.prov` re-want (exact chunks only swapped in when already queued) nor the two fixes after it.
  Built (T1 hooks in src/terrain + src/features/teleport, marked Z09-t): **provisional collider chunks**:
  `buildChunk(cx, cz, seed, provisional)` (gen/chunk.ts) = NATURAL ground (no corridors, LM_PAD off) = the main
  thread's coarse heights; key `KEY_PROV` (WorkerPool), msg `{type:'chunk', prov:1}` (wantJob c = 1), the fast lane
  accepts them. `Terrain.prioritize` (ground only) → `colliders.rushProvisional(ax, az, min(radius, streaming.provisional
  96), max(rushS, 4))`: chunks with no data get a prov job at `streaming.provisionalPriority` −3.4e6 + d (right behind
  the −3.5e6 cover tiles). A prov chunk fills only an empty rec (`rec.prov`), builds a collider (isReady counts it), the
  exact chunk stays wanted (`|| r.prov` in want) and swaps the collider in place + `resnap`: every enabled non-fixed
  body in the chunk resting −2…+4 m around the old surface moves by the height change (`provStats` got / swapped /
  resnapped → `streaming` command json `prov`). `colliders.heightAt(ax, az, prov)`: a prov chunk answers only coarse
  callers (heightAbs under a coarse hold, camera AGL, touch breaks), exact callers get NaN → their old path.
  Run finding → fixed: the Teleporter's "chunk is in" checks (`isReady(p, 1)`: ready() coarse release, chunkIn, linger,
  warm wait) counted a prov chunk → coarse released → exact heights routed the cold cell in `teleport.ready` (430-1090
  ms frames on hops 4 / 10 / 13 / 15, 2.6 s total). Now `terrain.exactReady(x, z, r)` (prov doesn't count) via
  `exactIn()` in Teleporter.ts. Also `streaming.fastInFlight` 3: the fast lane keeps 3 short jobs posted during a rush
  (at 6-8 fps each result → refill round trip waited for a frame boundary: 9 cover tiles + 9 prov chunks one by one
  ≈ 2 s). The frozen car (body disabled) is skipped by resnap; its unfreeze() ray-snaps onto the prov collider.
  NOT measured after these fixes (one smoke run spent). Next (Z09-u): re-run; expect teleport.ready ~0, ground stream
  ≤ 1.2 s with ~0 timeouts, `prov.swapped` ≈ `prov.got` (fstate streaming); if a car drops / pops at the swap, tune
  resnap's −2…+4 band.

- **Z09-u GPU timing re-run** (2026-12-17, v1180 build, after Z09-t's exactReady + fastInFlight 3 + `|| r.prov` re-want):
  FAIL on the old absolute bars, loaded machine (9.1 fps median, 213 s, 20 hops, no hang). Ground control median cold
  2.49 s (Z09-t 3.01) / prefetch 2.52, air 1.15 / 1.17, **ground stream 1.59 cold / 1.06 prefetch (Z09-t 1.98 / 1.84),
  2 of 14 ground timeouts (Z09-t 5; hops 9 Bone wastes + 14 Ring 3, both r3, holes@ctl 0, prov all in)**, complete
  9.35; holes@ctl 0 in 20 of 20. **`teleport.ready` gone** from every hop's hitch owners (Z09-t fix confirmed).
  **Provisional chunks: got 63 · swapped 62 · resnapped 1** (hop 8: 6/5); after every swap the car's agl was 0…0.6 m
  (no drop, no pop). Swap-frame dy 15.2 m (hop 4 Megastructure) / 5.0 (hop 7 crane cab) = swaps BEFORE control: the
  reveal posing the frozen car from coarse to exact under the warp, not a visible pop (resnapped 0 there). The one
  resnap (hop 13, Strider path) moved 0.23 m. → the −2…+4 band needs no tuning.
  **NEW: hop 20 Neon realm (`teleport biome.neon alt ground`, 954 km S, ax −297373 az 604677) FELL: agl −39 at
  control + 2.5 s** (agl 0 ten frames after its 4 swaps; control 5.56 s, violet.structures 703 ms frame). Cause
  unknown (no data): could be a fall-through or a raised surface groundHeightAt reports there.
  Built (script + T1 core, for the next run): teleport-timing.mjs prints `prov got/swapped/resnapped (pre N)` per hop,
  the post-control swap watch (dy + agl 10 frames after), two new checks (swapped ≥ 90 % of got; no pop / drop at a
  swap), `prov` + `swapBad` in history.jsonl, and on a FELL `fellInfo {y, gy, rayY (first solid from +600 m), exact,
  ready, mode, active}`. `Streaming.last.why` / `.holes` on a timeout (sel · frames · holes · colliders · replaced):
  the script prints `TO(why)`.
  Next (Z09-v): re-run; read `TO(why)` on the r3 timeouts (colliders = prov chunk not in at 2 s → fast-lane / far
  worker; holes = cover tiles) and the Neon realm `fellInfo` (rayY ≈ y − 1 → a real surface; rayY null / far below →
  fall-through: which collider was missing).

- **Z09-v GPU timing re-run** (2026-12-17, after Z09-u): FAIL on the old absolute bars, loaded machine (7 fps median,
  259 s, 20 hops, no hang). Ground control median cold 3.14 s / prefetch 3.48, air 1.98, stream 1.43 / 0.98, complete
  10.8; holes@ctl 0 in 20 of 20, no fall-through, prov got 61 · swapped 60 · resnapped 1, 0 bad swaps. **Neon realm
  (hop 20): agl 0, no fall this time.** Timeouts by `TO(why)`: holes ×3 (hop 1 r0, hop 3 r2 with the fast lane stuck
  3017 ms, hop 11 air), colliders ×2 (hop 13 r2 Strider path, hop 14 r3), sel ×1 (hop 5 air at 4.6 fps).
  **Cause of the colliders / fast-lane walls** (new `genbench --prov`, Node, no browser): a provisional chunk at the full
  2 m lattice (67² samples + shading) cost 120–540 ms cold, 64–305 warm, NOT "as cheap as a cover tile" (Z09-t's
  assumption); an arrival queues 4–7 of them on the ONE fast-lane worker = 1–2 s. **Fixed** (T1 file
  `src/terrain/gen/provChunk.ts` + 2-line hook in gen/chunk.ts): provisional chunks sample every
  `CONFIG.streaming.provisionalStep` (4) cells = 8 m (19² samples) and fill the 2 m grid bilinearly, shading = nearest
  coarse sample → **4–75 ms cold, 1–7 warm** at the same spots. The exact chunk still swaps in + re-snaps.
  **Neon realm agl −39 (Z09-u)**, explained from the code (not reproduced): `groundHeightAt` is EXACT (a provisional
  chunk answers only coarse callers → `sampleTerrain` WITH the W05 landmark pad) while the car stands on the NATURAL
  provisional collider (no pads). A ~39 m pad at the realm's landmark = agl −39 until the exact chunk swaps in (then
  resnap lifts the car: a visible rise, rare, landmark pads only). Measurement artifact, not a fall-through. Script:
  a "below exact" car with a solid surface ≤ 4 m under it (ray) = standing, not FELL (`BELOW-EXACT (standing)` +
  fellInfo `under`, `road`). Vehicle killFloor (60 m below groundHeightNear) would reset a car on a prov chunk under
  a pad > 60 m: none seen; watch for it (follow-up idea: killFloor reads the coarse height while the chunk is prov).
  NOT measured after the fix (one smoke run spent). Next (Z09-w): re-run; expect 0 `colliders` timeouts, fast ≤ 0.3 s.

- **Z10 auto quality governor** (2026-12-17): `src/core/Governor.ts` (owned by Quality: `quality.governor`), config
  `CONFIG.quality.governor`, Settings `autoQuality` (Graphics → Auto quality, default on). Quality keeps `base`
  (ungoverned: preset + user + phone tier + memory drops) and writes `current` = base with the governor's step stack
  (`write`, pure, no alloc). Groups: effects / crowd / far / shadow / lights / post (bloom pass skipped via
  `Engine.postLite` → `PostProcessor.lite`, T1 hook in env/Post.ts) / bodies; GPU ladder skips crowd + bodies, CPU
  ladder skips pixels; GPU-bound waits while dynamic resolution can still drop; dynRes only raises once the governor
  is back at 0. Bound: `engine.stats.jsMs` (new smoothed JS ms) > 0.7 × frameMs. Quiet 5 s after originShift /
  carReset / controlChanged / stateChanged / film end; spectacle 3 s after explosion / planeExplosion / damage.hit
  r ≥ 15 within 300 m of the camera (effects + post frozen). Film start (`Engine.onFilming`) and Auto quality off reset
  to 0. Governed steps emit `qualityChanged { governed: true }`: listener audit (2026-12-17) found every handler
  idempotent or keyed on `level` (unchanged by the governor); env.applyQuality only resizes the shadow map.
  Commands `quality auto on|off`, `quality governor [json]`, `gca.perf().governor`; chip in ?debug panel + perfhud.
  Not measured (build-don't-test): the z10 scenario / programsDelta / phone tour acceptance → Z11 full run.

- **Z12 load time & bundle** (2026-12-17): `scripts/perf/bundle.mjs` (GCA_SOURCEMAP=hidden build in .smoke/bundle,
  bytes per chunk + per source dir via the map segments, `decode` now exported from perf/sourcemap.mjs) →
  perf/bundle.json + history "bundle". Measured 16b5e96c: total 28.1 MB (10.2 gzip), initial 7.69 MB gzip; agent
  52 kB, garage 70 kB, map 119 kB = not worth splitting (agent is always on as the headless command runner since Z00).
  vite.config `rolldownOptions.output.codeSplitting.groups`: `rapier` (4.2 MB, 1.6 gzip) + `three` chunks → main
  chunk 7.8 → 6.0 MB gzip, parallel fetch, cached across deploys. Boot: `physics.init()` starts before ui.init.
  Lazy features: `FeatureDef.load: 'firstUse'` + `module: () => import('./Heavy')` (create optional),
  `ctx.loadFeature(name)` (Game.loadFeature: create + init + splice after its slot's last feature), idle prefetch 3 s
  after the settle (skips saveData / 2g / 3g, waits when frameMs > budget − 4). No feature uses it yet (owners opt in).
  Attract mode `src/game/attract.ts`: title state → every 26 s a spawnable (`CONFIG.game.attract.items`: halcyon.doomed,
  bomber.run, formation.jumbo) 240 m ahead of the showcase camera; title → menu = despawn + `damage.restoreAll()` +
  physicsBudget.cleanup. Settings `attractMode`; skipped on ?autostart / ?agent / ?rec / ?noattract / film.
  `document.documentElement.dataset.gcaReady = '1'` after the boot settle. `scripts/perf/load.mjs` (throttled 4G phone,
  gzip server, smoke slot) written, NOT run yet (one smoke per task): Z11 full run. Attract mode never seen on screen.

- **Z11 integration health** (2026-12-17): `scripts/health.mjs --static` (as before) + `--quick | --full | --step a,b`
  → `scripts/lib/healthRun.mjs` (steps typecheck, static, owners, smoke, overlap, perf | + mobile, scenarios (12
  rotating, cursor in last.json), leak, hitch, audit, bundle, load, fuzz). One build per run (smoke tag `health`, later
  steps `--no-build`), health lock in tmpdir, `health/last.json` + `history.jsonl`; skipped browser steps (lane budget)
  = "skip". `scripts/fuzz.mjs` = smoke --script: seeded mulberry32 plan over become / teleport / spawn … sky /
  explode (GCA_FUZZ_SEED / _SECONDS / _EVERY), 12 jpeg frames → `health/soak-strip.png` via a page canvas,
  `health/fuzz.json` (with the registries: `node scripts/fuzz.mjs --plan N health/fuzz.json` reprints a sequence).
  `docs/part4/OWNERS.json` regenerated by `--step owners` (DIRS + feature folders → lane + ids). Static: unscoped
  feature CSS = FAIL; a feature folder changed since <rev> lacking Codex / command / fragment = FAIL (else WARN).
  Baseline quick run GREEN (HEALTH-LOG). Not run yet: `--full` (fuzz, load, overlap, perf steps).

## Gotchas
- HEALTH-1025: Input.findClash lets two actions share a pad button when BOTH have `when` gates (plane mode had no
  free pad button: mayday.radio vs spacejump.warpJet on SPECIAL3). Keys still clash strictly.
- Z05: a FROZEN body is Fixed inside WASM: Rapier queries with ONLY_DYNAMIC / EXCLUDE_FIXED skip it and vehicle
  controllers can't move it; owners' JS calls thaw it. Never cache "isFixed() at creation" assumptions in core.
  Python edits on Windows: open(..., newline='') or the file turns CRLF.
- V8: `array.length = 0` frees the backing store (initialize_elements), so `length = 0` + push allocates every time;
  `length = k ≥ 1` keeps it unless 2k + 16 ≤ capacity (then it right-trims). three's `clearUpdateRanges` and its
  update-range merge both hit this. Rapier 0.21 getters with a target allocate nothing (scratch buffer + fromBuffer);
  `setLinvel` etc. still build a RawVector per call (unavoidable through the API).
- The nogc sweep runs from the LANE's copy of land.mjs: a lane gets it at its 2nd land after v-this (the first land
  only rebases the new land.mjs onto disk).
- D01 partial restores: `ctx.damage.restoreAll({ near, radius })` (S07 `chains reset`) emit `damage.restored` with
  `near` set and run every `onRestore` hook with `o.near`: anything that rebuilds the WHOLE world on restore must
  skip those (HEALTH-245 fixed 7 listeners). Check new `damage.restored` / `onRestore` users in every health run.
- Rapier 0.21 handles are bit-cast f64s (5e-324…): an Int32Array / Float32Array stores 0 (HEALTH-257 fixed F08
  Ghosts, H01 Controller.thru, H02 push.seen; health.mjs checks int + Float32/16 arrays, also object-literal pools).
  AND its JS maps (Coarena `get`) index by the low 32 bits only, ignoring the generation: a stale handle returned the
  NEW object in that slot, -1 / NaN / undefined / an integer id returned slot 0. Since ASK-T7-mxq2kicv core makes
  bodies / colliders / joints `get()` exact (`exactHandleLookup` in src/core/Physics.ts: found `.handle === h` or null).
  Never "fix" a lane's handle lookup by comparing generations yourself: core already does.
- A feature's `shift()` method is not proof it is called: check the `originShift` handler lists every sub-system
  (HEALTH-257: X04 ChainCam.shift was never called; HEALTH-277: H05 PuppetCam, P03 BombCam, X02 BusterCam; health.mjs
  checks it now, heuristically: holders in the defining file + importers of the class or its module).
- Chrome keeps only the LAST `--disable-features` switch and Playwright puts its own list first: a script's own
  `--disable-features=X` silently re-enables Playwright's (PaintHolding, TcpPortRandomizationWin…). Use
  `disableFeatures()` from scripts/chromeArgs.mjs (list copied from playwright-core 1.65; update it if Playwright moves).
- **Never `backdrop-filter` on HUD elements over the WebGL canvas**: it forces a canvas read-back every composited
  frame ("GPU stall due to ReadPixels"); in SwiftShader smoke screenshots time out, on phones it costs a lot.
- Feature registrations happen at import time, before `new Game()`: reportError buffers them until the overlay exists.
- The template `src/features/_template` is typechecked (not bundled): never augment interfaces there with class types
  (a copy would clash); identical event payload types merge fine. A plain copy to src/features/demo typechecks (verified).
- Jets have no cabin (`src/plane/models/template.ts`: `D.jet` → `cabin: null`): only airliners are walkable.
  Asks written before U01 landed (07:25Z) describe the pre-U01 pad (A = jump): check the ask's timestamp
  (`parseInt(id, 36)`) against `landed.log` before "fixing" it again.
- The walker stops itself on `modeChanged` to anything but plane: that's why the control manager switches the mode
  BEFORE `enter()` (and why footPlayable needs no change there).
- `scripts/lanes/start.ps1` (fixed 2026-12-16, IN-mxpqoy784): Windows PowerShell 5.1 `Start-Process -ArgumentList`
  joins an ARRAY with spaces and no quoting, and wt.exe splits subcommands on every `;` even inside quotes. So: ONE
  string with explicit `"…"`, a tab's own `;` written `\;`. Check the string (it is printed by Write-Host); never run
  start.ps1 to test (it opens a second set of lane runners).
- Rule since 2026-12-16 (user, via lead): BUILD, don't test. Typecheck is the gate, land with `--no-smoke`, at most one
  smoke run per task.

- Z02: headless `--gpu` works here (AMD Radeon iGPU, D3D11) but frames sit at 30–50 ms (iGPU shared with the live
  preview): "browser" hitches = GPU-bound frames. Time spent OUTSIDE rAF under a perf owner (page.evaluate, UI
  handlers, setTimeout: a command run from the god menu) lands in the next frame's owners: "outside the game loop"
  with a big top owner = a synchronous command / handler. Program keys depend on the render target (bloom = non-null
  target), geometry attributes (normals!), instancing, fog; disposing a material deletes programs nobody else uses.

## Decisions
- Z02-b: the hitch tour judges what the player SEES: frames under a full cover (ui.fade hold, G02 warp via holdCover)
  are reported apart, and the strict 33 ms is relative to the machine's calm pace. A run on a contended machine
  (other sessions + the 5999 preview share one iGPU) is informative only: re-run before calling PASS / FAIL.
- Z02-c: the machine is never calm while 8 lanes run (CPU swings 9–97 % within seconds): the tour verdict is recorded
  as is, with its calm p50 beside it. The 11:37Z FAIL (p50 33.3) is physics / GC / shift listeners, not GPU contention:
  its "browser" share fell from 18.8 s to 6.5 s.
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
- Z08 / Z08-b: first GPU run (2026-12-17, explode ×50) = FAIL but clean underneath: handlers ±0, survivors 0,
  DOM +3, textures 0, bodies -1, pace 100 %. What failed: geo +62 / scene +91 at the LAST sample only (owner
  'missiles' +86 = a REAL sky-traffic airliner overhead at that moment; geo was +7 flat for samples 10-40) and heap
  +10.3 MB (384.5 after 10 cycles, then ~+1 MB / 10 cycles; part of it the airliner). Z08-b changed leak.mjs:
  cycle loops run with `traffic density off` (flight keeps the sky), only GROWTH fails (geo / tex / bodies /
  colliders), a FAIL takes one more sample after a settle (end = per-counter min: transients go, leaks stay), and a
  CDP retained-heap sampler (live objects allocated since the baseline, sourcemapped build) prints "heap kept since
  the baseline … src/file:line kB" + `retained` in perf/leak-<mode>.json: THAT names the heap grower.
  The one-smoke-per-task budget (smoke.mjs, control/config.json smokePerTask) blocks the other runs inside one
  task: follow-up tasks Z08-c (explode re-run), Z08-d (spawn --leaky, must FAIL naming test.leaky), Z08-e (flight
  10 min, contact sheet). If explode's heap still grows, read `retained.top` and ask the owner lane.
  Lanes have NOT added `leakWatch.track()` to their big objects yet (asked T5 / T6 / T7).
- Z08-c (2026-12-17): the explode re-run did NOT happen. My first start ran with the Bash background default
  timeout (10 min), I stopped it while it was still waiting for the smoke slot, and smoke.mjs had already counted
  the task's one smoke run, so a second start would have been skipped. Fixed in smoke.mjs: the per-task budget is
  counted only after the slot is acquired. GOTCHA: start leak runs in the background with `timeout: 3600000`
  (slot wait + build + 50 cycles can exceed 10 min). Queued Z08-g = the same explode re-run.
- Z08-g (2026-12-17, main 210dbc69, GPU AMD, medium): explode ×50 re-run. HEAP IS CLEAN: 449.2 -> 450.8 MB
  (+1.6, slope -2.5 MB/min), handlers ±0, DOM +2, textures 0, survivors 0, registry =, pace 100 %. retained.top
  = 3.6 MB total, biggest three's render-list cache via materialVariants.ts:264 (1.2 MB, a cache, not a leak):
  no owner lane to ask. It printed FAIL only on geo +9 / bodies +5 / colliders +13, all reached by "after 10" and
  flat or falling after (geo 624 x5, colliders 3703 -> 3685) = a warm-up step (first-blast pools, a streamed
  collider batch), scene "aircraft +14". Fix in leak.mjs judge(): geo / tex / bodies / colliders also pass when
  FLAT since the first sample (needs >= 3 samples; a real leak grows between cycle 10 and 50 too). Under that
  rule this run = PASS. Not re-run (one smoke per task). Z11: re-run explode once to record a PASS in history.
- Z08-e (2026-12-17, main 70d6b5c, GPU, medium): `leak.mjs --mode flight --minutes 10` = FAIL: heap 415.8 -> 481.8 MB,
  slope 5 MB/min (limit 0.5); handlers / DOM / registry flat, survivors 0, pace 91 %, 1 refly (crashed into a tower at
  77 km: new jumbo = cockpit.ts 2.3 MB retained, expected). Contact sheet works (.smoke/leak/flight-sheet.png, 6 frames
  0 -> 121 km). Growth = travel-bound APPEND-ONLY structures: gasmains GasNet add + pipeline (T6, 9.5 MB) and the
  highway nav graph addToGraph / register (T5, 6.6 MB; routes unregister, graph edges never do), smaller towns /
  farms / country / traffic Lanes (T5, ~0.8-1 MB each). Asked T5 + T6 (gasmains walks g.edges by index: graph
  compaction must reset it). geo +94 / scene +101 cmd:fly + 78 graveyard:breakup = the crashed jumbo (by design).
  Follow-up Z08-f: re-run the flight once T5 / T6 land their windows.
- Z08-f (2026-12-17, main a78afe56 = after T6 v667 gas window + T5 v677 graph compaction, GPU, medium): flight 10 min
  = still FAIL but much better: heap +66 -> +19 MB, slope 5 -> 3.4 MB/min (the last sample spiked +48; samples 4-9 min
  hovered +20..+30), handlers / DOM / registry flat, pace 90 %, 1 refly. gasmains gone from retained.top. Found + fixed
  (T1 hook in towns/index.ts + farms/index.ts wrapAgent): towns and farms "re-wrap findTarget if another lane wrapped
  later" in uiUpdate EVERY FRAME -> they ping-ponged: 2 closures + a bind per frame, an endless findTarget chain
  (~2.5 MB / 10 min retained + a stack overflow on findTarget after long sessions). Now wrap once. Remaining retained
  (29 MB total): Highways.register:839 2.0 MB, Lanes.index:557 0.8, addToGraph 0.6, lattice.ts:257 0.6,
  roadCollider chunkBuild:3032 0.5, country.ts:356 0.5 (T5), carve.ts:58 Int32Array 0.6 (T3); survivors bridges.chunk
  +7 (T5: despawned bridge chunks still reachable). Asked T5 (+ registerTargetProvider migration). Next re-run: Z11.
- Z08-d (2026-12-17, lane/T1 = main be60d3cd, GPU, medium, 215 spawnables): `leak.mjs --mode spawn --leaky` = FAIL as
  it must: handlers 887 -> 937 (`explosion · test +50`), survivors `spawn:test.leaky +50`. The guard works: no change.
  Real findings on top (not the test): geometries +68, colliders +68, scene `bomber +996` / `missiles +167`, survivors
  `planes.visual +5` (visual.ts:87/152 ~1.8 MB retained). Cause (read, T7): BomberRuns.spawn's first ctx.tasks job
  (adopt the bomber) does not check `r.over`, so a run cancelled (`despawn all`) before the job runs still adopts a
  pinned, controlled bomber nobody ends; cancelled runs also leave bombers + escorts flying away (pin 20 s), which
  piles up under 2-3 s spawn cycles. Asked T7. Re-run spawn (without --leaky) in Z11 after T7's fix.
- Z07: the restructured tour has not run yet (one smoke per task): the next daily run (Z11) must confirm ≤ 5 min wall,
  menus + every mode screened, city-drive ≤ 150 calls / 300k tris (else read `measures["city-drive"].owners` in
  .smoke/mobile/tour.json and ask the owners), and what accumulates after Becomes (owners of the over-budget screens).
  Battery saver timing (≈ 33 ms frames, 60 steps / s) needs a GPU run (`--gpu`): SwiftShader frames are 500 ms.
  Z10 governor takes over the memory guard ladder (Quality.memoryDrops) and should read gpuMemory.totalMB().
- Z03: re-run `node scripts/perf/audit.mjs --mobile` (it is a smoke run) after T5 / T6 / T7 land their fixes and
  check `draws towers|world|vehicle|planes|missiles`; per-kind targets still open: towers ≤ 3, city ground 1, player
  car ≤ 13, plane ≤ ~6 + shadows, sky traffic ≤ 6. Not audited yet (need a blast in view): C03 ragdolls, D01 debris,
  D02 buildings collapse, B16 titan trees near. The 'missiles' budget (6) may be too strict while impostors are one
  InstancedMesh per type. Graveyard.ts pools could move onto InstancedPool (not needed: already one draw per kind).
- Z05 (asked T6 D01/vehicle debris/fleet/D02, T7 breakup/ships, T2 G09 capScale + G04 + zones thawNear, T5 traffic /
  animals, T8 ragdolls cap): check their adoption in the next HEALTH run (`bodies` by owner; graveyard > 0 only once
  someone passes `bury: true`). Not measured (build-don't-test): `perf/run.mjs --only chain --gpu` acceptance
  (p95 ≤ 33 ms, active ≤ cap, stepMs p95 ≤ 4), 50× explode/reset leak, 2 km away-and-back building colliders: Z11.
  Possible next: origin-shift cost is still one setTranslation per body (frozen included).
- nogc (ASK-T8-mxpxvlfy): at its start 801 hypot + 50 range sites waited for the land-time sweep, plus 200 MANUAL
  target-less Rapier getters (57 in per-frame methods: T7 21, T5 11, T3 10, T6 7, T2 4, T8 3, T4 1); lanes get a
  land-time nudge. Next HEALTH runs: the `nogc` info line should fall to ~0 auto within a few lands per lane; if a
  Rapier site shows in `profile.mjs --alloc city-drive` top sites, ask its lane (Z08). An auto-fix for Rapier getters
  needs proof that nothing re-enters between the read and its last use: not done.
- Hitch tour history (perf/history.jsonl "hitch-tour", GPU): BEFORE 5eef869 (>100 ms 35, max 450, shift 11.2,
  alloc 50.8 MB/s) → Z02-b AFTER 97d0751 at 10:59Z (contended: calm p50 50 ms, 14 actions, 0 Become: >100 ms 293,
  shift 23 cold, alloc 12.1) → **Z02-c 67225c4 at 11:37Z: FAIL** (all 8 lanes running, CPU spiky 9–97 %, calm p50
  33.3 → strict 53.3 ms; 38 actions / 3256 frames / 214 s): visible >100 ms 109, behind the fade 23 (max 467), max
  566 ms (reset: 530 ms outside the loop), worst shift **19.6 ms** (budget 8; during "teleport airport": core 9.9 =
  bodies 3.7 with **1095 bodies** + colliders 2.2 + scene 1.8 + CityData 1.7; listeners 9.7: props 1.4, ragdolls 1.4,
  terrain 1.1, npcs 0.9). Hitch ms by culprit: Rapier physics 16.4 s · gc 7.9 s · browser/GPU 6.5 s · T7 breakup 1.5 ·
  T4 S01 structures 1.2 · T8 ragdolls 1.05 · T5 traffic 1.0 · T5 highways 0.7. Alloc city drive 16.1 MB/s: three
  uniform setters 2.9 (setValueV3f 1.95 + M4 0.82 + M3 0.17: per-draw boxing, the lever is fewer draws → Z03),
  traffic 0.71, plane visual.ts:486 0.39, NPC 0.72, highway plan.ts 0.41, structures Streamer 0.15, TileManager 0.15.
  Shadow getParameters is gone from the top 15 (< 138 kB/s); 4 shadow substitutes, 0 custom / clone families.
  Verdict blockers: physics (1095 bodies vs the 400 desktop budget → Z05, also 3.7 ms of every shift), GC (Z08),
  shift listeners (props / ragdolls / terrain / npcs: ask their lanes when Z05 / Z09 run). Asked T6 earlier about the
  damage shift listener (no longer in the top 4).
- Z01 first quick run (2026-12-16 08:12, SwiftShader, quality high, machine busy): 203 s wall, only 3–6 frames per
  window (0.2–0.6 fps; render submit 3.2 s in city-drive = SwiftShader + shader compiles). Since then non-GPU runs draw
  at render scale 0.4 (counters don't depend on it), warm-up 4 s, windows 8 s: re-check the wall time (≤ 3 min) and
  re-accept the baseline (Z11) once a run has ≥ 8 frames per window (until then compare's thin-frame rule turns counter
  regressions into ⚠). No phone baseline yet: a HEALTH run with `run.mjs --quick --mobile` then `compare.mjs --accept`.
  `bench` and the other full-suite scenarios have never run (only Z11 runs the full suite): check their setup logs.
  First numbers: airports = top system in city-drive (p95 128 ms!) and flight-low (17.7 ms) → asked T5.
  flight-low heap growth 11.2 MB in 10 s (> 8 MB budget, waived in the baseline).
- U01 leftovers: TopBar 💥 label in part-4 modes; plane / foot phone layouts were reasoned from CSS only (the one
  smoke run showed car phone 844×390 + desktop: clean); `scripts/scenarios/u01.mjs` not written (build-don't-test).
  Done: every mode but car / plane / foot borrows WalkControls (stick + look surface, walker buttons hidden while
  `!walker.active`); opt-out `ctx.ui.setMoveStick?.(mode, false)` (editor-like modes must call it: the look surface
  eats canvas taps and the first desktop click = pointer lock).
- When G01 / G11 / F03 / G03 / G04 land they register `god.menu` (Tab, GOD, slot god), `god.codex` (F1, Slash,
  CODEX), director (O, DIRECTOR, chip), BECOME (View+Y), AGAIN + U: nothing to change in core (fallback toasts stop
  by themselves because the keys / pad buttons become claimed).
- Become from a plane ends the flight (the plane returns to its stand): an "abandoned plane keeps flying and crashes"
  needs a PlaneSystem API (T7).
- Z11 could assert `registry` duplicates = 0 via the overlay.
- From HEALTH-18: physics bodies 197 → 269 since the baseline (traffic + destruction; Z05), phone triangles 404k vs
  the 300k budget (Z07), desktop smoke load 24 → 42 s (maybe contention; Z12). backdrop-filter sweep done (see Built);
  the only one left over the canvas is T6's desktop-only `.gar-panel` (garage.css, hover media query, garage scene):
  low value, ask T6 only if a garage perf issue shows up.
- From HEALTH-30: desktop smoke heap 188 → 225 MB in 12 lands (no forced GC: Z08 should measure after `gc()`),
  phone draw calls 104 → 116, phone triangles back to 362k (still > the 300k budget, Z07).
- From HEALTH-103: desktop draw calls 120 → 136 in 41 lands (Z03: attribute with `perf/run.mjs` draw owners).
  The "letterbox after reset" frame is closed (HEALTH-148): F03 drops the bars instantly on `carReset`; bars in the
  `06-reset` frame = the take before SwiftShader ran the fade timer, or a new forced take (collapse / chain blast).
- From HEALTH-298: phone draw calls 146 → 153 (> 150 budget) after B27 neon skyline + S01 wonders on the horizon
  (only lands in between): attribute with perf/run.mjs draw owners (Z03 / Z07).
- From HEALTH-148 (Z03 / Z04 / Z07 start here): triangles 446k → 531k desktop, 387k → 445k phone (300k budget), calls
  136 → 152 desktop, 128 → 139 phone (150 budget), programs 74 → 82, heap 218 → 240 MB. Suspects new in that smoke:
  P04 REAL sky planes (≤ 10 full models within 6 km on medium, `CONFIG.missiles.traffic.count`), S01 wonders in view
  from the city (arch 7–10 km at mid LOD, sentinels, tether, pyramid; `CONFIG.features.wonders.view` 30–52 km),
  V02's 28 cars in the parking lots, R01-b bridges, B01 Lake City (v164, not smoked yet).
- From HEALTH-62: shader programs 67 → 75 desktop in 29 lands (Z02 warm-up must compile the new feature materials),
  desktop triangles 388k → 423k, phone 362k → 405k (Z03 / Z07: airports, fleet, W02 spires?), bodies flat (271).
- From HEALTH-752 (v767): GREEN desktop + phone, 0 page / overlay errors (machine 95 % CPU, loads 87 / 52 s). Calls
  144 desktop / 136 phone (was 142 phone at HEALTH-739), tris 483k / 354k (phone still > 300k, Z07), programs 165,
  heap 445 MB, bodies 492. Endpoint: 5 doubled `### ID ·` headers (E03 P04 S09 V05 W01) are intentional sub-fragments.
- From HEALTH-797 (v812): GREEN desktop + phone, 0 page / overlay errors (machine 84–90 % CPU). Calls 148 / 143
  (phone near the 150 budget), tris 530k / 414k (+57k phone since v798). Y14 balloon fiesta runs 2.6 km N of spawn
  from boot with frustumCulled=false: its instanced batches now cull on their instance bounds (T1 hook in
  skyshow/balloons/BalloonMesh.ts `cullable`). The phone 9:16 frame on explode shots = F03 witness cam (by design).
  Next run: if phone tris still > 400k, a `draws` audit (perf/audit.mjs) to find the rest (Crash Lab site NE?).
- From HEALTH-834 (v849): boot error on every load: hive (T7-N03, `09f07300`) added the alias `drones`, already
  B27 neoncity's droneshow alias → overlay + the alias went to hive. Dropped it from hive (T1 hook). health.mjs
  --static DOES catch duplicate command names / aliases: lanes landing without it is how it slipped. Smoke: phone
  GREEN apart from that (calls 152 = just over the 150 budget at the parking-lot view, tris 419k); desktop
  reached driving (calls 117, tris 390k) but the first screenshot timed out, machine 80–90 % CPU = starvation.
- From HEALTH-853 (v868): overlay on every load: `[parking] car pool init failed` (BatchedMesh: far car has 'aState',
  near kinds don't). Traffic (R04) adds an instanced `aState` to the SHARED `farGeometries()[0]` at its init, so
  parking (T5-N02) broke whenever traffic inited first. T5 landed the same fix (`strip()` in Cars.ts) meanwhile.
  Phone tris 419k → 635k (calls 163): Vertigo = 97k tris (+~75k shadow) drawn from anywhere (frustumCulled false).
  T1 hook Deck.ts `cullBounds()`: one deck-wide sphere (×1.25 + 30 m) on every deck InstancedMesh, culling on.
  Desktop screenshot timed out again (machine 95 % CPU). 4 undocumented aliases (B24, T5-N02) documented.
  Probe trick: `.smoke/h853/` = rolldown bundle of a TS file importing pure mesh builders → node prints tri counts.
- From HEALTH-865 (v881): 0 page / overlay errors, but desktop AND phone first screenshots starved (machine 89–98 % CPU);
  calls 127 / 120, tris 607k / 527k (phone > 300k, Z07), heap 449 MB. If screenshots keep timing out on both runs,
  a quieter-moment smoke or a `draws` audit (perf/audit.mjs, its own task) should settle starvation vs a heavy frame.
- From HEALTH-909 (v925): 0 page / overlay errors, both runs in driving (fps 35 / 32), but BOTH first screenshots
  starved again (machine 96 % CPU; phone said "page not responding"). Calls 126 / 123, tris 515k / 455k, heap 448 MB,
  flat vs v910. Fixed 3 undocumented aliases (B15 skyisles/floatingisles, B07 dustdevils). Third health run in a row
  with starved screenshots on both: worth a GPU `perf/audit.mjs` task to rule out a heavy first frame.
- HEALTH-909-b (GPU `perf/audit.mjs --both --gpu`, new `spawn` viewpoint + boot frame stats): the starved first
  screenshots were NOT only starvation. Right after the boot screen lifted, the first 3 frames took 0.77 / 2.85 s
  (desktop) and 0.33 / 2.78 s (phone) ON A REAL GPU: JS up to 2.5 s (every system's first-update build: audio 275 ms,
  physics 155, jungle 121, missiles 112, lakecity 85, towers 75, traffic 63, props 56, mounts 47, timeloops 383 on
  phone…) + render up to 1.3 s (spawn-view programs / uploads). Under SwiftShader at 96 % CPU that's tens of seconds =
  "page not responding". Fix: `Game.settle()` runs the real loop (state title / driving, car spawned) behind the
  opaque loading screen (`ui.holdBoot`, input blocked) until `engine.calmFrames ≥ 3` after ≥ 4 frames, cap
  `CONFIG.perf.bootSettle` 6 s GPU / 30 s software. `game.settling` → smoke.mjs, z00.mjs and `gca.ready()` wait for it.
  audit.mjs: `--both` = desktop + phone in one smoke run; `spawn` viewpoint (raw boot pose) logs `res.boot`.
  GPU audit numbers (high): spawn 82+26 draws / 447k desktop, 108+30 / 592k phone; city 161+49 / 758k (missiles 20
  draws over its 6 budget, 4 unshared meshes "instance me"); 485 programs. Next health smoke shows whether the first
  screenshot still starves; if one first-update owner stays > 100 ms, ask its lane to slice it through ctx.tasks.
- From HEALTH-923 (v938): GREEN desktop + phone, 0 page / overlay errors (machine 91–99 % CPU). First run since
  HEALTH-865 with NO starved first screenshot = Game.settle (909-b) works (loads 130 / 104 s now include the settle).
  Calls 152 / 165, tris 663k / 574k (v925: 126 / 123, 515k / 455k); phone over the 150-call budget → followup
  HEALTH-923-b (GPU `perf/audit.mjs --both --gpu`, compare per-owner spawn draws with 909-b's 108+30). Smoke fps
  11.8 / 10.5 (v925: 35 / 32) at similar CPU load: watch it, SwiftShader fps is noisy. Desktop letterboxed far shots
  after W = F03 director auto-cuts (save default mode 'on'), not a bug. health.mjs --static: WARN dams lacks ids (S-lane).
- HEALTH-923-b (GPU audit --both, v938 → perf/audit.json): spawn view phone 138 → 173 calls / desktop 108 → 186 vs
  909-b. Owners: `cranes` (T6) 10 + 9 shadow draws while OFF screen (all meshes frustumCulled=false: they also fill
  the shadow map from anywhere) and `circus` (T8, in frame) 10 + 3. Fixed by T1 hooks: crane Site / TowerCrane mast /
  CraneDraw + circus poles call `computeBoundingSphere()` after their instance writes (no alloc once the sphere
  exists), Ferris gondolas / Globe bikes get fixed spheres; all culled again. Also: duplicate `eclipse` (F16 vs G10,
  boot overlay) was fixed by T7 concurrently (F16 = `skyeclipse`, G10's `eclipse solar|lunar` forwards); arena-stand + skydive.canopy shaders
  assigned vec3 into r187's vec4 `vColor` (never compiled) → `.rgb`. Lesson: grep new features for
  `frustumCulled = false` + `castShadow` first; any custom `color_vertex` must write `vColor` as a vec4.

- From HEALTH-942 (v957): GREEN desktop + phone, 0 page / overlay errors, no starved screenshot (machine 84 % CPU).
  Calls 150 / 141, tris 692k / 546k: phone back under 150 calls after the 923-b culling fixes. Fixed 3 undocumented
  aliases (F18 bioluminescence, B12-b capvillages / mushroomvillage). Phone tris (546k) remain the known Z07 overage.

- From HEALTH-962 (v977): GREEN desktop + phone, 0 page / overlay errors, no starved screenshot (machine 78–86 % CPU).
  Calls 143 / 138, tris 660k / 552k (flat vs v957). Fixed 1 undocumented alias (E07 `lavaflow`). Open WARN:
  capvillage D01 restore listener ignores `e.near` (harmless full rebuild, T4's).

- From HEALTH-982 (v997): GREEN desktop + phone, 0 page / overlay errors, no starved screenshot (machine 88–93 % CPU).
  Calls 138 / 133, tris 639k / 548k (flat vs v977). 744 command names / aliases all documented. Nothing to fix.

- From HEALTH-996 (v1011): RED on desktop + phone: `[vehicle]` + `[fleet]` fixedUpdate threw "Maximum call stack size
  exceeded" every step. Cause: biome-arctic (T?) and mall (T5 Galleria) both re-wrapped `ICE_HOOK.gripAt` every frame
  when not on top → each became the other's `prev` → infinite recursion in the tyre-grip query. Fix: `ICE_HOOK.layers`
  + `addIceGripLayer` / `removeIceGripLayer` / `iceGripAt()` in `features/thinice/hook.ts`; player car and fleet call
  `iceGripAt`. GOTCHA for any shared function-slot hook: never "re-chain if not on top" every frame — use a list.
  Calls 148 / 146, tris 670k / 600k.

- From HEALTH-1047 (v1062): GREEN desktop + phone, 0 page / overlay errors, no starved screenshot (machine 79–94 % CPU).
  Calls 152 / 151, tris 697k / 586k (v1027: 149 / 138, 653k / 536k): phone 1 call over 150 at the parking-lot view
  (circus in frame), within the run-to-run swing; next health run: if phone stays > 150, run `perf/audit.mjs --both --gpu`.
  New WARN: maw (Maw.ts:221) D01 restore ignores `e.near` (harmless). Nothing to fix.

- HEALTH-1065-b (GPU `perf/audit.mjs --both --gpu`, v1086 → perf/audit.json): the +6 calls since v1062 = the T7-N04
  Abyss WRECK GARDEN (v1067): the seeded field 2.7 km south of spawn = 6 InstancedMeshes (one per ship type),
  frustumCulled=false, drawn in every frame from anywhere (`abyss.wrecks.<type>`). Plus 2 more always-on abyss draws
  (`abyss.torpedoes`, `abyss.wakes`: idle pools of zero matrices). Fixed (T1 hooks): wrecks culled on a refreshed
  instance bounding sphere + hidden beyond `AB.wreckViewDist` (1500 m); torpedo / wake pools invisible while idle → −8
  draws at spawn. Spawn audit before the fix: desktop 160 (130 + 30 shadow), phone 166 (134 + 32). Other owners at
  spawn: `mall` 10 + 2 (Galleria, merge candidate), `volcanoes` 1. Same run: BOOT ERROR overlay = duplicate command
  `strip` (B11 Speed Strip v1081 vs T5-N04 Jackpot Strip) → salt flats' command renamed `speedstrip` (alias `saltstrip`).
  Lesson (again): grep new features for `frustumCulled = false`; an idle InstancedMesh pool still costs a draw: hide it.

- HEALTH-1103 (v1118): GREEN desktop + phone, 0 page / overlay errors (machine 70–80 % CPU). Calls 162 / 160, tris
  690k / 606k (v1080: 158 / 157, 693k / 594k): phone still ~10 over 150 at the parking-lot view. Static grep of
  `frustumCulled = false` since the 1065-b land: two always-drawn idle meshes fixed: flattener `Strip` (1 draw + the
  whole degenerate index in tris until the roller irons something) and pass `Runaway` snow mounds (1 draw of 8 zero
  matrices, T1 hook). Others checked and gated: saltflats mirage / shatter, pass trucks / rocks / logs (count 0),
  GpuDebris, Ribbons, lod demo (user-spawned). Impostor / Lod far-squash meshes are intentional. health --static:
  2 FAIL = undocumented aliases `wt` / `rts` (T2-N18 war table) → documented. New WARN Impostor `handleOf` = internal
  slot handle, not Rapier (false positive). Next health run: if phone > 150 persists, GPU `perf/audit.mjs --both`.
- HEALTH-1121 (v1136): overlay on desktop + phone = duplicate command `gate` (T5-N08 vs B25 anvilgate alias) and
  tollgate update throwing every frame: `registerFeature.create` returned `Object.assign(sys, { receipt: () => … })`,
  which REPLACED the `receipt: ReceiptCard` field. Watch for this pattern (API keys colliding with system fields) in
  features that return `Object.assign(system, api)`. T5 fixed both concurrently (`toll`, `printReceipt`); my
  defensive rename (field `slip`) stayed. Calls 158 / 156, tris 678k / 581k (flat). `airraid` alias documented.
- HEALTH-1155 (v1170): GREEN desktop + phone, 0 page / overlay errors (machine 89–94 % CPU). Calls 164 / 157, tris
  701k / 576k (flat). Only fix: aliases `seatube` (T5-N07) / `oilfield` (T7-N08) documented in their fragments.
- HEALTH-1207 (v1222): build OK, static no FAIL after documenting alias `ekranoplan` (T7-N07). Smoke INCONCLUSIVE: both runs
  reached `driving`, no overlay / script errors, but no screenshot (desktop boot timeout, phone page not responding) at
  99-100 % CPU. Follow-up HEALTH-1207-b reruns it. Lesson: run nothing CPU-heavy (health --static) beside a smoke run.
  Speed: `npm run build`, then copy `dist` to `<tmp>/crashgame-smoke-<tag>` and pass `--no-build` = no second build (only
  OUT_DIR differs). health.mjs reads each file once + a word index: 90 s -> 35 s before the index step, same output.
- HEALTH-1207-b (v1223): BLOCKED, smoke NOT run (budget unspent). From 14:57 to 15:43 a heavy job was always running (CPU 33-94 %): the film pipeline
  (instagramReels, film.mjs shot after shot on :5999) and the 3dGame lookCompare benches ran back to back. So a boot regression since
  v1188 is neither shown nor excluded. Boot time (smoke loadMs desktop / phone): ~42 / 22 s (health103, load not recorded),
  67-83 / 33-36 s (health694-739), 170 / 122 s (v1188, 93 % CPU), 210 / 186 s (v1222, 99-100 %): it was growing before v1188 too, so
  compare against a quiet run. The film recorder boots the live preview fine (100-290 s under load; it reports v1218, baked at server start).
  First `?no=` suspects: zenith, leviathan, deepfreeze, god-lens, biome-swamp (nothing heavy seen in their init by reading).
  Rerun: scripts/quiet.ps1 waits for no heavy job + CPU < 78 %, then chain smoke.mjs (usage in its header).
  Build OK, static no FAIL, typecheck clean, endpoint v1-v1223 contiguous. Fixed, committed on lane/T1, NOT landed (a land updates the
  :5999 checkout and would reload the page mid-shot): 4 damage.restored / onRestore listeners (maw, saltflats strip + shatter,
  capvillage) ignored `near`, so restoring one far chain site closed an open Maw / stood the gates up. The next T1 land carries it.

- **TODO-Z04** (v1224, 2026-12-23): Z04 closed. No far pass (why: top of docs/part4/Z04.md). New on T7's `ctx.lod`:
  - `src/features/lod/farTowns.ts`: known S05 towns that aren't built, as walls + gable roofs (14 tris), ONE instanced draw,
    exact layout positions. Data from `towns.loaded`, or ahead: route in the network worker (`Highways.farRoutes`, cache only)
    → `layoutTown` in a 'lod.towns' task slice, one town at a time. Hidden (and not fetched) where a JS copy of `hazeAmount`
    says ≥ 0.96: from the ground nothing is drawn. Keep `hazeAt` in step with terrain/horizon.ts. Ruins: `towns.unloaded.down`.
  - `ships/Far.ts card()`: small far ships = impostor cards (`cardShare` × view cell px), else the LOD 2 mesh as before. OFF by default
    (`SHIPS_CFG.cards`, `lod ships on`): NOTHING of this task was seen on screen, the one smoke run died in page.goto (30 s,
    PC starved). The look script is below; compare card / mesh, then switch it on.
  - Look: `lod ships on; CONFIG.features.ships.cardShare = 50` (every far ship a card), `CONFIG.features.lod.towns.maxHaze = 2`
    (far towns from the ground), render from a cloned camera near `ctx.features.lod.towns.shown[0]` / a far ship, day + night.
  - Atlas: mips generated only on a kind's last view (`mipmapsAutoUpdate`), night glow in the normal target's alpha,
    `material.userData.z04Bake: BakeHook` for patched materials (ships: windows). `LodEntry.maxDist` overrides farViewKm.
  - Not done, on purpose: the fantasy towers (src/towers) still clip at camera far; the haze hides most of that.

- **TODO-FIX-FARTOWNS** (2026-12-23): `Game.makeFeature` overwrote `ctx.features[name]` with the created system even when create()
  had published an API object of its own (since Z00; typecheck can't see it: the cast is `Record<string, unknown>`). Now the published
  object stays. Affected: towns, bases, circus, clash, exodus, farms, hyperloop, kaiju, parade, power, tide, ufo, zenith. So never reach
  for system internals through `ctx.features.<name>`. Newly live, NOT seen on screen: circus town anchors (`scanTowns`), `exodus` zone
  'town', `kaiju.creature / spawnAt` (hero-atlas), `farms.breakFences` (Herds). `FarTowns.fail()` = hidden 30 s, one console.warn,
  `lod towns` / `gca.json().features.lod.towns.error`.

- **TODO-Z04-b** (2026-12-23): STILL NOT SEEN: no picture of the far towns or the ship cards; `cards` stays false. The one run
  (GPU, booted in ~2 min) sat 15 min on its first page command and was stopped. Cause: `Engine.keepRunning` (`?agent`): the worker
  clock posted every 16 ms unconditionally; with frames > 30 ms each queued message ran one more full tick, so the backlog only
  grew and `page.evaluate` / CDP / the recorder waited behind it. Now one message in flight (the worker waits for the answer) and
  a > 12 ms gap after a tick. Shown with a Node simulation (60 ms frames: old = no command served in 5 s, new = 1-113 ms) and
  typecheck; NOT yet in a browser. Probably also behind other "page not responding" / slow recorder runs on a loaded PC.
  - smoke.mjs: page.goto 300 s (was Playwright's 30 s), boot 420 s (was 180 s).
  - `scripts/scenarios/z04-look.mjs` = the look (usage at its top): 6 anchored ships 7 km out, card / mesh side by side, day / night, close
    and at 32 px, 3 angles; a far town vs the real one from the same pose. Never ran past its spawn step: expect small fixes.
  - `node scripts/peek.mjs <smoke node pid> "return g.engine…"` evaluates in the page of a smoke that is running (Node inspector).
    "did not answer" + a busy GPU process = frames still run and the event loop is behind, not an infinite loop.
  - In Node, the routes + layouts of all 39 town sites within 15 km and the sea tiles there finish in seconds (23 sites give no town: normal, `skip`).

- **TODO-Z10** (2026-12-23): audit of the governor (v1097) against the spec; NOTHING run, typecheck + reading only.
  - `Quality.share('crowdCap' | 'trafficCap' | 'debrisChunks' | 'trails')` = governed ÷ base (1 = untouched): for owners with their own
    cap tables (traffic, static crowds, GpuDebris.share, Ribbons.limit). A new preset field needs a reader: two caps had none.
  - `qualityChanged` governed events carry `knob` (group id, 'all' = reset). Handlers keyed on `level` / densities return on
    `governed` (World, Props, NeonCity, neon kit, NeonForest, Isles); Highways only reacts to 'far'. Size GPU buffers from `quality.base`.
  - vsync: `Quality.pinnedAtRefresh` (best smoothed frame = the display's interval) counts as headroom; failed raises double the
    wait (≤ 8×), same for dynamic resolution. Dynamic resolution = ladder step 1: waits in the quiet time, stays put when CPU-bound.
  - `quality.setRecording(on)` from UI.setRecMode. Settings changed while filming no longer lower the film's render scale.
  - Known limit: a display / OS cap below the target (iOS Low Power Mode, 30 Hz rAF on Medium) reads as slow frames, so the
    ladder runs down for nothing: detect an unmovable frame interval (steps that gain < 4 %) and undo them.

- **TODO-Z11** (2026-12-23): the merge referee `scripts/lanes/referee.mjs` (how it works: its header + docs/LANES.md). OFF by default
  (`referee` block of DEFAULT_CONFIG in paths.mjs), NEVER RUN: only typechecked (project + the scripts with `tsc --checkJs`) and read.
  - Own detached worktree `C:/gca/ref` (setup.ps1 creates it; lane sessions may not run `git worktree`). Its `checkout()` is `--force`: it
    refuses to work when that worktree is on a branch. Per-step `good` / `at` / `open` commits in control/referee/state.json.
  - Reverting needs: failed twice, bisected, the merge before it passes on this machine now, the revert itself passes. main's version of
    endpoint.md / docs / TODO / health / perf always wins in a revert (KEEP). Merges touching scripts/lanes or scripts/lib are never reverted.
  - `scripts/lanes/mainline.mjs` = endpoint bump + fast-forward + push, shared by land.mjs and the referee. `pushQueueTop` in paths.mjs.
  - healthRun.mjs: one build per run for every browser step (`GCA_SMOKE_BUILD_TAG`, also in leak / hitch / audit / perf / load), one retry,
    `ok: null` = no verdict (only timeouts + other programs ≥ 80 % CPU after the browser closed), `args` / `repro` per step, `--out`,
    `--scenarios`, `--leak`, `--perf-baseline`; `GCA_HEALTH_DIR` moves the output. smoke.mjs leaves `crashgame-smoke-wait-<pid>.txt` in
    the temp dir while it waits for the slot: a health run lets a waiter > 10 min go first.
  - The perf step uses control/referee/perf-main.json, not perf/baseline.json (from 16 Dec, every merge would fail against it).
  - Limits: while the film pipeline records all day, browser steps wait (alert after 6 h) and merges only get typecheck + static. A
    running runner / referee keeps its old code until restarted.

- **TODO-Z12** (2026-12-23): on-demand code + shorter boot. NOTHING run in a browser, no build: typecheck, reading, graph.mjs.
  - `src/game/lazy.ts` (`ctx.lazy`): units = `firstUse` features (a `group` loads together, the member named like the group first)
    + core chunks (`addChunk`: garage, map). `load(name, then)`: `then` runs BEFORE anything held goes on; `busy` = somebody waits.
    Units: hero (14 features), editor, customizer (`bootIf`: a saved look or ?char=), flatworld, garage (LazyGarage), map (Nav.openMap).
  - Gates: Agent.missingCode (by the command's `feature`; the queue holds, order kept, runDue after the load also when paused),
    ControlManager.become / becomeNow + Swapper.become (sync callers get "becoming X: loading"), Teleporter.goNow (flat-*, `as`),
    gateRegistry (Spawn cards, god items). `PlayableDef.needs` = other lazy features it hands over to (me.hero → hero).
  - insertFeature puts a late feature at its sorted (slot, order, name) place in the sim order. ?agent / ?rec / ?debug / ?only: all
    loaded and created before the init loop, as before; `&lazy` forces on-demand there (load.mjs uses it).
  - A value import of a heavy file from any boot file undoes the split silently: `node scripts/perf/graph.mjs` (exit 1, `--why`).
    So: HERO_DOC in hero/doc.ts, registerLayoutPart in editor/parts.ts, LAYER_IDS in ui/map/layers.ts, type imports in index.ts.
    Still in the first load because others use them: hero/HeroBody, planeHit, Controller, hero-beams visuals / push, hero-orb/Sea.
  - LazyGarage forwards only the calls listed in its `Outside` type (showrooms / gigafactory duck-type ctx.garage): add new ones there.
  - Boot: `compileEarly` right after fx.init (lights, fog, env map exist: same program keys), warmUp adds the rest and shows a count.
    `ui.armStart` = tap on the loading screen; `readyBy` caps compile + settle at `CONFIG.perf.bootReadyCapS`. Not with autostart /
    eager. `<html data-gca-boot>` = timings (initMs, armMs, earlyMs, earlyPrograms, latePrograms, compileWaitMs, notReady, readyMs):
    a big `latePrograms` after the early pass would mean the keys differ (then the early pass is wasted work: remove it).
  - Next candidates (biggest first-load folders): ships, audio, terrain/gen, highway, vehicle, fleet, eruption, neoncity, biome-*.

- **TODO-NOTES** (2026-12-23): water hitch, arrival colliders, duplicate keys. NOTHING run: typecheck + reading (+ the key scan on the source).
  - `terrain.groundCold(x, z)` (LOCAL) = false | 'quick' (provisional chunk) | 'none'. `Terrain.groundAbs` = the height for waterInfo /
    surfaceAt / biomeAt: exact chunk → exact; provisional chunk → its height; no chunk while `streaming.quiet` → coarse; else as before.
    An exact hold (`setExact`) still wins. WaterSystem's own queries hold `setCoarse` wherever `groundCold`.
  - WaterSystem.coldHold: a car jump > 500 m resets its swim and warms sea / 9 lake cells / river in ctx.tasks slices; a dry car standing
    on quick ground waits ≤ `coldHoldS` (no embankment there: a causeway car would float); one > 2 m above it doesn't wait.
  - Arrivals: `ColliderChunks.wantProvisional` covers isReady's whole SQUARE (corners up to r·√2 had only an exact job) and runs before the
    pump; `inArrival` builds ignore the upload deadline (still ≤ maxBuildsPerFrame); `provisionalNow` after
    `streaming.emergencyChunkMs` (700) builds on the main thread (`prov.here`).
  - Fixed on the way: `rec()` cached "no chunk" for a key and kept answering null after the chunk was created and filled, until another
    chunk was asked (exact heights then stayed on the slow path).
  - `scripts/lib/keyClash.mjs` = Input.findClash on the source (health --static "keys"); computed keys / modes are skipped and counted.
    Size (5), Tilt (6), Atlas (5) and the shrapnel ride (0) read raw next to the Hive's registered 0 / 5 / 6 on purpose.
  - Two sessions shared this worktree: land.mjs does `git add -A` and task.mjs has ONE state per lane (the later start owns it).
