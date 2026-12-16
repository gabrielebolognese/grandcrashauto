# T5 · Roads, cities & places: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **R04 Dense traffic** (`src/features/traffic/`, feature `traffic`, slot preVehicle, `ctx.features.traffic`):
  - `Lanes.ts` LaneNetwork: city RoadGraph edges + streamed highway EdgeRoutes resampled uniformly in ABSOLUTE
    Float64 (origin shifts never touch them). Road → Lanes (right-hand traffic, `lat` = right of travel), Junctions
    (city node ids `n<id>`, lattice keys `h<key>`; highway city exits merge into the city node). Spatial grid +
    `project(ax, az, maxD, fn)`. `signalState()` = the props' traffic-light phase (same hash/cycle, on `uTime`).
  - `TrafficSim.ts` SoA (cap 780): IDM + reaction delay (weather-scaled, TTC < 1.1 s = reflex), MOBIL-lite, signals,
    stop-sign grants, zipper merges, turning Bézier curves, panic/reverse/U-turn, crashes (→ physical within 380 m,
    else virtual wreck), horn cascade, spawning by lane-length density inside `rEff` (car cap), despawn, wreck towing.
  - `TrafficPhysics.ts` kinematic pool (nearest cars, predictive wake when the player closes in), dynamic conversion,
    rest → frozen wrecks (body freed), blasts (velocity kicks), crunch → `parkedCarHit` sounds + damage.
  - `TrafficRender.ts` ONE BatchedMesh for near cars (multi-draw; per-instance RGBA: paint + state code bits
    brake/lights/indL/indR/flash/char×32) + 2 InstancedMesh far silhouettes + night beams (high). ~3–4 draws.
  - `kinds.ts`/`models.ts`: hero cars via `ctx.cars.instancingGeometry`, procedural van/bus/box/semi/tanker/carrier
    (+ carrierEmpty after a spill). TODO(V01): `fleet.batch(defId)` / `fleet.spawn` when T6 lands V01.
  - `TrafficSystem.ts` glue + API (wake, queryNear, panic, blast, spawnJam, spawnConvoy, pileupSetup, clearWrecks),
    carrier spill, tanker roulette (leak → fuel trail → r32 blast), secondary booms (budgeted), PILEUP ×N slow-mo.
  - Commands `cars`, `jam`, `convoy`, `pileup`; state `features.traffic`; god items World→Traffic; spawnables
    `traffic.*`; Codex R04; events `traffic.crash`, `traffic.honk` (F11 can play honks).
  - Old `src/highway/Traffic.ts` deleted; Highways exposes `trafficRoutes()`. The old settings toggle maps to light/off.
