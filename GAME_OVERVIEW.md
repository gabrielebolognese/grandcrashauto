# Grand Crash Auto · Game Overview

**Grand Crash Auto** is a god-mode destruction sandbox that runs in the browser, on PC and on phones. There is no
progression, no score to grind and nothing locked: from the first second you can teleport anywhere in an endless world,
become anything (a car, a truck, a jumbo, a fighter jet, a ship, a ki hero, a person on foot), spawn anything, and
find a new way to make it explode. The world starts realistic around a sunny pastel city and gets stranger the
further out you go, through 27 biomes, ending in places like a perpetual-night neon realm and forests of
kilometre-tall trees with cities on top. Everything is built for the moment where you see something and think
*"uhh, let me crash into that."*

This document describes the whole game: how it runs, every object, vehicle, biome, mechanic and control, the camera,
slow motion and recording tools, what is automated, performance limits, how to add new things, known quirks, the most
spectacular things to do, and many step-by-step scenarios.

## Contents

1. At a glance · 2. Technology stack · 3. How it runs · 4. Mobile · 5. Controls · 6. Camera, slow motion and recording · 7. What is already automated · 8. Performance · 9. How a new object is added · 10. Known quirks and bugs · 11. The 10 most spectacular things · 12. Quick start

**Feature guide:** God tools, creative & camera · Performance & smoothness · The world (rings, 27 biomes, seas, skies) · Wonders & disasters · Roads, cities & places · Vehicles on the ground · Destruction · Aircraft · Ships · Weapons · Kestrel, the ki hero · People, crowds & animals · Spectacle. Each chapter ends with step-by-step scenarios and its known quirks.

**Appendix:** the scenario index and all 182 features in one table.

---

## 1. At a glance

| | |
|---|---|
| Genre | God-mode destruction sandbox, creative mode, cinematic crash toy |
| Platforms | Any modern browser with WebGL2: desktop (keyboard + mouse, gamepad) and phones/tablets (touch) |
| Play it | https://grandcrashauto.netlify.app (also grandcrashauto.lol) |
| World | Endless, procedurally generated, 5 distance rings from realistic to absurd, 27 biomes, seas, islands, roads everywhere |
| You can be | Car (25+ models), truck, heavy machine, motorbike, absurd vehicles, 4 airliner-class planes, 3 fighter jets, bomber, helicopters, more aircraft, 8 ships, the ki hero Kestrel, a person on foot |
| Destruction | Everything breaks: buildings bay by bay, glass towers, bridges, dams, trees, cars, planes part by part, ships in half |
| Tone | Cartoon spectacle: people get knocked over comically, no gore |
| Price of entry | None. Everything is unlocked from the first second |

## 2. Technology stack

| Layer | What |
|---|---|
| Rendering | Three.js r187, WebGL2 only. ACES tone mapping, one shadow-casting sun, pooled lights (lights are never added or removed at runtime), instanced and merged geometry for anything repeated |
| Physics | Rapier 0.21 (`@dimforge/rapier3d-compat`, WebAssembly) at a fixed 60 Hz with interpolation; raycast vehicles; ragdolls; debris |
| Language | TypeScript 7, strict |
| Build | Vite 8 (Rolldown), static output in `dist/` with base `./`, so it runs from any static host or sub-path |
| Dependencies | Only two runtime dependencies: three and Rapier. Everything else (models, textures, sound, music) is generated in code. No downloaded assets |
| Size of the code | About 685 TypeScript files, about 223,000 lines |
| Hosting | Netlify, built with `npm ci && npm run build`; hashed assets cached forever, `index.html` always revalidated |
| Workers | Terrain generation, chunk meshing and other heavy generation run in a worker pool |

**Architecture in one paragraph.** `src/main.ts` boots `src/game/Game.ts`, the orchestrator: it builds the shared
`GameContext` (engine, physics, input, world, terrain, highways, vehicle, planes, camera, fx, audio, UI…), runs a game
state machine (boot → title → menu ⇄ garage, menu → driving ⇄ paused) and the update order (fixed 60 Hz physics,
then per-frame interpolated rendering). Every module implements an interface from `src/game/contracts.ts` and talks
through typed events (`src/core/events.ts`). Every tunable number lives in config (`src/config.ts` plus one config
block per feature), live-tunable with sliders in `?debug`. Features are plug-ins: each one is a folder under
`src/features/<name>/` that the game discovers by itself and that registers its own keys, HUD buttons, god-menu
entries, Codex page and commands. A **floating origin** keeps precision in an endless world: whenever you are more
than 2 km from the local origin, the whole world shifts back under you in 128 m steps, so you can fly 700 km out and
nothing jitters.

## 3. How it runs

- **Open the page and play.** The title screen goes straight to the menu; one tap or key starts driving. Every
  feature is available immediately through the god menu (Tab / ☰ / View).
- **Fixed-step simulation.** Physics runs at 60 Hz; rendering interpolates between steps, so a slow frame never
  changes the outcome of a crash. Explosions dip into slow motion and ease back.
- **Streaming world.** Terrain streams in 128 m chunks around you (heightfield colliders only near the player),
  with low-poly LODs, impostors for giants and a distant horizon ring, so a 30 km view costs only a few draw calls.
  Teleports land in under 2 seconds: the arrival area loads first with cheap placeholders, details stream in after.
- **Robust by design.** Every system's init and update is wrapped, so a failing feature reports to the debug overlay
  instead of stopping the game.
- **Saves.** One versioned local save (settings, garage builds, bookmarks, discoveries), with migrations.
- **URL parameters:**

| Parameter | Effect |
|---|---|
| `?autostart` | skip the title and menu |
| `?debug` | error overlay, debug panel with live sliders for every config value, `window.__game` |
| `?agent` | agent mode for automated play and filming: text view of the game, physics forecast, the `window.gca` command API |
| `?rec` | recording mode: clean screen for screen capture |
| `?seed=N` | a different world |
| `?quality=low\|medium\|high` | force a quality tier |
| `?car=<share code>` | start in a car shared from the garage |
| bookmark / share links | open the game at a saved place, vehicle, time and weather |

## 4. Mobile

Yes, it is built for phones first and runs well on a mid-range phone.

- **Touch layout:** ☰ GOD top-left, MAP top-right. Left thumb: drive stick, flight stick + throttle slider, or walk
  stick, depending on what you are. Right thumb: a big FIRE button (hold = automatic), ALT above it, a WEAPON chip
  beside it (tap = next weapon, long-press = wheel), and at most 6 mode buttons in a right-hand column. Small ⏱
  slow-mo and 🎬 director chips sit in the top bar. Buttons sit in fixed slots, so they never overlap. Everything else
  lives in the god menu.
- **Phone budgets:** under 150 draw calls, under 300k visible triangles, under 150 active physics bodies, 64
  ragdolls, device pixel ratio capped at 1.5, one shadow-casting light.
- **Quality tiers** (low / medium / high, auto-detected and switchable in Settings): crowds of 30 / 60 / 130 people,
  view distance 260 / 360 / 520 m in the city plus the terrain horizon, shadows, bloom, clouds, water detail,
  tree density, particle scale and the number of real-time lights all scale with the tier.
- **Auto quality governor:** it watches frame time and quietly lowers effects, view distance and crowd density when
  the frame rate drops, then raises them back when there is headroom.
- **Fast start on phones:** rarely used systems (world editor, customizer, the hero) load on demand; shader warm-up
  compiles only what is visible and is capped at a few seconds.
- **Haptics:** impacts and explosions vibrate the phone (toggle in Settings).

## 5. Controls

Keyboard controls use physical key positions, so they work on any layout (QWERTY, AZERTY, Italian…). Gamepads use
logical buttons (FIRE, ALT, WHEEL, BOOST, UP, DOWN, SPECIAL1–3, INTERACT, GOD, MAP, CAM, SLOWMO, DIRECTOR) mapped
the same way in every mode. Every action works on PC, gamepad and touch. `keys` in agent mode, or the Codex (F1),
lists every binding of the current mode.

**Global (every mode)**

| Action | PC | Gamepad | Phone |
|---|---|---|---|
| God menu (Teleport, Become, Spawn, Weapons, World, Time & Weather, Chaos, Codex) | Tab | View | ☰ GOD |
| Map | N | MAP | MAP |
| Codex: how to play | F1 or / | View + D-pad ↓ | ☰ → Codex |
| Pause | Esc or P | Menu | pause button |
| Next camera | C | CAM | camera button |
| Director camera | O | DIRECTOR (View + D-pad →) | 🎬 chip (long-press = settings) |
| Free camera / photo mode | F2 | | god menu → World → Camera |
| Slow-mo (bullet time) | K | SLOWMO / D-pad | ⏱ chip |
| Explode | X | Y (tap) | EXPLODE |
| Reset | R | Y (hold) | RESET |
| Become quick list | Y | | ☰ → Become |
| Spawn the last spawned item at the crosshair | U | | ☰ → Spawn |
| Enter / exit / interact | F | INTERACT | context button |

**Weapons (any mode with a loadout)**

| Action | PC | Gamepad | Phone |
|---|---|---|---|
| Fire | left mouse or J | FIRE (RT) | FIRE (hold = auto) |
| Alt fire: aim, lock, charge, detonate (hold) | right mouse or I | ALT (LT) | ALT |
| Cycle weapons | mouse wheel or [ ] | bumpers | WEAPON chip (tap) |
| Weapon wheel | hold Z | WHEEL | WEAPON chip (long-press) |

**Car:** W/S or arrows to drive, A/D steer, Space handbrake, Shift turbo, Q/E barrel rolls in the air, H horn,
L lights (low/high beam), B look back. Phone: drive stick + pedals, TURBO, barrel-roll buttons.

**Plane / jet:** W/S pitch, A/D bank, Q/E rudder, Shift/Ctrl throttle (the throttle really sets the speed), B or
Space brakes, G gear, 1–4 blow up an engine, M split the plane in the middle, T blow off the tail, V switch target.
Jets add L = SHOOT DOWN and H = flares. Phone: flight stick, throttle slider, engine buttons, explode buttons.

**Ship:** W/S throttle, A/D rudder, H horn, plus the ship's weapons.

**Kestrel, the ki hero:** WASD move, Space up, Ctrl down, Shift boost/dash, fire = punch up close or ki blast at
range, hold alt = charge the Nova Beam (release fires), E grab/throw, Q ground slam, V blink, 1/2/3 power forms,
hold 4 = Sky Orb, G puppet strings, F board or leave vehicles, planes and ships.

**On foot:** WASD, Space jump, Shift run, E grab, plus weapons. From a plane, stepping out means skydiving;
parachute and wingsuit come with it.

## 6. Camera, slow motion and recording

**Cameras**
- **Chase, hood, cockpit, wing, orbit** views per vehicle (C cycles). Cockpit and wing views look around freely in
  360° by dragging, and stay where you looked.
- **Automatic crash cinematic:** after your own crash the camera follows the pieces, swings to the most interesting
  one (often the rear half of a plane) and rises into an aerial view of the wreck. Nearby blasts that aren't yours
  never cut away: the camera shakes and is shoved away from the fireball, so near misses read on screen.
- **Director camera (O / 🎬, on by default):** an invisible film crew. When something big happens near you it takes
  the camera for a few seconds and gives it back: a lens waiting at the landing of a mega jump, a lens pre-placed
  beyond a target looking back at the plane diving at it (with a vertigo dolly-zoom at the hit), the impact in slow
  motion (25 % for 1.2 s), then one cut to an orbit round the fireball or a wide establishing shot. Letterbox bars
  slide in, a slate names the take (`● TAKE 07 · MEGA JUMP`), cuts whip, and debris flying within 3 m cracks the lens.
  Shot kinds: anticipation, track, orbit, flyby, wide, top-down and *witness* (a bystander's shaky 9:16 phone video
  with a REC dot). Touching the camera or firing hands it back at once. O cycles off → on → on + a second angle.
- **Free camera & photo mode (F2):** detach the camera, fly it anywhere, freeze time, frame the shot, hide the HUD.
- **Missile, nuke and hit-plane cams:** ride your newest missile or nuke with it centred on screen, then follow the
  plane it hits all the way down; HIT PLANE CAM follows a plane you rammed or shot.
- **WATCH IT:** your plane flies in formation beside a sky plane (about 1 km, about 2.7 km while a nuke is on its
  way) so you see its destruction from the air and survive it.
- **Minimal cinematic HUD:** the HUD fades away during action and clears completely in cinematic moments.

**Slow motion**
- **Slow-mo button (K / ⏱):** bullet time anywhere, a freeze frame, after-images on fast objects; big explosions
  dip into slow-mo automatically and ease back.
- **Time controls:** `slowmo 0.3 3` (×0.3, easing back over 3 s), `timescale 0.05–2`, `freeze` / `go`, `run 2`
  (play 2 s, then freeze).

**Replay 2.0**
- After a crash, `replay` (or the REPLAY button) plays back the last ~14 s, one full pass per camera: chase, hit
  plane (after a ram or missile shot), and more. `replay next`, `replay restart`, `replay stop`.

**Recording**
- **Recording mode (`?rec`, or `rec on`):** a clean screen for capture.
- **The film recorder (`film.mjs`):** a zero-dependency script that drives the game in headless Chrome in agent mode
  and writes a frame-perfect MP4. In film mode the game only moves when told to and every frame advances exactly
  1/fps s, so the video is smooth however slow the machine is. Options: `--scene "<commands>"`, `--seconds`
  (default 15), `--fps` (default 30), `--size 1920x1080` / `--vertical` (1080×1920) / `--square`, `--name`,
  `--dry` (fast rehearsal with a contact sheet), `--quality`, `--preroll`. It writes the `.mp4` (H.264, CRF 17), a
  4×4 contact sheet and a text log of the scene with the game state every second. A 15 s 1080p shot renders in
  about 3 minutes.
- **Bookmarks & share links:** save the exact place, vehicle, time and weather, and share it as a link.

## 7. What is already automated

- **The living world:** dense road traffic with pileups, police and emergency services, hundreds of flights in the
  sky between airports (all on the map, the nearest ones real and breakable), shipping lanes, crowds that walk,
  rubberneck, flinch and flee, animals on farms and in the wild, birds.
- **Random spectacle:** lightning strikes near the player (electrocuting people, stalling cars, striking planes part
  by part), storms, meteorites, the **chaos director** (a dial from calm to apocalypse that schedules disasters around
  you), tornadoes, earthquakes, volcano eruptions, tsunamis.
- **Autopilots:** RAM IT (your plane flies itself into a sky plane), SHOOT DOWN (a fighter jet intercepts a plane
  and parks itself in a firing position behind it), WATCH IT (formation flight), homing crash-on-target dives,
  terrain-following altitude, heading and speed holds.
- **AI combat:** AI dogfights between fighters, a rival fighter boss (Vantor) for the hero, police chases.
- **Cinematography:** the automatic crash camera, the director camera, automatic slow-mo on big hits, replays.
- **Agent mode for automated filming:** `?agent` exposes the game as text (`gca.state()`), data (`gca.json()`),
  a command language (`gca.do("fly jumbo agl 25; wait 3; split")`) and frame-exact film control (`gca.film.*`).
  A separate video-maker project uses it to play and film scenes unattended. Every feature registers its own
  commands; `gca.help()` lists them all.
- **Quality and memory:** the auto quality governor, physics budgets (debris, ragdolls and wrecks sleep, far bodies
  freeze into static meshes), pooled particles and people, and leak guards (50 explode/resets and 50 teleports keep
  memory flat).

## 8. Performance: how many objects before the frame rate drops

**Measured** (headless Chromium with a software renderer, default scene, medium quality; frame-rate numbers from
that renderer are not representative, draw calls and triangles are):

| Scene | Draw calls | Triangles | Physics bodies | JS heap |
|---|---|---|---|---|
| Desktop, default start | ~120 | ~420k | ~270 | ~210 MB |
| Phone layout, default start | ~120 | ~400k | ~275 | ~210 MB |

**Exactly how many objects you can add before the frame rate drops has not been measured on real hardware: unknown.**
What the code guarantees instead are budgets and caps that keep a scene from collapsing:

| Limit | Value |
|---|---|
| Draw calls | < 150 phone / < 400 desktop |
| Visible triangles | < 300k phone / < 1.5M desktop |
| Active physics bodies | < 150 phone / < 400 desktop (more sleep or freeze into static meshes) |
| Ragdolls | 64 phone / 256 desktop |
| Live characters near you | 32 phone / 64 desktop at full detail; up to 1,200 people rubbernecking a disaster |
| Spawned vehicles | 160 at once |
| Building fracture | up to 8 bays per side, 24 slabs, 400 chunks per building |
| Barrage shells | up to 60 per barrage (30 on low), 4 barrages at once |
| Busy skies | hundreds of flights; only the nearest few are full planes, the rest are instanced impostors |
| Particles | GPU-instanced; heavy explosions cost almost no CPU |

When a spawn would break the budget, the game refuses it (or recycles the oldest object) instead of tanking the
frame, and the quality governor steps in before the frame rate falls.

## 9. How a new object is added

Every feature, object or vehicle is a self-contained folder. A template lives in `src/features/_template/`.

**Files touched:** only your new folder, `src/features/<name>/` (usually `index.ts`, `config.ts`, plus your
system files). No central file needs editing: the game discovers the folder by itself.

**Steps**
1. **Copy the template:** `src/features/_template/` → `src/features/<name>/` and set `NAME`.
2. **Config:** `defineFeatureConfig(NAME, { … })` creates `CONFIG.features.<name>`, live-tunable in `?debug`.
   Read the values at use time.
3. **Events (optional):** declare your own events by TypeScript module augmentation of `GameEvents`.
4. **A new controllable (optional):** add its mode by augmenting `PlayerModes`.
5. **Input:** `ctx.input.registerAction(id, { keys, pad, touch, modes })`. A key bound twice in one mode is reported
   at boot.
6. **HUD:** `ctx.ui.addButton({ id, slot, label, icon, modes, action })` in a fixed slot, so phone buttons never
   overlap.
7. **The system:** a class with `init()`, `update(dt)` and `dispose()`, registered with
   `registerFeature({ name, slot, create })`. Use one `InstancedMesh` for many copies, share materials, respect the
   quality tier and the floating origin (`originShift`), no per-frame allocations, never add lights at runtime.
8. **God menu:** `registerSpawnable({ id, name, icon, group, footprint, cost, spawn })` puts it in Spawn;
   `registerPlayable` in Become; `registerPlace` in Teleport.
9. **Codex:** `registerCodex({ title, pitch, controls: { pc, pad, phone }, tryIt })`: a how-to-play page with a
   TRY IT button that sets the scene up.
10. **Video maker:** `registerAgentCommand(name, handler, doc)` adds a `gca` text command;
    `registerAgentState(key, read)` adds the object's live state to `gca.json()`. Then a short doc page in
    `public/endpoint/features/<ID>.md`.
11. **Destruction:** anything breakable registers with the destruction core (`ctx.damage`), so every weapon,
    explosion, crash and lightning bolt can break it.

Example: the template registers a glowing orb you can spawn with `spawn demo.orb x5 sky`.

## 10. Known quirks and bugs

Funny ones first. These are real, from the code and its history.

- **Passengers get sucked out of a torn fuselage.** By design, but it never stops being funny: people out of their
  seats are thrown around in a spin, float in a dive and fall out of a torn end.
- **The soot wall.** A fireball right next to the chase camera could fill the screen with a wall of soot. Near-camera
  fireballs now fade out.
- **Takes are almost repeatable, not exactly.** The big events of a scripted crash repeat closely (when the plane
  splits, which half hits first), but debris, sparks and fire shapes vary from take to take.
- **Jumbos turn like jumbos.** In WATCH IT, if the target flies the other way, settling into formation takes
  20–30 seconds.
- **Plane numbers change every session.** Scripted scenes should target `nearest` instead of a number.
- **No sound in recorded videos.** The recorder captures frames only.
- **High quality in headless recordings:** the bloom glow is sometimes captured half-drawn; record at medium.
- **Weather `auto` drifts.** Lock the weather when a shot needs a predictable look.
- **Glass HUD panels** with a blur effect over the 3D view cost a canvas read-back on every frame; the HUD avoids
  them.

The sections below add the quirks of each area.

## 11. The 10 most spectacular things it can do

1. **SHOOT DOWN a jumbo.** Take a fighter jet, press L on a sky jumbo: your jet converts onto its tail, brakes into
   a firing slot 250 m behind it, a 2.6 s cinematic shot, then the gun is yours. Engines burst one by one, the wing
   tears, the fuselage splits, and passengers tumble out over the city.
2. **Puppet a plane as Kestrel.** Fly beside an airliner as the ki hero, catch it with puppet strings (G) and drag
   it down into a kilometre-tall titan tree with a city on top.
3. **Get torn apart by a storm.** Fly a plane into the storm realm: superbolts strike part by part, St. Elmo's fire
   crawls over the wings, a wing tip burns off, then the tail.
4. **Dive into an erupting volcano.** Fly a jet down the crater while the volcano erupts, through ash, lava bombs
   and heat haze, and watch the eruption swallow the wreck.
5. **Split a cruise ship like a sinking liner.** Hit a massive ship amidships: it breaks in two, the stern rises
   towards vertical, and both halves go under.
6. **Press the apocalypse button.** Meteors, lightning, earthquakes, tornadoes and a tsunami at once, with embers,
   ash and an emergency alert on every screen.
7. **Nuke the city.** An airburst over downtown: a visible shockwave wall rolls out, glass towers shatter bay by
   bay, trees flatten in rings, every plane within ~1.8 km goes down.
8. **Collapse a tower onto the highway.** Bring a glass tower down floor by floor across a jammed highway and watch
   the pileup and the chain reaction of tankers.
9. **Drive the neon realm at night.** Perpetual night, light-trail roads, neon titan trees and a neon metropolis:
   crash a jet into the brightest tower and watch the glow scatter.
10. **A ragdoll stadium in a flat world.** In an empty flat world, paint a huge crowd with the crowd brush, line up
    cars on a ramp, and set off a chain of explosions in slow motion.

## 12. Quick start: five minutes of destruction

1. Open the game and press any key (or tap). You are in a car in the city.
2. Press **Tab** (☰ on a phone) → **Become** → **Jumbo**. You are flying a four-engine jumbo over the city.
3. Press **1**: the far-left engine explodes. Press **M**: the plane splits in the middle. Press **K** for bullet time.
4. Press **Tab** → **Teleport** → **Biomes** → **Neon realm**. Night falls instantly.
5. Press **Tab** → **Spawn** → a tanker truck, ×10, from the sky. Press **X**.
6. Press **O** for the director camera and let it film the aftermath. Press **R** to start over.

---

# Feature guide

## God tools, creative & camera

Everything in this chapter is unlocked from the first second: no progression, no gates, no "discover it first". One button (Tab, View or the top-left ☰) opens the god menu, and from there the whole world is a toy box.

### God menu `G01`
Tab (PC), View tap (gamepad) or ☰ top-left (phone) drops the world into slow motion at 15 %, dims it by 40 % and slides in a menu with eight tabs: **Teleport, Become, Spawn, Weapons, World, Time & Weather, Chaos, Codex**. Cards are big and pastel, each with an icon, a name and a one-line hint. One tap does the thing and the menu closes so you see it happen (a "Stay open after action" switch is there for builders). Every tab has a Recent row (last 8) and a Favourites row, and the first card in every tab is **SURPRISE ME**: it picks a random place, a playable and a spawn burst that fit together and drops you in. It is seeded, so `surprise 42` always gives the same scene. The search box has focus the moment the menu opens: type "jum" and Become, Spawn and Codex all show a Jumbo. A detail strip shows the options of the selected card and the exact `gca` command it runs. Holding W does nothing while the menu is open; Esc closes it (Codex page first). The map and the menu never open together.
- **PC:** Tab opens/closes · type to search · arrows/WASD move · Enter selects · Q/E or 1-8 switch tabs · Backspace goes back one step · Esc closes.
- **Gamepad:** View (tap) opens · D-pad/left stick move · A select · B back/close · LB/RB switch tabs · Y stars a favourite.
- **Phone:** ☰ top-left · full-screen sheet with a swipeable tab row · tiles of at least 72 px in two swipeable rows · tap outside or ✕ to close.
- **Video-maker commands:** `god open become` · `god open teleport|spawn|weapons|world|time|chaos|codex` · `god close` · `god search jumbo` · `surprise 42`. Recipe: `god open become; wait 1.5; god close; become plane.jumbo agl 3000; wait 6`.

### Teleport anywhere `G02`
Jump to any city, airport, biome, wonder, island, tower, air-defence site or road, or to any map point, in whatever you are driving or flying, and arrive already moving. Choose the arrival height with a chip: **Ground, 500 m, 3 km, 10 km or ☄ meteor**. A hyperspace-style warp tunnel with the destination's name covers the jump, then a white flash and a film-style location caption ("STONE ARCH · ring 2 · 3 km up"). Cars roll in at 60 km/h on the nearest road, planes arrive level at cruise 2 km back and facing the place, cars teleported to altitude are dropped with their speed and fall, the hero hovers and a person on foot skydives. Choose "on foot" to step out at the destination. The ☄ chip puts you on a re-entry fireball from 3 km on a 50 degree dive: it slams into the place, craters it, flattens everything within 40 m and you climb out of the crater untouched with 2 s of invincibility. Places are listed by category (Cities, Airports, Biomes by ring, Wonders, Islands, Towers, Sites, Roads, Bookmarks) with a distance badge ("42 km NE"). Typing coordinates in search ("12000 -40000") offers "Go to X Z". Ring borders sit at 40, 120, 300 and 700 km from the centre city.
- **PC:** Tab → Teleport · click a place · pick the altitude chip · Enter · "Pick on map" opens the map in pick mode.
- **Gamepad:** View → Teleport (LB/RB) · A on a place · LT/RT cycle the altitude chip · A goes.
- **Phone:** ☰ → Teleport · tap a place · tap an altitude chip · GO.
- **Video-maker commands:** `teleport city.downtown alt meteor` · `teleport wonder.stone-arch alt 3000` · `teleport biome violet alt 500` · `teleport at 12000 -40000 alt 500` · `teleport random ring 3 alt 3000` · `teleport <id> foot|speed 40|heading 90|as plane.jumbo|exact` · `places [biomes|wonders|towers…]`. The old `teleport beach|highway|jump` still work. Teleport takes 1-3 s: `wait 2` after it counts from the arrival.

### Become anything `G03`
Swap instantly into any car, truck, plane, fighter jet, helicopter, ship, the ki hero or your own character, right where you are, with the same heading and speed. Driving at 140 km/h, one tap: a jumbo at 3 km flying the same way. Falling off a cliff in a car, one tap: the hero, hovering. A swap gives a 0.25 s FOV punch and a light burst. The thing you leave does not vanish: if it was moving above 20 m/s or higher than 50 m, it keeps going on its own. A plane you abandon becomes a pilotless ghost that spirals and dives (its real damage and fires intact, up to 3 at a time, 150 s of life), a map mark shows its impact countdown ("👻 12 s") and a **WATCH IT** offer lets the camera follow it down. Ground to air lifts you to the minimum height (planes 300 m, jets 200 m, helicopters 30 m) at cruise speed; air to ground keeps position and speed so cars fall with momentum. Same playable twice is a toast, not a swap.
- **PC:** Y opens the quick list (8 favourites/recents plus altitude chips "here · 500 m · 3 km · 10 km") · 1-8 or click picks · full list in Tab → Become.
- **Gamepad:** View held + Y quick list · D-pad moves · A picks · B closes.
- **Phone:** long-press ☰ (450 ms) for a fan of 8 big tiles · full list in ☰ → Become.
- **Video-maker commands:** `become plane.jumbo agl 3000` · `become jet.viper` · `become car.coupe` · `become hero keep` · `become foot` · `playables [group]` · `ghost [watch|drop|on|off]`. Recipe: `become plane.jumbo agl 3000; wait 4; become hero keep; wait 12`.

### Spawn anything `G04`
Drop cars, trucks, planes, crowds, animals, fuel tankers, barrels, bombs or whole buildings in front of you, on the crosshair, on a map point or out of the sky. Count chips 1, 5, 10, 25; formations line, grid, ring or scatter; placement front, crosshair, map or sky. **ONCOMING** (the "moving, toward me" toggle) drops the items 150 m ahead already driving at you at 100 km/h: a wall of 10 cars, a herd of cows, three airliners on a head-on course. Sky spawns rain from 300-600 m with random spin. Everything is physical and destructible. Built-in toys: wooden crates, a 15-crate pyramid, parked-car bodies, a 10-to-40-person crowd and a stunt ramp. Spawned things are capped per quality tier (16 low / 32 medium / 80 high, phones x0.75); beyond the cap the oldest is removed, and an oversize burst is trimmed with the toast "Trimmed to 12 to stay smooth". Reset (R) never clears spawned items; "Clear spawned" does.
- **PC:** Tab → Spawn · pick item, count, formation, placement · SPAWN · **U** repeats the last spawn at the crosshair.
- **Gamepad:** View → Spawn · A pick · D-pad chips · View held + X repeats.
- **Phone:** ☰ → Spawn · tap item, chips, SPAWN · for 20 s an "↻ AGAIN" chip repeats it at the screen centre.
- **Video-maker commands:** `spawn truck.tanker x25 ring` · `spawn car x10 line moving toward` · `spawn god.crate-stack ahead 40` · `spawn god.crate x25 sky` · `spawn <id> at X Z` · `spawnables [group]` · `spawned` · `despawn all`.

### Crowd brush `G05`
Paint people onto the world. Drag across a plaza and a line of people appears where your finger went; drag a rectangle for a block of 300; circle a fountain with spectators; spray a random mob; or **type a word and spell it in people** that reads from the air. Pick a behaviour: stand, dance, cheer, film (phones up), march in step (1.3 m/s), panic in circles or **domino**, a shoulder-to-shoulder row that topples in sequence at about 1.5 m/s. Calm crowds are instances and cost almost nothing; the moment a car, blast or hand touches them they become real ragdolls. A painted crowd turns to look at whatever is coming 3 s before impact. 10-500 people per stroke, 2000 total on desktop and 600 on phones (oldest strokes fade first), 20 undo steps.
- **PC:** Tab → Spawn → Crowd brush · left drag paints · 1 line, 2 block, 3 circle, 4 spray, 5 text · wheel = size · B next behaviour · L next look · Ctrl+Z/Ctrl+Y · right drag orbits · Esc/Enter done.
- **Gamepad:** right stick moves the ground cursor · FIRE hold paints · ALT next shape · WHEEL behaviour wheel · DOWN undo · GOD done.
- **Phone:** one finger paints, two fingers move/zoom the camera · bottom sheet with shape chips, a 10-500 count slider, behaviour and look chips, UNDO and DONE.
- **Video-maker commands:** `crowd block 0 -600 20 15 300 cheer` · `crowd line x1 z1 x2 z2 200 domino` · `crowd circle x z r n ring` · `crowd spray x z r n` · `crowd text "CRASH" 0 -600 cell 3` · `crowd here 50 dance` · `crowd undo|clear|count`.

### World editor `G06`
A build mode with a free-fly camera. The HUD folds away, a soft grid appears and a palette slides in with everything the game can spawn: cars, trucks, planes, people, animals, barrels, buildings, ramps and contraption prefabs. Place, move, rotate, scale and duplicate with gizmos, grid snapping (0.5, 1 or 5 m) and 15 degree rotation snap, undo and redo (200 steps). Press **PLAY** and you drop into your car, jet or hero with everything live and destructible; press **BUILD** and it snaps back exactly as placed in under a second, so one crash can be re-shot 20 times. Your last run stays as a fading ghost-trail ribbon to aim the next one. Up to 20 layouts are saved locally and any layout shares as a short `GL1-` code (about 6 bytes per object, so 500 objects is roughly 3 KB), also openable with `?layout=`. Limits: 300 placed objects on phones, 2,000 on desktop.
- **PC:** Tab → World → Editor · WASD fly · Space up · Ctrl down · Shift x4 · right mouse looks · wheel = fly speed · click selects/places · 1 move, 2 rotate, 3 scale · G snap · Ctrl+D duplicate · Delete · Ctrl+Z / Ctrl+Shift+Z · Enter PLAY · ` toggles BUILD/PLAY.
- **Gamepad:** left stick fly · right stick look · UP/DOWN rise/sink · FIRE place · ALT cycles gizmo · SPECIAL1 duplicate · SPECIAL2 delete · WHEEL hold palette · INTERACT PLAY/BUILD.
- **Phone:** left stick flies · drag looks · pinch dollies · right column: ➕ palette, gizmo, duplicate, delete, undo (long-press redo), ▶ PLAY / ⏸ BUILD.
- **Video-maker commands:** `editor on|off` · `place tanker ahead 60 count 30 spacing 12` · `undo` · `play` · `build` · `layout save <name>` · `layout code` · `layout load GL1-…` · `layout clear`. Recipe: `flat salt; editor on; place tanker ahead 60 count 30 spacing 12; place ramp ahead 20; play; turbo on; wait 12; build`.

### Flat worlds `G07`
Empty endless worlds for pure sandbox: **white studio void**, **mirror salt flat**, **green grid**, **ice sheet** and **night asphalt** (wet tarmac, painted lanes and lamp posts to the horizon, always 23:30). The city, terrain, roads and traffic fade away, and you arrive in your current vehicle at the centre in under 1.5 s with your speed kept. Nothing is there until you put it there; crowds, contraptions and cars stand out against a perfectly clean background. The studio is locked to noon, the salt flat reflects the sky, the ice sheet is slippery (grip 0.5) and **breaks up**: a big explosion cracks it in radial lines, a second hit shatters it into 4-12 floating ice plates (6-18 m, from a pool of 48) that tilt and bob, and a car or jet that lands on a plate slides off into black water. "Back to Earth" returns you to where you left.
- **PC:** Tab → World → Flat worlds → Studio, Salt, Grid, Ice or Night asphalt · Tab → World → Back to Earth.
- **Gamepad:** GOD → World → Flat worlds.
- **Phone:** ☰ GOD → World → Flat worlds (no new buttons).
- **Video-maker commands:** `flat studio|salt|grid|ice|night` · `earth`. Recipe: `flat studio; editor on; place pins ahead 120 count 10; play; fly jumbo agl 8; wait 10`.

### Contraption kit `G08`
Big physical toys for the editor and the Spawn menu. Each prefab is one object with a few sliders that becomes many real physics pieces when live: **domino walls** (10-200 boxes, straight, arc or spiral), **tower rows** (3-20 skyscrapers of 40-220 m that topple into each other for 20 s), **ramps** (kicker, mega, curved), **loops** (radius 8-30 m), **half-pipes**, **car walls**, **barrel pyramids** (3-10 levels, 0-100 % explosive), **10 m bowling pins**, a **car cannon** (1-60 shots a minute, fires cars, barrels, cows or people at 35 degrees), **boost pads** (20-120 m/s), **trampolines** (6-60 m, bounce 0.6-1.6) and **explosive crates** (5-60 m blast, 0-5 s fuse). A trampoline scaled x10 under a jumbo's approach bounces the airliner 200 m back into the sky. Live pieces are capped at 400 on phones and 1,500 on desktop (counts shrink with a "reduced for your device" note).
- **PC:** Tab → Spawn → Contraptions (spawns at the crosshair, U repeats) or the editor palette · sliders in the inspector.
- **Gamepad:** GOD → Spawn → Contraptions · editor palette via WHEEL hold.
- **Phone:** ☰ GOD → Spawn → Contraptions · parameter sliders in the bottom sheet.
- **Video-maker commands:** `kit list` · `kit dominoWall ahead 40 count 120 height 6 path spiral` · `kit towerRow ahead 250 count 12 height 160` · `kit clear`. Recipe: `flat salt; kit towerRow ahead 250 count 12 height 160; drive; turbo on; wait 25`.

### Physics sliders `G09`
A god-menu page of big sliders that change how the whole world behaves, live: **Gravity** 0.17-3.0x (Moon to triple), **Time** 0.1-2.0x, **Explosion power** 0.25-4x, **Ragdoll floppiness** 0-1, **Debris lifetime** 2-60 s, **Chaos rate** 0-3x and **Bounce** 0-0.9. Presets tween the values over 0.6 s: **Moon** (0.17 g, debris 24 s), **Blockbuster** (explosions 2.5x, chaos 1.5x), **Glass City** (buildings at 30 % health, glass breaks at twice the radius), **Feather World** (0.35 g, drag x3, bounce 0.3), **Heavy Metal** (2 g, short brutal impacts) and **Rubber World** (bounce 0.85: a jumbo crash becomes a field of bouncing fuselage halves). A badge in the top bar ("🌙 0.17 g") tells you the world is not normal. **Gravity zones** drop a 150 m bubble of Moon, zero, reverse or triple gravity at the crosshair (up to 4 live, violet dome): a reverse zone on a traffic jam lifts every car, person and chunk of debris into the sky, then switch it off at 200 m. Values persist for the session; Reset to Earth restores everything.
- **PC:** Tab → World → Physics · drag sliders (arrows nudge) · preset chips · "Gravity zone at crosshair" (x0.17 / x0 / x-0.1 / x3).
- **Gamepad:** GOD → World → Physics · D-pad up/down selects, left/right adjusts (hold = fast), FIRE applies.
- **Phone:** ☰ GOD → World → Physics · full-width sliders · the badge chip opens the page.
- **Video-maker commands:** `physics` · `physics gravity 0.17` · `physics time 0.6` · `physics explosion 2.5` · `physics floppy 1` · `physics debris 30` · `physics chaos 2` · `physics bounce 0.85` · `physics preset moon|blockbuster|glass|feather|heavy|rubber|earth` · `gravityzone crosshair scale -0.1 radius 150 for 20` · `gravityzone off`. Recipe: `physics preset moon; car; teleport jump; gas 5; turbo 3; wait 4; barrel left`.

### Codex: how to play `G11`
The in-game manual that is never out of date. Every feature has an entry with a title, a one-line pitch, controls for PC, gamepad and phone, and a **TRY IT** scene. Keys come live from the binding table, so a rebinding updates the page, and the column for the device you are using is highlighted (first on phones). Entries are grouped (God mode, World, Biomes, Places, Roads, Vehicles, Air, Weapons, Destruction, Hero, People, Spectacle, Controls), searchable, and marked **NEW** until you have seen them. TRY IT closes the menu, teleports you, sets the scene up and shows a 2.5 s caption with the main control ("Hold ALT to charge Nova Beam"). **SURPRISE TOUR** plays 5 random TRY IT scenes back to back, 20 s each, with slow-mo on the big hit and a title card between them: a self-running trailer of the game, different every time.
- **PC:** F1 or / opens it (or Tab → Codex) · type to search · arrows · Enter opens · T = TRY IT · Esc back.
- **Gamepad:** View held + D-pad down · D-pad browse · A open · X TRY IT · B back.
- **Phone:** ☰ → Codex tab · tap an entry · big TRY IT button at the bottom.
- **Video-maker commands:** `codex` · `try H02` (the fastest way to film any feature) · `codex tour 5 42` (a seeded 5-scene trailer). Example TRY ITs: `fly airliner agl 400; wait 3` · `teleport jump; turbo 4; wait 2.2; barrel left` · `night; weather storm`.

### Wonders & discovery `G12`
Every landmark and weird place has a pin, a name and a picture. Look toward the horizon and a small label fades in over anything big out there: "🏛️ Arch of Dusk · 18 km". Up to 3 labels show at once, for things 1.5-40 km away that are actually visible over the terrain. Tap a label, or pick from Tab → Teleport → Wonders (thumbnails, sorted by distance), and choose **Take me there in a jet**: a fade, and you are in a Viper 6 km out at the right height, nose on the wonder, closing at 250 m/s. Or **Crash a jumbo into it**: a jumbo spawns 8 km out on a homing approach, impact in about 14 s. Places you have seen get a ✓ (within 10 km and on screen for a second); each card shows its wreck count ("destroyed 3x"). The first time a wonder comes within 10 km you get a 3 s **postcard** shot (letterbox, slow drift, the name in big type); any input skips it, and it is saved as the thumbnail.
- **PC:** click a horizon label · Tab → Teleport → Wonders · buttons: Take me there in a jet / Crash a jumbo into it / Teleport (ground).
- **Gamepad:** a MAP hint on the label opens the map on that wonder's card · GOD → Teleport → Wonders.
- **Phone:** tap the horizon label (44 px+ target) · ☰ GOD → Teleport → Wonders · map pins open the same card.
- **Video-maker commands:** `landmarks [kind]` · `jet to arch wraith` · `jumbo into <name>` · `labels on|off`. Recipe: `jet to nearest arch wraith; wait 12; replay`.

### Try this! scene presets `G13`
A wall of big gradient cards in the Chaos tab, each one a ready-made disaster: **Jumbo into a titan tree** (golden hour, jumbo at 900 m, homing at the canopy city), **200-car highway pileup** (fog, 07:40, you in a semi), **Hero vs a fleet of jets** (12 jets in formation), **Meteor on a full stadium** (dusk, you on a rooftop 400 m away), **Dogfight over the violet forest** (night, 6 AI jets), **Tanker convoy into a refinery** (you lead an 8-tanker convoy downhill, turbo full). One tap: fade, time and weather, teleport, become, spawn, director camera on, a 3-2-1 countdown with the sim in slow-mo, then you are in control. If you do nothing for 12 s the preset fires its own climax (the meteor drops early, the tanker's brakes fail, the tree starts falling). **Remix** fuses two presets plus one chaos event (never repeating the last 5 combos), and a daily **Director's pick** combines two cards.
- **PC:** Tab → Chaos → Try this! row · click or Enter · Esc cancels the countdown · the "Again" card repeats the last one.
- **Gamepad:** GOD → Chaos (LB/RB) → Try this! · A/FIRE launches · B cancels.
- **Phone:** ☰ GOD → Chaos → Try this! (2-column cards) · "Again" sits first.
- **Video-maker commands:** `preset list` · `preset pileup` · `preset stadium-meteor` · `preset remix seed 42` · `preset again` · `preset escalate`. Recipe: `preset stadium-meteor; wait 16` (a complete clip).

### Bookmarks & share links `G14`
Save any moment (where you are, what you are, height, heading, speed, time of day, weather, chaos level, physics sliders, director and bullet-time settings) and share it as a link. A bookmark is a readable `gca` script compressed into a code; opening the link teleports anyone into the exact scene behind the warp. **On-the-edge bookmarks** reopen frozen at 5 % time a breath before impact, behind a pulsing **⏸ TAP TO UNLEASH**: the first key, tap or button press lets the disaster play (it lets go by itself after 30 s). Up to 50 are kept, newest first. Links look like `?autostart#bm=<code>` and the code stays in the URL fragment, so it never goes to a server. Unknown parts from a newer build are skipped with a toast.
- **PC:** Tab → Teleport → Bookmarks: 📌 Save this moment, ⏸ Save on the edge, then Open moment / 🔗 Copy link / 🗑 Delete per bookmark.
- **Gamepad:** View → Teleport → Bookmarks · A save/go · X copy link.
- **Phone:** ☰ → Teleport → Bookmarks · SAVE, then 📤 Share opens the phone share sheet.
- **Video-maker commands:** `bookmark save storm run edge` · `bookmark load last hold 3` · `bookmark list` · `bookmark script last` · `bookmark code last` · `bookmark unleash` · `bookmark delete all`. After `bookmark load`, `wait 3`.

### Free camera & photo mode `G15`
Detach the camera and become the cinematographer. F2 hides the HUD, slows or freezes time, and lets you fly a camera through the frozen fireball, under a jumbo's wing, or an inch above the asphalt as a car tumbles past. Free cam speed runs 2-400 m/s, FOV 8-120 degrees (600 mm to 10 mm), dutch roll up to 30 degrees, depth of field with focus 0.5-5000 m and f/1.4-f/22. Eight filters (None, Warm film, Noir, Teal-orange, Faded vintage, Neon pop, Toy town, Thermal), exposure plus or minus 2 EV, vignette, grain and letterbox masks 2.39 / 1.85 / 4:3 / 9:16. Time can be 0, 5, 10, 25, 50 or 100 %. Screenshots hide the HUD and save a PNG (2x supersample on desktop). The **drone** orbits your subject at 3-6x its size on its own while you keep driving. **Bullet-time sweep** freezes time and flies a 360 degree arc around the nearest explosion in 4 s; in free cam, a click places your last spawnable at the crosshair so you can frame a shot and then blow it up.
- **PC:** F2 toggles · WASD move · Q/E down/up · mouse look · wheel speed · Shift x5 · Ctrl x0.2 · Space pause/play · -/= time · Z/V FOV · Alt+mouse X dutch · right mouse + wheel focus · H panel · Enter screenshot · B sweep · T drone.
- **Gamepad:** GOD → World → Camera → Free cam · sticks move/look · UP/DOWN rise/fall · BOOST fast · FIRE screenshot · SPECIAL1 time pause · SPECIAL2 drone · CAM exits.
- **Phone:** ☰ GOD → World → Camera · left stick moves · drag right half looks · pinch FOV · right column: 📸 shutter, ⏯ time, ⚙ panel, 🛸 drone, ✕ exit.
- **Video-maker commands:** `freecam on|off` · `freecam at ahead 260 look ahead 300 fov 40` · `freecam move 0 5 0 over 3` · `photo filter noir` · `photo fov 20` · `photo dof 300 f/2` · `photo letterbox 2.39` · `photo time 0` · `drone on radius 40 height 20` · `sweep` · `shot`. Recipe: `blast huge ahead 300; wait 0.4; photo time 0; freecam at ahead 260 look ahead 300; sweep`.

### Director camera `F03`
An invisible film crew, on by default. When something big is about to happen or happens (a mega jump, a jumbo diving at a tower, a meteor inbound, a tanker blowing up), the camera pre-places a lens where the impact will be and watches it come, drops to bumper height for a low tracking shot, then slows time to 25 % for 1.2 s (easing back over 0.8 s), cuts once to an orbit or wide shot (never crossing the line of action) and glides home in 0.8 s. Seven shots: anticipation (with a vertigo dolly-zoom at the hit), track, orbit, flyby, wide, top and **witness** (1 in 4 crowd-side impacts become a bystander's 9:16 phone video with REC dot and handheld shake). A slate names each take ("● TAKE 07 · MEGA JUMP"), letterbox bars slide in, and debris that passes within 3 m cracks the lens. Score = magnitude x proximity x novelty; threshold 1.0 (low 1.6, high 0.6), 4 s cooldown, never two take-overs within 6 s. Your controls never stop; touching the camera or firing a weapon hands it back at once.
- **PC:** O cycles off → on → on + second angle · C or any camera drag cancels a shot.
- **Gamepad:** DIRECTOR (View + D-pad right) cycles · CAM cancels.
- **Phone:** 🎬 chip in the top bar (tap = on/off, long-press = frequency, slow-mo, second-angle settings) · a one-finger drag cancels.
- **Video-maker commands:** `director off|on|auto` · `director freq low|normal|high` · `director slowmo on|off` · `director shot orbit at ahead 200 for 4` · `director watch <where>` · `director cancel` · `cam director`. Send `director off` for fully manual cameras. Scene: `director on; fly jumbo target wizard in 10`.

### Slow-mo button `F08`
Bullet time anywhere. Press K and the world sinks to 10 % in a quarter second: the fireball blooms in slow curls, debris hangs, sparks crawl, and your camera still moves at full speed so you can swing around the moment. Anything faster than 30 m/s leaves three fading ghost after-images (up to 12 objects), the frame cools under a soft vignette and the lens tightens 5 degrees. Press again and it ramps back over 0.6 s with a ripple and a lens kick. Shift+K freezes the world completely. Alt + mouse wheel sets the speed 0-50 %. Huge moments near the camera trigger an automatic dip to 25 % for 1 s (plane explosions and crashes, nukes, huge blasts, meteors; at most once per 5 s, never in a replay). If your own car or plane blows up during bullet time, the first flash hangs for 0.35 s. K works even while menus are open.
- **PC:** K toggles · Shift+K freeze/crawl · Alt+wheel speed.
- **Gamepad:** SLOWMO (View + D-pad left): tap toggles, with LT held freezes, hold 0.5 s opens the speed sheet (D-pad up/down scrubs live, A keeps, B cancels). The pad rumbles with a heartbeat.
- **Phone:** ⏱ chip in the top bar: tap toggles, hold opens the speed sheet (freeze, 5, 10, 25, 50 %, auto slow-mo on/off).
- **Video-maker commands:** `bullettime on 0.08` · `bullettime 0.25` · `bullettime off` · `bullettime freeze 2` · `autoslowmo on|off`. `wait` counts game time, so at 10 % `wait 1` takes about 10 s real. Scene: `fly jumbo target wizard in 8; wait 7.6; bullettime on 0.08; wait 0.6; cam orbit; wait 0.5; bullettime off`.

### Replay 2.0 `F12`
After any big crash (car, plane, hero, truck or chaos event) the game shows it again like a sports broadcast. The game always records a 12 s ring buffer at 30 Hz, now including the car and its wheels, the hero, on-foot avatars and up to 24 of the nearest wrecks, debris chunks, ragdolls and traffic cars. The auto edit takes the best moment (about 8 s around it): a **chase** angle up to 0.6 s before impact, a low **ground** lens 12-30 m away at 0.25x speed through the hit, then a **top** shot 40-80 m up as the debris field settles, ending on a 1.2 s freeze-frame title card and a blend back to you. Alternate angles on NEXT: side, orbit, witness and classic plane passes. Double-tap NEXT in the ground shot for **Again, but closer**: the impact at 0.1x from 4 m. The top shot draws the subject's last 4 s as a fading ribbon. Save up to 3 replays a session (phones 2) and export a WebM clip (1080p desktop, 720p phone) that you can share straight from the phone.
- **PC:** automatic after a big moment (Auto replay setting) · or Enter on the REPLAY prompt that shows for 6 s · C next angle · Space/Esc skip · S save · E export.
- **Gamepad:** CAM next angle · INTERACT skip · SPECIAL1 save · SPECIAL2 export.
- **Phone:** a REPLAY button for 6 s after a big crash · NEXT, SAVE, EXPORT in the right column · tap anywhere skips.
- **Video-maker commands:** `replay` · `replay auto on|off` · `replay angle chase|ground|top|side|orbit|witness|classic` · `replay save` · `replay export`. Scene: `car; teleport jump; turbo 3; gas 5; wait 6; replay; wait 12`.

### Map 2.0 `U02`
The map is the god-mode command centre. Zoom from your street to 500 km across, with biomes painted in their own colours, ring borders as dashed lines (at 40, 120, 300 and 700 km), wonders as pins with thumbnails, every road class, all airports, every plane in the sky and every ship at sea moving live. The world keeps running at 10 % behind it (⏸ freezes fully), and every explosion appears as an expanding ring coloured by kind (fire orange, nuke white, chain reactions red) while burning sites glow and rockets show countdowns; tap a ring and the director cuts to it (over 5 km away you jet in first). Tap anything and act on it: a spot on the ground (teleport on the ground or at 500 m / 3 km / 10 km, meteor, nuke, pin), a plane (ram, shoot down, watch, meteor, nuke), a ship, a wonder. Draw a line across a city for a **meteor rain** or **strafe run**. Nothing is gated.
- **PC:** N open/close · drag pan · wheel zoom · click selects · right-click ground = pin and actions · right-drag draws a line · T teleport · 1-6 toggle layers · F runs the focused action · `/` searches.
- **Gamepad:** MAP (View + D-pad up) · left stick pans · triggers zoom · FIRE select · D-pad up/down focus action · RB runs it.
- **Phone:** MAP top-right · drag pan · pinch zoom · tap selects with a bottom action card (max 6 buttons plus "More") · long-press ground for actions · long-press + drag for line actions.
- **Video-maker commands:** `map open|close` · `map center downtown 0.05` · `map act meteor downtown` · `map act shootdown nearest` · `map act teleport3k arch` · `map layers` · `map time live`. Recipe: `map open; map center downtown 0.05; wait 1; map act meteor downtown; wait 1; map close; wait 8`.

### It's raining cars `Y02`
God-menu weather of the absurd kind. The sky darkens a little, a whistle grows overhead, and then for 15, 30 or 60 s it rains **cars, cows, pianos, explosive barrels or a mix** around you (or at the crosshair), from 220-350 m up with random spin. A blob shadow grows on the ground where each object will land, so you can dodge on a highway at 200 km/h. Cars crumple (25 % burst into flames, 8 % blow up), cows moo all the way down, grand pianos land with a "KLANG" and explode into keys and splinters, barrels detonate on impact. The rain ramps up over 4 s, tapers over the last 4 s, and the **finale** drops one oversized object at the centre: a burning jumbo fuselage section, a 20 m inflatable cow that bounces 3 times, a house-sized concert grand or a fuel tanker. Bystanders look up, point and run for cover; a hit on your own roof triggers the witness cam and a BULLSEYE bonus. Live objects are capped at 18 on phones and 60 on desktop.
- **PC:** Tab → Time & Weather → "It's raining…" · pick kind, duration, area · U repeats at the crosshair.
- **Gamepad:** GOD → Time & Weather → It's raining… · FIRE confirms.
- **Phone:** ☰ GOD → Time & Weather → It's raining… · tap a kind.
- **Video-maker commands:** `rain cars for 30` · `rain pianos for 15 ahead 200` · `rain mix for 60 radius 120` · `rain stop` · `rain finale now`. Scene: `day; teleport downtown; director on; rain cars for 30`.

### Clone army `Y12`
A hundred of you. Pick the ki hero or your own character, a count (10-100, phones 10-40), a target (crosshair or map) and a behaviour (attack, charge, guard me), and they blink in around you in a ring, one flash every 30 ms. Hero clones take off as a swarm at 80 m/s in a loose V with glowing trails and fall on a city: ki blast volleys (cap 24 a second), dive punches that make a hole in a building, uppercut cars 24 m/s into the air, and at most 2 Nova Beams at once. Character clones stampede on foot at 8 m/s, leap onto cars and dive at people, ragdolling everywhere, then get up and keep charging. Whatever pose you strike in the first 3 s (a punch, a wave, a transformation) every clone copies in a stadium wave. The **finale** merges every hero clone into one **Army Orb** up to 250 m wide and drops it; character clones sprint into one giant pile. Dismiss makes them salute and blink out in a 2 s cascade.
- **PC:** Tab → Spawn → Clone army · U repeats at the crosshair · god menu → Clone army → Finale / Dismiss.
- **Gamepad:** GOD → Spawn → Clone army.
- **Phone:** ☰ GOD → Spawn → Clone army · a CLONES chip while they exist (tap = Finale / Dismiss).
- **Video-maker commands:** `clones 100 hero at downtown` · `clones 40 me` · `clones charge <target>` · `clones guard` · `clones finale` · `clones off` · `clones status`. Scene: `sunset; hero at downtown agl 400; clones 100 hero at downtown; wait 18; clones finale; wait 10`.

### Damage counter `Y13`
An optional, purely-for-fun tally: a slot-machine number in dollars rolling up as you wreck things, with tickers for cars flipped, buildings dropped, planes downed, people launched and cows airborne. Off by default, no goals and nothing to unlock. Sample values: car destroyed $28,000, tanker $260,000, bus $300,000, window $550, titan tree $25M, jumbo $350M, fighter jet $80M; UFOs and kaiju are "priceless" (and add $1T for the joke). Events within 1.5 s chain into a **CHAIN x7** combo, digits roll to the new value and shift white to gold to red as the rate rises, and crossing $1M, $10M, $100M, $1B or $1T gets a brass fanfare and confetti. After a big moment a **receipt card** slides in listing the top 5 items ("Jumbo 747 · $350M · Wizard's Spire · $80M · 212 windows · $1.1M") with a red insurance stamp: TOTAL LOSS, ACT OF GOD, NOT COVERED. BULLSEYE and COLLATERAL labels reward one thing taking out a second.
- **PC:** Tab → World → Damage counter: on / off / reset · sits top-centre under the HUD bar.
- **Gamepad:** GOD → World → Damage counter.
- **Phone:** ☰ GOD → World → Damage counter · a compact $ pill at the top-centre; tap it to expand the tickers for 4 s.
- **Video-maker commands:** `counter on|off|reset` · `counter receipt on|off` · `counter compact on|off`. Scene: `counter reset; counter on; preset pileup; wait 30` (end the clip on the receipt).

## Performance & smoothness

The game targets phones first: on Medium a phone gets under 150 draw calls and under 300,000 visible triangles; desktop High gets under 400 calls and 1.5 million triangles. Active physics bodies are capped at 150 on phones and 400 on desktop, ragdolls at 64 and 256, and there is exactly one shadow-casting light. Everything below exists to keep you inside those numbers while the world burns.

### One control scheme `U01`
The same key, pad button and thumb position always mean the same kind of thing in every vehicle: fire is fire whether you are a car, a Viper jet, the ki hero or on foot; BOOST is always Shift / A; the god menu is always Tab / View / ☰. On a phone the left thumb keeps its movement control, the right thumb lives on a big FIRE button (76 px, hold = auto) with ALT (54 px) above it and a WEAPON chip beside it, and at most six mode buttons sit in fixed slots that never overlap. In a car, sliding from gas to FIRE keeps full throttle (the drive-by latch). Holding FIRE + ALT for 1 s fires every weapon in the loadout at once.
- **PC:** Tab god menu · N map · F1 or / Codex · Esc or P pause · C camera · O director · F2 photo cam · K slow-mo · X explode · R reset · Y Become list · U spawn last · F interact · F8 recording mode · left mouse/J fire · right mouse/I alt · wheel or [ ] cycle weapons · hold Z weapon wheel.
- **Gamepad:** RT/LT = up/down (gas/brake, throttle, fly up/down) · RB fire · LB alt · A boost · B brake/grab · X interact · Y tap explode, Y hold 0.6 s reset · View tap = god menu · View held + D-pad up/left/right/down = map/slow-mo/director/Codex · View held + Y = Become · View held + X = spawn last.
- **Phone:** ☰ GOD top-left · MAP top-right · top-centre camera, ⏱, 🎬, fullscreen, pause · FIRE/ALT/WEAPON right thumb · mode slots r1-r6 (car: lights, horn, look back, barrel rolls while airborne; plane: gear, wings, walk, switch part, plane picker, replay).
- **Video-maker commands:** `keys [mode]` prints the live binding table. Commands never depend on keys.

### Minimal cinematic HUD `U03`
The screen belongs to the destruction. The HUD is a whisper: a small mode card top-right (speed, altitude or ki), a thin reticle when armed, and the touch buttons. After 2.5 s without input while moving fast (over 60 km/h) or flying, everything non-essential melts to transparent in 0.6 s and returns in 0.12 s at your first touch. During cinematic moments (director cut, slow-mo, replay, nuke, photo mode) letterbox bars of 9 % height glide in over 350 ms and the screen goes clean. On a huge blast near you (radius over 40 m within 150 m) the HUD takes the hit: buttons jolt outward 6 px and a hairline glass crack flashes for 0.8 s. Labels are at least 13 px and bold; touch targets at least 44 px; at most 2 toasts at once.
- **PC:** nothing to learn · God menu → HUD: Full / Minimal / Clean · F8 hides all buttons.
- **Gamepad:** any button reveals the HUD for 3 s · View held shows it fully.
- **Phone:** tap empty screen to reveal for 3 s (drag still moves the camera) · ☰ GOD and MAP never fade below 35 %.
- **Video-maker commands:** `hud full|minimal|clean` · `cinematic on|off`. Recipe: `rec on; hud clean; fly jumbo agl 300; wait 3; cinematic on; split; wait 6; cinematic off`.

### Plug-in infrastructure `Z00`
Every toy in the game plugs into the same sockets, so every new thing automatically appears everywhere: in the god menu (Become, Spawn, Teleport, Codex), on a phone button in a fixed slot, on a PC key, on a pad button, in the Codex with a TRY IT scene, and as a video-maker command. Features load themselves from their own folders; duplicate keys, slots or ids are caught at start-up and shown in the debug overlay. Two generic commands work for everything registered: `become <id>`, `spawn <id> [xN] [sky|ahead M|at X Z]`, `teleport <place>`, `try <codexId>`. Each feature gets its own saved settings and live-tunable numbers, and a broken feature is isolated so the rest of the game keeps running. Kill switches `?only=a,b` and `?no=traffic` help narrow problems down.
- **PC / Gamepad / Phone:** nothing to press; it is why every control above lives where you expect.
- **Video-maker commands:** `registry` · `keys [mode]` · `become <id>` · `spawn <id> x30 sky` · `teleport <placeId>` · `try <codexId>`. Example: `rec on; teleport city.downtown; spawn barrel.explosive x30 sky; wait 4; explode`.

### Perf dashboard & budgets `Z01`
A cheap measuring tape built into the game. `?perfhud` shows a small live graph (160 x 44, top-left) with frame time, draw calls and hitch ticks, and the debug panel has a Perf tab. Budgets after 5 s warm-up: draw calls p95 150 phone / 400 desktop; visible triangles 300k / 1.5M; awake physics bodies 150 / 400; JS per frame 12 ms / 8 ms; any single system 1.5 ms / 1.0 ms; at most 2 / 1 frames over 33 ms per minute; shader programs 140 / 160; heap growth under 8 MB over 60 s. The stress benchmark is itself a show: `bench` builds **Benchmark Boulevard**, a highway packed with every vehicle, a crowd on the shoulder, then a jumbo ploughs through it in slow motion, recording the numbers and making a filmable clip.
- **PC:** `?perfhud` overlay · ` debug panel Perf tab.
- **Phone:** open the game with `?perfhud` for the live graph.
- **Video-maker commands:** `bench` · `perf show` · `perf hitches`. Recipe: `rec on; bench; wait 12`.

### Hitch hunter `Z02`
A frame spike of more than 33 ms (50 ms on phones) is the worst thing a crash toy can do: the jumbo freezing exactly when it hits the tower. The game names every hitch's cause (shader compile, garbage collection, physics catch-up, upload, or the guilty system) and the first explosion, first nuke, first Become into a jumbo and first teleport 60 km away are tuned to run butter-smooth. **Predictive warm-up**: the moment a big effect becomes possible (a nuke selected, a meteor armed, a jumbo spawned near a fuel depot) its shaders and pools compile in the background. A frame-budgeted task queue (2 ms a frame) spreads heavy work over frames, and hitches show as red ticks on the perf graph. Goals: nothing over 100 ms after the title screen, origin shift under 8 ms.
- **PC / Gamepad / Phone:** nothing to press; `?perfhud` shows red hitch ticks.
- **Video-maker commands:** none needed; hitch fixes mean smoother live takes.

### Instancing & merging audit `Z03`
Everything repeated is drawn once per kind: trees, buildings, debris, parked and traffic cars, people, animals, far planes, ships. Targets on medium: trees at most 3 draws per LOD band, buildings 2 per chunk, one draw per car model per LOD, one for people, one per animal species, one for debris per material, 60 shadow-caster draws maximum. From a jet at 3 km the highway is a glittering river of 2,000 cars, a stadium holds 20,000 people, a farm 300 cows, each one draw call; dive in and the car you hit becomes a real physics car in the same frame. `?xray` turns the audit into a look: every object tinted by owner with its draw count floating over it, and big red outlines around anything that should have been instanced.
- **PC:** `?xray` view · debug panel Draws tab (top 30 owners).
- **Gamepad / Phone:** nothing to press.
- **Video-maker commands:** `xray on|off` (debug).

### Impostors & giant LOD `Z04`
The machinery that makes a 30 km view cheap. The horizon (titan trees, megastructures, mountains, whole cities, smoke columns) is drawn in the same pass as everything else: far geometry is squeezed inside the camera's far plane, so nothing is clipped and near objects keep full depth precision. Far distance is 8 km on Low, 20 km on Medium and 40 km on High (phones x0.6). Big objects swap full mesh, mid mesh, far mesh and then a billboard impostor card by their size on screen (full at 220 px, mid at 60 px, far at 12 px, with 12 % hysteresis). Impostors are 16-view atlases lit live by the sun. The horizon costs at most 12 draws and 150k triangles on Medium (25 and 400k on High). At 3 km you aim at a distant arch and watch it resolve from a card into real geometry. The skyline remembers: when you level a district its far silhouette shows the gap, with a smoke-column impostor rising from the scar.
- **PC / Gamepad / Phone:** nothing to press; the quality preset decides how far you see · `?lod` tints each object by LOD level (debug).
- **Video-maker commands:** `lod on|off` (debug). Filmable: `fly jet agl 3000 heading e; wait 20`.

### Physics budget `Z05`
Rapier stays fast however much you blow up. Every dynamic body has an owner and a priority; when the awake count passes the cap (100 / 150 / 400 on Low / Medium / High) the least important, farthest bodies fall asleep, after 4 s asleep or 300 m away they freeze into static instanced rubble, and the oldest is faded out if the total keeps growing (500 on Medium, 1,200 on High). A blast kicks at most the 120 nearest bodies. Static colliders stream within 450 m of you (plus a 3 s look-ahead for fast planes). A death-spiral guard drops physics sub-steps from 4 to 2 if a step runs over 8 ms, so the game slows slightly instead of stuttering. A 200-object chain reaction stays above 30 fps on desktop. **The wreck graveyard**: settled wrecks stay as rubble for the whole session (up to 3,000 pieces on High): fly back an hour later and the burnt-out convoy and toppled tower are still there. Reset (R) never clears the world's wrecks.
- **PC / Gamepad / Phone:** nothing to press; God menu → World → **Clean up world** clears the rubble; Heavy Metal raises desktop body caps.
- **Video-maker commands:** `cleanup` (clean take) · `physics stats`. Recipe: `cleanup; teleport road.highway; spawn truck.tanker x10 ahead 80; wait 2; explode`.

### GPU particles `Z06`
Cinematic explosions that cost almost no CPU. Smoke, fire and sparks were already simulated on the GPU; now thousands of tumbling mesh fragments (glass shards, concrete chunks, planks, metal panels, shell casings) fly in an arc, bounce twice and settle entirely in the vertex shader, in at most 4 draw calls. Caps: 2,000 / 5,000 / 16,000 fragments on Low / Medium / High. One shared ribbon system draws every smoke, exhaust and tracer trail in a single draw call (48 / 96 / 256 trails). A cruise missile into a glass tower throws 6,000 shards that glint, bounce twice and lie sparkling. **Glitter storm**: shattered glass stays on the ground for 60 s catching the sun, and a second blast re-launches every shard in its radius. On phones the fill-rate guard caps billboard size at 35 % of the screen height and fades particles near the camera.
- **PC / Gamepad / Phone:** nothing to press; quality presets scale the counts.
- **Video-maker commands:** `fx stats` (debug). Explosions simply look richer on film.

### Mobile tier `Z07`
The sandbox runs at a steady 30 fps on a mid-range phone (Pixel 6 / iPhone 12 class) on Medium, and on older phones on Low. Phones multiply the caps: ragdolls x0.75, debris fragments and trails x0.6, crowd and traffic x0.5, spawned items x0.75 (16 / 32 / 80 by tier), far view x0.6, shadow distance x0.75, shadow map 1024 maximum. Pixel ratio is capped at 1.0 on Low and 1.5 on Medium, render scale can drop to 0.6, antialiasing and bloom are off, post effects only on High, and GPU memory stays under about 350 MB. **Battery saver (30 fps)** in Settings → Graphics halves GPU work while physics stays at 60 Hz. If the browser loses the graphics context you get "Tap to restore" and resume from a bookmark. **Haptic destruction** on Android: a car pop is a 20 ms tick, a tanker a double thump, a nuke a rolling rumble up to 1.2 s that arrives with the shockwave (distance / 343 m/s, like the thunder). iOS has no vibration API and simply does nothing.
- **Phone:** Settings → Graphics → Battery saver (30 fps) · quality Low / Medium / High (auto-detected).
- **PC / Gamepad:** nothing new.
- **Video-maker commands:** none; film on desktop Medium, since phone presets show fewer people and fragments.

### Memory & leak guard `Z08`
Automated proof that the game can be played for an hour without growing. Four torture loops (50 explode/reset cycles, 50 teleports across all rings, 50 Become swaps, 50 spawn-and-cleanup cycles) plus a long flight across the world measure heap, GPU objects, physics bodies, event handlers and DOM nodes after a forced garbage collection. Pass means heap growth of at most 10 MB per loop, a slope of at most 0.5 MB/min during flight, and bodies, colliders and event handlers back to exactly baseline after cleanup. When something leaks, a weak-reference watcher names the object that survived its own despawn. The long flight takes a screenshot every 2 minutes and stitches a contact sheet, a time-lapse from the realistic centre to the absurd rim. You can teleport to the farthest ring, back to the city, set off 200 explosions and 40 Becomes, and minute 60 plays as smoothly as minute 1.
- **PC / Gamepad / Phone:** nothing to press; the debug panel's Memory block shows live counters.
- **Video-maker commands:** none.

### Fast teleport & streaming `Z09`
Teleport lands in under 2 s anywhere in the endless world (ground arrival 2.0 s desktop / 3.0 s phone; air arrival 0.8 s; fully detailed in 6 s desktop / 9 s phone). The arrival point becomes the local origin, stale streaming work is cancelled, the ground under you and coarse terrain for the view stream first with boosted budgets (uploads x3) while a warp effect covers the screen, then fine tiles, trees and structures arrive behind you. If the ground is not ready in 2.0 s you are placed 40 m above the terrain and it arrives under you. Highlighting a destination for 300 ms in the god menu or on the map starts prefetching it at low priority. The warp is a 0.35 s FOV punch with radial streaks, a hold, a 0.25 s reveal with a flash and a **sonic-boom arrival**: a shock ring knocks over props and people within 25 m and flips light cars, so even a teleport leaves a mark.
- **PC / Gamepad / Phone:** nothing new; it makes teleport, bookmarks and TRY IT fast.
- **Video-maker commands:** `teleport <place> alt 3000; wait 2` is enough. Recipe: `teleport biome.titan alt 3000; wait 2; become jet.viper; wait 8`.

### Auto quality governor `Z10`
A quiet controller keeps the game at its target frame rate (30 / 40 / 55 fps on Low / Medium / High). It steps down when the smoothed frame time is over budget by 10 % for 2 s and back up after 8 s of 25 % headroom, at most one step every 3 s, ignoring the first 5 s after boot, teleport, Become or origin shift. It works out whether you are CPU-bound or GPU-bound and lowers the cheapest thing first: render scale (down by 0.1), particle density, crowd/traffic/ragdolls (x0.7), view distance (x0.85), shadow size, pooled lights (8 → 4 → 2), post effects, then active bodies (x0.75). **Spectacle priority**: for 3 s after a big blast near the camera it cuts only the background (far crowds, traffic, view distance), never the blast: the nuke always gets its full fireball and shockwave. It never touches anything that recompiles shaders, any setting you chose yourself is its ceiling, and filming gets full quality.
- **PC / Phone:** Settings → Graphics → Auto quality (on by default) · `?debug` shows a chip like "Q -3 (gpu)".
- **Gamepad:** nothing.
- **Video-maker commands:** `quality auto on|off`. Recordings are always full quality.

### Integration health `Z11`
Every feature in the game is held to the same checks: the game must boot with no error overlay, every feature has a Codex entry, a command and a scene, keys and touch buttons never collide or overlap, and the perf budgets above hold. A built-in 2-minute **chaos soak** exercises everything: every 2 s a random Become, teleport, sky-spawn or explode drawn from all the game's registries, with 12 screenshots stitched into a "what the game looks like today" strip. Duplicate key bindings and slot clashes are reported on screen in the debug overlay, so what you play always boots and stays smooth.
- **PC / Gamepad / Phone:** nothing to press.
- **Video-maker commands:** none; the soak strip doubles as a "what's new to film" reel.

### Load time & bundle `Z12`
A faster first start, especially on phones. On a throttled 4G phone profile the boot screen paints within 1.5 s, the title within 8 s and the first drivable frame within 1 s of tapping start; the initial transfer stays under 8 MB. Rarely used systems (agent mode, garage, map, editor, customizer, hero, flat worlds, Codex content) load on demand, are prefetched in idle time 3 s after the title appears (skipped on data-saver or 2G/3G), and cost at most 0.3 ms-class hiccups hidden by a 0.3 s sparkle the first time you use them. The physics engine loads in parallel with the UI. **Attract mode**: the title screen is never a static logo; a scripted crash loops behind it (a jumbo skims the downtown towers and splits, then a fuel tanker meets a ramp) while the rest loads. Switch it off in Settings → Gameplay.
- **PC / Gamepad / Phone:** tap to start as always · Settings → Gameplay → Attract mode.
- **Video-maker commands:** none; `?agent` mode loads before `gca.ready()` returns true.

## Scenarios: god tools & camera

### 1. Jumbo to the moon and back
1. Drive any car at speed and press **Tab** → Physics (World tab) → tap the **Moon** preset: gravity drops to 0.17 g over 0.6 s and the badge reads "🌙 0.17 g".
2. Press **Y**, choose the altitude chip **3 km** and **1** for a jumbo (or Tab → Become → Jumbo, 3 km).
3. Press **K** for bullet time and watch your abandoned car tumble on, empty, on its own; the **WATCH IT** offer follows the ghost down.
4. Release K, then press **X** on the descent. You see the fireball hang in the thin air, debris falling for 24 s.

### 2. Reverse-gravity traffic jam
1. Press **F1**, search "pileup", press **T** (TRY IT) for the 200-car highway pileup, or **Tab → Chaos → Try this!**.
2. Open **Tab → World → Physics → Gravity zone at crosshair**, pick **x-0.1**, aim at the jam.
3. Every car, person and chunk of debris rises slowly into the sky. Press **F2**, hit **B** for the bullet-time sweep around the floating wreckage.
4. At 200 m open the menu and turn the zone off: it all comes down at once.

### 3. Meteor arrival, meteor rain
1. **Tab → Teleport → Cities → Downtown**, altitude chip **☄**, press Enter. You ride a re-entry fireball on its back with a sonic boom.
2. It slams into downtown, flattens everything within 40 m, and you stand untouched in the crater.
3. Press **N**, drag a line across the city with right-drag, choose **Meteor rain**. Close the map with N.
4. The director (**O**) cuts to the first impact in slow-mo and orbits it. Press **C** to take the camera back.

### 4. Salt-flat tanker spiral
1. **Tab → World → Flat worlds → Salt**. You arrive in your car on a mirror-white floor.
2. **Tab → Spawn → Fuel tanker**, count chip **25**, formation **ring**, SPAWN. Press **U** to repeat it on the crosshair.
3. Open the editor, press **▶ PLAY**, and floor it with **Shift** (turbo).
4. Press **K** the moment you hit the first tanker. The chain reaction reflects upside down in the ground. Press **BUILD** (backquote) to rewind it all in under a second and go again.

### 5. Paint a word, land a jumbo on it
1. **Tab → World → Flat worlds → Studio**, then **Tab → Spawn → Crowd brush**.
2. Press **5** (text) and type "HI MOM", set cell size 3 m, drag to place it, choose **cheer**. Press Enter when done.
3. **Y** → Jumbo → altitude **here** with a low approach, aim it along the word.
4. The crowd looks up 3 s before impact. Turn on the **Damage counter** (Tab → World) and finish on the receipt card.

### 6. Edge bookmark: press play on a disaster
1. **Y** → Jumbo at **3 km**, point it at the Wizard's Spire (`target` word) or any tower.
2. **Tab → Teleport → Bookmarks → ⏸ Save on the edge** a few seconds before impact.
3. Copy the link with **🔗 Copy link** and send it to a friend (or open it in a new tab).
4. The scene reopens frozen at 5 % behind a pulsing **TAP TO UNLEASH**. Press any key and the director takes the shot.

### 7. Cow, piano and barrel rain on the highway
1. **Tab → Teleport → Roads → highway**, altitude **Ground**: you roll in at 60 km/h.
2. **Tab → Time & Weather → It's raining…** pick **Mix**, 60 s, **around me**.
3. Drive flat out with **Shift** and dodge by the growing blob shadows. A piano lands with a "KLANG"; barrels chain-explode.
4. At the finale an oversized fuselage drops on the centre. Press the REPLAY prompt (**Enter** within 6 s) and use **C** for the top camera.

### 8. Clone army over downtown at sunset
1. **Tab → Time & Weather** and set sunset, then **Become → Hero** at **500 m**.
2. **Tab → Spawn → Clone army**, type **Hero**, count **100**, target **crosshair**, behaviour **attack**.
3. Strike a pose in the first 3 s: every clone copies it in a stadium wave. They swarm in a V and rain ki blasts on the towers.
4. Open the god menu, choose **Finale**: they spiral into a single 250 m **Army Orb** that drops on the city. Press **K** to see it hit in bullet time.

### 9. Wonder dive in a jet
1. Look at the horizon until a label such as "🏛️ Arch of Dusk · 18 km" fades in, or open **Tab → Teleport → Wonders**.
2. Tap **Take me there in a jet**: a warp, and you are in a Viper 6 km out, closing at 250 m/s.
3. Press **L** (SHOOT DOWN) at passing sky traffic if you like, then **O** so the director gets an anticipation lens beyond the wonder.
4. Impact: 25 % slow-mo, an orbit round the fireball, glide home. Use **Y** to Become a car mid-dive and watch the empty jet finish the job.

### 10. Glass City photo shoot
1. **Tab → World → Physics → Glass City** (buildings at 30 % health, glass breaking at 2x radius), then **Teleport → Downtown, 500 m**.
2. Press **F2** for free cam, **H** for the panel: choose **Toy town** and letterbox **2.39**, set FOV to 20 with **Z**.
3. Pull focus with right mouse + wheel, then press **Tab → Spawn** (or `U`) and click to place a missile or bomb at the crosshair.
4. Press **Space** to pause time right after the blast, fly through the shards, and press **Enter** for a screenshot. Press **B** for the Matrix-style sweep and **F2** to return.

## Known quirks (god tools & performance)

- **Bullet time makes `wait` crawl.** The video maker's `wait 1` counts game time, so at 10 % speed it takes about 10 real seconds, and during a total freeze it never ends. Use `bullettime freeze 2` (real seconds) in scripts. The same goes for an edge bookmark frozen at 5 %, where `wait 1` can last 20 s: use `bookmark load last hold 3`.
- **The map is a slow-mo room.** While the map is open the world runs at 10 %, so a script's `wait` inside the map is stretched too; `map time live` keeps it real-time for filming.
- **Heavy bullet time can auto-reset your wreck.** The auto-reset countdown runs on real time, so bullet time with auto-reset on can put your wreck back together after 6 real seconds.
- **Cars cannot be placed in mid-air.** A car teleported to altitude is lifted by a second step after arrival because the vehicle's reset snaps it to the ground; on a deck or roof the arrival height is the surface, not the street beneath.
- **Meteor arrivals keep a safe distance.** The meteor ride parks you well aside from the blast until the fireball hits, so the huge pressure wave does not dent you in the crater; you then appear in the crater with 2 s of invincibility.
- **Letterbox, witness frame and lens crack are page overlays.** They show on screen but not in frame-exact film captures (the camera moves and the slow-mo are captured).
- **Wrecks remember.** Settled wrecks stay as rubble for the session, up to 3,000 pieces; use **Clean up world** (or `cleanup`) for a clean take.
- **iPhone buzz.** iOS has no vibration API, so haptic explosions only rumble on Android and on gamepads.
- **Ctrl+W closes the tab.** The browser cannot be stopped from doing it, so hero and plane "down" also work on Minus and Page Down.

## The world

**There is no edge.** Fly, drive or walk in any direction for as long as you like: land and water go on forever, the same every time for a seed. The old "OUT OF MAP" countdown is gone. Thirty kilometres offshore or three hundred kilometres away, the plane's out-of-map state stays `ok`. The ocean south and west of Coastline closes into the **Halcyon Sea**, a freshwater sea about 28 km across. Fly a jumbo south and its far shore (high cliffs up to about 200 m, plateau country behind them) climbs out of the haze after 16-19 km. Past roughly 13 km from the city, more named seas 10-40 km wide appear in every direction ("The Opal Reach", "Willow Sea", "Sea of Gullee"). They are separated by isthmuses, peninsulas and straits, and rivers wind along the valley floors between them.

**Five rings, from realistic to absurd.** Distance from Coastline decides how strange the world is. Direction decides how it is strange. Borders are warped and blended over many kilometres, never walls, and every biome region spans tens to hundreds of kilometres.

| Ring | Word | Distance from the city | What lives there |
|---|---|---|---|
| 0 | realistic | 0-40 km | Lake City, farmland, temperate forest |
| 1 | dramatic | 40-120 km | alps, swamp, red desert, savanna, jungle, volcanic lands, arctic tundra |
| 2 | uncanny | 120-300 km | violet forest, mirror salt flats, giant mushrooms, crystal fields, floating isles |
| 3 | fantasy | 300-700 km | titan trees, bone wastes, candy land, neon titan forest, megastructures, clockwork plains |
| 4 | absurd | 700 km and beyond, endless | giant's table, voxel lands, storm realm, neon realm, neon metropolis, upside-down lands |

Crossing the Halcyon Sea counts extra: its far shores, only about 20 km from the city, already belong to ring 1 (jungle and savanna to the south, volcanic lands to the south-west, red desert to the south-east). About 3 % of each ring's land takes a biome from the next ring, the "weirdness bleed": a lone titan-tree cell beyond the farmland, a single crystal field in a pine forest. Every border from 120 km outward carries a broken line of **fractured rock spires** (70-280 m tall, one about every 500 m, glowing ring-coloured cracks). Shoot, bomb or crash into them: the upper segments topple away from the blow as huge tumbling rocks, leaving a rubble pile and a glowing stump.

**Biomes by direction** (0 = north, 90 = east; each biome is most common around its home bearing, neighbours mix in, and each ring is rotated up to 15 degrees by the seed). Ring 0: farmland 60, forest 330. Ring 1: alpine 0, swamp 50, desert 100, savanna 145, jungle 195, volcanic 250, arctic 315. Ring 2: violet 30, salt flats 100, mushrooms 170, crystals 240, floating isles 310. Head north-east from the city and you meet farmland, then swamp, then violet forest; head north and the world changes completely.

**Seas, rivers, islands.** Seas are giant lakes. Lakes sit at any height, from 4 m up to the high ranges (glacier lakes, tarns), and the water look follows the biome. Rivers 30-140 m wide run toward the sea at 2-6 m/s, cut gorges through mountains and split into sand-bar deltas at the shore. Every sea is dotted with islands: archipelagos, volcanic cones, 3 km sandbars, cliff islands with lighthouses, resort islands with hotels and a runway. Rare easter-egg islands (a giant rubber duck, a 300 m skull, a bowling lane with 50 m pins) hide in the open water, reachable from Teleport → Easter eggs.

**Sky and time.** The clock, weather and sky follow you everywhere. Some biomes bring their own sky regardless of the clock: the neon realm is night forever, the storm realm is always black and flashing, volcanic lands burn under a red ash sky, the tundra has auroras. Each biome also tints its fog, haze, water and weather odds, and drifts its own particles through the air (golden pollen, spores, ash, embers, snow, sprinkles, fireflies).

**Seeing far.** From a jet at 3 km you see 30-90 km. Everything big on the horizon is real: aim at it, fly there, crash into it.

**Getting around.** Highways and roads cross the whole world and join the city's roads at interchanges. The map (N on PC) colours the ground by biome and ring. For speed, use **Tab → Teleport** (PC), **GOD → Teleport** (gamepad) or **☰ GOD → Teleport** (phone): Biomes (all 27, plus "Ring 1..4" just past each border), Seas, Islands, Landmarks, Places. Or type commands: `biome go <key>`, `teleport ring.<1-4>`, `teleport sea.<id>`.

## Biomes

The table covers the realistic, dramatic and uncanny rings (0–2). The fantasy and absurd rings (3–4) follow after the per-biome sections.

| Biome (ID) | Ring | Direction from the centre | Signature sights | What to destroy |
|---|---|---|---|---|
| Lake City (B01) | 0 | the city disc and the Halcyon Sea shore | marina, harbour cranes, car ferry | crane dominoes, fuel dock chain, ferry |
| Farmland (B02) | 0 | ENE (60) | wheat fields, silos, windmills, balloons | silos, wheat-fire front, balloons |
| Temperate forest (B03) | 0 | NNW (330) | pine hills, logging camps, lookout towers | burning lanes, timber slide |
| Alpine peaks (B04) | 1 | N (0) | 2-6 km peaks, ski resort, cable car, dam | avalanches, dam, cable car |
| Swamp (B10) | 1 | NE (50) | cypress bayou, stilt houses, airboats | gas flash, stilt villages |
| Red desert (B05) | 1 | E (100) | mesas, arches, 1 km canyons, mine, rocket | arches, open-pit mine, gas station |
| Savanna (B07) | 1 | SE (145) | golden grass, herds, baobabs, lodges | grass fire walls, lodges |
| Jungle (B06) | 1 | S-SSW (195) | Thunder Falls, temples, rope bridges | temples, rope bridges |
| Volcanic lands (B09) | 1 | WSW (250) | lava rivers, 3.5 km volcanoes, geothermal plant | fissures, the volcano summit |
| Arctic tundra (B08) | 1 | NW (315) | frozen sea, glaciers, research station | ice, calving glacier, radar |
| Violet forest (B14) | 2 | NNE (30) | glowing purple trees, pollen, pink sky | bloom pods, glowing canopy |
| Mirror salt flats (B11) | 2 | E (100) | sky-mirror ground, 10-lane Speed Strip | salt plates, tankers on the strip |
| Mushroom forest (B12) | 2 | S (170) | 100-400 m bouncy mushrooms | the 400 m cap, puffballs |
| Crystal fields (B13) | 2 | WSW (240) | cyan and magenta colossi, crystal arches | resonance cascade, lightning rods |
| Floating isles (B15) | 2 | NW (310) | rock islands 200-1,500 m up on chains | anchor chains, chain bridges |

Directions are the home bearings; neighbours blend in. Ring 3 and 4 biomes (titan trees, bone wastes, candy land, megastructures, clockwork plains, giant's table, voxel lands, neon realm, neon metropolis, storm realm, upside-down lands) are described in their own sections.

### Lake City `B01`
Coastline, the pastel art-deco city you start in, sits on the north shore of the Halcyon Sea. Downtown towers, beach, promenade, sea wall, Fishing Pier, lighthouse headland and Coastal Bridge are all still there. The water reads as a lake: greener teal, softer waves, mist on some mornings, gulls and rigging clinks. New on the waterfront: a **marina** east of the pier with 24 moored boats (runabouts, sail yachts with 14 m masts, motor yachts) that shatter into chips and slide under in 8 s. A **fuel dock** (8 tanks and a barge) chains into 9 blasts over 15 s, each sinking the nearest boats. A **harbour** with three 60 m gantry cranes 70 m apart and 120 containers: knock one over and it falls onto the next, dropping containers into the water. A **ferry terminal** where a car ferry (86 m, 12 cars on deck) leaves every 6 minutes for the Far Shore Ferry landing 19.6 km away. While the berth is empty the linkspan tilts up 15 degrees: a launch ramp.
- **Get there:** the start. `teleport marina`, `teleport harbour`, `teleport ferry`, `teleport farshore`, or `biome go lakecity`.
- **Video-maker commands:** `cranes`, `cranes topple [1|2|3] [east|west]`, `cranes reset`, `ferry`, `ferry go`, `ferry board`, `ferry sink`, `marina fuel`, `marina sink [n]`, `marina reset`. Controls: no new keys; near the terminal a ⛴️ Board the ferry button appears.

### Farmland `B02`
Roughly east-north-east of the city, the land opens into a calm patchwork of wheat gold, canola yellow, green rows and brown ploughed strips, stitched together by hedgerows and fences. Red barns, steel silos, wooden windmills on the rises, white wind turbines on the ridges, hay bales, orchards, cows and sheep, and small villages with a church spire and water tower strung along country roads. Larks by day, crickets at night. Bomb a silo and the grain-dust blast splits it open, then the next one in the row follows. Dry wheat burns: a fuel tanker in a field starts a fire front that sweeps at 3 m/s with a smoke wall visible from the city. Hay bales burn and roll down slopes as burning wheels. On clear mornings (05:30-08:30) 6-12 hot-air balloons drift over the fields at 150-600 m, and a jet pass pops them one by one.
- **Get there:** `biome go farmland`, about 40 km out from the city, bearing about 060. **Video-maker commands:** `balloons`, `silos`.

### Temperate forest `B03`
North-north-west of the city the hills fold up to 650 m under dense pine, oak and white birch, with patches of autumn orange and red. Rivers glint between the trees, logging roads switch back up the slopes and fire lookout towers stand on the ridges. Clearings hold logging camps with log piles, a loader crane and a log chute; cabins sit by the lakes with smoke from the chimney. Mornings bring valley fog and light shafts; nights are deep dark with fireflies and owls. A jumbo skimming the canopy at 90 m/s cuts a 1 km **burning lane**: trees topple and ignite along the path, and fire crowns glow at night with embers streaming up. Shoot the log chute and 60 logs thunder down the hill onto the road below. Lookout towers topple when fire reaches their legs.
- **Get there:** `biome go forest`, bearing about 330. **Video-maker commands:** `timber`, `lookouts`.

### Alpine peaks `B04`
North of the forests the land rears up into a range 2-5 km high with a few needle peaks over 6 km: blue-white snowfields and glaciers, scree, larch, turquoise glacial lakes, milky rivers. A ski resort of wooden chalets sits in a high valley, linked to a peak station by a cable car swinging on 2 km spans. A 250 m concrete arch dam holds back a reservoir; hairpin passes switch up the walls and dive into tunnels. Blast a snow slope above the pass road and the **avalanche** lets go, burying the hairpins (cooldown 90 s per zone). Cut the cable with a cannon and the gondolas drop 300 m. Bomb the dam: it cracks in 3 stages, the crown blows out and the reservoir floods the village. The resort's 140 m ski jump accepts cars: turbo down the in-run and fly 250-350 m.
- **Get there:** `biome go alpine`, due north past the 40 km border. **Video-maker commands:** `skijump`, `cable cut`, `avalanche [nearest]`, `dam`.

### Red desert & canyons `B05`
East of the city the land dries to red stone: flat-topped mesas with layered cliffs, natural arches, canyons 1 km deep and a few hundred metres wide with walls banded rust, cream and maroon. A dead-straight highway crosses a blinding salt basin past a lonely gas station and a motel; a terraced open-pit mine bites 300 m deep, and a rocket stands on its launch pad. The **Arch Gauntlet** is a chain of 3-5 breakable arches in one canyon reach. A tanker into the gas station lights the pumps, diner and motel sign. Every 5 game minutes a blast line rips along one bench of the mine. With sandstorm weather a 1.2 km high **haboob** wall rolls across the basin at 20 m/s and visibility drops to 60 m behind it.
- **Get there:** `biome go desert`, bearing about 100. **Video-maker commands:** `canyon go`, `mine blast`, `haboob`.

### Jungle & waterfalls `B06`
Just south of the Halcyon Sea a green ocean begins: canopy so thick the ground disappears, limestone tower-hills 100-300 m tall, jade rivers, mangrove deltas on stilt roots and waterfalls everywhere. The biggest is **Thunder Falls**, a 400 m curtain with a cave behind it you can fly into. Stepped temple ruins crown the hills; rope bridges sway over gorges. Rocket a temple and the upper tiers slump down the stairs. Hit the golden shrine on a big temple and 4 stone balls (6 m, 60 t) roll through the jungle below. Shoot the ropes of a bridge while a car is halfway across. Any blast over 20 m radius launches a flock of 200 parrots as the big kapok trees crash down in a ring. Burning is slow in wet weather.
- **Get there:** `biome go jungle`, bearing about 195, starting on the Halcyon Sea's far south shore. **Video-maker commands:** `falls go`, `temple go`, `bridge go`, `bridge cut`, `idol`.

### Savanna `B07`
South-east, the world flattens into an ocean of golden grass under the biggest sky in the game: flat-topped acacias, bottle-trunked baobabs, red termite mounds, granite kopjes and a 300 m escarpment on the horizon. Herds graze in their hundreds, gather at waterholes and cross the river at the ford. Safari lodges with thatched roofs, a ranger station, a dirt airstrip. Every 10 game minutes a **great crossing** of 300-500 animals reaches the ford; a bomb on the bank splits it into two stampedes. On hot afternoons (12:00-17:00, clear) 3-6 dust devils 100-300 m tall drift across the plain and spin small cars. Dry grass burns fast: a blast at sunset starts a fire line racing downwind at 4 m/s.
- **Get there:** `biome go savanna`, bearing about 145. **Video-maker commands:** `crossing`, `dustdevil`, `lionrock`.

### Arctic tundra & glaciers `B08`
North-west the trees thin out and the world turns white and blue: moss and lichen tundra, pingo hills, an ice cap rising to 1.5 km and glaciers ending in 60 m ice cliffs over a **frozen sea** you can drive and land on, with flagged ice roads, locked icebergs and open black leads. A research station of red and yellow domes and a radar sits by an ice runway. The sun hangs low in a long pink-blue twilight; at night the aurora ripples green and violet, and 1 clear night in 3 is an aurora storm that overloads the radar. A bomb on the ice causes an **ice quake**, a crack racing out at 300 m/s. Anything over 40 t standing or slower than 20 m/s cracks the ice within 3 s: a jumbo sinks tail first. Fire into a glacier front and it calves into the sea.
- **Get there:** `biome go arctic`, bearing about 315. **Video-maker commands:** `icequake [r]`, `thinice`, `station go`, `aurora storm`.

### Volcanic lands `B09`
West-south-west, beyond the Halcyon Sea, the ground turns black: basalt plains, cinder cones, glowing fissures and a stratovolcano 2-3.5 km high with a lava lake 250 m below the rim. Rivers of molten rock crust and glow on their way to the sea, sulfur vents hiss, a geothermal plant steams. The sky is ash-red, the sun a copper coin, ash drifts down, and at night lava lights the undersides of the clouds. Anything that touches lava ignites instantly and explodes 3 s later. A bomb of 20 m radius or more on a fissure tears it open into a 300-1,000 m curtain of lava fountains 40-80 m high for 20 s. The top 600 m of each volcano is 8 wedge sectors: blow it apart and the summit slides down the flanks and a caldera is cut where it stood.
- **Get there:** `biome go volcanic`, bearing about 250. **Video-maker commands:** `volcano go [rim|air]`, `volcanoes`, `fissure`, `volcano blow`.

### Swamp & bayou `B10`
North-east, past the farmland, the ground sinks into a drowned forest: bald cypress in dark water, grey hanging moss, duckweed, lily pads, mist morning and night. Stilt houses with tin roofs line the bayous, joined by sagging boardwalks; airboats sit at jetties and a rusting paddle riverboat lies half sunk in a lagoon. Mud takes cars: floor a muscle car off the boardwalk and it settles to the doors. Planes skid, dig a wing and cartwheel across the shallows. Methane pockets bubble under the water; any explosion lights them in a blue-orange **fire sheet** that rolls 150-250 m in 3 s across the water and torches every stilt house. After dark pale blue wisps drift between the cypresses and always lead to the sunken riverboat.
- **Get there:** `biome go swamp`, bearing about 050. **Video-maker commands:** `village go`, `gasflash`, `wisps`.

### Violet forest `B14`
Head north-east along the highways past 120 km and the pines start to change colour: a violet branch, then whole slopes of purple canopies, weeping veil trees trailing glowing strands, lantern trees hung with luminous pods, lilac grass, lavender stone pillars, a pink sky tint and golden pollen drifting in the light. It is the first place that is clearly not normal. At night the leaves glow pink and cyan and the lakes glow violet. Every tree you clip bursts into glowing pollen, and anything that crashes through leaves a **light-painted** trail that hangs for 30 s. Lantern trees carry 3-8 pods; pop one and the pods within 25 m chain like fireworks. Fire burns magenta over purple ash.
- **Get there:** `biome go violet`, bearing about 030, ring 2. **Video-maker commands:** `grove go`, `pods`.

### Mirror salt flats `B11`
Due east past 120 km the world goes blank and perfect: a white salt plain flat to the centimetre under a film of water that mirrors the whole sky. You drive on clouds, through pink at sunset, inside a sphere of stars at night. Nothing for 20 km except a few red-blinking towers and the ten-lane dead-straight **Speed Strip** with timing gates every kilometre. Blasts of 10 m or more crack the crust into 2-5 m hexagonal plates that flip and scatter. At noon a mirage city floats 15 km ahead and fades at 3 km (one time in five there is a real tower behind it). `joust` sends a fuel tanker at you down the strip at 140 km/h: 460 km/h closing, with the fireball and its reflection.
- **Get there:** `biome go saltflats`. **Video-maker commands:** `strip go [car]`, `joust [tanker|bus|jumbo]`, `mirage`.

### Mushroom forest `B12`
South, past the Halcyon Sea and 120 km out, the mushrooms get big: parasols on pale stems 100-400 m tall with caps up to 260 m wide in red, orange, violet and teal, bell clusters, shelf fungi, house-sized puffballs, lavender haze and drifting spores. At night the gills glow pink and cyan. The caps are **trampolines**: a car launches 80 m off a 200 m cap, and a jumbo bounces off like a skipped stone. Fell a 400 m parasol and the 250 m cap slams flat with a ring shockwave and a 300 m spore burst. Puffballs pop into 40 m spore fogs, and a missile through a field chains the whole clearing.
- **Get there:** `biome go mushrooms`, bearing about 170. **Video-maker commands:** `capgarden`, `elder go`, `puffs`.

### Crystal fields `B13`
South-west of the mushrooms the ground turns pale and sparkles: hexagonal crystals from knee-high to 60-300 m colossi in cyan and magenta, throwing glints and rainbow shafts, glowing from inside at dusk, humming as you pass. Crystal arches span the roads every kilometre or so and ring a chord, rising with your speed. Rocket a 300 m colossus and it bursts into a 6 s **shard rain**. The shatter sends out a hum pulse: crystals within 400 m resonate and crack in a ringing **resonance cascade**. In storms lightning favours the tallest crystal, which charges violet for 3 s then explodes.
- **Get there:** `biome go crystals`, bearing about 240. **Video-maker commands:** `prism go`, `archroad`, `resonate`.

### Floating isles `B15`
North-west at 120-300 km the land ends at **the Edge**, an 800 m cliff dropping into a void filled with a sea of white cloud. Over it hang rock islands 60-600 m across, floating 200-1,500 m up, green on top with dangling roots below and waterfalls unravelling to mist. Iron chains as thick as a car anchor them into the depths; chain bridges carry the road from isle to isle. Drive off the edge and you fall and fall. Shoot the 3-6 anchor chains of an isle: with half gone it tilts, houses slide off, and it drifts into its neighbour in a slow-motion grinding crash or sinks into the clouds, waterfalls still pouring. Bomb a chain bridge with traffic and both halves swing down like pendulums.
- **Get there:** `biome go isles`, bearing about 310. **Video-maker commands:** `edge go [car]`, `isle cut [nearest]`, `bridge drop`.

### The fantasy and absurd rings (300 km and beyond)

Ring 3 starts 300 km out and ring 4 beyond 700 km. These are the biomes of the far rings:

#### Storm realm `B25`
Beyond 700 km to the south-east the sky closes like a lid: a thunderstorm that never ends over black plains, cloud base at 1.2 to 2.5 km, 25 m/s gusts, and a massive bolt every second or two. Floating iron anvils carry live arcs between them (fly between two anvils less than 600 m apart and you are hit for certain; shoot one and it drops 1 km onto the plain). A colossal dead lightning tree of charred wood and blue glass is struck again and again. Lines of 4 to 10 giant tesla towers hum and zap everything within 400 m; topple one and its neighbours arc to it and blow one after another in blue novas. Every superbolt on the ground fuses a 40 to 100 m crater of blue glass that glows for 20 s and stays. Ball lightning appears four times as often. Roadside lightning rods draw strikes along the shoulders beside you.
- **PC:** Tab, Teleport, Biomes, Storm realm, or Places: Lightning Tree, Tesla Line, Anvil Gate. Chaos, "Lightning magnet" makes you the target; jet flares (H) pull a strike away.
- **Gamepad:** GOD, Teleport, Places, Lightning Tree.
- **Phone:** menu, GOD, Teleport, Places, Lightning Tree.
- **Video-maker commands:** `gca.run('biome go storm agl 1500')`, `gca.run('tree go air')`, `gca.run('anvilgate go')`, `gca.run('tesla topple nearest')`, `gca.run('glass')`.

#### Titan trees `B16`
Beyond 300 km due north the world is a forest of titans: trees 2 to 4 km tall with trunks 200 to 350 m thick on arching buttress roots, limbs a kilometre long and crowns piercing the clouds. Half carry canopy cities of 40 to 120 pastel towers on decks, glowing warm at night. A 12 m wide road spirals up each trunk, a 60 by 30 m cargo lift climbs the rest, and a 1,200 m runway runs along a flattened branch with two parked planes. Below, the floor lives in green twilight with 20 m ferns and god rays. Fell a titan with bombs or a nuke: 30 s of topple, the city sliding off its decks, a dust wall, and the next titan in its path cracking. A big missile snaps a whole limb; any big canopy hit shakes loose 300 house-sized leaves that spiral down for 60 s and plaster your windscreen.
- **PC:** Tab, Teleport, Biomes, Titan trees, or Places: Canopy City, Branch Airstrip, Spiral Road, Titan Floor.
- **Gamepad:** GOD, Teleport, Places, Canopy City.
- **Phone:** menu, GOD, Teleport, Places, Canopy City.
- **Video-maker commands:** `gca.run('biome go titans')`, `gca.run('canopy go air')`, `gca.run('limb snap nearest')`, `gca.run('giant fell nearest e')`.

#### Bone wastes `B17`
Beyond 300 km north-east lies a grey-orange desert of ash dunes under a dim orange sky, crossed by the bones of beasts that never existed: rib cages arching 1 km, spines kilometres long, skulls the size of stadiums, tusks forming arches over the roads. Stone-like bone, no gore. The wind moans through the ribs and at night the bones glow a cold pale green. Every rib you clip rings a deep note, pitched by its length; shatter enough and the skeleton slumps vertebra by vertebra in a rolling collapse of up to 40 segments with ash plumes rising behind. Blasts in the dunes throw grey plumes 300 to 600 m high and bury nearby cars in ash. Black tar pits swallow anything that stops in them, and a tanker dropped in erupts in a smoky tar fire. One huge skull hosts a demolition arena.
- **PC:** Tab, Teleport, Biomes, Bone wastes, or Places: The Rib Cathedral, Skull Arena, Spine Bridge.
- **Gamepad:** GOD, Teleport, Places, The Rib Cathedral.
- **Phone:** menu, GOD, Teleport, Places, The Rib Cathedral.
- **Video-maker commands:** `gca.run('biome go bones')`, `gca.run('ribs go air')`, `gca.run('skeleton collapse nearest')`, `gca.run('tarpit')`.

#### Candy pastel land `B18`
Beyond 300 km east-south-east the world melts into the Pastel Sugarlands: pink dunes, lollipop trees with swirled discs, gumdrop bushes, candy-cane posts along red-and-white striped roads, cupcake cottages and jelly cubes. Cake mountains rise in sponge and cream tiers with frosting caps; soda lakes (cola, lime, berry) fizz and a chocolate river winds between them. Everything is squishy: hit things and they squash and wobble for 1.5 s, and explosions throw sprinkles and pastel smoke instead of soot. Anything that falls into a soda lake sets off a fizz eruption: 5 to 12 foam columns 80 to 200 m high launching boats and cars. Blast a cake mountain's base and its tiers slump and slide with a frosting avalanche. Shatter the 200 m Gumball Globe and 1,500 gumballs pour across the dunes for 30 s.
- **PC:** Tab, Teleport, Biomes, Candy pastel land, or Places: Soda Lake, Cake Mountain, Gumball Globe.
- **Gamepad:** GOD, Teleport, Places, Soda Lake.
- **Phone:** menu, GOD, Teleport, Places, Soda Lake.
- **Video-maker commands:** `gca.run('biome go candy')`, `gca.run('soda go')`, `gca.run('cake go air')`, `gca.run('geyser')`, `gca.run('gumballs')`.

#### Megastructure wastes `B19`
Beyond 300 km south-west the land is grey and ruled by straight lines: concrete walls 3 km high running tens of kilometres, buttressed every 2 km, with gates at the roads and thousands of red lights on top at night. Between them stand black monoliths (some hover and hum), ziggurat arcologies 800 to 2,000 m tall with a million dark windows, 200 m deep trenches, and rusting colossal machines 300 to 800 m long. Fly a jet along a wall for 50 km and it never ends. Bunker busters at a panel's base tip the 500 m panel outward for 25 s into a rolling dust wall, and then warning beacons race along the wall top at 2 km/s while horns boom and searchlights swing to the breach. Hit a dead crawler's reactor and it grinds 150 m forward crushing everything, then blows in a 150 m fireball. Arcologies pancake tier by tier.
- **PC:** Tab, Teleport, Biomes, Megastructure wastes, or Places: The Long Wall, Wall Gate, Arcology, Dead Crawler. Demolition charges work on panels and arcologies.
- **Gamepad:** GOD, Teleport, Places, The Long Wall.
- **Phone:** menu, GOD, Teleport, Places, The Long Wall.
- **Video-maker commands:** `gca.run('biome go mega')`, `gca.run('wall go air')`, `gca.run('panel drop nearest')`, `gca.run('crawler wake')`, `gca.run('arcology go')`.

#### Clockwork plains `B20`
Beyond 300 km north-west the ground is a machine: brass turntable gears 40 to 300 m wide turning in the plain, upright cogwheels 100 to 400 m tall rising out of trenches, pistons as wide as houses (6 to 14 s cycles), 300 m pendulums swinging over roads, drawbridges lifting on a 60 s cycle, and clock towers whose giant hands show real game time. Golden steam haze, ticking and clanking everywhere. Timing is the game: race a gap under a pendulum, ride a turntable that slings you sideways, jump a rising drawbridge. A piston caught on a bus flattens it. Shoot the 200 m Mainspring and every mechanism within 5 km runs three times faster for 30 s, then the cascade: teeth shear off, pistons burst in steam, a cogwheel jumps its axle and rolls away. At 12:00 and 00:00 every clock tower chimes and every piston fires at once.
- **PC:** Tab, Teleport, Biomes, Clockwork plains, or Places: Pendulum Road, Mainspring, Clock Tower. Tab, World, Gear speed (0x to 3x).
- **Gamepad:** GOD, Teleport, Places, Pendulum Road.
- **Phone:** menu, GOD, Teleport, Places, Pendulum Road.
- **Video-maker commands:** `gca.run('biome go clockwork')`, `gca.run('pendulum go car')`, `gca.run('mainspring go')`, `gca.run('overclock')`, `gca.run('gears 2')`.

#### Giant's table `B21`
Beyond 700 km north-north-east the world is a room without walls, scaled 1,300 times. Endless oak floorboards 200 m wide, rugs the size of districts, dining tables 1 km high with tops 2.5 km long, chairs, book stacks like skyscrapers, a pencil 230 m long, a red toy car bigger than any building, a 2 km floor lamp whose shade glows at night. You are tiny. Land a jet on the table: a placemat makes an 1,800 m runway, then dive off the edge into the 1 km drop. Ram the first of 25 dominoes (120 m tall) and they fall for 50 s with a slow thunder of clacks. Hit the coffee cup (a 100 m lake) and a brown wave 1 km wide sweeps the table and pours off the edge as a waterfall. A jumbo into the 600 m house of cards sends 40 cards fluttering down.
- **PC:** Tab, Teleport, Biomes, Giant's table, or Places: Table Top (runway), Coffee Cup, Domino Line, House of Cards.
- **Gamepad:** GOD, Teleport, Places, Table Top.
- **Phone:** menu, GOD, Teleport, Places, Table Top.
- **Video-maker commands:** `gca.run('biome go table')`, `gca.run('tabletop go jet')`, `gca.run('dominoes')`, `gca.run('cup spill')`, `gca.run('cards go')`.

#### Voxel lands `B22`
Beyond 700 km east the world snaps to a grid: terraced hills of 4 m pastel cubes, block trees, cube flowers, flat blue cube lakes, cube clouds, a square sun and square stars, lightning in stepped pixel bolts, and a sunset banded into 8 flat colour steps. It is cheap to render and the easiest place to destroy: everything breaks into cubes that tumble and bounce. A bomb leaves a stepped crater and up to 80 cubes. Big blasts (25 m and up) throw cubes up to 200 m that stay where they land, up to 2,000 persistent cubes: bomb the same spot ten times and drive up your own cube mountain. A jumbo through the 200 m Pixel Tower breaks it into 4 by 4 by 4 chunks that shatter again on landing.
- **PC:** Tab, Teleport, Biomes, Voxel lands, or Places: Pixel Tower, Cube Lake.
- **Gamepad:** GOD, Teleport, Places, Pixel Tower.
- **Phone:** menu, GOD, Teleport, Places, Pixel Tower.
- **Video-maker commands:** `gca.run('biome go voxel')`, `gca.run('tower go')`, `gca.run('cuberain 30')`, `gca.run('cubes clear')`.

#### Neon realm `B23`
The showpiece, beyond 700 km due south. The instant you cross the border it is night, always: a black-violet sky, a striped retro sun frozen on the horizon, a ringed planet, and a dark glass plain ruled by a glowing grid, split into colour districts (synth pink, toxic green, ice cyan, sunset orange, ultraviolet). Neon pyramids with blazing edges, arches, floating rings, laser fences, hologram palms, a 1 km hologram whale overhead, and roads of light-trail edges with pulses running along them. Every car leaves a ribbon of light. Any explosion of 30 m or more triggers the bass drop: a white-magenta flash, the grid rippling out at 300 m/s, every pyramid pulsing, a 0.4 s screen glitch. Blasts burn the grid out in sparking craters; neon pyramids shatter into thousands of glowing sticks; a laser fence cut by a car snaps with arcs. Landmarks: Neon Grand Pyramid (1.2 km), Sun Gate, Lightwell, Ring Road.
- **PC:** Tab, Teleport, Biomes, Neon realm, or Places: Neon Grand Pyramid, Sun Gate, each district.
- **Gamepad:** GOD, Teleport, Places, Neon Grand Pyramid.
- **Phone:** menu, GOD, Teleport, Places, Neon Grand Pyramid.
- **Video-maker commands:** `gca.run('biome go neon agl 600')`, `gca.run('district pink')`, `gca.run('drop boom')`, `gca.run('whale go')`, `gca.run('pyramid go grand')`, `gca.run('neon status')`.

#### Upside-down lands `B24`
Beyond 700 km west the sky has a floor of its own: ceiling plateaus 2 to 8 km wide at 3 to 3.5 km altitude, with whole landscapes hanging upside down from their undersides: mountains pointing down 1 to 2 km, forests growing downward, inverted pastel cities whose windows glow downward at night. Light shafts fall through the gaps. Below, gentle meadows and lakes whose waterfalls flow up into the hanging mountains, and rain that falls upward. Gravity stays normal; it just looks insane from a plane threading the peaks. Blast the root of a hanging peak and the spike drops, accelerating, and impales the meadow tip-first. Destroy a city's anchor pylons and its blocks fall roofs first for 2 km like a rain of buildings. Drive into an up-fall's foot and the current lifts your car 150 to 250 m up the water ribbon.
- **PC:** Tab, Teleport, Biomes, Upside-down lands, or Places: Inverted City, Hanging Peak, Up-fall.
- **Gamepad:** GOD, Teleport, Places, Inverted City.
- **Phone:** menu, GOD, Teleport, Places, Inverted City.
- **Video-maker commands:** `gca.run('biome go upsidedown agl 800')`, `gca.run('city go air')`, `gca.run('spike drop nearest')`, `gca.run('city drop')`, `gca.run('upfall go car')`.

#### Neon titan forest `B26`
On the road to the Neon Realm the sky goes dark for good and the forest begins: trees 1 to 2 km tall, black glass bark threaded with glowing veins, a pulse of light climbing the trunk every few seconds. Canopies of stacked translucent glowing parasols 500 m across, light-vines 300 m long, house-sized seed pods, roots arching 150 m over the roads. Each grove has its own colour (pink, green, cyan, orange, ultraviolet), with rivers of liquid light between the roots. Shoot a pod and the whole branch pops in a chain of neon bursts; canopies shatter into petals that glide down for half a minute; a trunk hit hard enough falls for 30 s and lands with a coloured shock ring. The Heart Tree is a 3 km mother tree with a glowing core you can fly into.
- **PC:** Tab, Teleport, Neon titan forest (groves by colour, Heart Tree); Tab, Chaos, "Fell the nearest titan".
- **Gamepad:** GOD, Teleport / Chaos.
- **Phone:** menu, GOD, Teleport, Neon titan forest; Chaos, Fell nearest titan.
- **Video-maker commands:** `gca.run('neonforest goto pink air 400')`, `gca.run('fell nearest')`, `gca.run('pods pop nearest')`, `gca.run('neonforest status')`.

#### Neon metropolis `B27`
A megacity of light inside the neon realm: needle towers up to 1.2 km outlined in glowing edges, ziggurats, twisted slabs and rings around spires, with windows rippling to the beat like a giant equalizer. Holographic billboards flicker with invented glyphs, a 200 m koi swims between the towers and a 400 m dancer turns on the plaza. Elevated expressways three levels high carry thousands of light-trail streaks, and near you some become real, crashable cars with neon outlines. Every few minutes a drone swarm draws a giant shape over the plaza. It all breaks: towers fracture floor by floor with their edges flickering out, billboards glitch and burst into pixels, and a big blast at the power plant sends a blackout wave through the city, every light dying, then flickering back. Fly through a hologram for a screen glitch.
- **PC:** Tab, Teleport, Neon metropolis (plaza, tower top, expressway, power plant); Tab, Chaos: Blackout, Drone show, Spawn hologram.
- **Gamepad:** GOD, Teleport / Chaos.
- **Phone:** menu, GOD, Teleport / Chaos.
- **Video-maker commands:** `gca.run('neoncity goto top air 900')`, `gca.run('blackout city')`, `gca.run('droneshow koi')`, `gca.run('hologram dancer here')`, `gca.run('neoncity status')`.

## Other world features

### Endless world, no coast `W01`
No world limit, no out-of-map. Seas are giant lakes (the Halcyon Sea, then noise seas), rivers follow valley floors, and the same seed always gives the same geography. Shore stretches that are cliffs at least 25 m high are crumbling: a blast of 15 m radius on the lip, or a plane impact, drops a 60-200 m slab into the sea. Where two seas come within 600 m, a strait or isthmus ("the Narrows") is a prime place for ship-versus-car chaos. Controls: PC, gamepad and phone have no new buttons; drive or fly any direction. Teleport → Seas lists the named seas.
- **Video-maker commands:** `sea`, `sea list`, `sea cliffs`, `sea straits`, `river`, `teleport sea.<id>` (arrives 500 m above the shore facing the water, e.g. `teleport sea.halcyon`). Scene: `day; weather clear; fly jumbo at 0 2000 agl 300 speed 230 heading s; wait 70`.

### Weirdness rings `W02`
Realistic at home, absurd at the edge. The five rings and the bearing table are described above. Entering a biome shows a title card ("VIOLET FOREST · ring 2 · uncanny"), and crossing a ring adds "ENTERING RING 2 · UNCANNY" and a ring-coloured glow at the screen edges. Controls: PC Tab → Teleport → Biomes; gamepad GOD → Teleport → Biomes; phone ☰ GOD → Teleport → Biomes; the map colours the ground by biome and ring.
- **Video-maker commands:** `biome` (where you are, mix, distance), `biome list` (all 27), `biome go <key|id> [agl N] [jet|car|hero]` (default 400 m up in the Viper, facing outward), `biome <key>`, `ring` (next border, bearing and distance), `teleport ring.<1-4>`, `teleport biome.<key>`. State in `gca.json().features.world`. Scene: `day; weather clear; teleport ring.2; wait 3`, then turn back toward the city.

### Biome framework `W03`
Every biome is one definition file: height shape, palette, ground style (standard, mirror, grid, voxel, gloss, lava, ice, crystal, ash, veins), snow line, shores, scatter, fog tint, particles, weather odds, sound mood and explosion style. Everything breaks its own way: trees topple charred, crystals shatter into shards, candy and voxel things pop into tumbling chips, soft things squash, some melt or burn. Broken things stay broken until Tab → World → Restore destruction. **The reality wave:** Tab → World → **Turn the world into…** (pick a biome or "Normal"). A shimmering curtain races out from you at 2 km/s, terrain, trees and sky regenerate behind it, and every old object it passes pops. Controls: PC Tab, gamepad GOD, phone ☰ GOD, all → World → Turn the world into… (the phone list shows biome colour chips).
- **Video-maker commands:** `biome force <key|off> [wave]`, `biome models`. The `testgarden` biome (crystals, glowing lollipops, voxel blocks, standing stones) exists only to force. Scene: `day; weather clear; fly viper at 0 -600 agl 350 heading n; wait 3; biome force testgarden wave; wait 6`.

### Solid nature `W03-b`
Trees, palms, farmhouses, barns, cabins, turbines and boulders have colliders within about 70 m. Bump one slowly and you stop; hit it hard (speed lost above 10 m/s times its toughness: pine 1, cabin 2, house 3, turbine 7) and it breaks its own way: pines topple the way you hit them, farmhouses pancake in a cloud of planks, turbines fall with the rotor still spinning, crystals shatter, bouncy things (jelly blocks, mushroom caps) throw you back and wobble. Hits above an ignite speed (trees 55 m/s, barns 30, hay 18) start a fire. Fences, bushes and hay burst as you sweep through above 7 m/s. Explosions flatten houses and topple turbines; fire chars instead of felling.
- **Video-maker commands:** `scatter`, `scatter break [r] [kind]`, `scatter char [r]`, `scatter colliders on|off`. `trees [radius]` finds the tallest tree near you, the one `lightning strike tree` will hit.

### Giant-scale horizon `W04`
The land continues to the horizon as one low-poly ring in biome tints, with seas visible from 10 km up. Horizon distance by quality, on the ground: low 18 km, medium 30 km, high 60 km, multiplied by (1 + altitude / 3 km), capped at 90 km. The air thickens in the colour of your biome (violet in the violet forest, ochre in the desert). Giants show as silhouettes to the horizon, sharpen into low-poly models at about 10 km, then full models with colliders within 2.5 km. Night glow points make neon, crystal and mushroom horizons sparkle. Fell a giant and it falls for about 30 s, can topple the next giant in line (dominoes), and leaves a dust wall. Max 2 giants fall at once. Controls: none; fly toward anything on the horizon.
- **Video-maker commands:** `horizon [km|auto|off|on]` (2-250 km), `giants [n]`, `giant fell <id|nearest> [n|e|s|w]`.

### Landmark density `W05`
Every 3 x 3 km cell of the world holds exactly one landmark chosen by the local biome (a guyed 300 m radio mast, a stone viaduct, a ski-jump tower, a balanced-rock arch, a temple pyramid), each with a name ("Saltglass Needle", "Old Kestrel Mast"), a far silhouette, a map pin and a teleport place. The first pass within 2 km fires a beacon flare and a name card. Destroy one and its pin becomes a smoking ruin with a strike-through for the next 10 minutes: the map is a diary of your destruction. Controls: PC Tab, gamepad GOD, phone ☰ GOD → Teleport → Landmarks (nearest 20), or tap a map pin → "Take me there in a jet".
- **Video-maker commands:** `landmarks [n]`, `landmark go <key|name> [agl N] [jet|car]`, `landmark random [km]` (a dive at one within 50 km). Scene: `day; weather clear; landmark go mast agl 120; fly jumbo target landmark nearest in 12`.

### Terrain at real scale `W06`
Peaks to 6 km with glaciers, canyons 1 km deep and 300-800 m wide, terraced mesas, stone arches 200-600 m across, overhangs and cave mouths you can drive into. It is all solid close up. Steep slopes hold boulder fields: a blast or crash within 80 m releases 10-30 boulders (2-9 m) down the fall line. Arches lose their keystone after 30,000 HP and collapse in 3 pieces. **Scars that stay:** bombs, meteors and felled giants cut real craters and trenches into the ground (a nuke leaves a 300 m bowl with a glassy floor), up to 96, until Restore destruction. Controls: none; Teleport → Places → Summit, Deepest canyon, Great Arch.
- **Video-maker commands:** `relief`, `crater [r] [depth]`, `rockfall`, `arch go`. Scene: `day; arch go; fly viper agl 40 speed 220`.

### Biome skies & perpetual night `W07`
Biomes can take over the sky. Cross the neon realm's border and in about two seconds the day is gone: ink-violet sky, square stars, a striped retro sun on the horizon, a ringed magenta planet in the north, every window and neon edge lit, while the clock still reads noon. Fly out and a smooth dusk returns the true time. The storm realm is slate black with constant lightning and anvil-cloud silhouettes, volcanic lands a red sun over an orange ash deck, the tundra aurora curtains. Skies blend across borders and turn before you arrive when you fly high. Controls: automatic. PC Tab, gamepad GOD, phone ☰ GOD → Time & Weather → Sky: Auto (biome), World only, or force Neon, Storm, Volcanic, Aurora.
- **Video-maker commands:** `biomesky status`, `biomesky force neon|storm|volcanic|aurora|auto|off`, `biomesky push <preset> <weight> [fadeS]`, `biomesky release <preset>`.

### Time & weather control `G10`
A Time & Weather page with a big sun/moon dial: drag it and the sky sweeps through dawn, noon, golden hour and night over whatever you are looking at. Lock time, speed it up (x1 to x120, a day in 12 s), and pick any weather: clear, rain, storm, **blizzard**, **sandstorm**, **thick fog**, **hail**. Moods: **aurora**, **blood-red sky**, **eclipse** (a 6 s event with the moon's shadow racing across the land at 2 km/s, streetlights flickering on, stars, a corona and a "diamond ring" flash). Hail cracks car glass (stage 1 after 20 s, 2 after 60 s), shatters shop windows and sends crowds running. Changes blend in 3 s and work anywhere; "Auto" hands control back. Controls: PC Tab → Time & Weather (drag dial, tiles); gamepad GOD → Time & Weather, left stick turns the dial; phone ☰ GOD → Time & Weather, drag with one finger.
- **Video-maker commands:** `time HH:MM`, `day`, `night`, `time lock|unlock`, `timespeed <x>`, `weather blizzard|sandstorm|thickfog|hail|auto`, `mood blood|aurora|eclipse|neon|storm|volcanic|none`. Scene: `fly viper agl 300; time 14:00; time lock; wait 2; timespeed 120; wait 4; timespeed 1`.

### Seas, lakes & rivers `O01`
Water anywhere, at any height. The sea look (Gerstner waves, glitter, turquoise shallows, foam) follows you and moves up to a lake's level near a lake. Rivers are glossy teal strips with racing ripples, white rapids streaks and bank foam. Hit water fast and flat and the car **skips twice**, floats nose-up for 4 s, sinks for 8 s trailing bubbles, then resets. In shallow water, 150 km/h throws a spray wall about 15 m high. A **dam-burst** (blast radius 40 m or more on a river) throws a 60 m water column that falls back as rain, and a 1.5 m surge rolls downstream for 10 s, sweeping cars and props. Seas carry shipping lanes, harbours with deep quays and anchorages for carriers. Controls: none; Teleport → Seas & lakes.
- **Video-maker commands:** `water [km]`, `shore sea|lake|river [speed N]`, `fly <type> agl N over lake|river`, `surge [radius]` (alias `damburst`), `lanes [km]`. Scene: `day; shore lake speed 45; turbo on; wait 6`.

### Islands everywhere `O02`
No sea point is more than about 6 km from an island. Five types: **archipelago** (5-14 palm-covered islets), **volcanic** (cone 300-900 m with a smoking crater), **sandbar** (1.5-4 km long, 1.5 m high, drivable: belly-landing heaven), **cliff** (plateau 60-140 m with a lighthouse sweeping its beam at night) and **resort** (3-6 pastel hotel towers, a marina and a 1,400 m runway). Hit the lighthouse and it topples into the sea with its beam still turning, then a 40 m splash. Ships never run aground on lanes, but sandbars are deliberate shoals. Every island has a name ("Gull Key", "Saltreef") and is a teleport place. Controls: PC Tab, gamepad GOD, phone ☰ GOD → Teleport → Islands.
- **Video-maker commands:** `islands`, `teleport island-<key>`, `land sandbar`. Scene: `fly airliner; land sandbar; wait 3; gear; wait 12`.

### Sky spectacle `F16`
Green aurora curtains with magenta hems on tundra nights, reflected in lakes; meteor-shower nights (30 or 90 streaks a minute) with bright bolides that break up and leave glowing trains; a **solar eclipse** over 90 s with corona, prominences and the diamond ring, plus a copper lunar eclipse; double rainbows after rain that become a full circle with your plane's shadow in a glory above 400 m; god rays through low-sun clouds; and sometimes a comet. Controls: automatic. PC Tab → Time & Weather → Sky spectacle (Aurora, Meteor shower, Eclipse, Rainbow, God rays, Comet); gamepad GOD and phone ☰ GOD use the same page.
- **Video-maker commands:** `aurora on|storm|off|auto`, `meteors on|intense|off`, `eclipse solar|lunar [seconds 30..300]`, `rainbow force|auto|off`, `godrays on|off|auto`, `comet on|off`, `spectacle status`.

### Fly through clouds `F17`
Clouds are a place. Approach a cumulus at 400 km/h and wisps stream past the canopy, the light goes soft and brighter toward the top, droplets bead on the screen and the plane bumps in the turbulence (vertical gusts of 3-6 m/s). Burst out the other side trailing torn vapour and a tunnel that heals over 60 s. Under overcast, a sea of clouds spreads above about 1.3 km: skim it and your belly cuts a wake. Storm cells are 5 km towers lit from inside by lightning with gusts of 8-15 m/s and occasional severe drops. Explosions of 20 m radius or more punch holes; a nuke punches a 2 km ring through the whole deck. Controls: just fly. Tab → Time & Weather → Clouds (Deck auto/on/off, Spawn storm cell here); gamepad GOD and phone ☰ GOD likewise.
- **Video-maker commands:** `clouds deck on|off|auto`, `clouds cell here|<x> <z>`, `clouds hole here <radius>`, `clouds status`.

### Bioluminescent seas `F18`
At night about a third of the seas in rings 1-3 come alive, and every lake in the neon realm glows in its district colour. Waves light electric blue along their crests, wakes glow behind a plane skimming the surface (a stamp every 4 m, kilometres long), a ditched jumbo throws a ring of light across the bay, and rain makes the sea sparkle. Glowing fish schools (150-250 dots) flee from you. Every 4-8 minutes a 60 m outlined **leviathan** glides under the surface for 40 s. Controls: automatic at night. Tab → World → Bioluminescence: auto / always / off, colour (cyan, neon district, custom); gamepad and phone likewise.
- **Video-maker commands:** `biolum on|off|auto`, `biolum color <#hex|neon>`, `biolum leviathan`, `biolum status`.

## Scenarios: the world

**1. Across the Halcyon**
1. Tab → Time & Weather: pick noon and clear.
2. Type `fly jumbo at 0 2000 agl 300 speed 230 heading s`.
3. Watch open water for about a minute, then the far cliffs climb out of the haze at roughly 16 km.
4. Clear the cliff line with 40 m to spare (or don't). A title card announces "ENTERING RING 1 · DRAMATIC".
You never see an out-of-map warning.

**2. Four rings in one flight**
1. `day; weather clear; biome go farmland agl 600`.
2. `fly viper speed 320 heading 40`.
3. Farmland rolls into swamp, then violet forest, each border visible on the horizon before you reach it.
4. At the 120 km border, line up on the fractured spires and plough through the dominoes.

**3. Reality wave over the city**
1. Start in Coastline and open Tab → World → Turn the world into…
2. Pick Crystal fields (or type `biome force crystals wave`).
3. A flash and a breath of slow-mo where you stand, then a shimmering front races out at 2 km/s.
4. Within seconds the city's hills regrow as cyan and magenta crystals while every old tree pops.
Pick "Normal" to send a wave back the other way.

**4. Fly a jet into a titan tree city**
1. `day; biome go titans agl 900`.
2. `fly jumbo target landmark nearest in 12`, aiming at the trunk crowned with a city.
3. For minutes the tree grows on the windscreen.
4. Impact: walkways, airstrips and towers burst in the canopy.
5. Next time, bomb the base (`giant fell nearest e`) and watch it fall for 30 s, taking neighbours with it.

**5. Neon night at noon**
1. Tab → Time & Weather: set 12:00.
2. `teleport ring.4`, then `biome go neon agl 300`, flying toward the realm.
3. At the border the day collapses in two seconds into ink-violet sky, square stars, a striped retro sun and a ringed magenta planet.
4. `biomesky status` shows the neon sky at weight near 1 while the clock still says noon.
Fly back out and dusk returns the true time.

**6. Crane dominoes**
1. `day; weather clear; teleport harbour`.
2. `fly jumbo agl 40 speed 120 target harbour in 10`.
3. The jumbo hits crane 1, which topples onto crane 2 and breaks into four 35 t pieces. Crane 3 follows.
4. Containers splash into the harbour. Type `cranes reset` to put it all back.

**7. Ferry ramp launch**
1. `teleport ferry` and check the linkspan is tilted up (the berth is empty).
2. Turbo down the pier as a ferry pulls out.
3. Launch off the ramp and land on its car deck, or in the sea.
4. In the sea: skip, float 4 s, sink with bubbles.
You can also ram the ferry and watch it list, burn and go down by the stern.

**8. Mirror joust**
1. `time 18:45; weather clear; biome go saltflats`, then `strip go`.
2. Turbo on and floor it down the ten-lane Speed Strip.
3. `joust tanker`: a fuel tanker appears 4 km ahead at 140 km/h, 460 km/h closing.
4. The fireball and its reflection bloom on the mirror ground.

**9. Cap hopping in the mushroom forest**
1. `day; biome go mushrooms` and `capgarden`.
2. Turbo on and gas it off the ramp.
3. The 200 m cap launches the car 80 m up. Land on the next cap, and the next.
4. Later: `elder go` and `giant fell nearest e`. The 250 m cap slams flat in a glowing spore burst.

**10. Dive into the volcano**
1. `time 21:00; volcano go air`.
2. `fly jumbo agl 900 speed 200 target crater in 12`.
3. Rim, heat shimmer, lava lake rushing up, impact fountain, then the volcano answers with an eruption.
4. `volcano blow` instead: the summit splits into 8 slabs that slide down the flanks.

**11. Dam-burst river**
1. `river` to find the nearest one, then `fly viper agl 6 over river`.
2. Skim the water in a rooster tail of spray.
3. `surge 80`: a 60 m column rises, falls as rain on the banks and a 1.5 m surge rolls downstream for 10 s.
4. Cars and props on the banks are swept away.

**12. Aurora storm over the frozen sea**
1. `time 23:00; biome go arctic car`.
2. `icequake 40`: a crack races out at 300 m/s, ridges heave up and trucks on the ice road slide into black water.
3. `aurora storm`: green curtains fill 70 % of the sky and the snow glows.
4. Try `thinice` for a jumbo that sinks tail first through the ice.

**13. Light painting in the violet forest**
1. `time 23:00; weather clear; biome go violet agl 40`.
2. `fly jumbo agl 18 speed 90; wait 8; dive`.
3. The crash path hangs as a ribbon of glowing pollen for 30 s.
4. `cam orbit` around it.

## Known quirks (world)
- The ferry's `ferry go` is a very gentle start: the ferry moves only about 3 m in its first 10 s, which makes the ramp launch easy.
- The ferry terminal sits just west of the Fishing Pier, so "turbo down the promenade" ends exactly at its ramp.
- The nearest river is about 8.7 km from the start: close enough to reach, far enough to need a plan.
- Rivers dry out 1.5-3.5 km before the city coast so the beach stays exactly as it was.
- Haze can swallow the Halcyon Sea's far cliffs beyond 15 km on thick days.
- The noise seas start about 13 km out, so the city's immediate surroundings stay dry.
- Zoomed all the way out on the map (5,000 km), highway corridors are hidden: the roads vanish before the biomes do.

## Wonders & disasters

Everything below is reachable from the god menu (PC: Tab, then the Chaos, Spawn or Teleport tab; gamepad: GOD; phone: the menu button, then GOD) and from the video-maker command line. The weirdness rings start at 40, 120, 300 and 700 km from the centre city: the strange biomes live in the two outer rings.

### Lightning strikes `F05`
Bolts hunt around you in any weather. The air crackles, a branching bolt slams down 40 to 400 m away (300 to 2,500 m when you fly) and the whole scene flashes blue-white. A crowd at a bus stop lights up as glowing X-ray skeletons for a quarter of a second, then the people fly outward. A struck car sprays sparks, loses its lights, wails its alarm and rolls to a smoking stop; a tree splits and burns. Thunder arrives delayed by distance: a crack up close, a long roll far off. Default rate is 8 strikes a minute (slider 2 to 30, phones capped at 10). One strike in 30 spawns a crackling ball lightning orb that rolls at 8 m/s for 6 s, zapping people and jumping onto cars before it detonates. At 15 strikes a minute and up, a hit on a tower can chain up to 3 hops. The tallest tower near you becomes a glowing lightning rod and takes three times the strikes. A hero absorbs a bolt as a full charge.
- **PC:** Tab, Chaos: "Lightning around me", "Strikes per minute", "Ball lightning", "Lightning burst (5 bolts)". Tab, Spawn, Lightning bolt strikes the crosshair; U repeats.
- **Gamepad:** GOD, Chaos, Lightning; GOD, Spawn, Lightning bolt, FIRE strikes the crosshair.
- **Phone:** menu, GOD, Chaos (toggle) or Spawn, then tap the screen.
- **Video-maker commands:** `gca.run('lightning around on rate 12')`, `gca.run('lightning strike crowd')`, `gca.run('lightning strike car')`, `gca.run('lightning strike tree')`, `gca.run('lightning ball ahead 30')`, `gca.run('lightning burst 5')`.

### Lightning vs planes `E03`
In storms, and constantly in the Storm Realm, huge branching bolts go for planes. A blue St. Elmo's glow crawls over the wingtips, nose and fin for 1.2 to 1.8 s with a rising hum (dive out of the way and the bolt retargets the ground). Then the hit: a wingtip blackens and sparks, the cockpit shows LIGHTNING STRIKE, and each strike charges one part. At 0.75 charge the part fails: an engine bursts into flame (a second hit fans it, a third tears it off), a wingtip or half wing snaps off, the stabiliser rips away, the fin takes the tail, the nose blacks out the instruments for 4 s. One bolt in 30 (1 in 8 in the realm) is a violet superbolt, 2.5 times wider and hitting two parts; enough total charge explodes the fuel tank. Up to 6 bolts live at once; each flashes the sky white, lights the clouds from inside and shakes the camera. The same table applies to airliners in the sky.
- **PC:** fly into a storm (Tab, Time & Weather, Storm); Tab, Chaos, "Lightning magnet" makes you the target; "Storm lightning rate" slider; Spawn, Lightning bolt at the crosshair.
- **Gamepad:** GOD, Chaos, Lightning magnet.
- **Phone:** menu, GOD, Chaos, Lightning magnet.
- **Video-maker commands:** `gca.run('lightning magnet on')`, `gca.run('lightning strike plane super')`, `gca.run('lightning rate 3')`, `gca.run('lightning status')`.

### Meteorites `F04`
Call a rock from space onto anything. A point of light grows into a burning boulder wrapped in a white-hot plasma sheath, dragging a glowing trail and a long smoke ribbon. A sonic boom rolls over as it passes, the ground flickers orange, then flash, fireball, shockwave ring, a crater you can drive into and burning ejecta falling back for 20 s. Sizes: small (2 m rock, medium blast, 12 m crater), big (8 m, huge blast, 45 m crater), giant (25 m, 120 m crater), extinction (90 m, nuke-tier blast, 600 m crater, orange sky for its last 6 s, 40 s of ejecta rain). Big and giant rocks break up in an airburst 30 % of the time. A near miss within 30 m launches your car; a rock can clip an airliner on the way down, and a meteor on the ocean kicks up a steam column. "Meteor hunting me" leads your car and re-aims until 2 s out: outrun it.
- **PC:** Tab, Spawn, Meteors, then size, placed at the crosshair (or a map point); U repeats. Tab, Chaos: "Meteor shower" toggle, count and radius sliders, "Extinction event (3 km ahead)", "Meteor hunting me", "Clear the sky".
- **Gamepad:** GOD, Spawn, Meteors, FIRE confirms the crosshair point.
- **Phone:** menu, GOD, Spawn, Meteors, then tap the screen or a map point.
- **Video-maker commands:** `gca.run('meteor giant at concert from w in 9')`, `gca.run('meteor big on nearest plane')`, `gca.run('meteors shower count 20 for 20')`, `gca.run('meteors cancel')`.

### Chaos director `F06`
A slider from Calm to Apocalypse that makes the world attack itself near you, always in view. Calm: nothing. Lively (0.6 events a minute): lightning, a falling plane, a gas main. Wild (1.5): tanker crash, tornado, sinkhole, meteor. Mayhem (4): showers, quakes, raining cars, highway pileups. Apocalypse (10 a minute, up to 8 at once, red sky, embers and ash, an emergency alert): everything. Events land 150 to 900 m away (300 to 2,500 m when you fly), mostly inside your forward view. A news ticker names each one ("BREAKING: ..."). Combos fire when two overlap: a meteor into a traffic jam sets off a tanker, lightning into a falling plane. A falling plane arcs in from the sky, loses engines one by one and crashes in a fireball with a crater and exploding tanks; the gas main walks blasts down a street and pops manhole covers. Each event also has a "Trigger now" button.
- **PC:** Tab, Chaos: "Chaos level" slider, "News ticker", "Everything at once", "Stop the chaos (calm + clear)", one button per event. The level persists.
- **Gamepad:** GOD, Chaos, left stick for the slider, FIRE triggers the focused event.
- **Phone:** menu, GOD, Chaos; the ticker sits under the top bar.
- **Video-maker commands:** `gca.run('chaos wild')`, `gca.run('chaos event gasmain ahead 200')`, `gca.run('chaos event skyfall jumbo')`, `gca.run('chaos all')`, `gca.run('chaos list')`, `gca.run('chaos ticker off')`.

### Tornadoes `F07`
A dark funnel drops out of the clouds, the light turns green-grey and the roar sounds like a freight train. It wanders at 8 to 16 m/s tearing off roofs and snapping trees, sucking cars, cows, people and debris into an orbiting ring, then flinging them tangentially to land 0.5 to 2 km away. Sizes: small (25 m base, 600 m tall, 45 m/s wind), big (60 m, 900 m, 80 m/s) and monster (140 m, 1,400 m, 120 m/s, lifts to 600 m). Drive in and your car spirals past 100 m with a cow beside you (the cow moos with a Doppler shift); fly a jumbo through and it tumbles with a 30 % a second chance of breakup. Cross an active fire and it becomes an orange firenado leaving a burning trail; over a lake it turns white as a waterspout. At the end it ropes out over 5 s and releases everything.
- **PC:** Tab, Chaos, Tornado, size (small / big / monster), spawns 400 m ahead or at the crosshair; U repeats. Options "chase me", "wander", "End".
- **Gamepad:** GOD, Chaos, Tornado, FIRE places it.
- **Phone:** menu, GOD, Chaos, Tornado, size, tap the screen.
- **Video-maker commands:** `gca.run('tornado big ahead 400 chase')`, `gca.run('tornado monster at city')`, `gca.run('tornado fire')`, `gca.run('tornado steer airport')`, `gca.run('tornado off')`.

### Earthquakes & sinkholes `F13`
The ground attacks. An earthquake (magnitude 4 to 9, lasting 8 s plus 3 s per magnitude above 4) starts with a 2 s tremor, then the strong shaking: the camera vibrates, parked cars bounce and slide, props topple, ragdolls stumble, weak buildings drop in clouds of dust while tall ones sway. From magnitude 7 a fault crack 0.6 to 2.5 km long races through at 300 m/s, splitting roads, igniting gas mains and spouting water geysers; magnitude 8 sinks cars in sand and parks. Magnitude 7 and up brings aftershocks, and 30 % of quakes end with a sinkhole nearby. A sinkhole (12, 30 or 70 m radius) cracks in a ring, sags for 3 s, then drops into a black pit that swallows cars, props, people and rim buildings, and a giant one always picks a moment when a bus is crossing. Traffic brakes hard and piles up.
- **PC:** Tab, Chaos, Earthquake (magnitude slider 4 to 9, here or crosshair) or Sinkhole (small / big / giant at the crosshair); U repeats.
- **Gamepad:** GOD, Chaos, Earthquake / Sinkhole, FIRE confirms.
- **Phone:** menu, GOD, Chaos, then tap the screen for the sinkhole spot.
- **Video-maker commands:** `gca.run('quake 8 here')`, `gca.run('sinkhole big ahead 120')`, `gca.run('sinkhole giant under car')`.

### Volcano eruption `E01`
The black cone on the horizon starts to breathe: 12 to 25 s of unrest with a trembling camera, steam jets, rockfall and a doubled crater glow, plus a toast that the volcano is waking up. Then the top blows: a white flash, a shock ring, a lava fountain 300 to 600 m high and an ash column punching to 6 to 14 km at 90 to 150 m/s, spreading into an umbrella with violet lightning crawling inside. Lava bombs (2 to 9 m, up to 150 in a paroxysm) arc out on burning trails and explode where they land. After 35 to 60 s pyroclastic flows pour down the gullies at up to 160 m/s, flattening forests and rolling cars. Scales: puff (20 s, 12 bombs), eruption (~150 s), paroxysm (~200 s): the whole summit blows apart into a caldera, and on a volcanic island a flank slides into the sea and sends a tsunami.
- **PC:** Tab, Chaos, Erupt (Puff / Eruption / Paroxysm); Spawn, "Wake volcano" at the crosshair volcano; U repeats. Nukes and crater dives also set it off.
- **Gamepad:** GOD, Chaos, Erupt.
- **Phone:** menu, GOD, Chaos, Erupt.
- **Video-maker commands:** `gca.run('erupt nearest paroxysm 4')`, `gca.run('eruption status')`, `gca.run('eruption stop')`, `gca.run('eruption restore all')`.

### Dive into the volcano `E02`
Line a jumbo up on the glowing crater and drop the nose. Past the rim the air turns orange and wobbles with heat shimmer, a thermal updraft kicks the plane up, the instruments flicker, the paint blisters black and an engine coughs into flame (ENGINE OVERHEAT). You hit the lava lake and a crown of molten rock 150 m high rises, droplets rain back, steam boils off, and the plane sinks glowing. Skim across instead and the updraft throws you 200 m up like an elevator. Three to six seconds after contact the mountain answers: a puff for a prop plane, an eruption for a jumbo, a paroxysm for a nuke or three dives in two minutes, and the volcano spits your burning wreck back into the sky among the lava bombs. A car driven into the lava gets a small burst and a puff. The cockpit view glows red at the edges and the windscreen crazes.
- **PC:** just fly into a crater (W/S pitch, A/D bank, Shift/Ctrl throttle); Tab, Teleport, Places, Crater rim.
- **Gamepad:** sticks as usual; GOD, Teleport, Places, Crater rim.
- **Phone:** flight controls as usual; menu, GOD, Teleport, Places, Crater rim.
- **Video-maker commands:** `gca.run('craterdive jumbo nearest 450')`, `gca.run('craterdive status')`.

### Tsunami `E04`
A meteor hits the sea and a ring of water runs outward, low and fast. Then the beach goes strange: the sea pulls back 200 m, boats lie on the sand, a white line grows on the horizon. Near shore the wave slows and stands up into a wall up to 40 m with a curling lip throwing spray, breaks over the promenade and rolls through the streets carrying cars, people, palm trees and a container ship, then drains back dragging everything seaward. Strength follows the blast: a bunker buster raises about 6 m, a nuke about 35 m, a giant meteor about 80 m, moonfall 300 to 400 m. Run-up reaches 2.8 times the shore height, up to 2.5 km inland. Any big blast in deep water starts one. Surf it: a boat or jet ski on the face is pushed at wave speed, and a car driven onto it is thrown inland like a toy.
- **PC:** Tab, Chaos, Tsunami (aim at a sea or pick a map point); Spawn, "Tsunami" at the crosshair; U repeats.
- **Gamepad:** GOD, Chaos, Tsunami.
- **Phone:** menu, GOD, Chaos, Tsunami, tap a sea on the map.
- **Video-maker commands:** `gca.run('tsunami nearest-sea big')`, `gca.run('tsunami crosshair mega')`, `gca.run('tsunami status')`.

### Landslides & avalanches `E05`
Drop a bomb on a snowy mountain face. A beat of silence, then a dark crack shoots sideways 300 m across the snow and the whole slab lets go: blocks of snow tumble, a powder cloud boils up to 150 m and races down at 30 to 80 m/s, swallowing ski lifts, snapping pines and burying the hairpin road. On rock slopes the same blast tears loose boulders the size of vans that bounce down the valley in a brown dust cloud. Triggers: any explosion of 8 m radius or more on a slope steeper than 28 degrees (24 on snow). A nuke on a summit releases the whole face: three to five slides along the ridge a couple of seconds apart. Deposits raise the ground 2 to 8 m, block roads, and bury a car until you throttle out. A light plane in the powder gets a whiteout and may flame out.
- **PC:** any explosion on a steep slope, or Tab, Chaos, Avalanche / Landslide at the crosshair; Spawn, "Slide"; U repeats.
- **Gamepad:** GOD, Chaos, Avalanche / Landslide.
- **Phone:** menu, GOD, Chaos (aims at the screen centre).
- **Video-maker commands:** `gca.run('slide crosshair snow face')`, `gca.run('slide here rock big')`, `gca.run('slide status')`.

### Glacier calving `E06`
A blue-white ice cliff 80 m tall stands over a black arctic sea. A rocket hits it, a crack like a gunshot echoes across the fjord, and a column of ice the size of an apartment block leans, then falls into the sea with a roar: a white splash 150 m high, a wave, and a new iceberg rolling over and bobbing where it fell. Icebergs are real floating bodies you can land on and drive; tall ones capsize. Blast an ice shelf hard (30 m radius or more, a nuke, a big crash) and cracks race across it at 120 m/s glowing cyan, until it breaks into dozens of floes that drift apart and tilt, sliding cars and people into the water. One shelf in four hides a frozen surprise that floats up inside a block of clear ice: a crashed saucer, a colossal skeleton or a lost bomber. Ambient calving happens on its own in the arctic.
- **PC:** shoot, bomb or crash into ice; Tab, Chaos, "Calve glacier" / "Collapse ice shelf".
- **Gamepad:** GOD, Chaos, Calve / Collapse.
- **Phone:** menu, GOD, Chaos, Calve / Collapse.
- **Video-maker commands:** `gca.run('calve nearest')`, `gca.run('shelf collapse nearest')`, `gca.run('ice goto shelf air 200')`, `gca.run('ice status')`.

### Lava meets the sea `E07`
A river of lava creeps down a volcanic island, orange in the cracks with a black crust on top, setting the forest on fire. Where it reaches the sea the water explodes: white steam plumes boil 50 to 300 m up, black spatter and glowing bombs fly out of the surf, the water glows and bubbles. The delta grows about a metre a second into the sea as black sand land you can drive onto. Lava flows 2 to 12 m/s on slopes and crawls on flats; fresh lava ignites and sinks cars, burns buildings from the ground floor up and kills planes that touch it. A plane flying through a steam plume gets thrown by gusts of 8 to 20 m/s and a whiteout. Pour a source anywhere, even on a hill above the city: it crawls through the streets to the lake. A lavafall pours over a sea cliff, and a steam blast under a boat launches it 20 to 40 m.
- **PC:** Tab, Spawn, Lava flow, aimed at the crosshair; U places another. Eruptions feed flows automatically.
- **Gamepad:** GOD, Spawn, Lava flow.
- **Phone:** menu, GOD, Spawn, Lava flow (screen centre); the repeat chip places another.
- **Video-maker commands:** `gca.run('lava crosshair 2 120')`, `gca.run('lava stop all')`, `gca.run('lava status')`.

### Apocalypse button `E08`
One red button in the god menu, guarded by a 2 second hold. The world goes quiet, sirens wind up, the sky bleeds red and the sun becomes a black disk with a white corona. Act 1, tremors: a quake and the first meteors. Act 2, the sky falls: a 12-meteor shower, two tornadoes crossing the city, every plane in the sky hit and burning, the nearest volcanoes erupting, gas mains igniting. Act 3, fire: three nukes bloom on the horizon 4 to 6 s apart, a mega tsunami if a deep sea is near, towers collapse. Act 4, finale: moonfall, a sky crack with glowing white-violet shards, or quiet. Then ash, silence and fires on every horizon. The director camera cuts between events like a disaster film, with slow-mo on the nukes. Levels 1 to 3 scale it, and phones get a lighter version automatically. You can keep playing the whole time.
- **PC:** Tab, Chaos, APOCALYPSE, hold 2 s (Level 1 to 3, Finale: Moonfall / Sky crack / Quiet, here or a map point). O toggles the director cam, K slow-mo; Esc, god menu, "End apocalypse" stops it.
- **Gamepad:** GOD, Chaos, APOCALYPSE, hold FIRE 2 s; DIRECTOR toggles the director cam.
- **Phone:** menu, GOD, Chaos, APOCALYPSE, hold 2 s; the clapper chip toggles the director cam.
- **Video-maker commands:** `gca.run('apocalypse start 2 moonfall titles on')`, `gca.run('apocalypse status')`, `gca.run('apocalypse skip 3')`, `gca.run('apocalypse stop')`.

### Moonfall `E09`
Press MOONFALL and the moon cracks; a fragment breaks off and grows over a minute (default 75 s, 20 to 180) into a glowing-fissured rock 3 km wide (sizes 1, 3 or 8 km). The tides go wrong, wind gusts toward the impact, water rises, loose cars float an inch off the road and people flee. It enters the atmosphere in a plasma sheath trailing fire 30 km long, and the light swings: shadows turn toward the falling moon and the sky goes orange. Impact: a white-out, a fireball 4 km wide, a shock ring across 40 km of land, a curtain of ejecta 20 km high, a minute of rock rain, and a crater 6 km across with a molten centre under a dim orange sun. Inside the fireball your vehicle explodes and you respawn at the crater rim. At sea it raises a mega tsunami. Cancel before impact and it breaks into a harmless meteor shower.
- **PC:** Tab, Chaos, Moonfall: target (crosshair / map point / random), size 1 / 3 / 8 km, ETA 30 to 120 s. Esc, god menu, "Cancel moonfall".
- **Gamepad:** GOD, Chaos, Moonfall (crosshair target).
- **Phone:** menu, GOD, Chaos, Moonfall, tap the map or "where I look".
- **Video-maker commands:** `gca.run('moonfall crosshair 3 60')`, `gca.run('moonfall cancel')`, `gca.run('moonfall status')`.

### Megastructures `S01`
Wonders that are not cities, at a scale that makes a jumbo look like a fly: a 5 km stone arch with its apex 1.8 km up, 3 km pyramids on 4.2 km bases, a space-elevator tether (a 6 m ribbon rising from a base station into the clouds, pods crawling up it, one guaranteed 14 to 20 km from the city), 1.2 km robed Sentinel statues, ring walls 600 m high around 12 km of land, and monolith fields of black slabs 300 to 800 m tall. All are visible from afar and all come down in stages: put a missile into the arch keystone and the halves sag for 6 s, then fall for 25 s into dust walls kilometres wide. Snap the tether 3 km up and the top whips into the sky while the rest falls in coils across 10 km. Hit a Sentinel's head: its eyes glow, it turns toward you, cracks at the neck, and the 200 m head rolls downhill flattening a forest.
- **PC:** Tab, Teleport, Wonders (ground or 500 m / 3 km altitude).
- **Gamepad:** GOD, Teleport, Wonders.
- **Phone:** menu, GOD, Teleport, Wonders, or tap a wonder pin on the Map, "Take me there in a jet".
- **Video-maker commands:** `gca.run('wonders')`, `gca.run('wonders go arch 3000')`, `gca.run('wonders hit arch keystone')`, `gca.run('wonders try pyramid')`, `gca.run('wonders reset')`, `gca.run('fly jumbo target arch in 15')`.

### Easter-egg islands `O03`
Eight rare, handcrafted islands in the sea, all present in every world and teleportable from the first second. Duck Island: a 120 m yellow rubber duck that bobs, tips and rights itself; explosions launch it 50 m up. Skull Island: a 300 m rock skull whose eye sockets are caves you can fly through. Bowling Island: a 600 m lane, ten 50 m pins and a 30 m ball on a ramp (a truck on the ramp gets a STRIKE). Pyramid Island with a gold capstone. Domino Island: 300 dominoes 14 m tall in a spiral that topples for 40 s. Golden Dummy: a 220 m gold crash-test dummy saluting. Car Island: 2.4 km long, lighthouse headlights, lagoon wheels. The Crashed UFO is a dormant bomb: hit it and the lights strobe and hum for 3 s, then it detonates in a 600 m green shock ring that lifts every car and boat and leaves the saucer split and sinking. First sighting shows a toast ("Duck Island!").
- **PC:** Tab, Teleport, Easter eggs; the Codex lists all eight.
- **Gamepad:** GOD, Teleport, Easter eggs.
- **Phone:** menu, GOD, Teleport, Easter eggs; an egg pin on the Map.
- **Video-maker commands:** `gca.run('eggs')`, `gca.run('eggs reset')`, `gca.run('fly viper target skull in 10')`, `gca.run('teleport egg-bowling')`.

## Scenarios: disasters

**1. Torn apart by the storm**
1. Tab, Time & Weather, Storm; board a jumbo or airliner and climb to 1,500 m.
2. Tab, Chaos, switch "Lightning magnet" on (or `lightning magnet on`).
3. Watch the wingtips: a blue St. Elmo's glow crawls out and a hum rises. Hold your heading.
4. The first bolt blackens a wingtip; the next sets engine 2 on fire; the third rips the stabiliser; a violet superbolt splits the wing and the jumbo spirals into the dark, lit by flash after flash.

**2. The volcano answers**
1. Tab, Teleport, Places, Crater rim, then take an airliner up and line up on the crater from 5 km out (or `craterdive jumbo nearest 450`).
2. Pitch down; past the rim the air turns orange and wobbles and the engine overheat warning sounds.
3. Hit the lava lake: a 150 m crown of molten rock, the plane sinks glowing.
4. Three to six seconds later the eruption starts and the volcano spits your burning wreck back out among the lava bombs.

**3. Meteor shower on the city**
1. Stand on the downtown plaza on foot or in a car, then Tab, Chaos, "Meteor shower" on.
2. Raise "Meteors per 30 s", set the radius, and turn the director cam on (O).
3. Rocks streak overhead with sonic booms, impacts flash and craters appear; a giant one fills the sky.
4. For a bigger moment pick Tab, Spawn, Meteors, giant at the crosshair, then press U to drop another.

**4. The apocalypse button**
1. Tab, Chaos, APOCALYPSE; choose Level 2, Finale: Moonfall.
2. Hold the button for 2 s and let go. The world goes quiet, sirens wind up, the sky bleeds red.
3. Drive a car through the ending with the director cam on: quakes, a meteor shower, two tornadoes, planes falling, then three nukes in the mirror.
4. At the finale the moon cracks and a piece falls on the world. Esc, "End apocalypse" if you have had enough.

**5. Drive into a tornado**
1. Take a pickup onto the farmland road and set the weather to storm.
2. Tab, Chaos, Tornado, big, with "chase me" on (or `tornado big ahead 400 chase`).
3. Floor it into the funnel.
4. Your car spirals up past 100 m beside a cow that moos with a Doppler shift, then is flung over the fields and lands hundreds of metres away.

**6. Sinkhole on the highway**
1. Get on the highway at speed with turbo (Shift).
2. Tab, Chaos, Sinkhole, big, at the crosshair 120 m ahead (or `sinkhole big ahead 120`).
3. The asphalt cracks in a ring and sags: brake, drift around the rim, or jump the tilted slab.
4. Miss and the pit swallows the car into a black hole.

**7. A wall of water for the beach**
1. Teleport to the Lake City promenade on foot.
2. Tab, Chaos, Tsunami, big, aimed at the sea (or `tsunami nearest-sea big`).
3. The sea retreats 200 m and boats lie on the sand; a white line grows on the horizon.
4. A 40 m wall breaks over the promenade, carries cars and a container ship down the streets, then drains back.

**8. Break the moon**
1. Stand in the Lake City, Tab, Chaos, Moonfall, size 3 km, ETA 60 s, target "where I look".
2. The moon cracks; the fragment grows, the wind rises toward it and shadows swing toward the falling light.
3. In the last seconds a plasma sheath trails 30 km of fire.
4. White-out, then a 4 km fireball, a shock ring and ejecta. You respawn at the crater rim and look down into the glow.

**9. Border snap into the neon night**
1. Set the time to noon and fly a Viper south at 300 km/h toward the Neon Realm.
2. Cross the border: within 2 s the sky snaps to night, the grid lights under you, the retro sun rises out of the haze.
3. Fly a jumbo into a 600 m neon pyramid.
4. The edges shatter into thousands of glowing sticks, and a magenta fireball and a bass drop ripple the grid.

**10. Arch collapse**
1. Tab, Teleport, Wonders, the arch at 3,000 m, then take a Hammerhead and line up on the keystone.
2. Fire a missile; the two halves sag for 6 s.
3. Pull away and look back: the halves fall for 25 s into dust walls kilometres wide.
4. For more, `wonders hit tether` and watch the ribbon whip into the sky and fall in coils.

**11. Fell a titan**
1. Tab, Teleport, Places, Canopy City; fly to the base of a titan with a jumbo or bomber.
2. Bomb the trunk base until it goes (or `giant fell nearest e`).
3. The crown sweeps 3 km of sky for 30 s and the city slides off its decks.
4. The trunk slams into the forest with a dust wall and the next titan in its path cracks.

**12. Pull the plug on the neon city**
1. Tab, Teleport, Neon metropolis, power plant, in a jet.
2. Dive through the hologram koi (screen glitch), then drop a bomb on the power plant.
3. A blackout wave rolls out and the whole skyline goes dark, lit only by fires.
4. The lights flicker back, and a 1 km needle tower falls across the expressway, light-trail traffic scattering.

## Known quirks (disasters)
- Roads can still run straight through a neon pyramid: drive through and the sticks fly.
- Chaos is random on purpose: for a repeatable scene, name the event with `chaos event <id>` instead of using the slider.
- The chaos clock pauses while the god menu is open, so the end of the world waits politely while you fiddle with sliders.
- Pressing R cancels pending chaos events but not ones already running, so the burning plane still lands on your respawn point.
- Meteors from 10 km out read as white pin-points until their trail catches up.
- A tree hit by lightning is split beside the crosshair, not under it, so it topples across your view.
- Arriving right next to the tether or a ring wall, the colliders appear a few at a time: the wall solidifies a moment after you do.

## Roads, cities & places

### Airports everywhere `S02`
Wherever you are, an airport is a short drive or flight away, and every one has airliners and all three fighter jets (Viper, Hammerhead, Wraith) parked and ready: walk up, press F, take off. Seven types exist: **hub** (two parallel 3,200 x 60 m runways, jumbos, airliners, a bizjet, helipads), **regional** (1,400 x 30 m), **desert air base** (2,800 x 45 m with 4 hangars), **mountain altiport** (900 m, +8 % slope, the runway ends at a cliff and you drop off it to gain speed, jets get a STOL assist), **island runway** (1,400-1,800 m, sea at both ends), **tree-branch airstrip** (1,200 x 40 m wooden deck up a titan tree) and **military base** (3,000 m, four extra jets). An airport of some type sits within 12 km of any point in the near rings. Runway lights glow at night, fuel trucks and baggage carts roam the apron, far airports show instanced plane silhouettes. Each hub has a fuel farm beside the terminal: crash on the apron and the chain walks down the line of parked airliners, each cooking off with its own fireball.
- **PC:** F near a parked plane boards it. Tab > Teleport > Airports (car park, or "on the runway"). The Map's airport pin offers "Take off here".
- **Gamepad:** INTERACT boards; GOD > Teleport > Airports.
- **Phone:** the board button near a plane; GOD > Teleport > Airports; Map pin > Take off here.
- **Video-maker commands:** `airports` (id, type, distance, bearing, jets ready); `fly viper|hammerhead|wraith|<airliner> at <airport-id|nearest> [runway]`.

### Big farms `S03`
Working farms across the farmland ring: a red gambrel barn (40 x 20 x 16 m), 2-4 grain silos (8 m wide, 28 m tall), a farmhouse, machine shed, a turning windmill, parked tractors and a combine you can enter with F, 40-120 round hay bales (350 kg each), up to 2 km of fence and animal pens (cows 8-20, pigs 6-12, sheep 10-30, chickens 12-24, horses 3-8). The barn comes apart plank by plank, silos (HP 600) explode with grain dust over a 30 m radius and light their neighbours, bales roll downhill and burn for 20 s, windmills topple. Fields burn: fire lines race at 1-4 m/s depending on crop (wheat burns best) and wind. At night a silo blast throws a column of burning grain 120 m up that rains glowing embers and ignites a ring of field.
- **PC:** no new keys. Tab > Teleport > Farms.
- **Gamepad:** GOD > Teleport > Farms.
- **Phone:** GOD > Teleport > Farms; tractor pin on the Map.
- **Video-maker commands:** `farms`, `farms reset [id]`; targets `target farm`, `target silo` (e.g. `fly airliner agl 30 target silo in 8`).

### Towns & villages `S05`
Every road leads somewhere: villages (8-20 buildings, a main street 200-350 m) and towns (30-80 buildings, 500-900 m plus cross streets and a square), a town every 5-8 km of road and villages every 2-4 km. Each has a gas station with a canopy and buried tank, a chrome diner with a neon sign, an L-shaped motel, a 30 m water tower with the town's name, a chapel with an 18 m bell tower, a fountain square with 12-30 people chatting, streetlights and lit windows at dusk. Seven styles follow the biome: pastel, alpine chalets, adobe, stilt houses over water, candy towns with frosting roofs, neon towns that glow all night, and voxel villages whose cube houses pop into cubes when hit. Shoot a water tower leg and it tips and sends a 300 m3 wave down the main street, sliding parked cars into shop windows. Glass fronts shatter; every building collapses floor by floor.
- **PC:** no new keys. Tab > Teleport > Towns.
- **Gamepad:** GOD > Teleport > Towns.
- **Phone:** GOD > Teleport > Towns; town names on the Map.
- **Video-maker commands:** `towns` (id, name, style, size, distance), `towns reset [id]`; targets `target <town name>`, `target water tower`, `target gas station`.

### Stadiums & arenas `S06`
Three arenas near cities and towns. The **stadium** is a 240 x 190 m bowl with four stands, 12,000 fans doing the wave, four 60 m floodlight towers, a 30 x 10 m scoreboard on four cables and a live match (22 players chase a ball, goals make the crowd cheer). The **racetrack** is a 2.2 km circuit with two hairpins, a 1 km straight, grandstands, a pit lane and 12 race cars lapping at 150-220 km/h. The **demolition-derby arena** is a round dirt bowl with 10 battered AI cars inside a 60 m ring of tyres and concrete; wrecks respawn from the gate after 20 s. Land a plane on the pitch and players scatter, the stand you clip folds, fans become ragdolls. Shoot a scoreboard cable and it swings, drops and explodes while the floodlights die one tower at a time.
- **PC:** drive into the derby arena to join (the AI cars hunt you too). Tab > Teleport > Arenas.
- **Gamepad:** same; GOD > Teleport > Arenas.
- **Phone:** same; GOD > Teleport > Arenas; stadium pins on the Map.
- **Video-maker commands:** `arenas` (state such as `match 2-1`, `race lap 7`), `arenas reset`; targets `target stadium`, `target scoreboard`, `target grandstand`.

### Chain-reaction sites `S07`
Places built to blow up beautifully: fuel depots with rows of white tanks, a refinery (columns, pipe racks, flare stack), gas stations at every highway rest stop and town, a fireworks factory and a power plant with cooling towers and a sparking transformer yard. A shared chain engine treats each site as a graph: a tank (HP 800, fuse 2-6 s, blast 35 m, ignites neighbours within 60 m) catches, burns, explodes and lights the next. A refinery of about 40 nodes unzips over roughly 30 s, with burning fuel pools and a smoke column visible from 10 km; at most 3 big blasts per second, and the first of a chain dips into 0.35x slow-mo for 1.2 s. The fireworks factory sends up 600 rockets over 30 s (peonies, willows, crackles 100-250 m high) before a final white flash. Burnt sites stay charred while loaded.
- **PC:** no new keys (shoot, crash, bomb). Tab > Teleport > Chain sites.
- **Gamepad:** GOD > Teleport > Chain sites.
- **Phone:** GOD > Teleport > Chain sites; blast pins on the Map.
- **Video-maker commands:** `chains`, `chain ignite <id|nearest> [node]`, `chains reset`, `watch chain` (orbit at 600 m); targets `target refinery`, `target fireworks`, `target gas station`.

### Bridges & dams `S08`
Every highway bridge and viaduct is built from deck spans (HP 3,000) on piers (HP 2,000, a span every 30-60 m) that snap: a broken pier drops its span with the cars on it, neighbours sag 6 degrees and fall with probability 0.6, and the road graph closes so navigation reroutes. Long **suspension bridges** (two 200 m towers, sweeping cables, a 1.2-3 km deck, one 20 km mega-bridge per giant sea) have decks at least 55 m over shipping lanes; break one and spans fall in order from the break, 0.3 s apart, cut cables whipping. Huge concrete **arch dams** (300-900 m wide, 120-250 m tall, 24 blocks of HP 6,000) breach when two adjacent blocks fall: the lake drains over 60-90 s and a 25 m foaming flood wave runs at 25 m/s down the valley, carrying cars, cows and parked planes, flattening a 60 m swathe of trees and swamping towns.
- **PC:** no new keys. Tab > Teleport > Bridges & dams.
- **Gamepad:** GOD > Teleport > Bridges & dams.
- **Phone:** GOD > Teleport > Bridges & dams; bridge and dam pins on the Map.
- **Video-maker commands:** `bridges`, `bridge break <id|nearest> [at s]`, `bridges reset`, `dams`, `dam break <id|nearest>`, `dams reset`, `watch flood`; targets `target bridge`, `target dam`.

### Military bases `S09`
Fenced compounds in open country: a 3 km runway, 4-6 hardened shelters each with a parked jet, 3 arched hangars whose six roof sections cave in, 6-10 parked tanks you can steal (F), 2 rotating radars (dish HP 500, falls off its tower), 3-4 air-defence turrets, 2 bunkers (HP 20,000, only big explosives crack them), 2-3 ammo dumps, fuel bladders, a helipad with a helicopter, a 5-7 km breakable fence and 6 toppling watchtowers. Turrets shoot at sky-traffic planes that cross within 6 km, which makes a show; flares (H in jets) beat their missiles. An ammo dump cooks off for 20 s: 4-8 tracer bursts per second, a mortar shell every 0.8 s landing up to 600 m away, and a final 90 m mushroom blast that flattens the watchtowers.
- **PC:** F enters a parked tank or jet; weapons as usual. Tab > Teleport > Bases.
- **Gamepad:** INTERACT enters; GOD > Teleport > Bases.
- **Phone:** the interact button near a vehicle; GOD > Teleport > Bases; star pins on the Map.
- **Video-maker commands:** `bases`, `bases reset`, `tank at <base|nearest>`; targets `target ammo dump`, `target hangar`, `target radar`.

### Theme park `S10`
A park at the edge of a town: a roller coaster (1.2 km track, 60 m lift hill, vertical loop, helix, 3 airtime hills, a 6-car train of screaming riders, about 70 s per lap), a 70 m ferris wheel with 24 gondolas, a 90 m drop tower (rises 12 s, holds 3 s, falls 3.5 s), a carousel, food stalls and three giant inflatable mascots: Bloop the blue blob, Sunny the smiling sun and Pip the cloud-cat. Break a track segment (HP 400) or hit the train hard and each car derails as a physical body while riders ragdoll across the car park. Hit the ferris wheel hub and the 400 t wheel breaks free and rolls out of the park, through the town, gondolas flying. Cut a mascot's tether and it drifts away on the wind; shoot it and it deflates in a squealing, spinning 4 s flight onto the carousel, which spins faster and flings its horses.
- **PC:** F near the coaster station or wheel boards it (ride camera; F again jumps off). Tab > Teleport > Theme park.
- **Gamepad:** INTERACT boards and exits.
- **Phone:** the interact button; GOD > Teleport > Theme park; ferris-wheel pin on the Map.
- **Video-maker commands:** `park`, `coaster derail [now|loop]`, `wheel free`, `mascot free <n>`, `park reset`, `ride coaster`, `watch wheel`; targets `target ferris wheel`, `target coaster`.

### Wind farms & power lines `S11`
Rows of white wind turbines (90 m hubs, 55 m blades) march along ridges, plains and shallow seas, 10-30 per farm at 300 m spacing, and steel pylons stride across valleys. Hit a turbine (breaks at 900 damage) and the tower topples while the three 6-tonne blades fly off as boomerangs with tip speeds near 45 m/s that damage whatever they touch. Drop a pylon (600) and after 0.5-1.0 s its cables drag the next one down with 75 % probability, up to 10 pylons each way, each snapped cable a blue-white arc flash with a whipping rope. Power lines feed the nearest town: drop the line and the town's windows and streetlights go dark street by street after a flicker, until a power reset.
- **PC:** no new keys. Tab > Teleport > Wind farms.
- **Gamepad:** GOD > Teleport > Wind farms.
- **Phone:** GOD > Teleport > Wind farms; lightning-bolt pins on the Map.
- **Video-maker commands:** `power` (turbines, pylons, towns powered), `power break <turbine|pylon> nearest`, `power reset`, `watch power`; targets `target wind farm`, `target pylon`.

### Rocket launch site `S12`
A desert launch complex: flame trench, 140 m service tower with swing arms, tank farm, 160 m stacking hall, viewing stands full of people and a 110 m three-stage "Aurora" rocket on the pad. Every 240 s it launches: venting from T-120, a HUD chip "LAUNCH IN 42 s" within 20 km from T-60, a steam cloud, then 12 s of vertical climb and a gravity turn with acceleration ramping 12 to 30 m/s2; stage 1 separates at T+70 s and crashes 15-25 km downrange; a new rocket rolls out on a crawler at T+150 s. Any contact or damage of 800 or more explodes it. On the pad that is the biggest non-nuke blast in the game: a 450 m fireball, a 1.5 km shock ring, the tower collapsing, the tank farm chaining, the second stage skidding 2 km as a burning torch and debris raining for 20 s over a 3 km circle. In flight it breaks into three burning tumbling stages.
- **PC:** no new keys. Tab > Teleport > Launch site ("viewing stand", "pad 2 km up").
- **Gamepad:** GOD > Teleport > Launch site.
- **Phone:** GOD > Teleport > Launch site; rocket pin with the countdown on the Map.
- **Video-maker commands:** `rocket` (name, next launch, state), `rocket launch now` (skips to T-10), `rocket boom`, `rocket reset`; `fly <type> target rocket [in s]` homes on the moving rocket.

### Endless road network `R01`
Roads in every direction, forever. Six-lane highways (3 lanes per direction, radius at least 400 m, grade at most 6 %) cover the whole world; between them a mesh of two-lane **country roads** (3.4 m lanes plus 1 m shoulders, radius at least 90 m, grade at most 10 %, guard posts, lay-bys every 3 km) winds through farmland, forest and canyon, and every city, town, airport, farm, wonder and launch site has its own **spur** (up to 3 km) to the network. Short sea crossings (up to 1.2 km) become bridges with decks at least 55 m over shipping lanes; straits where two seas come within 600 m always get a causeway and tall bridge; each giant sea gets one mega-bridge. Navigation A* works across all of it.
- **PC:** unchanged driving; N opens the map, Directions to any place.
- **Gamepad:** unchanged; MAP > directions.
- **Phone:** unchanged; MAP top-right > Directions.
- **Video-maker commands:** `roads` (class, name, distance, next place), `drive road [highway|country] [speed N]`, `route <place>`.

### Biome road styles `R02`
Roads look like the land they cross. Presets: **asphalt** (default), **ice** (translucent blue with orange snow poles, snow grip 0.5), **crystal** (glassy pink-and-cyan pavement and crystal-arch bridges glowing at night), **candy** (3 m red-and-white diagonal stripes, candy-cane barriers, lollipop lamps), **neon** (glossy black with cyan and magenta edge tubes and emissive light trails scrolling at 40 m/s so at turbo they race beside you, always full brightness in perpetual-night biomes), **bone** (ivory roads, rib barriers, bone-arch bridges), **chain** (plank decks on chain bridges that sway up to 0.5 m in the wind) and **timber** (spiral roads up titan trees). Styles blend over 200 m at biome borders. Chain bridges and crystal and bone arches are breakable spans: cut both chains and the deck drops; an explosion on a crystal arch cracks it with a glowing fracture line, then it bursts into glittering shards.
- **PC:** no new keys; drive as usual.
- **Gamepad:** no new buttons.
- **Phone:** no new buttons; the Codex TRY IT teleports to each style.
- **Video-maker commands:** `roadstyle` (style under the car plus the nearest three), `drive style <neon|candy|ice|crystal|bone|chain> [speed N]`.

### Dense traffic `R04`
City streets full of hatchbacks, taxis, vans and buses obeying lights; highways with three lanes of cars, semis, tankers and car carriers at 120 km/h; convoys of 3-8 trucks. Density per km per lane: Off 0, Light 4, Normal 9, Rush 18, Jam 60 (crawling 0-15 km/h); rush hour multiplies Normal by 1.8 at 07-09 h and 17-19 h. Caps: 160 cars on phones, 700 on desktop (780 sim slots), simulated within 800 m phone and 1.6 km desktop. Far cars are cheap instances; near cars are kinematic bodies; on contact they become real physical cars. Drivers use IDM car-following with reaction delays; fog, rain (grip 0.75) and snow (0.45) lengthen stopping distance, so a tanker stopped in fog at highway speed builds a pileup of 20, 50, 100 cars with a "PILEUP x N" slow-mo. Drivers brake, swerve, honk in a cascade and U-turn when blasts, tornadoes or monsters appear. A hit car carrier spills 6-8 cars; a tanker at 60 % damage leaks a fire trail.
- **PC:** automatic. Tab > World > Traffic density (Off / Light / Normal / Rush / Jam); Tab > Spawn > Traffic > "Jam here", "Convoy", "Pileup setup".
- **Gamepad:** GOD > World > Traffic; GOD > Spawn > Traffic.
- **Phone:** the same menus in GOD. No HUD button.
- **Video-maker commands:** `cars off|light|normal|rush|jam`, `cars stats`, `jam [here|highway|at <where>] [length 1500]`, `convoy <tankers|trucks|carriers> [n 6] [at highway]`, `pileup setup`.

### Stunt ramps everywhere `R05`
Kickers every 2-4 km of country road (lip 12-22 degrees, chevron signs 150 m before), **stunt parks** (1 per 8 km: 14 m vertical loop, 60 m half-pipe, corkscrew ramp that rolls the car 180 degrees, 6 m step-up, launch pad over a dirt pit, two kickers) and **aimed launch ramps** (30 degree lip, 20 m high, 80 m long) pointed at wonders, a titan-tree canopy, a canyon's far rim or a lake, with a sign such as "TITAN CANOPY 720 m". Aimed ramps are solved for 85 m/s with glide lift, with at least 600 m of straight approach. The loop gives a centripetal assist and never fails above 17 m/s. One in five aimed ramps is rigged: charges fire in sequence 0.15 s apart behind you, a 0.4x slow-mo dip for 0.8 s, and the ramp collapses into a crater. Pop-ups read "LOOP!" and "BULLSEYE".
- **PC:** drive as usual; Shift turbo; Q/E barrel rolls in the air.
- **Gamepad:** BOOST for turbo; bumpers for barrel rolls.
- **Phone:** TURBO button; the BARREL ROLL button appears in the air.
- **Video-maker commands:** `ramps`, `ramp <id|nearest|loop|aimed|rigged> [speed N]` (car placed 500 m before it with turbo full), `ramps reset`.

### Police & emergency `R06`
Cause chaos and the city answers, just for fun (nobody arrests you). Heat runs 0-5, decaying 1 every 25 s: heat 1 one cruiser; 2 three cruisers doing PIT side-rams; 3 roadblocks 300-600 m ahead every 45 s; 4 SWAT vans and a helicopter whose night spotlight sweeps you; 5 an armoured truck and barricades of parked buses. Cruisers are physical cars with full damage, roadblock barriers fly when smashed, and tailgating cruisers rear-end each other in domino chains. After a big crash, fire trucks and ambulances race in, park in a 25-40 m ring and firefighters spray water (18 m jet); 8 s of spraying puts out fires within 6 m. They are targets too (a destroyed fire truck loses its ladder as a long physical piece). A news helicopter circles big crashes at 400 m.
- **PC:** automatic when Police is on (Tab > World > Police: off / on / always max). Lose them by breaking line of sight for 20 s. Tab > Spawn > Traffic > Roadblock / Fire truck / Ambulance.
- **Gamepad:** same menus.
- **Phone:** same menus; the heat meter is a row of 5 siren dots under the top bar.
- **Video-maker commands:** `police on|off|max`, `wanted 0..5`, `roadblock [ahead N]`, `emergency [here|at <where>]`, `newschopper [here]`.

### Giant boulder run `Y03`
A 100 m boulder (radius 50 m, scalable 20-80 m) perched on a mountain top. Release it and it rolls: slowly at first, then faster (cap 70 m/s), bouncing over ridges, through forests, across highways and through towns until it splashes into a lake or rests in a valley. A dashed red preview of its downhill path shows on the map and in the world for 10 s. Big bounces (drop over 20 m) land with a shockwave ring that flips every car within 80 m; where it meets a town it bowls buildings in a line, counted on screen "STRIKE x7". You can ride on top of it, chase it in a car or park a tanker convoy across its path. Up to 3 boulders at once.
- **PC:** Tab > Spawn > Boulder (nearest peak or at the crosshair on a slope), then Tab > Chaos > Release boulder, or U to release the last spawned item.
- **Gamepad:** GOD > Spawn > Boulder; GOD > Chaos > Release.
- **Phone:** GOD > Spawn > Boulder; a temporary RELEASE chip appears for 20 s.
- **Video-maker commands:** `boulder [peak|ahead D] [radius R]`, `boulder release`, `boulder clear`, `boulder status`, `watch boulder`.

### Space jump `Y07`
Teleport 30 km straight up: black sky, a thin blue limb on a curved horizon, stars at noon and the whole world laid out below. Fall as a skydiver (about 90 s from 30 km to 3 km, peak near 540 m/s) or dive a jet at up to Mach 3 (1,000 m/s) with a plasma sheath glowing above 250 m/s, and a sonic boom as you cross Mach 1 below 15 km. A time warp of x4 runs until 3 km. Hit the ground faster than 400 m/s and it is an **orbital strike**: white flash, a fireball up to 180 m radius, a shock ring, a crater and a dust plume rising 2 km.
- **PC:** Tab > Teleport > "Space (30 km)"; Enter = time warp x4 while above 3 km.
- **Gamepad:** GOD > Teleport > Space; INTERACT = time warp.
- **Phone:** GOD > Teleport > Space; a WARP chip appears above 3 km.
- **Video-maker commands:** `space [jump | jet <viper|hammerhead|wraith> | over <place>]`, `warp on|off`.

### Hyperloop tube `Y09`
A glass tube 6 m wide on slender white pylons 30 m above the ground, running dead straight for 20-60 km between a city, town or wonder at each end, with stations every 15 km. Pods (24 m capsules, up to 280 m/s, 4 per direction, 90 s headway) flash past lit from within. Tube sections are 50 m of glass (HP 250); pylons HP 800. Break one and the next pod leaves the gap as an 18 t ballistic body that skips across fields. Breaking a section depressurises the tube: a shockwave of bursting glass races both ways at 300 m/s for 1-2 km, pods brake hard and slam together, stopping at the next station door. Riding a pod puts the camera in the glass nose.
- **PC:** F at a station boards the next pod; in the pod Space = emergency brake (15 m/s2), F = eject through the roof.
- **Gamepad:** INTERACT board/eject, DOWN brake.
- **Phone:** the interact button at a station; in the pod slot 1 BRAKE, slot 2 EJECT.
- **Video-maker commands:** `hyperloop`, `loop break <line|nearest> [ahead of pod N | at km K]`, `loop ride [nearest]`, `loop reset`, `watch pod N`.

## Vehicles on the ground

| Vehicle | What it is | Special ability / weapon |
|---|---|---|
| Lumo Pip (micro) | 2.5 m bubble microcar, 520 kg, 115 km/h | Rolls easily |
| Wren Dash (hatch) | compact, 185 km/h | Everyday car |
| Corvan Avenue (sedan) | 4.7 m, 200 km/h | Everyday car |
| Solano Arc (coupe) / Solano Breeze (cabrio) | 230 km/h coupe, open-top cabrio | Open top, wind in the dummy's hair |
| Kestrel GT (sports) | 275 km/h | Fast and light |
| Aurelia Vento (super) | extreme wedge, 340 km/h | Fastest petrol car |
| Elara Volt (hyper) | electric, 1,900 kg, 380 km/h | Electric whine |
| Ferro Stallion (muscle) | 250 km/h | Muscle |
| Dunmore Estate (wagon) | roof rack, 205 km/h | Family hauler |
| Tundra Ridge (suv) | 2,100 kg, 200 km/h | Heavy |
| Rook Hauler (pickup) | open bed, 180 km/h | Loose cargo |
| Pelican Cargo (van) / Nimbus Family (minivan) | box body / sliding doors | Cargo and family vans |
| Vesta Scoop (ice-cream van) | giant cone on the roof | Plays a jingle until blown up, then bursts into sprinkles and waffle cones |
| Zephyr Nomad (camper) | pop-up roof, awning | Slow house on wheels |
| Quill Kart | 1.9 m, 160 kg, 120 km/h, low camera | Open kart |
| Kestrel Rally | AWD, light pod, mud flaps, 210 km/h | Rally car |
| Corvan Taxi | glowing roof sign at night | City traffic |
| Corvan Interceptor (police) | light bar, siren, 240 km/h | V = siren and lights |
| Pelican Rescue (ambulance) | beacons, siren | V = siren |
| Ferro Blaze (fire truck) | 9.5 m, 14 t, 3 axles | Working water cannon (60 m arc, 40 s of water, refills in 20 s): knocks people over and puts out fires |
| Bramble Hook (tow truck) | boom and hook | G hooks the car behind you with a rope that snaps above 60 m/s |
| Aurelia Royale (limo) | 7.2 m stretch | Long and wobbly |
| Orca Metro (bus) | 12 m, 11 t | High centre of mass |
| Marlin Scholar (school bus) | stop arm, 20 crash-test dummies | Dummies fly out through the windows in a crash |
| Orca Twin (double-decker) | two decks | Tips over in fast turns |
| Rook Titan (monster) / Tundra Goliath (6x6) | 1.6 m wheels / three axles and snorkel | Climb over traffic |
| Ferro Hauler semi + trailers | 9 t tractor, 125 km/h, real hitch (G hitch/unhitch) | Haulwell Tanker (26 t fuel, explodes, fire river), Haulwell Stacker car carrier (spills 8 cars), Haulwell Timber (12 logs), Haulwell Box 40 container (8 t), Haulwell Flat and Dolly (road train of 3 trailers) |
| Rook Tipper (dump truck) / Ferro Churn (mixer) | rigid trucks 26 t / 24 t | V tips 60 degrees and slides out 60 rubble chunks / pours; drum detaches on roll-over |
| Ferro Bastion (battle tank) | 60 t, 70 km/h, turret 40 deg/s | Cannon: 900 m/s shell, reload 3 s, punches through up to 3 surfaces |
| Rook Grader (bulldozer) | 32 t, 5 m blade | Eats buildings and shoves cars |
| Rook Reach (excavator) | 36 t, 11 m arm | Bucket rips facades chunk by chunk |
| Bramble Furrow (tractor) | 7 t, rear plough | Ploughs furrows; flattens crops |
| Ferro Colossus (mining truck) | 220 t, 3.5 m wheels | Crushes cars and buses flat |
| Rook Behemoth (monster truck) | 80 t, 20 m, 5 m wheels | Landings above 12 m/s cause a small earthquake |
| Kestrel R9 sport bike / Lumo Zip scooter / Rook Scrambler dirt bike / Ferro Drifter cruiser / Tundra Mule quad | 190 / 110 / 120 / 300 / 300 kg, up to 265 km/h | Wheelies, stoppies, air flips; rider ragdolls off on impact; F bails at speed |
| Comet Sled | rocket sled, 45 kN thrust | 1,320 km/h, shatters windows at 1,235 km/h; brake chute |
| Ferro Thrust | jet car, 420 km/h | Jet blast throws cars and people 40 m |
| Bramble Swing | wrecking-ball truck, 4 t ball | Powered swing; G cuts the chain |
| Lumo Plow 30 | hatchback with a 30 m V-blade | Bulldozes a whole lane |
| Orbit Ball | giant hamster ball, 6 m radius, runs inside | Rolls over houses; hop and sprint |
| Couch Rocket | sofa with a mower engine, two couch potatoes | Launches its passengers; the TV flies off first |
| Rook Pendulum crawler crane / Skyhook T-60 tower crane | 45 t / 60 m mast | 6 t wrecking ball with pump swing and cable cut; tower hook lifts a car and drops it |
| Locomotives and trains | freight (12-30 wagons), passenger, 300 km/h express | Derail into concertinas; tank wagons explode |
| Hero cars | coupe, muscle, hatch, SUV (garage customised) | Full garage: rims, kit, stance, perf, weapon mounts |

**Weapon mounts (any vehicle):** roof missile pod or auto-tracking turret, hood twin guns, rear mine dropper, front ram plough or spike bar, armour plates. Presets: Interceptor, Wasteland, Artillery, Sentinel.

## Destruction

### Car garages & showrooms `S04`
Dealerships in the city and every town: a 36 x 22 m, two-storey hall with a front wall of 2 x 9 glass panes, 7 turning display platforms (6 deg/s) with a seeded mix of cars (supercar, limo or monster truck among them), a neon motors sign 12 m wide, a service door on the side and a paint booth at the back. Drive in slowly through the door (below 25 km/h) and the Showroom opens: every car in the game, colour and finish (gloss, metallic, matte), size x0.5-x4, weapon mounts, then drive out. Or come through the glass at 150 km/h: 6-10 panes burst, display cars spin off, the sign sparks and drops, and the turntables keep turning with whatever wreck is left. Drive through the paint booth at any speed for a random two-tone respray and confetti.
- **PC:** drive into the service door under 25 km/h, press F ("SHOWROOM"). Tab > Teleport > Sites lists showrooms.
- **Gamepad:** INTERACT at the door.
- **Phone:** the SHOWROOM context button at the door; teleport from GOD.
- **Video-maker commands:** `showroom list|go nearest|smash|open|pick <defId> [color #hex] [size 2]|drive|paint`.

### Railways & trains `R03`
Freight trains (loco 120 t plus 12-30 wagons: boxcars 40 t, tank wagons 80 t that explode, container flats, hoppers), passenger trains (loco plus 6 coaches) and a 300 km/h express. The loco is drivable. Anything under 20 t is launched off a crossing; a 20 t or heavier obstacle (a parked tanker, rubble) at over 8 m/s derails the train. Rail segments (50 m, HP 300) can be broken, and bridges collapsing drop the cars on them. Derailed cars become dynamic bodies linked by couplers that snap at 70 degrees or after 0.8-3 s: the front digs in, the rest zigzag into a concertina, containers scatter like dice and burst into crates, tank wagons go off one after another. Runaway mode cuts the brakes and sends the train downhill with the horn stuck on.
- **PC:** Tab > Become > Other > Locomotive. W/S throttle notch, Space emergency brake, H horn, V cut the brakes, C camera, F get off. Tab > Spawn > Trains.
- **Gamepad:** stick up/down throttle and brake, BRAKE emergency, HORN, SPECIAL2 runaway.
- **Phone:** stick up/down; `r4` HORN, `r5` RUNAWAY, `r6` E-BRAKE.
- **Video-maker commands:** `train spawn freight|passenger|express [cars N] [speed 110]`, `train ride`, `train speed 140`, `train block 500`, `train break 300`, `train derail`, `train runaway`.

### Vehicle generator `V01`
One parametric generator turns about 25 numbers into a whole vehicle: side profile with wheel arches, greenhouse, hood, doors, bumpers, lamps, wheels and extras (light bars, ladders, beds, box bodies). Every vehicle shares ONE material and renders as an instance (full detail under 60 m, a 150-300 triangle level to 220 m, class silhouettes to 1.2 km), so 300 different cars cost a handful of draw calls. Doors, hood and trunk are proud panels over a dark cavity, so a torn-off door shows a hole. Active physics cars are capped at 8 / 16 / 40 (low / medium / high); the rest freeze. Any vehicle scales x0.5-x4 (mass by s cubed, top speed by root s): a 19 m taxi on 1.4 m wheels weighs 85 t. Each car gets a seeded quirk: roof box, mismatched door, sun-faded paint, surfboard, stickers.
- **PC:** Tab > Spawn > Cars (def, colour, scale slider); Tab > Become > Cars to drive one; U spawns the last item at the crosshair.
- **Gamepad:** GOD > Spawn / Become.
- **Phone:** GOD > Spawn / Become. No new buttons.
- **Video-maker commands:** `fleet list`, `fleet spawn sedan x6 ahead 30 [scale 3] [color #ff7a6b]`, `fleet rain 20`, `fleet drive bus`, `fleet clear`, `fleet stats`.

### 25+ cars `V02`
Thirty-one original vehicles from the one generator (28 new ones plus starters), from the 2.5 m Lumo Pip to the 12 m Orca Metro, each with its own silhouette, colours, sound and handling, and several with jobs: sirens and light bars on the police car and ambulance, a fire truck with a working water cannon, a tow truck that really tows, a school bus with 20 crash-test dummies, an ice-cream van with a jingle. Hit points: micro 70, cars 120, vans 180, buses 400, fire truck 500. Buses and the double-decker have a high centre of mass and tip in fast turns. See the table in "Vehicles on the ground".
- **PC:** Tab > Become > Cars / Trucks; Tab > Spawn > Cars. V = siren and light bar; G = tow hook; J / left mouse = fire-truck cannon.
- **Gamepad:** SPECIAL2 siren, SPECIAL1 tow hook, FIRE water cannon.
- **Phone:** `r5` SIREN, `r4` HOOK (only in those vehicles); the cannon uses FIRE.
- **Video-maker commands:** `fleet spawn schoolbus ahead 30`, `become fleet.police`, `fleet siren on`, `fleet spray 4`, `fleet tow`, `fleet lineup` (the catalogue row).

### Trucks `V03`
Semi tractors (Ferro Hauler: 9 t, 3 axles, 125 km/h, air-brake hiss) pull real trailers on a real hitch. Trailer brakes apply at 70 % of the pedal, so hard braking in a bend jackknifes the rig; the trailer tears off above 110 degrees of hitch angle at speed, with 80 damage at the kingpin or when the tractor explodes. A tanker (26 t of fuel) dies in stages: a 20 m rupture, 0.4 s later a 45 m fireball, then a burning fuel river flows downhill for 40 s along the road, igniting every car it reaches. A car carrier spills its 8 cars upper deck first, 80 ms apart; the log trailer dumps 12 logs (900 kg each); a container (8 t) breaks free above 25 m/s and bursts above 35 m/s; the dump truck tips 60 degrees and slides out 60 rubble chunks; the mixer drum detaches on a roll-over. A road train of three trailers jackknifes into a 53 m scythe.
- **PC:** drive like a car. G hitch/unhitch (reverse onto a loose trailer); V truck function (tip, ramps, stakes, pour). Tab > Become > Trucks; Tab > Spawn > Trucks.
- **Gamepad:** SPECIAL1 hitch, SPECIAL2 function.
- **Phone:** `r4` HITCH, `r5` DUMP (only when they apply).
- **Video-maker commands:** `truck tanker|carrier|logs|container|mixer|dump|roadtrain`, `truck detach`, `truck dump`, `truck convoy 4 [tanker]`, `truck stats`.

### Heavy machines `V04`
Ferro Bastion battle tank (60 t, 70 km/h, turret 40 deg/s; its shell raycasts through buildings, 160 damage at entry, 120 at exit, continuing at 60 % speed through up to three surfaces), Rook Grader bulldozer (5 m blade, crushes lots every 0.2 s of contact), Rook Reach excavator (360 degree cab, 11 m arm, a full swing around 200 damage), Bramble Furrow tractor (rear plough cuts 4 m furrows), Ferro Colossus mining truck (220 t, 15 m long) and Rook Behemoth monster truck (80 t, 20 m, 5 m wheels). A wheel or track with over 8 t of load on a car applies 400 crush damage and flattens fleet cars to 35 % height; buses need the behemoth or the miner. Behemoth landings over 12 m/s vertical shake windows and set off car alarms. Hit points: tank 2,500, dozer 1,500, excavator 1,200, tractor 300, miner 4,000, behemoth 2,000; a dead tank throws its turret 20 m up.
- **PC:** Tab > Become > Machines. WASD skid-steer, mouse aims, J / left mouse fire or dig, I / right mouse zoom or curl, Space brake, Shift boost, V blade/plough.
- **Gamepad:** left stick drive, right stick aim, FIRE / ALT, SPECIAL1 blade, BOOST.
- **Phone:** drive stick left, drag to aim, FIRE and ALT right, `r4` BLADE / PLOUGH.
- **Video-maker commands:** `machine tank|dozer|excavator|tractor|miner|behemoth`, `machine aim tallest|X Z`, `machine fire [n]`, `machine dig 3`, `machine blade down|up`.

### Damage 2.0 `V05`
Cars die like in crash films. Damage points follow dp = speed change x 4 x root(mass in t) (a 30 m/s hit in a 1.3 t car is about 137 dp) and land in zones: front, rear, sides, roof, wheel corners. Bumpers hang at 40 and fall at 70; hoods pop at 60 and tear off at 110; doors swing at 50 and tear off at 100; a wheel comes off at 120 on hits over 18 m/s (the car drops onto the rim, grip on that side x0.3). Front zone above 150 dp smokes, above 250 dp catches fire and cooks off after 6 s unless hosed down. Bullets near a wheel burst the tyre (radius -20 %, grip x0.4). Fuel leaks leave a glossy trail every 1.5 m for 60 s; a spark lights it and the flame races along at 12 m/s toward the car. A hit of 300 dp on a thin obstacle (pole, tree, pier) or 420 dp anywhere splits the car at mid-plane. Deep water floats it 4 s then sinks it. An engine stall command and invincible shield mode (hex bubble) also exist.
- **PC:** just crash and shoot; R repairs everything. No new keys.
- **Gamepad:** crash; RESET repairs.
- **Phone:** crash; the reset button repairs.
- **Video-maker commands:** `wreck front|rear|left|right|roof 150`, `wreck wheel fl`, `wreck tyre rr`, `wreck leak`, `wreck ignite`, `wreck split`, `wreck stats`, `stall`, `invincible`.

### Motorbikes & quads `V06`
Five stable two-wheelers (Kestrel R9 sport bike 265 km/h, 0-100 in 3.1 s; Lumo Zip scooter 95; Rook Scrambler dirt bike 150; Ferro Drifter cruiser 200; Tundra Mule quad 110) that lean up to 52 degrees and cannot fall over by themselves. Wheelies past 60 degrees loop out; in the air Q/E spin flips (a flip counts at 300 degrees; a clean landing triggers a stunt pop-up, a messy one ejects). On a hard hit (speed change 9 m/s or more), upside-down landing, X, or F above 15 km/h, the rider is thrown as a ragdoll with the bike's speed plus 4 m/s up, the camera follows him in 0.35x slow-mo for 1 s, and the riderless bike torpedoes on until it explodes (HP 60, blast 6 m).
- **PC:** W throttle, S brake, A/D lean, Space rear brake, Shift nitro, Q wheelie / backflip, E stoppie / frontflip, F bail, X explode, R back on. Tab > Become > Cars > bikes.
- **Gamepad:** BOOST nitro, SPECIAL1 wheelie / backflip, SPECIAL2 stoppie / frontflip, INTERACT bail.
- **Phone:** `r4` WHEELIE (flip back in the air), `r5` STOPPIE (flip forward), `r6` BAIL; turbo slot for nitro.
- **Video-maker commands:** `bike sport|scooter|dirt|cruiser|quad`, `bike wheelie 2`, `bike flip back|fwd`, `bike bail`, `bike stats`.

### Absurd vehicles `V07`
Pure crash toys. **Comet Sled** (rocket sled: 45 kN for 12 s, tops out at 1,320 km/h, a vapour cone at 1,235 km/h, then a sonic boom that shatters every window within 250 m). **Ferro Thrust** (jet-engine sedan, 420 km/h; the jet blast throws cars and people 40 m backwards). **Bramble Swing** (wrecking-ball truck with a 4 t ball; a full swing reaches 22 m/s, around 176 damage per hit; G cuts the chain mid-swing). **Lumo Plow 30** (30 m V-blade that pushes a whole lane; cars ride up and over). **Orbit Ball** (6 m hamster ball with you running inside, hop 9 m/s, about 150 km/h downhill, invulnerable). **Couch Rocket** (sofa with a mower engine, 90 km/h, TV flies off first, V launches the couch potatoes). All have 150 HP; the sled and jet car explode with a 14 m blast.
- **PC:** drive like a car. Shift = rocket / afterburner, V = special (chute, jet blast, powered swing, blade, launch passengers), G = second special (cut chain). Ball: WASD rolls, Space hops, Shift sprints. Tab > Become > Other.
- **Gamepad:** BOOST, SPECIAL2, SPECIAL1; the ball uses the left stick and UP.
- **Phone:** `r5` SPECIAL, `r4` SPECIAL 2 (labels change per vehicle).
- **Video-maker commands:** `absurd sled|jetcar|balltruck|plow|ball|sofa`, `absurd special`, `absurd special2`, `absurd stats`.

### Vehicle weapon mounts `V08`
Every vehicle has four mounts (roof, hood, rear, front) found from its shape. Hardware: a 2x4 missile pod or an auto-tracking 180 deg/s turret on the roof, twin hood guns, a rear mine dropper (a mine every 0.4 s), a 35 degree ram plough (a car at +80 km/h relative is launched about 8 m high; front hits deal x1.8 to the victim and x0.3 to you), a spike bar and hub spikes (60 damage to a wheel, tyres burst, props are impaled for 2 s) and armour plates (windows immune below 80 dp, +300 kg, HP x2). Presets: **Interceptor** (hood guns and roof missiles), **Wasteland** (plough, spikes, rear mines, armour), **Artillery** (roof salvo pod and armour), **Sentinel** (roof auto-turret and hood guns).
- **PC:** Tab > Weapons > Vehicle mounts (or the garage Weapons tab). J / left mouse fire, I / right mouse alt, mouse wheel or [ ] cycle, hold Z weapon wheel.
- **Gamepad:** GOD > Weapons > Vehicle mounts; FIRE / ALT / WHEEL.
- **Phone:** GOD > Weapons > Vehicle mounts; FIRE (hold = auto), ALT, WEAPON chip.
- **Video-maker commands:** `mount list`, `mount preset interceptor|wasteland|artillery|sentinel`, `mount set roof pod|turret`, `mount set front plough|spikes`, `mount clear`, `mount stats`.

### Destruction core `D01`
One damage language for the whole game: a rocket, a car at 200 km/h, a jumbo, a nuke or a tsunami front all end in one damage call. Damage is counted in dp with per-kind scales (explosion 12, impact 4, bullet 1, beam 6, fire 1, electric 3, crush 8, lava 10, flood 2, shake 3) and material resistances (glass takes x2.5 from explosions, concrete only x0.15 from bullets, wood x3 from fire). Tall buildings crack first in quakes (shake x(1 + height/50)). Reference HP: prop 20, tree 40, car 120, truck 300, tanker trailer 150 (blast 45 m), train car 400, propane sphere 30. Things that die can explode in turn, 0.15-0.6 s later, so chains run by themselves ("CHAIN REACTION xN"). Debris is pooled (24 / 48 / 140 bodies), glows molten orange and cools over 6 s, then freezes into static rubble; rubble piles are drivable (max 12 / 24 / 48). Far destruction restores itself after 90 s unseen beyond 1.5 km.
- **PC:** no new keys. Tab > World > **Restore destruction** rebuilds everything. Car reset (R) does not restore.
- **Gamepad:** GOD > World > Restore destruction.
- **Phone:** GOD > World > Restore destruction.
- **Video-maker commands:** `damage blast ahead 40 r 14 power 13`, `damage blast at X Z r 30 power 25`, `damage chain road 400 speed 120`, `damage restore`, `damage stats`; spawnable `damage.gastank`.

### Destructible cities `D02`
Every building is one cheap instance until a real hit (30 dp at the wall, or any explosion reaching it). Then it swaps in under 2 ms for a pre-sliced set: perimeter chunks of about 6 m bays by 1-3 floors around a concrete core per slab, drawn with the same facade shader so windows and signs line up. Chunk HP: concrete 60, brick 45, storefront 25, glass curtain 30, core 220 (cap 400 chunks per building). Facades peel in sheets. A slab with under 40 % of its chunks (core counts 30 %) fails, and if the mass above is balanced the floors pancake 0.12 s apart (a 60 m tower falls in about 3.5 s) into a rolling dust wall and a rubble hill you can drive over; unbalanced and it topples. At night the lit windows go dark slab by slab and office paper drifts out of the dust. Live buildings are capped at 3 / 6 / 12.
- **PC:** crash, shoot (J / left mouse), X next to it, call a jet or meteor. Tab > World > Restore destruction.
- **Gamepad:** FIRE / EXPLODE / crash; GOD > World > Restore.
- **Phone:** FIRE, the explode button, crash; GOD > World > Restore.
- **Video-maker commands:** `city blast tallest|nearest|<lotId> [floor N] [power P]`, `city collapse tallest [floor N]`, `city stats`, `city restore`.

### Structural collapse `D03`
Things fall the way big things fall. A support graph fails any segment whose live support is under 0.45; the support centroid against the mass centroid decides: offset over 15 % of the footprint half-width and the block topples about its hinge toward the missing side, otherwise it pancakes. Rigid falls (up to 120 m near you) use real hinged bodies that release after 28 degrees; larger or distant ones are integrated kinematically (rotation capped at 25 deg/s). A 90 m tower reaches impact about 5 s after a 4 degree tilt and hits the next building, which may topple in turn ("DOMINO xN"). Bridges hinge into the water; a 3 km titan tree takes about 30 s to fall and its tip passes 340 m/s with a sonic boom and a shock that flips every car within 600 m. Anything over 100 m falling triggers a 1.5 s slow-mo dip at impact. Megastructures crumble in stages.
- **PC:** destroy the base on ONE side to topple that way; evenly to pancake. Tab > World > Restore destruction.
- **Gamepad:** FIRE / EXPLODE / crash; GOD > World > Restore.
- **Phone:** FIRE, explode, crash; GOD > World > Restore.
- **Video-maker commands:** `collapse topple tallest toward nearest`, `collapse topple <lotId> dir 90`, `collapse spawn chimney ahead 60`, `collapse break <structureId> <segment>`, `collapse list`, `collapse stats`.

### Craters & scorch marks `D04`
Explosions change the ground. Crater radius is 0.35 x the blast radius (clamped 1.5-400 m) with a rim of 0.12 x the radius and a visual bowl; a car blast (r 14) leaves a 4.9 m scorch crater, a tanker (r 45) a 16 m crater with a 1.9 m rim, a nuke (r 700) a 245 m crater with a 12 m rim. Craters under 2.5 m are scorch decals that last 180 s. Variants: scorch, crater, molten (meteors and nukes, glowing cracks cooling over 60 s), glass (fused nuke centre), burn scar and glitter. Rims are solid convex hulls you can drive up and launch from. Big craters hold burning debris, and in rain bowls fill with water to 40 % of the rim over 3 minutes. Overlapping craters merge. Caps: 24 / 64 / 128 marks and 6 / 12 / 24 craters.
- **PC:** any explosion makes marks. Drive over rims like ramps. Tab > World > Restore destruction.
- **Gamepad:** FIRE / EXPLODE; GOD > World > Restore.
- **Phone:** FIRE, explode; GOD > World > Restore.
- **Video-maker commands:** `crater ahead 60 r 25 [molten|glass]`, `crater here 8`, `crater clear`, `crater stats`.

### Fire spread `D05`
Fire is alive. A 16 m cell grid tracks fuel (forest 1.0, farmland 0.8, grass 0.6, dirt 0.2, city parks 0.5, lots 0.7, sand, rock, snow and water 0). Each burning cell reaches full intensity in 6 s, burns 25-60 s, and tries its 8 neighbours at 4 Hz, about 4 m/s downwind in forest and 1 m/s upwind, faster uphill; rain over 0.6 stops new ignitions. Burning cells deal fire damage: cars explode after about 30 s, wooden props burn, buildings collapse after about 90 s of full fire. Smoke columns lean with the wind and are lit orange from below at night; behind the front the land is left black. A cluster of 40 burning cells in wind of 6 m/s or more spins up a 30-60 m fire whirl for 20 s. Rain, floods and the fire truck cannon put it out. Caps: 100 / 250 / 600 burning cells.
- **PC:** set fires with explosions, incendiaries, plane crashes, lava, lightning, beams; steer with wind. Restore destruction extinguishes everything.
- **Gamepad:** FIRE / EXPLODE; GOD > World / Time & Weather.
- **Phone:** FIRE, explode; GOD > World / Time & Weather.
- **Video-maker commands:** `burn ahead 80 r 30`, `burn at X Z r 50`, `burn whirl`, `burn out`, `burn stats`.

### Glass everywhere `D06`
Every window can break. Window positions mirror the facade shader exactly (columns 3.0 m wide, storefront panes 4.2 m, curtain panes 1.5 m by floor height). Explosions shatter windows out to 2.5 x the blast radius with probability falling off with distance, and each pane breaks at the speed of sound (340 m/s) after the blast, so the pop races outward in a ring with the sound arriving in step. Each break leaves a black jagged hole and 14-40 shards; quakes break 10 % of the windows of buildings over 30 m per second. Break 4 or more panes in a curtain wall within 1 s and a glass waterfall pours down the face for 2 s (about 600 particles) onto a glitter carpet. Greenhouses, bus shelters, showroom fronts and crystal props break at 25 dp. At night broken office windows keep a faint warm glow.
- **PC:** shoot windows, explode near them, fly a jet low and fast, punch them as the hero. Restore destruction undoes it.
- **Gamepad:** FIRE / EXPLODE; GOD > World > Restore.
- **Phone:** FIRE, explode; GOD > World > Restore.
- **Video-maker commands:** `glass wave r 400`, `glass wave at X Z r 300`, `glass shoot`, `glass stats`, `glass restore`.

### Wrecking-ball cranes `Y06`
Construction sites: a 60 x 45 m fenced lot, a 5-storey steel skeleton (knock out two corner columns and it folds), stacked beams and pipes that roll when hit, two cabins, a Skyhook T-60 tower crane (60 m mast, 50 m jib, 20 t counterweight) and a Rook Pendulum crawler crane (45 t, 40 m boom, 6 t steel ball on a cable of 8 to 35 m). Hold Shift to pump the swing toward where the camera looks: about 20 m/s after 4-5 swings, 147 damage per hit at 15 m/s, two or three facade chunks per blow. Cut the cable at the top of the swing and the ball flies 40-80 m and rolls on like a 6 t bowling ball. The tower crane lifts a car on slings and drops it from 58 m. A plane into the tower crane buckles the mast and the jib slices through the skeleton.
- **PC:** Tab > Become > Machines > Crawler crane / Tower crane (or F at a cab). A/D slew, W/S boom or trolley, Space / Ctrl cable, Shift pump, V cut the cable or release the load, F get out.
- **Gamepad:** left stick slew and luff, UP/DOWN cable, BOOST pump, SPECIAL2 cut or release.
- **Phone:** walk stick slew and luff, `r1` UP, `r2` DOWN, `r3` PUMP (hold), `r4` CUT / RELEASE.
- **Video-maker commands:** `crane go [nearest]`, `crane tower`, `crane spawn ahead 40`, `crane aim tallest|X Z`, `crane swing 6`, `crane cable 30`, `crane cut`, `crane lift car`, `crane drop`.

### Helicopter magnet `Y08`
A 1.2 t, 2.4 m electromagnet on a 6-40 m winch cable under any helicopter. Switch it on and metal things within 6 m (cars, trailers, containers, wreck pieces) are pulled with up to 80 kN and clang onto the disc, up to 40 t total; heavier loads strain the helicopter and the cable sings. Swinging loads hit like wrecking balls above 8 m/s. Release from 1 km and a car lands at about 140 m/s for about 640 damage: explosion, broken chunks and a crater. Hold the button 1.5 s for the **supermagnet**: for 3 s the pull is 25 m and x4, grabbing up to 12 objects into one clump, dropped together as a "car meteor". Drops over 150 m get a falling-object camera and a slow-mo dip on impact.
- **PC:** M magnet on/off, hold M 1.5 s supermagnet, `,` / `.` winch down / up. Tab > Weapons > Magnet, or Become "Magnet chopper".
- **Gamepad:** FIRE toggles, hold ALT supermagnet, SPECIAL1 / SPECIAL2 winch down / up.
- **Phone:** FIRE toggles, hold ALT supermagnet, `r5` WINCH down, `r6` WINCH up.
- **Video-maker commands:** `magnet heli|on|off|super`, `magnet winch 30`, `magnet grab <fleetId|nearest>`, `magnet up 1000`, `magnet stats`.

### Controlled demolition `D07`
Pick Demolition charges from the weapon wheel and aim at a tower: an overlay splits it into the bays and cores the destruction system breaks. Place red charges with blinking lights and wires (up to 40 per building, 120 total, 4 per second), hold alt-fire to preview the predicted outcome with a ghost arrow, and keep holding 0.6 s to arm. A 5 s countdown with sirens and beeps, then charges pop in 90 ms steps from the bottom, core before perimeter, and the tower drops into its own footprint with a dust wall of 3 x its height. Outcomes show as toasts: **IMPLOSION** (and "PERFECT IMPLOSION" when 85 % of the rubble lands within the footprint plus 20 %), **TOPPLE** with a compass direction and "DOMINO xN", **KINK** (only the top falls) or **FIZZLE** (add charges). Chain demolition runs building after building 0.6 s apart; 40 spectators cheer behind a barrier and scatter when the dust arrives.
- **PC:** hold Z or [ ] > Demolition charges; left mouse / J places; hold right mouse / I previews, keep holding 0.6 s to fire.
- **Gamepad:** WHEEL > Demolition charges; FIRE places; hold ALT preview then arm.
- **Phone:** WEAPON chip > Demolition charges; FIRE places; hold ALT preview then arm.
- **Video-maker commands:** `demo target <nearest|lotId|crosshair>`, `demo place <slab|all> <core|ring|corners|side N|E|S|W>`, `demo preset implode|topple <N|E|S|W>|kink`, `demo chain <n>`, `demo arm`, `demo status`, `demo clear`.

### Pipelines & gas mains `D08`
Under every street runs a gas main: manhole covers every 40-70 m, valve boxes at some corners, meters on buildings. A big enough hit sends the explosion racing along the pipe at 80 m/s: covers spin 18-30 m into the air (up to 24 physical discs), fire geysers 8-15 m tall burst for 2-4 s, parked cars flip (+7-12 m/s up), windows within 25 m blow out and the road cracks, branching at junctions with 75 % probability up to 1.2 km of main. In the countryside, 1.2 m pipelines run beside highways on H-frames; a rupture sends a zipper of fireballs every 30 m at 150 m/s for up to 6 km until it reaches the storage spheres, which go up in an 80 m mushroom with shell fragments flying 300-600 m and a 600 m shock ring. A shot valve leaks gas into a 16 x 16 cell grid that drifts with the wind: any spark, scrape or lightning inside a cell of concentration 0.3 or more detonates the whole cloud (up to 40 fireballs) within 0.3 s.
- **PC:** any explosion, crash or bullet on a manhole, valve or pipeline. Tab > Spawn > Gas leak (U repeats); Tab > World > Show gas lines; Tab > Chaos > Gas main chain.
- **Gamepad:** GOD > Spawn > Gas leak; GOD > World > Show gas lines.
- **Phone:** the same in GOD. No HUD buttons.
- **Video-maker commands:** `gas ignite <here|crosshair|nearest|x z>`, `gas leak <here|crosshair> [small|big]`, `gas lines on|off`, `pipeline ignite nearest`, `gas status`.

## Scenarios: roads & destruction

### 1. The 200-car fog pileup
1. Press Tab > World > Traffic > Jam, or use Tab > Spawn > Traffic > "Pileup setup".
2. Set weather to fog, teleport to a highway and let traffic reach Rush density (18 cars per km per lane).
3. Roar up behind the stopped tanker at 120 km/h and hit it.
4. Watch the cars behind fail to stop in time: the chain grows for about 30 s, "PILEUP x N" slow-mo triggers, honks cascade backward down the jam and a car carrier spills 8 cars across all lanes.

### 2. Tanker into the gas station
1. Tab > Become > Trucks > Haulwell Tanker (or `truck tanker`) on a highway.
2. Press Shift to turbo toward a town gas station (Tab > Teleport > Towns shows one on the main street).
3. Hard-brake in the bend: the trailer swings, the rig jackknifes and slides on its side.
4. The tanker ruptures, a 45 m fireball follows, a burning fuel river runs down the road for 40 s, the pumps pop, the canopy drops and the buried tank goes up last.

### 3. Flatten downtown with a monster truck
1. Tab > Become > Machines > Rook Behemoth (80 t, 20 m long).
2. Teleport downtown, floor it through a parked row and a traffic jam: each car crunches flat under the 5 m wheels.
3. Jump a ramp and land hard (over 12 m/s): a small earthquake pops windows and sets off car alarms.
4. Aim at a storefront at 110 km/h: the glass bay explodes, chunks fall on the roof, the tower above sags.

### 4. Perfect implosion, then the oops
1. Hold Z (weapon wheel) > Demolition charges and aim at a tower.
2. Left mouse places charges on the core and ring of slab 1; hold right mouse to preview "IMPLOSION".
3. Keep holding 0.6 s: 5 s of sirens and beeps, then pops in 90 ms steps and the tower drops into its footprint, a dust wall rolling at the camera.
4. Repeat with charges on one side only: the preview says TOPPLE, the tower falls across the boulevard into the next, and "DOMINO x3" flashes.

### 5. Valley flood
1. Tab > Teleport > Bridges & dams and pick a dam.
2. Fly a jumbo into the dam (or use `dam break nearest; watch flood`).
3. A crack, a jet of water, the centre blocks fall: the lake level drops over 90 s.
4. A 25 m wall of foam races downhill at 25 m/s, carrying cars, cows and parked planes, flattening a 60 m swathe of trees and swamping the town below.

### 6. Suspension bridge rush hour
1. Set traffic to Rush and teleport to a suspension bridge.
2. Fire a missile at the north tower.
3. Cables whip, the deck unzips outward 0.3 s per span, and cars tumble 55 m or more into the sea while ships queue beneath.

### 7. Gas main chain
1. Tab > World > Show gas lines to see the mains under downtown.
2. Tab > Chaos > Gas main chain (or drop a missile on a manhole).
3. Fire geysers burst down three streets at once at 80 m/s, manhole covers spin 30 m up and every parked car above the pipe flips.
4. From a helicopter, watch the line of fire race out along the boulevards.

### 8. Fireworks factory at night
1. Set the time to night and Tab > Teleport > Chain sites > fireworks factory.
2. Hit it with one missile from a jet.
3. 600 rockets leave over 30 s, bursting in peonies and willows 100-250 m up and lighting the valley in colour, then a final white flash.

### 9. Hyperloop glass avalanche
1. Tab > Teleport near a hyperloop line, wait for a pod to approach.
2. Shoot a 50 m tube section just ahead of it.
3. The pod bursts out of the broken end at 280 m/s and ploughs into a barn 2 km away, while a shockwave of shattering glass runs 1-2 km both ways and the other pods slam together.

### 10. Boulder bowling
1. Tab > Spawn > Boulder (nearest peak), then park a tanker convoy across the valley highway.
2. Tab > Chaos > Release boulder (or U).
3. Fly beside it in a jet as it picks up speed. Each big bounce lands with a ring that flips every car within 80 m; when it hits the town it bowls buildings in a line and the counter shows "STRIKE x7".

### 11. Rigged ramp into the canopy
1. Tab > Teleport near a titan tree and find an aimed ramp (sign reads "TITAN CANOPY 720 m").
2. Hold Shift for turbo at 85 m/s, hit the 30 degree lip and glide, barrel-rolling with Q/E.
3. If the ramp is rigged, charges fire behind your rear bumper 0.15 s apart, a 0.4x slow-mo dip hits, and the ramp collapses into its own crater as you land in the canopy.

### 12. Showroom smash
1. Tab > Teleport > Sites to a showroom, back up 160 m facing the glass.
2. Floor it to 150 km/h through the front wall.
3. 6-10 panes burst, display cars spin off their turntables and bounce, the neon sign sparks and drops. Drive on through the paint booth and out the back in a random two-tone respray with a confetti pop.

## Known quirks (roads & destruction)

- Polite long rigs: rigid trucks over 9.5 m never turn into slow city streets (buses may), so a convoy rolling toward downtown will politely stay on the highway.
- A pileup setup forces thick fog (70 m sight) and slow reactions for 90 s, so everyone brakes late on purpose.
- Car reset (R) does not restore destruction: wrecked towers stay wrecked until you pick Restore destruction (or they heal on their own after 90 s unseen, over 1.5 km away).
- A tanker always dies in two stages: a 20 m rupture, then the 45 m fireball 0.4 s later.
- Spawning a car in a place where the terrain has not loaded yet leaves it frozen in the air until the ground streams in, so a teleported car lineup can take a moment to appear.
- On neon roads only the light trails and edge tubes glow; the shoulders and bridge decks stay plain.
- The first time you cross a new coast, road routing for the straits can briefly slow terrain streaming.

## Aircraft

Every aircraft below can be boarded (F next to it, a map card's Board button, or Become), spawned from the god menu, and shot at, rammed or nuked when it is in the sky as traffic. Speeds are stall / cruise / top in km/h unless stated.

| Aircraft | Type | Size and speed | Weapons | Special |
|---|---|---|---|---|
| Prop plane (`prop`) | light single prop | 1 engine, 85 / 210 / 340 | none | small, light, agile |
| Private jet (`jet`) | business jet | 2 engines, 170 / 520 / 920 | none | fast; passengers and crew |
| Airliner (`airliner`) | twin-engine airliner | 2 engines, 215 / 520 / 980 | none | walkable cabin |
| Jumbo (`jumbo`) | four-engine jumbo | 4 engines, 245 / 540 / 1,050 | none | the biggest crashes, walkable cabin, the default |
| Viper (`viper`, alias `fighter`) | light fighter | 15.2 m long, 9.8 m span, 9.8 t, 1 engine, 210 / 900 / 1,900; roll 280 deg/s | cannon20, 2 heat-seekers, 2 rocket pods | twitchiest handling; afterburner x1.6; 4 cook-off blasts |
| Hammerhead (`hammerhead`, alias `striker`) | heavy striker | 19.4 m long, 13.6 m span, 24 t, 2 engines, 235 / 850 / 1,750; roll 170 deg/s | cannon30, 4 heat-seekers, 2 bombs, 2 cluster bombs | 8 pylons; angel-wings flares; 8 cook-off blasts |
| Wraith (`wraith`, alias `stealth`) | stealth interceptor | 21 m long, 15 m span, 18.5 t, 2 engines, 200 / 1,100 / 2,450; roll 230 deg/s | cannon25, 4 heat-seekers and 2 guided bombs in internal bays | forward-swept wings, V-tail; locks take 3x longer; flies dark at night; 6 cook-off blasts |
| Stormcrow B-12 (`bomber`) | heavy bomber | 46 m long, 52 m span, 120 t, 4 engines, 230 / 780 / 950 | 60 bombs of 250 kg in a clamshell bay | carpet-bombs a drawn line; two Viper escorts; roll 25 deg/s |
| Mantis (`heli mantis`) | attack helicopter | 5.5 t, rotor 14.6 m, cruise 240, top 300, dash 340 | chin gun, 2 rocket pods, 4 anti-tank missiles | tandem cockpit; spins out when hit |
| Atlas (`heli atlas`) | twin-rotor transport | 15 t, two 18 m rotors, cruise 220, top 270 | none | rear ramp drops crates and cars |
| Skyline 4 (`heli skyline`) | news helicopter | 1.6 t, rotor 10 m, cruise 180, top 230 | none | NEWS CAM with live ticker, searchlight |
| Packhorse (`fly cargo`) | cargo plane | 40 m span, 30 m long, 70 t, 4 turboprops, 170 / 550 / 650 | none | rear ramp: 6 cars, 40 crates, 10 cows or 30 barrels |
| Marigold (`airship`) | blimp | 120 m long, 26 m wide, 22 t, 4 small engines, cruise 90, top 120 | none | 8 gas cells; burns cell by cell |
| Gullwing S (`fly seaplane`) | seaplane | 15 m span, 2.4 t, 95 / 220 / 300 | none | lands and takes off on any sea or lake |
| Leviathan (`fly flyingboat`) | fantasy flying boat | 92 m span, 70 m long, 260 t, 8 engines, 210 / 520 / 640 | none | boat hull; touches down in a wall of spray |
| Thermal 3 (`fly glider`) | glider | 18 m span, 600 kg, 70 / 110 / 250, glide ratio 45 | none | silent; rides thermals and ridge lift |
| Paraglider (`paraglide`) | paraglider | 11 m canopy, 110 kg, 25 / 35 / 50 | none | launch from any cliff edge; sink 1.1 m/s |

Jets fly to 12 km (civil planes stop at 3 km). Above Mach 1 (1,235 km/h) a sonic boom fires once per crossing.

## Ships

Eight original ships sail shipping lanes across every sea, plus a bonus jet ski. All are built from named breakable sections.

| Ship | Type | Size (L x B x draft, m) | Top speed | What happens when it breaks |
|---|---|---|---|---|
| Rip Tide 38 | speedboat | 11.6 x 2.6 x 0.7 | 120 km/h | bow, cockpit, stern and both outboard motors tear off; floods fast |
| Skeeter (bonus) | jet ski | 3.3 x 1.2 x 0.35 | 105 km/h | hull and seat break; gets sucked into whirlpools |
| Marnie Gale | stern trawler | 34 x 8.5 x 3.8 | 22 km/h | wheelhouse, gantry and mast fall; gulls scatter |
| Halcyon Azure | superyacht | 92 x 14 x 4.2 | 41 km/h | superstructure, radar mast and tender break off; the deck party jumps |
| Coastline Spirit | car ferry | 186 x 28 x 6.6 | 43 km/h | bow visor and stern ramp fail; about 140 cars and 16 trucks spill |
| Meridian Atlas | container ship | 300 x 48 x 14 | 44 km/h | broken holds drop their containers, which float and sink |
| Pelican Crown | oil tanker | 330 x 60 x 21 | 29 km/h | burns instead of sinking fast: the sea around it catches fire; up to 3 pieces |
| Solstice Grandeur | cruise liner | 300 x 38 x 8.6 | 41 km/h | floods, lists, splits between the funnels like a sinking liner, stern rises, whirlpool |
| Bastion | aircraft carrier | 320 x 76 deck x 11 | 59 km/h | deck hits set off parked jets one by one; the deck park slides into the sea past a 12 degree list |
| Colossus Aurelia | mega-liner | 450 x 66 x 11 (96 m tall) | 24 kn | breaks twice into 3 pieces, 3 whirlpools |
| Dominion | supercarrier | 420 deck x 92 x 13 | 34 kn | 24 parked jets cook off in a chain |
| Driftcity | floating city (fantasy seas) | 1,600 x 600 platform, 30 towers | 8 kn | 6 mega-sections split and the towers topple |

The first eight rows are the fleet; the Skeeter, Colossus Aurelia, Dominion and Driftcity are the bonus and massive ships.

### Ship details
- **Rip Tide 38:** offshore deep-V with twin outboards, 5.5 t, turns in a 45 m circle. Climbs onto the plane and throws a rooster tail; flies off big swells.
- **Marnie Gale:** red stern trawler with an A-frame gantry, net drum, outriggers and a forward wheelhouse. 520 t, turn circle 140 m, gulls wheel over its nets.
- **Halcyon Azure:** navy superyacht with white tiered decks, a helipad bow and a glass beach club. 3,100 t, turn circle 380 m. The pool-deck crowd dances. Planes above 70 percent speed plane on the water.
- **Coastline Spirit:** white car ferry with a lifting bow visor, stern ramp and twin funnels. 24,000 t, turn circle 850 m, stops in 400 m. Drive a car up its ramp to board it.
- **Meridian Atlas:** 150,000 t. 20 bays x 16 rows x 6 tiers of containers in 8 colours, deckhouse two thirds aft. Turn circle 1,100 m, crash stop 900 m. Blows two long blasts if you cross its bow under 300 m.
- **Pelican Crown:** 340,000 t with a red underbody, pipe manifolds and an aft superstructure. Turn circle 1,400 m, crash stop 1,100 m, 10 cargo tanks plus 10 compartments.
- **Solstice Grandeur:** 78,000 t, 12 balcony rows, glass atrium, spiral waterslide and 20 orange tenders; 2,000 lit windows at night. 12 compartments, 20 lifeboats, hull strength 6.5 GN-m midships.
- **Bastion:** angled deck, starboard island, 4 catapult tracks, 4 arresting wires, 4 elevators, 95,000 t. The flight deck is a floating runway.
- **Colossus Aurelia:** 20 decks, two white towers with a tree-lined canyon, a glass dome theatre, rooftop waterpark with three slides, 40 lifeboats, 280,000 t. MEGAHORN is a 4 s blast heard from 10 km.
- **Dominion:** 14 degree angled deck, 4 catapults with 95 m strokes, 4 wires, 24 parked jets (8 of each type), 4 point-defence turrets.
- **Driftcity:** 1,200 m runway down its spine, an inner harbour with moored yachts, circling a 20 km loop; found only in the fantasy seas, 300 to 700 km out.

## Weapons

Every vehicle and body has a loadout; the weapon chip is bottom-right and every weapon is available from the first second, with infinite reserve ammo.

| Weapon | Carried by | What it does |
|---|---|---|
| Machine gun (`mg`) | everything | 12 shots/s tracers, 8 damage, sparks; right mouse zooms |
| Twin MG (`twinMg`) | cars, trucks | two hood guns firing in alternation, auto-aim toward your lock |
| Minigun (`minigun`) | on foot, hero, helicopter door | 40 shots/s after a 0.5 s spin-up, brass casings, glowing barrel |
| Heli gun (`heliGun`) | Mantis | 15 shots/s, 20 damage, follows where you look |
| Rocket launcher (`rocket`) | everything | 2 rockets/s, 7 m blast |
| Seeker missiles (`homing`) | everything | hold ALT to lock; homes in |
| Grenade launcher (`grenadeLauncher`) | everything | 6-round magazine, bounces once then bursts (7 m) |
| Sticky bombs (`stickyBomb`) | everything | stick to anything, ALT detonates all (8 live) |
| C4 (`c4`) | on foot, cars, planes | place up to 10, one press blows them in a ripple 0.08 s apart |
| Timed bomb (`timedBomb`) | on foot, cars | 5 s fuse, beeps 1 to 8 Hz, 14 m blast |
| Mine (`mine`) | on foot, cars | arms in 1.5 s, flings whatever rolls over it |
| Explosive barrel | spawnable | stacks of up to 64; 20 percent of shot barrels become rocket barrels |
| Heat laser (`laser`) | everything | continuous beam that scorches and cuts |
| Bomb (`bomb`) | planes, jets, helicopters, cars, ships | 500 kg, 32 m blast |
| Cannon (`cannon20` / `cannon25` / `cannon30`) | Viper / Wraith / Hammerhead | 50 / 33 / 20 rounds/s, 6 / 9 / 16 damage, 1,050 m/s, 2 km |
| Heat-seekers (`aam`) | jets | lock in 1 s (Wraith 3 s), 850 m/s, re-acquires the hottest thing in view |
| Rocket pods (`rocketPod`) | Viper, jets | 19 rockets per pod, 10/s |
| Cluster bomb (`clusterBomb`) | Hammerhead | opens into 24 bomblets over a 90 x 40 m patch |
| Guided bomb (`guidedBomb`) | Wraith | glides to the lock or the impact point, 38 m blast |
| Flares | jets | 6 per burst; hold H in a Hammerhead for angel wings (24 flares) |
| Car Homing (`carHoming`) | cars | 4 lock-on missiles, 1.5 km ground / 4 km air and ships |
| Car Salvo (`carSalvo`) | cars | 8 rockets in 1.2 s across a 30 m patch |
| Bunker Buster (`bunkerBuster`) | cars | one slow missile that climbs and dives through a roof, 45 m blast |
| Designator (`designator`) | on foot, cars | paints a target for cruise missiles, artillery, carpet bombing or the Sky Lance |
| Artillery barrage | map, god menu | 24 shells walk down a drawn line |
| Doomsday: Nuke, Sunbreaker, Orbital laser, Black hole, Gravity bomb, Freeze bomb, Tornado launcher | wheel, god menu, map | six neighbourhood-enders (below) |
| Gravity gun (`gravityGun`) | on foot, hero, helicopter | grabs and throws anything with a body |
| Weird: Ragdoll cannon, Car launcher, Cow catapult, Bubble gun, Size ray | on foot, cars, trucks | fire people, cars and cows; wrap things in bubbles; grow or shrink anything |

### Weapon system and wheel `X01`
One weapon system works on foot, in a car, truck, plane, jet, helicopter, ship and as the hero. The current weapon shows as a chip bottom-right (icon, name, magazine bar) and a crosshair sits where shots converge. Hold the weapon key and the world slows to 30 percent while a radial wheel fans out; drag toward a weapon and release. Fire modes are auto, semi, burst, salvo and charge; alt fire zooms, locks, charges or detonates. Guns overheat and glow; magazines exist only for rhythm. Every hit goes through the destruction core, so a rocket chips a building, flips a cow or tears a wing off an airliner. The overkill echo drops into 1.2 s of slow-mo when a single shot destroys something ten times its own blast size. FIRE + ALT held together for 1 s fires every weapon of your loadout once, 0.12 s apart.
- **PC:** left mouse or J fire (hold = auto) · right mouse or I alt (hold = zoom / lock / charge) · mouse wheel or [ ] cycle · hold Z for the wheel (Esc or right click cancels; Alt + wheel still zooms the camera).
- **Gamepad:** FIRE (hold = auto) · ALT (hold) · WHEEL tap = next, hold = wheel with the right stick.
- **Phone:** big FIRE on the right thumb · ALT above it · WEAPON chip (tap = next, long-press 450 ms = wheel under the thumb).
- **Video-maker commands:** `weapon list` · `weapon rocket` · `weapon next` · `trigger 2` · `trigger tap 3` · `trigger alt 1.5` · `trigger both 1.4` · `aim nearest car` · `aim #3` · `aim X Y Z` · `aim off` · `loadout car mg,rocket,homing`. Scene: `car; weapon rocket; aim nearest car; trigger 3; slowmo 0.3 2`.

## Air, sea & weapons features

### 3 fighter jets `P01`
Viper, Hammerhead and Wraith stand on jet stands at every airport and on the supercarrier, flyable from the first second. The afterburner lights a blue-white cone with shock diamonds; throttle past 92 percent lights it. Viper is the twitchy cranked-arrow dogfighter in sand and coral; Hammerhead is the grey-blue bomb truck with a flared forebody and twin canted fins; Wraith is lilac-graphite, forward-swept, V-tailed and dark at night. Take-off rolls are 450 m / 9 s, 700 m / 12 s and 520 m / 10 s. Speed brake opens a spine panel (about 9 m/s deceleration at 900 km/h). Jets keep full-stick endless rolls and loops; releasing the stick captures the bank under 75 degrees, else levels the wings at 120 deg/s. A low pass above 1,000 km/h drags a rooster tail of dust or spray, and a jet's exhaust blast cone throws loose cars and debris behind it (Viper about 34 m dry, 43 m with afterburner). When a jet explodes, every loaded store cooks off one by one: Viper 4 blasts, Hammerhead 8, Wraith 6. Board another airport's jet and R returns it to that stand.
- **PC:** W/S pitch, A/D bank, Q/E rudder, Shift/Ctrl throttle, G gear, B speed brake in the air, L shoot down, H flares, F near a parked jet = board.
- **Gamepad:** triggers = throttle (full = afterburner), BOOST = afterburner, BRAKE = speed brake, SPECIAL2 = flares, INTERACT = board.
- **Phone:** stick plus throttle slider with a red afterburner zone at the top; r1 SHOOT DOWN (only when a target is offered), r2 FLARES, r3 SPEED BRAKE.
- **Video-maker commands:** `fly viper` · `fly hammerhead agl 300 speed 900 kmh` · `fly wraith agl 40 speed 1300 kmh over sea heading w` · `switch wraith` · `runway viper` · `afterburner on` · `speedbrake 2` · `hook down` · `become plane.viper` · `spawn jet.hammerhead`.

### SHOOT DOWN button `P02`
In a jet, put any plane under your nose (within 15 degrees, under 25 km) and press L: a diamond locks on and "INTERCEPT · Airliner · 6.4 km" appears. The autopilot takes the stick in full afterburner, makes a wide conversion turn onto the plane's tail, brakes hard and slides into a firing slot 250 m behind and 12 m above it, matching speed. A 2.6 s slow-motion cinematic with letterbox bars films the target growing in the lens ("YOUR CONTROLS"), then the stick is yours with the target in the gunsight and the heat-seeker locked. The whole run takes 30 to 60 s. Not in a jet? A civil plane swaps to a Viper on the spot; from a car, on foot or as a hero you become a Viper 4 km behind the target. Slow targets get a weaving slot; targets under 60 m above ground offer RAM IT instead. The "breath" beat holds 0.15 s at 10 percent speed when the pipper first settles. Every kill within 10 s of the handover offers HIT PLANE CAM, and your kill tally is saved.
- **PC:** L = shoot down / cancel; V cycles candidates; stick input over 30 percent hands control back.
- **Gamepad:** D-pad left = shoot down / cancel; hold = next candidate.
- **Phone:** r1 button labelled with target type and distance (CANCEL while running, long press = next); map sky-plane card "Shoot down".
- **Video-maker commands:** `shootdown nearest` · `shootdown 3` · `shootdown off` · `shootdown nearest with wraith` · `shootdown nearest slot 400` · `shootdown setup`. Recipe: `fly wraith agl 1800 speed 900 kmh; wait 1; shootdown nearest; wait 45; trigger 2.5; wait 2; watch hit`.

### Jet weapons `P03`
The cannon is a buzz-saw of glowing tracers with a lead pip on the gunsight that slides ahead of the target; sparks walk across a wing until panels peel off and an engine catches fire. Heat-seekers growl while they look and hold a steady tone when locked. Rocket pods ripple 19 rockets in under two seconds. Bombs show an impact line (CCIP); cluster bombs carpet a highway; flares fan out like burning wings. Every hit damages the part it hits: engines burn at 35 percent and tear off at 100, a wing segment at 100 breaks the joint inboard of it, tail parts come off, a fuselage breaks in two, and total damage past 250 percent explodes the plane. A sky plane that breaks a wing or tail starts a death roll. A seeker that loses its target re-acquires the hottest thing in its cone: a burning wreck, an engine fire, an afterburning jet. Missed missiles curve away and blow up something nobody aimed at. Hold H 1 s in a Hammerhead for angel wings.
- **PC:** J / left mouse fire · I / right mouse alt (hold to lock, bomb cam) · [ ] / wheel / hold Z pick · H flares.
- **Gamepad:** FIRE, ALT, WHEEL, SPECIAL2 flares.
- **Phone:** FIRE, ALT, WEAPON chip; r2 FLARES (long-press = angel wings).
- **Video-maker commands:** `jetweapons setup` · `weapon cannon` · `weapon aam` · `weapon bomb` · `trigger 2` · `trigger alt 1.2` then `trigger tap` · `flares` · `flares wings` · `bombcam` · `planedamage engine2 40` · `planedamage list`.

### Busy skies `P04`
The sky is never empty: hundreds of airliners, jumbos, private jets, prop planes and fighter pairs fly real routes between airports. Only the nearest few render as real planes (6 / 10 / 14 on low / medium / high); out to 25 km they are instanced lookalikes with blinking strobes, and beyond that they exist as cheap data that still appears on the map. Open the map and every plane carries a flight number, destination and passenger count ("SW 214 · to Cloud Atoll · 168 on board"). Tap one, 2 km or 40 km away, for Shoot down, Ram it, Watch it, Nuke, Turret or Board. Arrivals queue on final, land, taxi and park; if you block the runway they go around over your roof. A hit plane in a dense corridor rains wreckage into the one behind: a mid-air chain up to 3 planes deep, announced on a news ticker ("BREAKING · SW 214 down"). The god menu sets density: Off, Light, Normal, Busy, Holiday rush.
- **PC / Gamepad / Phone:** look at a plane and press L, or open the map (N / MAP / phone MAP) and tap a plane; nothing new to hold.
- **Video-maker commands:** `traffic` · `traffic count` · `traffic density 2` · `traffic route 12` · `traffic block` · `traffic goaround` · `board nearest` · `board 12`. Recipe: `fly jumbo agl 1800; traffic density 3; wait 3; nuke nearest; watch nuke`.

### Helicopters `P05`
Mantis (attack, with a chin gun that swings where you look), Atlas (twin-rotor transport with a ramp) and Skyline 4 (news chopper). They hover with a deep thudding rotor, lean into a strafe and kick a ring of dust or spray beneath them. Stick centred holds a hover. When hit they spin out: lose the tail rotor and the machine whirls toward the ground, smoking at 30 percent control. A rotor that touches anything shears its blades off: each becomes a spinning 60 kg slicer that cuts through lampposts, signs and car roofs for 2 s. Skyline's NEWS CAM turns your camera into a gimbal with a "LIVE · BREAKING" lower-third and a ticker of recent destruction. Atlas's ramp drops crates and cars. Boost is a 3 s nose-down dash.
- **PC:** W/S/A/D cyclic, Q/E yaw, Space collective up, Ctrl down, Shift boost, G ramp or NEWS CAM, F exit when landed.
- **Gamepad:** left stick cyclic, right stick yaw, triggers collective, BOOST dash, SPECIAL1 ramp / NEWS CAM.
- **Phone:** r1 UP, r2 DOWN, r3 and r4 yaw, r5 BOOST, r6 RAMP / NEWS CAM.
- **Video-maker commands:** `heli mantis agl 120 over city` · `hover` · `dash` · `tailrotor off` · `rotor strike` · `newscam on`.

### Bomber runs `P06`
The Stormcrow B-12 arrives low and heavy with two Viper escorts, opens its bay and walks bombs down a line you draw. Call it from the god menu (Airstrikes, Call a bomber) or the map: drag from start to end (300 to 2,500 m). Altitude is 900 m above the highest ground, speed 200 m/s, one bomb every 0.15 s at 30 m spacing (up to 60). BOMBER CAM films the approach, the bay, the walk of impacts in slow-mo and the aftermath. The last bomb of every run is a dud that sticks in the road and goes off 8 s later. Shoot the bomber down mid-run and a full-bay crash detonates every remaining bomb. Runs over harbours flood and split ships; a carrier-deck hit sets off its parked jets. Option `incendiary` leaves every impact burning. Become the bomber and drop the bombs yourself.
- **PC:** Tab god menu, Airstrikes, "Call a bomber", drag on the map. As the bomber: I / right mouse = bay, hold J = drop.
- **Gamepad:** GOD menu, map cursor with the left stick, FIRE sets start then end; ALT bay.
- **Phone:** menu, GOD, Airstrikes, drag with one finger; r1 BAY, r2 BOMBER CAM.
- **Video-maker commands:** `bomber run downtown heading 90 length 1200` · `bomber run downtown low incendiary` · `bombercam off` · `bomber cancel`.

### More aircraft `P07`
Six machines with their own toys. The Packhorse opens its rear ramp in 2 s; J drops the next item, holding dumps all, one per 0.5 s, and [ ] picks cars, crates, cows or barrels. The Marigold airship has 8 gas cells: a hit by anything hot ignites one and fire races along the envelope every 0.75 s, the skin peels to a glowing frame and the blimp sags tail-first onto what is below; storms make airships lightning magnets. The Gullwing seaplane lands on any water on its floats. The Leviathan flying boat touches down in a wall of spray and lights its eight engines one by one when it crashes. Thermal 3 and the Paraglider ride rising air over sunlit slopes and city roofs. All appear in traffic: Packhorse 4 percent, one slow airship per 20 km, seaplanes over lakes.
- **PC:** plane controls; Packhorse I = ramp, J = drop, [ ] = cargo; airship W/S elevator, A/D yaw, Space vent/ballast up, Ctrl down; paraglider F launches from an edge.
- **Gamepad:** ALT ramp, FIRE drop, WHEEL cargo kind; UP/DOWN airship ballast and vent.
- **Phone:** Packhorse r1 RAMP, r2 DROP, r3 CARGO; Marigold r1 UP, r2 DOWN; paraglider r1 FLARE.
- **Video-maker commands:** `fly cargo agl 500 over city speed 70` · `ramp open` · `cargo cars` · `drop all` · `airship agl 300` · `fly seaplane` · `fly flyingboat` · `fly glider` · `paraglide`.

### AI dogfights `P08`
Jets fight each other on their own: Red (Vipers and Hammerheads) against Blue (Wraiths and Vipers) turn circles in the sky with contrails, flares and missiles. Missiles that miss keep flying and find something else: an airliner crossing the fight, a village, a bridge. Shot-down jets fall burning and pilots eject. A burning AI jet with an enemy on its tail turns into a ram 25 percent of the time. Spawn size is 2v2 / 3v3 / 4v4 by quality (6v6 by choice on high), starting 6 km apart at 1,500 to 3,500 m. You are neutral until you damage a jet; then the other team adopts you. DOGFIGHT CAM picks the best chase, cuts to the falling jet on a kill and then the next pair. Fights last 40 to 120 s and never follow you across the world.
- **PC:** Tab, Chaos, "Dogfight here" and pick 2v2 / 4v4 / 6v6; shoot an enemy or tap the toast "Join Red / Join Blue"; V in the cam = next pair.
- **Gamepad:** GOD, Chaos, Dogfight; CAM cycles into DOGFIGHT CAM; SPECIAL2 next pair.
- **Phone:** menu, GOD, Chaos, Dogfight; top-bar chip DOGFIGHT CAM.
- **Video-maker commands:** `dogfight here size 4` · `dogfight join red` · `dogfight cam on` · `dogfight next` · `dogfight end`. Recipe: `day; fly viper agl 2500; dogfight here size 4; dogfight cam on; wait 60`.

### Weapon wheel and loadouts: car missiles `X02`
Any car becomes a missile truck: pick a launcher on the wheel and a four-tube rack unfolds from the roof. Homing locks onto cars, trucks, buildings, ships and low planes (1.5 km ground, 4 km air and ships, 25 degree cone, 0.8 s); the box goes from red (seeking) to solid (locked) to flashing white (in flight). Salvo ripples 8 rockets in 1.2 s across a 30 m ellipse and flips whole traffic jams. Bunker Buster launches one huge missile that climbs, tips over and dives through a roof, penetrating two floors before a 45 m blast, with a 1.5 s MISSILE CAM ride. Rear launch: hold B and fire, and the missile flips 180 degrees right above you and dives onto your chaser. Night salvo rockets burn in coral, mint and butter.
- **PC:** wheel / [ ] / hold Z; Homing: hold I to lock, J fire; Salvo: J; Bunker Buster: I marks, J launches; B + J rear launch.
- **Gamepad:** WHEEL picks, ALT lock or mark, FIRE launch, look-back + FIRE rear launch.
- **Phone:** WEAPON chip picks, ALT lock or mark, FIRE launches; tap a lock box to lock it.
- **Video-maker commands:** `weapon carSalvo` · `aim nearest car` · `trigger tap` · `rearlaunch` · `bustercam off`. Recipe: `car; teleport highway; gas 6; weapon carSalvo; aim nearest car; trigger tap; slowmo 0.4 2`.

### Guns `X03`
Guns you can hold down forever. Twin MGs pop out of a car's hood; the minigun on foot whirs up half a second, then pours orange tracers while brass casings (256 pooled) rain and bounce. Rounds spark on metal, puff dust on concrete, shatter glass, splash on water and leave 30 s bullet holes. Barrels glow orange when hot, lock for 1.5 s at full heat. Hold the trigger on a fuel tanker and it leaks, burns, then goes up. Grazing hits under 20 degrees ricochet with a whine and 30 percent carry on, and 3 s of fire on one concrete spot punches a hole through a wall. Walking speed drops to 60 percent while the minigun fires.
- **PC:** J / left mouse fire (hold); I / right mouse zoom or spin-up; wheel / [ ] / Z pick.
- **Gamepad:** FIRE hold, ALT zoom or spin-up, WHEEL.
- **Phone:** FIRE hold (auto), ALT spin-up, WEAPON chip.
- **Video-maker commands:** `weapon twinMg|minigun|mg` · `trigger 6` · `trigger alt 0.6` then `trigger 4` · `aim nearest building`.

### Bombs and explosives `X04`
Sticky bombs stick to a bus, a pillar, a cow or an airliner's belly and blink until you detonate. C4: place up to 10 charges anywhere (in a car it drops under you, in a plane it falls) then press once for a ripple 0.08 s apart. Timed bombs tick for 5 s with an accelerating beep, mines arm in 1.5 s and fling anything that rolls over them, and barrels stack up to 64. Throw from a car window at 120 km/h or drop from a plane: everything inherits your speed. 20 percent of shot barrels blow their lid and fly up to 60 m on a jet of flame, exploding wherever they land. Detonating 5 or more charges at once triggers a 0.3x CHAIN CAM that cuts from charge to charge.
- **PC:** wheel / [ ] / Z pick; J throw or place (hold = longer throw); I = detonate all.
- **Gamepad:** FIRE throw or place, ALT detonate, WHEEL.
- **Phone:** FIRE (hold for a longer throw), ALT = DETONATE (relabels while charges exist), counter "C4 7/10" on the chip.
- **Video-maker commands:** `weapon stickyBomb|c4|timedBomb|mine|grenadeLauncher` · `place c4 6` · `detonate` · `charges` · `barrels pyramid` · `chaincam on`. Recipe: `car; teleport highway; place c4 6; gas 4; wait 3; detonate`.

### Airstrikes and artillery `X05`
Point at something and call down the sky. The designator paints a red dot (range 3 km). Cruise missiles come in 50 m above the terrain from 6 km out, pop up at 2 km and dive one after another. Artillery whistles in from an unseen battery: a white-smoke ranging round ("Splash, over"), then a shell every 0.5 s walks 24 shells down a street over 12 s, each on a visible 65 degree dive. Carpet calls a bomber run. The Sky Lance, an orbital bunker buster (one per 20 s), draws a white line from the top of the sky in 4 s and detonates 30 m deep: the ground bulges into a 120 m dome that lifts cars, then bursts. A shell within 60 m of you flashes DANGER CLOSE and still comes. STRIKE CAM picks the angle and slows the key impact.
- **PC:** wheel, Tools, designator; hold I = laser on; [ ] = strike type (Cruise / Artillery / Carpet / Sky Lance); J confirms. Or Tab, Airstrikes, "on the map"; on the map, draw a line and tap "Artillery".
- **Gamepad:** WHEEL, designator; ALT hold laser; WHEEL tap = type; FIRE confirm.
- **Phone:** WEAPON chip, designator; hold ALT laser; tap the chip for type; FIRE confirm; or menu, GOD, Airstrikes.
- **Video-maker commands:** `strike artillery here heading 90 length 600` · `strike cruise <place>` · `strike lance <place>` · `strikecam on|off` · `laser on`. Recipe: `car; teleport downtown; laser on; strike artillery here heading 90 length 600; wait 14; replay`.

### Doomsday weapons `X06`
Six weapons that end neighbourhoods. The nuke (silo, a jet's nuke bomb, the handheld Sunbreaker, or any map point) is a white-out flash, a 240 m fireball, a shock ring racing out to 3.5 km at 420 to 340 m/s, a mushroom cloud to 6 km, an EMP that kills lights and engines within 3 km for 20 s, and a ring of fires; planes within about 1.8 km of the blast break up. The Sunbreaker is the smaller version (90 m fireball, ring to 1.2 km). The orbital laser is a 20 m column you sweep for 6 s along a path, carving a molten trench. The black hole drags everything within 250 m into a spinning knot for 6 s, then bursts it back out. The gravity bomb floats everything within 300 m for 10 s, then slams it down. The freeze bomb locks everything within 120 m into ice for 8 s; frozen things shatter if struck. The tornado launcher plants a funnel where it lands. Freeze-then-nuke shatters every frozen car and person.
- **PC:** wheel / Z, Doomsday page; J fires; hold I previews the blast radius; laser: hold J up to 6 s and sweep; or Tab, Doomsday, "at crosshair" / "on the map".
- **Gamepad:** WHEEL, Doomsday; ALT preview; FIRE fires; hold to steer the laser with the right stick.
- **Phone:** WEAPON chip long-press, Doomsday; FIRE hold for the laser and drag to steer; menu, GOD, Doomsday for the map.
- **Video-maker commands:** `doomsday nuke|sunbreaker|laser|blackhole|gravity|freeze|tornado <place | here | crosshair>` · `laser path <place> to <place>`. Recipe: `car; teleport downtown; doomsday freeze here; wait 2; doomsday sunbreaker here`.

### Gravity gun `X07`
A humming cyan beam picks up anything with a body: a parked car, a bus, a burning wing, a cow, a person, even a low airliner. Reach is 60 m on foot, 90 m as the hero and 120 m from a helicopter. The object hangs in front of you swaying with its weight (a hatchback snaps into place, a truck swings like a wrecking ball), spins on demand, and on FIRE leaves at up to 600 km/h with a sonic crack when fully charged (hold up to 2 s). A charged car punches through a building's ground floor. A grabbed intact airliner under 400 m stops flying: engines scream, it hangs from your beam, and you can throw a 70-tonne plane.
- **PC:** wheel / Z, Tools, Gravity gun; hold I = beam; wheel or [ ] = distance 4 to 40 m; Shift = spin; J = throw (hold = charge); release I = drop.
- **Gamepad:** ALT hold beam, FIRE throw, D-pad up/down distance, BOOST spin.
- **Phone:** ALT hold (slide thumb for distance), FIRE throw, SPIN button appears while holding.
- **Video-maker commands:** `weapon gravityGun` · `grab nearest truck` · `grab #12` · `hold distance 20` · `spin on` · `throw at nearest building charge 2` · `drop`.

### Weird weapons `X08`
Ragdoll cannon (2 shots/s, screaming flailing people at 30 to 90 m/s), car launcher (a random car per shot, 5 per second held), cow catapult (high mooing arcs), bubble gun (soap bubbles that wrap whatever they touch and lift it for 8 s, then pop) and the size ray (grow x2 or shrink x0.5 per zap, 0.1x to 12x). Zaps stack: three grow zaps make a 20 m cow weighing up to 400 t that crushes cars when it topples. Shrink a sky plane to 1/10 and a car can ram it out of the air; grow it back mid-fall and a full-size jumbo lands on whatever is below.
- **PC:** wheel / Z, Weird page; J fires (hold = auto); I = charge / arc preview / toggle grow-shrink.
- **Gamepad:** FIRE, ALT, WHEEL.
- **Phone:** FIRE, ALT (shows GROW / SHRINK), WEAPON chip.
- **Video-maker commands:** `weapon ragdollCannon|carLauncher|cowCatapult|bubbleGun|sizeRay` · `bubble nearest car` · `size grow nearest cow times 3` · `size #12 0.1`.

### Car cannon `Y01`
The Skyshot Cannon: a 40 m brass-and-steel barrel on a turntable with a ramp into its breech. Drive up the ramp and the breech slams shut. Pick any target up to 15 km away on the map: the barrel swings and lifts, a klaxon counts 3-2-1 and you fly a ballistic arc across the world with a smoke trail, landing within 10 m of the target. Two cannons stand in the city park and at the airport, and up to 3 more can be placed on flat ground. Ammo: you (default), random cars, a bus, a cow or a fuel tanker. Hold FIRE for the car rain salvo: 6 random cars 0.6 s apart across a 60 m circle. The absurd setting fires straight up to 30 km. CANNON CAM slows to 0.3x at the apex and swings to a side view of the world below.
- **PC:** F near the cannon = load; click a target on the map; [ ] ammo; J fire (hold = salvo); I = flat / high arc.
- **Gamepad:** INTERACT load, left stick moves the map cursor, FIRE fire (hold = salvo), WHEEL ammo, ALT arc.
- **Phone:** F load, tap the map target, FIRE (hold = salvo), WEAPON chip ammo, ALT arc.
- **Video-maker commands:** `cannon park` · `cannon fire at concert high` · `cannon fire at <place> ammo tanker salvo` · `cannoncam on|off`.

### Jumbo formation `Y11`
Pick a target and up to twenty jumbos appear on the horizon in perfect formation (line abreast, V, 5x4 wall, column or diamond; 20 on high, 12 on medium, 8 on low), landing lights on and flying low. Two kilometres out the formation breaks into individual dives that hit 0.4 s apart, leader first. Flyby mode passes 150 m overhead instead. Board the leader (LEAD IT) and all nineteen follow your every move as wingmen. Shoot one jumbo in a tight formation and its debris hits its neighbours, so one missile can take down half the wall. FORMATION CAM runs head-on, leader cockpit, side track, then a wide impact shot with slow-mo.
- **PC:** Tab, Spawn, Spectacle, Jumbo formation; choose shape, count and target (crosshair, map tap, place, or "me"); dock buttons FORMATION CAM and LEAD IT.
- **Gamepad:** GOD, Spawn, Spectacle, Formation; FIRE confirms target; SPECIAL1 = LEAD IT.
- **Phone:** menu, GOD, Spawn, Spectacle, Formation, tap the map; chip FORMATION CAM; LEAD IT in the context slot.
- **Video-maker commands:** `formation 20 jumbo wall at downtown in 30` · `formation 12 jets v at me flyby` · `formation lead` · `formationcam on` · `formation cancel`.

### Ship fleet and sea lanes `SH01`
The seas are alive: a 300 m container ship crawls along the horizon with 1,900 boxes, a white ferry crosses to an island, a navy superyacht anchors off the marina with a party on its pool deck, a trawler drags nets under gulls. At night the liner is a city of 2,000 lit windows and every ship shows red, green and white navigation lights. Lanes run per 8 km sea cell, about 24 ships within 12 km (12 on phone): ferries, yachts, trawlers and speedboats near coasts; container ships, tankers and liners in open water; a carrier in one of three cells. Near ships ride waves (heave, pitch, roll), so cars, planes and debris hit them like a moving cliff. Crossing ships slow to 30 percent and blow a long horn.
- **PC:** Tab, Spawn, Ships (U repeats the last at the crosshair); Tab, Teleport, "Superyacht anchorage", "Container lane", "Tanker lane", "Ferry crossing"; N map shows ships as hull icons.
- **Gamepad:** GOD, Spawn, Ships; MAP shows traffic.
- **Phone:** menu, GOD, Spawn, Ships (tap a card to place it on the sea in front of you).
- **Video-maker commands:** `ships` · `ship spawn liner ahead 800 heading e speed 18` · `ship lineup` · `ships traffic off|on|dense` · `ship look nearest`.

### Drive any ship `SH02`
Board any ship (F at a boarding point, or Become, Ship). Small boats: W gas, S brake and reverse, A/D steer, Shift turbo; the bow lifts, the hull climbs onto the plane and skips the swells. Big ships use an engine telegraph (FULL ASTERN to FULL AHEAD); hold Shift for OVERDRIVE (thrust x4, black funnel smoke). A tanker takes 180 s to reach 90 percent speed and 1,100 m to stop. Anchor (1) pivots the ship round its chain, which parts above 12 m/s. Ram other ships, plough a liner up a beach until it heels over in the sand (HUD shows BEACHED), crash into a harbour. Every hull floats on real buoyancy, pitches into waves, heels in turns and leaves a Kelvin wake visible from the air. C cycles chase, bridge, bow, orbit and top-down cameras.
- **PC:** W/S telegraph (hold = repeat), A/D rudder, Space crash stop, Shift overdrive, H horn, 1 anchor, C camera, X explode, F exit, R reset.
- **Gamepad:** left stick rudder, UP/DOWN telegraph, BOOST overdrive, SPECIAL1 anchor, SPECIAL2 horn, INTERACT exit.
- **Phone:** drive stick (vertical gas or telegraph, horizontal rudder); right column HORN, ANCHOR, BOOST, SINK, EXIT; telegraph gauge beside the stick.
- **Video-maker commands:** `ship tanker heading 90` · `telegraph full` · `overdrive on` · `rudder 20` · `course 270` · `anchor drop` · `horn 3` · `ship ram nearest` · `beach nearest`.

### Ship damage, flooding and the sinking-liner split `SH03`
Ships die like ships. A hole below the waterline floods compartment by compartment, spilling over bulkheads; the bow settles and the ship lists. The stern rises until the propellers hang in the air, lights flicker, people run uphill and jump. The hull groans at 80 percent of its bending strength and snaps at 100, usually between the funnels; the stern slams down, fills, rises vertical, hangs 20 to 40 s and slides under while the bow dives away. A whirlpool spins where a piece over 20,000 t went down (25 s, pulling in lifeboats, containers and jet skis); 6 to 10 s later a boiler blast domes the water. Tankers burn instead: a holed tank leaks burning oil patches (up to 24) around the hull. Lifeboats (liner 20, ferry 12) swing out and motor away firing red flares. Up to 4 pieces per ship.
- **PC:** X explode (engine room), 2 SCUTTLE (slow sink), 3 SPLIT (force the break), 4 ABANDON SHIP.
- **Gamepad:** SPECIAL3 = scuttle (hold 1 s = split); abandon in the god menu.
- **Phone:** right column SINK (tap = scuttle, long-press = split); Abandon ship in menu, GOD, Ships.
- **Video-maker commands:** `ship scuttle` · `ship split now` · `ship hole mid port` · `ship explode tanks` · `ship fire aft` · `abandon ship` · `sinkspeed 6`. Scene: `night; weather clear; ship liner at sea heading w speed 18; ship scuttle; cam orbit; wait 50; slowmo 0.3; wait 20; cam chase`.

### Massive ships `SH04`
Ships so big they are places. Colossus Aurelia's horn (H) is a 4 s MEGAHORN audible from 10 km that rattles the camera within 1 km and shatters windows within 300 m; a scuttle breaks it twice into 3 pieces with 3 whirlpools, the big one pulling in ships under 5,000 t. On Dominion, board a parked jet (F), it auto-taxis 3 s to a catapult, and pushing the throttle to full flings it off the bow: 2.5 s stroke to 75 m/s relative to the deck, about 3 g, steam along the track, crew pointing. "Launch all" sends 6 jets off from 4 catapults, 2 every 8 s, forming a vee 1 km ahead; "Carrier strike" sends the vee to crash into or bomb a place. A hit within 15 m or a fire on the deck ignites parked jets one by one every 1 to 3 s. Driftcity carries a 1,200 m runway, 30 towers from 60 to 300 m, and topples them when it splits.
- **PC:** Tab, Spawn, Ships, Mega-liner / Supercarrier; Tab, Teleport, "Dominion (deck)", "Dominion (approach)", "Colossus Aurelia", "Driftcity"; F by a deck jet = board; throttle to full on the catapult = launch; H = MEGAHORN.
- **Gamepad:** as ships; INTERACT boards a jet; full throttle on the catapult launches.
- **Phone:** interact reads JET on the deck; slider to full = launch (plus a LAUNCH chip); "Launch all" and "Carrier strike" in menu, GOD, Ships.
- **Video-maker commands:** `ship megaliner` · `ship supercarrier at sea heading n speed 30` · `megahorn` · `carrier launch 6 wraith` · `carrier strike downtown` · `carrier defence on` · `jet catapult` · `teleport driftcity`.

### Planes vs ships `SH05`
Fly a jumbo low across the sea into a cruise liner: the nose hits the upper decks, a fireball blows out the far side, cushions and paper spill, burning wreckage lands on the pool deck and the liner heels 3 to 8 degrees. A superstructure hit hard enough loses its collider for 1.5 s and the plane punches through keeping 50 to 70 percent of its speed, trailing cushions. Land on the carrier: lower the gear (G), the tail hook drops automatically within 3 km, follow the orange meatball down a 3.5 degree glideslope and catch a wire (4 wires at 55 / 70 / 85 / 100 m) to stop in 90 to 120 m while the ship sails on. Miss and you bolter on full throttle; above 90 m/s relative the wire snaps and whips across the deck through parked jets. Bomb a container ship and its stacks avalanche into the sea: loose floating containers, and 1 in 40 bursts into 1,500 rubber ducks.
- **PC:** fly as usual; N map, tap a ship, RAM (autopilot dives into the aim point) or LAND.
- **Gamepad:** as planes; MAP, ship, RAM.
- **Phone:** menu, MAP, ship card, RAM or LAND.
- **Video-maker commands:** `ram ship nearest aim bridge` · `land carrier` · `shoot ship nearest` · `ship spill` · `ship ducks`. Scene: `day; ship liner at sea heading e speed 15; fly jumbo over sea agl 35 speed 120; ram ship nearest aim bridge; cam chase; wait 9; slowmo 0.3`.

### Balloon fiestas and air shows `Y14`
At dawn sixty hot-air balloons inflate on a meadow, burners roaring, among them a 40 m cow ("Moo Moo"), and lift off in waves of 10 every 20 s, drifting different ways at different heights (200 to 1,500 m). At night they stand tethered and glow, burners pulsing together. Fly through them: envelopes pierce and deflate into streamers, a burner ignites one in 3 s and fire jumps to envelopes within 25 m, propane tanks explode, and a balloon swallowed by an engine ("balloon ingested") sets it on fire. Two air show teams fly a 6 to 8 minute loop: "Daisy Chain" (5 prop trainers) and "Sunburst Nine" (9 Vipers) with a diamond pass at 60 m, formation loop, smoke heart pierced by an arrow, bomb-burst, opposition pass at 15 m over the crowd and a 400 m wall-of-fire finale. Hold within 150 m behind the lead for 3 s and you auto-JOIN the left-wing slot with smoke on.
- **PC:** Tab, Teleport, "Sunrise Balloon Fiesta" or "Air show (city beach)"; Tab, Spawn, Sky show; N map, team card, JOIN; strong stick input leaves.
- **Gamepad:** GOD, Teleport / Spawn; auto-JOIN or MAP, team card, JOIN.
- **Phone:** menu, GOD, Sky show; a JOIN chip appears in the top bar near a lead.
- **Video-maker commands:** `balloons ascend` · `balloons glow` · `balloon fire nearest` · `airshow sunburst here show heart` · `airshow join` · `pyro` · `watch airshow`.

## Scenarios: air, sea & weapons

### 1. SHOOT DOWN a jumbo with a fighter
1. Teleport to the start airport and press F next to a parked Viper to board it; take off with full throttle (afterburner lights past 92 percent).
2. Climb to about 1,800 m, look at a jumbo until the diamond appears ("INTERCEPT · Jumbo"), press L (pad: D-pad left).
3. Let the autopilot run: afterburner pursuit, a wide turn, speed brake out, slide into the slot 250 m behind it.
4. Letterbox bars and slow-motion frame the jumbo in the lens; then "YOUR CONTROLS". Hold J for two seconds of cannon.
5. An engine bursts into flame, the wing folds away and the jumbo starts a death roll. The "SPLASH ONE" callout appears and HIT PLANE CAM is offered.

### 2. Ram a cruise liner with a jumbo
1. `ship spawn liner ahead 800 heading e speed 15`, then `fly jumbo over sea agl 35 speed 120`.
2. Open the map (N), tap the liner and tap RAM, or type `ram ship nearest aim bridge`.
3. The autopilot dives into the upper decks and the camera chases.
4. The nose punches into the superstructure, a fireball blows out the far side, cushions and paper spill, and the liner heels 3 to 8 degrees with fires riding on the pool deck.

### 3. Split a ship like a sinking liner
1. At night, spawn the liner at sea (`ship liner at sea heading w speed 18`) and board it with F.
2. Press 2 to SCUTTLE. The bow settles, the ship lists, people run uphill.
3. Switch to the orbit camera with C. When the hull groans (creaks, shake), drop into slow motion.
4. The liner snaps between the funnels, the stern slams down, rises vertical and hangs against the stars before sliding under. A whirlpool spins and a boiler blast domes the water. Drive a jet ski into the whirlpool and get sucked in.

### 4. Dogfight where missed shots take down airliners
1. `day; fly viper agl 2500; dogfight here size 4; dogfight cam on`.
2. Watch Red and Blue jets turn circles with contrails; pop flares with H if a missile tracks you.
3. A Wraith's missile gets spoofed by flares, curls away and slams into an airliner on approach below.
4. A burning jet turns into its attacker (the last stand) or its pilot ejects and the empty jet flies on until it hits a tower, with the cam cutting to the impact.

### 5. Nuke from a bomber
1. Hold F next to a Hammerhead and board it; take off and climb.
2. Choose the Doomsday page on the wheel (hold Z), pick Nuke, and hold I to preview the blast radius on the ground.
3. Press J over downtown: the nuke drops with your speed.
4. White-out flash, 240 m fireball, a shock ring racing to 3.5 km, a mushroom cloud to 6 km, then an EMP: every light and engine within 3 km cuts out for 20 s and the ring of fires burns.

### 6. Draw a line, bomb a boulevard
1. Tab god menu, Airstrikes, "Call a bomber"; on the map drag a line down the main boulevard (or `bomber run downtown heading 90 length 1200`).
2. BOMBER CAM films the Stormcrow skimming in with two Viper escorts, the bay doors opening, the bomb string tumbling out.
3. Explosions walk 1.2 km toward the camera in slow motion, windows bursting in a wave.
4. Seconds later the dud last bomb, stuck nose-first in the road, goes off while the camera is close.

### 7. Land on the carrier
1. Spawn the supercarrier at sea (`ship supercarrier at sea heading n speed 30`), board a Wraith and take off from an airport.
2. Lower the gear with G; the tail hook drops within 3 km. Or type `land carrier` for the approach assist.
3. Follow the orange meatball on a 3.5 degree glideslope and slam onto the deck; catch a wire and stop in 100 m while the ship sails on.
4. Come in over 90 m/s relative and the wire snaps and whips across the parked jets. Then order `carrier launch 6` and watch six jets catapult past you and form a vee.

### 8. Cargo plane car rain
1. `fly cargo agl 500 over city speed 70`, then `cargo cars`.
2. Press I to open the ramp (2 s), then hold J to dump all.
3. Cars tumble out one per 0.5 s and rain onto the streets, cars piling in rolling impacts.
4. `cam orbit` to watch the pile settle.

### 9. Freeze a block, then smash it
1. Go downtown on foot or by car (`teleport downtown`).
2. Wheel, Doomsday, Freeze bomb; press J. Everything within 120 m locks into ice mid-motion, including cars mid-flip and people mid-step.
3. Switch to the Sunbreaker (`doomsday sunbreaker here`) and fire.
4. Every frozen car and person shatters into ice shards; the shock ring rolls through the block.

### 10. Formation of jumbos into downtown
1. At sunset, `formation 20 jumbo wall at downtown in 30`.
2. FORMATION CAM opens head-on: a 5x4 wall of jumbos fills the sky, then cuts to the leader's cockpit.
3. Tap LEAD IT to board the leader and tilt down: all nineteen follow your dive. Or shoot one jumbo in the wall and watch debris take out its neighbours.
4. Two kilometres out they break into dives and hit 0.4 s apart in a rolling chain of fireballs.

### 11. Fire yourself across the map
1. Walk or drive up the ramp of the Skyshot Cannon in the city park (F = load); the breech slams shut.
2. The map opens; tap the beach concert 3 km away and press J. The barrel swings and a klaxon counts 3-2-1.
3. BOOM: you fly the arc with a smoke trail; at the apex the cam goes 0.3x and swings to a side view, then a ground camera watches you dive.
4. You land within 10 m of the stage. Hold J instead to rain six random cars on a 60 m circle.

### 12. Balloon fiesta fly-through
1. At dawn, Tab, Teleport, "Sunrise Balloon Fiesta" and `balloons ascend`.
2. Take a jumbo (`fly jumbo agl 300 over fiesta`) and fly straight into the rising balloons.
3. Envelopes shred into streamers; one ignites, fire jumps to the next, a balloon gets sucked into engine 3 and it bursts into flame.
4. Burning balloons fall and propane tanks explode on the ground.

## Known quirks (air, sea & weapons)
- Planes used to fly with their landing gear down for the whole flight, and their left turns banked to the right. Both are fixed.
- The ram autopilot used to roll jets endlessly instead of flying to the target. Fixed.
- A sky airliner that is rolling down a runway will not plough into your car: it brakes instead. Park on the runway and arrivals go around over your roof.
- The jet blast throws loose cars and debris but leaves still-bolted props alone; those only react to explosions.
- Crossing Mach 1 below 200 m above ground triggers a slow-motion toast with shake.
- The Wraith is hard to lock onto (3x longer) and flies without nav lights at night, so it hides well against its own AI team.
- A missile that loses its target re-acquires anything hot, including a burning wreck or a rival jet's afterburner.
- Far wrecks freeze in place until you come within about 220 m, so a plane that crashed on the other side of the map waits for you.

## Kestrel, the ki hero

Kestrel is an original anime-style martial artist: dark-teal hair swept back (it never turns golden or spiky, it only floats and glows), a sleeveless charcoal top with a coral sash, white-wrapped forearms, loose sand trousers. Become him from the god menu at any moment (driving at 200 km/h, flying a jumbo at 3 km, falling out of a cabin) and you appear right there, at the same height. He has no health and no cooldowns: nothing is gated. Blasts push him, never hurt him. Press R and he stays the hero, hovering 2 m above the nearest road.

**His forms.** Base (white-gold aura), Ascend Gold, Ascend Blue and Ascend Violet. Speed / damage / effect-size multipliers: base 1 / 1 / 1, Gold 1.5 / 1.6 / 1.3, Blue 2.2 / 2.5 / 1.7, Violet 3.5 / 4 / 2.2. Every power below reads the multiplier at the moment you use it.

**Every power**

| Power | PC | Gamepad | Phone | What it does |
|---|---|---|---|---|
| Walk / run / jump | WASD, Shift, Space | left stick | walk stick | Walk 7 m/s, run 16 m/s, jump 9 m/s |
| Fly | hold Space 0.25 s in the air, mouse look, Ctrl down | left stick, UP (RT) / DOWN (LT) | walk stick (toward the camera, pitch included), r1 UP, r5 DOWN | Hover, cruise 45 m/s, ceiling 12 km |
| Boost / dash | Shift, double-tap Shift | BOOST | r2 BOOST (double-tap = dash) | Boost 140 m/s, dash 420 m/s for 2.5 s; above 343 m/s a vapour cone and a sonic boom |
| Punch / ki blast | left mouse or J | FIRE | FIRE (hold = auto) | Punch within 3.5 m, otherwise a ki orb at 220 m/s (hold: 8 shots/s) |
| Nova Beam | hold right mouse or I, release | hold ALT, right stick steers | hold ALT, drag to sweep | Charge 0.4 to 2.5 s, then a beam up to 6 m thick and 3 km long |
| Ground pound | Q (in the air: dive slam) | SPECIAL1 | r3 SLAM when nothing is grabbable | A shock ring flips every car within 25 m |
| Grab / throw | E | BRAKE | r3 GRAB / THROW | Grab planes and ships, throw them |
| Puppet | G | HORN (L3) | POWER long-press, Puppet | Violet strings send a plane crashing into a target |
| Blink | V | SPECIAL2 | r4 BLINK | Teleport to where you look, up to 600 m |
| Forms | 1 / 2 / 3 | SPECIAL3 tap | r6 POWER tap | Gold, Blue, Violet (pressing the current key again powers down) |
| Aura burst | X | EXPLODE (Y) | the explosion button | The shock burst again, no form change |
| Sky Orb | hold 4 | hold SPECIAL3 | POWER long-press, Sky Orb, then hold FIRE | Gather a 100 m orb, throw it |
| Board / exit | F | INTERACT | context chip | Board planes, smash out of them |
| Camera | C | CAM | -- | Chase, far (40 m), shoulder |

**Against and inside planes.** Grab a jumbo by the wingtip and swing it round you like a hammer, throw it at a tower, drag it nose-first into a field, land on a wing at 900 km/h and punch engines off one by one. Aim at a plane and the soft lock snaps to the nearest engine. Or board it: punch through a window, tumble into the cabin, rip a wing off from inside, shove the yoke into a nosedive, then blink outside and finish it with a beam. Missed beams and blasts keep going, and anything they meet breaks up.

**Combos.** Jab, jab, hook, uppercut (launch), blink behind, hammer-fist into a crater. Hold fire for the Storm Rush (30 punches in 1.5 s). Ranks: CLEAN x4, BRUTAL x8, STORM x30.

### Ki hero `H01`
Kestrel stands in the street, crouches and launches with a crack and a ring of dust. In the air he hovers with legs trailing and banks into turns. Collisions are kinematic: below 60 m/s he slides along surfaces, above that he smashes through (damage radius 3 + v/40 m, keeping 70 % of his speed), so a dash through a tower leaves a hole and a dust burst on both sides. Hit the ground above 40 m/s and it is the superhero landing: a crater and a ring push of 10 + v/8 m. Above 200 m/s dust and leaves are torn up wherever he passes within 15 m of the ground and parked cars rock in his wake. The camera chases at 5 m (ground), 8 m (air), 14 m (boost) with FOV 62 to 84.
- **PC:** WASD, mouse look, Space/Ctrl, Shift boost, C camera. **Gamepad:** sticks + UP/DOWN/BOOST/FIRE. **Phone:** walk stick, drag to look, six slot buttons (UP, BOOST, GRAB, BLINK, DOWN, POWER).
- **Video-maker commands:** `hero`, `hero at downtown agl 600`, `hero fly to park speed 420`, `hero stop`, `hero dash 3`, `hero land`, `hero look nearest plane`, `hero punch nearest car`, `hero cam orbit`, `hero status`. Scene: `day; hero at downtown agl 1500; hero fly to park speed 420; wait 6; hero land`.

### Ki blasts & Nova Beam `H02`
Tap for ki orbs that leave alternating palms at 220 m/s, home 6 degrees per second inside an 8 degree cone and burst on impact, flipping cars and scattering people (pool of 48 live orbs, range 1.5 km). Hold right mouse and he drops into a low stance while light grows between his palms; release and a beam tears out 3 km. Below 70 % charge it stops at the first solid hit; above, it pierces buildings and keeps going. Steer it while it fires (up to 45 degrees per second) to cut a skyline in one stroke. A beam hitting a plane breaks the part it touches; a full-charge beam through a fuselage splits the plane in the middle. Where a full beam drags across the ground it leaves a glowing molten trench with small fires every 30 m. Fired into a volcano's crater, it answers with an eruption. The ground pound (25 m radius, dive slam up to 70 m) flips cars like pancakes.
- **PC:** LMB/J, hold RMB/I, Q. **Gamepad:** FIRE, ALT, SPECIAL1. **Phone:** FIRE, ALT, SLAM.
- **Video-maker commands:** `hero blast 12 at nearest car`, `hero beam charge 2.5 sweep right 70`, `hero pound`, `hero slam from 300`. Scene: `sunset; hero at downtown agl 120; hero look downtown; wait 1; hero beam charge 2.5 sweep right 70`.

### Rush combos `H03`
Tap fire near anything and Kestrel lunges at 70 m/s and chains hits: jab, jab, hook (1.6x), uppercut (2.5x, launching people 30 m/s, cars 24, trucks 14). Each hit freezes the world for a few frames (90 ms on the 4th, 160 ms on the hammer-fist) and pops an impact ring. Blink behind a launched target within 1.2 s and time slows to 0.35 for 0.5 s; hammer-fist drives it down at 80 m/s into a crater (radius 6 m). Hold fire 0.6 s for the Storm Rush: 30 hits in 1.5 s with ghost fists around the target, then a final 4x punch. An uppercut also lifts everything within 6 m of the target, so one launch throws a whole bus stop. It works on people, cars, trucks, planes, ships, buildings and volcanoes.
- **PC:** LMB/J rhythm, hold LMB = Storm Rush, Shift + fire = uppercut, V = blink behind, fire from above = hammer. **Gamepad:** FIRE, BOOST + FIRE, SPECIAL2. **Phone:** FIRE taps, hold FIRE, BLINK; combo counter above FIRE.
- **Video-maker commands:** `hero combo nearest car`, `hero uppercut <target>`, `hero rush <target>`, `hero hammer`. Scene: `day; hero at park agl 2; hero combo nearest car; wait 4; slowmo 0.4`.

### Ascend forms `H04`
Press 1, 2 or 3 and the world holds its breath: Kestrel clenches his fists, the camera drops into a low orbit, the ground cracks in his aura colour, 24 rocks rise and hang, then a shock ring bursts out (radius 30 / 45 / 70 m) that pushes cars, ragdolls the crowd and shatters windows. Gold takes 1.6 s (#ffd35a), Blue 2.0 s (#5cc8ff), Violet 2.6 s (#b06bff); powering down takes 0.6 s. Violet adds six lightning strikes on the nearest cars and props within 40 m. The forms are not timed: they stay until you change them, and R keeps the form. The world answers: under Gold dust and leaves drift upward, under Blue puddles ripple, under Violet a dark vortex of cloud forms 400 m above him.
- **PC:** 1/2/3, X = aura burst, any action after 0.5 s skips to the burst. **Gamepad:** SPECIAL3 tap, EXPLODE. **Phone:** POWER tap cycles base, gold, blue, violet; long-press for the radial.
- **Video-maker commands:** `hero form gold|blue|violet|base [fast]`. Scene: `dusk; hero at downtown agl 0; cam orbit; hero form gold; wait 3; hero form blue; wait 3; hero form violet`.

### Hero vs planes (and ships) `H05`
Catch a jumbo by its wingtip and it hangs from his hand, swinging round him as he circles (carry speed: prop 300, bizjet 200, airliner 140, jumbo 110 m/s). Throw it where you aim (jumbo 95 m/s, aim assist within 3 km), or dive while holding to drag it into the ground. Touch a plane's top at under 40 m/s to ride it: walk on the wings, punch an engine off its pylon, break a wing root and keep riding the falling wing, or punch through the fuselage. Ships can be lifted out of the sea (tankers 4 m/s up) and snapped in half.
**Puppet:** point at any plane (even one 40 km away picked on the map), point at a target (a tower, a stadium, a ship, the concert), and violet strings take it. The plane holds height until the glide slope reaches 14 degrees, dives at 1.3 times cruise and always connects. The camera rides behind it, cuts wide 1.5 s before impact in slow motion, holds 4 s on the fireball and returns to the hero. Up to 3 puppets at once; the strings snap back into his hand with a crack and his hand smokes.
- **PC:** E grab/throw, Ctrl dive, hold right mouse snap, G puppet (pick plane, G, aim, G), C toggles puppet cam, map N: plane card, Puppet. **Gamepad:** BRAKE, ALT, HORN (L3). **Phone:** GRAB/THROW, POWER long-press, Puppet, then tap a plane and a target; a "HERO" chip returns the camera.
- **Video-maker commands:** `puppet nearest to downtown`, `puppet nearest to downtown cam off`, `puppet spawn <type> to <target> in 5 from n`, `puppet list`, `puppet release`, `puppet cam on|off`; `hero grab nearest plane`, `hero throw at <target>`, `hero ride wing left`, `hero punch engine 2`. Scene: `day; hero at downtown agl 400; wait 1; puppet nearest to downtown; wait 25`.

### Inside the plane `H06`
Fly alongside an airliner, punch through a window and tumble into the cabin. Walk the aisle with real apparent gravity (speed x1.3, jump 5 m/s), then pick: smash out of the hull and get sucked into the sky, burst up through the roof (60 m/s), hold E 1.2 s at an over-wing window to rip the whole wing off, or walk to the cockpit and take the controls. A shoulder dash down the aisle above 9 m/s tears each seat row loose and piles them into the front bulkhead until the nose falls away. Hold E on a passenger while the plane breaks and Kestrel carries them out and sets them on the ground, where they cheer. Planes that are already broken can only be ridden.
- **PC:** F board / take controls, Q burst up (in the pilot seat: shove the yoke), hold E rip wing, V blink out. **Gamepad:** INTERACT, SPECIAL1, hold BRAKE, SPECIAL2. **Phone:** r1 BURST UP, r2 DASH, r3 RIP, r4 BLINK OUT, r5 CONTROLS.
- **Video-maker commands:** `hero board nearest`, `hero smash out`, `hero burst up`, `hero rip wing left`, `hero pilot`, `hero nosedive`, `hero blink out`, `hero bowl`.

### Sky Orb `H07`
Both hands to the sky. The sky dims to 55 % over 1.5 s, streetlights flicker, threads of light pour in from the ground, sea and clouds into a ball that swells from 20 m (1 s) to 100 m (4 s), 220 m in Violet. Throw it (60 accelerating to 90 m/s, up to 6 km) and it drifts down, pulling cars, people and planes within 600 m into orbit, then detonates on first contact: a dome 1.8x the orb radius (180 m), a shock ring to 400 m, a crater of 0.6x the dome. Time slows to 0.35 and the camera pulls back. Afterwards a circular hole is punched in the cloud layer and embers drift upward for 20 s. Thrown down a volcano's throat it causes a full paroxysm.
- **PC:** hold 4, aim, release; right mouse = drop it below you. **Gamepad:** hold SPECIAL3, ALT drops. **Phone:** POWER long-press, Sky Orb, hold FIRE.
- **Video-maker commands:** `hero orb charge 4 at downtown`, `hero orb drop`. Scene: `dusk; hero at downtown agl 500; hero look downtown; wait 1; hero orb charge 4 at downtown; wait 10` (film from `cam far`).

### Blink & speed moves `H08`
Blink: a soft crack and Kestrel reappears where you look (up to 600 m, scaled by form, max 3 km), leaving four fading afterimages and keeping his speed. Dodge: an 8 m sidestep in 0.08 s that leaves a ghost behind. Super-speed dash: within 15 m of the ground or water he accelerates to 340 m/s (Violet about 1200) in 1.2 s, and behind him cars somersault, people spin off their feet, windows burst down the street in sequence and a dust wall rolls after him; over water he tears up spray that capsizes boats. Dash past a glass tower at Mach 1 and its facade shatters floor by floor. Blink barrage: up to five blinks around one target in 2 s, a punch stored at each stop while time runs at 0.05, then all the hits land in the same frame.
- **PC:** V blink, double-tap A/D dodge, hold Shift low = dash, V x3 on a locked target = barrage. **Gamepad:** SPECIAL2, double flick, hold BOOST low. **Phone:** BLINK (r4), swipe the stick twice, hold BOOST near the ground.
- **Video-maker commands:** `hero blink forward 300`, `hero dodge left`, `hero dash e 6 speed 500`, `hero barrage <target>`. Scene: `day; hero at highway agl 3; hero look e; wait 1; hero dash e 6 speed 500; wait 2; cam far`.

### Rival: Vantor `H09`
Vantor has your powers: ash-grey hair tied back, a black sleeveless vest, crimson forearm wraps and a crimson aura with black edges. He drops onto a plaza and the fight is on, in the streets and the sky. He has 1000 HP (punch 12, combo finisher 60, Storm Rush 120, ki blast 8, Nova Beam 25/s, Sky Orb 400). You have no HP: a stagger meter fills (punch 8, blast 5, beam 15/s) and at 100 you are knocked out of the sky, tumble 1.5 s and recover. His AI blasts at 5 per second with a few degrees of aim error, so misses fly into the city and down airliners, charges beams from 150 to 400 m, grabs buses and sky planes to throw, and prefers firing lines with a plane or tower behind you. At 60 % HP he ascends crimson; at 25 % he goes "Eclipse" (black aura, 1.5x speed) and hurls a ship or a slab of highway. Defeat: slow motion and a finisher prompt. If the fight drifts over 3 km he blinks back to the start and taunts.
- **PC / Gamepad / Phone:** the hero's controls; spawn him from the god menu (Spawn, Rival fighter). His health bar sits under the top bar.
- **Video-maker commands:** `rival spawn at downtown`, `rival off`, `rival hp 25`, `rival difficulty easy|normal|brutal`, `rival status`. Scene: `day; hero at downtown agl 50; rival spawn at downtown; wait 30; cam far`.

### Beam clash & finishers `H10`
When two Nova Beams meet head-on they lock at a clash ball that grows from 6 to 25 m, lightning crawling over it. MASH the fire button: each press pushes the clash point toward the opponent (Gold, Blue, Violet add 1, 2, 3 per press). The rival mashes 6 / 8 / 10.5 taps/s on easy / normal / brutal, giant creatures 7, the kaiju 9. After 4 s the clash overflows: arcs of beam spray off and slice towers and planes. Win and your beam swallows him and knocks him back 300 m; lose and you are blown backwards (stagger 100, nothing else). Cap 8 s. When the rival is under 15 %, press FINISH for a 3.5 to 5 s cinematic: Meteor Drop (both fall at 700 m/s into a crater with a dome), Nova Overdrive (a point-blank beam carrying him 2 km through the clouds) or Skyline Breaker (Storm Rush, then a kick through a row of towers that topple in sequence). The struggle leaves a glassed trench and a spinning cloud ring for 60 s.
- **PC:** mash left mouse/J during the lock, FINISH = left + right mouse. **Gamepad:** mash FIRE, FINISH = FIRE + ALT. **Phone:** mash FIRE (pulsing ring); "hold to push" counts a held FIRE as 7 taps/s.
- **Video-maker commands:** `hero clash`, `hero mash 10`, `hero finish meteor|overdrive|skyline`. Scene: `day; hero at downtown agl 200; rival spawn at downtown; wait 3; hero clash; hero mash 10; wait 8; rival hp 10; hero finish meteor`.

## People, crowds & animals

### People of the world `C01`
Every person with two legs is one family of low-poly procedural humans on the same 14-bone skeleton: pedestrians, you on foot, pilots, passengers, skydivers, Kestrel and ragdolls. Crowds play baked loops at no CPU cost, while anyone near the camera can be posed live every frame (a fist tracking a jet, a body leaning into a turn). 53 baked clips include hover, flyFwd, guard, jabs, hook, uppercut, kick, charge, fireBeam, raiseOrb, skydive, flail, sitPilot, phoneFilm, dance, march, wave and cower. People breathe, blink and **rubberneck**: when something blows up, every head within 25 blast radii snaps toward it in the same instant, then the bodies flinch when the boom arrives (distance / 343 s). Anyone within 1.5 radii gets sooty. Live poses only within 60 m; the whole thing costs at most 4 draw calls.
- **PC / Gamepad / Phone:** nothing to press; Spawn, People adds idle, dancers, fighters, marchers, filmers, wavers, cheerers.
- **Video-maker commands:** `char lineup` (the whole move set side by side, 3 m apart), `char spawn 10 dance`, `char spawn 5 flail at 0 40`, `char play <clip>`, `char aim`, `char blast 60`, `char clear`.

### Make your character `C02`
A clean editor over a live 3D preview that turns as you drag: height 1.50 to 2.10 m, shoulders, hips and girth, 10 skin tones plus a picker, 4 faces, hairstyles (short, long, bun, pony, swept-back, buzz; never spiky), outfits, shoes, cap, sun hat, beanie, helmet, glasses, backpack and a cape that flutters harder the faster you run (full at 20 m/s). Pick an aura colour for the hero. Save up to 12 characters, share one as a code `GCAC1-...` (about 60 characters, stable across versions), paste a friend's code, or open the game with `?char=<code>`. Randomize rolls through 20 looks like a slot machine. **CRASH TEST** hides the panel, slows time to 0.3 and rolls a hatchback into your character so you can see the cape mid-cartwheel. Use a look as "Me" on foot or as the hero.
- **PC:** Tab, Become, My characters, Edit / New; drag to rotate, wheel zoom, tabs Body, Face, Hair, Outfit, Extras, Colours, Aura. **Gamepad:** GOD, Become, My characters; bumpers switch tabs. **Phone:** the menu, Become, My characters; pinch to zoom, Save / Become / Share pinned at the bottom.
- **Video-maker commands:** `look random [seed]`, `look use <code|slot name>`, `look share`, `look list`. Scene: `look use GCAC1-...; hero at park agl 2; hero form violet`.

### Ragdolls `C03`
A car clips a pedestrian at 90 km/h and the body cartwheels over the roof, arms windmilling, bounces twice, slides into a lamp post and folds around it. Each body is 13 verlet particles (about 71 kg) drawn through the same character meshes: 256 active on desktop, 64 on phones, a thousand settled bodies frozen for free. They bounce off cars and walls, ride on hoods, get scooped up by planes, and float in water. A body that settles upright on a seat, roof or bench pops a "Stuck the landing!" toast. A fast body hitting a standing person knocks them over too (domino chains). Hits above 22 m/s crack windows, cars and walls, and the longest flight of the session pops an air-record toast. Bodies lie where they fell until a second blast wakes the pile, or they get back up. You are a ragdoll too when you are on foot. Cartoon tumbles, never gore.
- **PC / Gamepad / Phone:** nothing to press; hit people with anything; K slows time.
- **Video-maker commands:** `ragdoll here 40 [dist]`, `ragdoll launch 20 speed 35`, `ragdoll blast radius 30 speed 90`, `ragdoll clear`, `ragdoll status`. Scene: `day; ragdoll here 40; wait 1; slowmo 0.3; ragdoll blast; wait 6; ragdoll blast`.

### Crowds `C04`
Sidewalks are busy, plazas packed, beaches full of sunbathers, stadium stands full. When something blows up the panic spreads in a visible wave from the centre at 6 m/s: people within 2.2 radii flee when it reaches them and the fear is contagious within 8 m. Further out (60 to 400 m) 30 % of calm people turn and film for 6 to 15 s with a glowing phone (at night, a field of little screens). Distant concert and stadium crowds cheer for 4 s. After a crash 10 to 40 onlookers gather in a ring 15 to 30 m around the wreck, filming and pointing, for 60 s. Fly low over a stadium or hover as the hero and the whole bowl does the wave. A fleeing group of more than 60 pushes over fences and bins. Static crowds hold up to 4000 people on desktop (1200 on phones).
- **PC / Gamepad / Phone:** nothing to press; density in the god menu (World, People: 0.5x to 3x).
- **Video-maker commands:** `people density 2.5`, `people panic`, `people film`, `people cheer`, `people wave`, `people gather here`, `people count`. Scene: `night; people density 2.5; fly jumbo target concert in 12; wait 14; people film`.

### Farm & wild animals `C05`
Cows, pigs, sheep, chickens and horses on every farm; deer in the forests; striped savanna striders, leapers and plains oxen on the plains; gulls on the coasts and huge starling murmurations at dusk. They graze, wander as herds and lift their heads at a horn. Scare them (a vehicle within 25 m above 20 km/h, a horn within 40 m, an explosion, a hero landing, a plane below 60 m) and they stampede for 8 to 20 s, flattening fences and knocking people over. A cow launched by a truck cartwheels 40 m; it also hurts the truck. Settled animals get up after 6 to 12 s and wander off dazed. Fly a plane through a flock and each engine has a 35 % chance to catch fire (bird strike); a hit chicken coop releases 30 chickens and a cloud of feathers; a big shockwave knocks birds out of the sky.
- **PC:** Spawn, Animals (species, count, crosshair or map); H honks to start a stampede. **Gamepad:** the same, horn as usual. **Phone:** the menu, Spawn, Animals.
- **Video-maker commands:** `animals herd cows 40 at 0 -300`, `animals stampede`, `animals flock 800 ahead 300` (also `gulls`, `geese`, `pigeons`), `animals scatter`, `animals knock [radius]`, `animals ambient on|off`, `animals list`, `animals clear`.

### Giants `C06`
Mountain-sized, gentle and crashable. The **Strider** is a 300 m four-legged walker with stilt legs, a mossy shell carrying trees and a tiny village, and a glowing lantern head. It walks 6 m/s, steps over roads and rivers, avoids cities, and every footstep is a small earthquake you feel from 3 km. **Sea whales** (30 m) surface in pods of 2 to 5 and breach in walls of spray; **sky whales** (200 m) glide over the floating isles with glowing spots. They never attack, they stagger. Hits build "stagger" (plane crash 40 to 100, Nova Beam 12/s, orb 100); at 100 a Strider topples over 30 s, the village pours off its shell (houses as debris, people as ragdolls), lies 90 s, then gets back up. Three hits in 20 s and the lantern head fires a soft beam back at you.
- **PC:** Teleport, Wonders ("Strider path", "Whale waters", "Sky whale isles") or Spawn, Giants. **Gamepad / Phone:** the god menu.
- **Video-maker commands:** `giant spawn walker|whale|skywhale [at <target>]`, `giant walk to <target>`, `giant topple`, `giant list`, `giant clear`. Scene: `dawn; giant spawn walker at 0 -3000; fly jumbo at 0 -1500 agl 120 heading n; wait 10; target 0 -3000`.

### Skydive & wingsuit `C07`
Jump out of anything at any height. Freefall belly-down at about 52 m/s, track forward up to 22 m/s, or tuck head-down to 80 m/s. Open the wingsuit (0.6 s) and fly a point-mass glider between 45 and 70 m/s: skim a canyon wall, count "close passes" under 10 m. Pull the chute (1.2 s to open, 5.5 m/s down) and steer onto a rooftop, flare below 8 m for a soft landing. Or don't pull it: above 25 m/s you ragdoll, bounce and get up after 2 s. Cut away to fall again, or press F to become a plane again mid-air. Exiting a jumbo with passengers, up to 8 jump with you, link in a ring and bloom their canopies in different colours at 900 m. In the wingsuit above 50 m/s you are a human missile: a car crumples, glass bursts, you ragdoll over the roof.
- **PC:** F at a cabin door, WASD/mouse, hold Shift dive, Space wingsuit then chute, A/D steer, S flare, X cut away, F plane. **Gamepad:** BOOST dive, UP wingsuit/chute, DOWN flare, SPECIAL1 cut, INTERACT plane. **Phone:** slots WINGSUIT, CHUTE, DIVE (hold), CUT, PLANE.
- **Video-maker commands:** `jump agl 3000`, `wingsuit`, `chute`, `dive 3`, `flare`, `cut`, `steer left 2`. Scene: `dusk; fly jumbo agl 3000; walk; jump; wait 6; wingsuit; wait 25; chute`.

### People react `C08`
The small human beats that sell every crash. A traffic car catches fire: the door opens, the driver dives out, runs 30 to 40 m, turns and films. A jet takes a hit: the canopy blows, a rocket seat fires the pilot out at 45 m/s on a smoke trail, a chute opens, and the pilotless jet flies on for 10 to 20 s and finds a building. In a falling airliner the screams rise and fall with each lurch and thrown passengers tumble as flailing ragdolls. On the street people dive out of the way of anything big and fast (a sliding wreck, a semi, a stampede, the hero at Mach 1); near an explosion they cower first. When a threat bigger than a car is about to hit a group, one bystander in twenty grabs a neighbour and both dive together in a 0.6 s slow-mo: the action-movie save.
- **PC:** nothing; in a jet hold F 0.5 s to eject. **Gamepad:** hold INTERACT. **Phone:** the EJECT chip appears when the jet is damaged (long-press).
- **Video-maker commands:** `react bail`, `react eject [nearest jet]`, `react scream`, `react saves on|off`. Scene: `fly viper agl 600; wait 2; react eject; wait 12`.

## Spectacle

### Explosions `F01`
Every explosion is a layered event: a white flash pops the exposure, a shader fireball boils from white-yellow through orange to soot-red, heat haze ripples the air, a shock dome and dust ring race over the ground, burning chunks arc out on smoke trails, a column climbs for minutes, fires burn in the crater and the street glows orange from a light pulse. Four tiers: **small** (fireball 2.5 to 4 m), **medium** (6 to 14 m), **huge** (25 to 90 m, with cook-off pops over seconds) and **nuke** (240 m, a white-out and a six-stage mushroom). Far blasts are seen first and the boom, camera shake and lens punch arrive together at distance / 343 s. A huge blast within 250 m pops your car's glass and tyres. Biome styles: neon (pure additive magenta and cyan, grid-lined ring), candy, voxel, ash, crystal, storm.
- **PC:** automatic for every blast; Tab, Spawn, Explosions (small / medium / huge / nuke / neon / crystal / voxel / candy / storm) places one at the crosshair, U repeats. **Gamepad:** GOD, Spawn, Explosions, FIRE places. **Phone:** the menu, Spawn, Explosions, tap a tier, then the screen.
- **Video-maker commands:** `blast huge ahead 500`, `blast nuke at downtown air 600`, `blast medium here visual`, `blast style neon|candy|voxel|ash|crystal|storm|default|auto`, `blast stats`. Scene: `day; weather clear; car; teleport highway; wait 2; blast huge ahead 700; wait 8`.

### Shockwaves `F02`
A blast is a wall of air. A thin bright ring races over the ground hugging hills and roads with a dust wall behind it; grass and trees bow flat, parked cars slide and tip in order of distance and their alarms start one after another, people fall in a spreading circle, windows burst block by block, streetlights blink off. Huge and nuke waves grow a white condensation ring and the front can echo off a cliff. When it reaches the camera the frame punches and the sound ducks. Fronts: small 120 m/s (25 m reach), medium 220 m/s (90 m), huge 330 m/s (600 m), nuke 420 to 340 m/s (3.5 km, dust wall 60 m, trees flattened). Up to 4 waves at once (2 on phones). Planes in the shell get a kick and 2 s of turbulence.
- **PC:** automatic with every medium-or-larger blast; Tab, Spawn, Explosions, Shockwave only. **Gamepad:** GOD, Spawn, Explosions. **Phone:** the menu, Spawn, Explosions, then tap.
- **Video-maker commands:** `shockwave huge ahead 300`, `shockwave nuke at downtown air 600`, `shockwave ring 200 speed 150 dv 12`, `shockwave clear`, `shockwave stats`. Scene: `day; weather clear; teleport downtown; wait 3; shockwave huge ahead 300; wait 5` (film from a wide or high camera).

### Huge water impacts `F09`
Water is no soft landing. A jumbo hitting a lake throws a spray curtain 40 to 90 m high that hangs and falls like rain; a meteor punches the sea, boils a 400 m steam column and sends five rings of real waves racing out (up to 6 m). A car hitting water below 12 degrees at over 22 m/s skips like a stone (up to 4 skips) before digging in. Wrecks sink over 4 to 10 s trailing bubbles and a burning slick. Huge impacts throw 20 to 80 silver fish into the air; a cataclysm dome slams anything within 300 m, and a nuke on water leaves a hole in the surface for 15 s. Ring waves rock ships and throw spray up the beach, pushing parked cars 3 m inland.
- **PC / Gamepad / Phone:** automatic; crash anything into water.
- **Video-maker commands:** `splash small|big|huge|cataclysm [at <where>|in lake]`, `skip car speed 45`, `fly jumbo agl 15 over sea speed 95; wait 3; dive 1`, `meteor giant at lake`.

### Smoke on the horizon `F10`
Every big crash marks the horizon for kilometres. Smoke columns lean downwind and spread into an anvil; at night the fires beneath glow orange and light the smoke from below; a nuke's mushroom (2.5 to 4 km high) stands for 6 minutes; collapses and landslides leave dust plumes. They read through haze up to 12 km, fade in over 6 s and out over 60 s, and merge when two are within 150 m. Up to 48 plumes at once (16 on phones). At night huge fires send embers up the column; ash falls within 400 m downwind; planes flying through a column get a soot tint. Plumes survive reset and teleports. Fly to 2 km after a chaos session and count your crimes.
- **PC:** automatic; Tab, World, Clear smoke plumes. **Gamepad:** GOD, World. **Phone:** the menu, World. The map shows plumes as smoke icons.
- **Video-maker commands:** `plume smoke|mushroom|dust|fire|steam [ahead N] [height H]`, `plumes list`, `plumes clear`. Scene: `chaos event meteor at airport; wait 20; fly airliner agl 1500; wait 10`.

### Cinematic sound `F11`
Sound that sells the scale. Every boom, crash, collapse and thunder is delayed by distance / 343 m/s; a distant blast is silence, then a deep thump you feel more than hear. Close blasts punch the mix: everything muffles, a 4.1 kHz ring whines, then the world fades back with glass tinkling. A huge blast over 400 m away dips the ambience to near-silence until the wave arrives. Slow motion stretches every sound into a low smeared roar with a heartbeat under it. Sonic booms are double cracks; crowds scream as a wave; buildings groan and creak before they fall; distant sirens approach after a big city blast; weapon fire, angry traffic horns and air-raid sirens at high chaos have their own mixes. A nuke flash cuts all ambience for 2 s before the rumble.
- **PC:** automatic; Settings, Audio, Cinematic mix and Ear ringing. **Gamepad / Phone:** the same menus (the sub layer is lighter on phone speakers).
- **Video-maker commands:** `sound gunfire|whistle|ricochet|weapons|siren|raid|alert|stinger|apocalypse|emp|sirens`, `mix cinematic on|off`, `earring on|off`. Scene: `day; teleport highway; wait 2; blast huge ahead 1000; wait 6` (the recorder is silent, but the late camera shake shows the delay).

### Dynamic music `F14`
A soundtrack generated in code. Farmland gets warm pads and a slow arpeggio; the violet forest a dreamy detuned bell motif; the neon realm a pulsing synthwave groove. Four intensity levels (calm, explore, tension, action) add layers as you go from cruising to missile lock to explosions. **The drop:** when a predicted impact is 4 bars away the music builds, cuts to silence 0.45 s before it, then slams in with timpani, brass and sub drop on the explosion, followed by 2 bars of reverb and the calm theme returning. Every collapsing building adds a taiko hit on the next beat, so a chain of collapses becomes a drum fill; after a big destruction spree the next calm theme returns in triumphant major.
- **PC:** automatic; Settings, Audio, Music volume (0 = off); Tab, World, Music for mood lock (auto, calm, explore, tension, action, epic). **Gamepad / Phone:** the same menus.
- **Video-maker commands:** `music on|off`, `music volume 0.6`, `music mood tension`, `music stinger`.

### Contrails & sonic booms `F15`
Above 2200 m your jumbo draws four long white lines that spread and drift for a minute and a half, pink at sunset. Pull hard in humid air and spirals stream off the wingtips. Approach Mach 1 (0.88 to 1.03) and a white vapour cone flickers around the fuselage; cross it and a shimmer ring snaps off and a boom carpet sweeps the ground behind you. Below, every window shatters in a running line, car alarms start, people duck and dust jumps off roofs; at 60 m and Mach 1.2 people are knocked flat and curtain walls blow out in a wave. Jets and Kestrel both cause it. Afterburner shock diamonds glow in the exhaust at full throttle.
- **PC:** automatic (fly high, fly fast, dive); Tab, World, Air, Smoke trails (off, white, red, blue, rainbow). **Gamepad / Phone:** GOD / menu, World, Air.
- **Video-maker commands:** `contrails on|off|auto`, `smoke rainbow`, `boompass 45 1.3` (a jet passes 45 m up at Mach 1.3), `aero status`. Scene: `teleport downtown ground; walk; boompass 45 1.3; cam director; wait 15`.

### UFO mothership `Y04`
A 420 m disc slides out of the clouds, parks 300 m above the city and covers six blocks in shadow. A cyan tractor beam (25 m radius, up to 10 bodies at once, 5 on phones) lifts cars, cows and screaming people into the hull; a white-hot laser every 6 to 10 s carves a tower in half. Eight rim pods (800 HP each) are the weak points; break them all and the underside opens to a 3000 HP core. Kill it and the disc tilts, falls over 18 s, splits in two at a third of its height and crashes with a huge blast and shockwave, spilling every abductee back onto the city. At 4 pods gone it releases 6 drone saucers; while it hovers streetlights flicker.
- **PC:** Tab, Spawn, Wild, UFO mothership (nearest city / over me / map point), Dismiss. Fight it with any weapon, jets, tanks or the hero. **Gamepad:** GOD, Spawn, Wild, UFO. **Phone:** the menu, Spawn, Wild, UFO, tap a location; a slim boss bar shows.
- **Video-maker commands:** `ufo over city`, `ufo beam nearest car`, `ufo laser nearest tower`, `ufo pods`, `ufo down`, `ufo off`. Scene: `day; teleport downtown; ufo over city; wait 14; ufo beam nearest car; wait 6; ufo laser nearest tower; wait 5; ufo down; wait 20`.

### Kaiju `Y05`
**Brinehorn**, a 150 m sea titan with a barnacled body, coral plates, a crown of horns and teal light in its flanks, boils the lake, rises over 8 s and wades ashore at 5 to 7 m/s, a step every 2.4 s. Each footfall is a medium shockwave and a 14 m crater that crushes cars and houses. It tail-sweeps a 120 degree arc of houses, double-stomps, grabs cars, buses and planes and throws them at 60 m/s, roars so crowds flee and windows crack, and fires the Tide Breath, a teal beam up to 700 m. 25 000 HP; the chest core takes triple damage, horns break off, at 50 % it enrages. Fly within 60 m of its head and it catches your jet and throws it at a tower. Defeated, it topples onto the tallest tower nearby and both come down in a dust wall.
- **PC:** Tab, Spawn, Wild, Kaiju (from the nearest sea toward the city / here / map point), Dismiss. **Gamepad:** GOD, Spawn, Wild. **Phone:** the menu, Spawn, Wild, tap; a boss bar shows.
- **Video-maker commands:** `kaiju from sea to city`, `kaiju roar`, `kaiju stomp`, `kaiju tail`, `kaiju breath nearest tower`, `kaiju grab nearest plane`, `kaiju hurt 50`, `kaiju down`, `kaiju off`. Scene: `sunset; teleport beach; kaiju from sea to city; director on; wait 25; kaiju breath nearest tower; wait 8; kaiju down; wait 15`.

### Fireworks show `Y10`
Night over Lake City, a 30 x 12 m barge anchored 300 to 700 m offshore, and the sky erupts: rising trails, then peonies, chrysanthemums, golden willows, rings, palms, crossettes, strobes, hearts, smileys and salutes, each burst painting the water and towers in its colour. The 90 s program runs opening, body, build and a finale of 12 shells per second; the very last shell writes "GCA" in gold stars. Fly a jet through it: sparks over the airframe. Hit the barge (1200 HP) and the finale goes wrong: 200+ shells fire at random angles for 6 s, 30 % skimming into the city at 20 to 60 m, then a huge explosion as the barge sinks. A smoke ceiling hangs over the lake afterwards.
- **PC:** Tab, Spawn, Wild, Fireworks, Show (90 s) / Finale only (20 s) / Barge here / Stop. It sets the clock to 22:30 unless "keep time" is ticked. **Gamepad:** GOD, Spawn, Wild. **Phone:** the menu, Spawn, Wild, Fireworks.
- **Video-maker commands:** `fireworks show`, `fireworks finale [at lake] [keep time]`, `fireworks barge`, `fireworks stop`. Scene: `fireworks show; wait 70; fly jumbo agl 120 speed 120 heading n at <lake x z>; wait 25`.

## Scenarios: hero, people & spectacle

1. **Crash a jumbo while flying beside it**
   1. Fly any jumbo at 1.5 km, then open the god menu (Tab) and choose Become, Ki hero: you appear next to it.
   2. Hold Shift to match speed and look at the plane; press G.
   3. Aim at downtown and press G again: violet strings run from your hand to the jumbo.
   4. Fly alongside as it banks and dives. Press C for the plane cam; 1.5 s before impact the camera cuts wide in slow motion.
   You see: a fireball in the towers, the string snapping back into your smoking hand, then the camera returning to you hovering where you left off.

2. **The wing rider**
   1. Become Kestrel beside a cruising airliner; press E to grab its wingtip, or land on top of it at under 40 m/s.
   2. Walk out on the wing (Ctrl to crouch); aim at engine 1 and tap left mouse.
   3. Repeat for the other engines, then punch the wing root.
   4. Jump clear and hold right mouse (I) to charge a Nova Beam at the falling wing.
   You see: each engine blown off its pylon, your hair whipping in 900 km/h wind, the wing tumbling away in a fireball.

3. **City fight with Vantor, missed blasts take down airliners**
   1. Tab, Spawn, Rival fighter (or `rival spawn at downtown`) with the sky busy.
   2. Press 3 to ascend Violet; he drops onto the plaza.
   3. Keep a sky plane behind you: his blasts miss at 5 per second and pierce it.
   4. Uppercut him (Shift + left mouse) through a skyscraper.
   You see: an airliner breaking up behind you, the tower toppling into the next one, two health bars falling, and at 25 % his black "Eclipse" aura as he hurls a ship.

4. **Beam clash over downtown, then Meteor Drop**
   1. Hover 200 m over downtown facing Vantor 300 m away; hold right mouse to charge.
   2. When he fires too, the beams lock: mash left mouse as fast as you can.
   3. Let the overflow arcs slice a tower, win the clash, and get him under 15 %.
   4. Press left + right mouse together to FINISH.
   You see: a house-sized clash ball, arcs cutting an airliner, then you both falling at 700 m/s into a crater under a white dome.

5. **A ragdoll stadium on a flat empty plain**
   1. Teleport to a wide flat plain and type `ragdoll here 120 40` (120 is the maximum).
   2. Wait 1 s, `slowmo 0.3`, then `blast nuke ahead 400`.
   3. As the pile settles, `ragdoll blast radius 40 speed 60`.
   4. Press C to orbit the camera.
   You see: a dome of 120 people flying outward, the shock ring flattening everything, sooty bodies landing in crumpled poses and the second blast launching the pile again; the air-record toast pops.

6. **A farm blown sky-high**
   1. Teleport to a farm; Tab, Spawn, Animals, cows 40 in front of you (or `animals herd cows 40`).
   2. Switch to Kestrel, press 1 for Gold, then hit Q (ground pound) in the middle of the field.
   3. `animals flock 800` for a dusk starling cloud, then fire a Nova Beam through it.
   You see: a perfect ring of airborne cows mooing, a coop bursting into 30 chickens and feathers, fences flattened, birds knocked out of the sky.

7. **Stampede through the town**
   1. Spawn a herd of oxen (`animals herd oxen 30`) at the edge of a village.
   2. Drive a pickup at them and press H to honk.
   3. Steer behind the herd.
   You see: the herd turning together and thundering through the streets, fences and bins flying, people launched, and a cow that hits your truck leaving a dent.

8. **Highway sonic dash**
   1. Become Kestrel on a jammed highway shoulder; press 3 for Violet.
   2. Look along the road, hold Shift below 15 m to dash.
   3. Press C for the far camera.
   You see: the vapour cone and boom, a rolling wave of sixty cars somersaulting out of your wake, windows bursting in sequence and a dust wall chasing you.

9. **City-block orb at dusk**
   1. `dusk; hero at downtown agl 500; hero look downtown`.
   2. Hold 4 for 4 s as the sky dims, streetlights flicker and light streams in.
   3. Release to throw; press C for the far camera.
   You see: the 100 m orb drifting down and dragging cars into orbit, a white dome swallowing three towers, a ring flattening trees to 400 m, a hole in the clouds and embers rising from the bowl.

10. **Inside job**
    1. Become Kestrel next to a cruising airliner and punch through a window (F near it boards).
    2. Shoulder-dash down the aisle (double-tap Shift): seat rows pile up and the nose falls off.
    3. Press V to blink out, then charge a Nova Beam at the plane.
    You see: passengers screaming, seats bowling into the bulkhead, the cockpit nose detaching, then you outside watching the beam finish it.

11. **Kaiju night**
    1. `sunset; teleport beach; kaiju from sea to city`, director on.
    2. As Brinehorn rises, become Kestrel and press 2 for Blue.
    3. Fire a full Nova Beam at the glowing chest core; when it answers with the Tide Breath the beams lock: mash.
    You see: the lake boiling, each footfall bouncing cars, a beam struggle over the harbour, then the kaiju falling onto the tallest tower.

12. **Skyfall: jumbo jump, wingsuit, chute**
    1. `fly jumbo agl 3000`, walk to the door and press F to jump (up to 8 passengers follow).
    2. Press Space for the wingsuit, thread a canyon and watch the close-pass counter.
    3. Press Space again for the chute, or skip it and bounce.
    You see: a ring of skydivers breaking off at 900 m, canopies in different colours, and if you skip the chute a cartoon bounce, a groan and getting up.

## Known quirks (hero & people)

- Land upright on a bench, seat or roof as a ragdoll and the game toasts "Stuck the landing!"; the longest flight of a session pops an air-record toast.
- Domino bodies: a fast-flying person that clips a bystander knocks that person over too, so one blast can topple a whole queue.
- The pile never really sleeps: a second blast wakes the frozen bodies and launches them again. `ragdoll blast` throws at about 16 m/s so the pile lands inside the blast radius; give it `speed 60` for a bigger throw.
- Far blasts arrive late on purpose: the flash is instant, the boom, shake and lens punch come at distance / 343 s.
- Bodies launched more than 150 m from the camera use a cheaper tumble instead of the full ragdoll.
- Settled bodies only wake for your own car; traffic cars driving through a pile do not disturb it.
- Props beyond about 60 m of you are not pushed by shock rings; they only topple inside 1.3 times the blast radius.
- The video-maker recorder is silent: the late boom shows only as the delayed camera shake.

---

# Appendix

## Scenario index

Every step-by-step scenario in this document, by chapter.

**God tools & camera** (10): 1. Jumbo to the moon and back · 2. Reverse-gravity traffic jam · 3. Meteor arrival, meteor rain · 4. Salt-flat tanker spiral · 5. Paint a word, land a jumbo on it · 6. Edge bookmark: press play on a disaster · 7. Cow, piano and barrel rain on the highway · 8. Clone army over downtown at sunset · 9. Wonder dive in a jet · 10. Glass City photo shoot

**The world** (13): 1. Across the Halcyon · 2. Four rings in one flight · 3. Reality wave over the city · 4. Fly a jet into a titan tree city · 5. Neon night at noon · 6. Crane dominoes · 7. Ferry ramp launch · 8. Mirror joust · 9. Cap hopping in the mushroom forest · 10. Dive into the volcano · 11. Dam-burst river · 12. Aurora storm over the frozen sea · 13. Light painting in the violet forest

**Wonders & disasters** (12): 1. Torn apart by the storm · 2. The volcano answers · 3. Meteor shower on the city · 4. The apocalypse button · 5. Drive into a tornado · 6. Sinkhole on the highway · 7. A wall of water for the beach · 8. Break the moon · 9. Border snap into the neon night · 10. Arch collapse · 11. Fell a titan · 12. Pull the plug on the neon city

**Roads & destruction** (12): 1. The 200-car fog pileup · 2. Tanker into the gas station · 3. Flatten downtown with a monster truck · 4. Perfect implosion, then the oops · 5. Valley flood · 6. Suspension bridge rush hour · 7. Gas main chain · 8. Fireworks factory at night · 9. Hyperloop glass avalanche · 10. Boulder bowling · 11. Rigged ramp into the canopy · 12. Showroom smash

**Air, sea & weapons** (12): 1. SHOOT DOWN a jumbo with a fighter · 2. Ram a cruise liner with a jumbo · 3. Split a ship like a sinking liner · 4. Dogfight where missed shots take down airliners · 5. Nuke from a bomber · 6. Draw a line, bomb a boulevard · 7. Land on the carrier · 8. Cargo plane car rain · 9. Freeze a block, then smash it · 10. Formation of jumbos into downtown · 11. Fire yourself across the map · 12. Balloon fiesta fly-through

**Hero, people & spectacle** (12): Crash a jumbo while flying beside it · The wing rider · City fight with Vantor, missed blasts take down airliners · Beam clash over downtown, then Meteor Drop · A ragdoll stadium on a flat empty plain · A farm blown sky-high · Stampede through the town · Highway sonic dash · City-block orb at dusk · Inside job · Kaiju night · Skyfall: jumbo jump, wingsuit, chute

## Appendix: all 182 features

Every feature in the game, by area. The ID is the feature code used in the Codex (`try <ID>`) and in the video-maker commands.

### Performance & smoothness

| ID | Feature | What it is |
|---|---|---|

| U01 | One control scheme | Consistent controls across car, truck, plane, jet, hero and on foot: same buttons for fire, alt-fire, boost, special, swap. The phone layout switches per mode; every action works on PC, pad and touch. |
| U03 | Minimal cinematic HUD | A tiny HUD that fades away during action, a clean screen in cinematic moments, and big readable touch buttons on phones that never overlap. |
| Z00 | Plug-in infrastructure | The plug-in core: every feature is a self-contained folder with its own events, config, keys, HUD buttons, god-menu entries, Codex page and video-maker commands. |
| Z01 | Perf dashboard & budgets | A built-in performance dashboard: draw calls, triangles, JS milliseconds and frame spikes per biome and feature, with budgets the game keeps to. |
| Z02 | Hitch hunter | Find and kill frame spikes over 33 ms: shader warm-up, pooled objects, sliced chunk building, no garbage in hot paths, worker offload for heavy generation. |
| Z03 | Instancing & merging audit | Everything repeated is instanced or merged: trees, buildings, debris, cars, people, animals, far planes. Shared materials, texture-free shaders, one draw call per kind. |
| Z04 | Impostors & giant LOD | Far LODs and impostor cards for titan trees, megastructures, mountains and cities, so a 30 km view costs only a few draw calls. |
| Z05 | Physics budget | Caps and sleeping for debris, ragdolls and wrecks; far bodies freeze into static meshes; colliders stream with chunks. Big chain reactions stay above 30 fps on desktop. |
| Z06 | GPU particles | Move smoke, fire, sparks, dust and debris particles to GPU-driven instanced systems, so cinematic explosions cost almost no CPU. |
| Z07 | Mobile tier | Phone presets that keep the game smooth on a mid-range phone: DPR, view distance, effect scaling, crowd and debris caps. A daily mobile smoke run with touch-layout screenshots. |
| Z08 | Memory & leak guard | Memory stays flat: 50 explode/resets, 50 teleports across biomes and a 30-minute flight leave no leaks behind. |
| Z09 | Fast teleport & streaming | Teleport lands in under 2 s: prioritized chunk loading around the arrival point, cheap placeholders first, details streamed in afterwards. |
| Z10 | Auto quality governor | Watches frame time and quietly lowers effects, view distance and crowd density when the game drops below target, then raises them back. |
| Z11 | Integration health | Integration health: every system is checked together on desktop and phone, so features never break each other. |
| Z12 | Load time & bundle | Code-split rarely used systems (editor, customizer, hero) and load them on demand, for a faster first start on phones. |

### God tools, creative & camera

| ID | Feature | What it is |
|---|---|---|

| G01 | God menu | One button (Tab on PC, ☰ on phone, View on pad) opens the god menu: Teleport, Become, Spawn, Weapons, World, Time & Weather, Chaos, Codex. Everything is unlocked from the first second: no progression, no gates. |
| G02 | Teleport anywhere | Jump to any biome, wonder, island, airport, city or map point. Choose ground or altitude (500 m, 3 km, 10 km) and arrive already moving, in your current vehicle or on foot, in under 2 seconds. |
| G03 | Become anything | Swap instantly into any car, truck, tank, plane, fighter jet, the ki hero or your custom character, right where you are, at the same speed and height. Driving → jumbo jet at 3 km in one tap. |
| G04 | Spawn anything | Drop cars, trucks, planes, crowds, animals, fuel tankers, barrels, bombs or whole buildings in front of you, on the crosshair or on a map point. Everything spawned is physical and destructible. |
| G05 | Crowd brush | Paint people onto the ground: drag to place 10–500 NPCs in lines, blocks, circles or random. Pick a behaviour (stand, dance, march, panic, cheer). Instanced while calm, ragdolls the moment they're hit. |
| G06 | World editor | Build mode with a free-fly camera: place, move, rotate, scale and duplicate any object from a palette, with grid snapping and undo/redo. Save layouts locally and share them as a code. Works on phone too. |
| G07 | Flat worlds | Empty endless worlds for pure sandbox: white studio void, mirror salt flat, green grid, ice sheet, night asphalt. Build crowd scenes and contraptions, then crash into them and watch the ragdolls fly. |
| G08 | Contraption kit | Editor prefabs: domino walls, rows of skyscrapers, ramps, loops, half-pipes, walls of parked cars, barrel pyramids, 10 m bowling pins, car cannons, boost pads, trampolines, explosive crates. |
| G09 | Physics sliders | Gravity (moon to 3×), time scale, explosion power, ragdoll floppiness, debris lifetime, chaos rate. Presets: Moon, Blockbuster, Glass City, Feather World, Heavy Metal. |
| G11 | Codex: how to play | In-game list of every feature with controls for PC, gamepad and phone, plus a TRY IT button that teleports you and sets up the scene. Built automatically from the feature registry, so it never goes stale. |
| G12 | Wonders & discovery | Every landmark and weird place gets a pin, a name and a thumbnail. One tap: 'take me there in a jet'. Distant wonders show a label when you look at them, so you know what you're about to crash into. |
| G13 | Try this! scene presets | One-tap chaos setups: jumbo into a titan tree, 200-car highway pileup, hero vs a fleet of jets, meteor on a full stadium, dogfight over the violet forest, tanker convoy into a refinery. |
| G14 | Bookmarks & share links | Save any moment (place, vehicle, time, weather, spawned stuff) as a bookmark and share it as a URL code. The video maker can open the exact scene and film it. |
| G15 | Free camera & photo mode | Detach the camera anywhere, pause or slow time, set FOV, depth of field, filters and letterbox, take screenshots. A drone cam orbits the action automatically while you keep crashing. |
| F03 | Director camera | Automatic cinematic camera for big moments: low tracking shots, orbits, impact slow-mo, a cut to the best angle, a quick replay. Toggle anytime; the manual cams still work. |
| F08 | Slow-mo button | Bullet time anywhere: slow to 10% with full camera control, then ramp back up. Automatic short slow-mo on huge impacts (toggle). |
| F12 | Replay 2.0 | Automatic multi-angle replay of the last big crash: chase cam, ground cam, top cam, slow-mo on the impact. Save the moment and share it. |
| U02 | Map 2.0 | Endless zoomable map with biomes, wonders, roads, airports and every plane in the sky. Tap anything: teleport, ram, shoot down, puppet, bomb it, call a meteor on it. |
| Y02 | It's raining cars | God-menu weather: for 30 seconds it rains cars, cows, pianos or explosive barrels over wherever you are. |
| Y12 | Clone army | Spawn 100 copies of the hero or your character and send them charging into a city. |
| Y13 | Damage counter | Optional fun counter: damage in $, cars flipped, buildings dropped, people launched. No goals, no unlocks, just a satisfying number going up. |

### The world: rings, biomes, seas & skies

| ID | Feature | What it is |
|---|---|---|

| G10 | Time & weather control | Scrub the clock, freeze time, pick any weather: storm, blizzard, sandstorm, thick fog, aurora night, blood-red sky, eclipse. Changes blend in seconds and work anywhere in the world. |
| W01 | Endless world, no coast | New geography: land in every direction forever, no world limit, no out-of-map. Seas are giant lakes generated by noise, rivers cut through valleys. Replaces the coast lines and the ocean warning/failure. |
| W02 | Weirdness rings | Biomes depend on the distance from the start city: 0–40 km realistic, 40–120 km dramatic nature, 120–300 km uncanny, 300–700 km fantasy, beyond 700 km absurd. Borders blend; the direction picks which biome of the ring. |
| W03 | Biome framework | Data-driven biome files: height shape, palette, sky & fog tint, scatter sets, structures, road style, weather odds, music mood. Adding a biome = one file. Worker-safe and deterministic from the seed. |
| W04 | Giant-scale horizon | See megastructures from 30+ km: far impostors and low-poly LODs, view distance of tens of km, per-biome haze. Anything big on the horizon is real and reachable: see it, fly there, crash into it. |
| W05 | Landmark density guarantee | Each biome seeds its own landmark types at a guaranteed density (about one wonder every 3 km), so a flight in any direction shows something new on the horizon within a minute. |
| W06 | Terrain at real scale | Mountains up to 6 km, canyons 1 km deep, plateaus, cliffs, natural arches and overhangs (as meshes), cave mouths. Heightfield colliders near the player, cheap far LOD everywhere else. |
| B01 | Lake City | The current city now sits on the shore of a huge freshwater sea: beach, marina, piers and downtown towers stay. The realistic heart of the world and the default start. |
| B02 | Farmland & villages | Rolling fields, barns, silos, windmills, tractors, hay bales, farms full of animals and small villages along country roads. Realistic, calm, extremely blow-up-able. |
| B03 | Temperate forest & hills | Dense pine and oak forests, rivers, logging camps with log piles, cabins, fire lookout towers and winding roads. Planes crashing into forests cut long burning lanes. |
| B04 | Alpine peaks | Snow mountains 2–5 km high, a ski resort, cable cars, a giant dam, hairpin passes, tunnels and avalanche slopes that let go when an explosion hits them. |
| B05 | Red desert & canyons | Mesas, natural arches and deep canyons to fly through at low altitude, a highway across a salt basin, lonely gas stations, a giant open-pit mine and a rocket launch site. |
| B06 | Jungle & waterfalls | Thick jungle, huge waterfalls, temple ruins on hills, rope bridges, river deltas and mangroves. Fly under the falls, blast the temples. |
| B07 | Savanna | Golden grass, acacia trees, herds of animals, safari lodges and dirt tracks. Wide open space for stampedes, low-level jet passes and bombing runs. |
| B08 | Arctic tundra & glaciers | Ice sheets, a frozen sea with icebergs, research stations, ice roads, aurora at night. Explosions crack the ice; cars and planes break through into the water. |
| B09 | Volcanic lands | Black rock, glowing lava rivers (instant fire) and volcanoes that rumble, erupt and can blow apart completely. Geothermal plants under a red sky. Anything that touches lava ignites and melts. |
| B10 | Swamp & bayou | Foggy cypress wetlands, stilt houses, boardwalks, airboats, fireflies at night. Mud physics: cars sink, planes skid and flip across the water. |
| B11 | Mirror salt flats | Perfectly flat white ground that mirrors the sky. Nothing for 20 km except a few lonely towers and a 10-lane straight road. Top-speed runs and pure head-on crashes. |
| B12 | Giant mushroom forest | Mushrooms 100–400 m tall with bouncy caps (trampoline physics for cars and planes), glowing spores at night, roads winding between the stems. |
| B13 | Crystal fields | Colossal cyan and magenta crystals that shatter into glittering shards, refract the sun and hum as you pass. Crystal arches over the roads. |
| B14 | Violet forest | Purple trees with glowing leaves, lilac grass, floating pollen, a pink sky tint, bioluminescent at night. The first clearly 'not normal' place you reach. |
| B15 | Floating isles | Rock islands hanging 200–1500 m up with waterfalls pouring into the void, joined by chain bridges and roads. Drive off the edge, or thread a jumbo through the gaps. |
| O01 | Seas, lakes & rivers | Seas tens of km wide, big lakes and rivers at any height, with the current water look, waves and splashes. Deep water sinks wrecks; shallow water throws huge spray. |
| O02 | Islands everywhere | Archipelagos, volcanic islands, sandbars, cliff islands with lighthouses, resort islands with hotels and a runway. From the air, every sea has something to aim at. |
| W07 | Biome skies & perpetual night | Biomes can take over the sky: step into the neon realm and it's instantly night, the storm realm is always black and flashing, volcanic lands glow red, the tundra has auroras. Smooth blend at the borders. |
| F16 | Sky spectacle | Auroras, meteor-shower nights, eclipses, rainbows after storms and god rays through the clouds. The sky alone is worth stopping for (then crashing into). |
| F17 | Fly through clouds | Thick clouds you can fly through: soft puffs rushing past, moisture on the canopy, lightning flashing inside the cloud, then bursting out into sunlight. |
| F18 | Bioluminescent seas | At night the seas glow blue where waves break and boats pass; a plane crashing into the water lights up huge glowing rings. |

### Wonders & disasters

| ID | Feature | What it is |
|---|---|---|

| B16 | Titan trees | Trees 2–4 km tall with whole cities in the canopy, spiral roads up the trunks, airstrips on branches. Fly between trunks, crash into the canopy city, or fell a tree and watch it fall for 30 s. |
| B17 | Bone wastes | Colossal skeletons of ancient beasts: rib cages 1 km tall, skulls the size of stadiums, roads through the ribs, bone bridges, ash dunes under a dim orange sky. |
| B18 | Candy pastel land | Pink dunes, lollipop trees, striped candy roads, cake mountains and soda lakes. Everything bright and squishy; explosions throw sprinkles and pastel smoke. |
| B19 | Megastructure wastes | Endless concrete walls 3 km high, black monoliths, abandoned arcologies and colossal dead machines. Brutal scale: fly a jet along a wall 50 km long. |
| B20 | Clockwork plains | Giant gears and pistons turning in the ground, moving platforms and bridges, ticking and clanking audio. Time your drive across the gears or get crushed. |
| B21 | Giant's table | A world at furniture scale: a table 1 km high, chairs, a coffee-cup lake, books like skyscrapers, toy cars bigger than buildings. You are tiny; land a jet on the table. |
| B22 | Voxel lands | Blocky cube terrain, block trees and cube clouds; explosions pop out cubes that tumble and bounce. An original voxel look, cheap to render and easy to destroy. |
| B23 | Neon realm | THE showpiece: perpetual night the moment you enter, a glowing grid ground, neon pyramids, a striped retro sun, light-trail roads and colour districts (pink, green, cyan, orange, violet). Explosions are pure neon. |
| B24 | Upside-down lands | Mountains hanging from the sky, waterfalls flowing up, inverted cities on the ceiling of the world. Gravity stays normal: it just looks insane from the air. |
| B25 | Storm realm | A perpetual thunderstorm over black plains: massive lightning every few seconds that can tear your plane apart, floating anvils, a lightning tree, giant tesla towers. Fly through it and pray. |
| O03 | Easter-egg islands | Rare custom islands: a giant rubber duck, skull island, bowling island with 50 m pins, pyramid island, a crashed UFO, golden statue island, domino island, a car-shaped island. |
| S01 | Megastructures | Non-city wonders: a 5 km stone arch, a space-elevator tether into the clouds, colossal statues, 3 km pyramids, a 20 km bridge over a sea, ring walls, monolith fields. Visible from far, all crashable. |
| F04 | Meteorites | Meteor showers and single giant meteors: fiery entry with a trail, sonic boom, impact flash, crater and shockwave. Call one on a target or let them fall at random. |
| F05 | Lightning strikes | Random strikes near you: they electrocute people (x-ray flash, ragdoll), fry cars, hit planes (engine fire, failure). Thunder delayed by distance. Totally random, totally epic. |
| F06 | Chaos director | Random events around you: lightning, meteors, a tornado, a plane falling from the sky, a tanker crash, a sinkhole, a gas-explosion chain. A slider from Calm to Apocalypse. |
| F07 | Tornadoes | A tornado that lifts cars, cows, people and debris and flings them kilometres away. Spawn one, chase it, or drive straight into it. |
| F13 | Earthquakes & sinkholes | The ground shakes, roads crack, buildings sway and collapse, sinkholes swallow cars. Triggered by the chaos director or from the god menu. |
| B26 | Neon titan forest | Glowing trees 1–2 km tall in neon colour districts: pink, toxic green, ice cyan, sunset orange, ultraviolet. Light rivers between the roots, glowing pollen, perpetual night. Fly a jet through the trunks. |
| B27 | Neon metropolis | A city of light towers, holographic billboards and light-trail highways under an eternal night sky. Fully destructible: towers collapse in showers of neon shards, explosions burn in electric colours. |
| E01 | Volcano eruption | Volcanoes rumble, then erupt: an ash column with lightning inside, lava bombs with smoke trails, pyroclastic flows racing down the slopes, lava fountains. Push it further and the whole mountain blows apart. |
| E02 | Dive into the volcano | Fly a plane straight into the crater: heat shimmer, the canopy glowing, a lava-splash fireball, and the volcano answers with an eruption. Cinematic camera all the way down. |
| E03 | Lightning vs planes | In storms, and constantly in the storm realm, huge branching bolts hit planes: each strike sets an engine on fire, rips a flap off, splits a wing or snaps the tail. Enough hits and the plane comes apart in the sky. |
| E04 | Tsunami | Drop a meteor or a doomsday bomb into a sea: a giant wave rises and rolls onto islands and coasts, lifting ships, sweeping cars away and smashing towns. |
| E05 | Landslides & avalanches | Explosions on steep slopes release avalanches and landslides: walls of snow, mud and rock that bury roads, sweep cars off cliffs and flatten the villages below. |
| E06 | Glacier calving | Huge ice cliffs crack and collapse into the sea with towering splashes and waves; blast an ice shelf and watch kilometres of ice break away. |
| E07 | Lava meets the sea | Where lava reaches the water: violent steam explosions, a boiling sea, new black rock forming. Planes flying through the steam plumes get thrown around. |
| E08 | Apocalypse button | One button for the end of the world: meteor shower, lightning storm, erupting volcanoes, tornadoes and earthquakes all at once, with a cinematic camera touring the destruction. |
| E09 | Moonfall | A fragment of the moon grows in the sky for a minute while the light turns strange, then it hits: the biggest explosion in the game and a crater kilometres wide. |

### Roads, cities & places

| ID | Feature | What it is |
|---|---|---|

| S02 | Airports everywhere | 6+ airport types: international hub, regional strip, desert air base, mountain altiport, island runway, tree-branch airstrip, military base. Each has airliners and all 3 fighter jets ready. |
| S03 | Big farms | Large farms with barns, silos, crop fields, tractors, hay bales, fences and animals everywhere. Fields burn, silos explode, cows fly. Spread across the farmland ring. |
| S05 | Towns & villages | Procedural small towns styled per biome along the roads: gas stations, diners, motels, water towers, churches, main streets. Destructible and full of people. |
| S06 | Stadiums & arenas | Stadiums packed with crowds, a racetrack with grandstands, a demolition-derby arena. Land a plane on the pitch mid-match. |
| S07 | Chain-reaction sites | Fuel depots, refineries, gas stations, a fireworks factory, power plants: one hit starts a chain of explosions that spreads for 30 seconds, fireworks included. |
| S08 | Bridges & dams | Long suspension bridges over seas, huge dams, viaducts. Bridges snap with cars on them; a broken dam releases a (cheap, faked) flood wave. |
| S09 | Military bases | Hangars, tanks, radars, air-defence turrets, bunkers and ammo dumps. Tanks to steal, bunkers to blast, ammo dumps to chain. |
| S10 | Theme park | A roller coaster you can derail, a ferris wheel that breaks loose and rolls away, a drop tower, giant inflatable mascots. |
| S11 | Wind farms & power lines | Rows of wind turbines that topple and fling their blades, power lines that snap and spark, pylons that fall like dominoes. |
| S12 | Rocket launch site | A launch pad with a rocket that lifts off every few minutes. Fly into it mid-launch, or blow it up on the pad for the biggest fireball in the game. |
| R01 | Endless road network | Highways, country roads and biome roads connect every city, airport and wonder, generated on the fly from the seed. From anywhere, a road leads to the next interesting place. |
| R02 | Biome road styles | Crystal bridges, roads spiralling up titan trees, candy-stripe roads, neon light-trail roads, ice roads, bone bridges, chain bridges between floating isles. |
| R04 | Dense traffic | Lots of cars of all shapes on every road: instanced far away, real physics near you. Highway jams, convoys and rush hour, ready for 100-car pileups. Drivers swerve, brake and panic. |
| R05 | Stunt ramps everywhere | Kickers, mega-jumps, loops, half-pipes and launch ramps by the roads in every biome, some aimed at wonders (ramp into the titan-tree canopy, ramp over the canyon). |
| R06 | Police & emergency | Police chase you when you cause chaos (just for fun, no arrests), roadblocks to smash, fire trucks and ambulances that arrive at big crashes and become targets too. |
| C05 | Farm & wild animals | Cows, pigs, sheep, chickens and horses on farms; herds and bird flocks in the wild. They wander, stampede when scared, and ragdoll and fly when blown up. |
| Y03 | Giant boulder run | A 100 m boulder released from a mountain top rolls down through towns, forests and highways, flattening everything. Ride it, chase it, or stand in its way. |
| Y07 | Space jump | Teleport to 30 km up, see the whole world below, then skydive or dive a jet straight down into a wonder. |
| Y09 | Hyperloop tube | A glass hyperloop tube across biomes with pods at 1000 km/h. Break the tube and the pods fly out. |

### Destruction & ground machines

| ID | Feature | What it is |
|---|---|---|

| S04 | Car garages & showrooms | Garages and dealerships in every town: drive in to customize and repaint, pick any car from the showroom. Big glass windows to crash through at full speed. |
| R03 | Railways & trains | Rail lines across biomes with freight and passenger trains. Derail them, park a tanker on the tracks, bomb the bridge as a train crosses; carriages concertina and roll. |
| V01 | Vehicle generator | Data-driven vehicles: size, mass, wheels, engine, body-shape recipe. Dozens of cars from one generator, sharing materials and instancing, all drivable and destructible. |
| V02 | 25+ cars | Microcar, hatchback, sedan, coupe, sports, supercar, muscle, wagon, SUV, pickup, van, taxi, police, ambulance, fire truck, limo, bus, school bus, double-decker, monster truck, go-kart, rally, tow truck… |
| V03 | Trucks | Semi trucks with real trailers: fuel tanker (huge explosion), car carrier (spills its cars), log truck, container truck, cement mixer, dump truck, a road train with 3 trailers. Trailers jackknife and detach. |
| V04 | Heavy machines | Battle tank with a cannon, bulldozer, excavator, tractor with plough, a mining truck as big as a house, a 20 m monster truck that drives over buses. |
| V05 | Damage 2.0 | Bodies crumple where they're hit, parts detach (doors, hoods, wheels, bumpers), fuel leaks and ignites, cars split in half at high speed. Same for trucks and their trailers. |
| V06 | Motorbikes & quads | Motorbike, scooter and quad bike with simple, stable physics and a rider who ragdolls off on impact and cartwheels far. |
| V07 | Absurd vehicles | Rocket sled, jet-engine car, wrecking-ball truck, a car with a 30 m snowplough, a giant hamster ball, a sofa with an engine. Pure crash toys. |
| V08 | Vehicle weapon mounts | Every vehicle can carry a loadout: roof missiles, hood guns, rear mines, a ram plough. Pick it from the god menu or the garage. |
| D01 | Destruction core | Every building, tree, prop and structure has health and breaks. One damage API for impacts, explosions, beams and bullets. Pooled debris that settles into cheap static rubble. |
| D02 | Destructible cities | Buildings fracture floor by floor, facades peel off, towers collapse into dust walls and leave rubble piles. Works for the start city, towns, canopy cities, everything. Restores on reset. |
| D03 | Structural collapse | Knock out the base and the top falls; skyscrapers lean and topple onto their neighbours in a domino chain; bridges snap; titan trees fall for kilometres; megastructures crumble in stages. |
| D04 | Craters & scorch marks | Explosions leave craters, scorch decals and burning debris on terrain and roads (pooled, fading). Meteors and nukes leave big ones you can drive into. |
| D05 | Fire spread | Fires spread through forests, fields, farms and buildings, with smoke columns visible from kilometres away, then burn out to blackened ground. |
| D06 | Glass everywhere | Shop windows, skyscraper glass walls, greenhouses and crystal-biome pieces shatter into glittering shards that rain down. |
| Y06 | Wrecking-ball cranes | Construction sites with cranes and wrecking balls: swing them through buildings, or cut the cable mid-swing. |
| Y08 | Helicopter magnet | Pick up cars, trucks and even small planes with a helicopter magnet, and drop them from 1 km onto anything. |
| D07 | Controlled demolition | Place charges on a skyscraper's floors and columns, then fire them in sequence: the building implodes into a dust cloud. Place them wrong and it topples sideways onto the next tower. |
| D08 | Pipelines & gas mains | Gas mains under every street and pipelines across biomes: one explosion races along the pipe, blowing manholes into the air, flipping cars and drawing a line of fire to the horizon. |

### Air, sea & weapons

| ID | Feature | What it is |
|---|---|---|

| P01 | 3 fighter jets | Three original jets at every airport: Viper (light, agile, guns), Hammerhead (heavy twin-engine, missiles and bombs), Wraith (stealth, forward-swept, fastest). Distinct handling and sounds. |
| P02 | SHOOT DOWN button | In a jet, pick any plane (look at it or tap it on the map): the autopilot flies an intercept like RAM, but brakes into a firing slot ~250 m behind, matches speed, cinematic shot, then you take over and fire. |
| P03 | Jet weapons | Cannon with tracers and impact sparks, heat-seeking missiles with a lock tone, rocket pods, bombs, cluster bombs and flares. Hits break planes apart through the existing breakup system. |
| P04 | Busy skies | Hundreds of planes flying between airports, simulated as cheap data; only the few near you render as real planes. All of them show on the map; any can be targeted, rammed or shot down. |
| P05 | Helicopters | Attack helicopter, transport chopper, news chopper. Hover, strafe, spin out when hit; rotor blades fly off and slice through things. |
| P06 | Bomber runs | A heavy bomber that carpet-bombs a line across a city, plus a 'call a bomber' god-menu action: draw the line on the map, watch the run from a cinematic cam. |
| P07 | More aircraft | Cargo plane with a rear ramp (cars fall out), blimp, seaplane, a giant 8-engine fantasy flying boat, gliders, a paraglider. |
| P08 | AI dogfights | Jets dogfight in the sky on their own; join in, or watch missed missiles hit airliners and buildings below. |
| X01 | Weapon system & wheel | One system for every weapon on foot, hero, car, truck and plane: bullets, rockets, beams, thrown bombs. Damage reaches everything through the destruction core. Weapon wheel on PC, pad and phone. |
| X02 | Car missiles | Missile launchers on any car: homing missiles that lock onto cars, trucks, buildings and planes, an 8-rocket salvo, a single huge bunker buster. Fire while driving flat out. |
| X03 | Guns | Machine guns on cars and jets, a minigun on foot, tracers, shell casings and impact sparks. Pooled and cheap, so you can hold the trigger forever. |
| X04 | Bombs & explosives | Sticky bombs, C4 with a remote detonator (place 10, blow them all), timed bombs, mines, explosive barrels, grenade launcher. Throw from the car window or drop from a plane. |
| X05 | Airstrikes & artillery | Mark a spot: cruise missiles arrive, an artillery barrage walks down the street, a carpet-bomb line, a bunker buster from orbit. Cinematic camera on the impact. |
| X06 | Doomsday weapons | Nuke (upgraded), an orbital laser that carves a line, a black-hole bomb that sucks everything in then bursts, a gravity bomb (everything floats), a freeze bomb, a tornado launcher. |
| X07 | Gravity gun | Grab any car, truck, plane piece, cow or person; hold it, spin it, throw it at 300 km/h. Works on foot, as the hero and from a helicopter. |
| X08 | Weird weapons | Ragdoll cannon (fires people), car launcher, cow catapult, a bubble gun that lifts things, a grow/shrink ray that makes a car giant or a jumbo tiny. |
| Y01 | Car cannon | A giant cannon that fires cars (or you) across the map at any target. Aim it from the map, watch the flight from a chase cam. |
| Y11 | Jumbo formation | Spawn a line of 20 jumbos flying in formation toward a target of your choice. Pure spectacle. |
| SH01 | Ship fleet: 8 models | Speedboat, fishing trawler, superyacht, car ferry, container ship, oil tanker, cruise liner and aircraft carrier: real proportions, distinct silhouettes, sailing shipping lanes across every sea. |
| SH02 | Drive any ship | Board any ship like a plane (F) and take the helm: throttle, rudder, horn, cameras, real buoyancy and huge momentum. Ram other ships, beach a tanker on an island, crash a liner into a harbour. |
| SH03 | Sinking & breakup | Ships flood compartment by compartment, list, burn and explode; big hulls split in two like the Titanic, the stern rising before both halves sink. Burning oil on the water, people jumping, lifeboats. |
| SH04 | Massive ships | A 450 m mega-liner with 20 decks and a supercarrier with parked jets you can launch from its catapult. In the fantasy seas: a floating city ship. |
| SH05 | Planes vs ships | Fly a jumbo into a cruise liner, land a jet on the carrier, dive-bomb a container ship and watch the containers spill and float. Both sides break apart through the breakup system. |
| Y14 | Balloons & air shows | Hot-air-balloon festivals drifting over valleys and air-show formations looping above airports: things to fly through, scatter and crash into. |

### Hero, people & spectacle

| ID | Feature | What it is |
|---|---|---|

| H01 | Ki hero | An original anime-style martial artist (classic fighting-anime powers, not a copy of any character). Flies at supersonic speed, punches, kicks, dashes. Become him anytime, anywhere. |
| H02 | Ki blasts & mega beam | Rapid ki shots, a charged mega beam that carves through buildings, mountains and planes, a sweeping beam, and a ground-pound shockwave that flips every car around you. |
| H03 | Combos | Rush combos on any target: punch chains, uppercut launch, blink behind, hammer-fist down into a crater. Combos work on people, cars, trucks, planes and buildings. |
| H04 | Power forms | Three aura forms that power you up: gold, blue, violet. Transformation cinematic: ground cracks, rocks float, shockwave, camera shake. Each form scales speed, damage and effects. |
| H05 | Hero vs planes | Grab a flying plane, throw it, drag it into the ground, ride its wing, punch through the fuselage, beam the engines. Or puppet any plane: pick a target and send it crashing down, camera following. |
| H06 | Hero inside planes | Board a plane as the hero: smash out through the cabin, rip a wing off from inside, or take the controls. Then fly out and finish it off. Full control at all times. |
| H07 | Giant energy orb | Raise both hands and gather energy for a few seconds while the sky darkens, then throw a 100 m orb that wipes out a city block with a dome-shaped blast and a huge shockwave. |
| H08 | Blink & speed moves | Instant blink-teleport to where you look, afterimage dodges, a super-speed dash that leaves a sonic boom and a trail of flipped cars. |
| H09 | Rival fighter boss | An AI rival with the same powers fights you in the city and the sky: beam clashes, punches through skyscrapers, missed shots that down planes and level blocks. Health bars. |
| H10 | Beam struggle & finishers | When beams collide, mash to push back; cinematic finishers with slow-mo and wide shots. Works against the rival and against giant creatures. |
| C01 | Character system | Low-poly procedural humans with a skeleton and procedural animation (walk, run, fly, punch, fall, sit), shared by the player, NPCs, pilots, passengers and the hero. Instanced crowds. |
| C02 | Character customizer | Body, height, skin, face, hair, outfits, colours, hats, capes, glasses, aura colour. Save several characters, share them as a code, use them on foot and as the hero. |
| C03 | Ragdolls | Cheap verlet ragdolls for every person and the player: hits launch bodies cartwheeling, they bounce off cars and walls, fly from explosions. 64–256 active; the rest settle into frozen poses. |
| C04 | Crowds 2.0 | Thousands of people, instanced: they walk, chat, flee in waves, film with phones, cheer at explosions, gather around wrecks. Dense crowds in stadiums, beaches and plazas. |
| C06 | Giant creatures | Colossal gentle walkers in the fantasy rings, whales in the seas, sky whales over the floating isles. Huge, slow, crashable targets. |
| C07 | Skydive, parachute, wingsuit | Jump out of anything at any height: skydive, wingsuit through canyons and titan trees, open the parachute or don't. Become a plane again mid-air. |
| C08 | Reactions & passengers | Drivers bail out of burning cars, pilots eject from jets, passengers scream in falling planes, people dive away from oncoming cars. |
| F01 | Cinematic explosion kit | Layered explosions: flash, fireball, heat distortion, expanding shock ring, debris with smoke trails, dust skirt, rising smoke column, lingering fires, light pulse, distance-scaled camera shake. |
| F02 | Shockwaves | Visible shock rings that race across the ground, flatten grass and trees, push cars and people, shatter windows in sequence and kick up a dust wall. Scaled from grenade to nuke. |
| F09 | Huge water impacts | Planes and meteors hitting the sea throw massive spray walls, steam and rings of waves; cars skip across the water; wrecks sink trailing bubbles. |
| F10 | Visible from 10 km | Smoke columns, fire glow, mushroom clouds and dust plumes stay visible from far away as cheap far sprites, so every past crash marks the horizon. |
| F11 | Cinematic sound | Booms delayed by distance, deep low-frequency rumble, slow-mo audio stretch, sonic booms, crowd screams, creaking collapses, music stingers on epic moments. |
| F14 | Dynamic music | Music that follows the action: calm themes per biome, rising tension in flight, a big hit when things explode. All generated in code, nothing downloaded. |
| Y04 | UFO mothership | A giant UFO parks over a city, abducts cars and cows with a tractor beam and lasers buildings. Take it down with jets, tanks or the hero. |
| Y05 | Kaiju | A colossal original monster wades out of the sea and stomps a city. Fight it with jets, tanks or the hero, or just watch from a helicopter. |
| Y10 | Fireworks show | Night fireworks over the city on demand: fly a jet through the show, or blow up the launch barge. |
| F15 | Contrails & sonic booms | Contrails behind high planes, vapour cones at transonic speed, and supersonic low passes (jets or the hero) whose sonic boom shatters windows and knocks people over below. |
