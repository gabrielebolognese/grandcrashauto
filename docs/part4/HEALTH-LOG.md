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
