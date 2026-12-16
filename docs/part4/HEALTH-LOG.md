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
reverted in the same run). Baseline: `C:/gca/control/perf/baseline.json` (pre-part-4, desktop medium: 115 calls,
383k triangles, 197 bodies, 177 MB, 64 programs). Rule: one smoke run per health task (desktop + `--mobile`).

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
