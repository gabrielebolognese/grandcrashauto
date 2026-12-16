# T3 · Terra: world core & nature: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **W01 endless geography** (2026-12-16):
  - `src/terrain/gen/geo.ts` (pure, ABSOLUTE): part-3 coast functions moved here (re-exported by height.ts for the
    highway's `terrainSample`), `basinD` / `homeSeaD` (Halcyon Sea = old coasts ∩ two noisy ellipses, keep capsules
    protect the city coast), `seaField` / `noiseSeaD` (noise seas), `seaSigned` (union → `c`, cliff, `high`, `which`,
    `old`), `seaAt` / `halcyonSea` / `seasNear` / `shoreToward` (named seas, ids = 40 km cell of the field max).
  - `src/terrain/gen/river.ts`: `riverField` / `riverCarve` (used by rawHeight), `riverAt`, `riversInRect`
    (centreline samples), `riverNear`. Rivers follow the zero-lines of height.ts' long-valley noise (scale 5600).
  - `src/terrain/gen/coastSites.ts`: `cliffZonesInRect` (crumbling cliff zones), `straitsInRect` (isthmus/strait
    narrows, bottleneck test). Imports height.ts, so it can't live in geo.ts (cycle).
  - height.ts: `rawHeight` reads `seaSigned`; new basin profile (`CONFIG.terrain.geo.basin`); `high` cliff country
    (×5.5 cliffs + plateau fading 1.5–5 km inland); islet seamount skirts; lake bowl fades out (fixed a 70 m step);
    river carve after the coast shaping (+ mouth channel 200 m offshore). `TerrainInfo.river / riverLevel`.
  - biome.ts: `BIOME.river` (15), tinted riverbed + shingle banks (stand-in until O01 renders river water).
  - Ocean.ts: no water outside the land mask (seas are lakes); `bakeMaskNow()` sync bake at env warmup + teleports.
  - Terrain.ts: `setSuspended(on)` (G07), `seaDistance(x,z)`, POI `halcyon-shore` (far cliffs), `debugStats().geo`.
    Optional ITerrain members declared by module augmentation in `src/terrain/api.ts`.
  - `src/features/terra/`: commands `sea [list|cliffs|straits]`, `river`; Teleport provider `sea.<id>` (arrive 500 m);
    Codex W01; `gca.json().features.terra`.
  - CONFIG: `terrain.geo`, `terrain.river`; `world.planeWarnOffshore/planeFailOffshore = 1e9`, `world.worldLimit=false`.

## Gotchas
- `c` (sea distance) must stay CONTINUOUS: every early-out/gate in geo.ts is either exact or smoothly faded (a gated
  wobble or a fade-to-zero sea field made km jumps in c → terrain cliffs). Check with the bench `check` mode.
- Noise-sea distance = (thr − f)/√(|∇f|²+g₀²) near shores, linear proxy (thr − f)/g_T beyond ~2 km: the 6 km domain
  warp folds the field into 1 km channels where |∇f| → 0.
- `LatticeField` (256 m, bicubic Hermite, direct-mapped memo) replaces multi-octave smooth noise: copy corner values
  out before the next fetch (corners can share a slot). `Memo1` memoizes the 1-D coast functions (tile grids repeat x/z).
- Node bench: `node src/terrain/smoke/geobench.mjs map|bench|tile|check|probe|micro|places|rivers|sites|prof`
  (rolldown bundles the pure gen code; no browser). Timings are noisy on the shared laptop (±2×): compare in ONE
  process only if both versions are bundled; interleaving old+new code in one process skews the JIT.
- `rm -rf /tmp/...` is blocked by the auto-mode rules: use fresh dir names.

## Decisions
- Place ids are `sea.<id>` (Z00 kind.variant), not the spec's `sea:<id>`; `teleport 0_-1` also works (endsWith).
- Rivers use the existing valley noise (not a new 14 km field) so they lie in valleys; they dry out 1.5–3.5 km before
  the part-3 city coastline (old = 1) so the city coast stays exactly as it was.
- Narrows must be bottlenecks (open to ≥ 1.6× on both ends): ~3 within 45 km of the city (one strait at 16.5, 12.7 km).

## Follow-ups
- O01: render river water (riversInRect strips), extend `waterAt` to rivers, mask per body.
- W04: far shore visibility (ring haze hides the far Halcyon cliffs at 15+ km).
- R01 (T5): drop lattice nodes in seas (c < 150) / long sea chords; noise seas start ~13 km out.
- U02 (T2) / Minimap (T1): don't draw the flight-limit line when planeWarnOffshore ≥ 1e8 (it's off-screen now).
- Tile cost: geo adds ~0.1–0.5 µs/sample (lattice + memo); land now exists where the old ocean was (more land relief
  to generate in the 9–20 km ring) — re-measure `debugStats().pool` in game when the machine is quiet.
