# T6 · Destruction & ground machines: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **D01 destruction core** `src/features/damage/` → `ctx.damage` (IDamage, `types.ts` = the FROZEN API other lanes import).
  - `DamageSystem.ts`: apply / schedule / chain (queue on GAME time, ABSOLUTE positions), dedupe ring (24, 0.35 s),
    legacy bridge (`explosion`, `planeExplosion`, `planeImpact`, player `impact` vs building/misc/staticProp colliders),
    push (DEBRIS sweep + registered `pushBody`), kill → `damage.destroyed` + secondary blast (`explodes`), restoreAll +
    onRestore hooks, silent auto-restore (>1.5 km, 90 s unseen), X01 target source `damage.structures` (structural
    types, registers once `ctx.weapons` exists), G09 hooks via `ctx.physicsSliders` (structural `SliderCtx`),
    "CHAIN REACTION ×N" toast. `blastNow()` = D01's own blasts (damage first, then F01 `fx.blast({damage:false})` or
    the `explosionEx` fallback + dirt chunks).
  - `Destructible.ts` (handle: absolute centre, sphere / yawed box / parts, closest point, ray), `SpatialHash.ts`
    (64 m absolute cells, `large` list > 96 m, sparse walk for nukes, DDA ray).
  - `DebrisPool.ts`: 5 InstancedMeshes (chipped box 44 tris, slab, wedge, 10-side cylinder, facade box), pooled
    disabled bodies, settle → static instance (+ a pooled parentless FIXED collider for big pieces = drivable),
    hot glow in shader (`aLook` = rough, metal|2+glow, hot, birth uTime), smoke/steam trails, landing dust, caps.
  - `Rubble.ts` (one instanced dome + convex-hull fixed bodies, `{kind:'ground', material:'gravel'}`), `materials.ts`
    (debris material + `LOOKS`), `facadeMaterial.ts` (`createFractureFacadeMaterial()` for D02: `aPiece`/`aParent`,
    interior faces = bare concrete + slab lines), `geometry.ts`, `GasTank.ts` (spawnable `damage.gastank`),
    `agent.ts` (`damage …` command), `config.ts` (`CONFIG.features.damage`), `index.ts` (feature + registrations).
  - Scenario `scripts/scenarios/d01.mjs` (calls `ctx.damage.command('…')`), endpoint `public/endpoint/features/D01.md`.
  - Gas tanks rained with `spawn damage.gastank xN sky` fall and blow up on landing; piles are dressed with static
    debris pieces (`debris.placeStatic(..., owner)`, released with `releaseOwned`).

- **Engine stall** (ask from T4 / E03 lightning) `src/vehicle/Stall.ts` (`EngineStall`) + `PlayerVehicle.stall(s)`
  (`IPlayerVehicle.stall?`): dead engine (drive 0, turbo cut, coast × `CONFIG.vehicle.stall.coastMul`), rpm spin-down /
  crank chug, lamp level → `CarVisual.setLampLevel?` + Headlights `level` + `VehicleState.stalled / lampLevel`, jolt on
  a fresh stall, blue arcs + exhaust cough via the duck-typed fx kit. Event `'vehicle.stall' {phase dead|crank|run}`.
  Hooks: `src/audio/Audio.ts` + `EngineSound.stall()` (T8: engine dies, starter on crank), `src/ui/hud/Hud.ts` (T1:
  speedo opacity flicker). Command `stall [s|off|status]`, god item Chaos ▸ Lightning ▸ Stall my engine, Codex
  `vehicle.stall`, endpoint `public/endpoint/features/V05-stall.md`.

## Gotchas
- `DamageSystem` IS the created FeatureSystem (so `ctx.features.damage` = `ctx.damage` = IDamage); it owns `tanks`.
- Queue slots stay taken while they run, bridge inputs are a 4-deep stack: callbacks may enqueue / emit legacy events.
- F01 contract: D01 calls `fx.blast({ damage: false })` AFTER its own apply and expects F01 to emit the legacy
  `explosion` event for it (D01 only emits it itself when `fx.blast` is absent). The dedupe ring absorbs F01's emit.
- Bridged legacy events never sweep G.DEBRIS (the emitters already push props/parked/debris); they only push
  registered `pushBody`s that are not in PROP/PARKED/DEBRIS.
- Debris root + rubble root + tank root are top-level groups shifted by core; dynamic instances are written as
  `bodyPos − root.position`; roots re-base (rewrite settled matrices) once they drift > 4 km.
- `DamageHit` and the `damage.hit` payload are reused per recursion depth (max 6, deeper applies are deferred).

## Decisions
- "ahead" for agent commands = the controlled thing (walker / plane / car) else the camera, flattened.
- `damage blast at X Z` uses ABSOLUTE coordinates.
- Player impact bridge: closing speed = speed × (0.35 + 0.65 strength), impulse = closing × √(car mass t), r 2.5.

## Follow-ups
- D02 consumes `createFractureFacadeMaterial`, `debris.spawn({facade})`, `rubble.addPile`, `register({parts})`.
