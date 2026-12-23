# TODO · Grand Crash Auto

Where the build stopped on 17 Dec 2026 at 14:45, when the lanes were shut down with the usage limit almost gone (endpoint v1210). 178 of the 182 part-4 feature specs were built then; the last four followed on 23 Dec.
Each line below is still to do. Specs live in `docs/part4/` and the lane system can pick them up again
(`docs/LANES.md`). Before adding one back to a lane queue, check
`public/endpoint.md`'s changelog in case it landed after this list was written.

## Done since 23 Dec

- **Z04 Impostors & giant LOD** (v1093, v1102, v1224). The service, the 16-view atlas and the home skyline were in.
  Added: far towns, far ships as impostor cards (off: `lod ships on`), mip levels + night glow in the atlas. Checked by
  typecheck and reading only: two smoke runs gave no picture (page load timeout, then the `?agent` clock backlog that
  TODO-Z04-b fixed in src/core/Engine.ts). Still to do (TODO-Z04-c): look at the far towns and the ship cards once with
  `scripts/scenarios/z04-look.mjs`, then switch the cards on (`cards` in src/features/ships/config.ts). There is no second far render
  pass on purpose: W04's far squash already draws the horizon unclipped in the normal pass, and a second pass would
  only add a scene traversal per frame (reasons at the top of `docs/part4/Z04.md`).

- **Z10 Auto quality governor** (v1097, v1226). The controller, ladder, setting, commands and film-mode reset were in.
  Added: the crowd step now really thins traffic and static crowds (nothing read those two caps); knobs come back on
  60 Hz screens (High could only go down there) and back off when a raise does not hold; CPU-bound frames leave the
  resolution alone; model detail and the post effects joined the ladder; steps no longer drop flying debris or trigger
  unrelated rebuilds; recording mode pauses it. Checked by typecheck and reading only.

- **Z11 Integration health** (v1118, v1227). The quick / full runs, the static checks and the fuzz soak were in, but
  nothing started them. Added the merge referee (`scripts/lanes/referee.mjs`): it checks every merge on main (typecheck,
  static, boot smoke, HUD overlap, perf compare against main as last accepted), does the full run every 6 merges or 12 h,
  finds the merge that broke something, takes it back and files a FIX- task with the repro. Health runs now build once,
  retry a failed step, and tell "the PC was busy" from "broken". **It is switched off and has never run**: to start it,
  run `scripts/lanes/setup.ps1` (adds the worktree `C:/gca/ref`), open `node scripts/lanes/referee.mjs`, and set
  `"referee": { "on": true }` in `C:/gca/control/config.json` (docs/LANES.md). Checked by typecheck and reading only.

- **Z12 Load time & bundle** (v1112, v1228, v1229). The vendor chunks, the bundle and load scripts and attract mode were in; no
  feature used the on-demand loading yet. Added: the hero with his 13 power packs, the editor, the customizer, the flat worlds,
  the garage, the map screen and the debug panel are now on-demand chunks (2.4 MB of source out of the first load, no static
  import left: `scripts/perf/graph.mjs`), fetched in idle time or on first use; commands, Become, Spawn cards and god items
  wait for them, and recordings (`?agent`) still load everything at boot. Shaders start compiling while the features still
  init, and the loading screen takes the start tap (at most ~6 s to the menu). The command runner (agent) stays in the main
  chunk on purpose: the menus, Codex and bookmarks use it all the time. Checked by typecheck and reading only. The spec's 2.5 MB
  gzip for the game code is still far off (it was 6.1 MB on 17 Dec): the next big step would be the biomes and big set pieces.

- **Far towns error in every take** (v1230). `api.known is not a function`: core replaced the API object a feature publishes in
  `create()` with its internal system, so `ctx.features.towns.known` was a Map. It keeps the published object now (13 features:
  towns, farms, power, kaiju, circus, exodus and others). Far towns also never throw any more: an error there hides them for 30 s
  with one console warning. Calls that had been failing silently get through again: a circus beside towns, evacuating a town,
  Atlas against the Kaiju, herds breaking farm fences. Checked by typecheck and reading only.