- **S02 Airports everywhere** (feature `airports`, slot postVehicle, `ctx.airports` = `ctx.features.airports`):
  - `src/world/gen/airportSite.ts` PURE `generateAirportSite(kind, ax, az, yaw, E, seed)` → AirportModel (ABSOLUTE):
    site frame x' along the runway A→B (yaw = runway heading), z' across, landside +z'. Kinds hub / regional / desert /
    military / altiport (sloped `PROFILE`) / island / branch. Tables shared with the lattice: `SITE_SIZE`, `RUNWAYS`
    (z', len, w, x offset), `CAR_PARK`, `PROFILE`, `STAND_BOX`. Stands for every type incl. viper/hammerhead/wraith
    (shelters = open-front arches) and `heli` pads. `tanks` + `vehicles` lists feed the runtime (ApronLife).
  - `src/features/airports/gen.ts` PURE lattice (9 km cells, 12 jittered tries, flattest of 6 headings, terraces up
    to ±42/52 m, 320 m from highway node-to-node lines, altiport ledge search in mountain cells): `airportSiteAtCell`,
    `airportSitesInRect`, `airportsNear(ax, az, r)` (P04), `airportSiteById`, `HOME_SITE`, `registerAirportSource`
    (O02/B16 pure sources, ids `isl.*` / `br.*`), terrain hooks `airportPadBlend` + `airportPadSegments`,
    `insideAirportPad` (highway planner avoids pads).
  - Terrain: `src/features/airports/padHook.ts` (no imports) breaks the cycle: `height.ts` sampleTerrain calls
    `PAD_HOOK.fn` (marked T5 hook), gen.ts installs it at load. `terrainSample.H()` and placement run with
    `PAD_STATE.off` (natural terrain) so the highway network never depends on pads. Corridor strips (gravel, no trees).
  - `AirportSystem.ts`: cell scan (30 km; S02-b: cells placed in `placeWorker.ts` via `placeClient.ts`, ≤ 2 in
    flight, results primed into gen.ts's memo with `primeAirportCell`; main-thread fallback 1 cell / 3 fast frames),
    ≤ 4 rendered within 12 km (far job: model → AirportRenderer deferred steps), near ≤ 3 km (site body: sloped slab
    pieces, lots, solids, cylinders; ApronLife; a static PlaneVisual per stand with LOD + fixed colliders + D01
    destructible that wrecks). Boarding: wraps `planes.board` + injects `planes.boardCandidate`; starts through
    P01's public `startAt(type, pose, 'ground', { before })` inside OUR fade (`fadeThen`), the pose computed at full
    black (origin-shift safe); T7's departure memory makes R respawn on that stand. `flyAt(type, ref, extra, fade)`,
    `takeOff(ref, type?)` (fade + runway, toast "Cleared for take-off"), `takeOffType` (save `airports.takeOffType`,
    follows the last plane flown), `runwayFor` (into the wind; altiport = downhill), places provider
    (`airport-<id>`, `airport-<id>-rwy`), `ignite`, state (+ `far`, `placement`).
  - `FarPlanes.ts` (S02-b): rendered-but-not-near airports get instanced silhouettes, ONE InstancedMesh per plane type
    for all far airports (the type's merged LOD-2 mesh found as child 'plane-lod2' of a throwaway PlaneVisual, damage
    variants aFx.y 5–8 + interior aFx.z < −0.5 stripped, position/normal/colour only, shared MeshStandardMaterial,
    instanceColor). Types build one per frame; boot warm-up mesh compiles the program. Every silhouette is a D01
    destructible (no body): far chains cook off (fuelFire ≤ 3 per airport, toast), wrecked stands are kept in
    `SiteRt.wrecked` (shared with the near statics: a far wreck arrives as a wreck, `wreckStatic(sp, quiet)`, no
    handle; `onDamageRestore` brings those back). Low quality draws only types ≥ 25 m.
  - Map "Take off here" (S02-b): U02 already pins every registered place (`airport-<id>`); T5 hook in
    `src/ui/map/MapScreen.ts` (pill above the card, F / pad RB) calls `ctx.airports.takeOffLabel/takeOff`
    (TODO(U02): move to `registerMapAction` when it exists).
  - `ApronLife.ts`: instanced tanks / fuel trucks / carts / windsocks (prop material + aTint/aInst), colliders on the
    site body, D01 `explodes` (tank r85, truck r26) → chain into the parked planes (STATIC_DMG r24–80), finale slow-mo.
  - `AirportRenderer` (src/world/render): bounds/elevation/render-origin per site, oriented + sloped grass, `pave()`
    sloped decals (`y1`), rotated/open arches, sloped fences ([x0,z0,x1,z1,y0,y1]), `buildStep()` time slicing.
  - Home airport: + 3 jet shelters (x −2060/−2110/−2160, z −40) + helipad; `airfieldFromCity` keeps known types only;
    `core/shiftData.ts` hook shifts `helipads` / `gate`. Agent hook: `fly <type> at <airport>` in `cmdFly`.
  - Commands `airports`, `airport info|go|fly|board|ignite|takeoff`; god items Chaos → Airports (finale), World →
    Airports (take off at the nearest, take-off plane choice); Codex S02; events
    `airports.loaded` / `airports.unloaded`; endpoint `public/endpoint/features/S02.md`.

- **R01 Endless road network** (pure net in `src/highway/net/`, feature `roads` in `src/features/roads/`):
  - `lattice.ts` highways in ALL directions: junction (i,j) exists iff its low-point search finds dry land
    (`dryLand`: W01 `seaC` ≥ nodeMinSea, not in a lake / river, ≥ nodeClear from city + home airport); negative node
    cache. Edge water rule `chordWater` (> maxWaterCrossing m of sea/lake → edge absent, rescue picks another).
    Lake City shore nodes stay special for row 0 i ≤ 2 / column −1 j ≤ 2 (old coastlines are exact there); trunks:
    row 0 east, column −1 north, column 0 north (forced). `EdgeRef.water`, `EdgeEnd.trim`, `EdgeClass` + country/spur.
  - `route.ts`: per-sample water (`wl`, sea/lake/river via `waterLevelAt`), deck targets seaDeck 15 / riverDeck 7,
    sky-high hump up to skyDeck 55 over ≥ 320 m of open water (not on the legacy `ref.sea` Coastal Bridge).
    Class-aware: `laneStart/laneWOf/outerOf(cls)`, `halfPavedMax(lanes, cls)`; minor roads: G 9.5 %, no tunnels /
    galleries, bridgeDrop 14, smaller smoothing; `highwaysAround` routes nearby highways INLINE (time-sliced) →
    `makeAvoid` DP cost + `findCrossings` → overpass (forced bridge, `noPier` ranges) or underpass under viaducts.
    Highways get `countryAvoid` (keep 110 m off country junctions, one junction per generator step).
  - `country.ts`: 1.6 km offset lattice `c<i>,<j>` (hwClear from highway junctions/chords, airports, home), chance
    0.55 + rescue, T-links (`teeLinks(hKey)`: best country junction each side, ≥ 30° off the highway line),
    `cNodeFrame` (straightest pair through, side roads ≥ 45° off with `trim`), `cNodeY`, `countryEdgeDesc`.
  - `spurs.ts`: gates from S02 airports (`airportGate`, `knownAirportSitesInRect` on the main thread) +
    `registerSpurSource` for W05/S01 → nearest country junction (highway fallback) within 3 km, grade-checked.
  - `net.ts`: `edgeDescAny`, `nodeAnyNet`, `allEdgesNearRect` (corridors skip country on rects > 24 km: map tiles).
  - `chunkBuild.ts` country path: dashed centre line, guard posts, curve chevrons (R < 220 m), single-column piers,
    lay-bys, `trimPads`; highway rail/median gaps at T-junction nodes (`teeDirsAt`). Country chunks 2× chunkLen.
  - `Highways.ts`: country scan job (`countryScanIter`, one junction per step, pre-warms CR+800+2·teeReach+cell),
    spurs only between scans, per-class unregister radii, far ribbon (country ≤ 3 km), graph edges `kind street2` +
    `net`/`style` (world/types RoadEdge add-only), `nearestRoad/roadY/routeCounts`, debugFlush re-plans every 100 ms.
  - Traffic (R04 Lanes) class-aware lanes; spurs excluded from `trafficRoutes()`.
  - Commands `roads`, `drive road …` (override of the built-in `drive`, plain `drive` = back in the car), `route`;
    god items World → Roads; Codex R01; junction cards on highways; endpoint `public/endpoint/features/R01.md`.

## Gotchas
- Headless logic harness (no browser, cheap): `.smoke/r04h/` (gitignored): `harness.ts` (real city), `pileup.ts`
  (synthetic highway); bundle with rolldown: `node .smoke/r04h/build.mjs ./harness.ts ./out.mjs` (run from that dir,
  entry path must start with `./`). The machine is often heavily loaded: calibrate before trusting ms numbers.
  S02 probes: `.smoke/s02h/` (`probe.ts` airportsNear + all kinds, `probe2.ts` altiports, `alti.ts`, `prof.ts`).
- BatchedMesh needs identical attribute sets (position/normal/color/paintMask, Float32, non-indexed): `sanitize()`.
- RoadEdge got optional `laneOffset` / `laneW` (filled in CityGen.addEdge / makeSegs).
- Lead rule (2026-12-16): build, don't test: typecheck only, land with `--no-smoke`, at most one smoke run per task.
- Shell: backticks inside `node -e "…"` are bash command substitution (it silently ate code twice): use the Edit tool.
- Placement cost was 22 ms/cell before early exits (padStats `maxRange`, coarse 5-point pre-check): keep them.
- Never import gen.ts from terrain/highway sampling code: only `padHook.ts` (import cycles → TDZ in prod bundles).
- R01 import graph: lattice ← gen(airports) ← country ← spurs ← net ← route. Never import country/spurs/net from
  lattice.ts or airports/gen.ts (cycle). Highway junction frames must never depend on country roads.
- Building a country junction costs ~25 terrain samples + dryLand + insideAirportPad (may place an airport cell):
  on the main thread only inside time-sliced jobs (the scan) — never in a synchronous query loop.

## Decisions
- Positions are absolute Float64 everywhere in traffic; render/physics subtract `origin.offset` → no originShift code.
- Pileup setup forces fog sight 70 m + slow reactions for 90 s (the weather itself fades in slowly).
- Long rigid trucks (> 9.5 m) never turn into slow city streets (buses may).
- S02: airport ids = lattice cell "i_j" (`home` for the start airport); places `airport-<id>` / `-rwy`.
- S02: no remote statics at `home` (the plane system parks its own planes there, incl. P01 jets on the new stands).
- S02: the terrain sits PAD_SINK 0.3 m under the airport ground meshes; the site slab collider is at the elevation.
- S02-b: placement moved to a worker although control/perf has no frame-time traces of it (only calls/tris/bodies):
  3–15 ms per cell on desktop ≈ 3× on phones, and a jet crosses a cell every 13 s. Same pure code + seed + config
  snapshot as the terrain workers → identical sites; sync callers (nearest, resolve, list) still place on demand.
- S02-b: our own fade around P01's startAt (not its `opts.fade`): the pose must be computed at full black.

## Follow-ups
- R04: switch to V01 fleet batches/spawn, D01 registration, F11 honk audio (listen to `traffic.honk`), C08 drivers
  bailing out, V03 semis for "drive against the flow"; country roads use MIX_HIGHWAY (semis on lanes 3.4 m wide).
- R01-b: W01 Narrows get a guaranteed bridge edge (today only edges whose chord crosses them get the sky hump);
  S08 `megaBridgeFor(seaId)` across the Halcyon (10 km S / W of the city is open sea: roads ring it); W05 calls
  `registerSpurSource` with `sitesInRect` gates; spurs joining a HIGHWAY junction need rail gaps (teeDirsAt only
  knows T-links); merge country chunks into chunk groups (1 draw per group); R02 renders `EdgeRoute.style`.
- S02: O02/B16 call `registerAirportSource`; S09 builds on kind `military`; P05
  parks a heli on `heli` stands / `helipads`; W05 airport tier + `padsInRect` replace the lattice and the height
  hook; U02's `registerMapAction` (slice B) replaces the MapScreen "Take off here" hook; G12 wonder cards can reuse
  `ctx.airports.takeOff`. Far silhouettes at night could blink beacons (one more instanced draw).
