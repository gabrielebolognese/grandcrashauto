# T2 · God tools, creative & camera: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **F08 slow-mo** (`src/features/slowmo/`, Z00 feature 'slowmo', slot postCamera, `ctx.features.slowmo: SlowMoApi`):
  `index.ts` (registerFeature + Codex F08, god items tab 'time', commands `bullettime` / `autoslowmo`, agent state
  `slowmo`, bookmark part), `config.ts` (`SLOWMO` = CONFIG.features.slowmo), `SlowMo.ts` (off/crawl/frozen, real-time
  ramps, holds 'slowmo' / 'slowmo.auto' / 'slowmo.hitstop' via `game.holdTimeScale`, auto dips, impact freeze-frames,
  action `slowmo.toggle` K + pad SLOWMO, Alt+wheel), `Ghosts.ts` (≤ 12 fastest awake Rapier bodies × 3 streaks, one
  instanced draw, sampled on game time), `Grade.ts` (full-screen quad: cool tint + vignette + entry/exit ripple; blend
  dst×rgb + rgb×a), `Chip.ts` + `slowmo.css` (⏱ HUD chip + long-press speed sheet), `Sound.ts` (fallback whoosh /
  heartbeat / snap through the game's AudioContext + sfx bus). Endpoint fragment `public/endpoint/features/F08.md`,
  scenario `scripts/scenarios/f08.mjs` (acceptance 1, 2, 4 passed before the build-don't-test rule).
- **F08-b pad + haptics** (landed with F08-b): pad SLOWMO tap = toggle on the release, hold `longPressMs` = the ⏱ sheet in
  pad mode (`Chip.openSheet(true)`: modal via `game.blockInput('slowmo.sheet')`, d-pad ↑/↓ / ←/→ / left stick scrub the
  speed live with auto-repeat, A keep, B `SlowMo.restore()` snapshot, SLOWMO again keeps, K closes + toggles; closes
  itself on pad unplug / state change / replay). `CONFIG.features.slowmo.padDpadSpeed` (now true) gates it.
  `slowmo.toggle` is `ui: true` (K works while input is blocked: missile views, god menu, Codex, the sheet). Haptics
  (`haptics` + Vibration setting): phone buzz via the `vibrate` event, pad dual-rumble (sag in / hard-stop freeze /
  snap out) + lub-dub heartbeat from `SlowMoSound.onBeat`, only when bullet time was switched from the pad. Raw pad
  helpers in `slowmo/pad.ts`.
- Camera (mine): `CameraRig` listens to `slowmo` (lens −5° crawl / −8° freeze, kick + thump on exit, FOV offset in
  `writeCamera`). `OrbitCam`: an explicit orbit turntables whenever `engine.timeScale < 0.35`.
- **Car death cinematic gate** (ASK from T7): `CameraRig.onExplosion` starts the cinematic only for the first
  `explosion` event seen while `ctx.vehicle.state.exploded` (the vehicle sets it right before emitting), once per
  death (`deathCine` latch, cleared in `update()` when the car is whole; latched even on foot / in a plane), and only
  in car mode. Other blasts: shake + **near-miss shove** (`blastPush`: world-space critically damped spring, exact
  step, real time, cleared on snap/showcase; `CONFIG.camera.blastPush*`).
- **F03 director camera** (on by default). Camera side `src/camera/director/`: `Shots.ts` (ShotScene + 7 shots:
  anticipation / track / orbit / flyby / wide / top / witness, real time, `sight()` = castSolid + far terrain profile,
  per-frame `sc.budget` of 4 checks; reusable by F12), `Director.ts` (16-slot candidate ring, score = mag × proximity ×
  novelty, polls car jumps (`airborne3.predicted`) + plane homing (agent `ap.target` duck-typed / `planes.ramTarget`),
  phases idle → pre (anticipation/track until the impact) → hold (impactHold) → post (orbit/wide/witness/top) → home;
  'director' time hold 0.25 → eased out; lens hits via `intersectionsWithShape` at 10 Hz; declares `bigMoment`,
  `directorShot`, `director.lensHit` and `ctx.director?`). **Rig override**: `ICameraRig.setOverride(o, blendOut?)` +
  `lateUpdate()` (contracts `CameraOverride`): composed AFTER everything drove the camera (rig, walker, missiles,
  heroes) by reading `engine.camera` back as "home"; shake + aspect FOV + bullet-time lens applied to the override;
  C (`cycleMode`), the rig's own drags and UI `orbitDrag` call `touchCancel()`; fades home from the last written frame.
  Feature `src/features/director/` (slot postCamera, order 100: it calls `rig.lateUpdate()` every frame): O / pad
  DIRECTOR cycle off → on → auto, 🎬 chip + sheet (`Chip.ts`), DOM overlays (`Overlay.ts`: letterbox + HUD fade,
  shot slate, witness 9:16 phone frame, lens crack + dirt), save `director` {mode, lastOn, freq, slowmo}, commands
  `director …` + `cam` override (alias camera, old syntax kept, `cam director`), god items World → Camera, Codex F03.
  Extras: take slate + clapper / cut whip / impact drop (`Sound.ts`, off when F11's `cinesound` exists), impact
  freeze-frame via `features.slowmo.hitStop(impactFreeze)` for scores ≥ 1.4, vertigo dolly-zoom on the anticipation
  lens during the hold, proximity range × magnitude (meteors 2 km away still qualify), `weaponFired` = cut back to
  you (after 0.6 s of a shot) + no take-over within `fireGuard` 0.4 s of a shot fired, foot: right stick / pad CAM / Y
  / keyboard C cancel. Shot-down sky planes score × 0.7 (user: your camera stays yours).

- **U02 slice A, biome map + teleport anywhere** (ASK from T3, landed v79–v80). Tiles (`src/ui/map/tileGen.ts`, worker):
  land = detail palette (W03 `shadeAt`, per-biome) mixed with the biome `farColor` mix (from the sampler's
  `info.ba/bb/bt/bc/bu`, else `sampleBiome` with 16-sample uniform blocks via `biomeFieldForRect`); strong tint at
  every zoom only for weird-ring biomes still on `temperateShade` (stub look), else by zoom level; signatures by key
  / W03 `groundStyle` (neon grid, voxel, candy, salt, crystal sparkles, lava veins); ring borders = `ringAt` changes
  between samples, 2 px dashed in `RING_COLORS`. Levels 0–11 (`MAP_MAX_LEVEL`), `mapMinPpm` 0.002, cache 320; the
  workers get `CONFIG.terrain.rings` at init. Renderer: ring name pills (`radiusAlong`, cached per 0.5°), pins
  coloured by category/ring, teardrop pin. Nav: registry places merged as entries (`refreshPlaces()` on map open,
  `-rwy` folded), `entries()` = pois + places + pin, `entry(id)`, `setPin`, `describePoint`, `surprise(ring?)`,
  **no gates** (`canTeleport` only refuses title/garage/boot), `teleport(id, agl?)` / `teleportAbs(target)` = any
  mode via `control.place` behind `ui.fade` (car + altitude → becomes `plane.viper` "fly in"; planes ≥ 150 m at
  cruise; characters drop; the vehicle's terrain-ready freeze holds a car on far ground). MapScreen: altitude chips
  (V / pad d-pad ←→), grouped list (pin, nearby, airports, seas & sites, biomes by ring, more), right-click /
  long-press (touch only) / P / pad A on empty = pin, 🌍 (Home) world view, 🎲 surprise. Feature
  `src/features/map/` (Codex U02, command `map …`, agent state `map`), fragment `public/endpoint/features/U02.md`.

- **U02 slice B, map actions** (ASK from T5, replaces T5's S02-b take-off pill + T7's P02 button in the sky card).
  Registry `src/ui/map/actions.ts`: `registerMapAction({ id, label (string | (t, ctx) => string | null = hidden),
  icon, targets, feature, when?, run(t, ctx), primary?, order?, keepOpen?, toast 'errors'|'all'|'none', tone,
  inCard?, aliases?, doc? })`, `mapActions.get / all / forTarget`, `runMapAction` (dismisses the map BEFORE run unless
  keepOpen, toasts by policy). `MapTarget` ABSOLUTE {kind ground|place|plane|ship|vehicle|line, id, ax, az, name, agl,
  cat, ref}; the pin card = 'ground', registry places / POIs = 'place', sky traffic = 'plane' (id = String(planeId)).
  `src/ui/map/ActionRow.ts`: one row per card (place card row under the card, sky card body), rebuilds only when the
  visible set / labels change (signature), place card re-checked ≤ 4 Hz, sky card 5 Hz; focus = first `primary`, key
  badge F (RB after a pad press), phones max 4 (place) / 6 (sky) + "More". Built-ins `src/features/map/builtins.ts`:
  teleport(.ground/.500/.3k/.10k) + directions (inCard false: the card has its own buttons), airport.takeoff (label =
  `ctx.airports.takeOffLabel`, primary), meteor.here, nuke.here, sky.shoot (keepOpen → `MapScreen.startShootPick`,
  closed map → nearest ready turret), sky.shootdown (primary), sky.ram / sky.watch (flying), sky.meteor, sky.nuke.
  Keys in the map: F = focused action; pad D-pad ↑/↓ focus (not while View held: chords), RB run, A on a plane under
  the centre = its card (A again = run). Commands `map act <word> <target>` (word = id / alias / id segment: 'nuke'
  → nuke.here or sky.nuke by target), `map actions [target]`, `map plane [nearest|id|type]` (Codex TRY IT).
- **U02 slice C, the live god map** (landed after v122). The map no longer pauses: `MapScreen.open()` holds
  `game.holdTimeScale('map', timeScale())` (CONFIG.nav.mapTimeScale 0.1; ⏸ chip / K / pad LB = freeze, saved in
  `ctx.save.feature('map')` with the layer switches; `map time` = session override) + `blockInput('map')`; `close()`
  releases both (Nav.openMap no longer calls pause; opened from the pause menu it stays paused). `src/ui/map/live.ts`:
  `registerMapMarkers({ id, kind: 'ship'|'vehicle', feature, list(ctx) })` (SH01 plugs ships in; hull glyphs + wake,
  'ship' targets on the live card) + `mapEvents` (64-entry ring buffer, ABSOLUTE, real time, merges duplicate blasts
  within 0.35 s / 12 m; persistent marks by `key` = countdowns / fires; a full buffer evicts the oldest of the least
  important kind, glows last; collapse rings ≤ 3/s) + `mapHooks.cut`. The map feature
  (`src/features/map/index.ts`, `ctx.features.map: MapApi`) feeds the log from explosion / planeExplosion /
  engineExplode / blast / meteorIncoming (countdown marks, 4 Hz from `meteors.status()`) / meteorImpact / lightning
  (≥ 1.2 s apart) / chaosEvent / chaos.combo / skytraffic.down / damage.destroyed (size ≥ 14), and owns the ring →
  director cut (`ctx.director.cut(at, {radius, seconds})`, new on DirectorApi; `Director.force` got a radius; deferred
  to the feature's update() because `blocked()` reads `input.enabled`; > `mapCutRange` 5 km = teleport in a jet 400 m
  up facing it, then the cut). Renderer (`MapRenderer`): `layers` (places / wonders / roads / air / sea / chaos, keys
  1–6, chips on the left), clustered air layer (screen grid, pooled typed arrays, crowded cells = ✈N bubbles, tap =
  zoom; > `mapGlyphMax` singles = batched dots + heading ticks; selected plane drawn on top with `skyTraffic.route()`),
  `drawMarkers`, `drawEvents` (expanding rings by kind, glow sprites cached per colour, scars for `mapEventKeep` s),
  `drawLine`, `drawReticle`. MapScreen: one live card for plane / marker / line (`setLive`), search (`search.ts`: places,
  biomes, flights by flightNo / dest, ships), line gesture (right-drag; touch long-press then drag), pick modes
  (`pick.ts` types + RDP `simplifyLine`; `startPick(kind, kinds, cb, opts, opened)`, banner + crosshair, Esc / B /
  Cancel → cb(null), the map closes BEFORE the callback unless keepOpen), pad B = back step by step, View+↑ closes.
  Line actions in builtins (`line.meteors` Meteor rain, `line.strafe` Strafe run via `teleportAbs({ jet: true })`),
  meteor.here / nuke.here / teleport also take 'ship'. Commands: `map time|layers|layer|search|find|line|ship|events|
  cut|pick`, `map act <a> line x z …` / `ship <id>`. CSS: toasts raised over the open map, SHOOT DOWN marks + weapon
  wheel hidden under it.
- **U02 slice D, the task proper** (v487; A–C had landed through asks). Audit vs the spec: everything else was there
  (500 km+ zoom, biome tiles, no gates, registry, live air/sea/chaos, pick modes, search, 10 % time, pad / keys, Codex
  TRY IT `map plane nearest`, `map center … ppm`, phone 5 Hz / 150 dots; roads at coarse zoom = routed corridors baked
  into tiles up to level 9, not R01 macro edges: kept, T3 tuned it). Added the missing built-ins in
  `features/map/builtins.ts`: `become.here` (🎭 Be <newest G03 recent ≠ current, else jumbo> here: `nav.teleportAbs({
  as })` → new `TeleportTarget.as` → G02 `as`), `spawn.here` (↻ G04 `spawn.last` at the spot; > 1.5 km = `teleport.arm({
  beforeReveal })` + teleportAbs + disarm, the spawn happens behind the cover), `bookmark.here` (🔖 new
  `BookmarksApi.savePlace` = one `teleport at X Z alt A as <current>` line). `BecomeApi.recent` getter added. Map
  draw: `drawGraphHighways` no longer allocates per edge, `pollPad` reuses its result.
- **U02 × O02 island layer** (ASK from T3). `src/ui/map/islands.ts`: module cache of T3's pure `islandsInRect` in 32 km
  blocks (session memo, cleared on seed change), `islandPoi(I)` = cached NavPoi `island.<key>` (same id as O02's places; arrival
  = biggest islet / volcano flank at 0.55 R / centre), `forEachSeenIsland` (search). `MapRenderer.drawIslands` (Wonders layer,
  from `CONFIG.nav.mapIslePpm` 0.003, ≤ 2 new blocks per render + `islesPending` → MapScreen keeps redrawing; dots → icon
  badges ≥ 0.012 → names ≥ 0.007 → type + size ≥ 0.02; skips ids Nav already has = O02's 12 nearest pins; flat worlds off).
  A tapped / searched island → `Nav.adoptPlace(p)` (kept until the next refreshPlaces unless destination), `resolve()` in
  features/map re-adopts `island.<key>` ids. Command `map island [nearest|type|name] [ppm]`, agent state `map.islands`.
- **G01 god menu** (landed v99 + v105; `src/features/god/`, feature 'god', slot postCamera, `ctx.features.god:
  GodApi` {isOpen, tab, open(tab), close(), surprise(seed)}): `index.ts` (registerFeature ids ['G01']: add G02/G03/
  G04/G11/G14 to `ids` when they land, Z11 health checks every id; Codex G01, commands `god [open <tab> | close |
  search <text> | freeze on|off | stay on|off]` + `surprise [seed]`, agent state `god`, World → "God menu" items),
  `config.ts` (`GOD` = CONFIG.features.god), `model.ts` (TABS, Card {key `tab:id`, kind go/toggle/slider/choice/
  codex/surprise, command(), run(), at = ABSOLUTE place for the compass}, OPTIONS chips, GodSave {recent, fav, opts,
  stayOpen, freeze, lastTab, rolls}), `GodMenu.ts` (controller: action `god.menu` Tab / pad GOD / ☰ HUD slot `god`,
  `ui: true`; open = `blockInput('god')` + 'god' time hold ramped to 0.15 in real time, close ramps back in 0.2 s;
  window capture keydown while open; its own raw pad polling; card cache rebuilt per open or registry.version),
  `GodView.ts` (DOM `.feat-god[data-feature=god]`, only the active tab or the search results in the DOM, rows
  `content-visibility: auto`, geometric focus nav, detail strip = option chips + compass + the gca command + GO,
  Codex pages, phone sheet with two-row swipe tiles + bottom bar, `launch()` fly-out `.feat-god-fly`), `god.css`,
  `surprise.ts` (seeded scene ground / air / rain → `become …; teleport at X Z [agl A] heading H [speed S]; wait 2;
  spawn … xN ahead D|sky[; wait 1; spawn meteor.… ahead D]`), `tabs/*` (teleport = `nav.entries()` → `map go <id|X Z>
  [ground|500|3000|10000]`, become → `become <id> [agl N]`, spawn → `spawn <id> [xN] [ahead 150|sky]`, items =
  registerGodItem, codex → page + `try <id>`). Hooks: Game.handleTriggers drops core triggers while `inputBlocks` is
  non-empty (`// T2 hook (G01)`; also fixes pad Y / D-pad / RB firing behind my F08 pad sheet), PauseMenu "God menu"
  button runs `god open`.
- **G01 × F06 Chaos tab** (ASK from T4): `model.ts` `SECTION_RANK` (per-tab section order: chaos 'Chaos
  director' 1, 'Trigger now' 2; world 'Physics' 1, 'God menu' 90; others 10 by name), `Card.rank` (order inside a
  group before the name, default 50) + `Card.dim` (faded). `tabs/chaos.ts`: `decorateChaosCard` (director controls in
  a fixed order; `chaos.event.<id>` cards get rank/badge/colour = the event's `minLevel` via `chaosRegistry`, dim when
  `needs(ctx)` is false), `chaosLive` (banner: level, next event, running, rate; `GodHost.tabLive`), `chaosBadge` (tab
  pill, `GodHost.tabBadge`). Interim "How often" slider `god.chaosRate` (index.ts) writes `ctx.features.chaos.rateScale`
  (0–3), session only like `chaos rate N`. Hook: F06's Codex pad line (`// T2 hook (G01)`: A selects in the menu).

- **G03 Become anything** (complete: v154/v158 leave-behind, v208+ the rest). Feature `src/features/become/` (name
  'become', `ids: ['G03']`, slot postVehicle, `ctx.features.become: BecomeApi` {become(q, opts), current, quick(open?,
  phone?), quickOpen, ghosts, watch, watchSoon, drop, leaveBehind}; config `CONFIG.features.become`).
  - `Swap.ts` (Swapper): THE swap path (command `become` override registered in create(), god Become cards → the
    command, quick list): `resolvePlayable` (exact → kind aliases jet.x → plane.x, car.x → fleet.x… → last id segment →
    name → Z00 findPlayable) → same id + no chip + not crashed = no-op toast → hand-off + camera pose captured →
    `rules.ts applyRules(h, def, chip)` (pure: air = lift to max(agl, minAglOf: planes 300 / jets 200 / helis 30, ≥
    def.minAgl) at clamp(|v|, cruise, 1.8 × cruise); hero / flying Characters hover v × 0.3; ground targets > fallAgl
    30 m = keep pos + vel ('fall' / foot 'skydive'); chip = agl ('drop')) → passes `{agl, speed}` to
    `ControlManager.becomeNow` (duck-typed, like coreCommands) → cars that should be airborne are lifted back after
    their reset (`liftCar`, like G02) → SwapFx + `cameraRig.swapEase` → recents → `become.swapped` event → car WATCH IT.
    keep / drop = session overrides of BECOME.leaveBehind / minSpeed / minAgl around the call (T7's plane gate reads them).
  - Car leave-behind (`cars.ts leaveCarTwin`): ONLY car-mode → car-mode swaps at speed / > 50 m (they would teleport
    the one ctx.vehicle): a V01 fleet twin (driven def, or the garage model's look-alike TWIN_DEFS, your paint, the
    driven scale read duck-typed from PlayerVehicle.gen) with the chassis rotation / linvel / angvel, `ai: 'none'`,
    placed halfOld + halfNew + carGap back along the velocity; parked (`setAi('parked')`, sleeps) after 2 s still.
    Not for truck rigs (the trailer hangs on ctx.vehicle). Car → anything else: the real car stays in the world and
    keeps its momentum (PlayerVehicle's out-of-world reset is car-mode only). Twins are placed with V01's
    `FleetVehicle.teleport` (duck-typed: no interpolation streak), then the angvel.
  - **Wreck stays** (T6's `FleetSpawnOpts.wreck`, v244): ANY car-mode Become while `ctx.vehicle.state.exploded`
    (car → car, or later foot / plane → car while the old wreck still lies there): `cars.ts leaveWreck` = V01 silent
    burnt-out twin at the chassis' EXACT pose / linvel / angvel (adopted to G04 as `fleet.wreck`), then
    `Swapper.besideWreck`: the fresh car is moved off it when it would arrive within reach: low (rule not airborne, or
    the wreck ≤ fallAgl over the surface under it, `heightOver` = a ray, decks count) → `spotBeside` (candidates a lane
    right / left / diagonal / ahead / behind / two lanes; ray onto a 'ground'|'road' surface within ±1.2 m of the wreck's
    + Rapier box query vs WORLD|PROP|PARKED|NPC ignoring ground/road/water tags) → `ctx.control.place` (grounded false +
    the ray's y: decks; trucks bring their trailer), else `world.findRespawn` (+ a car length on); a high fall = a car
    width aside in the air (liftCar). `burnOn`: a trail fire on a scene proxy following the twin, k² fade over
    wreckBurnS 12 s (out on repair: duck-typed `dead === false`), max 2. Config `wreckStays / wreckGap / wreckSmoulder /
    wreckBurnS`; `drop` = old behaviour; agent state `wrecks`. WATCH IT for twins now needs `heightOver ≥ 6` (h.agl is
    to the LOWEST ground: bridges).
  - `car.coupe|muscle|hatch|suv` (cars.ts): stock build + your garage paint via applyBuild + reset (spawn when the
    vehicle is a fleet car). Z00's `control.active` stays the core 'car' for them: `Swapper.carModel` tracks it
    (`currentId()`), `become car` re-applies the garage build itself (Z00 only re-places "the same" car).
  - `SwapFx.ts`: fx.flash + 2 pooled additive fresnel shells (warmed at init, real time) + whoomp/chime (audio
    internals like F08). `CameraRig.swapEase(from, s, punchDeg, punchS)` (contract `ICameraRig.swapEase?`): own
    easeT/easePose branch in lateUpdate (snap() does NOT cancel it; a live override does) + sin² FOV punch guarded
    against re-punching an FOV nobody rewrote (`punchWrote/punchBase`).
  - `QuickList.ts` + `quick.css` (`.feat-become-quick[data-feature=become]`, z 15): action `become.quick` (Y, pad
    BECOME = View+Y, `ui: true`), phone = god button `onLongPress` in GodMenu.ts; tiles = own ★ combos (save
    `become` {recent, fav} as {id, agl}) → god save `fav` `become:<id>` (RAW read of save.data.features.god: never
    call save.feature('god', partial) — it would mark 'god' merged and the god menu's own defaults would not merge) →
    recents (not the current one at 'here') → STARTERS → one per group; chips (chip touched this open wins over a
    combo's own height); 'become.quick' time hold 0.2 ramped, released at once on a pick; window capture keys; raw
    pad poll (A / B / X ★ / LB RB LT RT height / D-pad); emits `perf.prewarm became:<id>` per tile on open.
  - Commands: `become … [agl M|3km] [speed V kmh] [keep|drop]`, `become back|quick|pin|unpin|recent`, `playables
    [group]`, `ghost … | ghost car`. Agent state `become` {current, swaps, lastRule, lastFrom, quickOpen, twins, …}.
    Game.ts hook (requestReset): a playable without reset() → `control.become('car')`.
  - Plane leave-behind (slice 1): **the plane system (T7) decides and does the hand-over** (`PlaneSystem.canLeaveBehind` /
    `leaveInSky`: gate = `features.become.leaveBehind` + our minSpeed / minAgl, intact + airborne; the REAL airframe →
    `skyTraffic.adopt` pilotless, moved aside by swapGap / swapDrop on plane → plane swaps; emits `'planes.leftBehind'`).
    `LeaveBehind.ts` flies it with the ghost controller `drift()` (dive + spiral shaped by `assess()` asym / hurt), max
    3, ghostLife 150 s, impact prediction → map mark `become.ghost.<id>` + WATCH IT offers.
- F03 additions: `Director.follow(DirectorFollow)` (subject Object3D + predict(out) → game s + alive() + velocity?):
  forced 'pre' sequence of flyby passes, cut to the anticipation lens when eta ≤ antLead, impact via alive() false or an
  event near the predicted point, then wide / orbit; `DirectorFeature.offer(o | null, id?)` = context HUD button
  'director.offer' (priority 30, action = director.toggle, so O / pad DIRECTOR run the offer while it is up instead of
  cycling the mode).

- **F03 × W04 falling giants** (ASK from T3): `src/camera/director/GiantFalls.ts` tracks up to 4 falls from `giantFall`
  (base LOCAL, dir, height; tip = D03's topple subject, adopted from D03's `director.request({kind:'collapse', subject,
  predictedAt})` captured in `Director.request()` in the same frame (`lastReq`), else W04's rod θ'' = (3g/2L) sin θ from
  `CONFIG.terrain.giants.fall`), landing = `giantImpact` along the trunk (`match()`), state poll 3 Hz via
  `terrain.giants.get(id)` only as a late fallback. Director: `pollGiants()` every frame (giants preempt any non-forced,
  non-giant take, bypass the cooldown), `startGiant(f, 'intro' | 'landing' | 'impact', forced)`; intro = timber ⇄ worm
  (Shots.ts `TimberShot` low/high alternating, `WormShot`), hand-back after `giantIntro` 9.5 s when the landing is >
  `giantBack` 9 s away (stage 'away' + 👁 WATCH IT LAND offer through `DirectorView.offer`), auto-return `giantLand` 4.5 s
  before it with `CrownShot`, impact hold `giantHold` 2 s, post = `TrunkShot` crane-up. `ShotScene.gBase/gDir/gTip/gH`.
  Camera touch / fire = `declined` (no auto-return, the offer stays). D03's 'collapse' candidate / bigMoment for a
  tracked giant are swallowed. Command `director giant [id]` (+ `director watch giant …` when one falls, `director shot`
  with no kind), json `giant`. Shatters = intake 'giant.hit' (SHATTERED).
- **G02 teleport anywhere** (landed v171+; feature `src/features/teleport/`, name 'teleport', ids ['G02'], slot postCamera
  order 50, `ctx.features.teleport: TeleportApi` {busy, phase, go(dest, opts), teleportTo({placeId | ax/az}, opts):
  Promise, resolve(q)}). `Teleporter.ts`: one flow for every entry point: go() closes map / god menu, blocks input
  ('teleport'), shows the `WarpCover` (DOM hyperspace tunnel + bar, z 21 over the fader; caption = film lower third
  after the reveal) → after coverInMs, `anchor()`: become foot / jet if asked, **manual `origin.shift`** when the
  target is > 1 km from the local origin, `fx.clearAll`, park the player AT the target (planes: already in their air
  pose; ☄: 400 m aside, out of F04's near-miss launch + F01's ≤ 250 m blast wave) so streaming follows → `ready()`
  (terrain.isReady 160 m, cars: a road found via world.findRespawn in the city / highways.findRespawn 600 m outside,
  or Z09's prepare() promise when `ctx.streaming` exists, duck-typed) between minHoldS 0.55 and maxWaitS 3 →
  `arrive()`: planes level at cruise, 2 km back facing the place when alt > 0 and no explicit heading (agl over the
  ground under the plane); vehicles on the road pose at 60 km/h + `stepHold` tops the speed up for holdS 1.1 s
  unless the driver touches a pedal; vehicles at altitude = `liftCar` (the vehicle's reset snaps to the ground, so
  chassis setTranslation/setLinvel after place); chars stand / skydive. `reveal()` emits `teleport.arrived
  {position LOCAL, id, ax, az, alt, kind, ms}` (Z09 planned the same key with {position}: I added position so it can
  reuse it). ☄ `startRide()`: F04 `meteors.drop({size big, from = behind travel, angle 50, eta 5, breakup false,
  source 'teleport'})` + `MeteorRide` (CameraOverride 'teleport.meteor': critically damped spring ω 30 behind the
  rock's sim position, brakes at eta < 0.22 s, rises over the crater for meteorAfter 1.8 s real, blend home 0.9 s);
  `meteorImpact` (our id) → D01 apply 40 m / 18 + slowMo(0.3, 1.2); 0.25 s later the player is placed in the crater
  (+ repairTyres). No F04 → arrive normally + our own fx.blast huge 40 m. `places.ts`: provider mirrors nav POIs into
  the registry (`city.* tower.* site.* road.*`, feature 'nav': Nav.refreshPlaces skips them), `resolvePlace` (exact
  id → `wonder.<kind|key|name>` via S01's resolve → old map ids via the mirrors → nav entries → id tails → names →
  biome keys), `biomeDest`, `randomDest`, `parseCoords`, `distanceLabel`. `commands.ts`: `teleport` (aliases goto,
  tp; override of core's; registered in create() because core's commands are installed before features) and
  `places [category]`. Nav.teleport / teleportAbs delegate to it (explicit heading = no 2 km run-up: map cuts,
  strafe runs and surprise compute their own approach). God tab (`god/tabs/teleport.ts`): registry places by
  category (biomes by ring), Anywhere group (map pin, Pick on map, Random place), `coordCard` for "12000 -40000"
  searches (GodMenu.searchAll puts it first); chips `tpAlt` (+ ☄ meteor) and `tpAs` (me / on foot) both in the
  detail strip and in a sticky `.gm-tools` toolbar on top of the tab (`TOOLBAR_TABS`); `GodView.syncChips()` /
  `refreshCmd()`; pad LT/RT = `GodMenu.cycleOpt('tpAlt')`; hover 300 ms = `GodHost.prefetch` (Z09 duck-typed).

- **G02-b** (v181 + this land): ☄ arrival waits ≥ F01 `glassRange` + 30 m aside (the huge blast queues its pressure
  wave by the car's distance AT THE FLASH: at 220 m it hit you in the crater → dent + burst tyre); no-F04 fallback =
  blast first (you still aside), then you stand at its centre; `Teleporter.protect()` calls `ctx.vehicle.invincible?.(2)`
  (contract declared in contracts.ts, ASKED T6) else a local shield re-inflates flat tyres for 2 s. **Z09 contract**:
  `IStreaming` + `GameContext.streaming?` declared in contracts.ts per the Z09 spec with a doc block of how G02 calls it
  (once per teleport, after OUR origin re-centre, G02 owns the cover, Z09's boom should listen to `teleport.arrived`
  and skip alt 'meteor'); Teleporter / GodMenu / MapScreen (place card shown 300 ms → prefetch) call it typed. New
  teleport options: `as <playable>` (become behind the cover), `exact` (no road search / run-up), `y Y` (deck height).
- **Z02-b (T1's teleport hooks, adopted + refined)**: Teleporter holds `ctx.ui.holdCover('teleport')` (6 ms ctx.tasks
  budget + perf '· behind the fade') from one frame BEFORE the anchor (perf counts an interval covered only when the
  cover was up at BOTH ends; the anchor waits one frame for it, `opaque` flag) through the reveal frame (released by the
  next uiUpdate; abort / dispose release at once). `ready()` also waits for `engine.calmFrames >= 3` (≤ maxWaitS), so
  arrivals take 0.6–3 s. The ☄ ride is on camera: no hold there. **T2 hook in `src/agent/Agent.ts` fixedUpdate**: the
  command queue holds while the warp is up (phase cover / stream): `teleport X; wait 2; …` counts from the arrival
  (every lane's TRY IT / endpoint scene relies on that). Separate gca.do calls: poll `features.teleport.busy`.
- **G14 slice A, bookmarks** (feature `src/features/bookmarks/`, name 'bookmarks', ids ['G14'], `ctx.features.bookmarks:
  BookmarksApi`): `codec.ts` (bm1 = deflate-raw via CompressionStream, async; bm0 = plain base64url JSON, sync; `codeOf`
  finds a code in a link), `Bookmarks.ts` (capture = core.time + core.weather (else `env.weather.kind`) + ONE line
  `teleport at X Z alt A|ground heading H speed V [y Y] as <id> exact quiet` + every other `registerBookmarkPart`
  (core.player skipped) + `bookmark edge`; save list `ctx.save.feature('bookmarks', {list})` entries {name, code, t, s
  (script), ax, az, alt, as, icon, edge?, got?}, max 50, bm0 first then bm1 swapped in async; loader = a job stepped in
  uiUpdate: line by line, unknown command words skipped (toast count), `wait` on game time, after a teleport line it
  waits for `teleport.busy` false (≤ 15 s), never recurses into `bookmark`; edge = `holdTimeScale('bookmark', 0.05)`
  + DOM ⏸ TAP TO UNLEASH (`bookmarks.css`, pointer-events none; window capture keydown / pointerdown + pad poll, armed
  after 0.3 s, max 30 s or `hold S`), unleash ramps back in 0.35 s; boot `#bm=` / `?bm=` loads once on the first
  'driving'), `index.ts` (command `bookmark` aliases bookmarks / bm: list / save [name] [edge] / load <ref> [hold S] /
  script / code / delete / unleash / edge; raw text for codes + names; Codex G14). God menu: `Card.extra` (detail
  strip buttons, `GodHost.runExtra`, pad X = first), `Card.goLabel`, `Card.keepOpen`; GodMenu card cache also keys on
  `extraVersion(tab)` (bookmarks.version); Teleport tab group "Bookmarks" (rank 3: 📌 Save this moment, ⏸ Save on the
  edge, then the list: Open moment / Copy link (phones: Share first) / Delete).
- **G14 task proper** (v560): `Bookmarks.places()` = every bookmark as a registry place (provider in bookmarks/index.ts,
  id `bm.<base36 hashString(name)>`, category 'custom', feature 'bookmarks', cached per `version`; flat-world ones
  skipped) → lilac 🔖 pins on the map (`MapRenderer.pinStroke` checks the `bm.` prefix), map action `bookmark.open`
  (primary, loads by code) and `bookmark.here` hidden on them; the god Teleport tab skips feature 'bookmarks' places
  (its Bookmarks group lists them). Capture adds `cam hood|orbit|cockpit|wing` after the place line (kept under the
  cap). Size cap drops `spawn …` lines first (chunks), then the last parts, with a toast.

- **G04 spawn anything** (feature `src/features/spawn/`, name 'spawn', ids ['G04'], slot postCamera, `ctx.features.spawn:
  SpawnApi` {spawnItem, command, again(at?, silent?), despawn, adopt, alive, cap, last, version, log, stats}; config
  `CONFIG.features.spawn`; save `spawn` {last}). `Spawner.ts`: `run(SpawnArgs)` = resolve → map pick (`features.map.
  pickPoint`, god menu closed first) → cap (`budget.spawnedCap`, oldest evicted by `makeRoom`) → body trim
  (`activeBodies` vs `maxActiveBodies − bodyMargin`, toast "Trimmed to N…") → `plan()` (target: front 25–60 m by
  footprint / crosshair = physics ray then terrain march / `at` ABSOLUTE; frame yaw; `layout.ts` offsets; ring + front
  without distance = around YOU; ONCOMING = 150 m out (air 900), line → wall, ring closes in; per-item `surfaceAt`
  = ground or a deck/roof just under the reference height; sky = 80–160 m + random spin + drop speed; plan items
  stored ABSOLUTE) → spawn ≤ 4 ms sync, rest via `ctx.tasks` (1.5 ms slices) → log (ring 200, pruned at 2 Hz) → pop /
  whistle (`sound.ts`), dust puffs, `Markers.ts` INCOMING rings under sky items. Moving fleet handles get
  `setAi('cruise', speed)` (duck-typed). `resolve.ts`: `parseSpawnArgs` (words; non-option words = the query, so names
  with spaces work) + `resolveSpawnable` (exact → KIND words car/truck/tanker/plane/crate/… → scored id segments:
  `truck.tanker` → trucks.ai.tanker). Built-ins `builtins/`: `Crates.ts` (2 InstancedMeshes wood/TNT, `noOriginShift`
  + own shift, Rapier boxes with CCD when falling/fast, contact-force events → break chance between crateBreakMin/Max,
  D01 prop/wood (TNT `explodes` → D01 chains), waits disabled until a collider exists below), `crateTexture.ts`
  (canvas), `DumbCars.ts` (car factory low LOD + chassis box + low-friction wheel block, BodyInterpolator, D01 dents /
  glass / wreck + fire, cruise for moving ones), `Ramps.ts` (2 convex hulls, G.WORLD 'road', striped vertex colours,
  D01 structure). Crowds = `npcs.addAmbientSpot` (index.ts). Commands `spawn` (override, registered in create),
  `spawnables`, `spawned`, `despawn`; bookmark part 'spawn' (≤ 32 `spawn <id> at X Z yaw D quiet`); G03 twins are
  `adopt`ed (count toward the cap). God tab (`god/tabs/spawn.ts`): chips spCount / spForm / spWhere / spMove (model.ts,
  TOOLBAR_TABS: phones = one swipe row, the bottom bar skips them), Spawned group (↻ Again, Clear), live banner +
  tab badge, pad LT/RT = count; GodMenu card cache keys on `spawn.version`.

- **G11 Codex** (feature `src/features/codex/`, name 'codex', ids ['G11'], slot postCamera, `ctx.features.codex:
  CodexApi`; config `CONFIG.features.codex`; save `codex` {seen, seeded, tours}). The pages render INSIDE the god menu's
  Codex tab (no second overlay): `god/tabs/codex.ts` = card builder (fixed category order, Basics first, Debug last;
  `Card.fresh` = NEW badge; ?debug adds a "Missing (debug)" group from `codex/missing.ts`) + `codexPage()` (header,
  pitch, 3-column controls table PC/Pad/Phone, `mine` highlighted, phones: mine first + stacked; live keys from
  `codex/keys.ts liveRows` = `input.bindings()` at render time; 🎥 Film it; TRY IT with the caption text). GodView:
  `gm-codex` class (list rows + wider page), `showDetail` of a codex card on desktop = the page preview (`renderCodex(c,
  false)`), `showPage` = page mode (Esc / B back to the list; keyboard / pad focus jumps to `.gx-try`), GodHost
  `leadCards` / `tryCodex` / `codexEnv`. GodMenu: `openCodex(id?)` (GodApi), `syncVisit()` after every open / close /
  setTab (visit = menu open on the codex tab → `codex.visit(on)`; NEW = not in the baseline snapshot taken when the
  visit started; the visit end writes every id to `seen`), F1 (close on the codex tab, else switch) / `/` (focus the
  search) / T (TRY IT on a codex row or page) in onKey, pad X = TRY IT, `extraVersion('codex')` = codex.visits, tab
  badge "N new", search from the codex tab = codex results first, first row = 🎬 SURPRISE TOUR (`tourCard`) + ✨
  WHAT'S NEW (`leadCards`, only with new scenes). `Codex.ts`: action `god.codex` (F1, Slash, pad CODEX, ui), first
  boot seeds `seen` with everything (NEW = what lands after), `tryIt(q, {fresh})` (resolve id / core.<q> / title /
  id segment; `entries.ts liveScript` rebuilds core.towers' nearest tower; closes the menu; fresh = `cancel` the old
  queue; caption DOM `.feat-codex .cx-cap` after the warp lands, text = `entry.caption[dev]` (CodexEntry augmented
  with `caption` / `icon`) → first live key → first controls segment), tours (`tour(n, seed)` seeded mulberry32 over
  the id-sorted pool; `tourNew()`; `TOUR_SKIP` regex drops UI scripts; phases intro → card 1.2 s → scene 20 s real,
  clock paused while `teleport.busy` → outro; slow-mo hold 'codex.tour' on the first big event ≥ 1.2 s into a scene;
  window capture keydown / pointerdown + raw pad edges stop it (armed after 0.6 s, the press is swallowed); `cancel`
  on stop). `entries.ts`: the 15 pre-part-4 pages (core.explode is T1's: registered only if absent). Commands `try`
  (override, registered in create()), `codex [search|open|close|show|tour [n] [seed]|tour new|stop|new|missing]`,
  agent state `codex`, events `codex.tried`, `codex.tour`. Fragment `public/endpoint/features/G11.md`; endpoint §1
  rule "if unsure, try <id>" + §6 try/codex lines.

- **G07 flat worlds** (feature `src/features/flatworld/`, name 'flatworld', ids ['G07'], slot preVehicle,
  `ctx.features.flatworld: FlatApi` {active, kind, enter(kind), leave(), restoreEarth(), reset(), iceStrike(), centreLocal};
  config `CONFIG.features.flatworld` + the KINDS table in config.ts). **The floor lives at a FIXED remote spot**
  (`centre` = ABSOLUTE (0, 30720), 30.7 km south, multiples of 128 → after G02's re-centre you stand at local (0, 0)):
  city-bound systems (props, people, city traffic, D02 city damage, towers) are simply far away, no hooks needed.
  Enter / leave = ONE G02 warp: `TeleportOpts.beforeAnchor` (new) swaps the world at full cover before the re-centre
  + exact placement (speed / heading / height kept; return pose ABSOLUTE like G14's line); `keepFlat` / `coverText`
  (new); G02.go() hands `flat-*` place ids to the feature; any other teleport while flat calls `restoreEarth()` first.
  Suspend protocol: event `worldProfile {profile, kind, hours, weather, fog, change 'enter'|'leave'|'kind'}` (declared in
  flatworld/index.ts) + `terrain.setSuspended` (T3's) + **T2 hooks**: World.setSuspended (root hidden, city body
  disabled, update skipped), Highways.setSuspended (meshes hidden, bodies dropped, task cancelled), AirportSystem.update
  (unloads every site while `terrain.suspended`), Environment (`worldProfile` → sea / far sea / island scenery hidden,
  clock held, weather locked unless the player locked one, fog tinted; 'earth' restores the saved hour), Game.requestReset
  (`flatworld.reset()`: planes respawn 900 m back, 120 m up). Sky traffic: `CONFIG.missiles.traffic.density` written
  (NOT the saved setter). `queries.ts` QueryOverride = instance-level own properties on ctx.world / terrain / highways
  (heightAt, surfaceAt, waterAt, waterInfo, isReady → true, biomeHere → null (no biome skies), findRespawn → the centre,
  tree / crater writes → no-ops…), restored exactly (own props kept). `ground.ts`: one 64² plane (r^1.2 denser under
  you, scaled to cam.far, noOriginShift) + MeshStandardMaterial per kind via onBeforeCompile (`uFlatOff` = offset −
  centre for patterns), cyclorama cylinder (studio sweep / grid line / night haze), instanced lamp posts (40 × 60 m),
  **FlatMirror** (high quality salt + night: Reflector maths, oblique clip, half-res HalfFloat RT, shadow map reused,
  rendered in uiUpdate before the main render; its draw calls are not in renderer.info), warm queue = ONE program per
  frame (10 at once stalled SwiftShader > 30 s). `lamps.ts`: 5 × 5 nearest lamp cylinders (fixed body, re-cut per cell).
  `IceSheet.ts`: cracks (uIce decals) → 2nd hit (≥ 0.5 s later) = square hole (shader discards a ragged square, black
  water quads at −0.5, floor colliders = x-slab rectangles around ≤ 4 holes + sea floor at −40, rebuilt on origin
  shifts), plates = pooled dynamic cuboids (setHalfExtents per use, density 880, per-corner buoyancy + drag, skip
  sleeping), `flat crack|break [ahead N]`. G04 Spawner clears everything spawned on 'enter' / 'leave' (their ground is
  gone; kind switches keep the scene). G14 bookmarks: `flat <kind>` first, the G02 line gets ` flat`; the loader waits
  after flat / earth lines. Nav map skips feature 'flatworld' places; god Teleport tab groups them "Flat worlds".
  Smoke (v306 code): entered fine (car at local 0,0.1,0), no shader errors.

- **Hood cam vs V05's flying hood** (ASK from T6): `CarFrame.measureHood` reads `visual.parts.hood` like Panels.ts
  (pivot = rear-top edge, half width, length; re-measured when the part's identity changes) + `hoodOpen` from the
  state. `HoodCam`: (1) arc: the eye's angle around the pivot stays ≥ θ + asin(hoodClear / r) (smooth max), exact
  because every hood point lies under the plane through the TOP rear edge at θ → the paint slams into the frame at
  0.17 m, never through the near plane; (2) lean-out after `hoodLeanDelay` 0.3 s at hoodOpen ≥ 0.6 (back below 0.3):
  x out first (lean 0→0.6), then back/down to the driver's head (P.z − 0.8, P.y + 0.3, outside `bmax.x` + 0.06,
  left side = `hoodLeanSide` 1), + toe-in / head tilt / wind buffet / +4° FOV; entering the hood view with the hood
  up starts leaned out (`hPrev` −1 sentinel); (3) `slam` (hoodOpen ≥ 0.95 reached faster than `hoodSlamRate`) → the rig
  adds shake + an FOV kick while the hood view is live. Config `CONFIG.camera.hood*`. Codex `core.hoodcam`
  (entries.ts), fragment `V05-hoodcam.md`.

- **G13 Try this! presets** (feature `src/features/trythis/`, name 'trythis', ids ['G13'], slot postCamera,
  `ctx.features.trythis: TryThisApi` {list, soon, run(id | 'remix [seed]' | 'pick' | 'again'), peekRemix, pick, last,
  busy, version, escalate, cancel}; config `CONFIG.features.trythis` (`TRY`); save `trythis` {snap, last, history,
  rolls}). `presets.ts` = data: each preset = place line (any command that warps through G02) + as/alt/exact/speed +
  scene (place-bound) + vehicle (your machine's setup) + go + climax/climaxText/escalateAfter + aim + `remix` block
  (who/as/alt/scene/climax: what it brings as the SECOND preset of a fusion); `@phone ` / `@desk ` / `@retry N ` line
  prefixes, `{ahead N}` → ABSOLUTE "X Z"; `soon: true` = coming-soon records (tornado/ufo/kaiju/volcano: never run).
  `PresetRunner.ts`: arms G02 (`TeleportApi.arm/disarm`, one-shot opts merged OVER the next go(), armed `as` cancels
  the line's jet/foot) → `onCover` (snapshot restore of the previous preset, clean slate `target off; meteors cancel;
  chaos stop; strike cancel; despawn all`, time + timeLocked for lockS 60, weather via settings with
  `CONFIG.env.weather.lockedTransition` lowered to 0.6 s for 1.5 s) → `beforeReveal` (director on + freq high, scene +
  vehicle scripts; own game-time queue for `wait`) → countdown (DOM `Countdown.ts`, holdTimeScale 'trythis' 0.2,
  blockInput 'trythis', Esc capture / raw pad B / ✕ = cancel) → GO (ramp back 0.35 s) → live: idle = no keydown /
  pointerdown / wheel / pad / weaponFired; paused while `!input.enabled`; climax after escalateAfter idle or forceAfter
  30 s with no bigMoment (non-predicted). `snapshot.ts`: director mode+freq, chaos level+rate, hours, timeLocked,
  weather, traffic density; given back on `resetRequested` (+0.3 s, under the reset fade), next preset (under its
  cover), `preset stop` / cancel (behind ui.fade), next boot if persisted. `Remix.ts`: fuse(seed) = A place/time/
  weather/scene + B remix block + a PORTABLE F06 event (+6 s), title "<who> + <event>, <where> <time word>"; history
  of keys (last 5) for fresh seeds; Director's pick = fuse(yyyymmdd). God side: `god/tabs/trythis.ts` (group 'Try
  this!', groupRank −0.5 = first section of Chaos; Again rank 0, pick 1, Remix 2 (or "Surprise me instead" with < 2
  presets), presets 10+; `Card.art` gradient → GodView `.gc-art`, rows `.gm-art` = 2-column grid on phones; cache key
  `extraVersion('chaos')` = trythis.version); SURPRISE ME: 1 in 4 seeds = a preset (own Rng stream 0x7a13). Hooks:
  `Game.requestReset` emits `resetRequested {mode}` (declared in core/events.ts), `DirectorApi.setMode?/freq?/setFreq?`.
  Command `preset` (aliases presets, trythis), agent state `trythis`, Codex G13, fragment `public/endpoint/features/G13.md`.
  Aftermath card (Countdown `.tt-end`): 5 s after the last bigMoment, ≥ 10 s after GO, "That was … 💥 ×N" + ↻ Again /
  🔀 Remix (pointerdown buttons; any input hides it; never in recMode). 17 runnable presets (launch 6 + storm-concert,
  meteor-hunt, neon-rush, fireworks, skyfall, apocalypse, roadtrain, nuke-jam, crown-fire (B03 forest), silo-chain
  (S03 farms), cow-stampede (C05)) + 4 dormant. Remix rule: PLACE-bound actions belong in `scene` (fireworks ignite, skyfall, chaos all,
  farms ignite), only what follows YOU goes in `vehicle` (it is dropped when the preset is the first of a fusion).
- **G13 cow-stampede** (ASK from T5, C05 animals): `cowField()` in presets.ts = nearest registry place `farm-*`
  (feature 'farms', ax/az = the gate viewpoint 34 m out of the yard, `arrive.heading` = facing the yard; heading 0 =
  north, dir (sin h, −cos h)) backed off 250 / 215 / 180 m along the approach (first where start + herd are not
  `isDeepWater`), else the gate; no farm = `teleport farmland`. `as: 'fleet.semi'` (THE Ferro Hauler bobtail: there is
  no `trucks.semi`; G02 needs an exact playable id), exact, 20 m/s; scene `farms reset` + 40 cows (phones 26) `ahead
  COW_AHEAD` 180; go `gas 10`; climax stampede → launch 20 → `farms ignite`. Remix half = Kestrel 60 m over 40 sheep,
  climax `hero slam from 160` (heroLand ring). silo-chain / tornado-farm scenes got `farms reset` too (Again).
  `PresetRunner.clearHerds()` in the clean slate removes `owner === 'command'` herds (animals herd …), pens/wild stay.
- **G13-b, deps wired before they land** (none of S06 / P08 / F07 / Y04 / Y05 / B09 / E02 existed): presets.ts
  `cmds` (gca commands the scripts use; all must exist, else hidden / greyed with `dep` "F07 tornadoes") + `upgrades`
  (`{label, when(ctx), patch}`: the first that holds is merged over the preset by `live()`; `catalogue(ctx)` = all
  resolved; index / Remix / list use resolved presets, `upgraded` = the label). `stadium-meteor` → "Meteor on a full
  stadium" when a registry place id/name matches /stadium/ (nearest, else `findTarget('stadium')`; `stadiumAbs`
  cached 2 s): hero hover 110 m (foot without H01), 430 m south facing north. `hero-jets` / `violet-dogfight` → P08
  `dogfight {ahead N} size S alt A; dogfight join red|blue` when `dogfight` exists. Dormant full scripts:
  `tornado-farm` (cmds tornado), `ufo`, `kaiju`, `volcano` (cmds volcano + volcanoes; craterdive / erupt variants
  inside its Script functions; remix.as '' = place-bound: Remix now lets ANY available preset be the first half, only
  `portable` ones the second). Each dep spec (S06 P08 F07 Y04 Y05 B09 E02) got a "Try this! preset (G13)" section with
  the exact lines (owners keep the syntax or fix presets.ts). NEW badges: save `known` (seeded on the first list()
  with everything there, `id` / `id@upgrade`, marked on run) → `PresetCard.fresh` → G01 pill / "✨ UPGRADED" badge,
  `preset list` ✨, json `fresh` + `upgraded`; one toast per new key 8 s into a session (save `told`). Remix chaos pool
  also takes ufo / kaiju / dogfight events when registered.
- **G13 × G10 holds**: the preset's hour = `env.holdClock('trythis')` for lockS (no more `settings.timeLocked`
  writes), weather = `env.holdWeather('trythis', kind)` until give-back (`snapshot.ts holdWeather / releaseHolds`,
  `restore()` releases first); a player's weather lock on another kind is lifted to auto (snapshot gives it back).
  `Snapshot.holds` true = don't restore timeLocked (old saved snapshots still do). Blend: duck-typed
  `env.settleWeather(owner, kind|null)` (ASKED T3: hold + settle at once + snapshot / restore the sim) else the old
  lockedTransition lowering (TODO(G13-b)).

- **G09 physics sliders** (feature `src/features/god-physics/`, NAME 'physicsSliders' (≠ folder: `?no=physicsSliders`),
  ids ['G09'], slot preVehicle; `ctx.physicsSliders: IPhysicsSliders` (types.ts) + `ctx.features.physicsSliders`).
  `PhysicsSliders.ts`: values (live, tweened) / goal (target, saved) for gravity time explosion floppy debris chaos bounce;
  presets (`presets.ts`: earth moon blockbuster glass feather heavy rubber + `extras` buildingHealth / glassBreak / drag /
  bodyCaps that stay on while that preset is the base world, `tweaked` once a slider moves) ease over `tweenS` 0.6 s in
  uiUpdate (REAL time: works behind the god menu); save `physicsSliders` {v, values, preset}, applied at init without a
  tween; time = `holdTimeScale('physics', t)`; chaos = F06 `rateScale` (polled 1 Hz and ADOPTED when `chaos rate` / the
  Chaos tab / G13 move it: G09 is the one persistence source; `god.chaosRate` writes through `physicsSliders.set`).
  `knobs.ts`: CONFIG paths with captured BOOT values, f(boot, v, extras) = boot exactly at stock (gravity → physics /
  planes / features.ships / citydamage.pancake.g; explosion → breakup.blast.k / groundMax, ragdolls blastK / capBlast;
  debris → citydamage.debrisLife, missiles.traffic.wreckKeepS; floppy → ragdolls flailK / limpImpact; bounce → ragdolls
  restitution / bounceMin, breakup restitution / guardRestitution / smash.maxRebound / keepTangent; extras → D02 hp.* +
  activateDp, D01 resist.glass.*, shockwave.glassDv, ragdolls.airDrag, damage.debris.bodies.high). A knob writes only
  when its own result changes. D01 / X01 read `values.explosion / debris / bounce` themselves. `Tuner.ts`: live
  colliders of kind debris / prop / wreck get restitution + combine rule Max (drag: debris / prop bodies' linear
  damping), ≤ 200 bodies per frame after a change (0.15 s debounce), new awake bodies every 0.5 s while on; originals in
  Maps (NaN = the creator had applied the bounce → kind default), restored in slices. `Zones.ts`: ≤ 4 zones (ABSOLUTE),
  4 Hz ball query ONLY_DYNAMIC → BodyRec {base, applied, mult (product of zones)}, owner rewrites adopted as the new base,
  exit restores base unless the owner changed it after us; lift zones (≤ 0.2): `npcs.knockNearest` 5 per pass (≤ 60),
  kinematic traffic colliders → `traffic.wake` AFTER the query, `ragdolls.impulseAt` on create / end; dome = 4 pooled
  additive fresnel spheres (warmed), `gravityAt(x,y,z)` LOCAL for hot loops; zones end on resetRequested / carReset.
  `Sound.ts` (WebAudio cues through the sfx bus: one per preset — Rubber boing, Heavy thud, Moon rise…; zone hum /
  whump, throttled; `quiet` commands and bookmark lines stay silent), domes bloom from 70 % and collapse with a flash.
  `Badge.ts` (chip, hidden on Earth, tap = `god.open('world')`, long-press = resetEarth), `items.ts` (World → Physics: preset choice, 7 sliders,
  zone choice ×0.17 / 0 / −0.1 / 3 / Off at the crosshair, Reset to Earth), `agent.ts` (`physics …` alias phys,
  `gravityzone …` aliases gzone / gravzone), Codex G09, agent state, bookmark part (one `physics preset|set … now quiet`
  line). God menu: `god/tabs/physics.ts` (card order, World banner + tab pill), GodView `gm-ctl` rows (≥ 3 sliders and
  ≥ half the section: phones = vertical list, full-width sliders with big thumbs, chip rows scroll sideways; choice
  cards span the row). **T2 hooks in T8 files**: `ragdolls/system.ts` fixedUpdate (g × gravityAt per body when zones
  exist), `walk/Walker.ts` (`gNow()` = CONFIG.planes.gravity, `gWalk` × zone for fall / ground), `fx/blast/Blast.ts`
  (fireball × p^⅓ when the caller passed no fireball, after the damage radius is derived). Fragment
  `public/endpoint/features/G09.md`.

- **G05 crowd brush** (feature `src/features/god-crowdbrush/`, name 'crowdbrush', ids ['G05'], slot fx, `ctx.features.crowdbrush:
  CrowdBrushApi`; config `CONFIG.features.crowdbrush` (`CB`); save `crowdbrush` = brush settings). `Crowd.ts` = G05's OWN
  static crowd (TODO(C04) adapter; C04's spec has no addPainted): T8's skin (`acquireNpcSkin`) + `makeNpcMaterial(…, true)`
  wrapped by `material.ts` (GLSL `pdMove` injected right after T8's `npcSkin(npcP, objectNormal); npcColor();` → if T8
  rewrites that line the people stop moving, reportError once): per-instance `iMoveA/iMoveB` = march ping-pong · ellipse
  loop (panic, parade ring; instance origin = stroke centre, rotation = ellipse frame) · run (flee / dodge); `evalPos` =
  the same maths on the CPU. Meshes: mid (1780 tris, only ≤ 12/22 m and ≤ 64/160 people per quality), far boxes (288),
  own stick LOD `buildStick` (84) + moving blob shadows = ≤ 4 draws. Members = SoA slots contiguous per stroke, chunks of
  64 (cull + LOD), instance buffers rebuilt only on change; compaction on removal (pending queue remapped). Pending queue:
  launch / flee / run end / canned fall → lie → get up / domino topple (≤ 8 launches per frame). Hits: `take()` = C03
  `ragdolls.launch` (owner kind 'none' + onReturn: they get up where they fell and film) when < 170 m and C03 has room,
  else a canned dive/fallBack → lie → get up (clips only). Dominoes: the first push sets the chain direction (dot with
  facing), chain speed ramps 5 → 24 m/s, clack sound, slow-mo pulse (`holdTimeScale('crowdbrush')`), bigMoment
  'crowd.domino'. `Hits.ts`: T8's `VehicleSweep` (player car, + bump), a 20 Hz Rapier query (EXCLUDE_FIXED) over the
  strokes near the camera for any other fast body (cuboid OBB or sphere, kinematic velocity from cached positions),
  blasts (explosion / planeExplosion / planeImpact / strike / F02 `shock`), **instance wrappers on ctx.npcs** (ragdollHit,
  ragdollBlast, ragdollBeam, zap, knockNearest, nearestPerson, shock: restored on dispose) so the hero, beams, lightning and
  C03's flying bodies hit painted people; anticipation 4 Hz (heads turn 3 s out, `dodge` = the people in the path run
  sideways ~1 s out, then film). `CrowdBrush.ts`: strokes ABSOLUTE (`StrokeDef`, seeded), undo/redo 20, cap 2000 / 600
  (oldest strokes fade), `restore`, `poke`, `serialize` (G14 part: `crowd clear now; crowd stroke …`), findTarget wrapper
  (`target painted|word|dominoes|column`), panic scream ambience (`npcStartled`), bigMoment 'crowd.plow' (≥ 12 knocked in 1 s).
  `Brush.ts` (modal): blockInput 'crowdbrush', `#ui-root.g05-brush` hides the HUD, `BrushCam` = F03 rig override (the rig
  shifts it), time hold 'crowdbrush.brush' 0.05 only while flying / > 8 m/s, window-capture keys (ignored while the god
  menu is open or a text box has focus), canvas pointer capture (touch: 1 finger paints after 90 ms, 2 = pan / pinch /
  twist), raw pad poll; preview = ONE instanced quad mesh (dots + dashed ring, partial uploads). `Panel.ts` +
  `crowdbrush.css` (phone = 6 controls). `Shapes.ts` + `font.ts` (5 × 7 glyphs, column-major cells, k × k people per cell).
  `commands.ts` (`crowd …`, alias crowdbrush), `godCards.ts` (Spawn tab group "Crowd brush", hooked in god/tabs/spawn.ts +
  GodMenu.extraVersion). Codex G05, fragment `public/endpoint/features/G05.md`. Smoke (v395 code, the task's one run):
  boots to driving, no shader / page errors (screenshot starved: machine at 100 %); it showed the mid-mesh triangle cost → LOD
  per quality since.

- **G06 world editor** (feature `src/features/editor/`, name 'editor', ids ['G06'], slot postCamera order -10, player mode
  'editor' (PlayerModes augmentation), `ctx.features.editor: EditorApi`; config `CONFIG.features.editor` (`ED`)). The
  editor is a registered PLAYABLE `editor` (Become routes streaming focus / X / R / F to it; `become editor` works too).
  `Editor.ts`: session state off → build ⇄ play; BUILD = `control.becomeNow('editor')` (enter = camera + UI, respawn
  the layout frozen, time-sliced ≤ `respawnMs` 4 ms/frame, nearest first); PLAY = snapshot + `becomeNow(start playable)`
  with the start hand-off fed through the editor playable's `handoff()` (`nextHandoff`; exit() → `leaveBuild(true)`:
  bodies unfrozen, effects (G04 `isEffectSpawnable`: meteors / blasts / strikes) fire after `o.delay` or `effectDelay`);
  BUILD again = `becomeNow('editor')` with `rewinding` → `applyLayout(snapshot)` (despawn all, respawn), `fx.clearAll`,
  camera from `camSave` (ABSOLUTE), car parked + repaired at the last PLAY start (`playStart`), ghost ribbon of the run
  (12 Hz ABSOLUTE samples). R in PLAY = back to that start (carReset listener). `Placed.ts`: spawns through G04's
  registry with a CAPTURE (world.createRigidBody + scene.add wrapped for the synchronous spawn call) → freeze = DYNAMIC
  bodies `setEnabled(false)` (fixed ramps stay solid), bounds = meshes of captured roots in the yaw frame (InstancedMesh
  roots skipped, sanity vs footprint), else `defaultHalf` by group; module augmentation of SpawnAt (rotation, scale,
  params, frozen, owner) / SpawnHandle (object, setPose, setFrozen, scaled): owners that implement them are used
  first. Gizmo = three's TransformControls on a proxy (rotate = yaw only unless a handle has setPose); drag preview moves
  captured bodies by the rigid delta, mouseUp = history op + respawn. `EditorCamera.ts` = free-fly CameraOverride
  (exported for G05 / G15), composed by calling `cameraRig.lateUpdate()` itself + NEW `ICameraRig.yield(owner, on)`
  (CameraRig.update returns early while yielded); Director.blocked() refuses in mode 'editor'. Overlay = 3 draws
  (instanced outline boxes, grid quad, ghost ribbon). Palette DOM (`.feat-editor`, left panel / phone sheet + own stick:
  `ui.setMoveStick('editor', false)`). Commands `editor …`, `put` (NOT `place`: X04 owns `place c4 6`), `undo`, `redo`,
  `build`, `play` (override of the Agent built-in: outside a session = the old `game.play()`). Keys: registered actions
  (1/2/3, G, Q/E, Delete, B, pad D-pad / X / B) + a window capture listener for Ctrl+Z/Y/D, Enter, Esc (drops the
  tool first, else pause) and ` (toggle; swallows ?debug's panel key during a session). Pad RB / LB / D-pad ↓ are read
  raw (weapons own FIRE / ALT / WHEEL in every mode). Smoke (v423 code, the task's one run): editor opened from a
  bookmark script, 16 objects placed, gizmo + outlines + grid drawn, PLAY put the car on the placed ramp.
  Slice B (v433): `Codec.ts` (varint pack: type table by frequency, positions 5 cm delta-coded, yaw delta 1°, flags for
  pitch/roll / scale 1 % / params JSON / group; extras; `GL1-` = deflate-raw + checksum byte, `GL0-` sync), `Library.ts`
  (save `editor` {layouts: [{name, code, n, t, flat}]} ≤ 20 / 1 MB, GL0 stored then swapped to GL1; `layout …` command
  reads names / codes from `raw` (the language lowercases words); load job in uiUpdate: leave PLAY, flat world
  (`flatworld.enter`) or `teleportTo` the anchor (+30 m) when > 400 m away, wait `teleport.busy` + terrain.isReady ≤
  15 s, then `Editor.loadLayout` (BUILD, framed) + env (setTime, weather / timeLocked settings) + parts;
  `registerLayoutPart(key, save, load)` exported from editor/index.ts, built-in 'crowd' = G05's bookmark lines;
  `?layout=` / `#layout=` once on the first drive; bookmark part 'layout'). BUILD after PLAY calls
  `crowdbrush.restore()` (painted people stand up again), PLAY shows a TAKE n clapperboard (F03's DirectorSound.slate).
  Slice C (v434): box select (LMB drag on empty ground), paint a row (LMB drag with an item armed: one every
  max(snap, footprint × 2.1) m, one undo step), groups (`o.g`, Ctrl+G toggles, Ctrl+Shift+G ungroups, a click selects the
  group), Ctrl+A, ⟂ align (pitch / roll from 4 surface samples), effect markers = 1.2 × 3 m beacons, G04 ramps honour
  `SpawnAt.scale` (5 % steps, one cached geometry per size) + `rotation` and say so (`scaled` / `rotated`: the rotate
  gizmo shows all rings only when every selected handle rotates).
- **G06-b editor polish** (v441+): SpawnHandle augmentation (editor/Placed.ts) gained `setScale(s)` (live re-size) and
  `bounds(toFrame, out)` (exact boxes for instanced pools). G04 built-ins implement them: `Crates.ts` = every spawn is a
  rigid GROUP (gp / gq / gs + per-crate offset ox/oy/oz + lq; per-axis edges sx/sy/sz; freezeGroup / poseGroup /
  scaleGroup (setHalfExtents + mass + force threshold + D01 setBounds) / boundsGroup; frozen crates skip postStep, never
  wait), `DumbCars.ts` (full rotation, per-axis scale on root + both colliders (setHalfExtents / setTranslationWrtParent),
  mass × volume clamped 0.05–60, hp / blast / wreck hop scale; freeze / pose (wheels' contact = placement point) /
  rescale; `object` = root; gp shifted on originShift), `Ramps.ts` setPose (fixed body + mesh; size still respawns: the
  editor previews it by scaling `object`). PlacedOps: `live(p, a, preview)` = setScale + setPose when the type / params
  match (`tAt` / `oAt` / `sAt` recorded at spawn), mid-drag object-scale preview for handles without setScale (`objS`);
  bounds are stored MEASURED in the yaw frame (`mhx..`, `mox..`, `msx..`) and `fitBounds` re-places them for drags (no
  jump to the footprint guess). Editor: onDrag / padEdit / undo / Q-E / endDrag go through `live` (respawn only when it
  says no). Phone: `touchTool` pending → (still `touchHoldMs` 420) box (nothing armed) / paint (an item armed), ring
  `.ed-hold` + vibrate, release without a drag = a tap, a 2nd finger cancels; `finishBox` / `finishPaint` shared with
  the mouse. Pad: `Radial.ts` (DOM wheel, 8 slots, page 1 = ✋ / 🚩 / recents + RADIAL_DEFAULTS, then every group 8 a
  page): D-pad ↓ tap = next item, hold `radialHoldMs` 220 = wheel (stronger free stick points; a stick already pushed
  when it opened is locked until centred; LB / RB pages; release picks; B cancels via editor.cancel + `ddCancel`); the
  wheel freezes the camera. Commands `editor scale S | move DX DY DZ | turn D [over T]` (scripted live edits, smoothstep,
  one undo step; finished before PLAY / undo / leaving BUILD). Weapons are never armed in mode 'editor' (no host), so
  raw D-pad ↓ does not fight the weapon wheel.

- **G08 contraption kit (done)** (feature `src/features/contraptions/`, name 'contraptions', ids ['G08'], slot
  postVehicle, `ctx.features.contraptions: KitApi`; config `CONFIG.features.contraptions` (`KIT`); save `contraptions`
  {last: params per type}). Spawnables `kit.<type>` (lowercase ids: the command language lowercases), group
  'Contraptions', with `params` (NEW `SpawnableDef.params?: ParamDef[]`, declared in `src/features/spawn/params.ts` +
  helpers resolveParams / takeParamWords / describeParams / paramWords). `Kit.ts` (prefabs, placement, caps, handles
  with setFrozen / setPose / bounds, `kit` command, bookmark part 'kit', agent state), `Pieces.ts` (ONE InstancedMesh per
  piece kind: domino (pip atlas via instanced `aTile`), pin, barrel, explosive barrel, crate, cow; bodies only when live,
  built ≤ 50/frame asleep; awake pass = `islands.forEachActiveRigidBodyHandle`; PROP|DEBRIS members so D01 sweeps push
  them; tip / bowl assist on the first outside hit; crates: D01 hp 50 or a hard contact → fuse → fx.blast),
  `Statics.ts` (ramps kicker/mega/curved = convex hulls; loop = helix trimesh; half-pipe = trimesh; DoubleSide static
  material), `build.ts` (pure layouts: domino paths incl. inward spiral, pin triangle, tetrahedral barrel pyramid),
  `parts/` (towers / car walls / cannon / pads / trampolines / loop assist plug in as makers; types needing a part are
  only registered once their maker exists: NEEDS_PART / PART_TYPES). G04 bookmark lines skip `kit.*` (the 'kit' part
  saves them with params).
  Slice B/C (parts/, installed by `installParts`: makers in `kit.makers`, shared managers in `kit.subs` = init /
  fixedUpdate / postStep / update / dispose): `Towers.ts` (ONE InstancedMesh, 960 slots = 6 sections × towers; each
  tower = fixed body + 6 cuboids + a D03 `collapse.column` kinematic; first knock = contact force ≥ nudgeForce on the
  2 lower sections → topple along the row axis; `chain()` topples a standing neighbour when a falling top reaches it),
  `CarWall.ts` (V01 fleet cars broadside, ≤ 8 spawns / frame, asleep; frozen uses a duck-typed `freeze()` the fleet
  handle may not have), `Cannon.ts` (35° launch solved with the drop, fleet cars with CCD / Pieces.fire for barrels &
  cows / C03 launch for people; pool 24 per cannon, 30 s life), `Pads.ts` (boost pad + trampoline: fixed hull deck
  (trampoline only) + a sensor cuboid queried with `intersectionsWithShape` every fixed step, per-body cooldown map;
  plane = collider tag 'plane'; big bounces hold time 0.35 for 1.1 real s under 'contraptions.tramp'; chevron
  material = onBeforeCompile glow chase on uTime + aPhase), `LoopAssist.ts` (player chassis only: press + speed top-up
  + helix drift on the upper loop; no R05 loop assist existed, so it is local).
  Follow-ups: cannon aims along its heading at `range` (no free target point / editor gizmo); trampoline wing-flex
  cue for planes is only the `contraptions.bounce` event (plane: true) — P owners could flex wings on it.

- **G12 wonders & discovery** (feature `src/features/wonders-ui/`, name 'wondersUi', ids ['G12'], slot postCamera order 60,
  `ctx.features.wondersUi: WondersUiApi`; config `CONFIG.features.wondersUi` (WUI); save `wondersUi` {seen ≤ 1000, wrecks,
  jet, postcards}). Everything runs in uiUpdate (real time). `Catalog.ts`: every refreshS 2 s merges S01 wonder sites
  (exact centres, heights by kind, id `wonder-<key>`, target = the id), W04 giants (`giant.<id>`, target `giant <id>`),
  registry places of categories island/airport/city/site/tower (registry read cached 6 s; ay via terrain.heightAt once);
  ABSOLUTE, entries reused (seen / look state), nearest 200; `find(q)` (id / kind word / name). `Labels.ts`: pool of 6
  DOM buttons (`.wui-labels`, z 3 in #ui-root), scan every 0.25 s (NDC test ignoring the far plane, cone coneDeg 10°,
  insertion by angle, ≤ 6 terrain marches of 16 heightAt samples), ≤ maxLabels 3 newest-looked within lingerS 4 s,
  per-frame projection of the visible ones only; `forced` (labels on/off), hidden in rec mode unless forced, replay,
  menus, map, warp, photo/postcard/editor overrides. Same scan = seen (≤ 10 km, on screen, unoccluded ≥ 1 s, ≤ 8 tests
  per tick) → `markSeen` (toast + real thumbnail + postcard only for wonders). `Thumbs.ts`: 160×120 JPEG data URLs, LRU
  96; `capture()` = drawImage of the WebGL canvas in a **queueMicrotask from uiUpdate** (runs after Engine.render, before
  the buffer is presented: no preserveDrawingBuffer, no second render); `paint()` = 2D silhouette per kind (≤ 1 per frame
  via `pump()`, only when a card asks: `apply(e, el)`); low quality = icons. `Postcard.ts`: rig override
  'wondersUi.postcard' (telephoto fov from the height, drift + push-in, time hold 0.35), `.wui-pc` bars + serif title,
  chime via the sfx bus, any key / pointer / wheel / new pad button skips (armed 0.25 s), grabs the thumbnail at 1.3 s;
  off on coarse pointers by default. `WondersUi.ts`: `jetTo` = G02 `go(dest 6 km out on the line you→it, { as:
  plane.<jet>, alt clamp(0.6 h, 300, 3000), heading, speed 250, exact })`; `jumboInto` = `fly jumbo target <t> in 14
  from <your bearing>` (exec), > 7 km away: G02 warp 2.5 km out first, the fly runs in `beforeReveal`; wrecks from
  `wonders.collapse` / `giantFall`; label card `.wui-card` (jet / jumbo / teleport ground / map); map opening while a
  label was looked at ≤ 2 s ago (pad View+↑, N) selects that place (`mapScreen.selectEntry` / dropPin + setView).
  `index.ts`: commands `landmarks [kind]`, `jet to <q> [viper|hammerhead|wraith]`, `jumbo into <q>`, `labels on|off|auto`,
  `postcard on|off|<q>`; agent state 'wonders-ui'; map actions `wonders.jet` / `wonders.jumbo` (place targets in the
  catalog); god items World → Wonders (labels, postcards); Codex G12. God menu hooks (mine): `Card.thumb(el)` (model.ts,
  GodView `withThumb` → class gc-thumb), Teleport tab `decorateWonder` (giants grouped under Wonders, rank = km, ✓ badge,
  extras jet / jumbo), MapScreen.fillCard thumbnail (`.nm-thumb`). Fragment `public/endpoint/features/G12.md`.
  **Hitch fix (ASK-T1-mxqpkwit, ~0.9 s phone frame under wondersUi in 'chain'):** (1) places are swept ONE provider
  per frame (`Catalog.pumpPlaces`, registry hook `placeSourceCount/placeSource/placeSourceName` in src/game/registry.ts),
  full sweep every 6 s, `sweepAll()` only at command time; slowest provider in agent state `slowPlaces`; (2) never
  `terrain.heightAt` far away: it rebuilds a highway CorridorSet per unloaded 256 m cell (64-entry cache), so the label
  occlusion march uses it only < 450 m and pure `sampleTerrain` beyond, cached 1 s per entry (`occ/occT`); place ay =
  `sampleTerrain`, ≤ 24 new places per refresh; (3) `giants.list` is skipped for 2 refreshes after a > 1.5 km jump (it
  generates a 9 km block on the main thread until W04's worker block lands). Perf spans `wondersUi.places/catalog/labels`.

- **F12 Replay 2.0** (slice 1 landed). Engine in `src/replay/`: `Tracks.ts` (TrackRecorder + Tape: ONE Float32Array ring,
  12 s × 30 Hz, stride = SUBJ 40 floats (focus, vel, subject gen, 4 wheels × pivot y / yaw / spin, cut flag, root
  matrix, airborne) + 24 tracks × 17 (world matrix + gen, negative = hidden); extra tracks = moving TOP-LEVEL scene
  children picked at 2 Hz by speed × size / distance, excluded by owner (`userData.owner ?? perfOwner`: fx, env,
  world, terrain, … see EXCLUDE) / instanced / points / noOriginShift / `userData.replayIgnore`; samples keyed in a
  WeakMap in ABSOLUTE coords; moments scored like F03 × proximity; `lastMoment` feeds the prompt), `AutoEdit.ts`
  (pickKey, clipAround (never across a cut: reset / modeChanged / > 120 m jump), buildSegs, ReplayCam = chase /
  ground / top / closer + F03 TrackShot (side) / OrbitShot / WitnessShot), `AutoReplay.ts` (player: actors posed via
  matrixAutoUpdate off + restore; born-in-clip parts ride the subject (< 6 m at first frame) else hidden; car wheels;
  re-fire = `planeExplosion` kind 'secondary' replay:true for explosion / blast / meteor (NEVER re-emit `explosion`:
  traffic / animals / hero / ships don't check `replay` and would take damage again), fx sparks for impacts; slow-mo
  0.25× on [tK−0.2, tK+0.8]; title card phase; ghost-trail ribbon in the top shot; blend back = one-frame rig
  override then blendOut 0.8), `Export.ts` (captureStream + MediaRecorder, share / download). `Replay.ts` dispatches:
  planes = classic untouched; `start()` plays the newer story (classicWall vs key moment wall time); `autoOn` +
  `syncAuto()` keep `active` right. Feature `src/features/replay2/` (order 101, after the director so its
  `rig.lateUpdate()` call is a no-op when F03 ran): prompt (context button, Enter via window listener, pad INTERACT via
  a `when`-gated action), save setting `auto` off|director|on, DOM HUD `.feat-rp2` (hides the classic `.replay-bar`
  via `#ui-root.rp2-on`), keys Space/S/E capture listener while playing, raw pad poll (INTERACT / SPECIAL1 / SPECIAL2),
  command `replay …` (override of the Agent built-in, old syntax kept), agent state, Codex F12, god items World →
  Camera. Director's `quickReplay` now calls `replay.startAuto({ seconds: 4 })` (not in planes).

- **G01 hold-to-confirm** (ASK-T4-mxqp22wl): `GodItem.hold?: number` (s, buttons only, capped 10) → `Card.hold`
  (`holdOf` in tabs/items.ts). GodMenu owns the state (`holdStart(card, 'pointer'|'key'|'pad')` / `holdEnd(src)` /
  `stepHold` in uiUpdate, real time; 4 rising haptic ticks + pad rumble; `activate(card, confirmed)` ignores
  unconfirmed hold cards (toast "Hold N s…" unless a hold just ended: the click after a release). Starts: pointerdown
  on the card or the detail `.gd-go.gd-hold` button (GodView.onPress / goButton), Enter / Space keydown (`onKeyUp`
  ends), pad A edge (released = end, polled in stepHold). Ends: sheet pointerup / pointercancel / pointerout off the
  held elements, window blur, close. View `setHold(card, p)` paints `--hold` + `.holding` on the card (ring `.gc-ring`
  inside `.gc-ic`, `HOLD Ns` badge `.gc-hb` bottom-right, tremble) and the detail button (fill bar). Commands bypass it.
  Hook in T4's `apocalypse/index.ts`: `hold: 2`, onPress = `S.start` (no more 3 s countdown from the menu; `arm()`
  still exists), Codex texts + E08 fragment updated.

- **Y12 clone army** (feature `src/features/god-clones/`, name 'clones', ids ['Y12'], slot postVehicle, `ctx.features.clones:
  ClonesApi` {alive, count, phase, kind, behaviour, version, opts, setOpt, maxCount, command, finale, dismiss}; config
  `CONFIG.features.clones` (`CLONES`); save `clones` {count, behaviour}). `Army.ts`: SoA ≤ 100 clones (LOCAL feet
  positions), ONE C01 handle each (baked clips only, never `live()`), states WAIT → GO → TUMBLE / RAG / FALL / LIE /
  GETUP / FIN / SALUTE / OUT, hero actions STATION → VOLLEY | BEAM, DIVE → PASS (through the tower), UPPER, RECOVER.
  20 Hz steering (O(n²) separation), loose V when the centroid is > arriveR + 120 m from the target (leader = first
  flyer, the director `follow()`s it), wheel over the target otherwise; targets from `Attacks.ts Targets.scan` (1 Hz: D01
  query buildings/structures/wonders, vehicles (push bodies live), creatures, P04 sky planes, 5 `npcs.nearestPerson`
  samples). Blasts = **T2 hook in T8's `BeamsSystem.fireFrom(from, to, col)`** (H02 pool, point target) behind a
  `BlastGate` token bucket (24/s, phones 12, no burst); beams = 2 own `BeamMesh` (hero-beams/visuals) + D01 'beam'
  capsules / ragdollBeam / BodyPush.along. Character clones: horde seek + 1.5 m separation, per-tick probes (a third per
  tick): `nearestPerson` 3.2 m → `ragdollHit` + dive, knee ray → car (non-fixed body: shove + bounce) / wall (splat at >
  6 m/s); `knock()` = C03 launch (owner 'none', handle hidden, onReturn → getUp) only while `active < cap − ragSpare`,
  else canned dive → lieFront → getUpFront; > 3 knocks = stays down. Finale hero: gather ring round target+300 m → 4 s
  spiral, clones absorbed when inside the orb → **T2 hook in T8's `OrbSystem.extHold(c, r)` / `extLaunch(c, r, dir)`**
  (an orb nobody holds; drop speed, H07 does dome / crater / cloud hole); no H07 = a plain huge D01 blast. Finale me =
  'pile' (sprint, leap with stay, `holdTimeScale('clones', 0.3)` 4 s real, director cut orbit). Dismiss = face the camera,
  'wave', blink out by ring angle over 2 s. Mirror: hero clip changes in MIRROR / H04 form changes until takeoff + 0.5 s
  replay round the ring (delay = ring angle × 0.9 s). `muting` flag: our own D01 applies don't knock our clones (the
  legacy `explosion` is synchronous). `Trails.ts` = one camera-facing ribbon mesh (10 points / clone, noOriginShift +
  shift). `index.ts`: spawnables `clones.hero` / `clones.me` (group "Clone army"; a multi-spawn within 400 ms = one
  army; command spawns go through `spawn.spawnItem(…, {how:'at'})` with a `pending` override so U repeats them),
  command `clones` (aliases clonearmy, army), agent state `clones`, map action `clones.here`, CLONES chip (touchOnly,
  tap finale, hold dismiss), Codex Y12 (God mode). God cards `godCards.ts` hooked in `god/tabs/spawn.ts` + GodMenu
  extraVersion. Not done: the y12 scenario script (build-don't-test), H09 rival / Y05 kaiju as guard targets (D01
  'creature' kind covers kaiju if they register so), foot-walker poses in the mirror (hero only).

- **T2-N01 Wrath brush** (feature `src/features/god-wrath/`, name 'wrath', ids ['T2-N01'], slot postCamera,
  `ctx.features.wrath: WrathApi`; config `CONFIG.features.wrath` (`WRATH`); save `wrath` {power, widths per power, speed,
  auto, sync, sign, word, wordH}). `Wrath.ts` = queue (ABSOLUTE `Stroke`s, groups = a word / a ring, ≤ 16 groups, ≤ 4 km /
  phones 2 km) → `unleash()` = a `Batch` of `Runner`s (delay: stagger 0.4 s per group, a word's strokes chain letter by
  letter) stepped on GAME time in update(); events every `spacing()` m (+ `lead()` for meteors: they land as the front
  passes), `head()` per frame, `wait()` (tornado lagging / reaching the end), `end()`. `powers.ts` = the 8 powers, owner
  APIs duck-typed (W06 `terrain.addModifier` trench / crater outside `flat()` = city + airport bounds, else D04
  `craters.add` bowls; D01 'shake' / 'crush' / 'fire' / 'electric'; E03 `features.stormstrike.strike` + `arc` fence;
  F04 `drop` (from = travel heading + 180); F07 `spawn` + `steer(ABS)`, no F07 / cap → the runner swaps to force; F02
  `shockwave.spawn`; X05 `airstrikes.artillery` per straight run; fallbacks = fx.blast / explosionEx). `Stroke.ts`
  (simplify, trim, evalAt with a segment hint, ring / spiral, `wordStrokes` = G05 font cells → row / column / clean
  diagonal runs + dots; `glyphRows` exported from god-crowdbrush/font.ts). `Preview.ts` = ONE ribbon mesh (12k verts,
  verts 0–3 = the cursor ring, per-vertex arrival time `aT` on the game clock: the shader animates fronts, scars cool,
  rift scars sink `drop` m and glow 4× longer; rebuilt on change / originShift, `noOriginShift`). `Brush.ts` (modal,
  blockInput 'wrath', `#ui-root.wrath-brush` hides HUD + touch layer but NOT the top bar, G05's `BrushCam` (now takes an
  owner arg), time hold 'wrath.brush' 0.05 when flying / > 8 m/s, unleash closes it). `Panel.ts` + `wrath.css`,
  `Signature.ts` (rig override 3 s high pull-back + caption, time hold 'wrath.sign' 0.3), `Sound.ts` (synth rumble /
  whoosh / crackle / thud), `commands.ts` (`wrath …`, a leading power word sets the power), god items Chaos → "Wrath
  brush" section, map line actions `line.rift|firewall|lightning|tornado|force|sinkholes` (in index.ts). Key `;`
  (`wrath.toggle`, ui: true; pad / touch via the god menu). Fragment `public/endpoint/features/T2-N01.md`.

- **T2-N02 Live feeds** (feature `src/features/livefeeds/`, name 'livefeeds', ids ['T2-N02'], slot postCamera order 50,
  `ctx.features.livefeeds: LiveFeedsApi`, config `FEEDS` = CONFIG.features.livefeeds, save 'livefeeds' {on, interrupt,
  size, corner, rec}). Camera side `src/camera/pip/`: `PipRenderer.ts` (instance patch of `engine.render` like G15's
  Grade: scene passes into per-slot render targets at a cadence (sub-viewport, `shadowMap.autoUpdate` off), then one
  composite quad per view into a scissored rect (rounded border, scanlines, vignette, SIGNAL WEAK); wall top-left =
  FramebufferTexture copy of the main frame), `Operator.ts` (FeedSubject + framings tele / ground / chase / orbit / sky,
  4 Hz 3-ray sight → climb), `followers.ts` (`registerCameraFollower`; name fallback env.ocean / env.ocean.far offset,
  env.precip hidden). Feature: `LiveFeeds.ts` (consider() → pending 0.15 s → on-screen check (frustum + 3 rays,
  director.shot = on screen) → score → inset; take / swap = camera override owner 'livefeeds' (rawFov, cancellable);
  wall: 3 subjects round-robin 1 pass/frame), `Triggers.ts` (duck-typed event map), `View.ts` + css (DOM furniture,
  gestures), `commands.ts` (`feeds`). Pad: no own pad binding (the clash check ignores `when`): order 50 consumes
  `director.toggle` presses itself while `padClaim()` and the last device is the pad.
  **Gotcha (shader variants):** three keys programs on tone mapping + output colour space of the CURRENT render target.
  Main frame to the screen (no bloom: Medium / phones) → the inset RT is "screen-like" (`isXRRenderTarget = true`,
  RGBA8 + sRGB colour space: same programs as the canvas, composite copies raw bytes); main frame into bloom's target
  (High) → plain HalfFloat linear RT (composite tone-maps). Otherwise every material compiles again on the first feed.
  Follow-ups: T3 to register env followers (asked); swap on the wall; F11 radio filter on `livefeeds.start`.

- **T2-N03 Time loops** (v660; feature `src/features/timeloops/`, name 'timeloops', ids ['T2-N03'], slot postVehicle order 20
  (after the fleet: our kinematic targets + recorded front-wheel steering are written after its step), `ctx.features.timeloops:
  TimeLoopsApi`; config `CONFIG.features.timeloops` (`LOOPS`); save `timeloops` {keep, world, paradox, length}). Engine in
  `src/replay/loops/`: `TakeTrack.ts` (Take: ONE Float32Array, stride 18: t, pos relative to an ABSOLUTE anchor ax/az,
  quat, vel, angvel, e1 steer/throttle/clip, e2 speed/gear/hero, flags turbo/air/dead/PROBE; events explode/crash/horn/
  turbo/fire; Hermite pos + derived vel, slerp, monotonic index hint), `TakeRecorder.ts` (postStep, 30 Hz game time;
  `kindNow`: car-mode car/fleet./car./trucks. → 'car' (look = G03 `twinDef`, now exported), plane mode flying → 'plane',
  hero / foot → 'char'; crash = player `impact` ≥ 0.3 with normal.y < 0.7 (landings stay on rails), `planeImpact`; ends on
  Become / carReset / a > 25 m jump between samples / limit), `Knock.ts` (10 Hz probe ray vs the take's own F_PROBE flags
  = NEW obstacles only; `closing()` = intersectionsWithShape of the self's grown box/capsule, ONLY dynamic bodies, best
  relative momentum ≥ 4500 × mass/1500 → knocked BEFORE the solver treats the kinematic as a wall), `PastSelf.ts`
  (CarSelf = V01 fleet.spawn + `pinned`/`awaitGround=false`/`frozen=false` duck-typed + KinematicPositionBased (re-asserted
  every rail step), budget priority Infinity → 6 when free; PlaneSelf = `skyTraffic.adopt` + `pin` + `control(id, ctrl)`,
  targets stored ABSOLUTE (the sky may step before us across a shift), lost = hit / down / ctrl replaced, end = flies on
  as traffic, knock = markHit; CharSelf = C01 handle + kinematic capsule (G.NPC), knock = C03 launch, hero gets up),
  `LoopRunner.ts` (idle → rewind 0.5 s → countdown (holdTimeScale 'timeloops' 0, real time) → run; knock rules in
  fixedUpdate: recorded explode (only on rails), crash − 0.15 s, track end, closing, probe; `contact` ≥ 25 kN unless a
  recorded crash ±0.25 s; `damage.hit` reach; first near knock = 'timeloops.knock' hold 0.3 for 1 s; paradox = a NEWER
  take's path within 10 m after the knock time → 'timeloops.paradox' hold 0 for 0.4 s + wobble; `loops watch` =
  `director.follow` per self every 4.5 s), `Visuals.ts` (Ribbon: per-strip colour attribute, 1 draw; Halos: InstancedMesh
  rings, additive, 1 draw). Feature: `TimeLoops.ts` (Comma tap = take / end, hold 0.6 s = loop; END TAKE = a
  `director.offer` refreshed at 4 Hz while recording → pad DIRECTOR / O / tap; chip touchOnly STOP / ⟲ LOOP n), `View.ts`
  + css (pill, countdown, smear, PARADOX tear, 4 tags, take list panel), `Sound.ts`, `commands.ts` (`loops …`, aliases
  timeloops / timeloop), god items tab 'time' section 'Time loops', Codex T2-N03, fragment `public/endpoint/features/T2-N03.md`.
  Decision: "keep my spot" defaults ON (new takes start where you are; off = beside take 1's start, not ON it).

- **T2-N06 Storyboard** (`src/features/storyboard/`, feature 'storyboard', postCamera order 90, `ctx.features.storyboard`):
  `model.ts` (Board / Beat types, validate, `board:j…` plain / `board:z…` deflate codes, `board add` option parser, seeded
  `rnd`), `Player.ts` (setup via `teleport.teleportTo` / become / time / weather → 3-2-1 clapper → story clock on REAL time ×
  active slow factor (slow beats stretch), impact gates (clock clamped just before the next beat until an impact event),
  WHERE → ABSOLUTE (`{at}` `{x}` `{z}` `{xz}` or auto ` at X Z` for AT_FAMILIES), per-beat camera: director shots via the
  new `DirectorApi.take` (anticipation + at = `Director.watch`), our `BeatCamera` override for static / worm (+ orbit
  fallback); `suspend('storyboard')` holds the director's auto take-overs + its take slate), `Panel.ts` (sheet: header,
  setup chips, beat editor, timeline drag / edge-drag, keys, pad nav over `[data-nav]`), `Titles.ts` + `storyboard.css`
  (letterbox, 3 title styles, clapper, sting, ticker, tap-to-stop catcher, `#ui-root.sb-hide-hud`), `AutoTrailer.ts` (own
  48-slot moment log from events: ABSOLUTE, merged 3 s / 60 m; auto board + 3 demos), `Sound.ts` (tick, clap, braam hit,
  drum riser, sting). God menu `pick(cb)` added to GodMenu (pick mode: the next card's command goes to the callback).
  Command `storyboard …` (alias `sb`; `board` is T7's skytraffic verb, registered first: ours was silently dropped until N05), F7, World → Storyboard god items, Codex T2-N06, bookmark part (`board load <j code>`),
  `?board=<code>` opens it with ACTION armed. Not smoke-tested (build-don't-test).

- **T2-N05 Rewind** (feature `src/features/rewind/`, name 'rewind', ids ['T2-N05'], slot preVehicle order 5, `ctx.features.rewind:
  RewindApi`; config `CONFIG.features.rewind` (`REWIND`); save 'rewind' {length, world, echo}). Engine `src/replay/rewind/`:
  `BodyRing.ts` (ONE Float64Array: frames × slots × 14 {handle, pos, quat, linvel, angvel}; awake dynamic bodies from
  `islands.forEachActiveRigidBodyHandle`, a body keeps its slot while awake, NaN = empty; per frame time / fx clock /
  physics-budget creation serial / cut flag / player block PL (kind, exploded, pos, vel, yaw…) / IRewindable owner block),
  `Rewinder.ts` (record 30 Hz game time; hold = `holdTimeScale('rewind', 0)` + `blockInput('rewind')`, cursor speed ramp /
  goal / parked / stick, `pose()` writes bodies straight into Rapier (no stepping) + "first appearance" poses for frames
  jumped over, car fallback = `vehicle.reset(pose)` when it exploded after the cursor, born-after bodies (budget `born[]` >
  frame serial, duck-typed) disabled + hidden, fx clock via `fx.replayClock` + uFxTime override in uiUpdate (GPU particles
  age = clock − birth: they run backwards), release = velocities at the cursor, resting bodies zeroed, ring truncated,
  F12 `replay.tracks.cut()`, future fires / emitters killed, uCut = (cursor, now), time 0.25 → 1), `Undo.ts` (64 events
  by game time: damage.destroyed / collapse.fall / explosion / craters.added → `damage.restoreAll({near, radius})` 2 per
  frame + inhale), `Echo.ts` (12 most-moved bodies as instanced gold fresnel boxes + a clone of the car with the same
  material, 3 s game time), `Inhale.ts` (collapsing gold shells), `Grade.ts` (VHS gold quad), `Sound.ts`, `types.ts`
  (`IRewindable` = optional `Playable.rewindable` {rewindFloats ≤ 32, rewindWrite(buf, o), rewindRead(buf, o, final)};
  ASKED of T6 / T7 / T8). Hooks: `core/Physics.ts` BodyInterpolator `live` / `erased` static sets (apply() reads the LIVE
  body pose / draws it at y −1e4); `padMap.ts` REWIND = 104 (View + LB, LB added to the chord partners) + `Input.ts`
  (PadButton, L.ALT suppressed while chorded, L.REWIND); `Game.ts` auto-reset countdown pauses while timeScale = 0.
  Feature: `Rewind.ts` (action `rewind.hold` Period / REWIND / chip, `ui: true`; window capture wheel / RMB / KeyR while
  held; raw pad right stick + Y; chip pointer slide; command `rewind …`), `View.ts` + `rewind.css` (VHS time code, PLAY card).
  Not smoke-verified in action (the one smoke run: machine saturated, booted without rewind errors).

- **T2-N04 Hand of God** (feature `src/features/god-hand/`, name 'godhand', ids ['T2-N04'], slot postVehicle +
  'godhandcam' postCamera order −3; `ctx.features.godhand: GodHandApi`; Playable `god.hand`, mode 'godhand').
  `GodHand.ts` (system: raw mouse / touch on the canvas in CAPTURE + stopImmediatePropagation while the mode is
  godhand, raw pad RB / LB / triggers via `slowmo/pad.ts`, the moves, grip PD spring, throw ring buffer, thrown-impact
  tracking, director follow via a proxy Object3D, commands' helpers), `Hand.ts` (kinematic body, palm cuboid + 15
  capsules resized in place, contacts off while holding), `HandMesh.ts` (ONE InstancedMesh for both hands × 17 capsules
  incl. the forearm fading up to the clouds, beam cone + cloud-hole disc merged, ground marker = 3 draws),
  `Poses.ts` (7 poses, blend, unit skeleton; mirror −1 = the clap's left hand), `Cam.ts` (high / low / orbit written
  into engine.camera, rig `yield('godhand')`; C is detected like the heli: rig mode left 'chase' → cycle ours +
  `setMode('chase')`), `Sound.ts`, `index.ts` (command `hand …` alias godhand, god items World → God powers, Codex).
  Endpoint fragment `public/endpoint/features/T2-N04.md`. The task's one smoke (bookmark `hand on; hand grab nearest;
  hand throw …; slap; clap; press`, machine 92 % CPU / 11 fps): boots, no page errors, god camera live; the hand itself
  was not caught on screen (the smoke's W panned the view away: pan is now 40 m/s per 100 m and command aim rides it).
- **T2-N04-b Hand of God polish** (2026-12-17): `Crown.ts` = crown twist-off: grab with the palm over a D02 lot
  ≥ 28 m (roof under the palm, footprint + ≤ 10 m) or `hand grab crown|tower|top` → crown dive (timeout 2.5 s) →
  `CrownTwist.take`: `cityDamage.activate` + `LiveBuilding.startTopple(k)` (k = first slab ≥ 85 % of the height, the
  SAME entry D03's toppler uses, duck-typed, no import of T3 code) + a proxy cuboid body (≤ 5000 t, CCD, no WORLD
  contacts until it pops, budget priority ∞); every frame `setExternalBlock(q·q0⁻¹, p − R·c0)` makes the real facade
  chunks ride the proxy. Twist 0.85 s (own PD over the stump + spin ±Y, hand yaw follows ×0.8, grind sound, grit), pop
  (crack, hit-stop, toast), then the normal grip. Landing (dv spike / settled 0.5 s / 14 s) → `shatterTopple` (flying
  facade pieces, D02 counts a collapse, stump stays) + D01 crush + F02 ring. D02 releasing the building (gen change)
  = the proxy just goes. `Balls.ts` = clap crush: fleet vehicles within 0.34 × size of the clap (fleet.near is 3D:
  centre lowered for ground claps) are `despawn()`ed → crumpled icosphere balls (one InstancedPool, ic.glossy, 12 max,
  50 s, held 0.2 s between the palms then real ball bodies). Cloud hole: `env.cloudHole` (H07 API) at the palm,
  refreshed every 1.2 s / on 60 m moves (r max(320, 2.6 × size), 5 s close, 9 s when leaving).
  Smoke (the task's one run, `--scenario idle --params city=hand on;…`): boots clean, 115 draws, no page errors, BUT
  the `?city=` deep link never ran (no D02 console line), so the hand / crown are still not verified on screen.
  Follow-up: verify with a bookmark code (`?bm=`) or the live preview.
- **T2-N04-c verify** (2026-12-17): the task's one smoke (`?bm=` = `teleport city; wait 1; hand on; wait 2; hand cam high`
  + a 4-shot script in .smoke, not committed) booted clean (no page errors) but the hand NEVER came down: the car sat
  1552 m up by a violet-biome tree (= the G02 warp still busy after > 90 s at 10 fps). Cause: Become (`Swap.become`)
  refuses `error: a teleport is landing`, and G14 only waited 15 s for a teleport line → `hand on` failed, every
  later `hand` line said "not here". Fix: `hand on` while `teleport.busy` QUEUES (`GodHand.pendingOn`, comes down when
  the warp lands, 90 s cap; a second toggle / `hand off` cancels) + `BM.teleportWaitS` 15 → 40. Still NOT seen on
  screen (smoke budget spent). Next check: a bookmark WITHOUT a teleport line (the N04 one worked: `hand on` first)
  e.g. `hand on; wait 3; hand cam high; wait 2; hand grab crown` from the default spawn in the city. Also odd:
  `teleport city` landed (or was still landing) in the violet biome at 1552 m: check what "city" resolves to.
- **T2-N04-d check** (2026-12-17): the one smoke (`?bm=` = `hand on; wait 3; hand cam high; wait 2; hand grab crown`,
  default spawn, 95 % CPU / 10 fps, script .smoke/t2-n04d.mjs not committed): WORKS. Mode godhand, the high cam at
  364 m over downtown, the crown dive → `held: "the top of the building"` and still held 6 s later. But the hand itself
  was a barely visible pale smear (face-on alpha 0.13 over the pastel city) → HAND_FS now has a deep amber contour
  band inside the rim + base alpha 0.5 + 0.5 rim, config opacity 0.5 / glow 1.5 / colour 0xffcf7a (not re-smoked).
  `teleport city` resolved by name fragment to `titans.canopy` "Canopy City · <name>" (arrive agl 0.62 × tree height
  ≈ 1.5–1.9 km, ring 3): fixed in `resolvePlace` (START_CITY_WORDS city / town / the city / start city … →
  `city.downtown`, after the exact-id match). Seen in the run: overlay "[highways] network worker stopped answering"
  (T-highway owner; machine saturated) and the car HUD (speedo / EXPLODE) stays up in godhand mode.
- **T2-N09 God strings** (feature `src/features/god-strings/`, name 'strings', ids ['T2-N09'], slot postVehicle,
  `ctx.features.strings: StringsApi`; config `CONFIG.features.strings` = `STR`). `Strings.ts` (system): rope = Rapier
  `JointData.rope(L)`, steel = rope + own push below 0.98 L, bungee = own spring (μω², ω 2.5) + rope at 3 L. Own
  forces in fixedUpdate (pre-step axis velocities stored), load in postStep = joint Δv along the axis × mass / dt (taut
  only, gravity removed), leaky over `shockTau` 0.5 s, snap after 3 steps over strength. World ends = one Fixed anchor
  body per end (no colliders; core shifts it), world↔world = clothesline (no joint, capsule `intersectionsWithShape`
  per step with a bound callback). Tower pull: N·s of horizontal load → D03 owner `topple(dir)` / `collapse topple <lot>
  set <set> dir DEG` (exec) / D01 blast at the base. Sky planes on a string: `skyTraffic.control(id, skyCtrl)` = they
  fly through physics (thrust to cruise, lift, nose on velocity); stall / low = `markHit`. `Ends.ts`: End class
  (body + local / sky / me / world ABSOLUTE), `pickAhead` (camera ray 800 m excl. you, sky cone 6 km, terrain march,
  else you), `playerBody` (car chassis / planes.currentTracked.body / weapons host excludeBody), `nearestBodies`
  (growing ball radii, mass windows), `pointEnd` (aimAt top / roof ray / 1.2 m). `Ribbon.ts` 1 mesh for all cables +
  strands (fixed 17-point slots, camera-facing, min px width) + 1 instanced ring mesh; `Strands.ts` verlet loose ends
  (clothesline halves sweep D01 impacts 0.6 s); `Sound.ts` (click / zip / crack / twang + creak and can loops).
  Teleport rule: an end jumping > 60 m in one step = quiet snap (reset, Become far, respawned body); `carReset` snaps
  'me' strings; `controlChanged` / `modeChanged` rebind 'me' ends within 60 m. Keys: Digit9 (`strings.tie`, raw
  Shift / Alt modifiers, hold = cut, wheel capture listener while 9 is down). **POWER chord (shared, mine)**: pad View+RB
  = `PAD.POWER` 105 (padMap + Input hooks, `L.FIRE` now ignores RB while it forms the chord), action `god.power`
  registered ONCE by GodMenu; `GodApi.power` / `usePower(id)`: N07 / N08 read `held('god.power')` only while
  `god.power === '<theirs>'` (strings also takes it while power is null). God items World → Strings, Codex T2-N09,
  map line action `strings.line`, command `string` (alias strings, tie), fragment `public/endpoint/features/T2-N09.md`.
  Not done / follow-ups: cows (C05 animals are not Rapier bodies), C03 verlet ragdolls on clotheslines (only Rapier
  bodies), long clotheslines not streamed through `colliders.addStatic` (a per-step shape query instead: no collider),
  fast jets (> 4 m per step) can tunnel a 1.4 m clothesline, POWER pad flow untested on hardware (build-don't-test).

- **T2-N08 Stasis domes** (feature `src/features/god-stasis/`, name 'stasis', ids ['T2-N08'], slot postVehicle order 5,
  `ctx.features.stasis: StasisApi`; config `CONFIG.features.stasis` = `ST`). `Stasis.ts` (system): domes (≤ 3, phones 1;
  Look slot 0..2), frozen SLOTS in typed arrays (Float64 handles, stored v / ω, Δv accumulator, mass, radius ≈ ∛(m/400))
  → body `setBodyType(KinematicPositionBased)` + crawl via setNextKinematic* each fixed step (ease from full speed to
  `crawl` over 2·shell/speed s = things fly in and thicken). Entry poll 10 Hz `intersectionsWithShape` (no ONLY_DYNAMIC:
  Z05-frozen bodies are Fixed in wasm but lie isDynamic → our setBodyType thaws them via Z05's wrapper; Z05 then marks
  them S_OTHER and ignores them until we set Dynamic again, so no `track()` needed). Moving bodies first, nearest first.
  Loading: 'contact' events (we OR `CONTACT_FORCE_EVENTS` + threshold onto the frozen colliders, restored on release;
  rams only when force > 3 × the other body's weight), `damage.hit` (non-blast kinds; impulse > 150 = N·s else Δv),
  `explosion` events (radial). Held fireballs: **hooks** `// T2 hook (T2-N08)` in F01 `Blast.blastAt` (after replay) and
  D01 `DamageSystem.apply` (kind explosion, not noDedupe) + `blastNow` → `features.stasis.swallow(p, reach, impulse, R,
  source)`; our own pop blast runs with `releasing++` (source 'stasis') so it is not swallowed. Pop: anticipation 0.4 s
  (jitter + rune spin-up + suck) → `startPop`: fx.blast of the merged fireball, shards, flash, F02 ring, release wave
  by distance over popSpread (real time), loaded sky planes `markHit` (we held them with `skyTraffic.control(id, noop)`),
  hit-stop → `holdTimeScale('stasis', 0.35)` 1 s → director `cut`. Quiet releases: cleanup event, leaving > 3 km,
  dispose. `Look.ts`: 1 InstancedBufferGeometry for shells + fireballs + aim ghost (additive BackSide, kind in iK.x),
  arrows InstancedMesh, motes Points (per-dome uniform centres), shards (GPU, per-burst uniforms; shifted in
  `look.shift`), grade quad. `Sound.ts`. index.ts: god items World → Stasis, Codex, map action `stasis.here`, command
  `stasis` (aliases dome, timestop), agent state. Key Digit8 (`stasis.drop`), wheel capture while 8 is down, pad POWER
  when `god.power === 'stasis'`, touch context 💥 POP (priority 25). Fragment `public/endpoint/features/T2-N08.md`.
  Not done: meteors hold (F04), projectiles (X01) pass through, frozen bodies are not desaturated (only the inside grade).

- **T2-N07 Wormhole gates** (feature `src/features/god-portals/`, name 'portals', ids ['T2-N07'], slot postVehicle order 8,
  `ctx.features.portals: PortalsApi`; config `CONFIG.features.portals` = `PT`). `Rings.ts` (Ring / Pair data, disc normal =
  local +Z, mapping = twin × R_y(π) × ring⁻¹, in-plane offsets × size ratio, heading ↔ yaw), `Portals.ts` (system: ≤ 3
  pairs (phones 2), key rule A → B → the older one, `newPair`; one candidate table (Float64 handles + prev positions,
  CAP 192) filled by 20 Hz cylinder `intersectionsWithShape` per ring + your body every step; crossing = segment p0→p1
  through the disc inside r·open, or a HOLE (flat ring ≤ 4 m above ground) swallowing what rolls onto it, plus a
  PREDICTIVE test p1 → p1 + v·dt so a hole on the ground / a ring on a wall carries things before the collider stops
  them; exit pushed clear of the twin by 0.3 + 0.6·∛(m/400), ≥ 4 m/s out; 0.25 s cooldown; car / plane = their body,
  other playables = `control.active.handoff / place`; far exit (> 600 m, < 150 m AGL) = G02 `teleportTo` with
  `beforeReveal` re-placing exactly from the ring-relative state; other far bodies parked disabled at the exit
  (≤ 16) until you get within 400 m; sky planes = Rapier body + their record's yaw / alt / interp (duck-typed
  `skyTraffic.relocate?` first); meteors polled 10 Hz (`redirect?` else cancel + `meteors.drop` along the exit ray).
  Guillotine (`shut`): plane joints within 4 m of the disc → `breakup.breakJoints`, pieces already through go out of
  the twin; table bodies straddling → D01 impact (+ your car explodes) + fling; `damage.query` solids in the disc →
  D03 owner `topple(dir, { segment at the cut })` / city `collapse topple` / D01 cut; sparks, hit-stop, director cut.
  Infinite drop = pair with vertical anti-parallel normals, upper above lower, horizontal offset < r: × 1.08 per pass
  (cap 250 m/s), `centre()` halves the in-plane offset / cuts sideways speed to 20 % each pass (keeps the column),
  lens via **`CameraRig.extraFov`** (new public field, mine), speed-line quad, wind loop; tap 7 / 🚀 = `eject()` tilts
  the upper ring to face the camera heading in 0.3 s. Save `portals` {pairs: ABSOLUTE [ax, y, az, q, r, open]},
  restored at boot; bookmark part = `portal …` lines.) `RingMesh.ts` (torus InstancedMesh 7 = rings + ghost, crackle
  arcs in the VS; disc InstancedMesh 6 = swirl / live view, chromatic crossing flash = 2 draws; speed quad only while
  looping), `PortalView.ts` (postFx high, never phones: 256² HalfFloat RT, main camera carried through the pair,
  oblique near plane on the exit disc, shadows not updated, discs hidden, ≤ 20 Hz in uiUpdate, perf id `portals.view`;
  sampled in screen space by the disc shader), `Sound.ts`, `index.ts` (god items World → Portals, Codex, map action
  `portal.here`, map links (new `registerMapLinks` in `ui/map/live.ts` + `MapRenderer.drawLinks`: dashed arcs), places
  `portal.a` / `portal.b`, command `portal` (aliases portals, wormhole), agent state). Key Digit7 (`portals.place`),
  wheel capture while 7 is down, pad POWER when `god.power === 'portals'`, touch context 🌀 Place B (20) / 🚀 EJECT (22).
  **T2 hook in `core/Physics.ts`**: `BodyInterpolator.snap` (a Set of handles cleared each portals fixedUpdate): a
  capture of a body in it snaps prev = curr (no streak between rings). Fragment `public/endpoint/features/T2-N07.md`.
  Not done: a body half-through is not drawn at the twin (no clip / duplicate: fast things cross in a frame), C03 verlet
  ragdolls / C05 animals don't cross (not Rapier bodies), F04 has no `redirect` (the relaunched rock is a new id), the
  live view samples in screen space (low-res 256², fine at a distance).
  The task's one smoke (v806 + shader fix, `?bm=` = `portal a ahead 40 size 20; portal b sky; portal drop`): boots, no page
  / shader errors, rings + hole drawn (140 draws total, medium). Crossings themselves were not exercised in it.
- **T2-N07-b wormhole polish**. `god-portals/HalfThrough.ts`: run from `Portals.uiUpdate` (after every system posed its
  visuals, before PortalView): a root whose bounds (Box3 radius, cached 3 s) straddle an open disc gets its eligible
  meshes hidden via `layers.mask = 0` (restored at the next `begin`) and drawn as 2 pooled proxies (200): in place
  clipped by plane k = ring.slot·2 + side, and carried (x → c' + rel(x − c)) clipped by the twin's plane (side s of A
  maps to side −s of B). Clipped clones per (material, k), plain `clone()` (userData blanked during the copy, no
  onBeforeCompile: copying it could steal the original's shader refs), `renderer.localClippingEnabled = true`, warmed by
  2 zero-scale draws / frame (compile/compileAsync don't set the clipping state, so prewarm is useless for these);
  not warm yet = drawn whole. Your car / plane warm within `halfWarmDist` of a ring. Roots: `vehicle.object`,
  `planes.visual.root`, sky `tracked.visual.root`, `breakup.pieces[].object`, new `physicsBudget.meshOf(body)` (T1 hook).
  Skinned / instanced / ShaderMaterial meshes are left alone. Soft bodies: `softVisit` (fixedUpdate) handed to
  `ragdolls.portalPass` (T8 hook in ragdolls/system.ts) and `features.animals.portalPass` (T5 hook in Herds.ts):
  pelvis / particle 0 prev→now; returns a rigid Matrix4 + dv; clear pushed past |v|·dt so no ids / cooldowns are needed.
  Holes knock standing people in (`npcs.ragdollHit` 4 Hz), wake lying bodies, launch walking animals. Meteors: T4 hook
  `Meteors.redirect(id, pos, vel)` (free flight, same id, fresh trail) + a 0.12 s look-ahead so a rock hits a hole
  before the ground. Guillotine also `ragdolls.throwAt` + `animals.launchAt` in the disc. Fragment T2-N07-b.md.
  The task's smoke (bm = hole + `ragdoll here` + cows + meteor + `portal shut a`): machine at 93 % CPU, screenshot
  timeout before the scene; booted to driving, no page errors. Crossings still unverified in a browser.
  Follow-ups: walking animals only cross holes (not upright rings: walkers pass no velocity), proxies cast no shadow
  (the hidden original's shadow is gone while it straddles), a ring-size ratio ≠ 1 makes the carried half slightly off.

- **T2-N12 Shrapnel cam** (feature `src/features/shrapnelcam/`, name 'shrapnelcam', ids ['T2-N12'], slot postCamera order 90,
  `ctx.features.shrapnelcam: ShrapnelApi` {riding, boltedOn, last, ride(rule), hop(rule), end(), setBolted}; config
  `SHRAPNEL` = CONFIG.features.shrapnelcam; save {bolted, auto, level}). Camera side `src/camera/shrapnel/`:
  `Candidates.ts` (8-slot blast ring, merges blast+explosion within 0.4 s / 12 m; `gather` = sphere query ONLY_DYNAMIC
  after thawNear, collider handles collected in the callback and resolved after it; + C03 `ragdolls.flying?` (T2 hook in
  T8's ragdolls system/types: [id, pelvis, velocity]); `scoreAll` = cheap pre-score, predictor + visibility ray for the
  top 12 only; `Predictor` (real Rapier gravity, damping, ground every step, castRay every 3rd); `bodyKind` from
  breakup pieces / physicsBudget.meshOf name / collider tag; `hitName`), `Ride.ts` (the 'shrapnel' CameraOverride,
  cancellable false; own BodyInterpolator captured in `physics.onPostStep` (attach() in init); impact = velocity jump
  in a physics step (ignored the first 0.12 game s of a piece); chase = critically damped spring on the OFFSET from the
  piece; bolted = body pose × mount on the face most perpendicular to the velocity; side on 30 % of hops; castShape
  safety ball (ONLY_FIXED); 'shrapnel' time hold 0.3 / 0.6 long falls / 0.08 approach; 1 s impact linger;
  `keepAlive()` when a chain is queued), `Brackets.ts` + `Postcard.ts` + `shrapnel.css` (DOM, 0 draw calls), `Sound.ts`
  (wind roar loop, whoosh, thud). During a ride: `blockInput('shrapnel')`, `director.suspend('shrapnel')`, window
  capture listeners (keys / pointer / wheel; canvas or `.wk-look`), raw pad polling in uiUpdate, F08
  `forceGhosts('shrapnel')` during whips + bolted. Director (own): `DirectorOffer.overShot` (🎥 RIDE shows + runs over
  a running shot), `DirectorApi.lensCrack()`, `blocked()` = 'menu' while the override is 'shrapnel', `cancel()` only
  releases the rig when the override is its own. Commands `shrapnel …` (aliases shrapnelcam, ridecam), god items World
  → Camera, Codex T2-N12, fragment `public/endpoint/features/T2-N12.md`. The task's one smoke (bm script: spawn,
  explode, ride, hop, bolted, end): no page errors; it caught the Digit0 clash below.

- **T2-N11 Tilt** (feature `src/features/god-tilt/`, name 'tilt', ids ['T2-N11'], slot preVehicle, `ctx.features.tilt:
  TiltApi`; config `CONFIG.features.tilt` = `TL`; save `tilt` {horizon}). `Tilt.ts`: tilt VECTOR T (|T| = angle rad,
  direction = horizontal world dir gravity leans to; opposite headings pass through level) + critically damped spring
  in fixedUpdate (ω 3.5, rate cap 120°/s; `seconds` / LEVEL lower ω = 4.6 / s) → writes `CONFIG.physics.gravityDir`
  (new, add-only) which the **T2 hook in core `Physics.step()`** turns into `world.gravity = dir × |gravity|`.
  Waking: on every 3° of change + every 0.6 s while tilted: `thawNear(me, 600|350, 400)` + one `world.bodies.forEach`
  scan (sleepers in a near-first ring, woken ≤ 200 / frame; sliding count; fast positions; sky-ceiling / far damping in
  two Maps restored in slices) + a 220 m ball query on PROP|PARKED: fixed tagged `parkedCar` (≥ 12°) / `staticProp`
  (≥ 45°) → `props.topple(tag.id, downhill, 0.6–1.2)`, kinematic traffic → `traffic.wake` (≥ 22°). People ≥ 25°:
  `npcs.knockNearest(point 40 m UPHILL of you, n, 2)` (they start downhill), 40/s, cap 24/64/256. **T2 hook in C03
  `ragdolls/system.ts`** fixed step: y part of gravityDir scales g, x/z added to the particles. Towers ≥ 40° held 3 s
  (≤ 135°): D01 query buildings / structures within 500 m on the downhill side, nearest first, 1 / 0.6 s, ≤ 12: D03 owner
  `topple(dir)` → city lot `collapse topple <id> set <name> dir <deg>` → D01 impact 2/3 up the uphill face (same
  ladder as the portals' slice). Upside down → back under 60° = slow-mo 0.4 for 3.2 s + bigMoment 'tilt.rain'; the
  hanging field gets a slow random spin. bigMoments also 'tilt.avalanche' (once per tilt, ≥ 25 sliding) / 'tilt.tower'.
  Input: Digit6 is the Hive's REGISTERED split key (`when` armed) → ours is a raw window capture listener that yields
  while `features.hivemind.armed`; while 6 is down `game.blockInput('tilt')` (car / walker lose WASD + mouse), document
  mousemove movementX/Y + WASD/arrows nudge the target relative to the camera, wheel capture = presets, tap = level,
  Shift+6 = snow globe. Pad: raw `navigator.getGamepads()` View(8)+RB(5) while `god.power === 'tilt'` (POWER is blocked
  by our own blockInput, so we poll raw until release), left stick, double-tap level, +LT globe. `Zones.ts` (≤ 2
  cylinders, 10 Hz ONLY_DYNAMIC membership ≤ 150, persistent `addForce` applied as the DELTA from what we added last
  step: other systems' forces untouched; dust on the rim = the only marker). `Sound.ts` (groan + grind loops, creak,
  whoosh→thud), `Trackball.ts` (DOM, armed by menu cards on touch), `orientation.ts` (DeviceOrientation, iOS
  permission inside the toggle tap, calibrate on enable / on LEVEL). **CameraRig `setTilt(x,y,z, follow, ease)`** (own
  module + optional ICameraRig member): roll = atan2(g·right, −g·up) of the camera as drivers wrote it, unwrapped,
  eased, applied LAST in lateUpdate (both paths); guard: if cam.quaternion still equals what we wrote, no second roll.
  The tilt's uiUpdate calls `rig.lateUpdate()` too (no-op when the director already did). HUD: context ⚖ LEVEL
  (24, touch), chip ⊾ angle (tap = level). God items World → Tilt, Codex T2-N11, map action `tilt.here`, command
  `tilt` (alias tip), agent state, bookmark part. Fragment `public/endpoint/features/T2-N11.md`.

- **T2-N13 Petrify** (feature `src/features/god-petrify/`, name 'petrify', ids ['T2-N13'], slot postVehicle order 6,
  `ctx.features.petrify: PetrifyApi`; config `CONFIG.features.petrify` = `PF`). `Petrify.ts` (system): pulse = one
  `intersectionsWithShape` ball (QUERY groups, dynamic + enabled, nearest first, ≤ 400) then a real-time shell converts
  ≤ 48 / frame as it passes; convert = store type / linvel / angvel, sky plane → `skyTraffic.control(id, noop)` + pin
  (re-pinned every 60 s), fleet handle → `setAi('none')`, `setBodyType(Fixed)`, visual: sky root / breakup piece /
  G04 `sizeHandle.object()` / `physicsBudget.meshOf` / top-level pose match → material SWAP (Map of originals), else a
  CRUST mesh (fleet `instancingGeometry` × 1.03: fleet cars are instanced; else collider shapes merged). Collider
  flags OR CONTACT_FORCE_EVENTS + threshold `breakForce[mat]`. Merge (> 12 visuals, 1 s after, not Midas / sky):
  ctx.tasks slices → ONE position+normal mesh per group, originals get `hiddenMaterial()` (material.visible false: owners
  can't un-hide it), per-member vertex ranges collapse on shatter. Shatter queue (blasts, D01 hits by collider,
  damage.destroyed, contacts ≥ threshold; gold needs `goldHits` 2) → shards + fx (dust / mist / glassShards / sparks) +
  owner despawn via the size-ray `scalables()` registry, else `setEnabled(false)`; neighbours within crackGap crack.
  Thaw = crack material (uCrack per material) 0.4 s → restore everything, Fixed → stored type, velocities × thawKeep;
  frozen fireballs → `fx.blast` (source 'petrify'). Midas: player colliders get CFE (thr max(30 kN, 3 × weight)),
  contacts queue → convert into a running Midas group (30 s / 250 m), 2 / s. `validate()` 2 Hz: body removed (statue
  stays merged) / retaken (type changed: its meshes restored). Cap 12 groups (low 8, phones 6): the oldest shatters.
  `Materials.ts` (MeshStandardMaterial + onBeforeCompile: `vPetW` = world + uOrigin, defines PET_KIND / PET_CRACK;
  shared via sharedMaterial so owner disposes are no-ops), `Shards.ts` (4 InstancedMeshes, stable slots swap-remove,
  ballistic on game dt vs the burst's ground; real bodies `track(… bury)` with a proxy Mesh), `Fireball.ts` (ABSOLUTE
  record of explosion / planeExplosion, lump sculptures in 4 InstancedMeshes + a Fixed body of ball colliders),
  `Plaques.ts` (canvas atlas 2×4, one instanced billboard draw), `Sound.ts`. index.ts: god items World → Petrify, Codex,
  places provider `statue.<id>` (category custom), target provider word `statue`, map actions `petrify.here` /
  `petrify.thaw`, command `petrify` (aliases statue, stone), agent state. Key F6 (+ a capture keydown that
  preventDefaults F6: browser focus), wheel while F6 held, Ctrl / Shift variants; pad POWER when `god.power ===
  'petrify'` (raw D-pad / LT edges); touch `fire` slot 🗿 (priority 22, `armedTouch`). Fragment T2-N13.md.
- **T2-N13-b Petrify extras** (hooks marked `// T2 hook (T2-N13-b)`): **people** = C03 X06 ice held 1e6 s
  (`ragdolls.freezeWithin` + `npcs.freezePeople`, max `PF.peopleMax`) tinted by the new `ragdolls.petrifyTint` (applyIce
  uses it only when seconds >= 1e5, so X06 freeze bombs keep the ice look; `Body.iceHex` re-makes iceApp when the tint
  changes); release = `thawWithin(c, r, shatter)`. **Animals** = `animals.petrify?(c, r, hex)` / `unpetrify?(c, r,
  shatter)` (Herds: `stone` Uint8Array skips stepAnimal, hideP / patchP = the stone colour, saved in `stoneCol`;
  `launch()` un-stones first = any hit breaks it; `freeAnimal` resets). Ragdolls in AST.rag are skipped. Groups keep
  `cx/cy/cz/cr` (pulse sphere, shifted) + `people` / `animals` counts (empty checks include them); thaw / remove =
  quiet release, shatterGroup = release with 9 m/s + a shard burst. **`fx.clearNear?(c, r)`** (IFx optional, Fx.ts):
  kills attached fires, emitters (fuel patches by `patchPos`), flashes, crater cook-offs (`kit.douse`), shader
  fireballs (`FireballMesh.killNear`, CPU) and GPU puffs via a ring of 4 kill spheres (`uKill[4]` root-space xyz +
  r², `uKillT` born-before, +0.3 s for pending delays; decal material has `FX_DECAL` = scorch marks survive).
  **Me too** → `CameraOverride` owner 'petrify' orbiting your statue (`PF.meOrbit*`), ended on thaw / validate /
  carReset (`endMeOrbit` only clears the rig when ours is still current: onEnd nulls `meCam` when replaced).
  **Size ray**: `registerScalable` id 'statue' (order 5, anchored, heavy) at the bottom of Petrify.ts via module
  `live`: match = bodyMap member (not me / midas / thawing) or a frozen fireball body; `scaleGroup` scales about
  (g.x, ground, g.z): member bodies moved + `GenericShape` colliders (captured at group scale `gs0`), crusts / owner
  roots / the merged mesh via `scaleAbout`, `FrozenFires.scale` (lumps + ball colliders); an in-flight merge is
  aborted (all petrify tasks cancelled, vStart reset, merge again 1 s later). People / animals don't scale.
- **T2-N10 Size ray** (feature `src/features/god-size/`, name 'size', ids ['T2-N10'], slot postVehicle order 12,
  `ctx.features.size: SizeApi` {mode, setMode, fire, fireAt, sizeBody, me, reset, list}; config `SZ` =
  CONFIG.features.size). `Size.ts` (system): entries (≤ 24, phones 10; the next one BAKES the oldest) with a spring in
  LOG2 space (ω 9, ζ 0.5; reset ω 4.2 ζ 1) stepped with GAME dt (slow-mo slows the swell); generic visuals scaled every
  frame, colliders at 20 Hz (owners that rebuild bodies: 10 Hz, `heavy`); bottom anchor = GenericShape.lowest1 × (prev −
  s) (growth always up, shrink only near the ground); growth shoves neighbours (ball query on rebuild ticks, Δv =
  expansion rate × 1.4 ≤ 40); owner limits read back after setScale (the spring settles where it really is); grown
  (≥ ×4) bodies landing > 6 m/s → D01 impact r = 3 s + dust ring + boom (≥ 8 F02 ring, ≥ 12 hit-stop + director cut);
  first swell past ×8 = director cut + 0.9 s `holdTimeScale('size', 0.45)`; below ×0.05 = pop (owner despawn / sky
  remove / hidden + body disabled). `generic.ts` GenericShape: per-collider original shape + offset + mass (handles as
  plain numbers), in-place setters (cuboid / ball / capsule / cylinder / cone + round), convex rebuilt with setShape,
  mass m0 × s^2.2. `registry.ts` **registerScalable** (match / scaleOf / setScale ABSOLUTE / alive / despawn / bodyOf /
  objectOf / positionOf + radiusOf for body-less things / maxScale / anchored / heavy). `builtins.ts`: 'spawn' (my G04
  crates + dumb cars: new `Spawner.sizeHandle(collider)` → `Crates.byCollider` / `DumbCars.byCollider`, live
  `scaleBy(ratio)` keeping pose + velocity), 'fleet' (V01 `editorRescale`, velocity carried over), 'skyplane' (T7's
  X08-c `AirTraffic.rescale`, 50 kg–400 t), 'animals' (C05 herd `scl[i]` via T7's AnimalGrip), 'people' (C03
  `ragdolls.rescale`, a walking person is knocked with `npcs.ragdollHit`, the zap lands 0.35 s later on the nearest
  ragdoll). Visual finder for generic bodies: breakup pieces → sky plane root → `physicsBudget.meshOf` → top-level
  scene child on the body's pose (≤ 0.8 m + speed × 0.06, quaternion dot ≥ 0.96). `Look.ts` beam (additive open
  cylinder, ripple) + instanced fresnel shells (4) = 2 draws; `Sound.ts`. **ChaseCam `CHASE_SIZE.k`** (new export in
  my camera module) = your size (distance + height). Me: car `vehicle.setScale?` (asked T6), `control.active.setScale?`,
  hero: bigger = Atlas `grow('cine')`, smaller = `HeroSystem.setScale`; `modeChanged` forgets your size.
  Input: Digit5 raw window capture listener (yields to the Hive while armed and to Atlas in hero mode), wheel capture
  while 5 is down = mode, hold 0.6 s = continuous (whine), Shift+5 = reset all; pad POWER when `god.power === 'size'`,
  raw View + LT / RT = shrink / grow steps; touch context 📏 (priority 22, after any Size card; long-press = next mode).
  God items World → Size ray, Codex T2-N10, map actions `size.grow` / `size.shrink` (vehicle / plane / ship, beam from
  the sky), command **`sizeray`** (alias godsize), agent state `size`, fragment `public/endpoint/features/T2-N10.md`.
  The task's one smoke (bm: spawn bus, sizeray grow / set / shrink): booted to driving, screenshots timed out (machine
  77 % CPU): the scenario itself is unverified in a browser. It caught the `resize` alias clash.

- **B07 savanna** (moved from T3, landed v916; task proper v979+): def `src/terrain/biomes/defs/b07-savanna.ts` (pure
  `kopjeAt`, `escarpmentAt`, `lionRockAt` / `lionRockCell` (per 24 km cell), `savannaPlain`, `herdZonesInRect` (zones
  carry `path` = centre → bend → waterhole, ABSOLUTE)), builders `acacia`, `baobab`, `termite`, `lodge`; cluster
  `viewpoint` (thatched deck on stilts, `rimAccept` = escarpment high side 1.05–2.4 × half behind the edge, chance 0.05
  per chunk). Landmarks (W05, APPENDED to LANDMARK_TYPES after balancedRock, T2 hook in T3's sites files): `greatBaobab`
  (48 m, fells, models.ts `greatBaobab()`) + `termiteCathedral` (130 m, shatters, pad 60); savanna name set in
  `BIOME_NAMES`. Live `src/features/biome-savanna/` (feature `savanna`): `dustdevil.ts` (≤ 6, ONE InstancedMesh: tube +
  skirt + 56 debris tetrahedra animated in the vertex shader (`aDeb`, metre-sized: divided by the instance scale), lift
  field on bodies within 25 m + C05 `vortex`, `playerIn` flag), `sound.ts` (DevilSound: looped pink noise → lowpass
  rumble + LFO band-pass whoosh, panned by the camera right vector in uiUpdate; `gust()` on the car-grab rising edge +
  shake + vibrate + bigMoment 'savanna.devil'), the crossing (C05 `addHerd` with `path`, ford = background spiral
  search for a savanna river centreline, else a waterhole; column-at-ford poll 4 Hz (C05 `herds()` allocates), sweep =
  Rapier ball query of every dynamic body ≤ 40 t in the ford), waterhole gatherings (every 3 s: nearest herd zone ≤
  2.6 km, waterhole snapped to a real `lakesInRect` shore ≤ 1.5 km, a drinking herd + an arriving column, quality caps
  50/130/220, ≤ 2 live, wiped-out zones `spent` until you leave), herds stampede from D05 `wildfire.cluster` ≤ 3 km,
  Lion Rock = Y03 `features.boulder.spawn` on the dome's shoulder, released by any `damage.hit` near it. Commands
  savanna (status / go / ford / waterhole / escarpment / zones / herds / clear) / crossing / dustdevil / lionrock,
  places, target words ford / lion rock / waterhole. D05 hook: savanna grass fuel 1.2 (wildfire/fuel.ts).
  Not done (spec optional / other lanes): F07 tornado look for the devils, S02 bush airstrip by biome (S02 picks kinds
  by climate), scenario script (user rule: no scenario scripts).
- **B12 mushrooms** (moved from T3, landed v922): def `b12-mushrooms.ts` (ground style `mycelium` = GROUND_STYLES[12],
  shader branch `st == 12` in terrain/material.ts), builders `parasol` (small), `bellcap`, `shelf`, `puffball`;
  giant model `bellcluster` (registerGiantModel in the def) + rules `BELL_RULE`, `ELDER_RULE` (parasol × 1.7 = 450 m)
  marked `latest` (T2 hook in giants/gen.ts: a third pass after `late`, so B14/B19/B22 late rules keep their salts).
  Live `src/features/biome-mushrooms/` (feature `mushrooms`): `bounce.ts` (postStep: a fall stopped over a giant
  collider with restitution ≥ 0.85 and normal y > 0.7 → vy = min(60, 1.12·in + 4); player car + plane only),
  `spores.ts` (≤ 6 fog bubbles, 1 draw), puffball scatterIntercept + chain via `scatterNear` → small D01 explosions,
  cap slam on `giantFall` (kind parasol) + the next `giantImpact`. Commands mushrooms / capgarden / elder / puffs.
  **B12 task proper (v987+)**: landmarks `fairyRing` / `mushroomArch` / `sporeHollow` (models in my own
  `src/terrain/sites/b12Models.ts`, spread into LANDMARK_MODELS + 3 types APPENDED in landmarkTypes.ts + 'mushrooms'
  name set; T2 hooks; def landmarks weights 4/4/3 + lanternSpire 1; rule bounce 0.92 → caps are trampolines,
  breaks 'shatter'). `FAIRY_BELLS` = model-space bell tops (commands drop cars on them; yaw about +Y: world =
  (x cos + z sin, −x sin + z cos) × scale, see `lmPoint`). `SHELF_RULE` (giant 'shelfstair', latest, accept =
  the fungus-cliff contour band of mushroomHeight, slope 4) = 70 m stumps with 6 bracket decks. `boing.ts`: ripple
  rings (1 instanced draw, real time) + synthesized boing (pitch × 1.07^hop) + shake + bigMoment 'mushrooms.hop'
  + apex slow-mo (hold 'mushrooms.apex' 0.35 for 0.9 real s on car rebounds ≥ 36 m/s; released on carReset /
  dispose). Medium+ `blast`s in the forest → a spore cloud. Shattered mushroom landmarks (giantImpact + giants.get
  state check) → spore burst, a Spore Hollow pops the puffballs round it. Commands `fairyring`, `mushroomarch`
  (`arch` is relief's!), `mushrooms hollow` = the landmark first; places Fairy Ring / Mushroom Arch / Spore Hollow;
  target words 'fairy ring' / 'mushroom arch' / 'spore hollow'.
  Hooks: `giants/build.ts` lathe colliders = convex hull of the revolved profile (was a drum at the apex height: cars
  floated ~40 m over cap rims; thin < 1 m lathes keep the drum); `plane/breakup/Breakup.ts` `isCapTop`: a < 25 m/s
  hit on a bouncy cap top is surface 'other' (no building crash: the plane skips).
  Not done: low-quality static veins / gill glow off > 2 km (perf-neutral), scenario b12.mjs (user rule).
- **G10 time & weather** (moved from T3, landed v930): `src/features/timeweather/` (feature `timeweather`): overrides
  `time` and `weather` (builtins, override: true), `timespeed`, `mood`, `eclipse`; god items tab 'time' section
  "Time & Weather" (slider / lock / speed / weather / mood / eclipse / golden / auto); `presets.ts` registers
  `bloodRed` + a fallback `eclipse` (only if none exists at init: F16 replaces by id). New WeatherKinds blizzard /
  thickFog / hail (contracts, Settings hook, CONFIG kinds with `thick`, `thickVis`, `gripMax`, `hail` params,
  Weather.ts NEXT + blending, skyOverride.effectiveWeather copies them, Environment visibility + `precip.setHail`,
  Precip.ts hail = short pellets that bounce in the vertex shader off `uGroundY`). Eclipse shadow = `ECLIPSE_UNIFORMS`
  in world/env/wet.ts (every patchMaterial surface incl. terrain ground). Settings dayLengthMin min 0.2 (T1 hook) and
  Clock.advance min 0.2 min.
  **G10 task (v970)**: round sun / moon dial `timeweather/Dial.ts` + `dial.css` = a G01 card widget
  (`src/features/god/widgets.ts` `registerGodWidget(itemId, mount)`: GodView mounts it on that slider card, card class
  `gc-wide` (desktop: whole row; phone: span 2 cols × every explicit row), rank 0 in its section, widgets refreshed
  EVERY frame from `refreshLive`, `range.dataset.nudge` = per-press step for keys / pad (dial 15 min), `format` for
  the value output). Drag = direct `item.set`, tap / quick chips = `sweepTo(h, s)` (shortest arc, eased, real time,
  `uiUpdate`; a direct setTime cancels it), wheel ±15 min. Command `time <h> sweep [s] [lock]`. Env hooks (T2 hook
  (G10) in Environment.ts): env map ≤ 2/s on REAL time while setTime was called in the last 0.6 s (`scrubAt`,
  `envRealAt`); clouds.update dt × √speed (≤ 12) while the clock runs (timelapse clouds race). B08 arctic def got
  weather odds with `blizzard: 6` (T2 hook). Eclipse front also emits `npcStartled` level 0.3 (murmur, no screams).

- **B12-b cap-top village + spore station** (`src/features/capvillage/`, feature 'capvillage', ids ['B12-b'], slot
  postVehicle; T3's B12 module is untouched). Sites: parasol giants 215–320 m whose `hash32(num)` share < 0.4 (seeded,
  same every visit; commands adopt the closest-to-262 m one into `forced` when none qualifies). Yaw / scale from the pure
  `giantSite(parseInt(id, 36))` record; cap frame from the W04 parasol model (cap centre model (8, 222, 0), dome
  profile in `geo.ts capTop`). One live village + station within 2.6 km (dropped > 3.3 km, kept while wrecks move,
  `pinT` grace after a command build). `Village.ts`: wooden deck = lathe rings + trimesh collider 1.4 m over the dome
  (restitution 0: B12's bounce ray hits it first → no trampoline on the deck), huts = 4 shared InstancedPools
  (`HutPools`: walls vc, windows glow, roofs vc + instance colour, trims) + per-hut cylinder/cone colliders on one fixed
  body + a D01 destructible each (destroyed → `collapse`: roof + walls become 2 dynamic bodies). `giantFall` of the
  site id → `fall()`: deck/props hidden + splinters, huts skid downhill (lean, slideAcc) then go over the rim with
  collision groups NONE until < 45 m AGL (they would rest on a non-moving cap collider otherwise), thud = planks +
  spore dust + crush, rubble pile after 35 s. D01 destructibles are unregistered in `update()`, never inside D01
  callbacks. `Station.ts`: lab/glow/pad/padGlow meshes + tanks InstancedMesh (5 draws), fixed body, lab + 3 tank
  destructibles (tanks `explodes`, owner = their own tuple so the lab blast hits them), Spore Lift = car within 6.5 m
  of the vent → ballistic solve onto the plaza (apex raised until the rim is cleared by 22 m) + one-shot cushion.
  Glow material = one MeshBasic (vertexColors, toneMapped false), colour ramped by uNight. Commands `capvillage
  go|lift|fly|station|fell|smash|status`, places, target words, god items (World → Mushroom forest), Codex B12-b,
  fragment `public/endpoint/features/B12-b.md`.

- **T2-N15 Sky roads** (feature `src/features/skyroads/`, name 'skyroads', ids ['T2-N15'], slot postVehicle,
  `ctx.features.skyroads: SkyRoadsApi` = the system itself (never return a wrapper from create(): Game overwrites
  `ctx.features[name]` with the returned system); config `SR` = CONFIG.features.skyroads). `Path.ts` (pure: RoadSpec =
  ABSOLUTE ctrl + optional rolls + raw flag + elements (loop / corkscrew / gap / boost at a fraction) + ending
  (kicker / wall / into) → RoadPath: samples every 4 m, up per sample, flags F_*; loops are inserted (the rest of the
  road shifts 15 m sideways), corkscrews and gaps reshape base samples, gap lip / landing from the ballistic of a
  design speed √(gL / sin 2α)). `Road.ts` (40 m segments = streamed trimesh via `colliders.addStatic` + one D01
  sphere destructible each (noTarget, resist impact 0.15); pylons every 60 m under 300 m AGL (InstancedPool +
  streamed cylinder + D01 box), sky hooks above (additive instanced beams); 1 km chunks = ONE draw each incl. the rail
  glow (emissive via vertex attr `aE` in the deck material's onBeforeCompile, chained before `env.patchMaterial`
  'road'); flip-in = per-vertex reveal time `aT` + pivot `aPv` on `SKY_CLOCK`). `Grip.ts` (findDeck with a hint +
  rationed full scans, press = g × (assist + max(0, −U.y)) on steep / inverted / loop decks, loop top-up, lane hold
  when U.y < 0.5, roof → deck; traffic `steer` sets linvel along T at 30.5 m/s + angvel nose/roof). `Destruction.ts`
  (queued breaks (D01 callbacks), 3 slabs + 2 rail bars tracked with `bury`, neighbours hinge = kinematic body +
  own trimesh + own mesh about the far joint, 35° in 1.2 s, load 4 s → breaks; pylon down = V sag of the two
  segments at its joint). `Paver.ts` (car: steerable head 30 m ahead, W/S pitch, A/D yaw + bank, flattens near the
  ground, path rebuilt every 3 samples; plane / other: real path 2.6 m under you, roll unwrapped, 40 m lag buffer;
  release = kicker via `refreshTail`). `Painter.ts` (own modal on G05 BrushCam 'skyroads', drag → points at the
  brush height, keys 1–4 elements, mouse release builds / touch = 🛣 Build button, pad raw polling). `Code.ts`
  (`sr1.` varint codes; paved roads keep every 3rd point → spline). `Presets.ts` (tower / loops / drop / bay /
  spiral from your pose; tower = `findTarget(['tallest','tower'])` + `aimAt`). Input: F9 registered (`skyroads.pave`,
  hold) unless `?featuretest` (T1's test feature binds F9 there), Shift / Ctrl+F9 + Delete raw window listener, pad
  POWER when `god.power === 'skyroads'`, touch fire-slot 🛣 (priority 21, visible when armed from the god menu).
  Extras: sky-traffic planes within 10 m of a deck (5 Hz sweep) → `markHit` + break; off a kicker > 25 m/s → time
  hold 'skyroads.launch' 0.4 for 1.3 real s + bigMoment. Commands `skyroad …` (alias skyroads), map line actions
  `skyroads.line` / `skyroads.coaster`, bookmark part (`skyroad load <code>`, codes parsed from `raw`), Codex T2-N15,
  fragment `public/endpoint/features/T2-N15.md`. The one smoke (bm: preset tower, traffic 6, break): boots, no page
  / shader errors.
  Not done: pad LT+POWER presets (presets are in the god menu: Ctrl+F9 opens World), the pad stick does not pitch the
  head (triggers do, via throttle / brake), hinge shadows use the plain depth material (a flipping segment's shadow
  pops in whole), traffic has no V01 `followPath` (our own steering), "into" ending does not trigger D03 collapse
  itself (the car / D01 impact does).

- **T2-N14 Pocket planets** (feature `src/features/planetoid/`, name 'planetoid', ids ['T2-N14'], slot preVehicle,
  `ctx.features.planetoid: PlanetApi`; config `PL` = CONFIG.features.planetoid, kinds table PLANETS: pebble R 250,
  town R 600, twin R 400 + moon R 120 at 1.4 km). The planet floats at a FIXED remote spot (PL.ax/az = −15360, 30720,
  multiples of 128), centre LOCAL y = 600 + R (every surface y > 0). `Planetoid.ts`: enter/leave = one G02 warp with
  `beforeAnchor` (as flat worlds; foot/hero arrive `as: 'car'`), QueryOverride reused from flatworld/queries.ts
  (heightAt = top of the sphere where the vertical hits it; when the FOCUS (player) is near the planet and below
  C.y − 0.15 R it answers −1e4, far away = the top: arrivals), orbit assist (captured at 0.7–1.5 × circular speed when
  > 12 m up or just off the orbit kicker; eases to circular + climbs to PL.orbit.alt; brake = retro burn), the moon
  launcher (velocity from a shooting search over elevation × speed with both gravities), orbit line (1 Line),
  parked fleet cars (spawnable `fleet.random` + the G06 handle's `setPose` = radial pose), `modeChanged` to a walker
  → `control.become('car')` + toast, SECTION_RANK.world['Pocket planets'] = −2 while on a planet, the 🪐 chip opens
  god World. `Planet.ts`: icosphere (subdiv per quality), 12 Voronoi plates by face centroid, each = surface + walls to
  the centre (rock → magma colours, aGlow) + road ribbons (smooth driving surface, also in the collider) → one mesh +
  one KINEMATIC body with a trimesh (FIX_INTERNAL_EDGES, plain fallback) at the centre; kickers = convex hulls on their
  plate; lamps + houses merged per plate (houses: cuboid colliders on the plate body + D01 sphere destructibles,
  destroyed = collider off + mesh rebuilt + D01 debris burst); lake water shell; Twin's moon (one kinematic body, 3
  houses). `shape.ts`: surface radius = R + Σ seeded plane waves, flattened on roads (equator, meridians x = 0 / z = 0),
  plaza (north pole) and lake. `mesh.ts`: ONE shared material (sharedMaterial 'planetoid.surface', vertex colours, flat)
  with aGlow: > 0 seam glow × uSeam (lava), < 0 always-on emission (lamp heads, lit windows) + a SHADER CORE LIGHT
  (uCorePos / uCoreI, lambert from the core) instead of a scene light. `Gravity.ts`: world gravity off through
  `CONFIG.physics.gravityOff` (T2 hook in core Physics.step), forEachActiveRigidBody → one impulse per dynamic body
  (g (R/r)², × gravityScale × G09 scale), tether drag beyond 3 km, ring tagging (≤ 64, flatten into `ringN`, drag,
  re-entry trails on pooled dummies ≤ 8, small blast on a sudden stop). `Ring.ts`: 1500 (phone 600) instanced
  tetrahedra on Kepler circles (matrices written by hand), seeded by every explosion / planeExplosion within 3 R.
  `Crack.ts`: rumble → burst (plates drift, kinematic, decay 8 s, spin; core ball collider on; 12 seam buildings break;
  flash + F02 airOnly shell + slowMo + bigMoment) → reform (ease-in 3 s) → slam (F02 shell, D01 'shake' rings,
  hitStop). `MapView.ts` + **T2 hook `mapHooks.view`** in `ui/map/live.ts` / `MapRenderer.render`: the disc map.
  `Sound.ts`: hum, rumble, crack, pull, slam, whoosh. **Shared Earth switch** `src/features/flatworld/earth.ts`:
  `suspendEarth(ctx, on)` (saves Earth's hour + sky density on the first suspend, returns the hour on resume),
  `registerOtherWorld` / `activeOtherWorld` / `dropOtherWorlds`: FlatWorld's `leave` / `restoreEarth` / `reset`
  delegate to an active other world when flat is off (so `earth`, G02 teleports, Game's R and `leaveFlatWorld` work on
  planets), and each world's warp drops the other with `dropForSwap()` (Earth stays suspended, the Earth pose carries
  over). **Camera** (mine): `src/camera/UpFrame.ts` + `CameraRig.setUpFrame(owner, up|null, centre, pull)`: car views
  run in a VIRTUAL frame (CarFrame rotates pos / quat / vel about the planet centre by `qi`, the rig writes
  `q × pose` back in writeCamera before shake; `q` parallel-transported, eased 0.25 s; Occluder casts its ray in real
  space, clampAboveGround is skipped, ChaseCam × `pull`; the death cinematic target goes virtual); planes /
  characters get the horizon roll (applyTilt with −up). **T6 hook** `PlayerVehicle.setUp(v)` (air auto-level ray +
  landing normal, upY for upside-down / Flip prompt; told T6). Tilt refuses on planets (set / globe / zone).
  Smoke (v1039 code): `planet pebble` placed the car at (0, 1100, 0), no page errors (the shot caught the warp cover:
  machine at 98 % CPU). Fragment `public/endpoint/features/T2-N14.md`, Codex T2-N14.

- **T2-N18 War table** (feature `src/features/god-wartable/`, name 'wartable', ids ['T2-N18'], slot postCamera order 30,
  `ctx.features.wartable: WarTableApi`; config `CONFIG.features.wartable` = `WT`). Camera `src/camera/TacticalRig.ts`
  (CameraOverride owner 'wartable', rawFov 35°, pitch 50→75° over log height 200 m–6 km, idle drift, sway, `impact`
  = the ground anticipation shot blended in; the rig calls its `shift()`, `onEnd` ≠ 'done' → leave). `Table.ts`
  (system: End / pad View+B (`WARTABLE` chord, T2 hook in Input.ts + padMap.ts) via action `wartable.toggle` (ui);
  `blockInput('wartable')` + raw window-CAPTURE keydown / wheel / pointer listeners (keyups pass through so nothing
  sticks), raw pad (firstPad), touch pan / pinch / twist / long-press box; picking = projected unit screen points +
  physics ray / ground march; groups 7–9; Sync countdown; go cam (Space, auto at 0:02 with ≥ bigOrder units);
  first-contact slow-mo hold 'wartable.impact'; planning hold 'wartable' 0.6 while the sheet / pad radial is open;
  focus override = look point leashed 220 m to the player + `colliders.setFocusExtra([look])`; PhotoGrade instance
  'toytown' + tilt (not phones / low); `#ui-root.wt-on` hides the HUD; map stroke overlay (order lines, 2 Hz)).
  `Units.ts` (4 Hz gather: fleet.near, skyTraffic.all, ships.list, clones.centreOf, traffic via the T2 hook
  `TrafficApi.forEachCar` (per frame positions, one stable callback)), `Orders.ts` (Order + Mover; cars: fleet
  'cruise' AI with `heading` / `speed` written duck-typed every fixed step (≤ driveCap round-robin), `pinned` while
  ordered, A* through `nav.ensureGraph` in ctx.tasks (≤ 4/call, ABSOLUTE routes, no shift needed), stuck → reverse,
  kamikaze turbo impulse; traffic cars are `take()`n (T2 hook) and respawned as fleet defs (TAKE_DEF); planes via
  `skyTraffic.control` (own flyer: turn-limited, dive line, loiter circle for Sync); ships `ships.ram`; clones
  `clones.orderAt` (added to ClonesApi + `Army.centreOf`)), `Overlay.ts` (rings / dashed ribbons / marker pillars:
  3 InstancedMesh, depthTest off, noOriginShift, rewritten per frame), `View.ts` + `wartable.css` (DOM outside
  #ui-root), `Sound.ts`, `index.ts` (command `wartable` aliases wt / rts, god items World → War table, Codex,
  map actions `wartable.here` / `wartable.send`, agent state). Endpoint fragment `public/endpoint/features/T2-N18.md`.
  Decisions: leaving the table KEEPS running orders (each unit returns to its owner when its order ends: rammers
  'none' after 5 s, formation 'parked', planes back to their pilot); `wartable release` / unload = restore now.
  Right-click ground = formation move, building / unit = attack. Become = despawn the fleet unit, `control.become
  ('fleet.<def>')`, then `control.place` at its pose; sky = `skyTraffic.board`. Ships can't be become'd from the table.
  With the table down, a sync order ≥ bigOrder asks the director (`request` predictedAt) ~4 s out. Not smoke-tested
  (build-don't-test).
- **T2-N17 World clipboard** (feature `src/features/god-clipboard/`, name 'clipboard', ids ['T2-N17'], slot postVehicle
  order 14, `ctx.features.clipboard: ClipboardApi`; config `CB` = CONFIG.features.clipboard). `Scan.ts` ScanJob (ctx.tasks,
  ≤ 2 ms slices): scene walk (skips owners env / vehicle / fx…, names water / sky / smoke…, transparent / additive /
  no-depthWrite materials, skinned meshes, non-instanced 'terrain' tiles = replaced by the ground skirt), Mesh /
  InstancedMesh (instance bounds centre inside) / BatchedMesh (`_instanceInfo`), the world's FACADE instances (geometry
  with `aStyle` / `aExtra`: unit box → floor bands + lit windows, glow in aCol.a), Sutherland–Hodgman clip on the box
  faces for triangles > 6 m, longest-edge bisection to < 0.9 cell; skirt = groundHeightAt grid (≤ 100²) + strata walls
  + flat bottom (aCol.a = 1 is the SOIL marker: solid mass, no glow); decimate smallest-first; cells ≤ 600 (phones 200),
  cell = max(4, longest/40, ∛(volume/maxCells)). Clip geometry: position + Int8 flat normal + aCol RGBA8 + aChunk Uint16.
  `Look.ts`: a paste = ONE mesh (clip geometry, at the origin, noOriginShift) through a per-paste RGBA32F texture of
  chunk matrices (4 texels per cell, texelFetch in the vertex shader; standard + custom depth material, shared program
  'clipboard.paste.1'); reveal clip plane + scan glow; ghost / hologram additive ShaderMaterial. `Paste.ts` Pastes:
  compound body of ≤ 64 coarse boxes (setMass per collider → Rapier COM), CFE threshold min(1.5 MN, m·100), breaks by
  Δv of the body or the speed of a dynamic rammer, D01 `register` (kind structure, onHit), `damage.destroyed` nearby,
  `breakAll`; queue with per-cell `qd` flags, clustered detaches (2³, 4³…) when more cells are due than
  min(perFrame, debrisBodies − awake chunks); connectivity flood → islands; big landing (> 25 m/s) = scheduled cascade
  + the rest keeps 55 % of its fall (hits again: floor by floor) + topple angvel, hit-stop / bigMoment / dust / crush
  apply (sourceRef = Pastes = the pastes' own owner → skipped) / explosionEx (> 5 kt); settled chunks just stay in the
  paste mesh (frozen / Z05-removed bodies leave their matrix = static rubble, no collider). `Clipboard.ts`: Insert
  action (Shift = ghost / place, Ctrl = stamp, plain with ghost = flip), raw wheel / R (capture keydown while Insert is
  held, R ≠ reset) / Esc / pointer capture listeners, pad POWER (`god.power === 'clipboard'`), touch taps (NDC aim),
  autoBox (D01 handle OBB → dynamic body colliders → building / prop collider → 60 m cube), cut (city lots:
  `world.setBuildingHidden` + their 'building' colliders disabled, restored on a full `damage.restored`; other D02 sets
  `cityDamage.collapse`; D01 pushBody / bodies → size-ray `scalables()` despawn; else kill; ground → terrain 'caldera'
  (W06 knocks the scatter down itself)), stamp line, recipes (bookmark `clip copy box ax ay az w h d`, scanned within
  700 m), tray of thumbnails (left edge column), chip. `Thumbs.ts` (128 px RT + readPixels → data URL, not an atlas).
  index.ts: god items World → Clipboard, Codex, map actions `clipboard.paste` / `clipboard.copy`, command `clip`
  (alias clipboard), agent state, bookmark part. Fragment `public/endpoint/features/T2-N17.md`. The task's one smoke
  (bm: clip copy ahead 60; clip paste … alt 150): boots clean, the clip + its thumbnail showed in the tray.
- **T2-N16 The Void** (feature `src/features/god-void/`, name 'void', ids ['T2-N16'], slot postVehicle order 9,
  `ctx.features.void: VoidApi`; config `VC` = CONFIG.features.void). `Shapes.ts` VoidShape = capsules {a, b, r target,
  cur live} ABSOLUTE + SDF (`sdf` live / `sdfTarget`), `sdfAll`, `voidAt`, `packVoids` → `uniforms.ts` (PURE: RGBA32F
  256×2 data texture of LOCAL capsules + 16 box/info vec4s, `uVoidN`; GLSL `gcaVoid()` + the discard / rim-band block).
  **T2 hook in T3's `world/env/wet.ts patchMaterial`**: kinds 'road' + 'ground' get the chunk (discard inside, sparkly
  violet band 1.6 m outside, screen-door crumble × glow). `Shaft.ts`: per void ONE group (noOriginShift, placed at
  anchor − origin every frame): walls = every capsule's outline sampled every 2 m, kept where OUTSIDE the union of all
  voids (bisected at crossings), extruded to rimMin − 600 (attr aWall = metres along, depth); floor quad = starfield;
  `Mouth` (disc + glow ring). `Looks.ts` shared ShaderMaterials 'void.strata' / 'void.stars' (by VIEW DIRECTION:
  bottomless) / 'void.glow' (additive rings), warmed at init. `Fall.ts`: 10 Hz broadphase AABB per void
  (`collidersWithAabbIntersectingAabb`, thawNear while glow > 0.5), swallow = colliders lose the G.WORLD filter bit
  (F13 sinkhole trick, NOT the spec's contact-filter hook: no T1 Physics edit, no per-pair JS callback), player =
  `vehicle.groundless(true)`; free fall (damping 0) under 80 m, steered back inside when drifting under the rim, at
  600 m: sky mouth (stored per body, ABSOLUTE) or setEnabled(false) / requestReset; heal pop (< 2 m under ground →
  +1.2 m, 3 m/s up). `Void.ts`: system (input Delete / POWER / touch 🕳 fire slot 22, wheel widths, raw D-pad while
  POWER held, rub = capsule every 4 m, `rubJob`, open/heal animation, hungry fingers (downhill-leaning, ≤ 4 prims/s),
  4 Hz knock (traffic `dropCars`, `npcs.ragdollHit`), trees `terrain.blastTrees` when a capsule finishes opening,
  statics 3/s (cityDamage lots: 3×3 footprint share ≥ 35 % → `collapse topple <id> set <set> dir <deg>` command, else
  `damage.apply` impact), director bigMoment (≥ 5 in 3 s, towers 0.9), rim cam override 1.5 s, hit-stop first player
  fall, map overlay (one stroke per void, NaN pen lifts), chip, red edge pulse near hungry rims, carReset → move out of
  the void). `Debris.ts` (desktop): trails (≤ 64 instanced additive boxes along velocity) + rim crumble rocks (72
  instanced, ballistic, shifted on originShift). `Sound.ts`. `hook.ts` (PURE `VOID_HOOK` {n, falling, insideLocal}).
  Hooks: T6 `fleet/FleetVehicle.ts` predicate (wheel rays skip WORLD for falling bodies), T6 `PlayerVehicle.killFloor`
  (groundless + falling → hardStop, not ground − 60), T8 `ragdolls/system.ts hAt` (−1e4 inside a void), mine
  `camera/Occluder.ts clampAboveGround` (no ground / sea-level clamp inside a void: the chase cam follows the fall).
  Delete in my Sky roads still wins when aiming at a road. Fragment `public/endpoint/features/T2-N16.md`. The task's
  one smoke = a plain boot (checks the wet.ts chunk + the 3 warmed void shaders compile).
- **T2-N16-b Void, second pass** (`god-void/Extras.ts`): `ActorFall` (walker / hero = no body: entering a void near
  the ground = onSwallowed(player) + rim cam (target = `control.active.focus`), at depth + 5 → `control.place` at the
  sky mouth (walker: enterWorld 1 km up → skydive), else requestReset), `ScatterHider` (terrain `scatterChunk` /
  `scatterHide` of every instance with sdf < -0.3, 2 chunks / frame round-robin then 0.4 s rest, keys per void →
  `scatterUnhide` in removeVoid), `RimSlabs` (W06 `addModifier({kind:'slab'})` on a prim's rim facing the shaft when it
  finishes opening: ≥ 0.8 s apart, 45 %, ≤ 24 per session (the 96-mod pool is shared and has no single-remove: slabs
  stay as scars after heal), not in city / airport bounds; v.dirtyMesh so the walls follow). `VOID_HOOK.erased(c,x,z)`
  (fixed WORLD collider + x/z inside) / `ground(g,x,z)` / `voidKeep(x,z)` (shared no-alloc castRay predicate).
  Hooks (all `// T2 hook (T2-N16-b)`): `walk/Walker.ts surfaceAt` (-1e4) + `roofBetween` predicate, `skydive/Skydive.ts
  clearanceBelow` (no ray inside), `hero/Controller.ts floorAt / waterAt / keep`, `hero/HeroCamera.ts`, `bikes/BikeCam.ts`,
  `heavy/MachineCam.ts` (groundAt + pull-in ray predicate). Bikes / machines are fleet bodies: Fall.ts already swallows
  them (pH is only the car), the fleet wheel predicate does the rest. Phone: chip `pointer-events:auto` → `openSheet()`
  (widths / hungry / sky / heal / all). Bookmarks + G06 layouts: `void load [hungry] ax:az:bx:bz:r …` per open void
  (`bookmarkLines()`), layout part registered via `editor/Library.registerLayoutPart`.

- **T2-N21 Sky lens** (feature `src/features/god-lens/`, name 'lens', ids ['T2-N21'], slot postVehicle order 16,
  `ctx.features.lens: LensApi`; config `LC` = CONFIG.features.lens). `Lens.ts` (system): phases off → in (2 s glide from
  L × 3.5 km) → up → out / shattered; L = `GLOBAL_UNIFORMS.uSunDir` (night: `env.clock.moonDir` duck-typed, cold);
  lens centre = focus + L × min(3.2 km, 1200 / L.y); focus LOCAL follows the crosshair (lag 0.25 s, ≤ 120 m/s) ALWAYS
  while up (bokeh spot to line up) unless a job / `burn at`; jobs: hold (map "Burn here") and line = [x, z, pen]
  triples (pen-up travel 4×, the focus IS the pen: no lag; moving pens get rate ≥ 5·speed/w so one pass marks).
  Kinematic body + cylinder collider (G.WORLD member: bullets / planes hit it; my aim / beam rays skip its handle) +
  D01 'glass' destructible (hp Infinity, own HP 3000, onHit → craze / shatter ≥ 800; skips source 'lens*'). 20 Hz
  `burnTick`: per beam a ray from 30 m under the lens to the ground focus (BEAM_HIT groups): first hit > 2.5 m above
  the ground = structure (D01 'beam' capsule along the beam, Needle length 32 m). Planes: sky traffic + your plane
  within the cone burn (`skyTraffic.damage` / `breakup.damagePart`, worst near the focus), within 16 m of the disc =
  markHit + shatter. Shatter: `Panes.start` + ring + flash + `bigMoment` 2.0 + `holdTimeScale('lens', 0.3)` 1.5 real s.
  `Heat.ts`: dense arrays + Map key (ABSOLUTE 4 m cells, swap-remove < 0.05, decay 3 %/s, ≤ maxCells), per-surface
  thresholds via `world.surfaceAt` (cached per cell), prism colour rules, cold rime, cars via `damage.query(['vehicle',
  'trailer'])` → 32-slot HotCar ring → smoke / `fire.ignite` + fuelFire / cook-off = `damage.apply` explosion with
  `target: h` (fleet explodes itself), chain ≥ 3 in 8 s → `director.cut`. People: `npcs.hear` + small D01 'fire'.
  `Marks.ts`: ONE InstancedMesh ring buffer (plain scene child: core shifts it), aMk kind / birth / heat / seed → the
  shader cools glows (no CPU per frame). `Shatter.ts` `Panes`: the lens IS 60 (phones 24) annular-sector instances of
  one InstancedMesh (aP0/aP1 polar params, biconvex profile in the VS); intact = rest matrices under the lens pose;
  shattered = own ballistic + drag + flutter sim (NOT Rapier bodies: 1.2 km falls tunnel heightfields), staggered
  ground / roof ray checks, landing = shards + dust + D01 impact + glass mark. `Looks.ts` 4 draws (panes, beams =
  InstancedBufferGeometry of cone + core billboard + ground disc, 20 slots: 0–6 beams, 7–18 pane caustics, 19 ring;
  motes Points; marks). `Writing.ts` stroke font → `lens write <TEXT>` (burn-in; text parsed from `raw`). `Sound.ts`.
  Input: NumpadDivide action `lens.use` (tap = summon / dismiss, Ctrl = mode, hold 0.3 s = burn), raw left mouse on the
  canvas while up (weapons fire too: accepted), wheel capture while burning (Shift intensity, Alt prism radius), pad
  POWER when `god.power === 'lens'` (raw D-pad), touch fire slot 🔍 (22) + chip (tap width, long-press prism). God items
  World → Sky lens, Codex, map actions `lens.here` / `lens.place` / `lens.line`, command `lens` (alias skylens), agent
  state. Fragment `public/endpoint/features/T2-N21.md`. Not smoke-run (build-don't-test).
  Not done (follow-ups): heat-shimmer screen pass (no `env.setHeatHaze` yet), sand glass W06 dish (the 96-mod pool is
  shared, no single remove), Moon Prism grip × 0.5 / frozen fountains (no surfaceAt override hook), lens flare on the
  reveal shot, meteors passing through the lens don't shatter it unless they blast within 200 m.

## Gotchas
- Car body panels are single-sided (FrontSide paint): from below / behind, a raised hood is invisible. Keep any
  camera on the paint side of a swinging panel.
- Python edits on this Windows box: `open(p, 'w')` writes CRLF. Always `open(p, 'w', encoding='utf-8', newline='')`.
- A freeze stops `wait` (the agent's clock is game time): `bullettime freeze N` (real seconds) exists for scripts.
- U01's pad map puts SPECIAL3 (lights / gear / forms) on d-pad ↑ and WHEEL on d-pad ↓ in most modes: raw d-pad
  speed stepping outside a modal would double-fire, hence the modal pad sheet (decision F08-b).
- Until U01: View is a legacy pad `reset` edge, so pad SLOWMO (View+←) also resets the car; Z00 chord bindings claim
  their base button (SLOWMO claims raw d-pad ←: legacy car lights / plane engine 1 on the pad are dead). The ?agent
  build still binds K to its freeze: SlowMo detects it (`agentOwnsK`, sniffs the agent's onKey source for KeyK) and
  leaves keyboard K to the agent; self-heals when U01 moves the freeze to F4. MissileSystem's K (NUKE CAM, a window
  capture listener) still fires next to bullet time until U01.
- Game.handleTriggers drops every core trigger while any `blockInput` owner is on (T2 hook, G01). Before that hook,
  pad Y / D-pad / RB / Menu fired explode / barrel rolls / engines / pause behind menus. Continuous input is zeroed by
  `input.enabled` anyway.
- Event payloads of other lanes (`blast`, `meteorImpact`, `bigMoment`, `detonate`) are read duck-typed and never
  declared here, so the owners' module augmentations can't clash.
- Headless smoke on this Windows box: an idle/locked session lets Chrome mark the page hidden (occlusion): screenshots
  time out, or the loop stops without ?agent's worker clock. Asked T1 for the Chrome flags.

- G01 keys: the menu's window capture listener is registered in init(), AFTER the Agent's / MissileSystem's capture
  listeners (constructed earlier): ?agent latches typed letters as holds (they only act once input is unblocked).
  MenuNav (UI) is private to UI.ts, so the god menu has its own geometric nav instead of the `Screen` interface.
- G02: a car can't be placed in the air through `control.place` (the vehicle's reset + terrain-ready unfreeze snap it
  onto the ground): lift the chassis after the place (`Teleporter.liftCar`), only when `chassis.isEnabled()`.
  `world.groundHeightAt` is the LOWEST surface (street under a deck): deck poses go with `grounded: false` + y.
- G02: `registerAgentCommand(..., { override: true })` replaces only a 'core' command; core's commands are installed
  in Game's constructor BEFORE features are created, so feature overrides must register in create(), not at import.
- `pickSurprise` must not use `ctx.terrain.findBiome` (cached per biome key by the PLAYER's position, 5 km): it uses
  the pure `terrain/gen/field.findBiome` from (0,0), cached per seed + key, so `surprise 7` is identical anywhere.
- The command language lowercases every word: a card whose id is not `[a-z0-9._-]` must not be sent by id (teleport
  cards fall back to `map go X Z`).

- The map runs the game in 'driving' behind it now: anything that assumed "map open = paused" (audio duck, HUD
  hidden) no longer holds. Toasts are raised above it in map.css; the HUD stays under (z 16). Pick callbacks run AFTER
  the map closed (game at full speed again).

- T2 hook in `src/core/Input.ts onKey` (G11): key RELEASES are processed even when the target is a text box. Tab / F1
  open a menu that focuses its search box while the key is held; the keyup then hit the INPUT and was ignored, the
  action stayed down and the next press made no edge (F1 / Tab failed once after closing with Esc).
- My lane's Codex pages carry `caption` + `icon` (G11's TRY IT caption); other lanes' pages fall back automatically.

- The ONE smoke run of a task can exercise commands without a scenario script: `node scripts/smoke.mjs --tag T2-x
  --seconds 5 --params "bm=bm0.<base64url of {v:1,n,s:'line\nline',t:0}>"` (G14 boots the bookmark script once the
  game is 'driving'; the standard drive / explode / reset then runs through what it spawned). Used for G04 (v240: clean).

- Never mutate a Rapier body / collider inside a query callback (`intersectionsWithShape`, `forEach…` over islands is
  fine): wasm-bindgen's borrow check throws "recursive use of an object". Collect handles, act after the query (G09).

- G06: `place` is X04's command (`place c4 6`): the editor's is `put` (+ `editor place`). The command language
  lowercases every word: share codes / layout names come from the handler's `raw`. Backquote is core's ?debug key
  (BUILTIN, all modes): the editor takes it with a window CAPTURE keydown + stopPropagation during a layout session
  (the debug panel stays shut then). Enter is core 'skip' (dropped in generic modes) → read by the same listener.
- G06 capture trick: wrapping `ctx.physics.world.createRigidBody` / `scene.add` as OWN properties for the duration of
  one synchronous spawn call (deleted again in finally) catches everything any spawnable makes, no owner changes.
  Disabling FIXED bodies removes their colliders (cars fall through a frozen ramp): freeze dynamic ones only.
- `heroAction {kind:'blink', from}` makes H08 draw HERO afterimages from `from` to `position`: other blinkers (clones)
  emit it WITHOUT `from` (audio only).

- T2-N04 bindings: Mouse0 / Mouse2 and pad FIRE / ALT are weapons' ('all' modes, a registered clash = boot error even
  with `when`), so the hand reads them raw; Comma is Time loops' (turn = V / B). Claiming pad UP / DOWN in a mode makes
  `input.state.up` keyboard-only (Space = clap edge) while the raw triggers stay analog.

- **Command names are global**: T7's X08 weapon owns `size` and the alias `resize` (a duplicate = boot overlay error,
  "the second one is ignored"). grep `registerAgentCommand(` AND every `aliases:` before naming a command.

## Decisions
- K = on/off from any state; Shift+K (pad: LT held) = freeze ⇄ crawl. Speed changes persist (`ctx.save.feature('slowmo')`).
- Auto dips also on today's events: `planeImpact` crash outcomes, `planeExplosion` total (600 m) / nuke (2.5 km).
- Your own car/plane exploding during bullet time = 0.35 s freeze-frame on the first flash; a `detonate` event (X04)
  during bullet time arms a 0.5 s freeze on the next blast.
- The grade is a WebGL quad (it shows in filmed frames). Desaturation is left to F01's post pass (TODO(F01)).
- F03: the director is ON by default (endpoint says "send `director off` for fully manual cameras"). The override is
  a late pass (not a rig `Ctrl`): one code path for every mode, incl. the walker and future heroes. First shot = a cut
  (`blendIn` 0, film grammar), home = 0.8 s blend, cancel = 0.25 s. Own car death scores ×1.5 (the director's sequence
  replaces the rig's death orbit while novelty allows; otherwise the rig cine plays). Car `impact` events max 0.9 →
  only freq 'high'. The anticipation lens sits BEYOND the impact (3/4, our side) looking back at the incoming subject.
  'auto' mode adds a top-down second angle until F12's `replay.startAuto` exists (then it calls that).

- G01: Esc closes the menu (a Codex page first); Backspace / pad B go back stepwise (page → search text → menu).
  Keyboard opens with the search focused (WASD types there; arrows / ↓ move into the grid, other letters typed in
  the grid go to the search). Touch never autofocuses the search (no keyboard pop-up). Toggles / buttons / choices
  close the menu after acting (stay-open setting), sliders never do. R in the grid = close + reset, N = close + map.
  The 'surprise' card is first in every tab; its command shows the NEXT seed (`surprise 4821`).

- `input.enabled` is recomputed at the start of Game.update: anything run from a menu click right after the menu
  closes still sees it blocked (the director refuses: 'menu'). Defer to the next update (`BecomeApi.watchSoon`, the
  map's deferred cut).
- No playable 'hero' yet (H01): recipes use `become foot` (skydive) / `car` / `plane.viper`.
- G03: `ctx.control.become()` called directly (G02 teleports, map cuts, surprise) skips the G03 rules / fx / recents on
  purpose (they place you themselves); user-facing Become goes through `features.become.become()` / the command.

- G04: spec said sky = 300–600 m: other lanes' bodies tunnel through heightfields at 80–110 m/s and the chase cam sees
  nothing for 8 s, so the default rain is 80–160 m (`sky 300` = the long drop). Line = along the heading, but a WALL
  across it when ONCOMING ("a wall of 10 cars"). Ring in front without a distance = around YOU (the tanker ring
  moment). Own feature folder `spawn` instead of the spec's `god/spawn.ts` (own update slot / perf owner / config).

- G13: a preset's place line must warp through G02 (`teleport …`, `canopy go`, `chain go`, `farms go`, `hero at`,
  `district`): the armed hooks ride on that go(); lines that call `ctx.control.place` directly fall back to a plain
  ui.fade. Inside `beforeReveal` the teleport is still `busy` (hero sub-commands queue themselves until it lands) and
  the camera is not snapped yet: spawn with `ahead N` (player pose), never `crosshair`. `fly <type> target` places are
  resolved through feature-wrapped `ctx.commands.findTarget` (B16 'canopy', S03 'silo', neon 'pyramid'…), not the
  registry place coords (`titans.canopy`'s place is the 2 km viewpoint).
- G13 smoke (v333 code, the task's one run): machine at 98 % CPU, the first screenshot starved; the car ended on the
  Highway Interchange pose (358, −120) = `preset pileup` ran from the boot bookmark. Flow past that unverified.

- G05: the world keeps running while the brush is open (painted people animate, dominoes fall); time holds at 5 % only
  while you paint from a flying plane, the hero / a heli, or a car faster than 8 m/s (blocked input would crash you).
  Painting refuses deep water and points inside static WORLD colliders (buildings, trunks); a stroke started on a roof /
  deck stays on that surface. Middle / two-finger drag grabs the ground (it follows the pointer).

- T2-N12: `0` is NOT a registered action: T7's hivemind registers Digit0/Numpad0 (recall, `when` armed) and a second
  registration is a boot error. The shrapnel key listener reads 0 raw and yields it while `features.hivemind.armed`.
  Auto-ride lives in the feature (option + the director's AUTO mode ~1 in 5 blasts of magnitude ≥ 1.5), not as a
  `ShrapnelShot` in the director's post pool. The world muffle is F11's (CineMix owns `mixer.cine.cutoff` every frame).

- T2-N11: the roll is NOT clamped to ±90° (spec: "beyond 90° the camera pitches instead"): a pure roll about the view
  axis keeps the subject framed, and at 180° it puts the sky below = what the spec wants; pitching would swing the chase
  cam off the car. Forward / back tilts give no roll (gravity projects straight down on screen): the world slides away.
  Reset does not level (spec). Ceiling uses the ground under YOU (one height query per pass), not per body.

## Follow-ups
- **N16 left** (after N16-b): elevated highway decks over a void keep their (invisible) collider for bodies not
  swallowed; lakes / sea don't pour in (needs a T3 water-hole hook); shadows of erased ground are not removed (depth
  material has no discard); other character modes (giants, kaiju, mounts, mole…) keep their own ground; hero autopilot
  agl hold over a void dives (floorAt = -1e4); rim slabs persist after heal (W06 has no single-modifier remove).
- **N17 left**: pinch / twist on the phone ghost (cards + long-press rotate instead); Z05 graveyard `bury` is not used
  (it pools per geometry: a unique chunk geometry each = a draw call each; our rubble stays in the paste's one draw but
  has no collider once Z05 removes the body); textured materials are baked to their colour (no texture sampling);
  ghost has no drop-line / ground ring; matrices are not interpolated between physics steps.
- **N18 left**: (DONE ASK-T6-mxrgikmx: cars now use fleet `driveTo?(wx, wz, v)` = next route waypoint + planned
  speed each mover step; the fleet re-aims every physics step + backs up when stuck; `driveLegacy` keeps the old
  heading/speed writes for fleets without it; setAi() on arrive / release clears the goal), C04 crowds `crowdTo?` (T8, not asked yet), X01 loadouts firing at the target, a health ARC (rings
  only dim with damage), map box select in 2D (the map only shows the live lines + has 'War table here' / 'Send N
  here'), physics budget may sleep far ordered cars over its cap (we wake them each step; untested at 90 cars).
- **N14 left**: walker / heroes on planets (asked T8 for `setUp?`; until then Become foot → car); plane assists and
  PlaneRig compose with world up (only the horizon rolls); C03 ragdolls fall along −Y; the lake has no water physics
  (`water()` answers null: a y-level water body on a sphere would reset cars); Twin's moon is static (a moving moon
  would make landings a lottery); lamps have no colliders; D01 centres of planet buildings stay at rest while cracked;
  the spec's ONE pooled point light is a shader core light (a global light would tax every material of the game);
  G14's bookmark loader does not wait after a `planet` line; lava core has a collider but no burn effect.
- **INVENT 2026-12-17 (4th round)**: specs T2-N16 The Void (Delete: rub out ground → strata shaft + starfield, bodies
  fall via a Rapier contact-pair filter hook, sky-mouth return, hungry rim; needs a T3 discard chunk in wet.ts
  patchMaterial + a T1 filterContactPair line in the T2 Physics hook block), T2-N17 World clipboard (Insert: scan any
  box's triangles into a pre-fractured clip, paste anywhere as a heavy breakable body, cut = remove + caldera, stamp
  mode), T2-N18 War table (End: tactical top-down cam, box-select every unit, orders + synchronised arrival, become;
  asks T6 `driveTo?`). Queued (followup puts each at the top: N18, N17, N16 run in that order).
- **INVENT 2026-12-17 (3rd round)**: specs T2-N13 Petrify (F6, statues in 4 materials, shatter, Midas car), T2-N14
  Pocket planets (radial gravity via `CONFIG.physics.gravityOff` in my Physics hook + per-body impulses, shares a
  `suspendEarth` extracted from flatworld, CameraRig `setUpFrame`), T2-N15 Sky roads (done 2026-12-17). Queued:
  N14, N13.
- B12: cap-top village on a parasol (huts that slide off a tilting cap), spore research station. G10: hail windows ray only hits
  colliders tagged 'building'; eclipse streetlight flicker (needs a uNight term in env) not done; Agent.ts help line
  (T1) still lists the old weather kinds.
- **N10-b (landed)**: owners plugged in: T5 `src/features/traffic/scalable.ts` (R04 cars, kinematic keeps its lane) and
  `src/world/props/scalable.ts` (parked cars + props with a pooled body, incl. FIXED heavy ones: `Size.aim` now accepts a
  fixed hit when `ownerMatches`), T6 `vehicle.setScale` (me, duck-typed in `meSetter`). Static-overlap lift =
  `Size.lift(body, R)` (each collider's shape cast DOWN from R×2.2+1 m above onto ONLY_FIXED WORLD|PROP; overlap >
  liftMin + liftK·R → body lifted, vy ≥ 0; start-inside = no answer) on every grow apply + your own body. Event
  `'size.scaled' {body, ratio, scale, me}` (reused payload) on every collider apply / restore → Strings.rescaled scales
  End.local + `joint.setAnchor1/2`. SizeApi `radiusOf(handle)` / `scaleOf(handle)`; `me(op,k,beam=false)` and
  `sizeBody(…,'none')` don't steal the POWER button. Portals: `jam()` (radiusOf × jamK > ring r → centre back on the
  entry side, normal speed bounced, sparks / dust / D01 knock / toast) and `sizeThrough()` (exit r / entry r ≥ 1.25
  either way → size ray ×ratio, skipped in the infinite-drop loop). Config `portals.jamK/jamBounce/sizeThrough/
  sizeThroughMin`, `size.liftMin/liftK/liftMax/liftColliders`.
- **N10 left**: F01 pooled debris is instanced (refused: no visual); sky planes / plane "me" via `control.active.setScale?`
  only; the phone "factor sheet" is long-press = next mode; `nearestBodies` (Ends.ts) skips FIXED props (commands can't
  target a lamp post: the crosshair can); string rope LENGTH does not scale (anchors only, per spec).
- **N12 left**: F01 pooled debris (`fx.debrisList?()`) is not ridden (no such API yet; TODO in Candidates.gather);
  G15 has no `capture?(caption)` (the postcard isn't saved to a gallery); riding pieces inside a replay = later.
- **N04 left**: crown "twist off" of D03 buildings (top 15 % as a held piece) not done: a press / impact goes through
  D01 instead; the clap's caught things are stopped + D01-crushed, not visually balled; no cloud-layer decal (the beam's
  top disc stands in); grab of a moving traffic car relies on `traffic.wake`.
- **N05 left**: owners' `rewindable` (T6 car damage / fleet, T7 planes: a plane that broke up after the cursor is NOT rebuilt
  yet, T8 hero / foot: only `place()`d on release) and D04 `craters.remove(id)` (asked); the bodies are written
  directly (no kinematic switch: no step runs while scrubbing); objects copying their body pose only in postStep don't
  follow while scrubbing; meshes without a body (missiles, F12 tracks) are not posed; particles alive at the cursor jump
  forward in age on release (fx time is monotonic); NPC crowds / traffic AI not rewound (only their bodies if awake).
- **N06 left**: spawned objects are not used as camera subjects (commands return report strings, no handles): shots
  frame the WHERE point; F11 cine-sound layering not wired (own synth always plays); no per-beat blend option (hard
  cuts only); god pick mode ignores slider / choice cards.
- **N03 left**: G14 bookmark part / G06 layouts for takes (spec: later); truck trailers are not replayed (tractor only);
  fleet-def takes replay with the def's random paint (garage cars keep your paint); recorded horn / turbo / weapon marks
  are stored but not re-fired; foot clips are guessed from speed (walker clip not exposed). Not smoke-tested (build-don't-test).
- **N01 left**: heat haze for the firewall (`env.setHeatHaze` does not exist); the ribbon front of a tornado path runs at
  the stroke speed even while the tornado lags; slow-mo first contact checks the player only (not other cars); strokes
  are not saved in G06 layouts / G14 bookmarks (spec: later). Not smoke-tested (build-don't-test).
- **INVENT (2026-12-17)**: specs `docs/part4/T2-N01.md` (Wrath brush: paint destruction powers along strokes / words, map
  line actions), `T2-N02.md` (Live feeds: PiP news inset via scissor passes after engine.render, Multicam wall),
  `T2-N03.md` (Time loops: takes replayed as on-rails kinematic past selves that turn physical when hit). Queued in that
  order (N01 done). Keys picked as free in every mode: Semicolon (wrath), Quote + Backslash (feeds), Comma (loops); Backquote =
  debug panel, Period = agent 'run 1' (?agent only). Recheck BUILTIN / registerAction before binding.
- **G06 left**: owners can add `setFrozen` / `setPose` / `setScale` / `bounds` / `scaled` / `rotated` / `object` to
  their SpawnHandles (types augmented in editor/Placed.ts; G04 crates / dumb cars / ramps are the reference): asked T6
  (V01 fleet cars) and T7 (X04 barrels) on 2026-12-16; D03 structures not asked. G04 crowds (`god.crowd*`, ambient
  spots) still walk in BUILD. Z12 `load: 'firstUse'` not declared (FeatureDef has no `load`). NPC / animal
  spawnables walk around in BUILD (no bodies to freeze); kinematic AI bodies are not frozen. `scripts/scenarios/g06.mjs`
  not written (build-don't-test). G05's BrushCam could become an `EditorCamera` (exported) one day.
- **G05 left**: X04 bullets (`npcs.personRay` / `peopleNear`) are not wrapped: guns don't hit painted people (wrap them in
  Hits.ts like ragdollHit). C02 "me" look (`Crowd.playerLook` copies NpcSystem.createAvatar's rule: TODO(C02)). G06/G15
  free cam for the brush (BrushCam TODO) and G06 layouts storing strokes (`serialize`). If C04 ever offers
  `CrowdManager.addPainted`, Crowd.ts is the only file to swap. Marching on curved lines marches each person straight
  along their own tangent (spec: waypoint paths are later).
- **G13 left (verify when they land, any T2 session, ~5 min each)**: `preset stadium-meteor` with S06 (does a place
  match /stadium/ at the pitch? the vantage clear?), `hero-jets` / `violet-dogfight` with P08 (`dogfight X Z size N alt
  A`, `join red|blue`, does Blue hunt the hero?), `tornado-farm` (F07), `ufo` (Y04), `kaiju` (Y05), `volcano` (B09 /
  E02 / E01): one run each, fix syntax drift in presets.ts. When T3's `env.settleWeather` lands, delete the
  lockedTransition fallback (`lowerBlend`, `blendPrev/blendT` in PresetRunner). The meteor anticipation shot relies on
  F03 keeping F04's predicted bigMoment (announced under the cover, while input is blocked) until GO: if the director
  misses it, re-request after GO from `meteors.status()`.
- **G07 left**: G06 layouts declaring `world: { kind: 'flat', flat }` (when G06 lands: call `features.flatworld.enter`);
  G05 crowds are G04's `god.crowd*` for now; G10 (T3) should own the clock / weather hold (replace the env hook's
  `g07` fields); spec's pooled REAL lights for the night lamps not done (shader pools + mirror instead: props' NightLights
  is T5's); owners may take over the T2 hooks (World / Highways / Env / Airports / Game reset); new world streamers
  (SH01 ships, C05 herds) must hide while `ctx.terrain.suspended` / on `worldProfile` 'flat'; env's biome particles keep
  the last biome's (bDef stays when biomeHere is null); the map shows Earth around the remote centre while flat.
  (G06 layouts with `world.kind 'flat'` call `flatworld.enter` on load: done.)
- G12 follow-ups: W05 `nearestSites` (far, not-yet-registered sites) and S01 `lodModel(site)` offscreen thumbnails were
  never built by their owners: the catalog reads S01 `wonders.nearest(km, _, cachedOnly)` + W04 `terrain.giants.list` +
  registry places; thumbnails are painted 2D silhouettes until a real frame is captured. U03 cinematic HUD letterbox:
  the postcard has its own bars (`.wui-pc`). Spec's 8 km jumbo vs 14 s ETA conflict: kept the agent's `fly … in 14`.
- F03 giants: D03 giants read state 'fallen' whenever D03 skipped a write (freeze / slow motion between fixed steps):
  never trust a single 'fallen' poll mid-fall. Ask T3 for a public tip / eta per giant if the rod fallback looks off.
- G03 wreck stays: the player car's own flying debris (wheels / panels) still vanishes at the swap (PlayerVehicle's
  reset takes them back: T6's module); Game's autoReset countdown (setting, off by default) keeps running after a
  Become out of a wreck and resets the fresh car 6 s after the blast (asked T1). When H01 / P05 / SH02 / C02 register
  hero / helicopters / ships / your character, check their
  groups ('Characters' + air = hover rule, 'Helicopters' = 30 m) and that `become hero keep` works; a `leaveBehind`
  spawnable per def (spec) was not added to PlayableDef (T1 registry): cars use the fleet twin, planes T7's hand-over.
- **G09 left**: C03 (T8) may read `ctx.physicsSliders?.values.floppy` itself one day → then drop the flailK / limpImpact
  knobs (double effect otherwise); C03's maxSim (10 s, force-freeze 25 s) freezes floaters mid-air in long zero-g /
  reversed zones (zone end wakes them with `impulseAt`). D06 glass (not landed) should read `extras.glassBreak`; Z05
  `extras.bodyCaps` (now a D01 debris-bodies knob, TODO(Z05)). E09 / X06 call `gravityZone(centerLOCAL, r, scale,
  seconds, { source, dome, lift })`. Pad "hold = fast" nudging is G01's generic nudge (no auto-repeat).
- **Y02 (T4's contract):** `import { registerChaosEvent } from '../chaos/registry'` and register `{ id: 'rain',
  override: true, title, icon, feature: 'skyrain', weight 1.3, minLevel 3, place: 'land', run → start the timed rain at
  `where.position` }` to replace F06's fleet-based fallback (src/features/chaos/catalog.ts 'rain'). The override keeps
  the same "Trigger now" card (`chaos.event.rain`).
- G11 left: other lanes may add `caption: { pc, pad, phone }` / `icon` to their registerCodex (module augmentation
  in `codex/entries.ts`); until then the caption falls back to the first live key / first controls segment. Short
  looping preview clips per entry (spec: later). Tour scenes don't `despawn all` between them (spec: scripts are
  reset-safe themselves).
- G04 left: Z05 (`ctx.physicsBudget`) / Z07 (`quality.current.spawnedCap`) adapters in `spawn/budget.ts` (TODO): when
  they land, check `track()` owner 'god' shows in `stats.byOwner.god` and evicted wrecks go to Z05's freeze instead of
  despawn. G06 / G08 want `SpawnAt.rotation/scale/frozen` + `SpawnHandle.object/setFrozen` (T1 registry, additive).
- G02 left: when T6 lands `vehicle.invincible`, delete the local shield (`shieldT` / `stepShield`, TODO(G02-b)). Z09
  checked (v779): arrival boom (src/features/arrival) fires on `alt === 'ground'` only (meteor skipped), and
  control.place does not prepare (only Game's reset flow does). T1 hook in Teleporter.ts: `zLate` lifts a character
  arrival 40 m when prepare() timed out. Pad
  D-pad ←/→ for the arrival (spec) is LT/RT instead (D-pad moves the grid focus).
- G14 rest: thumbnails (out of scope). `wait` in the agent is game time: during an edge freeze
  use `bookmark load … hold S` or `bookmark unleash` (documented).
- U02 left: a general "Watch it" for sky planes when you are NOT flying (`sky.watch` needs you in a plane; far sky
  planes have no 3D subject for `director.follow`), "Become it" on a ship target (T7 ships would need a hand-over of
  that hull), pad logical buttons (MapScreen polls raw buttons: A select, X recentre, Y directions, RB action, LB freeze).
- U02 follow-ups: SH01 registers its ships with `registerMapMarkers` (asked T7); owners should move their adapters out
  of `features/map/builtins.ts` (meteor → F04, nuke/sky → missiles/P02) when they touch them: same id = duplicate boot
  error. S07 chain sites / S12 rocket countdowns / D05 fires can `ctx.features.map.mark({ kind, ax, az, key, label,
  seconds })` (persistent glow + label). (G12 thumbnails in the place card: done, MapScreen.fillCard hook.) Map tiles' baked
  roads stay when the Roads layer is off (only the vector overlay toggles). The video maker's `wait` inside the open
  map runs on game time (10 %): documented, `map time live` for filming.
- After U01 lands (any T2 session, 2 min): confirm Agent.onKey has no KeyK (→ K toggles bullet time in ?agent) and
  MissileSystem.onKey has no KeyK (NUKE CAM via the C cycle); then K during NUKE CAM = bullet time (`ui: true`).
- F12 left: hero bone snapshots (C01) and C03 ragdoll pose blocks (`ragdolls.snapshot/restore` exist) are not recorded
  (the hero root is posed as a rigid object, ragdolls freeze); export is the canvas at its live resolution (spec 720p /
  1080p not forced), no audio track, the title card is DOM (not in the exported clip); Y13 stats on the card (damage)
  when Y13 lands; `scripts/scenarios/f12.mjs` not written (build-don't-test). The recorder pauses by itself at time
  scale 0 (dt = 0).
- X04 slow-mo detonation: X in bullet time with charges placed should detonate them all instead of the vehicle (X04 +
  Game's X routing); the freeze-frame side is done.
- Game's auto-reset countdown runs on real time (with the setting on, bullet time resets the wreck after 6 real s): T1.
- F03 adapters to replace: `ui.setCinematic` (U03; Overlay.ts uses it when present, else local bars + `#ui-root.f03-cine`),
  F01 lens dirt (own DOM spatter now), a public
  homing target + `findTarget` on the agent (duck-typed `ap.target` / `findTarget`; ask T1 if they get renamed).
- F03 not done yet: pad CAM on foot does not cancel (only keyboard C via a window listener + drags); verlet ragdolls
  (C03) don't trigger lens hits (only Rapier bodies); no audio of its own (F14 listens to `directorShot`).

- **G15 free camera & photo mode** (feature `src/features/photomode/`, name 'photomode', ids ['G15'], slot postCamera order
  40, `ctx.features.photomode: PhotoApi`; config `CONFIG.features.photomode` = `PHOTO`). Cameras in `src/camera/FreeCam.ts`
  (owner 'photo', `rawFov` = exact lens 8–120°: NEW `CameraOverride.rawFov` → `CameraRig.lensPose` skips aspectFov +
  bullet-time lens; target pose + displayed pose smoothed 0.12 s; `place / moveTo / lookAt / floor`; `originShift()` is
  called by the owner, NOT the rig's `shift`) and `src/camera/DroneCam.ts` ('photo.drone', cancellable: C ends it;
  subject callback, castSolid LOS 4 Hz, push-in on `bigMoment`). `Sweep.ts` ('photo.sweep', 360° in 4 s, returns false
  at the end → `sweepDone` handled next update). **Game.ts hooks (T2 hook G15)**: `GameActions.setInputMode?(owner, mode)`
  (input.mode = 'free' while free cam: generic block feeds the camera, the vehicle gets zero input) and
  `setFocusOverride?(vec)` (streaming focus = our live vector). Focus leash: 2 km while photo time is 0, 140 m while time
  runs (terrain colliders follow the focus: a car 2 km away falls through); leaving / un-freezing far away = hold
  'photo.settle' 0 until `terrain.isReady` around the player (≤ 2.5 s). Time holds: 'photo' (0/5/10/25/50/100 %),
  'photo.sweep', 'photo.settle'. Director `blocked()` returns 'menu' while a 'photo*' override is live.
  Input: raw window-capture keydown / wheel / pointerdown while free (Space, −/=, H, Enter, B, T, F, Z/V, Q/E swallowed;
  Z/Mouse0 would otherwise open the weapon wheel / fire), raw pad polling (firstPad from slowmo/pad.ts), only
  `photo.toggle` (F2, 'all') is a registered action. `Grade.ts` = instance patch of `engine.render` (original + one
  full-screen pass: FramebufferTexture copy → grade; only while active; removed on dispose), DOF on High = a
  DepthTexture attached at runtime to `engine.sceneTarget` (env's bloom RT, `rt.dispose()` to re-init; detached when
  off), tilt-shift on Medium / phones, Low = masks only. Masks are DOM bars; screenshots = readPixels right after
  `engine.render(0)` cropped to the mask, 2× = temporary pixel ratio. View.ts (outside #ui-root; `#ui-root.g15-photo`
  hides the HUD in free cam while no menu is open): panel (H), phone controls (stick / look / pinch / 2-finger rise,
  right column), drone pill. Commands `freecam` (fcam) / `photo` / `drone` / `sweep` / `shot` (screenshot) in
  commands.ts; god items World → Camera; Codex G15; fragment `public/endpoint/features/G15.md`. Smoke (boot only) OK.
  Follow-ups: the `photo.mode` event could drive U03's `setCinematic` once it exists; F12 replay + free cam untested.

- T2-N11 left: walker / hero keep their own gravity (T8 could read `CONFIG.physics.gravityDir`), F01 particles fall
  straight down, titan trees (`terrain.giants.fell?`) not pushed, upside-down ragdolls have no ceiling (they rise until
  C03 drops them), phone world-tilt and the phone's tilt STEERING both read the sensor (pick one), pad flow untested
  on hardware (build-don't-test).

## ASK-T1 (Z05 hooks) · 2026-12-16
- G09 Heavy Metal `bodyCaps` now also scales `CONFIG.physics.budget.capScale` (knobs.ts; applies on phones too, as T1 asked).
- G04 `spawn/budget.ts` reads `ctx.physicsBudget` directly (maxActiveBodies / stats.active / track / untrack); the
  `SPAWN.maxBodies*` config numbers are now unused fallbacks.
- Gravity zones (`Zones.add`) call `physicsBudget.thawNear(centre, r)` before their first ONLY_DYNAMIC pass (no cap
  when scale < 0.6 so frozen wrecks float too). Zones never grow, so add is the only place.

- **Y02 It's raining cars** (feature `src/features/skyrain/`, name 'skyrain', ids ['Y02'], slot preVehicle,
  `ctx.features.skyrain: SkyRainApi` {raining, kind, start({kind, seconds, at LOCAL | null = follow, radius}), stop,
  finaleNow, lastKind, stats}; config `CONFIG.features.skyrain` (`SKYRAIN`)). `SkyRain.ts`: 160 pooled `Faller` records
  fall ANALYTICALLY (gravity 14 + quadratic drag to the kind's terminal, spin), contact predicted at 4 Hz (ground, then
  a reused `RAPIER.Ray` along the velocity below 170 m: roofs / decks / car roofs); `handoffAgl` 30 m over it cars →
  `ctx.fleet.spawn(def, {velocity capped 45, rotation, color, seed, ai none})` + CCD + angvel (falling = V01
  `fleet.batch(def).add/set/remove` slots, so the hand-off is seamless), cows → C05 `herdsSys.add(count 1, owner
  'skyrain')` + set x/y/z/yaw + `launchOne` (ragdoll), barrels → G04 registry `explosives.barrel` how 'sky'. Pianos +
  giant cow / piano / fuel tank stay analytic: piano = D01 debris (lid, legs, key rows, chunks) + bursts + KLANG;
  inflatable cow = 3 bounces (`applyRadialImpulse` dv 9/6) → rest 7 s → deflate. Landed records: car impact detected
  from the body (vy > −6 / near contact / 2.5 s) → D01 impact ½mv²/dmgDiv + crunch + 25 % fuelFire / 8 % explode +
  F01 medium; everything despawned at fadeAfter 60 s (cow herds `removeHerd`). Live cap 60 / phones 18. Draws: 3
  InstancedMeshes (cow / piano / barrel, `meshes.ts` procedural) + 1 shadow blob mesh (ShaderMaterial, `aDark`),
  hidden at count 0. `holdWeather('skyrain','cloudy')` while raining, `npcs.hear` every 2 s, bullseye (car mode, ≤ 3.2
  m of you) → toast + `director.cut(witness)` + slowmo hitStop + `skyrain.bullseye` event (for Y13). Spawnables
  `skyrain.<kind>` (group Weather: how front/command = follow you, else fixed): the god cards start through
  `spawn.spawnItem` so U repeats at the crosshair. Chaos entry 'skyrain' (minLevel 3). Command `rain` (alias skyrain).
  Not done: C04 "point / run for cover" anims (only `hear`), F11 Doppler (own synth moo), real jumbo fuselage finale
  (giant ×4 double-decker + huge blast instead), the y02 scenario script (build-don't-test rule).

- **Y13 damage counter** (feature `src/features/damagecounter/`, name 'damagecounter', ids ['Y13'], slot postCamera,
  `ctx.features.damagecounter: DamageCounterApi` {on, total, lastCrash, counts, chain, fanfares, setOn, reset, add};
  config `CONFIG.features.damagecounter` (`DC`: values / ships / combo / milestones / receipt / roll / rate); save
  `damagecounter` {on, total, counts, receipt, compact, fanfares}, written ≤ every 3 s). Counts ONLY while on (off by
  default). `Tally.ts` (total, tickers cars/buildings/planes/people/cows, CHAIN window 1.5 s, crash subtotal = burst with
  < 4 s gaps, leaky $/s rate, `crossed` milestone indices, 64-slot ring merged by label within the 8 s window),
  `CounterView.ts` (+ css: digits as 24 spans, ≤ 15 Hz writes, sp0/sp1 + jmp0/jmp1 alternating animations restart
  without reflow, gold/red tiers, compact pill on is-touch / is-mobile / < 640 px with tap = tickers 4 s, receipt card
  (innerHTML only when shown) + stamp, 36 pooled confetti), `Sound.ts` (brass fanfare, stamp thump, ka-ching ≥ $50M a
  frame), `DamageCounter.ts` (listeners). Pricing: D01 `damage.hit` = (damage ?? impulse × D01 kindScale) × hpShare ×
  reached × $/HP (cap hitCap); `damage.destroyed` by kind (vehicle size < 3.4 car / < 5.5 truck / bus; a vehicle within 4 m
  of your car = "Your car", deduped with the `explosion` path via `carDead`), D02 `citydamage.collapse`, `giantFall`,
  `traffic.crash`, `skytraffic.down`, your plane's `planeExplosion` (≤ 80 m from planes.state), `ships.sunk`,
  `ragdollLaunched` (npcHit when no C03), `animals.hit`, flips = upsideDown edge; no-D01 fallbacks (impact / explosion /
  parkedCarHit / propHit). UFO / kaiju: GUESSED event names `ufo.defeated|destroyed`, `kaiju.defeated|down` (TODO when
  Y04 / Y05 land). Receipt: bigMoment ≥ 1.5 → after 1.1 s, else a crash ≥ $2M going quiet 1.6 s; rec mode hides it unless
  `counter receipt on`. Milestones → `damagecounter.milestone` event (F14 can answer; our brass plays meanwhile), F06
  ticker push ≥ $100M (duck-typed `features.chaos.tickerUi`). Emits `damageTally` once per frame (payload REUSED).
  Commands `counter on|off|reset|receipt …|compact …|add N label`; god World → Damage counter; Codex Y13.

- **ASK-T8 C04 reactions on painted people (2026-12-16)**: `Crowd.ts` timed reactions (`react` / `calm`, pending kinds
  K_REACT / K_CALM, per-member `rcOrig/rcFlag/rcCur/rcUntil` moved in `moveRange`): `filmAt` (phones up, face the point,
  delay = sound), `cheerAt` (cheer / clap / jump), `scareAt` (C04 panic wave → K_FLEE at d / speed), `wave` (stadium
  wave along each stroke's long bounds axis, 2 passes when the pending queue has room). `Hits.ts` wraps
  `npcs.scare / film / cheerAway` like the other wrappers (C2 numbers from `crowds2/config`; own film rate limit; roars
  via 'crowds2.cheer' only when T8's crowd didn't). API `crowdbrush.wave()` / `react(kind, at)`; commands `crowd wave`,
  `crowd film|cheer|panic [X Z|here|ahead N]` (film defaults to the player). T2 hook in T8's `crowds2/index.ts`:
  `people wave` also waves painted crowds, `people count` appends painted standing / down. Marching / looping people
  skip film / cheer / wave (they only break off for panic).

- ASK-T1-mxqrix0f (2026-12-17): G12 horizon labels declutter: `Labels.place()` sorts visible labels nearest first, each
  next one overlapping an already-placed text row is lifted above it (eased, `s.lift`); the stem `::after` stretches by
  CSS var `--lead` down to the landmark. Width measured once per text change (`s.w = 0` → offsetWidth), again on the
  pad MAP-chip toggle. T1 FYI (HEALTH-609): Director.ts carReset also calls `view.cinematic(false, true)` and
  director/Overlay `cinematic(false, instant)` cuts a running fade-out: T1 hooks, keep them.
- ASK-T1-mxqxklwm (2026-12-17): U03 `ui.setCinematic` wired. F08 `SlowMo.syncCine(playing)` (per update, 'F08' while
  an auto dip runs or manual bullet time is on, never in hudDensity 'full'; cleared in release()); config
  `slowmo.cinematic {auto, manual}`. G15 `Photo.syncCine()` (top of update(): 'G15' while sweepCam.live, or drone mode
  unless 'full'; cleared in dispose()); config `photomode.cineSweep / cineDrone`. Free cam deliberately NOT cinematic:
  its own masks own the frame, and `#ui-root.g15-photo > *` hides U03's bars anyway. The ⏱ chip sits in the topbar
  (opacity 0 under the letterbox, so `keep` on it would not help): a tap reveals it for 3 s. Director Overlay still
  has its dead TODO(U03) local-letterbox fallback (harmless, u3 always exists now).
- ASK-T1-mxqz3rct (2026-12-17): G02 'unknown place' for ids listed earlier: most place providers list only what is
  near the player. `places.ts` now keeps a SEEN map (id → PlaceDef, 4000 max) filled by `allPlaces(ctx)` (use it instead
  of `registry.places` in teleport code) + `Teleporter.sampleSeen` (idle uiUpdate, every 4 s once moved > 2.5 km, via
  ctx.tasks). `decodeId` rebuilds `anchorage.<ci>_<cj>` / `anchorage.halcyon` / `island.<key>[.ferry]` from the pure
  gens (island = its centre, not the islands feature's beach pose). Ground cars: `groundRoll(d)` uses a place's
  arrive.speed only if its agl ≤ 5, capped `TP.maxGroundRoll` 40 m/s (sky borders carry the jet's 250 m/s).
- ASK-T1-mxr2b6jk (2026-12-17): arrival hitches from place providers. G02: `Teleporter.sampleSeen` waits out
  `ctx.streaming.quiet` and sweeps ONE `registry.placeSource(i)` per task call (`rememberPlaces`). `resolvePlace` /
  `placeDest` look an id up via `findById` (places.ts): fixed places → SEEN (+ only its own provider for a live pose) →
  `decodeId` → providers one at a time (feature-prefix of the id first), first match wins; only a miss builds the merged
  list for the fuzzy matches. G12 `Catalog.pumpPlaces`: no sweep while quiet nor 6 s after a jump (focus > 500 m in a
  frame); per-source backoff when a call > 60 ms (last list reused, ms × 30 clamped 6–60 s, plus a breather ≤ 2 s before
  the next call); wonders / giants / flatworld / landmarks sources never asked; sources with no big-category places
  2 sweeps running asked every 8th sweep (all of them on the first sweep after a jump). `sweepAll` = `pumpPlaces(true)`.

## ASK-T1-mxr3fr7a (Z09-g FYI) · 2026-12-17
- T1 switched my trythis stadiumAbs / nearestFarmGate to `registry.placesOf`, and bookmarks / livefeeds / NewsCam to
  `registry.placesCached` (no cold sweep of every provider after a far jump: that was 8.3 s in one frame).
- I did the same for: `teleport random` (`randomDest` → new `cachedPlaces(ctx)` in teleport/places.ts) and the
  director's `at <place>` fallback (findTarget already tried; the second full `places()` sweep is now `placesCached`).
- Left exact `places()` on purpose: the `places` command listing and the god Teleport tab (menus must be exact).
  If opening the Teleport tab right after a far jump still freezes, switch it to placesCached + a refresh in the
  background (the Catalog already sweeps one provider per frame).

## ASK-T1-mxr31erj (Z09-f, place providers under the warp) · 2026-12-17
- G12 `Catalog.pumpPlaces`: paused while `ctx.streaming.quiet || ctx.features.teleport.busy` (`calmAt` = last such
  frame, or a warp-less jump); 3 s hold after it (`JUMP_HOLD_MS`, was 6 s from the end of quiet), then ONE real call per
  0.5 s until 10 s after the arrival (`SLOW_WINDOW_MS` / `SLOW_STEP_MS`), then the normal one-per-frame sweep.
- G02 `Teleporter.sampleSeen` task: waits (returns false) while the warp is up / quiet and 3 s after, one live call per
  0.5 s; a source whose last call took ≥ 20 ms is not called, its LAST list is remembered instead.
- `places.ts findById`: reads every provider's LAST list first (new registry T2 hook `placeSourceLast(i)` /
  `placeSourceMs(i)`); a provider is re-asked live only if its last call was < 20 ms (`LIVE_ASK_MS`: live poses of
  cheap/moving places) or it was never asked; a full miss asks live only the providers whose feature prefixes the id.
  The fuzzy matches (`resolvePlace` → `all`) now run over the cached lists (no live sweep of every provider).
- Not done: the `places` command and the god Teleport tab still use the exact live `registry.places` (menus/listing).

## ASK-T1-mxr54yl9 (Z09-h, teleport / camera single frames on far arrivals) · 2026-12-17
- Cause (by reading): terrain's uncollided `heightAt` routes cold highway edges SYNCHRONOUSLY near the focus (exact
  carving, `terrain.exactCarveRadius`). The camera's ground clamps never used `terrain.setCoarse` → the first camera
  frame at a fresh place paid the routing (the 1.9 s 'camera' hop); the teleport's arrival heights routed in the
  anchor / reveal frames.
- Camera: `camGround(ctx, x, z)` (camMath.ts) = `groundHeightAt` in coarse mode (ref-counted, try/finally). Used by
  every camera ground query (Occluder.clampAboveGround, DroneCam, FreeCam, PlaneRig crash shot, Showcase, director
  Shots.groundAt, shrapnel Candidates.groundAt). New camera code: never call `world.groundHeightAt` directly.
  Spans in CameraRig.update: `camera.frame` (CarFrame + doSnap), `camera.plane`, `camera.chase`, `camera.cine`.
- Teleporter: after the warp is opaque, BEFORE the anchor, the arrival heights (target + air run-up point, ABSOLUTE)
  are warmed one per frame under `terrain.setExact` (`queueWarms` / `warmOne`); nothing moves during them (the shift
  and the place stay in one frame: a player left at the old shifted spot would trigger core's auto origin shift).
  Retarget while covered (`go()` in stream / warm) now re-runs the warm + anchor on the next frame. Spans:
  `teleport.swap|become|shift|stream|fx|warm|pose|place|snap|ready|road|before|arrived|finish`.
- Not mine: 'env' 980 ms in the Megastructure hop (env owner), the routing cost itself (terrain / highways).
- **ASK-T6-mxrdkz22 map overlays** (fuse scorch strokes). `src/ui/map/overlays.ts`: `mapOverlays` registry
  (add → remove fn, `stamp()` for redraw, `anyHot`, `summary()` → agent state `map.overlays`), `StrokeLog` (LOCAL
  segments in → ABSOLUTE Float64 pairs, joins contiguous / reversed segments, NaN pair = pen up, drops oldest quarter
  when full, registers via `ctx.nav.addOverlay` lazily), `FUSE_SCORCH` styles by cord kind. Contract:
  `INav.addOverlay?` + `MapStrokeOverlay` in contracts.ts (read live; bump `version`; `hot` = ember at the last point
  for 1.5 s). `MapRenderer.drawOverlays` (before events: halo + core, 1.2 px decimation, `stats.overlayPts`),
  MapScreen redraws on stamp change / hot at the 10 Hz live tick. Fuse hook = `src/features/fuse/Render.ts` (charSeg
  / clearChar / dispose, marked T2 hook). Glow colours must be '#rrggbb' (glow sprite appends alpha hex).


## ASK-T1-mxrd93ev (2026-12-17) · teleport hitches: live feeds + wonders catalog
- `src/camera/pip/PipRenderer.ts` after(): no scene pass while `ctx.tasks.covered()` (fade / warp holdCover),
  `ctx.streaming.quiet` or `features.teleport.busy`; insets keep their last image (`refresh` stays set → catch up after).
- `src/features/wonders-ui/Catalog.ts`: `refresh()` is now a staged machine (`beginRefresh` + `refreshStep`:
  wonders · giants · landmarks · places (≤ 4 terrain samples per slice) · sort). `refreshSliced()` runs it through
  `ctx.tasks` (owner wondersUi, priority -1, span `wondersUi.catalog` per slice); sync `refresh()` stays for commands.
  The S01 wonders query is capped to `structures.settledRadius()` (≥ 2 km): right after a jump only a few km are settled.
- WondersUi.uiUpdate: no rebuild while quiet / teleport busy / covered (refresh 0.6 s after it calms).

## IN-mxzr1uk914 / FR-0001 · tracking shot (`freecam track me`) · 2026-12-23
- `FreeCam.startTrack / follow / stopTrack / dolly / aimAt`: rig = subject aim point + smoothed heading; `off` / `sOff` in
  the rig frame (x right, y up, z forward). Follow = velocity-change kicks into `critStep` (inertia, no steady-state lag at
  any speed). While tracking the move tween is in RIG space (don't origin-shift it). `place()` / `start()` end it.
- `Photo.track(angle, opts)` / `trackUi` / `cycleTrack` (raw key L in free cam). While tracking, `setInputMode` is null:
  keys, sticks and `hold …` drive the character again; only `TRACK_KEYS` + wheel stay with the camera. Phone stick is
  routed to `input.touch` (`touchDrive`). `timeAuto` = free cam's own 10 % (nobody chose it): tracking runs at 100 %.
- `syncWalkerView`: any photo camera puts a first-person walker in third person (the avatar is hidden in 1st), restored on
  exit. Fixed free cam ignores agent `hold moveX/moveY` (they moved him AND the camera). Agent `hold` got run / jump.
- Not run in a browser (typecheck + reading only). Known, older: in fixed free cam on foot the keyboard / mouse still
  reach the walker too (input mode 'free' fills the same generic block he reads).

## IN-my13edpp18 / FR-0005 · takes survive landings · 2026-12-24
- All in `public/endpoint/film.mjs` (recorder v3); land.mjs and vite.config.ts are untouched (a "take running" marker would
  have held the land lock for minutes, round the clock). Two independent holds from `gca.ready()` to the end: `HOLD_SCRIPT`
  (Vite client's message / close listeners muted while `window.__gcaHold`) and CDP `Fetch` on main-frame documents → 204.
  Backstop: `film()` runs `main()` again when the page was replaced while held (`pageLost`).
- `servedVersion()` reads endpoint.md from the dev server before and after the load: changed = load again (mixed modules).
- Fixed on the way: the temp frames of every take WITH sound were never deleted (the `else rmSync` hung on `if (audio)`).
- Not run in a browser (build-don't-test rule): checked by reading and a Node check of HOLD_SCRIPT with a fake WebSocket.
- Known gap: a worker the game restarts mid-take is fetched fresh, so it could be the new version's.

## IN-my14kl5p21 / FR-0008 · film time = game time at any fps · 2026-12-24
- `Engine.filmStep(dt)`: dt > 1/30 s = n whole ticks (fixed steps + update) of ≤ 1/30 s, only the last one renders. Two causes
  fixed: `maxSubSteps` 4 (10 fps needs 6; film mode ignores it now) and `calmFrames` (100 ms frames > `fadeSettleMs` 40 were
  never calm, so each warp sat out `maxWaitS`: the "2 s behind"). dt clamps at 1/30 in features also stop biting.
- `engine.frame` counts DRAWN film frames (the event log's frame index); `engine.filmPartial` = true in the undrawn
  sub-ticks: anything that must run once per film frame (projection, captures) checks it.
- `core/nogc.keepUpdateRanges`: in later sub-ticks `setUpdateRange` adds instead of replacing (no upload happened between).
  Raw `clearUpdateRanges(); addUpdateRange()` sites are not covered: at < 30 fps they may upload one tick's range late.
- Recorder v4: `pace()` = real time per GAME second (30 ms per 1/30 s in the preroll, 100 while `gca.film.busy()`).

## IN-my14svu022 / FR-0009 · fast preroll + batch filming · 2026-12-24
- Recorder v5 (`film.mjs`): takes are objects (`makeTake`; options = shot list, then the scene's `#!` lines, then the command
  line), `openBrowser / loadPage / preparePage / captureTake / finishTake`; `film()` loops over takes, a lost page = that take again.
- `Engine.filmStep(dt, draw = true)`: draw = false = same step, no render, but `scene.updateMatrixWorld()` (else muzzles and the
  event projection read stale matrices); `uploadsWait` keeps partial upload ranges until the next drawn step.
- `filming/Skip.ts` (`gca.film.skip`): one drawn step per game second; real time only while `waiting()` (2 = teleport / lazy code,
  1 = `terrain.arrivalReady` false or `pendingWarms()` in core/warm.ts). The recorder draws the last game second at the old pace.
- `filming/Reset.ts` (`gca.film.baseline / reset`): generic, no list of features: CONFIG leaves, settings, `save.data.features` and
  EVERY god item with get + set go back to the baseline; commands the scene used get `off / stop / clear / restore` when their doc
  has that word (never "off" of an `on|off` switch); then despawn, restoreAll, cleanup, requestReset, teleport home. `dirty` lists
  what is not back: the recorder then loads a fresh page. New feature with its own scene state: listen to `'filming.reset'`,
  or give it a god item with get / set. Reset plays 4.6 s at the end so looping synths close (they go after 4 s of quiet).
- Fast takes pin a teleport's warp to 2 s of game time (`FilmingApi.arrivalS`, `coverT` in Teleporter): it arrived after 0.8 s
  undrawn, 1.9 s drawn. In `Skip.ts` the sound of step n renders while step n+1 plays (sound was ~45 % of the time).
- Measured in the task's one browser run (busy machine, own dev server): 20 s preroll 81.6 s → 36 s;
  `gca.film.reset()` 11–13 s versus a 127 s page load, and a take with sound worked after it.
- NOT seen in a browser: what was fixed after that run, i.e. the 2 s arrival, the sound overlap (faster than 36 s, unmeasured),
  the reset's exact start pose and its wait for slow motion (that run's resets were `dirty`: 48–63 m off, once 0.35× time), and a
  whole `--batch` with the reset between shots. The recorder's side of it ran against a faked page (events.json, sheet, wav,
  mp4, strict stop, dirty reset → fresh page). First real batch: read the `reset` lines in the `.txt`; a dirty one costs a page
  load, not a wrong shot.
- Real-second timers (`setTimeout` releases of `holdTimeScale`…) last longer in game time during an undrawn preroll.

## IN-my1aiicz29 / FR-0016 · `camera frame jets` · 2026-12-24
- `src/features/skyframe/`: `Frame.ts` = CameraOverride 'skyframe' (rawFov, blend 0 = cut), `index.ts` = command (`camframe`, alias
  `skyframe`; `cam frame …` goes there from DirectorFeature.cmdCam, every other `cam …` stops it), god item, Codex.
- Distance is solved in closed form, not searched: a point (x aside, z toward the lens) fits when |x - cx| <= t (D - z), so
  D = (max(x + t z) - min(x - t z)) / 2t, t = fill * tan(half lens). 6 silhouette points per plane. `zoom` solves the lens instead.
- Members carry a weight (eased 0..1). A hit one keeps its SLOT (moves with the group): following the wreck pulled the camera back
  at 1500 m/s. Selection: planes without a `flight` (put there by a scene) beat ambient traffic by 15 km.
- `ctx.features.formation.flying() / pending` (hook). Formation / bomber / strike cams and the director check the owner
  'skyframe': a new automatic aircraft camera should do the same.
- Checked: typecheck, and the real Frame.ts bundled with vite against fake planes (fill exact at every angle, 1 / 5 / 15 jets, 9:16
  and 16:9, losses, a new group). NOT seen in a browser.

## IN-my1p6crg37 / FR-0024 · `camera frame jets me` = only my plane · 2026-12-24
- Cause: `me` ADDED your plane to the nearest group, and with nothing staged that group was ambient traffic (36 km off; density off
  thins out over seconds), so the anchor sat between the two. Now `FrameWant.me`: `only` (me / mine / my) returns [ME] in
  `Frame.pick` and never takes newcomers; `with` (us / with me) = `Frame.wing()`, seeded at your plane.
- Plain `camera frame jets` while you fly a jet takes yours before ambient ones. After a crash it holds the wreck, then your next flight.
- God item `skyframe.me`, json `mine`. Checked by typecheck and reading only, NOT seen in a browser.

## IN-my1u9ei241 / FR-0028 · multi-camera takes (`cams add`) · 2026-12-24
- `src/features/multicam/`: `Cam.ts` = one extra camera (pose + a solver of its own, never on the rig): `FreeRig` stands in for
  `Photo` so photo mode's own `cmdFreecam` parses `freecam at | look | move | track` onto a private FreeCam; `ViewRig` = hood / chase
  (own HoodCam / ChaseCam on a shared `SharedCar` CarFrame), cockpit / wing (PlaneCameraTarget eye / wingCam), a rigid chase and a
  slow orbit for anything else; `frame` = a SkyFrame of its own (`skyframe.command(args, on)` now takes the camera to drive; `offRig()`
  shadows `rig.setOverride` while it starts so it never lands on the game camera).
- `Capture.ts`: `shots()` lends the ENGINE camera each pose in turn and calls `engine.render(0)` (same post chain / grade / pools),
  reads the canvas back as JPEG, restores the camera, followers (`camera/pip/followers`), stats. Shadow map of the tick is reused
  (`shadowMap.autoUpdate` off). Screen-space passes (heat, rays, turbo) are off for the extra renders; no bloom chain = `engine.post`
  null for them.
- **Union culling**: terrain tiles, props, NPCs, traffic, giants… cull by hand with `THREE.Frustum` against the game camera in update.
  While extra cameras film (`engine.filming` + ≥ 1 camera) the three leaf tests of `THREE.Frustum.prototype` (intersectsSphere /
  intersectsBox / containsPoint) answer "this frustum OR an extra camera's" outside renders; inside a main-scene render
  (`scene.onBeforeRender / onAfterRender` chain, counter `wide.drawing`) they are exact. The patch is installed on first use and
  stays (one flag test). `poolTick.everyRender` (hook in core/InstancedPool.ts) refills the LOD bands for every render's camera.
- Hooks: `gca.film.cams()` / `shots()` (Agent.ts), `where.cams` per event (filming/Log.ts flushProjection), `poolTick` (InstancedPool).
- Recorder v9 (`film.mjs`): the camera list is read once at frame 0 (`gca.film.cams()` = cameras with a picture); per grabbed frame ONE
  evaluate = `frame()` then `shots()`; frames in `<tmp>/<cam>/`, `<stem>-<cam>.mp4` + `.sheet.jpg`, `cameras` in events.json and in
  the result line, `missing["video-<cam>"]` → exit 3. `shotRealSeconds` / `encodeRealSeconds` in events.json (the timing table's source).
- Known limits (in the endpoint page): detail (LODs, spawned people, streaming) still follows the player / main camera; shadows are
  the main camera's; an extra camera's `zoom` SkyFrame starts from the game camera's position.
- **Seen in a browser** (the task's one run: own dev server on 6002, `film.mjs --batch` of 3 shots, vertical 30 fps, medium): 1 / 2 / 4
  cameras all OK, exit 0, no page errors; sheets of main / low / top / hood show the same blasts on the same tiles; `where.cams` filled;
  hood camera = the car's hood, then a chase view of the wreck after the car blew up; `cams low freecam move back 10 up 4 over 3` sent
  3.5 s into the shot pulled the low camera back in its video. Times: 450 ticks in 112 / 219 / 495 s, sheets +
  encoding 28 / 66 / 159 s (docs/FILMING.md §8). Reset between shots clean (11–12 s).
- NOT seen in a browser: `freecam track`, `cam cockpit / wing / orbit`, `camera frame …` as extra cameras, `cams view`, `--dry` with cameras, the recorder's re-read of `moves` at the end of the shot, and the DOF → tilt-shift swap for the
  extra pictures on High (added after the run). Typecheck + reading only.
- Follow-up idea: an extra camera costs as much as the main one (render + readPixels + JPEG + CDP transfer per picture, ~0.25 s at
  1080x1920); encoding the MP4s in parallel and async JPEG encodes would cut the wall time.

## IN-my1vul6f42 / FR-0029 · faster takes (recorder v10) · 2026-12-24
- **Page side** `src/features/filming/Take.ts` (`TakeRunner`, behind `gca.film.caps / run / drain / timing`): the recorder's frame
  loop in the page. A drawn frame goes to a pixel-pack buffer in the task that drew it (`kick`), is fetched when its GPU fence
  signals (`collect`, at most 2 in flight) and POSTed raw (RGBA, bottom row first) to the recorder's `sink`. `--dry` = `grab: [16
  sheet frames]`, the rest undrawn (one per game second + the step before each sheet picture). `timing` (ms by cause) is fed by
  both loops: Agent's classic `frame / advance` go through `filming.step / sound / grabbed` (T2 hooks). `engine.renderMs` (hook).
- **Recorder** `public/endpoint/film.mjs` v10: `openSink` (HTTP on 127.0.0.1, CORS open), `openPipes` (per camera one x264 ffmpeg +
  one tile ffmpeg on stdin, `.part` files renamed at the end, gaps of a removed camera filled with its last frame), the fast branch
  in `captureTake`, `FastFail` → the same take again with `t.classic` (fresh page), `tm` = the `time` lines / `timing`.
- **`--keep`**: browser spawned detached, port from `<profile>/DevToolsActivePort`, state in `%TEMP%/gca-film-kept-<hash of url|quality>.json`
  (pid, port, profile, targetId, served version), a detached `film.mjs --kept-watchdog <file>` closes it after `ttlMin` idle minutes
  (file mtime; a run touches it every 60 s). The next run adopts the target, takes the baseline's `gca.film.reset()` path.
  `kept` set = this run owns it (exit handler kills it); `leaveBrowser()` hands it on.
- **Measured** (the task's one browser run: `node scripts/perf/film-timing.mjs --url http://localhost:6002/`, 2 recorder runs,
  4 shots, own dev server): docs/FILMING.md §8. Classic take 160 s shot = sound 43 · readback 38 · JPEG 31 · DevTools 17 · sim 16 ·
  draw 16, + 44 s encode. Fast: rehearsal 101 s (kept page), take 179 s. Fast loop, kept-page adoption, sheets and MP4 all worked
  first time (exit 0, no page errors, sheet looked right side up, same colours as classic).
- **Gotchas**: offline sound is the wall: a busy shot renders at ~1/3 real time (15 s = 40–65 s), whatever the fps. Pipelining it
  one step ahead would need every `.value =` / `start()` in the audio code to read a logical clock (481 sites): not done. The MP4 of
  the classic loop is full-range (`yuvj420p`, from the JPEGs): the fast one asks for the same. `wait loaded` is tick-bound (same
  ~5–12 game s whatever the real time).
- **Round 2 (landed after the measurement, NOT seen in a browser, not measured)**, each aimed at a number of that run:
  `i420.ts` + a frame worker (blob URL, source = `toI420.toString()`; probe at first use, main thread converts when it does not
  answer): frames cross as I420 top-down full range (`&fmt=i420`; the recorder picks ffmpeg's input per first frame, RGBA of v1260
  still works) · `engine.onFilmSim` (hook after the update of a film step's last tick): the step's sound starts there and overlaps
  its drawing + readback · `Skipper.holdOnly()`: steps held by `wait loaded` alone skip the real-time floor · `StageReset.run(used,
  quiet)`: no 4.6 s of loop fade-out after a take that rendered no sound (`heard` flags on TakeRunner / Skipper) · x264 `veryfast`
  in the fast loop. Checked without a browser: the conversion through ffmpeg (orientation, every corner of the colour cube; `+ 511`
  keeps pure red / blue from wrapping), the worker source with stubs in Node, the ffmpeg command lines, presets on the filmed take.
- **Follow-up FR-0029-b**: measure round 2 (`node scripts/perf/film-timing.mjs --url http://localhost:6002/ --only B`, then the same
  with `--no-audio`) and replace the "v1261 … NOT measured yet" paragraph in docs/FILMING.md §8 and the "Since that measurement"
  block in public/endpoint/features/FR-0029.md. If a fast take logs `loop    classic (the fast loop failed …)`, the reason is there.
- Ideas left: the offline sound itself (a third of real time in a busy shot) is the wall now; a draft sound for rehearsals
  (render a step's sound while the next step simulates, with a logical `currentTime`) would hide it behind the simulation.

## FR-0029-b · recorder v10 round 2, measured (+ recorder v11) · 2026-12-24
- **Measured** (own dev server on 6002, `film-timing.mjs --only B`, game v1261; tables in docs/FILMING.md §8 and the FR-0029
  fragment). Four runs, not the two of the spec: with sound on a fresh page, `--no-audio` on the kept page, then the with-sound
  pair twice more (decision: the first take missed 2 min by its preroll, and only a kept-page take could say whether the goal holds).
  - Rehearsal `--dry --fps 10`: **38.6 s** without sound (goal < 1 min met), 68.9 s with sound, both on a kept page.
  - Take 30 fps 1080x1920 with sound: **113.1 s** on a kept page that had loaded the place twice (goal < 2 min met), **134.3 s**
    when it had loaded it once (NOT met: preroll 56 s), 223.8 s as the first shot of a fresh page. `--no-audio`: 68.1 s.
  - The take's shot: 135.9 s (v1260) → 61.3 / 61.9 / 83.1 s. Waiting for the recorder 27 → 0.1 s, sound left 64 → 16–22 s.
  - No take fell back to the classic loop: nothing to fix in Take.ts. Sheet upright, colours right, MP4 450 frames `yuvj420p`.
- **The preroll depends on how often the PAGE has loaded the place**, not on the recorder: `wait loaded` 48–60 s the first time,
  29–54 s the second, 14–16 s from the third (same 5.1 game s every time from then). FR-0029's "preroll 70 → 24 s" was a first
  load against a third. Per-worker caches in the terrain pool are my guess (WorkerPool.ts has a "warm each worker's own
  caches" job): asked T1. Until then: rehearse in the kept page before the take.
- **`wait loaded` reply** now carries the second each kind was last missing (`waited for land 13.4 s, giants 1.9 s`): T2 hook in
  `src/features/loaded/index.ts` (`Wait.until`). Use it before guessing what a hold waits for.
- **Recorder v11** (`public/endpoint/film.mjs`), found because run 3 lost its rehearsal: the kept page's watchdog took ONE
  `/json/version` that did not answer within 3 s (a page loading, machine at 100 %) for a dead browser and closed it under the
  run; the recorder then polled the dead browser for `--load-timeout` (a closed WebSocket swallows `send`). Now: the watchdog
  looks at the browser's pid (and leaves when the state file belongs to another browser: `--kept-watchdog <file> <pid>`),
  `keptAlive(k, tries)`, `Cdp.dead` / `fail()` reject at once, `Inspector.targetCrashed`, a died browser = a retake in a new one
  (`died` in `film()`), the kept file is touched every 20 s. NOT run in a browser after the change (`node --check` only).
- `film-timing.mjs --no-stop` leaves the kept page for the next run of the script (that is how to measure a kept-page rehearsal);
  `audio` is in its history rows now. The machine's load moves every number by ±30 %: another project's x264 on 11 threads was
  running during the 83 s shot.
- Left: the take's walls are now drawing (17–19 s), the GPU handing frames over (13–24 s), simulation (13–17 s), sound (16–22 s);
  a rehearsal's is the sound (17–32 s). A draft sound for rehearsals is still the idea with the most seconds in it.

## IN-my1yu7xr43 / FR-0030 · film on a cloud GPU, `--serve`, recorder v12 · 2026-12-24
- **Recorder v12** (`public/endpoint/film.mjs`), no game code touched:
  - GPU section above `openBrowser`: `GPU_MODES` (d3d11, metal, vulkan, anglevk, egl, gl, default, software), `launchBrowser(exe,
    mode, detach)` (the old launch, both the piped and the `--keep` detached one), `tryGpuMode` (start + a WebGL 2 context in a
    blank page + `Browser.getVersion`), `startBrowser` (asked mode, else the OS's modes in turn; winner remembered in
    `<tmp>/gca-film-gpu.json`), `dropBrowser`, `gpuCheck` (`--gpu-check`). Software = `SOFTWARE_GL` regex or no WebGL 2 →
    `gpuError`, thrown again by every later take of the run. `gpu` goes into the `.txt`, `events.json` and the kept-page file.
  - `serveGame` / `readZip`: `--serve <folder | zip>` (zip read from its central directory, stored + deflate; port = 20000 +
    hash(path) % 12000 so `--keep` finds its page, any free port when taken). `base` is a `let` now, set at the top of `film()`.
  - Linux: `--no-sandbox` as root (or after a start that fails on the sandbox), `--disable-dev-shm-usage`, no `xdg-open` without
    a display, `FFMPEG_PATH`, Chrome looked for in `/usr/bin/google-chrome-stable`, `/opt/gca-film/chrome-linux64`.
  - Chrome keeps only the LAST `--enable-features` switch: `Vulkan` is the only one; add to that one list, never a second switch.
- `public/endpoint/film-cloud-setup.sh` (ships in every build; `scripts/film-cloud-setup.sh` = a 1-line wrapper): apt packages,
  Chrome .deb or `--cft`, Node 22 under `/opt/gca-film/node`, the NVIDIA EGL vendor / Vulkan ICD json (absolute library paths
  found through ldconfig, LD_LIBRARY_PATH, `/usr/lib64-nvidia`…), a last-resort unpack of NVIDIA's `.run` of the exact driver
  version, the `gca-film` wrapper, then `--gpu-check`. `set -u` without `-e` on purpose: a failed optional step is a warning.
- `scripts/film-pack.mjs`: `npm run build` + its own zip writer → `film/gca-film-kit.zip` (git-ignored, 11.8 MB at v1262; `.sh`
  forced to LF and mode 755; `.map` left out). The zip root IS the build.
- **Seen working (Windows laptop, the task's one game page load)**: `--gpu-check` (d3d11 GPU; `--gpu vulkan` = GPU on the AMD
  driver; `--gpu egl` = Basic Render Driver = caught; `--gpu software` = SwiftShader = caught, exit 1), a take stopped with exit 1
  before the page loaded (piped and `--keep` detached start), the zip checked with Python's zipfile, and a `--dry` rehearsal
  filmed from the zip (fast loop, sheet looked right, `gpu` line + field there).
- **NOT run: anything on Linux** (no WSL, no Docker here), nor the setup script beyond `bash -n`. Flags = Chrome's documented
  recipe for headless Chrome on a Colab T4; loader files = how Colab mounts the driver. Also not run: `--serve` with `--keep`
  across two runs, `--serve <folder>` (only the zip), `--cft`, the `.run` unpack.
- When the channel sends back a failure: the `modes[].log` lines of `--gpu-check` are the browser's GPU process errors; the
  setup output says which of libEGL_nvidia / libGLX_nvidia was found and which json it wrote. Likely suspects in order: the
  libraries not mounted (NVIDIA_DRIVER_CAPABILITIES without `graphics`), `vulkaninfo` listing no device, Chrome's Vulkan
  feature failing while `anglevk` / `egl` work (then that mode wins by itself).
- A cloud session has 2–4 vCPUs: sim, sound and x264 are CPU work, so one cloud take may be slower than the laptop's (said in
  FILMING.md §2l). Nothing measured there.

## IN-my1zpl9e44 / FR-0031 · record once, render any camera later (`--tape`, `--replay`, recorder v13) · 2026-12-24
- **Design: a generic scene tape, no per-feature code.** `src/features/scenetape/`: `Recorder.ts` walks `engine.scene` after every
  tick the way three's renderer does (visible, camera layers) and writes what a draw depends on, first tick = everything, later
  ticks = deltas: world matrices (flat: every renderable gets its matrixWorld, no hierarchy), buffers (by `version`, then by content:
  a shadow copy from the 2nd change on, only the changed range), geometries (attrs / index / drawRange / instanceCount / bounds),
  InstancedMesh (count, instanceMatrix / Color), BatchedMesh (three's internals: `_matricesTexture`, `_colorsTexture`,
  `_instanceInfo`, `_geometryInfo`: the replay's own BatchedMesh culls / sorts per camera), SkinnedMesh (bone matrices), materials
  (every own property by type + a watch list per tick), uniform "cells" (`{ value }` objects by IDENTITY, so shared uniforms stay
  shared), textures (data / canvas pixels, 2D render targets read back every 15 ticks, the PMREM environment = a cube render target
  with one mip per roughness, read through a framebuffer of our own, once per texture), lights (32 numbers each), fog / background /
  environment / exposure / bloom, the camera, multicam's cameras (`MulticamApi.poses()`), the subject (`control.handoff()`), the
  origin offset, a 129 x 129 ground-height grid (8 m) in the head. `Player.ts` takes the live world out of `engine.scene`, rebuilds
  the recorded one under one Group and renders through `engine.render` (same post chain). `format.ts` = records (JSON + binary).
- **`shaderTap.ts`** (imported FIRST by `src/main.ts`, installs only with `?agent` / `?tape`): `Material.prototype.onBeforeCompile`
  becomes an accessor; the stored wrapper remembers the shader a hook left (unresolved sources + its uniforms object). One wrapper
  per hook function, `toString()` = the hook's (program cache keys unchanged), unhooked = three's own function (materialVariants /
  drawAudit compare against it). Uncompiled at capture time → `renderer.compile(obj, camera, scene)`; a custom depth material → a
  stand-in Mesh; compiled before the tap (live `tape rec` without `?agent`) → `properties.remove(material)` + compile.
- **While a tape is armed, `THREE.Frustum`'s three leaf tests answer true outside renders** (Recorder `wide`, like multicam's union):
  hand-made cullers hide nothing, so a replay camera can look anywhere. The recorder arms it BEFORE the scene (`gca.film.tape.arm()`).
- **Hooks**: `Engine.onTicked(drawn)` (after every tick, film or live) · `main.ts` first import · `Take.ts` (`o.replay` branch,
  `tape.settle()` AFTER the readback: the picture must be read in the task that drew it) · `filming/types.ts` (`replay`,
  `replayFrom`) · `Agent.ts` `gca.film.tape` · `multicam` `poses()`.
- **Recorder v13** (`public/endpoint/film.mjs`): `--tape` → sink `POST /tape?seq=` → gzip level 1 → `<name>.replay` (`openTape`);
  `--replay <file>` → `replayTake()` (sink `GET /tape` streams it un-gzipped; the page pulls it record by record, forward only),
  `replayCams()` (`--cam`, `--cams "name: spec; …"`, the scene's `cams add` / `freecam` lines), events of the take re-projected per
  new camera (`gca.film.tape.marks / marked`), the take's `.wav` copied. `scripts/tape-info.mjs` = what a tape holds (no browser).
- **Gotchas found by running it** (each cost a run):
  - three's `isMaterial` / `isMesh…Material` flags are OWN properties set in constructors: test a class with
    `C.prototype instanceof THREE.Material`, and never copy `is*` keys between materials.
  - r187's PMREM is a `WebGLCubeRenderTarget` with `texture.mipmaps = [{ width, height } per lod]` + `isPMREMTexture`; its texture has
    NO `renderTarget` back-reference. Without it every metal is black. The replay builds the same kind of target, `initRenderTarget`,
    then `texSubImage2D` per face and level into three's `__webglTexture`.
  - `renderer.compile(child, camera, scene)` with a child of `scene` counts the child's lights twice (wrong programs): prewarm with
    the scene itself.
  - The recorder's WeakMaps must be new for every tape: a second tape in a kept page was missing everything the first one knew
    (0 lights, 159 objects, replay crash on a null vec4).
  - Replay materials are NOT disposed on close (their programs stay: the next render of the same tape opens in 3 s, not 40);
    program keys of patched materials are content hashes of their sources.
  - A frozen live game still reaches `engine.render()`: HeatHaze swaps in `engine.post = direct` while a blast's haze lives, PiP
    replaces `engine.render`. Replay frames use `Engine.prototype.render` and drop any post processor that is not the bloom chain.
  - Undrawn ticks (a `--dry` rehearsal draws ~1 tick in 30) never ran object `onBeforeRender` hooks: the sky dome fell back to a
    unit sphere at the origin (pale sky on most replay frames). The recorder runs own-property hooks itself on undrawn ticks.
  - `.smoke/` is wiped by something on this machine: test outputs go to `film/` (git-ignored).
- **Seen in a browser** (own dev server on 6002, one session, GPU, medium, vertical): two scenes (3 tanks + 10 bombs in open country, 8 s; 5 cruise missiles on the Vertigo garage downtown, 14 s), each rehearsed
  `--dry --fps 10 --seed 7 --tape`, then `--replay` at 30 fps 1080x1920 with `main` + the take's `low` + new `track side` / `orbit`
  cameras. The replay's main sheet matches the take's sheet tile for tile (smoke, fires, debris, traffic, the director's cut to the
  missile cam), `low` matches too, the new cameras show the same blasts. Numbers in docs/FILMING.md §2m (tape 31 / 55–78 MB, replay
  ~0.1 s per picture, 14 s from one camera in 41 s on a kept page). Six record / replay cycles were needed: every gotcha above came
  out of one. Last look: the only visible difference is the missile cam's picture-in-picture inset (drawn by the live PiP renderer
  outside the scene: in the take, not in the replay)
- **NOT seen in a browser**: the live `tape rec / play / cam / save` commands and their god-menu items, `--start`, a moving tripod
  seen in a picture (`final2` rendered one: exit 0, video not looked at), `--replay` of a file saved by `tape save` (un-gzipped),
  SkinnedMesh and cube-face (non-render-target) textures in a tape, a tape from `--quality high` (bloom chain) or from a plane /
  ship / people scene, tapes longer than 14 s, `--classic` with `--tape`, the cloud (Linux) recorder.
- **Left / ideas**: frames between ticks are not interpolated (60 fps = each tick twice) · LOD / streaming still follow the take's
  camera and player · screen-space passes (heat, rays, turbo, photo DOF) are off in a replay · 2D render-target textures (portals,
  live screens) refresh every 0.5 s · morph targets and CompressedTexture / 3D textures are noted, not recorded · the snapshot is
  made in one synchronous capture (hundreds of MB in memory at once) · a replay could re-render the sound per camera if the tape
  carried the audio events.


## FR-0031-b · replay tape extras: between-tick pictures, inset + heat in replays, cockpit / wing, live fixes · 2026-12-24
- **Between ticks** (`Player.at(t, blend)`, helpers in `scenetape/extras.ts`): the next tick is READ AHEAD (`peek`, records kept
  un-applied in `ahead`), `prepare` builds blend tables against the unblended current tick, `applyBlend(k)` writes the in-between
  state, `unblend` puts the tick back (always before the next apply: `seek` and `at` call it). Blended: object world matrices
  (decompose → lerp place / scale, slerp rotation; pure translation has a fast path), InstancedMesh instance matrices (the changed
  range widened to whole matrices), skinned bone arrays (element-wise), light place / target, number uniforms whose NAME looks like a
  clock (`/time|clock|now/`, only when they ran on by < 0.25), the take's cameras, the subject (`sub`) and its body frame (`sf`).
  **Never blended: a jump.** `continuous(prev, cur, next)` = the next move must be the last move ± (0.3 m + half the last move); the
  place one tick ago is kept per object id (`mot`, Float32Array × 4), per instance buffer (`BufP.prev`, synced range by range) and
  per light (`userData.tape*`). That is what keeps a pooled slot handed to another thing (InstancedPool band refills reorder
  slots!), teleports, re-bases and origin shifts (`org` differs → nothing blended) from smearing. Zero-scale matrices (hidden pool
  slots) are skipped. 30 fps = k is 0 = the old code path, bit for bit. Not blended: particle / vertex buffers, BatchedMesh tables,
  textures, colours, material numbers, the inset's rectangle.
- **Tape format additions** (`TickJson`, all optional, old tapes still play): `sf` (subject body px py pz + quaternion), `mt`
  (mounts: eye, wing camera, wing target, two lenses; written when they change), `heat` ([chroma, fx clock, x y z R weight …],
  `[0, t]` = ended), `pip` (PipDef per view: camera, rect as fractions, look numbers, refresh flag; `[]` = ended).
- **Cockpit / wing** (`Cam.kind`): mounted on `sf` with `mt`. Recorder `subjectFrame()`: plane = `ctx.planes.cameraTarget`
  (object matrixWorld, `cockpitEye`, `wingCam`), car = `ctx.vehicle.object` + fixed hood eye (0, 1.05, 1.0) and a rear-fender mount,
  else handoff position + yaw / pitch with eye-level / over-the-shoulder mounts. Lens = the design lens through `aspectFov`.
  A tape without `sf` falls back to `sub`'s heading (no roll) and the car mounts.
- **Heat in replays**: `fx/blast/HeatHaze.ts` got a T2 hook: `HEAT_WORLD` (sources of the last update in LOCAL space, before the
  camera test; `held` = a replay is attached → `route()` leaves `engine.post` alone). The recorder writes it per tick; the player
  projects it per camera (`projectHeat`, a port of HeatHaze.update's maths) in a `scene.onBeforeRender` hook (only for
  `engine.camera`) and hands it to whatever `engine.post` has `setHeat` (the bloom chain on High; a `HeatDirect` of the tape's own
  on Medium: film replays set it for the frame, live playback installs it while `engine.post` is null and removes it on close).
- **Inset in replays**: `camera/pip/PipRenderer.ts` (ours): `LIVE_PIP.r` = the installed renderer (the recorder reads its `views`),
  `over` = called instead of the live views while set (the player sets it on attach, so the frozen game's inset never draws over
  a replay), `drawOver(place, time)` = the same passes for a renderer that is never installed (the player owns one; `place(cam)`
  moves riders / camera uniforms to the inset's camera, `place(null)` puts them back). The inset is re-rendered from the tape, once
  per tick when the take refreshed it (`f`). Default: over `main` only; `… pip` / `… nopip` per camera.
- **Live path, found by reading** (each would have broken `tape play`):
  - `holdTimeScale('scenetape', 0)` was an AUTOMATIC hold: with `autoslowmo off` the game ran on under the replay. Now in
    `game/timeOwners.ts`.
  - The command queue runs on sim time: `tape play; wait 6; tape stop` never reached its stop. `ICommands.advance(dt)` (T2 hook in
    `agent/Agent.ts` + `game/commands.ts`): scenetape's `uiUpdate` moves the queue clock while a tape plays (not while it opens:
    `wait` counts from the first picture).
  - The game froze only AFTER the tape had opened (seconds of shader compile with the car driving on, unseen): now frozen first.
  - The camera override read the pose back from `engine.camera` (the rig may have written its own there): now `player.aimed`.
  - `tape cam <typo>` left the replay with no camera: a list with nothing usable keeps the cameras that were drawing.
  - Things the live game adds to the scene top level during a replay are hidden right before each render (`sweep`), shown on close.
  - New: `tape speed X` (0.02–4, smooth through the blend), `tape smooth on|off`, the last moment stays at the end of the tape and
    the camera clock runs on (an orbit keeps circling), a ⏹ BACK TO GAME context button, god items "watch it from the cockpit" /
    "slow motion on / off".
- **Seen in a browser** (the task's ONE smoke run: SwiftShader, `?tape&quality=high`, machine at 82–91 % CPU, ~0.25 fps):
  `tape rec 2` on a jumbo in flight (60 ticks, 258 MB, 429 objects, no notes, no page errors) → `tape play orbit` (opened in 1 s on
  a page that had played a tape before) → `tape cam cockpit` (the jumbo's cockpit with its live instrument canvases, horizon ahead)
  → `tape cam wing` (the wing camera: engine, wing, trees below) → `tape stop` (the live world back, the plane flying on). The
  ⏹ BACK TO GAME button shows. A car blast taped too (60 ticks, 193 MB, 493 objects) and its replay opened in 17 s; its first
  screenshot starved (machine saturated), so that replay was not looked at.
  - The orbit picture (0.2 s into the tape) had white land without trees, the wing picture (1.5 s in) was green with trees. Read as:
    the tape was started 1–2 frames after `fly jumbo` at 0.25 fps, so it RECORDED the world still streaming in (which is also why
    that tape took 2.6 s per tick to record against 40 ms for the car). Not checked a second time: if a tape made in a loaded world
    ever shows white land in its first ticks, look at hooked terrain uniforms (snow line) in the first frames of `Player.load`.
  - `tape cam main` right before a screenshot still showed the wing: the new camera took effect one frame late (now `aim()` at
    once). `tape cam …; wait 2; tape stop` had not stopped after 31 s: the queue clock got the 0.1 s frame cap (now real time).
    Both fixes are NOT re-run.
- **NOT seen in a browser**: any between-tick picture in a film (`--replay --fps 60`), the heat shimmer and the inset in a replay
  (no blast haze / no feed was on screen in the run), `tape speed`, a ship / people scene, `tape save` → `film.mjs --replay` of
  that file (the download was made: 258 MB), the car replay's pictures, cockpit / wing on a car.
- **Follow-ups**: film `--replay --fps 60` on a GPU and compare with a 60 fps take · a missile take with the feed inset, replay
  `main` vs the take's sheet · blend particle buffers (same vertex count, small moves) · `--slow X` for film replays (events and
  sound would need remapping) · measure what a plane tape costs per tick on a GPU.

## FR-0031-c · replay tape on a GPU: verified, a live particle bug found, places blended, `--slow`, layers · 2026-12-25
- **How it was checked** (own dev server on 6002, `film.mjs --url http://localhost:6002/ --keep`, GPU d3d11, medium, 540x960, files
  in `film/c/`, git-ignored). Scene: `teleport parking-vertigo-street … feeds rec on; feeds on; feeds show vertigo for 30; gas 10;
  bombs 6 ahead 55 r 9 over 3; strike cruise nearest building count 2` with `--preroll 3` (what a scene does in its first `--preroll`
  seconds is NOT in the shot: put the action after it). Numbers: `ffmpeg -i take.mp4 -i replay.mp4 -lavfi psnr` (40 dB mean, 29–30
  worst, the worst frame looks the same) and the cadence of a 60 fps video = mean |frame n − frame n−1| on even against odd frames
  (`tblend=all_mode=difference,signalstats`; tblend drops the first frame: line 1 = frame 1 − frame 0).
- **The big finding: a take showed a smoke cloud its replay did not have, and the tape was right.** `fx/ParticlePool` reset its
  dirty ranges in `onUpload`, so every particle emitted AFTER `Fx.update()` in a frame that also uploaded (features in the `fx`
  slot run after core fx; late event handlers) never reached the GPU: the slot kept drawing the OLD particle while the CPU array
  (what the tape records) had the new one. During blasts the main pool (4400 at medium) takes 130–700 emits per tick and wraps in
  under half a second, so "old smoke" survived on screen only because its slots were overwritten by dropped emits. Something 8 km
  away (x ≈ 2100, z ≈ 8500 absolute, moving 120 m/s) emits into the main pool all the time: not looked for. Fix = a marked T2 hook
  in `ParticlePool` (`upHead`: slots `[upHead, head)` stay dirty for the next frame). After it a take and its replay match tile for
  tile, and the live picture can show less lingering smoke in heavy scenes (it is what the ring buffer really holds). **If T8
  wants the old look back: raise `caps.main` or find the far emitter, do not undo the upload fix** (a dry rehearsal, a 30 fps take
  and a 60 fps take each dropped different particles).
  - How it was found: the layer cameras below. Dead ends on the way, all ruled out by tape dumps (`film/c/probe*.mjs`, gone with
    the folder: 30 lines of node over the record stream each): group render order, the fireball shells, the dust wall, far
    plumes, wildfire columns, instance counts, uniforms. Lesson: when a replay lacks something, dump the tape first; if the tape
    has no such thing, the live GPU state is the suspect.
- **Layer cameras** (`Cam.only` / `Cam.without`, `TapePlayer.matte` / `unmatte`): `… only <name>` / `… without <name>` hide the
  objects whose material name or owner does not match, for that camera's render (film: around `Engine.prototype.render`; live:
  scene `onBeforeRender` / `onAfterRender`). Shadows are drawn with the first camera: layer cameras go after the full one.
- **Places between ticks** (`BufP.pos`, `posOf`, `Ahead.pts`, `PLACE`): a Float32 buffer that is the non-instanced `position` of a
  geometry, or an instanced / interleaved attribute named like a place (`/pos|offset|origin|cent(er|re)|translat|^[ai]?p$/`), is
  blended per item (first three numbers) when `continuous(prev, cur, next)`; `prev` is kept as for instance matrices (and a second
  range on the same tick now widens the kept range instead of losing the first: that was wrong for instance buffers too).
  GPU-simulated pools (ParticlePool `a0…a5`, GpuDebris `dbA…`, FireballMesh spawn records) are not places: their clock is blended.
  `PLACE_MAX` 400 000 elements. `player.mixed` counts bodies / instances / bones / places (film log + `replay.mixed`).
  Measured: tick→between against between→tick change, blast seconds: 1.3–1.7 with places, 1.4–2.0 `--smooth rigid`, 0.82–1.04 a
  real 60 fps take. In a still scene the ratio is huge on tiny numbers (x264 copies the between frame): compare only seconds with motion.
- **`--slow`** (recorder v14): film.mjs `slowOf` / `slowAt` / `slowTimes` (midpoint steps) / `slowOut` (tape second → film second)
  / `slowSound` (ffmpeg: one `atrim` + `asetrate` piece per stretch of equal speed, `concat`, padded and cut to the video's
  length; also used for `--start` without `--slow`, which used to copy nothing). Page: `gca.film.tape.warp(times)` →
  `TapePlayer.setWarp`; `frame()` takes the tape second from it and gives the cameras the film clock (`ct`). The recorder now
  always calls `gca.film.tape.smooth(...)`: a kept page remembered `--smooth rigid` from the run before.
- **A kept page does not pick up source edits** (vite's reload does not reach it, or film.mjs does not notice): after changing game
  code run `--keep-stop`, the next run loads the page again (~110 s here). Cost me two wrong conclusions.
- **Seen**: replay main = take (inset, heat shimmer, lens split, fireballs, thrown cars) · `cockpit` / `wing` on a car · `orbit … pip`
  · `--fps 60` · `--slow 0.2 --slow-from 2.6 --slow-to 3.4` (events: `tapeT` 3.0 → `t` 5.0; orbit circles through it) ·
  `--slow` sound: 13.633 s wav for a 13.633 s video · a gunzipped tape (= what `tape save` writes) through `--replay` · car → foot
  → dreadnought in one tape with `cockpit` / `orbit` following · a downtown rehearsal at 10 fps against its 60 fps replay.
- **NOT seen**: the live `tape speed / cam / save` commands on a GPU (only the film path was run), a live layer camera
  (`tape cam main only …`), people with bones in a tape (`mixed.bones` was 0 in every scene: crowds here are instanced), `--slow`
  below 0.2, `--slow` with `--start`, High quality. The `harbour` scene put the car in the sea (after a 30 s `wait loaded`): its
  quay crowd was never in frame.
- **Left**: the inset's picture still steps with the ticks (in slow motion it updates 30 × speed times a second) · sizes / colours
  / alpha of CPU particles step · one debris chunk near the camera was in a take frame and not in the replay (not chased) · cockpit
  on a car shows a lot of hood (eye 0, 1.05, 1.0).

## FR-0034 · fire starts and torn parts heard on their frame (recorder v15)
- **Why the review failed** ("sounds within 2 frames", instagramReels `pipeline/lib/crash/crash_review.py` `sound_sync`: RMS every
  5 ms smoothed over 3 hops, steepest rise within ±0.3 s of an event that has no other event within 0.3 s, needs ≥ 2 % of the
  loudest hop and ≤ 2 frames + 5 ms off): the pile-up's `fire_start`s are `wildfire.ignite` (sources `fleet.fire`,
  `damage.secondary`, `vehicle.fuel`, `api`), voiced only by `cine/FireSounds.onIgnite` (≥ 6 cells, token bucket 1/s, suck-in
  0.2–0.45 s before the whoomp, `d / 343` hardcoded: `--sound-sync` did not remove it); `traffic.carFire` has no sound at all.
  `part_torn_off` = `partDetached` (`fleet:N`) → `Sfx.partDetached` at the default spatial ref 7 m / max 190 m: at a film camera
  35–110 m away it is 5–20× quieter than the crash.
- **Built**: `Sfx.filmCue(kind, pos, size, level)` + `Audio.filmCue` (T2 hooks, only while `this.film` records; IAudio
  `filmCue?`), called by `FilmLog.cue()` from `add()` for every NEW `fire_start` / `engine_fire` (ignite) and `part_torn_off`
  (tear): one voice per kind per engine frame (same-frame events share it), `level = 1 / (1 + 0.6 × heat)`, heat decays with
  0.25 s (below 0.6 = light: body only, prio 5, ≤ 0.5 s of a voice; the pool cap is 22 at medium). Voice ref 45 m, maxDist
  2500. Events get `cue`. `Audio` skips `cineFire.onIgnite` during a take (T2 hook).
- **Recorder** `cueSync(wav, events, fps)` in film.mjs = the review's measure on the take's own wav → `audio.cueSync`
  (`alone`, `onFrame`, `off[]`) + a "cue sounds:" line in the `.txt`; null in a cut / slowed replay. Ran it on the old
  takes' wavs in node (40–130 ms per take).
- **NOT heard, NOT filmed**: typecheck only (user rule). The levels (ignite 0.75–1, tear 0.7–1 before distance) are a guess
  at what beats a crash crunch 0.15 s earlier; if `audio.cueSync.off` is not empty in the planner's next take, raise the
  amps or the ref in `Sfx.filmCue`, or shorten the heat memory in `FilmLog.cue`.
- The review's "alone" uses its cut's `destructive` events; mine uses every event of the take (stricter: fewer measured).
