# Grand Crash Auto, part 4: God mode

Source of truth for part 4. It **overrides parts 1–3 where they conflict** (most importantly: no coast and no world
limit anymore). Feature specs: `docs/part4/<ID>.md`; index: `docs/part4/INDEX.md`. How the 8 terminals work:
`docs/LANES.md`.

## 1. Direction (from the user)
- A **god-mode creative sandbox about destruction**. No survival, no progression, no unlocks, nothing gated: every
  tool, vehicle, power and place is available from the first second. Teleport anywhere, become anything, spawn
  anything, at any moment. The player should constantly see something and think "uhh, let me crash into that".
- **Endless world**, generated on the go. **No coast, no world limit**: seas are giant lakes, plus islands, including
  custom easter-egg islands. **Realistic at the centre, stranger with distance**, at **MASSIVE scale** (trees 4 km
  tall with cities on top, megastructures that are not cities). Rings, by absolute distance from world centre (0,0),
  the start city: 0–40 km realistic · 40–120 km dramatic nature · 120–300 km uncanny · 300–700 km fantasy · 700 km+
  absurd (10× the original 4 / 12 / 30 / 70 km, user request 2026-12-16: older specs' ring distances are ×10 too;
  code reads `CONFIG.terrain.rings.radii` and `biomeSearchKm()`, never hardcoded km).
  27 biomes. Roads connect everything.
- **Everything destructible**: cities fully, trees, structures, vehicles, planes, ships, volcanoes. **Cinematic, never
  basic**: layered explosions, shockwaves, massive camera work, slow-mo, meteorites, lightning that tears planes apart.
  Randomness (chaos events) keeps it alive.
- **Lots of things to destroy, lots of ways to destroy them**: car missiles, guns, bombs, airstrikes, doomsday
  weapons, 3 fighter jets with SHOOT DOWN, trucks, trains, 8 drivable ships that sink and split, an original
  anime-style ki hero who fights planes from outside and inside, ragdolls that fly satisfyingly, farm animals.
- **Creative tools**: world editor, flat empty worlds, crowd brush, contraption prefabs, physics sliders.
- **Browser, PC and phone.** T1 is the performance terminal.
- The user's standing order: **"anything that can add destruction, add it, and add things I didn't say that would
  impress me."** The neon realm is a favourite: make it the showpiece.
- **Track everything**: every feature has a Codex entry (in-game how-to-play with TRY IT), PC / gamepad / phone
  controls, video-maker commands and an endpoint fragment.

## 2. Originality (strict)
- The ki hero is an **original character with anime-style powers**. No Goku / Dragon Ball names, looks or move names
  (no "Kamehameha", "Super Saiyan", "Spirit Bomb", "Instant Transmission", no spiky golden hair, no orange gi).
  Original names: Nova Beam, Ascend forms (gold / blue / violet aura), Sky Orb, Blink, Puppet.
- No recreation of any existing game or franchise. Jets: Viper, Hammerhead, Wraith. Voxel lands: an original blocky
  style. No downloaded assets; everything is generated in code. No new npm dependencies.

## 3. Terminals and ownership (replaces the ownership table in CLAUDE.md)
| Terminal | Feature IDs | Owns (write access) |
|---|---|---|
| **T1** Perf & integration | Z00–Z12, U01, U03, HEALTH checks | `src/core`, `src/game`, `src/main.ts`, `src/ui` shell (UI.ts, hud/, touch/, screens/, debug/, css), `src/agent`, `scripts`, `index.html`, `vite.config.ts`, `package.json`, `CLAUDE.md`, `docs/` (except specs and lane notes of others) |
| **T2** God tools, creative & camera | G01–G09, G11–G15, U02, F03, F08, F12, Y02, Y12, Y13 | `src/features/god*`, editor, flat worlds, crowd brush, `src/nav`, `src/ui/map`, `src/camera`, `src/replay` |
| **T3** Terra: world core & nature | W01–W07, B01–B15, O01, O02, G10, F16–F18 | `src/terrain` (framework + its biome files), `src/world/env` |
| **T4** Wonders & disasters | B16–B27, S01, O03, E01–E09, F04–F07, F13 | its biome files and features (fantasy biomes, megastructures, disasters, chaos director) |
| **T5** Roads, cities & places | R01, R02, R04–R06, S02, S03, S05–S12, C05, Y03, Y07, Y09 | `src/highway`, `src/world` (city gen, buildings, props, render; not env), `src/towers` |
| **T6** Destruction & ground machines | D01–D08, V01–V08, S04, R03, Y06, Y08 | `src/vehicle/**`, `src/ui/garage`, the destruction core |
| **T7** Air, sea & weapons | P01–P08, X01–X08, SH01–SH05, Y01, Y11, Y14 | `src/plane/**`, `src/missiles`, ships, the weapon system |
| **T8** Hero, people & spectacle | H01–H10, C01–C04, C06–C08, F01, F02, F09–F11, F14, F15, Y04, Y05, Y10 | `src/npc`, `src/walk`, `src/fx`, `src/audio`, the hero |

