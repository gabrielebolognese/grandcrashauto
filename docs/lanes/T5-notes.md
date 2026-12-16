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

## Gotchas
- Headless logic harness (no browser, cheap): `.smoke/r04h/` (gitignored): `harness.ts` (real city), `pileup.ts`
  (synthetic highway); bundle with rolldown: `node .smoke/r04h/build.mjs ./harness.ts ./out.mjs` (run from that dir,
  entry path must start with `./`). The machine is often heavily loaded: calibrate before trusting ms numbers.
- BatchedMesh needs identical attribute sets (position/normal/color/paintMask, Float32, non-indexed): `sanitize()`.
- RoadEdge got optional `laneOffset` / `laneW` (filled in CityGen.addEdge / makeSegs).
- Lead rule (2026-12-16): build, don't test: typecheck only, land with `--no-smoke`, at most one smoke run per task.

## Decisions
- Positions are absolute Float64 everywhere in traffic; render/physics subtract `origin.offset` → no originShift code.
- Pileup setup forces fog sight 70 m + slow reactions for 90 s (the weather itself fades in slowly).
- Long rigid trucks (> 9.5 m) never turn into slow city streets (buses may).

## Follow-ups
- R04: switch to V01 fleet batches/spawn, D01 registration, F11 honk audio (listen to `traffic.honk`), country-road
  traffic once R01 adds country roads, C08 drivers bailing out, V03 semis for "drive against the flow".
