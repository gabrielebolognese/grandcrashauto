# T4 · Wonders & disasters: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **E03 Lightning vs planes** — `src/features/stormstrike/` (the shared strike core for F05, E01, E08, B25).
  - `BoltPool.ts`: ONE draw call for every bolt + the St. Elmo corona. Region 0 = corona (rebuilt ~25×/s), regions
    1..6 = bolts. Indexed ribbon strips; the vertex shader faces them to the camera, floors width to pixels, adds the
    per-slot attach offset (bolt stays on a 250 m/s wingtip) and clamps depth so the far plane never clips a bolt.
    Per-slot uniforms (alpha / leader grow / tip / colour) animate leader + 3–5 return strokes without re-uploading.
    `aA.z < 0` = soft glow blob (lit cloud patch at the origin, impact glow, corona halo, sprite head).
    `onStroke(slot, k, end, energy)` fires on each return stroke (k = 0 → impact).
  - `StormStrike.ts`: the system + public API `ctx.features.stormstrike` (`strike(o)`, `strikePlayer`,
    `strikeCrosshair`, `sprite`, `magnet`, `rate`, `status()`, `pool`, `targeting`, `planes`). Storm scheduler
    (`env.stormEffective` ≥ 0.3, yields to B25 via `ctx.features.biomeStorm.realmWeight > 0.5`), magnet scheduler
    (3–6 s, any weather), red sprites above 3 km, St. Elmo warnings (≤ 3 pending, corona on the closest), impacts
    applied on the first return stroke (flash, fx light < 600 m, shake < 800 m, `lightning` thunder event).
    Events: `strike {position, target, part?, superbolt}`, `strikeWarning {position, seconds, player}`.
  - `PlaneStrike.ts`: part charges per TrackedPlane (WeakMap), exposure weights (charged parts re-attract ×2),
    failure table → existing plane flows (explodeEngine / breakWing / breakJoints / explodeTail / explodeMiddle /
    explode). Engines: fire → re-hit fans the fire → 3rd failure tears it off. Sky planes via
    `ctx.missiles.traffic` (TODO(P04)) or `missiles.damageSkyPlane` when it exists. Jolt torque + slow-mo on hits.
  - `Targeting.ts`: height − 0.5·distance over buildings (CityData), towers (`ctx.towers.list`), D01 `query`,
    sky traffic, player car, crowds (`npcs.crowdSpots`), roof/parked-car ray, water, ground.
  - `Outcomes.ts`: car stall → 2nd hit explodes (`game.explodeOrReset`), crowds (`npcs.xray?` + NpcSystem hook),
    towers (30 % top blows via legacy `explosion` event), roofs, water ring (fx glow pool) + stunned fish, ground
    fulgurite (fx decal pool) + trees split & burning (`terrain.blastTrees` + `fx.fuelFire`), radial shock.
  - `commands.ts`: `lightning strike|magnet|rate|sprite|status`; agent words arrive lowercased (part names mapped back).
  - Hooks in other lanes' files: `src/world/env/Environment.ts` (`addFlash`, `stormEffective`,
    `suppressAmbientLightning` — the W07 names; T3 replaces them with W07), `src/npc/NpcSystem.ts` (`strike` event
    knocks people flying via `onExplosion`).

## Gotchas
- Python on Windows writes CRLF in text mode: always `open(p, 'w', encoding='utf8', newline='\n')`.
- `IFx.sparks` / `IFx.flash` interfaces lack the impl's extra params (inherit velocity, colour): call through a cast.
- Agent `run()` lowercases every word before handing args to a registered command.
- SwiftShader smoke runs at ~0.15× real time: sim-time acceptance (e.g. "4 hits in 30 s") can't be measured there.
- `visual.setCharred(part, v)` sets an absolute value: keep your own accumulated charring.
- The legacy `explosion` event makes the car audio go silent + may start the car cinematic: only for real blasts.

## Decisions
- Lead rule (2026-12-16): build, don't test — typecheck is the gate, ≤ 1 smoke per task, land with `--no-smoke`.
- Event names `strike` / `strikeWarning` (spec names, not namespaced). Superbolt chance 1/30 (B25 passes its own).
- Engines take ×1.6 charge per bolt (P03's "electric × 1.5 on engines" spirit) so an engine can catch fire on 1 hit.

## Follow-ups
- When W07 lands: delete the E03 hook in Environment.ts if W07 provides the same names (it should).
- Asked T7 for `planes.blackout?(s)` (nose strike) and T6 for `vehicle.stall?(s)` (car strike); E03 already calls them.
- F05 builds on `ctx.features.stormstrike` (AroundMe scheduler, crowd/car/tree outcomes, ball lightning).
- B25 calls `strike({ superbolt })` and should expose `realmWeight` on its feature API for the hand-off.