- **Open notes: water hitch, teleport timeouts, duplicate input** (v1230). **Nothing was measured**: typecheck and reading only.
  - Water: `water.car` asked for the exact ground under the car before its chunk was there, so roads and landmark pads
    were computed cold in one frame. Water and surface queries now use the quick arrival ground until the exact chunk is in;
    the lakes, sea and river of the new place are looked up in slices through `ctx.tasks`. New sub-spans: `water.warm`,
    `water.car.query`, `water.car.float`.
  - Teleports: the arrival waits for a square of chunks, but only those within a circle got the quick ground, so a corner
    chunk waited for its slow exact version. The whole square gets it now, jobs go out a frame earlier, arrival colliders no
    longer stop at the upload budget (one per frame on a slow PC), and after 0.7 s missing chunks are built on the main thread.
  - Duplicate input: Digit0 was registered by both the shrapnel ride and the Hive's recall in every mode, and `drones` was an
    alias in both the Hive and Neon City. Both were already fixed on 17 Dec (the ride reads 0 raw and leaves it to the Hive while
    that is in hand; `drones` is Neon City's show). Checked in the source: no key is bound twice in the 117 actions it can read
    (12 with computed keys are not covered). New: `health.mjs --static` fails on a key bound twice.

## Checks for later

- **Water + teleports (Z09-w)**: `node scripts/perf/teleport-timing.mjs` on a quiet PC: no `TO(colliders)` on the ring 3 ground
  hops, no `water` hitch at hop 9 (Bone wastes), `fstate streaming` → `prov.here` near 0. Then by hand: `shore lake speed 45`
  after a far teleport (the car must still skip and float), and a far arrival on a road over water (it must not float).
- **Duplicate input**: `?debug` once, the boot overlay should show no "bound twice" and no duplicate command.

- **Z12**: `node scripts/perf/bundle.mjs` (one build: new first-load size, change per folder), then
  `node scripts/perf/load.mjs --fast` and without `--fast` (4G phone: title ≤ 8 s, ≤ 8 MB, `armMs`, `boot.compileWaitMs`,
  `firstUse`). `node scripts/smoke.mjs --tag T1-z12 --scenario garage`. By hand in a normal tab (no ?agent), right after
  the title and with DevTools set to "Slow 4G": Become → Kestrel, World → Editor, N (map), Garage, `flat ice`,
  `become hero; wait 1; hero punch` in this order; tap while the loading screen still compiles (sound and full screen on a
  phone). One recorder take with a hero scene.

- **Z11**: when the PC has a quiet hour, in this order: `node scripts/health.mjs --quick`, then `--full` (never run yet:
  phone tour, scenarios, leak loops, hitch tour, audit, load, fuzz; expect small fixes). Then the referee:
  `referee.mjs --once --dry` on a green main, and once on a main with a deliberately broken merge: it must name that merge
  and prepare the revert without publishing it. Only then `"on": true`; keep `"revert": false` for the first day.

- **Z10**: `node scripts/smoke.mjs --tag T1-z10 --quality high --params agent --script scripts/scenarios/z10.mjs --scenario none`
  (about a minute after boot: GPU-like load, CPU load, recovery, spectacle, film, recording mode; never run yet). Then on a
  real 60 Hz screen: `apocalypse` on High, `quality governor` should show steps down and, a minute after it ends, step 0;
  `perf hitches` should name no shader compile at a step. The phone tour (Z07) with Auto quality on.

## Bonus features the lanes specced but did not build

The lanes invented these after their spec queues ran out. Every one has a full spec in `docs/part4/`.

| Spec | Feature |
|---|---|
| T2-N19 | Centuries: paint up to 10 000 years onto the world (rust, ivy, towers fall in time-lapse, fossilize a district) |
| T2-N20 | Jelly ray: towers, bridges and peaks turn to wobbling jelly that bounces trucks, then set mid-swing and crack |
| T4-N07 | Landfall: a Cat 5 hurricane comes ashore, storm surge floods the streets, roofs fly, the calm eye, the back wall |
| T4-N08 | Parting: split the sea into two 300 m walls of water, drive the seabed past wrecks, then the walls collapse |
| T5-N10 | Cascade: hillside stack-towns of 1,800 houses that avalanche into the sea and float |
| T5-N11 | Ladderlock: a nine-lock ship staircase that bursts like dominoes, an aqueduct over the motorway, a boat-lift wheel that rolls away |
| T6-N13 | Junkborn: every wreck in the city assembles into a 70 m giant of real cars you pilot |
| T8-N13 | Comet: the hero climbs to 100 km and falls on the city at Mach 20 |
| T8-N14 | Occupied: people in every lit window, roof and balcony; hits throw them out and snow paper over the city |
| T8-N15 | Walk Away: 8 action-movie tropes staged for real (walk away from blasts, sunglasses, Director's Cut) |

## Last tasks before shutdown: all landed

The lanes finished their last task before they were stopped, and no lane had unlanded work left:
Sky lens (T2-N21), swamp extras (B10-b), Deep Freeze (T4-N09), Zenith (T5-N12), Leviathan (T7-N07) and a
teleport-timing fix (Z09-v). Deep Freeze may still lack the last polish its session planned.

## Open performance and bug notes

- **Neon realm wet roads** (T3): T2-N16 added a small marked hook in `src/world/env/wet.ts` (void uniforms for
  'road' and 'ground'). Keep it when that file changes.