- New code goes in `src/features/<name>/` (owned by the terminal that created it) or in the module dirs above.
- A small hook in another terminal's file is allowed when unavoidable: under ~30 lines, marked
  `// <Tn> hook (<ID>): why`. Prefer events and registries. Never rewrite or reformat other terminals' code.
- Shared, add-only: `src/config.ts` (your section only, prefer per-feature config files), `src/game/contracts.ts`,
  `src/core/events.ts` (prefer module augmentation), `src/world/types.ts`, `src/plane/types.ts`.
- Each terminal keeps `docs/lanes/<Tn>-notes.md` (its memory across sessions) and writes endpoint fragments
  `public/endpoint/features/<ID>.md` for its features.

## 4. Architecture for part 4 (T1 builds it first: Z00; specs refer to these names)
- **Feature folders**: `src/features/<name>/index.ts` calls `registerFeature({ name, slot, create(ctx) })`.
  `Game.ts` discovers them with `import.meta.glob`. Update-order slots: `'preVehicle' | 'postVehicle' |
  'postCamera' | 'fx'`.
- **Events**: per feature, by TypeScript module augmentation of `GameEvents` (`src/core/events.ts`).
- **Config**: per-feature `config.ts`, registered as `CONFIG.features.<name>` (live-tunable in `?debug`).
- **Input**: `ctx.input.registerAction(id, { keys, pad, touch, modes })`. A duplicate binding in one mode is a boot
  error, so smoke catches it.
- **HUD**: `ctx.ui.addButton({ id, slot, label, icon, modes, onPress | onHold })` with fixed slots: phone buttons
  never overlap.
- **God-menu registries**: `registerPlayable` (Become), `registerSpawnable` (Spawn), `registerPlace` (Teleport),
  `registerCodex` (title, pitch, controls per device, TRY IT setup), `registerAgentCommand(name, handler, doc)`
  (video-maker `gca` text commands).
- **Player modes** beyond `'car' | 'plane'`: `'hero'`, `'foot'`, `'truck'`, `'heli'`, `'ship'`, `'editor'`, …
  "Become" swaps the controllable at the same position, velocity and altitude.
- **Damage (D01)**: `ctx.damage.apply({ position, radius, impulse, kind: 'explosion' | 'impact' | 'bullet' | 'beam'
  | 'fire' | 'electric', source })`. Everything destructible registers with it.
- **Weapons (X01)**: any controllable (car, truck, jet, heli, ship, hero, on foot) has a loadout.
- **Characters (C01, C03)**: shared humanoid rig with procedural animation; pooled verlet ragdolls.
- **World (W01–W07)**: endless geography, distance rings, data-driven biome framework, giant-scale horizon, biome
  sky overrides. Generation uses ABSOLUTE coordinates; runtime uses local ones (floating origin).
- Until a registry has landed, build a thin local adapter marked `// TODO(<ID>)` and move on.

## 5. Master control map (U01 finalizes; everyone follows it)
Keyboard uses physical keys (`e.code`), so it works on any layout (the user is on an Italian keyboard).
- **Global**: Tab god menu · N map · F1 or / Codex · Esc or P pause · C camera · O director cam · F2 photo/free cam
  · K slow-mo · X explode · R reset · Y Become quick list · U spawn the last spawned item at the crosshair ·
  F enter/exit/interact.
- **Weapons** (any mode with a loadout): left mouse or J fire · right mouse or I alt fire (hold = aim/lock/charge) ·
  mouse wheel or [ ] cycle · hold Z weapon wheel.
- **Car**: unchanged (WASD/arrows, Space handbrake, Shift turbo, Q/E barrel rolls, H horn, L lights, B look back).
- **Plane / jet**: unchanged (W/S pitch, A/D bank, Q/E rudder, Shift/Ctrl throttle, B/Space brakes, G gear,
  1–4 engines, M/T explode parts, V switch target) + jets: L SHOOT DOWN, H flares.
