# Coastline — browser 3D city driving sandbox

Read `docs/SPEC-PART4.md` (part 4: god mode, endless world, 8 terminals; it OVERRIDES parts 1–3 where they conflict, and its feature specs are in `docs/part4/`) and `docs/SPEC.md` (part 1: city driving sandbox), `docs/SPEC-PART2.md` (part 2: airport, flyable planes, engine
explosions, breakups, crashes, GPS map) and `docs/SPEC-PART3.md` (part 3: endless terrain, highways, day/night,
weather, turbo, ramps — it OVERRIDES part 2's island geography) — the sources of truth — before working. This file covers architecture,
conventions, ownership and how to verify your work.

## Commands
- `npm run dev` — dev server on **port 5999** (5173 is taken on this machine). The lead keeps a LIVE preview server
  running on 5999 (the user watches the game build itself) — never kill it, never start another server on 5999.
- `npm run typecheck` — `tsc` (TypeScript 7, strict). Must stay clean (whole project, in your lane worktree).
  `npm run typecheck` and `npm run build` wait for a machine-wide heavy-job slot (`scripts/lanes/slot.mjs`).
- Lanes: `node scripts/lanes/land.mjs --title … --changelog …` (land on main), `node scripts/lanes/task.mjs done|blocked|followup|ask`,
  `node scripts/lanes/status.mjs` (see `docs/LANES.md`).
- `npm run build` — static build into `dist/` (base `./`, works from any static host/sub-path).
- **Health (Z11)**: `node scripts/health.mjs --static [--since <rev>]` (seconds, no browser) · `--quick` (typecheck,
  static, OWNERS.json, smoke, HUD overlap, perf compare) · `--full` (+ phone tour, 12 rotating scenarios, leak, hitch
  tour, draw audit, bundle, throttled load, the seeded fuzz soak → `health/soak-strip.png`) · `--step a,b` →
  `health/last.json` + `health/history.jsonl`. Feature CSS must be scoped (FAIL); a feature changed since <rev> without
  its Codex / command / fragment FAILs. Fuzz alone: `node scripts/smoke.mjs --tag health --script scripts/fuzz.mjs`
  (GCA_FUZZ_SEED=N reproduces a soak; `node scripts/fuzz.mjs --plan N health/fuzz.json` prints its commands).
  The merge referee `node scripts/lanes/referee.mjs` (docs/LANES.md; off unless control/config.json `referee.on`) runs these
  steps on every merge, bisects a failure, reverts the culprit (typecheck / smoke / mobile) and files a FIX- task.
- **Load (Z12)**: `node scripts/perf/bundle.mjs` (one build, no browser: bytes per chunk + per source dir →
  perf/bundle.json) · `node scripts/perf/load.mjs [--fast]` (throttled 4G phone, = a smoke run). Vendor chunks
  `rapier` + `three` (vite.config). `node scripts/perf/graph.mjs [--why <file>]` (source only, seconds): what the first
  load imports, exit 1 when an on-demand module LEAKs back in through a static import.
  Lazy features (src/game/lazy.ts): `registerFeature({ …, load: 'firstUse', module: async () => ({ default: (ctx) => sys }),
  group?, bootIf? })`; index.ts imports the heavy files as TYPES only and registers everything eagerly with
  `feature: NAME`: core loads the chunk before its commands (the queue holds), Become, Spawn cards and god items run.
  Other callers: `ctx.lazy.pending(name)` / `ctx.lazy.load(name, then)`. On demand today: `hero` (H01 + every hero-*),
  `editor`, `customizer`, `flatworld`, the garage and the map screen; `ctx.hero`, `ctx.features.<lazy>`, `nav.mapScreen`
  can be undefined early on. ?agent / ?rec / ?debug / ?only load all of it at boot (`&lazy` = don't). `fstate lazy`.
- **Auto quality (Z10)**: `ctx.quality.governor` lowers knobs of `quality.current` under load (base values:
  `quality.base`); governed steps emit `qualityChanged { governed: true }`: keep those handlers cheap (no rebuilds).
- **Perf (Z01)**: `node scripts/perf/run.mjs --quick` (city-drive, flight-low, chain; `--only a,b`, `--mobile`, `--gpu`)
  = one build + one headless page through the smoke slot (it IS your one smoke run of the task) → table vs
  `perf/baseline.json` (budgets: SPEC-PART4 §6), exit 1 on a regression with owner hints. Scenarios: data in
  `scripts/perf/scenarios.mjs`. Only Z11 runs the full suite / `--accept`. In game: `ctx.perf` (`?perf`, `?perfhud` live
  graph, `?debug` → panel "Perf" section; command `perf [show|reset|json]`); every system / feature is timed under its
  name, and what a system / feature / command adds to the scene is its draw-call owner (`userData.perfOwner`; set
  `userData.owner` yourself to override). Feature sub-timings: `const id = ctx.perf.id("<feature>.<part>")` once, then
  `ctx.perf.begin(id)` / `end(id)`.
- **Hitches (Z02)**: in game `perf hitches` (every frame > 33 ms / phones 50 with its culprit: shader · gc · physics ·
  upload · render · browser · the owner), `perf marks`, `perf shift`; `?perfhud` ticks them. Scripts (each = your ONE
  smoke run): `node scripts/perf/hitch-tour.mjs [--gpu]` (drive, first explosion, every Become / spawn, teleports
  60 km, origin shifts, nuke → table + perf/history.jsonl "hitch-tour"), `node scripts/perf/profile.mjs --alloc
  city-drive` (CDP allocation sampling, top sites as src/file:line, budget < 50 kB/s) or `--cpu "<gca command>"`
  (.smoke/perf/*.cpuprofile for DevTools). `--gpu` falls back to SwiftShader when the GPU process fails.
  `node scripts/perf/teleport-timing.mjs` (Z09-b, GPU by default, `--swiftshader` to force it): 20 interleaved hops
  across the rings (cold vs `streaming prefetch` first, 7 ground + 3 air each) → command→control / stream / complete
  medians, holes at control, fall-through, screenshots at control, perf/history.jsonl "teleport-timing".
- `node scripts/smoke.mjs --tag <yourname>` — headless Chromium (SwiftShader) smoke test: builds into a private temp dir,
  loads `?debug&autostart`, drives (W, D, Space), explodes (X), resets (R), screenshots to `.smoke/<tag>/*.png` and prints
  a JSON summary (fps, draw calls, triangles, errors, car position…). **Always use your own `--tag`** (parallel agents).
  Smoke runs are limited machine-wide to 1 at a time (lock files) — a run may first wait for a slot, so give the Bash
  call `timeout: 600000`. The previous session crashed from overload: keep runs purposeful, never in tight loops.
  Options: `--mobile` (adds a 844×390 touch phone run), `--mobile-only`, `--scenario idle|menu|garage|none`,
  `--params "seed=7&foo"`, `--quality low|medium|high`, `--seconds N`, `--script my-scenario.mjs` (see header of smoke.mjs).
  View screenshots with the Read tool. A timed-out screenshot says why in the summary (page hidden by Windows
  occlusion → retried once; `backdrop-filter` over the canvas → the culprit elements; machine CPU ≥ 90 % / < 1 GB free
  → "machine saturated": SwiftShader starves, NOT proof of a game bug; each run also records `machine`). Chrome flags: `scripts/chromeArgs.mjs`.
  SwiftShader is a slow CPU renderer: fps numbers in smoke runs are NOT representative,
  but draw calls / triangles are. Don't loop smoke runs back-to-back; the machine is shared by several agents.
  **Part 4 (user rule): BUILD, don't test.** The check is `npm run typecheck`; at most one smoke run per task, no
  scenario scripts, no screenshot loops (smoke.mjs enforces the budget in lane sessions).
- URL params: `?debug` (error overlay, `window.__game = {game, ctx, CONFIG}`, debug panel), `?autostart` (skip title/menu),
  `?agent` (agent mode, src/agent: text view + ghost-physics forecast + latched keys + `window.gca` command API, first
  in simSystems; `scripts/scenarios/agent*.mjs`), `?rec` (recording mode, src/ui/RecMode.ts),
  `?seed=N`, `?quality=low|medium|high`, `?car=<share code>`.
- **Endpoint: `public/endpoint.md`, served at https://grandcrashauto.netlify.app/endpoint.md. EVERY change updates it.**
  A separate Claude Code project (the video maker) reads it to play the game in Chrome and film scenes with
  `public/endpoint/film.mjs` (zero-dependency recorder; `node scripts/film.mjs` runs the same recorder against :5999).
  With every commit:
  - raise "Endpoint version: N" by one (vite.config.ts bakes it into the game as `gca.version`)
  - add a Changelog line, newest first: `- **vN · YYYY-MM-DD:** …`
  - update every section the change affects: commands, `gca` API, recorder, proven scenes, limits, new filmable features
  `.githooks/pre-commit` enforces this (`git config core.hooksPath .githooks`). Keep the doc user-facing:
  no secrets, no local paths.

## Architecture (contract-first, stub-wired)
- `src/main.ts` → `src/game/Game.ts` (orchestrator: builds `GameContext`, state machine, update order, explode/reset flow).
- `src/game/contracts.ts` — **interfaces of every module** (`IWorld`, `IEnvironment`, `IProps`, `INpcSystem`, `ICarFactory`,
  `IPlayerVehicle`, `ICameraRig`, `IFx`, `IAudio`, `IGarage`, `IUI`) + `GameContext` + `GameActions`.
  Each module implements its interface in its own directory; Game.ts already constructs and wires them all.
- `src/core/events.ts` — all cross-module events (`impact`, `scrape`, `explosion`, `carReset`, `horn`, `npcHit`, `propHit`,
  `stateChanged`, `settingsChanged`, `qualityChanged`, `prompt`, `toast`, `vibrate`, …). Prefer events over direct calls.
- `src/config.ts` — every tunable number, one section per module. Read values at use time (live tuning via `?debug` panel).
- `src/core/`: `Engine` (renderer, loop, dynamic res, `disposeObject`), `Physics` (Rapier wrapper, collider tags, collision
  groups `G`, `groups()`, `raycast`, `applyRadialImpulse`, `BodyInterpolator`), `Input` (unified actions), `Settings`, `Save`
  (one versioned localStorage key + migrations), `Quality` (presets, auto-detect, probe, dynamic resolution), `rng` (seeded
  `Rng`, `hash32`), `math`, `uniforms` (`GLOBAL_UNIFORMS`: uTime, uNight, uSunDir… written by env only), `debugOverlay`.
- `src/world/types.ts` — `CityData` contract (road graph, pedestrian graph, benches, bus stops, wander areas, buildings,
  prop & parked-car placements, spawn, coast, district grid).
- `src/vehicle/CarBuild.ts` — `CarBuild` (customization data model), `normalizeBuild`, `stockBuild`.
- Loop: fixed 60 Hz `fixedUpdate(dt)` → `physics.step()` → `postStep(dt)` (capture transforms) → per frame `update(dt, alpha)`
  (interpolate with alpha). `dt` in update is game time (slowed during explosion slow-mo); `ctx.engine.realDt` is real time.
- Game states: `boot → title → menu ⇄ garage`, `menu → driving ⇄ paused`. Simulation (world/props/npcs/vehicle/camera/fx/audio
  updates + physics) runs in `title`, `menu`, `driving`. In `garage` only garage+ui (+audio) update; in `paused` only ui+audio.
- Explode/Reset flow (Game.ts): `explodeOrReset()` → `vehicle.explode()` (vehicle emits `explosion`; fx/audio/camera/npcs/props
  react to that event) + slow-mo dip. `requestReset()` → `ui.fade(cb)` → `vehicle.reset()` → `fx.clearAll()` →
  `cameraRig.snap()` → Game emits `carReset`. Out-of-world / deep water → vehicle calls `ctx.game.requestReset()`.
- Robustness: Game wraps each system's init/update in try/catch and reports to the debug overlay, so one broken module
  doesn't kill the game. Don't rely on that — fix your errors.

## Part 2 architecture (planes) — see `src/plane/types.ts` and the PART 2 section of `src/game/contracts.ts`
- `ctx.game.mode` is `'car' | 'plane'` inside the `driving` state (`setMode()` emits `modeChanged`). `ctx.input.mode`
  follows it: in plane mode the car fields of `input.state` read zero (+ handbrake on) and the flight fields
  (`pitch` +1 = pull/nose up, `roll` +1 = bank right, `yaw`, `throttleAxis`, `throttleSet` (touch slider, -1 = unset),
  `planeBrake`) are filled. New triggers: `interact` (F: board/exit), `map` (N), `gear` (G, consumed by the plane
  system), `engine1..4` (1–4), `explodeMiddle` (M), `explodeTail` (T), `skip` (Enter). Game.ts routes them.
- `ctx.planeModels: IPlaneFactory` (src/plane/models) builds `PlaneVisual`s: named parts (`PlanePartInfo`: mass, com,
  box, fuel, cdA, cpOffset), break joints with hidden torn caps, break modes, engines (button order 1..n, left→right
  from the cockpit — left = +X), gear, cockpit eye, wing cam. Root origin = centre of mass; nose +Z.
- `ctx.planes: IPlaneSystem` (src/plane) owns the parked planes on the airport stands, boarding/exit, the flight
  model (one Rapier body + raycast gear), engines, assists, out-of-map sequence, crash flow (respawn / retry / back
  to car) and `PlaneState` (HUD/audio/camera read it). It registers the player plane with the breakup system as a
  `TrackedPlane`.
- `ctx.breakup: IBreakup` (src/plane/breakup) owns crash detection & outcomes (landing / hard / ground / water /
  building), water forces, momentum-conserving splits into `WreckPiece`s, piece aerodynamics, wreck fires/slicks,
  sinking, budgets and cleanup.
- `ctx.nav: INav` (src/nav + src/ui/map) owns POIs, A* routes, the road ribbon, turn card, the Map screen and teleport.
- Part-2 FX/audio hooks: optional `IFx` members (`explosionEx`, `attachTrail`, `splash`, `fuelFire`, …) — call with
  `?.`; part-2 events (`engineExplode`, `planeExplosion`, `planeBreak`, `planeImpact`, `touchdown`, `stallWarning`,
  `masterCaution`, `outOfMap`, `modeChanged`, `planeSpawned`).
- Island: `CONFIG.world.island` (land ~x∈[-2000,2000], z∈[-2600,400], centre (0,-1100), warn 5.5 km, fail 6.5 km,
  ceiling 3 km). Airport data: optional `CityData.airport` (runways, 4 stands, car park pose). Heading 0 = north (-Z).
- Plane spec numbers (mass, rotation/stall/top speed, fuel, explosion radius) are in `CONFIG.planes` (flight owns it).

## Part 3 architecture (endless world) — see the PART 3 sections of `src/game/contracts.ts`, `src/core/events.ts`
- **Geography (overrides part 2's island):** ocean to the WEST and SOUTH, land continues forever NORTH and EAST.
  Base coast lines in `CONFIG.world.coast` (absolute: west coast x≈-3800 running north, south coast z≈350 = the city
  beach, running east; terrain adds wiggle/headlands/cliffs/islets). City bounds `CONFIG.world.cityBounds`, airport
  bounds `CONFIG.world.airportBounds` (west of the city, by the west coast) are flat zones owned by the world module.
  Planes' out-of-map applies only over the ocean: offshore distance (`world.oceanDistance` / `terrain.oceanDistance`)
  > `planeWarnOffshore` (5.5 km) → warning, > `planeFailOffshore` (6.5 km) → failure sequence. Inland: no limit.
  `CONFIG.world.island` is legacy (part 2) — don't build an island.
- **FLOATING ORIGIN (`ctx.origin`, src/core/Origin.ts) — every module must respect it:**
  - Runtime coordinates are LOCAL everywhere (scene, physics, CityData, all world/terrain/highway queries).
    `absolute = local + ctx.origin.offset` (X/Z only). Seeded generation (terrain, highways, ramps, scatter) MUST use
    ABSOLUTE coordinates so the same seed gives the same world.
  - When the focus is > `CONFIG.world.originShiftDistance` (2 km) from the local origin, core shifts the world by
    `-delta` (multiple of 128 m) between frames: all Rapier bodies + parentless colliders, every top-level
    `engine.scene` child (incl. the camera) unless `obj.userData.noOriginShift`, every `BodyInterpolator`,
    `GLOBAL_UNIFORMS.uOrigin`, and CityData (in place, `core/shiftData.ts`). Then it emits `originShift {delta, offset}`.
  - In your `originShift` handler, subtract `delta` from any world-space state YOU cache: position arrays, spatial
    hashes/grids keyed by position, NPC/particle/skid buffers you rebuild each frame (or flag their mesh
    `noOriginShift` and shift the data), camera smoothing/spring state, kinematic targets, route polylines, cached
    stand/airport/POI poses copied out of CityData. Shaders computing patterns/noise from world position must add
    `GLOBAL_UNIFORMS.uOrigin` (absolute = worldPos + uOrigin) or patterns will jump.
- **`ctx.terrain: ITerrain`** (src/terrain): worker-pool chunk streaming (128 m), biomes, low-poly terrain, LODs,
  heightfield colliders near the player, instanced scatter props, distant mountain ring, coast features, lakes.
  **`ctx.highways: IHighways`** (src/highway): endless highway network (coastal + mountain + branches), terrain
  corridor carving data, bridges, tunnels, galleries, guardrails, signs, lights, rest stops, ramps (kickers, mega
  jumps, natural jumps), optional traffic; its road graph joins the city graph at interchanges for nav A*.
  Pure, worker-safe generation code: `src/terrain/gen/**` (height/biome functions; terrain owns) and
  `src/highway/net/**` (network/corridor functions; highway owns) — each may import the other's pure functions.
  The world module delegates `groundHeightAt/surfaceAt/findRespawn/isDeepWater/oceanDistance` outside the city +
  airport to terrain/highways.
- **Day/night + weather** (env): clock (`settings.dayLengthMin`, `timeLocked`, `env.setTime`), weather state machine
  (`settings.weather` 'auto' or locked kind), `env.weather` (grip, wetness, fog, rain, snow, storm, wind), events
  `weatherChanged`, `lightning`; GLOBAL_UNIFORMS `uWetness uRain uSnow uSnowLine uWind uFogDensity uLightning`;
  `env.patchMaterial(mat, kind)` adds wetness/puddles/snow to road/ground materials (owners of road/ground materials call it).
- **Turbo + stunts** (vehicle): `input.state.turbo` (Shift / pad A / touch TURBO), triggers `barrelLeft`/`barrelRight`
  (Q/E / bumpers / touch), `lights` (L: low/high beam); `VehicleState.turboCharge/turboActive/airborne3/headlights`;
  events `turbo {on}`, `stunt {kind…}`. `CarBuild.perf.turbo` (0..2) garage upgrade.
- **Light budget** (never add/remove lights at runtime): sun/moon directional (env), player headlight spot pair
  (vehicle), `quality.current.realtimeLights` pooled point lights for the nearest streetlights (props), 2–4 pooled fx
  fire lights (fx). New quality fields: `terrainViewDistance, treeDensity, weatherLevel, realtimeLights, postFx`.

## Part 4 plug-in architecture (Z00, landed) — template: `src/features/_template/index.ts`
- **Feature** = folder `src/features/<name>/index.ts` calling `registerFeature({ name, ids, slot, order?, create })`
  (`src/game/features.ts`); found by `src/game/loadFeatures.ts` (folders starting with `_` are skipped). Slots:
  `preVehicle` (after npcs) · `postVehicle` (after towers) · `postCamera` (after missiles: drive the camera here) · `fx`
  (before audio). `create(ctx)` runs in Game's constructor (cheap; real work in `init()`); `update` only while the
  world simulates; `uiUpdate(realDt)` every frame in every state. `?only=a,b` / `?no=c` kill switches.
- **Config** `defineFeatureConfig(name, defaults)` → `CONFIG.features.<name>` (live in ?debug; read at use time).
  **Save** `ctx.save.feature(name, defaults)` → `{ data, update(fn) }`. **Events**: module augmentation of
  `GameEvents` in your folder (`'<name>.<event>'`). **Public API**: augment `FeatureMap` (with an interface type; `ctx.features.<name>` = the created
  system, or the API object your `create()` assigned there: core keeps it) and/or
  an OPTIONAL `GameContext` member assigned in `create()`.
- **Input** `ctx.input.registerAction('<name>.<x>', { label, keys, pad, touch, modes, kind?, ui? })` then `pressed()`
  (consumes; unconsumed presses expire after 0.35 s) · `released()` (read `heldFor()` first) · `held()` · `heldFor()` ·
  `tap()` · `setHeld()`. Non-`ui` actions don't fire while input is blocked (menus, `ctx.game.blockInput(owner, on)`).
  A key / pad button already bound in an intersecting mode (incl. core keys, see `BUILTIN` in Input.ts) = boot error (a pad button shared by two actions that BOTH have `when` gates is allowed: keep them exclusive).
  Pad buttons are logical (`src/core/padMap.ts`, U01 grammar table there). Modes other than car/plane get the generic
  block in `input.state`: `moveX/moveY`, `lookX/lookY`, `up`, `down`, `boost` (+ `run`, `jump`). New modes: augment
  `PlayerModes`. A live action OWNS its pad buttons (the core meaning is off): gate context actions with
  `when: () => …` (only while armed / while the vehicle has that special), or you steal D-pad ← / → from barrel rolls.
  Walking an airliner cabin (game mode still 'plane', `input.walking`) actions see mode `'foot'` (`input.actionMode`):
  'plane' actions are off there (A / B / RT / D-pad ← = the walker's sprint / grab / jump / window), 'foot' ones work.
- **HUD** `ctx.ui.addButton({ id, slot, label, icon, modes, action | onPress | onHold, … })`: slots `r1..r6 fire alt
  weapon god map` show one button at a time (two buttons may share one only if they have `visible()`; the higher
  `priority` wins while both are up, core's mode buttons are -1), `chip` (4, inside the top bar) / `context` (1) are
  priority queues. Every mode but car / plane / foot gets core's touch move stick + drag-to-look; a mode with its own
  touch controls calls `ctx.ui.setMoveStick?.(mode, false)`. Never `backdrop-filter` over the canvas.
  U03: `ctx.ui.setCinematic(owner, on)` (letterbox + clean frame, ref-counted, auto for director / replay / nuke /
  `game.slowMo(≤ 0.5, ≥ 1 s)`), `ctx.ui.setReticle({ kind: 'dot'|'cross'|'lockbox'|'none', x?, y?, lock? })`,
  `ctx.ui.setModeCard(mode, () => ({ big, unit, line?, meter? }) | null)` (top-right, 8 Hz). Your own HUD DOM: class
  `fade-ext` = melts away when idle (hud minimal), `fade-cine` = hidden in cinematic moments, `keep` = never hidden.
- **Registries** (`src/game/registry.ts`): `registerPlayable` (Become) · `registerSpawnable` · `registerPlace`
  (ABSOLUTE coords) · `registerCodex` · `registerAgentCommand(name, handler, doc, { feature, aliases, override })` ·
  `registerAgentState` (gca.json().features; live in ?debug "Feature state" + `fstate`, keep readers cheap) ·
  `registerGodItem` · `registerBookmarkPart` · `registerTargetProvider((words, ctx) => {x,z,name}|null)` (asked first by
  `commands.findTarget`) · `registerAimProvider((ax, az, ctx) => y|null)` (asked after the towers by `commands.aimAt`,
  which `target` / `fly … target` / the director use: no more runtime wrapping of findTarget / towers.aimAt).
  Duplicate ids = boot error (both owners).
- **Commands** `ctx.commands.run("a; wait 2; b")` / `exec` / `has` work without ?agent (headless Agent). Core
  commands: `become spawn teleport places try keys registry fstate`. Also `findTarget(words)` (place phrase → ABSOLUTE
  x/z, the `fly … target` vocabulary) and `homingTarget` (the autopilot's live aim point while a plane homes, else null).
- **Control** `ctx.control.active / become(id) / handoff() / place(h)`; core playables `car`, `foot`, `plane.<type>`.
  Become order: `prev.exit()` → `game.setMode(next.mode)` → `next.enter(handoff)`; your Playable's `enter` must not
  call setMode. In non-car/plane modes Game routes explode / reset / interact / streaming focus to `ctx.control.active`.
- **Physics budget (Z05)** `ctx.physicsBudget`: EVERY dynamic body is tracked automatically (owner = the system /
  feature running when it was created). Over `quality.current.maxActiveBodies` the farthest / least important sleep;
  settled bodies (asleep 4 s, > 60 m from the player) FREEZE (Fixed inside Rapier, invisible to you: isSleeping() =
  true, isDynamic() = true, and any write: setTranslation / setLinvel / applyImpulse / addForce / wakeUp / setEnabled /
  setBodyType / a joint, thaws it first). Big piece counts: `track(body, { owner, priority, mesh, bury: true,
  onRemove })` → when it settles far away the mesh becomes instanced static rubble for the session (the graveyard)
  and the body goes (onRemove: drop refs, remove the mesh, don't dispose shared geometry / materials); or
  `physicsBudget.bury(object, { owner })` yourself. Clear your own wreck lists on the `'physicsBudget.cleanup'` event
  (`cleanup` command, god menu "Clean up world"). Caps for owners: `debrisBodies`, `ragdolls`, `graveyard`.
  `thawNear(x, y, z, r)` before ONLY_DYNAMIC queries (frozen bodies are Fixed in WASM).
- **Collider streaming (Z05)** `ctx.colliders.addStatic(owner, absAabb, build)`: static colliders that exist only
  within 450 m of the player (gone beyond 650 m, built through ctx.tasks, a blast builds its radius first, a
  disabled collider is rebuilt disabled). Handles change on rebuild: never keep a streamed collider without
  `world.colliders.contains(c.handle)`. `addStaticLocal` takes a LOCAL aabb.
- **Draw calls (Z03)** — every kind of thing costs one draw call per LOD band:
  - Owner convention: what you add to `engine.scene` carries `userData.owner = '<feature | module>'` (core stamps
    `perfOwner` on adds made while your system / feature / command runs; set `owner` yourself for adds from worker
    callbacks, promises, timers). Check with `draws` / `draws flags` (one audited frame: draws / tris / shadow / programs
    per owner + "instance me / merge me / share me / casters / over budget / untagged"), `?xray`, ?debug "Draws",
    `node scripts/perf/audit.mjs` (3 viewpoints → perf/audit.json; = your one smoke run). Owner budgets:
    `CONFIG.perf.audit.budgets`.
  - Crowds of one kind: `new InstancedPool({ owner, geometry, material, capacity, lods?: [{ geometry, distance }],
    maxDistance?, colors?, castShadow?, ctx })` (src/core/InstancedPool.ts), add `pool.object` to the scene: stable slots,
    `add / set / setColor / remove` O(1), `promote(slot, out)` = hidden THIS frame + its matrix for the real physics
    object, `demote(matrix)`, `nearest(x, y, z, r)` / `forEachNear`, origin-shift free (no handler needed), uploads and
    LOD refills done by core right before the frame. `dispose()` leaves geometry / material to you.
  - Shared materials (src/core/materials.ts): `libMaterial('vc.flat' | 'vc.smooth' | 'vc.glossy' | 'ic.flat' |
    'ic.glossy' | 'glass' | 'emissive.neon' | 'foliage', ctx)` (vc = vertex colours, ic = instance colours),
    `sharedStandard({ color, roughness, metalness, flatShading, … })` / `sharedBasic` / `sharedMaterial(key, make)`:
    one material per parameter set; their `dispose()` is a no-op (safe inside disposeObject).
- **Time** `ctx.game.holdTimeScale(owner, scale | null)`: effective = min(holds) × explosion dip. Never write
  `engine.timeScale` directly.
- **Hitch-free (Z02)** — first-time work is THE hitch source (shader compiles 20–200 ms, big merges, collider batches):
  - `ctx.tasks.enqueue(owner, fn, priority = 0)`: heavy one-time work in ≤ 2 ms slices per frame (6 ms behind the
    fade); `fn` returns `false` to be called again (sliced loop). `cancel(owner)` on dispose, `flush(owner)` if needed now.
  - `warmMaterials(ctx, [{ material, instanced?: true | 'color', skinned?, points?, line?, shadow?, geometry? }])`
    (src/core/warm.ts): every material that appears LATER (fx templates, pools, projectiles) compiles behind the
    loading bar (after boot: in the background at once). Pass `geometry` when the runtime one has unusual attributes
    (no normals, RGBA colours, uv1, morphs): attributes are part of the program key. Never dispose a warm-up material
    while its program is unused elsewhere (three deletes the program → it compiles again mid-game). Opt-in hidden
    meshes (`userData.warmup`) are drawn in the boot warm frames on GPUs too, so their shadow-depth programs compile.
  - `prewarm(ctx, object)`: compileAsync with the main scene's lights and REAL render target (bloom renders into its
    own target: other programs than the screen). Predictive: `ctx.events.emit('perf.prewarm', { key })` when a big
    effect becomes possible; owners `onPrewarm(ctx, key, () => template)`. Core emits `weapon:<id>` (weapon picked),
    `spawned:<id>` (spawn command), `became:<id>` (Become). Core spawn / become already keep a
    never-compiled model on a hidden layer until its programs are ready.
  - Event handlers are timed under the system / feature that subscribed them (perf owner); `perf hitches` names the
    culprit of every frame > 33 ms (shader / gc / physics / upload / render / browser / the owner).

## Conventions
- Units: meters, seconds, kilograms, newtons, radians. Y is up. City spans [-400, 400] on X and Z (absolute); the
  ocean is south (+Z) and west (-X); endless land north (-Z) and east (+X).
- Yaw: rotation about +Y; yaw 0 faces +Z; forward = (sin yaw, 0, cos yaw); right = (-cos yaw, 0, sin yaw).
- Cars face +Z in local space; their LEFT side is +X. Wheel order everywhere: FL, FR, RL, RR (FL at +X, +Z).
- Rapier raycast vehicle: `indexUpAxis = 1`, `setIndexForwardAxis = 2` (sic — that's the setter's name in 0.21),
  wheel direction (0,-1,0), axle (-1,0,0). Positive steering angle turns toward +X (left) → steer right = negative angle.
- Collision groups: `groups(member, filter)` with bits `G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS`.
  Tag every collider: `physics.tag(collider, { kind, material, id? })` so impacts get the right sound/fx.
- Rapier 0.21 handles are bit-cast f64s (5e-324, 1e-323…): keep them in plain numbers / `Float64Array`, NEVER an
  Int* / Uint* / Float32 typed array (every handle becomes 0; `scripts/health.mjs` FAILs it). Core makes lookups exact
  (`world.getRigidBody / getCollider / bodies.get / colliders.get`): a stale handle (object removed, slot reused),
  -1, NaN or undefined returns null, so always null-check a lookup of a handle you kept across frames.
- Deterministic generation: `Rng.from(CONFIG.game.seed, …)`; per-chunk randomness `Rng.from(seed, chunkIndex, salt)`.
  Never use `Math.random()` for anything that affects city layout or placement (fine for particles/audio jitter).
- Three.js r187, WebGL2 only. Imports from `three/examples/jsm/...` are allowed (e.g. `BufferGeometryUtils.mergeGeometries`,
  `EffectComposer`, `RoomEnvironment`). **No new npm dependencies.** No external asset downloads at runtime; everything
  is generated in code (CC0/MIT sources only if listed in CREDITS.md — ask the lead first).

## Performance rules (mobile is the target — see SPEC §4)
- Budgets on mobile: < 150 draw calls, < 300k visible triangles, 1 shadow-casting light (the sun), DPR ≤ 1.5.
- Instancing (`InstancedMesh`) or merged geometry for anything repeated (buildings, props, palms, parked cars, NPCs).
  Share materials and geometries. Merge static per-chunk geometry. Frustum/distance cull; LOD where it matters.
- **Never add/remove lights at runtime** (it recompiles every shader → hitches). Pre-create pooled lights at init and toggle
  `intensity`/`visible`. Avoid changing material `defines`/features at runtime for the same reason.
- No per-frame allocations in hot paths (reuse `THREE.Vector3` temps). Pool particles, NPCs, debris.
  `Math.hypot` ALLOCATES on every call in V8 (~40 B, ~19× slower than sqrt): use `len2` / `len3` from `core/math`.
  Rapier getters take a target: `body.translation(tmp)`, `linvel(tmp)`, `rotation(tmpQ)` (no target = a new object).
  three's `addUpdateRange` pushes a new object per call and its `clearUpdateRanges` frees the array: use
  `setUpdateRange(attr, count, start?)` / `addUpdateRange(attr, start, count)` from `core/nogc` (pooled); `fix(v, d)`
  (core/math) instead of `+v.toFixed(d)`. `node scripts/perf/nogc.mjs [--list --mine --manual]` lists the sites per
  lane; land.mjs rewrites the hypot / range ones in the landing lane's own files (files change on disk: re-read).
- Dispose geometries/materials/textures you create when removing them (`disposeObject` in core/Engine; careful with shared
  materials). Explode→Reset 50× must not grow memory.
- Respect `ctx.quality.current` (shadows, bloom, npcCount, viewDistance, chunkRadius, propDensity, particleScale, clouds,
  waterDetail) and listen to `qualityChanged`.
- Cast shadows only from things that matter (car, buildings near the player, big props). Cheap materials far away.

## Look (SPEC §5): sun-drenched pastel coastal art-deco
- Warm sun (#fff1dc), cool lavender-blue shade (shadows never black: hemisphere ground ~#8a86b0, sky ~#bfe0ff),
  soft distance haze (fog ~#cfe6f0), big cumulus clouds, ACES tone mapping, glossy cars and water.
- Palette ideas: coral #ff7a6b, peach #ffb38a, sand #f3dcb2, mint #9ee0c8, aqua #5cc8d6, lilac #b8a6e8, butter #ffe39a,
  cream #fff4e0, sky #8fd0ec, sea #2aa3c4, deep sea #146c94, palm green #4f9a5a, asphalt #4a4d57, sidewalk #d9d2c5.

## Ownership and workflow (part 4: 8 terminals)
Part 4 runs **8 terminals in parallel** (`docs/LANES.md`). Ownership by terminal is in `docs/SPEC-PART4.md` §3 and
REPLACES the old per-module table. Rules in short (full version: `scripts/lanes/lane-system.md`):
- Edit what your terminal owns plus your own `src/features/<name>/`. Small marked hooks in other terminals' files only
  when unavoidable (`// <Tn> hook (<ID>): why`, under ~30 lines). Never rewrite or reformat others' code.
- Shared files are add-only: `src/config.ts` (your section; prefer per-feature config), `src/game/contracts.ts`,
  `src/core/events.ts` (prefer module augmentation), `src/world/types.ts`, `src/plane/types.ts`.
- Git: work and commit in your worktree on `lane/<Tn>`; land ONLY with `node scripts/lanes/land.mjs` (it squashes,
  rebases, typechecks (the only gate), bumps the endpoint, fast-forwards main and pushes it to the GitHub branch `part4`, never to the live app). Never edit the main checkout, never
  push, never force-push, never rewrite main's history. Never edit "Endpoint version" or the Changelog by hand: write
  `public/endpoint/features/<ID>.md` and pass `--changelog` to land.mjs.
- In your worktree the WHOLE project must typecheck clean (nobody else edits your worktree).
- One 15 GB laptop shared by 8 sessions: no subagents, no parallel smoke runs, dev server only on port 600N for
  terminal TN, never port 5999.
