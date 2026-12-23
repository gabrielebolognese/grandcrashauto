# Health log (Z11 · integration health)

One entry per health run (`HEALTH-N` tasks: T1 runs one every few lands), newest first. Machine data lives in
`C:/gca/control/perf/trend.jsonl` (one JSON line per smoke-measured commit) and `C:/gca/control/alerts.md`.

Entry format:

```
## YYYY-MM-DD HH:MM UTC · HEALTH-N · main <hash> (endpoint vN) · GREEN | YELLOW | RED
- Checks: typecheck · build · smoke desktop · smoke phone · overlay/page errors · endpoint · registry: ok / FAIL (why)
- Perf (smoke, quality medium, desktop / phone): draw calls · triangles · bodies · heap MB · programs (Δ vs baseline)
- Broke: what, repro command, screenshot path, owner lane + feature IDs (only when something failed)
- Action: none / fixed in <hash> / reverted <hash> + `task.mjs ask <Tn>`
- Watch: what to re-check next run
```

GREEN = nothing to do. YELLOW = works, but a budget or doc drifts (noted under Watch). RED = broken (fixed or
reverted in the same run). `referee` entries are written by `scripts/lanes/referee.mjs` with the revert they describe. Baseline: `C:/gca/control/perf/baseline.json` (pre-part-4, desktop medium: 115 calls,
383k triangles, 197 bodies, 177 MB, 64 programs). Rule: one smoke run per health task (desktop + `--mobile`).
Z11 runs: `node scripts/health.mjs --quick` (≤ 8 min) / `--full` (≤ 25 min) print a ≤ 15-line table and write
`health/last.json` + `health/history.jsonl`; paste its step lines into the entry's Checks. Static checks are one command: `node scripts/health.mjs --static --since <previous run's main hash>` (it also runs
`scripts/ownership.mjs`, the cross-lane edit lint).

## 2026-12-17 11:55 UTC · Z11 baseline · lane T1 b83b85e2 (main 7a5634cf + Z11 scripts) · GREEN
- Checks (first `node scripts/health.mjs --quick`, 255 s): typecheck ok 23 s · static ok (no FAIL, 8 WARN, since
  7a5634cf) · owners ok (OWNERS.json, 215 feature folders) · smoke ok (desktop, 0 page errors, 0 overlay) · overlap
  skip + perf skip (lane smoke budget: run them from a HEALTH task or `--step overlap,perf`)
- Perf (smoke, SwiftShader, desktop medium): 161 calls · 683k tris · load 102 s with the machine at 84 % CPU (contention)
- Broke: nothing. Static earlier flagged `lod` (Z04, now T7) without a Codex entry: WARN while untouched, FAIL once
  the folder changes again.
- Action: none
- Watch: first `--full` run (phone tour, scenarios, leak, hitch, audit, bundle, load, fuzz soak strip); Z12 attract
  mode on the title has never been looked at (`--scenario menu` screenshot); load.mjs never run

## 2026-12-17 04:14 UTC · HEALTH-810 · main 534a81c (endpoint v826), static to d74848d · YELLOW
- Checks: typecheck ok · build ok · smoke desktop: full scenario, 0 page / overlay errors, top bar clean · smoke phone:
  reached driving, 0 game errors, first screenshot starved (machine 86–95 % CPU, 1.7 GB free: not a game bug) ·
  endpoint: 826 consecutive changelog lines, no duplicate headings · static (`--since 860fa935`, 19 lands): 13 FAIL =
  undocumented aliases (fixed), 5 WARN shift() never called (4 false positives, 1 real: fixed).
- Perf (smoke, medium, desktop / phone): 161 / 106 calls · 554k / 298k tris · 493 / 363 bodies · 480 / 433 MB heap ·
  178 / 156 programs (desktop +13 calls / +24k tris vs HEALTH-797: Big Top, megaports, scrapyard, clockwork).
- Broke: nothing visible. 13 command aliases missing from endpoint.md (clockworks, gearspeed, cubeblast, pixeltower,
  skyshot, carcannon, bigtop, brinehorn, megaports, scrapyards, balloonfiesta, airshows, spacejump).
- Action: alias lines in the owning fragments (B20 B22 Y01 T8-N03 Y05 T5-N03 T6-N01 Y14 Y07); CircusSounds.shift
  forwarded from Audio.onOriginShift (T1 hook); health.mjs: `shift?(` in an interface counts (CameraOverride is
  shifted by the rig), a `shift(` nested inside a method (object-literal override) is not the class's own.
- Watch: phone tris 298k (budget 300k); allocations ports `position` getter `translation()`, Crusher lock
  `rotation()` (one-shot); next run `--since d74848d`.

## 2026-12-17 02:20 UTC · HEALTH-739 · main 96c379f (endpoint v754) · YELLOW
- Checks: typecheck ok · build ok · smoke desktop + phone: full scenario, every screenshot (machine 84–91 % CPU) ·
  page errors 0 · overlay errors 0 · top bar clean on every frame · static (`--since 02ec3ef`, 13 lands): no FAIL;
  WARN BoulderCam.shift never called (fixed), magnet `translation()` without target (command-only: left).
- Perf (smoke, medium, desktop / phone): 144 / 142 calls · 484k / 356k tris · 492 / 471 bodies · 433 / 443 MB heap ·
  166 / 162 programs (calls +21 / +25 vs HEALTH-712).
- Broke: nothing visible. Boulder chase cam (T1 hook in BoulderSystem originShift) jumped ≥ 128 m on a shift.
- Action: fixed in the HEALTH-739 land.
- Watch: phone draw calls 142 (budget 150). New since HEALTH-712: construction sites in every town, giant's table,
  hand of god, AI dogfights, boulder, magnet: attribute with `draws` / perf/run.mjs owners (Z03 / Z07).

## 2026-12-17 01:45 UTC · HEALTH-712 · main c8ebce9 (endpoint v727), static to 052fb88 · RED → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone: full scenario, every screenshot (machine 90–95 % CPU) ·
  page errors 0 · overlay errors 0 · static (`--since 2433e41`, 18 lands): no FAIL; re-run `--since c8ebce9` on the
  9 lands that arrived during the smoke: 5 FAIL (below). WARN GodHand.findIn `col.translation()` (grab / flick only,
  not per frame: left), `dams` lacks ids (S08 is bridges' id: cosmetic).
- Perf (smoke, medium, desktop / phone): 123 / 117 calls · 470k / 347k tris · 474 / 453 bodies · 441 / 419 MB heap ·
  161 / 159 programs (flat vs HEALTH-694).
- Broke: (1) a black strip across the top of the screen (3.5–14.5 vh, the top HUD hidden under it) on EVERY screen,
  desktop + phone, since bfa767c9 (T5 hero-struggle "Beam struggles & finishers", 01:33): `.fin-bars > div` gave the
  always-visible `.fb-skip` hint div the letterbox bar's black 11vh band (missed in HEALTH-694's screenshots).
  Screenshots `.smoke/T1-health712/*-02-driving.png`. (2) B21 (T4, giant table) registered `topple` = D03 collapse's
  alias, and Y06 (T6, cranes) aliased `cranes` = B01's harbour command: two boot-overlay errors on every load (one of
  each pair dead). (3) B21 aliases `dominos`, `houseofcards`, `cardhouse` undocumented.
- Action: fixed (T1 hooks): struggle.css bars scoped to `.fb-top/.fb-bot`, `.fb-skip` hidden until `.on`; B21's
  command is `tabletopple` (god items too), collapse's `topple chair|books|lamp|clock|toy|ball|teapot` forwards to it;
  Y06 drops the `cranes` alias, B01's `cranes go|tower|aim|swing|cut|…` forwards to `crane`; B21 / Y06 fragments.
- Watch: next run `--since 052fb88`. Look at the TOP of every screenshot (HUD bar covered = a CSS bleed).

## 2026-12-17 01:20 UTC · HEALTH-694 · main 2433e41 (endpoint v709) · YELLOW → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone: full scenario, every screenshot (machine 86–88 % CPU) ·
  page errors 0 · overlay: 1 boot error (below) · static (`--since ca845b8`, 18 lands): no FAIL; WARN `rocket` = T5's
  S12 groundwork helper (no index.ts yet), spur config change only widens, T5 S11 hook in Scatter.ts +33 lines.
- Perf (smoke, medium, desktop / phone): 122 / 116 calls · 463k / 329k tris · 473 / 453 bodies · 431 / 421 MB heap ·
  160 / 159 programs (desktop tris 381k → 463k, programs 148 → 160, heap 392 → 431 MB vs HEALTH-676).
- Broke: S11 (T5) registered `power` = a built-in agent word (the plane throttle synonym): boot overlay on every load
  and the whole `power …` wind-farm command was dead (the built-in ran). Repro: any `?debug` load.
- Action: fixed (T1 hook in src/features/power/index.ts): `override: true` + `power 80|+10|max|full|idle` forwards to
  `throttle` (fragment documents it). health.mjs now FAILs a command / alias named like a built-in agent word without
  override (static missed this class).
- Watch: desktop triangles 463k and programs 160 rising (Z03 / Z02), heap 431 MB; S12 rocket site when it lands.

## 2026-12-17 00:55 UTC · HEALTH-676 · main ca845b8 (endpoint v691) · YELLOW → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone: both reach `driving`, screenshots starved (machine 95–97 % CPU,
  0.8–3.4 GB free: not a game bug) · overlay: 4 registry boot errors (below) · static: 7 FAIL → 0 after the fixes.
- Perf (smoke, medium, desktop / phone): 112 / 106 calls · 381k / 308k tris · 375 / 401 bodies · 392 / 389 MB heap ·
  148 / 146 programs.
- Broke (boot errors, every load): agent state `mega` registered by SH04 ships AND B19 Megastructure wastes (B19's was
  ignored) · command `land` by O02 islands AND SH05 ships (`land carrier` was dead) · command `board` by P04 sky traffic
  AND T2-N06 storyboard (the whole storyboard command, incl. its `storyboard` alias, was dead: god items "board open /
  auto / demo" did nothing) · B19 `panel` = a built-in agent word (the debug panel ran: god item "Breach the nearest wall
  panel" and the Codex TRY IT did nothing).
- Action: the mega state + `panel` were fixed by T4 in parallel (B19 state `wastes`, `wallpanel`/`breach` + Agent hook for `panel drop`): took main's side · SH05 → `landcarrier`, islands' `land carrier|supercarrier|ship|on …`
  forwards to it · storyboard → `storyboard`, sky traffic's `board <non-plane word>` forwards to it (`board play` works
  again) · docs: mega/wall/timeloop aliases, landcarrier,
  storyboard · `@keyframes cl-pulse` duplicate → hero-struggle `hs-pulse` · storyboard BeatCamera gets `originShift`.
- Watch: shared-file "removed" lines since e8cdcc4 are union / record widenings (weather kinds, plane types, LOD /
  maxBodies maps) · `dams`, `rocket` feature folders lack ids / Codex · next run: `--since ca845b8`.

## 2026-12-17 00:12 UTC · HEALTH-639 · main d3066c4 (endpoint v654) · YELLOW → fixed
- Checks: typecheck ok (land gate) · build ok · smoke desktop ok (drive, explode, wreck, reset; load 85 s at 95 % CPU,
  1.8 GB free) · smoke phone ok (load 38 s) · page errors none · overlay none · console: SwiftShader ReadPixels stalls
  only · alerts.md: no open alert · endpoint: v654 = changelog head · static (`--since e8cdcc4`, 11 commits): 5 FAIL
  fixed, shared files add-only, ownership 3 cross-lane edits all marked
- Perf (smoke, quality medium, desktop / phone): 119 / 114 calls · 403k / 299k tris · 454 / 434 bodies · 378 / 364 MB ·
  149 / 149 programs (phone tris 246k → 299k: at the 300k phone budget; calls +12)
- Broke: undocumented aliases: B18 `sugarlands` / `sodageyser` / `cakemountain` / `gumballglobe` / `gumballflood`
  (src/features/biome-candy), S09 `sams` (src/missiles/SamSites.ts)
- Action: aliases added to public/endpoint/features/B18.md and S09-sam.md
- Watch: phone triangles at the budget (the smoke spawn is in the city, so not the new candy biome: Z07 should look) ·
  `dams` (S08) still without `ids` · heap 378 MB. Next run: `--since d3066c4`.

## 2026-12-17 23:46 UTC · HEALTH-621 · main 9ac9a47 (endpoint v636) · YELLOW → fixed
- Checks: typecheck ok · build ok · smoke desktop ok (drive, explode, wreck, reset; load 74 s at 95 % machine CPU) ·
  smoke phone INCONCLUSIVE (booted to `driving`, 0 errors, first screenshot starved: machine 98 % CPU, 2.9 GB free) ·
  page errors none · overlay none · console: SwiftShader ReadPixels stalls only · alerts.md: no open alert · static
  (`--since 2a3d377`, through e8cdcc4): 2 FAIL fixed, shared files add-only, ownership 7 cross-lane edits all marked
- Perf (smoke, quality medium, desktop / phone): 118 / 102 calls · 399k / 246k tris · 454 / 381 bodies · 365 / 346 MB ·
  146 / 133 programs (triangles down from 421k / 295k)
- Broke: F11 aliases `earrings` / `tinnitus` (src/audio/cine/register.ts) undocumented; N01 wrath Signature camera
  never shifted with the floating origin (its LOCAL centre jumps ≥ 128 m if a shift lands during the pull-back)
- Action: aliases added to public/endpoint/features/F11.md; T1 hook in features/god-wrath/Wrath.ts originShift →
  `sign.shift(delta)`
- Watch: `dams` feature (S08, T5) registers without `ids` (health WARN: per-feature Codex / fragment checks skip it);
  desktop WITNESS take (F03) in the explode / wreck / reset frames = known; heap 365 MB. Next run: `--since e8cdcc4`.

## 2026-12-17 00:30 UTC · HEALTH-609 · main 2a3d377 (endpoint v624) · YELLOW → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone ok (drive, explode, wreck, reset; loads 64 / 38 s at 90–93 %
  machine CPU) · page errors none · overlay none · console: SwiftShader ReadPixels stalls only · alerts.md: no open
  alert · static (`--since 0726d0b`, 26 commits): no FAIL · endpoint v624 = changelog head, v1–v624 contiguous, §13 =
  133 fragments, 412 command names / aliases documented · shared files add-only · ownership: 7 cross-lane edits, all
  marked · 1 WARN: `body.translation()` without a target in biome-bones/skeleton.ts addCollider (per collider add,
  not per frame: ok)
- Perf (smoke, quality medium, desktop / phone): 118 / 117 calls · 421k / 295k tris · 454 / 435 bodies · 366 / 357 MB ·
  145 / 145 programs (phone triangles now under the 300k budget)
- Broke: desktop reset frame showed the F03 letterbox + dimmed HUD around the respawned car: when the director shot
  had already ended (natural end / `skipCinematic`), `cancel('reset')` returned early on `phase === 'idle'` and the bars
  stayed through their 1.2 s minimum on-time / fade-out (repro `?autostart`, X, wait 2 s, R). Phone reset frame = the
  sunburst fade still running at +1.2 s under SwiftShader (timing, not a bug)
- Action: T1 hooks in camera/director/Director.ts (`carReset` → `view.cinematic(false, true)` always) and
  features/director/Overlay.ts (an instant off also cuts a running fade-out)
- Watch: distant place labels still overlap in the explode / reset frames ("Pyramid of Mormar" / "Kings Hollow" /
  "Stony Ashford Mill"; label declutter, owner of the place labels); heap 366 MB (349 at HEALTH-566). Next run:
  `--since 2a3d377`.

## 2026-12-16 23:05 UTC · HEALTH-583 · main 0726d0b (endpoint v598) · YELLOW → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone ok (drive, explode, wreck, reset; loads 54 / 41 s at 91–92 %
  machine CPU) · page errors none · overlay none · console: SwiftShader ReadPixels stalls only · alerts.md: no open
  alert · static (`--since c31a9af`, 17 commits): 3 FAIL = undocumented aliases (`bombers`, `stormcrow` P06,
  `clonearmy` Y12) · WARN BomberCam.shift() never called (no originShift handler in bomber/) · 3 new allocating
  Rapier getters (god-clones target lookup, islands Structures build): one-shot, ok · shared files: 5 changed lines
  (plane type unions / config widened) · ownership: 8 cross-lane edits, all marked; T2 Y12 hooks in T8's
  hero-beams (+32) / hero-orb (+50) are over 30 lines
- Perf (smoke, quality medium, desktop / phone): 117 / 118 calls · 444k / 357k tris · 454 / 439 bodies · 359 / 355 MB ·
  141 / 140 programs
- Action: aliases documented in P06.md / Y12.md; T1 hook in src/features/bomber/index.ts forwards `originShift` to
  BomberCam.shift (the cinematic's smoothed pose jumped 128 m on a shift)
- Watch: phone reset frame showed two distance place labels overlapping ("Starling Rock" / "Puffin Skerries"):
  cosmetic, label declutter; Y12 hooks in T8 files (size). Next run: `--since 0726d0b`.

## 2026-12-16 22:42 UTC · HEALTH-566 · main c31a9af (endpoint v581) · RED → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone ok (drive, explode, wreck, reset; loads 55 / 30 s at 86–93 %
  machine CPU) · page errors none · console: SwiftShader ReadPixels stalls + ONE overlay error on every load:
  `[registry] duplicate agent command "beach" from "lakecity" and "ships"` (B01 `beaches` landed with alias `beach`,
  which shadowed SH0x's `beach` = run a ship aground) · static (`--since 6140373`, 28 commits): 4 FAIL = undocumented
  aliases (`armageddon`, `endoftheworld` E08, `damagecounter` Y13, `heliramp` P05) · shared files: 1 changed line
  (`mobileScale` config, phone tour) · 2 allocating Rapier getters in vehicle/Debris.ts `buryStandIn` (once per buried
  piece, not per frame: ok) · ownership: 6 cross-lane edits, 5 marked (T2's `GodItem.hold?` in registry.ts: additive, ok)
- Perf (smoke, quality medium, desktop / phone): 113 / 113 calls · 447k / 348k triangles · 453 / 434 bodies ·
  349 / 344 MB · 140 / 139 programs (calls down from 154 at HEALTH-511: the lighter city / phone lands)
- Broke: every load showed the duplicate-command overlay; `beach` ran the lake-city beach list instead of the ships one
- Action: `beach` fixed in parallel by the B01 lane (kept theirs at rebase); T1 documented the 4 aliases
  in the E08 / Y13 / P05 fragments)
- Watch: heap 349 MB (316 at HEALTH-511); smoke car still never moves under SwiftShader (known); next `--since c31a9af`

## 2026-12-16 21:40 UTC · HEALTH-511 · main b14e1b1 (endpoint v526) · RED → fixed
- Checks: typecheck ok · build ok · smoke desktop + phone ok (drive, explode, wreck, reset; loads 40 / 28 s at 85 %
  machine CPU) · page errors none · console: SwiftShader ReadPixels stalls + ONE overlay error on every load:
  `[registry] duplicate agent command "landmarks" from "landmarks" and "wondersUi"` (G12 `landmarks [kind]` landed
  21:46 local, W05 `landmarks [n]` at 22:02 loads first → G12's was dead) · static (`--since 0a3e530`, 41 commits):
  5 FAIL = that duplicate + 4 undocumented aliases (`stormrealm`, `stormtree` B25, `letgo` X07, `physics-stats` Z05)
  · shared files: 3 changed lines (replay / bridges config, spawnDef signature: widen) · 2 new allocating getters in
  gravitygun/GravityGun.ts (`translation()` without a target, X07) · ownership: 20 cross-lane edits, all marked, 1
  over 30 lines (T7 X07 in ragdolls/system.ts +31) · no open alerts.
- Perf (smoke, quality medium, after reset): desktop 154 calls · 469k tris · ~415 bodies · 316 MB · 134 programs.
  Phone 153 calls · 410k tris · 415 bodies · 323 MB · 134 programs.
- Broke: the duplicate command (boot overlay on every load, every lane's smoke since 22:02 local).
- Action: G12's catalogue is `sights [kind]` now (wonders-ui; `wonders` is S01's); W05's `landmarks` forwards a
  non-numeric first word to it (`landmarks arch` still works). Aliases documented in the B25 / X07 / Z05 fragments.
  Static: no FAIL. Note: the smoke car never moves under SwiftShader (speedo 0–1 in every lane's 02/03 shots since
  at least 16:04): frame rate, not a land.
- Watch: GravityGun getters (X07) · phone draw calls 153 (budget 150). Next run: `--since b14e1b1`.

## 2026-12-16 21:05 UTC · HEALTH-470 · main 0a3e530 (endpoint v485) · YELLOW
- Checks: build ok · smoke desktop ok (drive, explode, wreck, reset; load 58 s at 95 % machine CPU) · smoke phone
  INCONCLUSIVE: the first screenshot starved at 97 % CPU, 1.6 GB free (smoke.mjs "machine saturated"); the page
  reached `driving` with no other page error and an empty overlay · console: only SwiftShader ReadPixels stalls ·
  static (`health.mjs --static --since 8a3b900`, 3 commits incl. S04 glass showroom): endpoint ok (v485 head) ·
  commands documented · registry ok · 115 `@keyframes` unique · shared files add-only · no new backdrop-filter /
  lights / allocation sites · 1 cross-lane edit, marked · no open alerts in control/alerts.md.
- Perf (smoke, quality medium): desktop after reset 163 calls · 559k tris · 423 bodies · 335 MB · 129 programs (first
  clean desktop numbers since HEALTH-458; frame includes the wreck fire + WITNESS take). Phone at load (before the
  starve): 136 calls · 339k tris · 322 bodies · 283 MB · 117 programs.
- Broke: nothing. Screenshots `.smoke/health/desktop-*.png` look right (06-reset shows F03's WITNESS take, known).
- Action: none.
- Watch: phone draw calls (153 last run, 136 at load this run; measure on a quiet machine) · desktop 559k tris after
  reset (Z03 / Z07) · phone smoke must pass on a quieter machine next run. Next run: `--since 0a3e530`.

## 2026-12-16 20:52 UTC · HEALTH-298 · main f984e21 smoked, static to 8a3b900 (endpoint v482) · YELLOW
- Checks: build ok · smoke phone ok (drive, explode, wreck, reset; load 30 s) · smoke desktop INCONCLUSIVE: the
  first screenshot starved at 95–100 % machine CPU, 3 GB free (smoke.mjs "machine saturated"); the page still
  reached `driving` with no page error and an empty overlay · page errors none · overlay none · static
  (`health.mjs --static --since 150181e`, 9 commits incl. X06 doomsday fields, H08 hero-blink, G12): endpoint ok
  (v482 head, contiguous, §13 = 102 fragments) · 272 commands / aliases documented · registry ok · 115 `@keyframes`
  unique · shared files add-only · no new backdrop-filter / lights / per-call allocation sites · 4 cross-lane
  edits, all marked · doomsday fields / laser and hero-blink shift on `originShift`.
- Perf (smoke, quality medium, phone) vs HEALTH-458: calls 146 → 153 (over the 150 phone budget) · triangles 461k →
  473k · bodies 422 → 424 · heap 289 → 312 MB · programs 119 → 120. Desktop numbers taken mid-starve (141 calls,
  397k tris at 01-start): not comparable.
- Broke: nothing. Cosmetic: in the orbit view after an explosion, three horizon place labels (Sulphurcrow, Clov
  Water, Larch Harbour) overlap each other (`.smoke/health/mobile-04-explode.png`).
- Action: none. The HEALTH-446 BLOCKED alert is closed (HEALTH-458 landed its leftovers without the blackout files).
- Watch: phone draw calls 153 > 150, new since HEALTH-458 = only B27 neon skyline (15fdf38) and S01 wonders on the
  horizon (f984e21) in view from the city (Z03 / Z07: attribute with `perf/run.mjs` draw owners) · desktop smoke
  must pass on a quieter machine next run.

## 2026-12-16 20:50 UTC · HEALTH-458 · main 150181e (endpoint v473) · GREEN
- Checks: build ok · smoke desktop + phone ok (drive, explode, wreck, reset; loads 74 / 27 s, machine 83 % CPU, 2 GB
  free) · page errors none · overlay none · endpoint ok (v473 head) · commands FAIL → fixed: X06 alias `doom` was
  undocumented · registry ok · static (--since feb8503): shared files add-only, no new backdrop-filter / lights.
- Perf (smoke, quality medium, desktop / phone) vs HEALTH-446: calls 158 → 158 / 146 → 146 · triangles 533k → 534k
  / 463k → 461k · bodies 419 → 416 / 416 → 422 · heap 293 → 294 / 288 → 289 MB · programs 119 → 119. Flat.
- Action: landed HEALTH-446's leftovers (alias docs, StrikeCam / BrushCam shift hooks, worker-silence timeouts,
  health.mjs skips) WITHOUT its blackout edits (T4's `powercut` fix stands), + X06 `doom` alias line.
- Watch: hero-orb Sea.ts ship roll uses target-less `linvel()/angvel()` (one-shot per ship per wave, not per frame:
  fine); bodies ~420 vs the 400 desktop budget (Z05); phone triangles 461k vs 300k (Z07).

## 2026-12-16 20:40 UTC · HEALTH-446 · main feb8503 (endpoint v461) · YELLOW
First smoke since v272 that ran the full scenario (HEALTH-277 was inconclusive): 151 commits since 8c5f485 (v310).
- Checks: typecheck ok · build ok · smoke desktop + phone ok (drive, explode, wreck, reset; loads 68 / 37 s with the
  machine at 92–95 % CPU, 1.6 GB free) · page errors none · overlay FAIL → fixed: `blackout` registered twice (B27
  neoncity v451 vs E03 planes avionics; the plane one was silently dead) and `[highways] network worker stopped
  answering` (desktop: the 12 s timeout counted QUEUE time, so a saturated CPU tripped it while the worker still
  answered → main-thread fallback = hitches) · endpoint ok (v461 head, chain contiguous, §13 = 98 fragments) ·
  commands FAIL → fixed (10 undocumented aliases: contraption(s), volcanodive, crowdbrush, phys, gzone, gravzone, v08,
  holo, neontitans) · registry ok · CSS 112 `@keyframes` unique · no new backdrop-filter / lights · ownership: 29
  cross-lane code edits, all marked · originShift: X05 StrikeCam and G05 BrushCam never shifted (fixed); ShipCam
  (empty body) and the biome-violet structures (called through `VStructure`) were false positives (health.mjs skips
  both shapes now).
- Perf (smoke, quality medium, desktop / phone) vs HEALTH-257 (v272): calls 149 → 158 / 146 → 146 · triangles 532k
  → 533k / 457k → 463k · bodies 283 → 419 / 290 → 416 · heap 237 → 293 / 238 → 288 MB · programs 90 → 119.
- Action: NOT LANDED (task blocked): T4 fixed the `blackout` duplicate in parallel (e2aefc4: neon = `powercut`, plane
  keeps `blackout`); my commit's blackout edits (src/plane/Blackout.ts, src/features/neoncity/index.ts,
  E03-blackout.md) must be dropped before landing, the rest stands. Planned in the commit: plane command renamed `avionics` (B27's `blackout` forwards `blackout <s>`, and a bare
  / `off` one in a plane, to it; E03 fragment updated), alias lines in 7 fragments, StrikeCam / BrushCam shift hooks,
  NetClient + airports placeClient time out only after 12 s of worker SILENCE, health.mjs false-positive skips.
- Watch: bodies +136 in 190 lands (Z05: who holds them at the spawn?), shader programs +29 (Z02 warm-up coverage),
  heap +56 MB, desktop draw calls 158 (> 150 phone budget, phone 146). 5 new per-call Rapier getters without a target
  (arenas Match, biome-titans near, editor Placed ×2, towns TownSystem): check none is per frame. Next run:
  `--since feb8503`.

## 2026-12-16 13:00 UTC · HEALTH-277 · main dfbc916 (endpoint v292) · YELLOW
Lands since HEALTH-257 (smoked v272, static through v273): G11 Codex manual / WHAT'S NEW reel / F1 ×3 (T2), B16-b
titan landmarks come down + fallen titans plough their bed (T4), W07 biome skies ×3 (T3), S07-b far chain sites ×2
(T5), H05 Kestrel vs planes ×3 (T8), V05 cars split in two ×2 (T6), exact Rapier handle lookups + nogc sweep (T1).
v293–v310 (V05-b ×3, G07 flat worlds / ice sheet / salt flat ×4, meteor impact winter, S08 bridges that fall ×3,
B02 farmland ×3, SH01 ships ×2, H05-b, NOGC-T7) landed during the run: static checks + typecheck, not smoked.
- Checks: typecheck ok (through v310) · build ok (smoke build 7.7 s) · smoke desktop + phone INCONCLUSIVE: the first
  screenshot timed out on both ("page visible, no backdrop-filter: renderer too slow or stuck"), loads 77 / 52 s
  (HEALTH-257: 47 / 33) · no other page error · error overlay empty on both · state driving, car at the spawn, not a
  wreck · T7's SH01 smoke 2 min later failed the same way on 9558e28 + SH01, and 9558e28 (v272) passed HEALTH-257 at
  11:58 → no land did this: non-lane jobs saturated the laptop (CPU 100 % on all 16 cores, ~2 GB RAM free; open alert
  in control/alerts.md) · endpoint ok (v303 = changelog head, v1–v303 contiguous, §13 = the 68 fragments) · commands
  FAIL → fixed (SH01's `boat` alias was undocumented; now 176 names / aliases) · registry ok (every feature: Codex,
  command / state, fragment) · CSS scoped, 94 `@keyframes` unique (health.mjs read `@media a, b` as a selector list:
  false WARN on codex.css, fixed) · shared files add-only · no new backdrop-filter / lights · ownership: every
  cross-lane edit marked · floating origin: three cameras never shifted (Broke) · S08 bridges ok (stand-in batch is
  root-relative and rebased, root shifted by core) · G07 flat worlds ok (own handler, `noOriginShift` ground).
- Perf: NOT comparable (info read at the spawn 31 s after boot, never driven; trend row marked `inconclusive`):
  desktop 132 calls · 394k tris · 183 bodies · 236 MB · 80 programs; phone 118 · 338k · 220 · 223 MB · 80.
- Broke: `originShift` never reached three cameras (the class of HEALTH-257's ChainCam): H05 PuppetCam (T8: side /
  hold shots keep a fixed `shot` point → the camera jumps ≥ 128 m when the origin shifts mid-shot), P03 BombCam (T7:
  smoothed `pos` + held impact point; a jet crosses the 2 km shift distance every ~8 s, so a bomb cam often lurches or
  holds the aftermath on a stale spot), X02 BusterCam (T7: same pattern on the bunker-buster blast hold). Repro
  (static): `node scripts/health.mjs --static` on dfbc916 with this run's health.mjs lists the three.
- Action: fixed in this run (marked T1 hooks, 1 line each: Puppet.ts, JetWeapons.ts, CarMissiles.ts); `boat` added to
  the SH01 fragment. health.mjs: new contracts check (a class with `shift(dx: number, …)` that no holder calls =
  WARN; on this tree it flags exactly the three, 0 false positives). smoke.mjs: a stalled screenshot now names the
  machine CPU / RAM (≥ 90 % busy or < 1 GB free → "machine saturated, not proof of a game bug") and every run records
  `machine` (CPU % during the boot).
- Watch: the next health run must smoke again (v273+ has never been seen on screen) and close the alert once a smoke
  passes · phone budgets (last comparable: 146 calls / 457k tris) · nogc info line 811 → 317 hypot sites (land-time
  sweep working).

## 2026-12-16 12:00 UTC · HEALTH-257 · main 9558e28 (endpoint v272) · YELLOW
Lands since HEALTH-245 (smoked v260, static through v265): X04 bombs & explosives ×2 (T7), B16-b titan forest
landmarks (T4), V05 traffic-car Damage 2.0 (T6), auto-reset + no-blur menus + HEALTH-245 (T1); S07-b far chain sites
(T5, v273) landed during the run: statically checked + typecheck, not smoked.
- Checks: typecheck ok (v273 too) · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 ·
  console errors: only SwiftShader ReadPixels warnings · error overlay empty on both · car reset ok on both
  (`exploded: false`, back at spawn; the `06-reset` frames are the fade, director ORBIT / witness shots in 04) ·
  endpoint ok (v273 = changelog head, v1–v273 contiguous, §13 = the 62 fragments apart from this run's X04 line) ·
  commands FAIL → fixed (X04's `x04` alias of `explosives` was undocumented; now 160 names / aliases) · registry ok
  (47 features incl. `explosives` X04) · shared files add-only · CSS scoped, 90 `@keyframes` unique, no new
  backdrop-filter, no runtime lights · ownership: 0 unmarked cross-lane edits · floating origin: X04 charges / barrels
  shift (chain cam did not: fixed), B16-b landmarks (ABSOLUTE sites, fixed body + top-level batch), V05 fleet (nothing
  world-space cached), S07-b far sites / glows (`noOriginShift`, rewritten on shift), plumes (rewritten per frame) ·
  no new scenario files · `alerts.md` still does not exist (nothing to handle).
- Perf desktop: 149 calls (+34 vs baseline; HEALTH-245: 151) · 532k tris (+39 %; 543k) · 283 bodies (+86; 286) ·
  237 MB (+60; 240) · 90 programs (+26; 87). Phone: 146 calls (140; budget 150) · 457k tris (471k; budget 300k) ·
  290 bodies (286) · 238 MB (237) · 87 programs (87). Load 47 s desktop / 33 s phone (46 / 20 s; 8 lanes busy).
- Broke: Rapier 0.21 handles are bit-cast f64s (T7's ASK-T7-mxq2kicv); three features kept them in `Int32Array`s, so
  every handle read 0: F08 slow-mo after-images (`Ghosts.candH`: every fast body became body 0 → at most one ghost
  trail, on the wrong body; T2), H01 hero smash-through (`Controller.thru`: the smashed wall was never ignored → the
  next sweep iteration hit it again: another smash, another −30 % speed, instead of passing through; collider 0 was
  ignored instead; T8), H02 beam /
  pound push dedupe (`push.seen`: a body with several colliders was shoved once per collider; T8). X04 CHAIN CAM
  (T7): `ChainCam.shift()` existed but the `originShift` handler never called it → the camera jumps ≥ 128 m if the
  origin shifts during a ripple. Repro (static): `grep -n "Int32Array" src/features/slowmo/Ghosts.ts` before this run.
- Action: fixed in this run (marked T1 hooks, 1 line each: Float64Array; `this.cam.shift(…)`); `x04` added to the
  X04 fragment. health.mjs: new contracts check (FAIL on `.handle` stored into an Int*/Uint* typed array, WARN on a
  bare `h` / `handle` / `…Handle`): it found the three above.
- Watch: phone calls 146 of 150 · phone triangles 457k (300k) · phone load 20 → 33 s (contention or boot: Z12) ·
  desktop triangles down 11k (S07-b far sites not in the smoke yet: re-check next run).

## 2026-12-16 11:50 UTC · HEALTH-245 · main ad4e23d (endpoint v260) · YELLOW
Lands since HEALTH-224 (13, v248–v260): X02 loadout preset (T7), W06 craters / trenches in the terrain + `titan`
alias back (T3), S07 chain-reaction sites ×3 (T5), B16-b roads up the titans + titans join the giants (T4 / T3), F03
falling-giant shots (T2), V05 Damage 2.0 doors / hood / wheels off (T6), Z02-c ×2 (T1). v261–v265 (H02 ki blasts +
Nova Beam ×3 (T8), V05 engine fires + fuel trail (T6), G03 wrecks stay on Become (T2)) landed during the run:
statically checked + typecheck, not smoked.
- Checks: typecheck ok (v265 too) · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 ·
  console errors: only SwiftShader ReadPixels warnings · error overlay empty on both · car reset ok on both
  (`exploded: false`, back at spawn; the `06-reset` frames are the fade) · endpoint ok (v265 = changelog head, v1–v265
  contiguous, §13 = the 61 fragments, 153 command names / aliases documented) · registry ok (46 features incl. the new
  `heroBeams` H02) · shared files add-only · CSS scoped, 89 `@keyframes` unique, no new backdrop-filter, no runtime
  lights · ownership: 0 unmarked cross-lane edits · floating origin: S07 (absolute site coords, roots are scene
  children), V05 panels / torn wheels (vehicle debris, scene children), W06 mods (ABSOLUTE), H02 beams / trench and
  V05 fuel trail (`originShift` handlers), G03 wrecks (fleet + G04 spawn cap) · no new scenario files ·
  `alerts.md` still does not exist (nothing to handle).
- Perf desktop: 151 calls (+36 vs baseline; HEALTH-224: 149) · 543k tris (+42 %; 531k) · 286 bodies (+89; 289) ·
  240 MB (+63; 233) · 87 programs (+23; 89). Phone: 140 calls (145; budget 150) · 471k tris (473k; budget 300k) ·
  286 bodies (290) · 237 MB (245) · 87 programs (87). Load 46 s desktop / 20 s phone (36 / 17 s; 8 lanes busy).
- Broke: a PARTIAL D01 restore (`restoreAll({ near, radius })`, only S07's "Rebuild burnt chain sites" / `chains
  reset` calls it, once per site) emitted `damage.restored` and ran every restore hook; seven listeners treated it as
  a global restore: every W06 crater / trench healed, every felled tree and W04 giant stood up again (terrain, T3),
  B16 titan sweep memory cleared (T3), neon fences + kit mended (B23, T4), Lake City marina / harbour / ferries
  rebuilt (B01, T3), the W02 seam mended (T3), every airport wreck / burn mark restored (S02, T5). Repro (static, from
  the code): `chain go depot` (a site must be loaded), `crater 70 28`, then god menu ▸ World ▸ Chain sites ▸ Rebuild
  burnt chain sites (or `chains reset`) → every crater in the world is gone, felled giants stand again. Owners: D01
  (T6) × S07 (T5) × W04 / W06 / B01 (T3), B23 (T4), S02 (T5).
- Action: fixed in this run (marked T1 hooks, 1–2 lines each): `damage.restored` carries `near` / `radius` (add-only),
  the 4 event listeners and 3 restore hooks that rebuild the whole world skip partial restores (Titans, CityDamage,
  Collapse, Wonders, Chain already honour `near`). health.mjs: feature ids deduped (structures printed `S01,S01`).
- Watch: desktop triangles 543k (+12k: titans road / chain sites?) · phone calls 140 of 150 · phone triangles 471k
  (300k) · desktop load 46 s (contention or a heavier boot: Z12) · duplicate key bindings are still checked at boot
  only (actions use constants for ids / modes: a static pass needs identifier resolution; the smoke overlay covers it).

## 2026-12-16 11:20 UTC · HEALTH-224 · main 6eb8534 (endpoint v240) · YELLOW
Lands since HEALTH-148 (82, v166–v247): B23 neon realm ×8 + B16 titan trees ×3 + wonders streaming (T4), V03 trucks
×5 + D03 structural collapse ×5 + invincible shield + burnt-out wrecks (T6), H01 Kestrel the ki hero ×4 + H05 puppet
strings ×2 + crowd alloc fixes ×2 + falling-giant audio (T8), P03 jet weapons ×4 + planes keep their damage + weapon
card + smoother teleports (T7), G02 teleport ×3 + bookmarks + G03 Become ×2 + G04 spawn ×4 + corkscrew + arrivals
(T2), B01 Lake City ×2 + O01 water ×4 + W04 giant horizon ×6 + W04-b ×2 (T3), neon roads / traffic, birds, airport /
teleport / traffic smoothing ×4 (T5), Z02-b ×2 (T1), GAME_OVERVIEW (T0). v241–v247 (incl. X02 car missiles, T7)
landed during the run: statically checked + typecheck, not smoked.
- Checks: typecheck ok (v247 too) · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 ·
  console errors: only the overlay one + SwiftShader ReadPixels warnings · error overlay FAIL on v240:
  `[registry] duplicate agent command "titan" from "titans" and "giants"` on every load (on phones the red box covers
  EXPLODE in ?debug) · car reset ok on both (`exploded: false`, back at spawn) · endpoint ok (v247 = changelog head,
  v1–v247 contiguous, §13 = the 57 fragments, every command name / alias documented after this run's fixes) · registry
  ok (43 features: ids, Codex, command / state, fragments) · shared files add-only (6 changed lines, all widen: W04
  `ring.outerRings`, O01 `lake.maxLevel`, highways build budget split, G03 `backToCar(opts?)` / `spawnAir(…, opts?)`) ·
  CSS scoped, 87 `@keyframes` unique, no new backdrop-filter (the hit was a comment: health.mjs skips comments now),
  no runtime lights · ownership: 21 cross-lane code edits, all marked hooks ≤ 30 lines (T4's biome files under
  src/terrain are T4's own, §3) · floating origin: the new features (neon, titans, trucks, collapse, hero, puppet
  planes, jet weapons, animals, spawn, bookmarks, water) handle `originShift` or keep ABSOLUTE positions (spot-read:
  jet weapons shifts pip / lock / flares / bombs / CCIP) · no new scenario files (build-don't-test) · `alerts.md`
  still does not exist (nothing to handle).
- Perf desktop: 149 calls (+34 vs baseline; HEALTH-148: 152) · 531k tris (+39 %; 531k) · 289 bodies (+92; 282) ·
  233 MB (+56; 240) · 89 programs (+25; 82). Phone: 145 calls (139; budget 150) · 473k tris (445k; budget 300k) ·
  290 bodies (276) · 245 MB (228) · 87 programs (82). Load 36 s desktop / 17 s phone (36 / 21 s).
- Broke: (1) duplicate `titan`: B16's `titan` command (T4, v225) × W04's `giant` alias `titan` (T3, v212) = boot
  overlay error on every load for ~75 min; only lane smokes saw it (lands no longer smoke). (2) 7 command aliases in
  no endpoint doc: `kestrel` (H01, T8), `jw` / `pdamage` / `bomb-cam` (P03, T7), `roadstyles` (R02, T5), `cm` /
  `missiletruck` (X02, T7, v245).
- Action: (1) fixed upstream DURING the run: T4 moved every titan verb under `titans` in v243 and B16.md documents
  `titan` = W04's alias of `giant` (this run's own giants edit was dropped again; T3 told its two queued asks are
  moot). health.mjs now FAILs on any command name / alias registered twice, statically (core fallbacks replaced with
  `override: true` are fine): checked against v240, it names both files. (2) aliases added to the command rows of
  H01.md / P03.md / R02.md / X02.md (one cell each). New: `scripts/ownership.mjs` (Z11's cross-lane lint, run by health.mjs).
- Watch: phone draw calls 145 of 150: the next feature visible from the city start breaks the budget (Z03 attributes
  with `perf.drawOwners()`, Z07) · phone triangles 473k (+28k; 300k) · programs +7 on both (neon, titans, jet weapons,
  hero, trucks: Z02 warm-up must compile them behind the loading bar) · phone heap 245 MB (+17) · duplicate key
  bindings / slots / feature ids are still browser-only checks (smoke overlay): consider a static pass like commands.

## 2026-12-16 09:25 UTC · HEALTH-148 · main 6049f54 (endpoint v163) · YELLOW
Lands since HEALTH-103 (43, v123–v165): S01 wonders ×5 (arch, pyramids / sentinels / monoliths, tether + ring walls,
chaos, falling planes; T4), P04 busy skies + airports alive + go-arounds ×3 (T7), V02 28 cars + specials + turntable +
icons + night headlights ×6 (T6), R01-b / R01-c bridges, roads to the wonders, viewpoint card, map pile-ups ×6 (T5),
U02 live map ×3 + G03 leave-behind ×3 (T2), F01 heat haze / white-out + F02 shockwaves ×5 + notes (T8), W03-b solid
nature + whole-world map at 5,000 km (T3), blast waves blow tyres (T6), Z02 hitch hunter ×4 + agent INTERCEPT line +
HEALTH-103 (T1). v164 (B01 Lake City waterfront, T3) and v165 (X05 artillery barrage, T7) landed during the run:
statically checked (own folders, ABSOLUTE positions + `origin.offset` at use, scoped CSS, typecheck), not smoked.
- Checks: typecheck ok (v165 too) · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 ·
  console errors 0 (SwiftShader "GPU stall due to ReadPixels" only) · error overlay empty (no duplicate bindings /
  slots / commands / ids with wonders, sky traffic, specials, shockwaves, artillery in) · car reset ok on both
  (`exploded: false`, back at spawn) · endpoint ok (v165 = changelog head, v1–v165 contiguous, §13 = the 40 fragments,
  85 command names / aliases documented after this run's fix) · registry ok (30 features; `structures` = S01's host
  service with `ids: []`) · shared files add-only (only `spur` widened with `sites: true`, R01-c's own section) · CSS
  scoped, 77 `@keyframes` unique, no new `backdrop-filter`, no runtime lights (F02's streetlight blink dims the pooled
  lights: marked T8 hook in NightLights.ts) · ownership: every cross-lane edit is a marked hook (Audio.ts S01,
  PlayerVehicle.ts / Post.ts F01, uniforms.ts / terrain material / NightLights F02; largest: T3's map tileGen +25 / −15
  for the 5,000 km map) ·
  floating origin: wonders / structures / chaos / leave-behind / sky traffic / shockwave / lake city / artillery either
  handle `originShift` or keep ABSOLUTE positions · `alerts.md` still does not exist (nothing to handle).
- Perf desktop: 152 calls (+37 vs baseline; HEALTH-103: 136) · 531k tris (+39 %; 446k) · 282 bodies (+85; 282) ·
  240 MB (+63; 218) · 82 programs (+18; 74). Phone: 139 calls (128; budget 150) · 445k tris (387k; budget 300k) ·
  276 bodies (275) · 228 MB (215) · 82 programs (76). Load 36 s desktop / 21 s phone (HEALTH-103: 42 / 22 s).
- Broke: (1) G03 (T2): the `ghost` command's alias `leavebehind` was in no endpoint doc (the video maker could not
  know it). (2) health.mjs (T1) flagged S01's host feature `structures` (`ids: []`, its Codex / fragment belong to
  `wonders`) as lacking ids + Codex.
- Action: (1) alias added to the `ghost` row of `public/endpoint/features/G03.md` (T2's fragment, one cell).
  (2) health.mjs treats an explicit `ids: []` as a host feature (needs only a command or state).
- Watch: triangles +85k desktop / +58k phone in one window: new in this smoke are P04's REAL sky planes (≤ 10 full
  models within 6 km on medium, v122, never smoked before), S01's wonders (from the city: arch 7–10 km at mid LOD,
  sentinels 12–17, tether 14–20, pyramid 21–26 km, all inside their 30–52 km view radii), V02's 28 cars in the lots,
  R01-b bridges: Z03 attributes them with `perf.drawOwners()`, Z04 / Z07 cut them (phone 445k vs 300k; phone calls
  139 vs 150 is the next budget to break) · programs 74 → 82 (wonders, F01 haze, F02 refraction, X05: Z02-b checks
  they compile behind the loading bar) · heap 218 → 240 MB (Z08) · desktop `06-reset` frame showed the ORBIT take
  still on the blast: SwiftShader ran the fade's timer after the 1.2 s screenshot (final state reset, phone frame
  clean). F03 drops the bars instantly on `carReset` (Overlay `apply(false, instant)`), so HEALTH-103's bars over the
  chase view were a NEW take after the reset (a forced moment such as a D02 collapse or chain blast going up later):
  fine by design; ask T2 only if a reset with nothing burning nearby still gets bars.

## 2026-12-16 08:25 UTC · HEALTH-103 · main 76d69e9 (endpoint v118) · YELLOW
Lands since HEALTH-62 (41): W03 biome files / reality wave / biome air + rings ×10 (T3), U02 map 2.0 ×3 (T2), S02-b far
airports ×3 (T5), F06 chaos director ×5 (T4), D02 destructible cities ×4 + D02-b ×2 (T6), P02 SHOOT DOWN ×4 (T7),
R01 highways + country roads + road commands ×3 (T5), G01 god menu ×3 + Chaos tab (T2), C03 ragdolls ×4 (T8), Z01
perf + bench ×2, homing API, cabin pad, HEALTH-62 (T1). v119–v122 (R01 notes, U02 map actions, chaos sirens, P04 busy
skies) landed during the run: statically checked (P04 changed only its own `CONFIG.planes.traffic`; instanced
impostors with per-type caps), not smoked.
- Checks: typecheck ok (v122 too) · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 ·
  console errors 0 (SwiftShader "GPU stall due to ReadPixels" only) · error overlay empty (no duplicate bindings /
  slots / commands / ids with the god menu, chaos, ragdolls, roads in) · endpoint ok (v122 = changelog head, v1–v122
  contiguous, §13 = the 31 fragments, all 68 command names / aliases documented) · registry ok (24 features with
  Codex + commands + fragment after this run's bench fix) · shared files add-only (W02 ring radii ×10 and P04 traffic
  are their owners' own sections) · CSS scoped, 74 `@keyframes` unique, no new `backdrop-filter`, no runtime lights ·
  floating origin: D02 / R01 / G01 / W03 store ABSOLUTE positions and add `origin.offset` at use; chaos + ragdolls
  handle `originShift` · `alerts.md` does not exist (no BLOCKED / UNFINISHED / overlay / perf alerts so far).
- Perf desktop: 136 calls (+21 vs baseline; HEALTH-62: 120) · 446k tris (+16 %; 423k) · 282 bodies (+85; 271) ·
  218 MB (+41; 212) · 74 programs (+10; 75). Phone: 128 calls (121) · 387k tris (405k) · 275 bodies (275) · 215 MB ·
  76 programs (77). Load 42 s desktop / 22 s phone (HEALTH-62: 16 / 15 s; all 8 lanes busy).
- Broke: (1) F03 (T2): the witness take's 9:16 phone window is ~220 px wide on a landscape phone, so its
  "4K · 60 · x1.0" caption sat on the centred RESET button (`.smoke/T1-health103/mobile-04-explode.png`,
  `mobile-05-wreck.png`; repro `?autostart` on a phone, X until the director rolls WITNESS). (2) Endpoint §13 intro
  still said the god menu was not in the game (stale since G01, v99). (3) Z01 `bench` (T1) had no Codex entry.
- Action: (1) caption lifted above the button on screens < 500 px tall (marked T1 hook in `director.css`). (2) intro
  rewritten (the god menu holds every "God menu ▸ / Tab → …" card; commands preferred for filming). (3) Codex Z01
  "Benchmark Boulevard" (Destruction). Scenarios: none exist for this window's features and the one smoke of the task
  was the health smoke, so W03 / U02 / S02-b / F06 / D02 / P02 / R01 / G01 / C03 were checked statically only.
- Watch: desktop `06-reset` frame shows the letterbox + dimmed HUD over the normal chase view 1.2 s after R (the phone
  frame is clean; the director cancels instantly on `carReset`, so most likely a new take: a parked car set burning
  by the blast going up, or a D02 collapse moment); re-check next run, ask T2 if the bars outlive a quiet reset ·
  desktop draw calls +16 in 41 lands (Z03 audit: D02 chunk / roof meshes, R01 roads, W03 biome air, C03 ragdolls?) ·
  desktop triangles 446k (still climbing), phone 387k vs the 300k budget (Z07) · bodies 282 (Z05) · programs stable.

## 2026-12-16 07:34 UTC · HEALTH-62 · main 8026ef0 (endpoint v77) · YELLOW
Lands since HEALTH-30 (29): traffic sounds (T8), S02 airports ×4 (T5), P01 jets ×3 + jet blast + weapon blast fix
(T7), W02 biome rings ×2 (T3), F03 director ×5 (T2), fireball engulf (T8), V01 fleet ×2 (T6), F04 meteors ×3 (T4),
lightning trees ×3 (T3/T4), U01 controls ×2 (T1), weapon sounds (T8). v78 (W03 biome files, T3) and v79 (U02 map,
T2) landed during the run: statically checked (add-only config in their own section, scoped CSS), not smoked.
- Checks: typecheck ok · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 · console errors 0
  (SwiftShader "GPU stall due to ReadPixels" only) · error overlay empty (no duplicate bindings / slots / commands /
  ids after U01's pad table + 7 new features) · endpoint ok (v77 = changelog head, v1–v77 contiguous, §13 = the 21
  fragments) · registry ok (15 features, each with Codex + commands + state + fragment; F05 extends E03's
  `lightning`) · shared files add-only (widened unions for the jets) · feature CSS scoped (`f03-` `jet-` `wr-`), no new
  `backdrop-filter`, no runtime lights (S02's airport "lights" are point sprites), no duplicate `@keyframes` ·
  originShift handled by every new feature that caches world positions (director, airports, fleet, meteors; W02 and
  the jets compute absolute positions per call).
- Perf desktop: 120 calls (+5 vs baseline) · 423k tris (+10 %; HEALTH-30: 388k) · 271 bodies (+74) · 212 MB (+35) ·
  75 programs (+11; HEALTH-30: 67). Phone: 121 calls (116) · 405k tris (362k) · 275 bodies · 212 MB · 77 programs (68).
  Load 16 s desktop / 15 s phone (HEALTH-30: 32 / 21 s; less contention).
- Broke: (1) F03 (T2): the director's shot label ("🎬 ORBIT") sat at the centre of the bottom letterbox bar, right
  under / inside the EXPLODE / RESET button on desktop and phone (`.smoke/T1-health62/desktop-05-wreck.png`,
  `mobile-05-wreck.png`; repro `?autostart`, X). (2) `scripts/scenarios/agent2.mjs` still froze the agent with K
  (U01 moved the freeze to F4, K = slow-mo; T1's own breakage). (3) P01's `reheat` alias was not in endpoint.md (T7).
- Action: (1) label moved to the bottom-left of the bar, mirroring the take slate (marked T1 hook in
  `src/features/director/director.css`). (2) agent2 presses F4. (3) P01 fragment lists `ab`, `reheat`. New:
  `node scripts/health.mjs --static --since <rev>` runs every static check of this entry in seconds (no browser).
- Not a bug: the desktop `06-reset` frame still shows the director's wide shot of the wreck: SwiftShader had not
  finished the reset fade 1.2 s after R (same as HEALTH-30); the final state is reset and the director cancels its
  shot on `carReset` (the phone run's frame shows the reset car).
- Watch: shader programs 67 → 75 in 29 lands (each one is a first-use compile hitch: Z02's warm-up must cover the
  new feature materials) · phone triangles 405k vs the 300k budget (Z07) · desktop triangles +35k since HEALTH-30
  (Z03 audit: airports / fleet / spires?) · bodies stable (271) · no scenarios for S02 / P01 / W02 / F03 / V01 / F04
  / U01 (build-don't-test) · the director is on by default: every car explosion now cuts to a letterboxed wide shot.

## 2026-12-16 06:50 UTC · HEALTH-30 · main b0f7888 (endpoint v45) · YELLOW
Lands since HEALTH-18 (12): R04 ×2 (v34–35, T5), F08-b (T2), engine stall (T6), avionics blackout (T7), camera blast
push (T2), feature state (T1), F05 ×2 (T4), F01 tiered blasts (T8, v43), smoke Chrome flags (T1).
- Checks: typecheck ok · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 · console errors 0
  (SwiftShader "GPU stall due to ReadPixels" only) · error overlay empty · endpoint ok (v45 = changelog head, v1–v45
  contiguous, §13 = the 12 fragments, every registered command documented; the `goto` alias added to Z00) · registry
  ok (9 features, each with Codex + commands + state + fragment) · shared files add-only · feature CSS scoped, no new
  `backdrop-filter`, no runtime lights, no duplicate `@keyframes` · renamed missile hook (`strike`) updated by both lanes.
- Perf desktop: 118 calls (+3 vs baseline) · 388k tris (+1 %) · 269 bodies (+72) · 225 MB (+48; HEALTH-18: 188) ·
  67 programs (+3). Phone: 116 calls (HEALTH-18: 104) · 362k tris (404k) · 262 bodies · 212 MB · 68 programs.
  Load 32 s desktop / 21 s phone.
- Broke: (1) the F01 shader fireball (T8, bc0d760) drew as a hard-edged faceted polyhedron dome around every car
  explosion, and its cooled soot shell went opaque over the chase camera (`.smoke/T1-health30/desktop-05-wreck.png`,
  `mobile-05-wreck.png`; repro `?autostart`, X). (2) F01's `boom` alias never ran: `boom` is the legacy agent word for
  explode, and built-ins win unless `override` (`help` / `registry` listed it under blast).
- Action: (1) T8 landed a soft smoky rim during this run (a615177, v47); this land adds the near-camera fade on top
  (the fireball thins out within 0.6 + 0.6 R m of the camera, marked T1 hook). (2) `boom` alias dropped (marked T1
  hook). New boot check (registry.ts + Agent.ts): a registered command or alias named like a built-in agent word
  without `override: true` is an overlay error naming the feature. `task.mjs ask T8` sent (FYI, both hooks).
- Watch: heap +37 MB desktop since HEALTH-18 (usedJSHeapSize without a forced GC is noisy: Z08 should confirm) ·
  bodies 269 (Z05) · phone calls 104 → 116 (budget 150) · no scenarios for F01 / F05 / W01 / C01 (lanes don't write
  tests; fine) · glass HUD `backdrop-filter` (U03) as before.

## 2026-12-16 06:30 UTC · HEALTH-18 · main c2a78d3 (endpoint v33) · YELLOW
First health run of part 4 (= the part-4 baseline). Lands since part 4 began: Z00, E03, C01, F08, D01, R04, X01,
W01 (+ tooling/notes). v34–v35 (R04 traffic only) landed during the run, not smoked.
- Checks: typecheck ok · build ok (smoke build) · smoke desktop ok · smoke phone ok · page errors 0 · console errors 0
  (only SwiftShader "GPU stall due to ReadPixels", as in the baseline) · error overlay empty (so no duplicate
  bindings / commands / registry ids) · endpoint ok (version 33 = changelog head, v1–v33 contiguous, §13 = the 8
  fragments, every registered agent command documented) · registry ok (all 7 features have Codex + commands + state).
- Perf desktop: 119 calls (+4) · 386k tris (+1 %) · 269 bodies (+72, +37 %) · 188 MB (+11) · 66 programs (+2).
  Phone (844×390, medium): 104 calls · 404k tris · 266 bodies · 188 MB · 67 programs. Load 42 s desktop (baseline
  24 s; the phone run loaded in 18 s, so probably machine contention).
- Broke: nothing. Screenshots `.smoke/T1-health18/` match the baseline frames (+ crosshair, SLOW-MO chip, weapon hints).
- Action: endpoint §13 intro now says the god menu (Tab) has not landed yet (R04/D01/E03/X01/W01 text and the v33
  changelog describe "God menu ▸ …" items that only `registry` / commands can reach until G01 lands).
- Watch: bodies (+72 since baseline, traffic + destruction; phone budget is 150 active: Z05) · phone triangles 404k
  vs the 300k phone budget (Z07) · desktop load time (Z12) · `.wpn-chip` (X01) uses `backdrop-filter` over the
  canvas like the older glass HUD (theme.css `.glass`, ui.css, flight.css): drop them together in U03.