- **Ship**: W/S throttle, A/D rudder, H horn, plus weapons.
- **Hero**: WASD move · Space up · Ctrl down · Shift boost/dash · fire = punch (close) or ki blast · alt (hold) =
  charge Nova Beam, release fires · E grab/throw · Q ground slam · V blink · 1/2/3 forms · hold 4 Sky Orb ·
  G puppet · F board/exit vehicles, planes and ships.
- **On foot**: existing walk (WASD, Space jump, Shift run, E grab) plus weapons.
- **Gamepad**: logical buttons that U01 maps: FIRE, ALT, WHEEL, BOOST, UP, DOWN, SPECIAL1–3, INTERACT, GOD, MAP,
  CAM, SLOWMO, DIRECTOR, plus the sticks.
- **Phone**: ☰ GOD top-left, MAP top-right; right thumb: big FIRE (hold = auto) with ALT above it, a WEAPON chip
  beside FIRE (tap = cycle, long-press = wheel); mode specials in right-column slots 1–6; small ⏱ slow-mo and 🎬
  director chips in the top bar; left side keeps the drive stick / flight controls / walk stick. **At most 6 mode
  buttons on a phone**; everything else lives in the god menu.

## 6. Performance budgets (phone "medium" / desktop "high")
< 150 / 400 draw calls · < 300k / 1.5M visible triangles · < 150 / 400 active physics bodies · ragdolls 64 / 256 ·
particles GPU-instanced · 1 shadow-casting light · never add/remove lights at runtime (pooled lights only) · no
per-frame allocations · instancing/merging for anything repeated · shared materials · dispose on unload ·
floating origin (`originShift`) respected · quality tiers (`ctx.quality.current`, `qualityChanged`) respected.
T1 watches `C:/gca/control/perf/trend.jsonl` and `alerts.md` and fixes regressions.

## 7. Definition of done (every feature)
Spec built, its acceptance list as the target (user rule: BUILD, don't test: typecheck clean is the check, at most
one smoke run per task, no scenario scripts or screenshot loops) · controls on PC, pad and phone · Codex entry · video-maker command(s) + endpoint fragment ·
within budget · floating-origin safe · nothing gated · cinematic, plus one surprise the user didn't ask for.

## 8. Lead decisions (cross-terminal conflicts found while writing the specs; binding)
- **Lightning**: every bolt goes through E03's `strike()` (T4 builds E03 first). B25 schedules strikes inside the storm
  realm, E03 everywhere else; F05 adds strikes around the player in any weather, crowd/car/tree outcomes and ball
  lightning on top of E03.
- **Damage**: D01's `ctx.damage` is the single damage path. F01 and X01 call `apply()`; they never emit the legacy
  `explosion` event themselves next to an `apply()` (D01 bridges it).
- **Plane damage per part**: P03's `breakup.damagePart` and `missiles.damageSkyPlane` are the hooks for E03, H05 and
  every weapon. P04 lands early in T7 (its `ctx.skyTraffic` is needed by H05).
- **Shipping lanes**: O01's `shippingInRect` is the single source of lanes, harbours and anchorages; SH01 imports it.
- **Collapse**: D03's `ctx.collapse` handles every fall (buildings, titan trees, megastructures, bridges); W04/S01/S08
  keep fallbacks only.
- **Sky**: W07 owns the `BiomeSky` type and the sky presets; G10's moods are W07 presets.
- **Heat haze**: one API, `env.setHeatHaze?(strength, at)`. Whoever needs it first adds it in `src/world/env` as a
  marked hook.
- **Exhaustive records**: adding plane types (jets, bomber, heli…) to `PlaneTypeId` may need one-line additions in
  other terminals' `Record<PlaneTypeId, …>` tables (Agent.ts, FlightHud.ts, CONFIG.audio.plane): allowed as marked hooks.
- **World limits**: W01 (T3) may set `CONFIG.world.planeWarnOffshore/planeFailOffshore` and add `worldLimit` in
  `CONFIG.world` (T5's section): approved.
- **Endpoint**: fragments live in `public/endpoint/features/<ID>.md` (they are also served, so the video maker can fetch
  one feature's doc). `scripts/lanes/land.mjs` stitches them; Z00 does not rebuild that.
- **Registries before they exist**: code against the Z00 names; if Z00 hasn't landed yet, use a thin local adapter marked
  `// TODO(Z00)`, never a second registry.
