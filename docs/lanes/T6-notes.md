# T6 · Destruction & ground machines: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **T6-N14 Whiplash** `src/features/whiplash/` (feature `whiplash`, slot preVehicle order 7, `ctx.features.whiplash` =
  WhiplashSystem (IWhiplash in Whiplash.ts), events `whiplash.couple|cut|crack`, config `CONFIG.features.whiplash`
  (config.ts), command `whiplash …` (alias `whip`, WHIP_DOC), agent state `whiplash`, Codex T6-N14, god items Chaos ▸
  Whiplash (toggle, grow 40, cut, snakes, crack speed choice)).
  - `Chain.ts`: head (PV chassis: rear hitch from `visual.dims` halfExtents / colliderOffset × sizeScale; bikes /
    machines: the ridden fleet vehicle) + links = fleet cars on `JointData.rope(cable, prevRear, front)` (NO spherical
    joint: a rope alone slackens / snaps taut, the towbar look comes from steering the front wheels along the cable in
    the link's `driveHook`). Coupled = setAi none, pinned, Z05 track priority ∞ (owner 'whiplash'), mass × massScale
    via the PRIVATE `FleetVehicle.applyMass` (cast), tyre side grip × 0.35 (the tail slides out = the whip), CCD on
    the last 6. Release restores mass / grip / owner 'fleet' priority 6. `LINKED` (module Set) = every coupled fv +
    snake heads (never grabbed twice). A link dead / despawned / body swapped / joint gone / > 40 m = cutFrom(i).
    Whip assist = tangential impulse about the head ∝ (i/n)² while flicking (handbrake+steer at > 10 m/s or |ωy| >
    1.1), last 3 × crackAssist. Speeds capped at 420 m/s.
  - `Whiplash.ts`: coupling 20 Hz (tail rear hitch vs fleet box ≤ 0.9 m; 8 samples round your own box ≤ 0.6 m;
    closing < 25 m/s), R04 traffic promotion 10 Hz (duck-typed `traffic.sim`, like Convoy), `grow` = one fleet spawn
    per step laid along the head's own trail (LOCAL ring 512 × 1.5 m, shifted on originShift; straight back past
    it; `add(fv, spawned)` clears `awaitGround`), snakes (cruise fleet cars, head pinned + in LINKED, tail grown
    straight back from the current tail 2 spawns/step, head pushed by chain mass × snakeAssist while below its cruise
    speed). Sweep 20 Hz (each link every other tick): hard-hit self damage (Δv > 30), D01 'impact' with a skip of
    every link + the head, batting fleet cars (impulse along the link velocity + up), facades (glass shatterAt every
    4th tick; D02 `forEachSection` is a LINEAR scan of every lot: ≤ 6 calls per tick, my own footprint test in the
    callback, activate + glass r 12 + D01 lobby hit, per-lot 4 s cooldown). Crack / soft crack from `chain.tipSpeed`
    (fx.blast, fv.explode, shockwave, 18 fx.mist puffs = vapour ring, glass r 150, `aerofx.crack` event = Audio's
    sonic N-wave, director side + slow-mo). Camera written in uiUpdate AFTER the rig (pull back along cam−pivot ×
    camK, lean to the centroid, ground clamp; B = chain cam). Controls: `=` (Equal, the only free key in car + generic
    modes), Q+E / LB+RB chord edge (isKeyDown / padDown) = CUT (pad: toggle when no chain), reel = handbrake held
    0.8 s under 2 m/s. HUD: chip (touchOnly, label CHAIN n · m · TIP) + r5 WHIP (visible while on, prio 4).
  - `Cable.ts`: ONE InstancedPool (cylinder, MeshBasic toneMapped:false, instance colours > 1 bloom), 2 segments per
    link (sag = slack), + the hitch puck. `sound.ts`: clank / couple twang / cut / crack / whistle voice.
  - Decisions: no Clingtread links (follow-up), pad SPECIAL1 not used (it is barrel-left / fleet special2 in car mode:
    the LB+RB chord toggles instead), the toggle key is `=` (Comma is Time loops), off = CUT, the player explode
    (exploded head) drops the chain quietly. NEVER SEEN ON SCREEN (typecheck only). First live look:
    `teleport highway; whiplash grow 30; gas 1` (rope stability with 30 bodies, do links track or jackknife, the
    head's pull: `torquePer10` / `linkDrive`), then `steer 1; handbrake 1` (does the tail whip out: `linkSideGrip`,
    `whipAssist`), `whiplash crack 120` for the crack, `whiplash snakes 6` downtown.
  - **N14-b polish** (no live look, maths only): links speed-match the car ahead (Chain.drive: (vAhead − vMe + (d −
    0.8 cable) × slackGain) × matchGain → [−linkBrake, linkDrive] m/s², drive × throttle, brakes only when closing and
    not within whipGripHold of a flick; snakes throttle 1 = their links match too, snakeAssist 1.8 → 0.8). Coupled mass
    clamped to [massMin 0.35, massRatioMax 3] × the head's mass (rope solver vs a 7 t bus behind a hatch). Side grip
    0.7 towing / 0.22 during a flick (+0.9 s; `Link.gripMode`, switched in step). Whip assist 22 × yaw/1.1 (0.6–2) ×
    speed/25 (0.6–1.4), crackAssist 1.5, head pull 0.2/10 cap 1. Clingtread on (`ctx.features.clingtread.on` +
    `WHIP.cling`): each player-chain link gets its own `Clinger` (lazy, stepped first in the driveHook, wallTop 0),
    released + detached in restore() (gravity back); event `clingtread.letGo` → `chain.letGo(CLING.regrip)`. Fuel
    (`Whiplash.ignite`): hard hit Δv > fuelIgnite 48 (TANKERS set in Chain.ts: boxtruck camper icecream firetruck tow
    at 32) → V05 `fleet.damage2.leak(fv, true)` (trail + fire, blows later) + fx.fuelFire + sparks; tankers also
    fx.blast r 14 (damage on), V03 river, neighbours ±2 `cook` (sweep lights them at clock ≥ cook). Live tuning
    `whiplash tune <key> <v>` saved in `save.feature('whiplash').tune`, presets `whiplash feel stable|whip|wild` (god
    choice "Chain feel"), `whiplash ignite [i]`. First look: `cling climb; whiplash grow 12; gas 1` (do links take the
    arc onto the facade, or drag along the foot? the rope pulls at colY height), `whiplash feel wild` + flicks.
- **T6-N15 Junkworks** `src/features/junkworks/` (feature `junkworks`, slot preVehicle order 6, `ctx.features.junkworks` =
  JunkSystem (IJunkworks in System.ts), events `junkworks.built|detach|exploded`, config `CONFIG.features.junkworks`,
  command `junk …` (JUNK_DOC in agent.ts, alias `junkworks`), agent state `junkworks`, deep link `?junkcmd=<gca cmds>`
  (1.5 s into driving), `?junk=<code>` loads a share code into the studio, Codex T6-N15, playables `junkworks.drive` +
  `junkworks.<blueprint>` (Machines), spawnables `junkworks.<blueprint>` (parked, ≤ 6), god items World ▸ Junkworks).
  - Driving = PlayerVehicle through `src/vehicle/junkHook.ts` (JUNK_HOOK.make, mine): a CarBuild with `junk` (normalizeBuild
    drops it: never saved as the garage car) → PV.spawn's junk branch sets `gen = { def: JunkDef }` (GenPhysicsDef +
    `wheels` roles per ray + `comZ`, tuning.ts) and drives the JunkVisual. dims.colliders = one box per non-wheel part
    (order = LayoutPart.collider; first = the frame, never torn off except by the exploded view). PV hooks (T6-N15
    comments): MAX_WHEELS 32 (Tyres TYRE_SLOTS 32; rewind masks still pack 12 bits), setupWheels roles, explode() asks
    `junk.explode()` first (exploded view; it calls explode() again at the end with allowExplode), wheelOff/explode wheel
    loop hand the wheel to Junkworks (real part body instead of a clone), restoreCar → `junk.repair()`, despawn →
    `junk.despawn()`.
  - `Build.ts`: JunkBuild {v, name, parts [{id, x, y, z (MIN corner in 0.5 m cells), rot 0..23, mirror}]}; ROTS = up axis
    (+Y −Y +X −X +Z −Z) × 4 yaws; mirror = across x = 0 (MIRROR_ROT table); wheels / tracks always rot 0; `connected()`
    = boxes sharing ≥ 2 overlapping axes; `layout(b, cap, raw)` (raw = studio: nothing dropped, no re-centring) puts the
    lowest wheel bottom on y = 0 and centres z on the wheel span; wheel roles: front 40 % of the span steer, none = skid
    steer. Share code 'J' + base64url (4 bytes / part). `physicsDef` → torque per t = base 240 + engine parts / t.
  - `Visual.ts` JunkVisual (CarVisual): merged body / glass / glow meshes, a torn part = its vertex range zeroed
    (orig copy restores), wheels = one InstancedMesh per style from PV's pivot / spin proxies, saws / props own spinning
    objects, thruster flames = one additive instanced cone (flameAssets, warmed), drag chute canopy.
  - `Machine.ts` (JunkHost): per step thrust at part points (fades with (v/130)²), wings (lift, stall), spoilers,
    balloons, chute / ball swing / magnet on ALT (`weapon.alt` held or the phone r6 ALT button), skid steer, horn;
    bolts = contact force × dt per part collider (queued: contact events arrive inside the physics drain) + D01
    explosion hits (`damage.hit`, × blastToBolt); detach = collider setEnabled(false) + hidePart + Loose body; mass / COM
    / torque recomputed (PV re-resolves params every step). Wrecking ball = my V07 `Wrecker` (new optional hang point +
    link count in attach()).
  - `Loose.ts` torn parts (Z05 track bury:true, ≤ 40): thrusters fly (CCD, blow up on a hard hit / burn end), tanks
    blow after 0.6 s (fx.blast), balloons float off, wheels are rolling cylinders. `Parked.ts` = Spawn machines
    (compound body, PARKED group, same bolts). `Exploded.ts` = leader lines (1 LineSegments, chassis-relative anchors)
    + DOM labels + title block + blueprint grid (scoped .jw-*). `Studio.ts` = the garage tab (see below).
  - Garage (mine): GarageUI tab `junk` (pageJunk → host.junkPage), selectTab → host.junkTab(on); Garage.junkTab builds the
    StudioHost (carMount, camera, stage, root, orbit), holds the turntable still, DRIVE → studio.drive().
  - Decisions: ALT = X01's `weapon.alt` (no free car key; the mounted gun / turret are looks, FIRE = the car's X01
    loadout); assembly is synchronous (≤ 120 parts, a few ms, at spawn); all collider shapes are boxes (wheels are rays
    when driven, cylinders when loose / parked); detached parts and parked machines are cleared on reset / new build /
    'Clean up world'; ball = V07 config (4 t); bus / sedan / container shells are my own procedural looks (not the
    fleet batch: a torn part must be a vertex range of the merged mesh); thrust × 0.6 and fading with (v / 130 m/s)²
    (spec's 45 / 90 kN on a 2 t truck went orbital); wheels have no collider while driven, so a contact on a part
    also loads the wheels bolted to it (× 0.6); the saw splits fleet cars (damage2.split) above 10 m/s.
  - The one smoke (`--params "junkcmd=junk+drive+rocket-truck;junk+boost+3"`): no page errors, the deep link drove the
    rocket truck (15 parts, 2.26 t, 6 rays) through the drive / X / R script. Screenshots not reviewed (lane rule).
    First live looks: the studio (picking + ghost on the turntable, the HUD card placement on a phone), the exploded
    view's labels / title block, the pendulum ball over the cab, the wingcar hop (`CONFIG.features.junkworks.wingLift`),
    the centipede steering, track skid steer (`skidSteer`), bolt strengths vs real crashes (`boltScale`).
  - **N15-b polish** (no live look, maths only): `Guns.ts` JunkGuns (system update = preVehicle, BEFORE X01 fires in
    postCamera): while a junk machine with gun / turret parts is the X01 car host, every non-store `gun*` / `pod*` mount's
    local + dir is moved onto the part muzzles (gun part = 2 barrels at (±0.2hx, .05, 0.98hz), turret = 1 at 1.1hz in
    the part frame; guns → gun parts else turret, pods → turret else guns), extra barrels = pooled extra mounts
    `gunJ*` / `podJ*`; originals saved in a Map and restored on release (machine gone / no weapon parts / not car).
    `JUNK_HOOK.ownsGuns` → X03 `guns/models.ts` (T6 hook, 1 line) keeps its hood pop-out pair detached. Recoil:
    `weaponFired` with one of our mount names → chassis impulse at the muzzle (gun 45 / launcher 420 N·s × `recoil`).
    Balloons: contact ≥ `balloonPopForce` (400 N; balloon colliders get that event threshold) or any blast in range →
    `pops` queue → `pop()` (collider off, range hidden, recompute, `balloonPop()` in Loose.ts = paper debrisBurst + dust
    + sound.pop + event `junkworks.pop`); parked machines and loose balloons too (loose ones also pop at age 25 s).
    Prop voice in sound.ts (saw/square/saw detuned per prop count → lowpass → LFO chop at blade rate). Skid steer =
    yaw-rate controller + scrub term (skidScrub × grip × m g × span/4 while steering): the old 2.6 rad/s² never beat
    the tracks' side friction. wingLift 0.55 → 0.7 + `wingIncidence` 0.07. Live tuning `junk tune` / God sliders,
    saved in `save.feature('junkworks').tune` (applied in init; `junk tune reset`). Blueprint 13 `gunwagon`.
    Not handled: V08 hardware drawn on a junk build when the V08 loadout of the car has guns (V08 draws by the
    vehicle frame; our muzzles still win for firing). First look: `junk drive gunwagon; weapon rocket; trigger tap 4`
    (muzzle spots vs the merged barrels, recoil feel), `junk drive sofa-tank; steer 1` (pivot speed: `junk tune skid`).
- **Z06 hand-off (T8 GPU fragments, `ctx.fx.debris` / `rearmDebris`)**: D01 `DebrisPool.gpu()` (private, per-frame
  budget `DAMAGE.debris.gpu.frameBudget` × particleScale, look → kind map `GPU_KIND`): every `burst()` adds `fringe` ×
  count small fragments; past the body cap `burst()` sends the REST of the pieces as GPU fragments (`batching` flag
  stops spawn()'s per-piece standIn), single `spawn()` overflow = up to `split` fragments (old fx.debrisBurst stand-in
  only when fx.debris is absent). Glass: D02 `LiveBuilding.floorBlowout` per crushed slab (4 faces, glass ∝ glass-chunk
  share, + rearm under it), `CityDamage.dustWall` glitter wave (spokes) + rearm, D03 `landingShow` glass line for
  building/glass/facade topples + rearm, D06 waterfalls pour GPU shards (6 per call, downward). Fx.glassShards was
  already GPU (T8). Never seen live.
- **T6-N10 Flattener** `src/features/flattener/` (feature `flattener`, slot postCamera order 8 (it writes the camera),
  mode `roller` (PlayerModes augmentation, generic block), playables `flattener.tamper` / `flattener.mega` (Machines),
  spawnables `flattener.ai` / `flattener.runaway` / `flattener.parade`, `ctx.flattener` / `ctx.features.flattener` =
  FlattenerSystem (IFlattener in types.ts), events `flattener.crush|uncouple|runawayHit`, config
  `CONFIG.features.flattener`, command `flattener …` (alias `roller`, FLATTENER_DOC in agent.ts), deep link
  `?flattener=`, agent state `flattener`, Codex T6-N10, god items World ▸ Flattener (peel / clear / pancake my car)).
  - `Machine.ts` Roller: BOTH sizes are kinematic (decision: the spec's dynamic TrackedRig Tamper skipped; a 12 t
    roller at 12 km/h reads the same and shares one code path). One kinematic body: drum cylinder (member G_COLOSSUS
    bit 12, filter PROP|NPC|DEBRIS|PLANE|PLAYER: NOT PARKED, cars are crushed by the crush line, never bulldozed; the
    PLAYER bit drops while the player car is pancaked so the drum rolls over it) + cab boxes. Origin = ground under the
    drum contact line; fit = 5 samples across the drum + 2 at the rear axle, low-passed. Articulation is visual only
    (rearPivot about Y at jointZ). The drum is its own top-level group (posed from the machine or the runaway body).
  - `geo.ts`: procedural vc boxes via colossus `Geo` + my own drum quads (chevrons). Draws per machine: front, rear,
    drum (+ windows at night, emissive.neon).
  - `CrushLine.ts`: box from `back` behind the contact to the drum face at 2.4 m height ahead (+ speed margin), 30 Hz
    per source; buildings/settle piles + trees every 3rd sweep, bow wave every 6th (per-source `tick`). Fleet cars:
    real wheels thrown via `fleet.flyWheel`, then `despawnVehicle`. R04 traffic: `traffic.sim` duck-typed (queryNear /
    remove / x z y yaw col seed kind), kind → fleet def map TRAFFIC_DEF. D01 props: directed impact (target) + a pool
    sticker (≤ 6/sweep). D02: drum front 5 points inside a section footprint → activate + collapse(0) (Tamper: blocked
    instead), a flat 0.5 m rubble pile + a sticker once the drum is past the lot centre.
  - `Stickers.ts`: vehicles = a PLAIN slot in their own FLEET BATCH (`fleet.batch(def).add`) with a flattened matrix
    (× 1.18, 6 cm): the real model as a sticker, 0 extra draws (decision instead of per-class silhouette pools);
    `whHide = 0xffff` when the real wheels flew. Props / rubble: ONE InstancedPool (ic.flat plank). Ring of records
    (cap 1200 high / 300 else). Peel: `damage.hit` explosion/beam (not source flattener*) → sheets (leaf sim, ray every
    0.25 s vs WORLD|PARKED|PROP|PLANE, land face down). VIBRO peels with power 0.22 (a hop).
  - `Strip.ts`: the ironed road = my OWN ribbon mesh (decision: D04 marks cap at 128 and the strip would evict every
    scorch), ring buffer 700 / 220 points × 5 across, runs per machine / drum, metal 0.72 rough 0.1 (wet → 0.03).
  - `Drum.ts`: dynamic cylinder 1 800 t (density from volume), CCD, priority Infinity, member G_COLOSSUS|DEBRIS; rest
    after 4 s < 0.4 m/s; winch = kinematic glide (0.9 s near, 3 s cutscene with setCinematic) then removed + coupled.
  - `Pancake.ts` + PlayerVehicle hook (`flatK` / `setFlat(k)` in applyColliderScale: height × k, the floor kept):
    visual root scale (0.16 y, wobble spring) written in uiUpdate; horn ×3 / carReset = pump. N10-b: `setFlat(k,
    speedK, restK)`: in `resolve()` (runs every step) finalDrive ÷ speedK + peakTorque × speedK (top speed × 0.85, same
    pull), restLength × 0.35 (travel ≤ rest − 0.035) and `flatDrop` = the lost rest; syncSetup's hard point adds
    flatDrop back (so the body really sinks) and update() lifts the visual root by an eased `flatVis` (else the 16 %
    body would be drawn under the road).
  - Pad: RT/LT = gas/brake in roller mode (generic up/down re-read when `input.lastDevice === 'gamepad'`), Space =
    VIBRO on keyboard only. `flattener gas/steer` = autopilot override for the video maker.
  - N10-b code review fixes: the Strip's triangles faced DOWN (culled from above: the ironed road was invisible);
    `join()` now picks the winding from (across × along), so reversing over a strip works too. Stickers lie at
    +0.08 (strip +0.05, its polygon offset −1.5/−2): no z-fight from afar. Fleet stickers × `v.scale` (giants).
    AI (`aiStep`, 1 Hz): pure pursuit to the road pose 70 m (tamper 20) ahead (highways.findRespawn 60 m, else
    world.findRespawn within 60 / 30 m = city streets) + its file offset `aiOff` + half the look-ahead along the road;
    aims > 1.3 rad off (crossing streets) are ignored = straight on. Parade: `roadSpan` probes isOnHighway across
    (2 m, ±70 m) → if (n−1) × 52 > width + 24 → ranks of floor((w+24)/52)+1, 90 m apart, each re-snapped with
    `hwPose` (follows curves), single files zigzag ±min(w/4, 10); `setFile` stores each machine's lateral offset.
  - The one smoke (`--params "flattener=flattener mega;flattener gas 1;flattener vibro 3"`): no page errors / overlay;
    the drum renders (chevrons) and drove into a downtown block with dust. Stickers, strip, runaway, pancake, peel
    NOT seen yet. First live look: `teleport highway; traffic jam; flattener mega; flattener gas 1`
    (sticker orientation / scale: fleet batch matrices with y 0.06/height; ribbon z-fight; drum spin direction),
    `flattener cam rear`, `flattener drum` on a slope, `flattener tamper; flattener gas 1` over your own car.
- **T6-N11 Clingtread** `src/features/clingtread/` (feature `clingtread`, slot preVehicle order 5 = its fixedUpdate runs
  BEFORE the vehicle steps, `ctx.features.clingtread` = ClingtreadSystem (IClingtread), events `clingtread.grip|letGo|
  landing|convoy`, config `CONFIG.features.clingtread`, command `cling …` (CLING_DOC, alias `clingtread`), agent state
  `clingtread`, `?cling=<gca cmds>` deep link (runs 1.5 s into driving, then 12 `[cling] trace` console.warn lines),
  Codex T6-N11, god items Chaos ▸ Clingtread, Teleport place provider "Tower climb" (tallest city lot, south face)).
  - `Grip.ts` `Clinger` (one per gripping body; player, convoy followers): reads the raycast controller's contacts of
    the PREVIOUS update, `setGravityScale(0)` + impulse −n × g × lerp(1, stick × grip, steepness) (level ground stays
    1 g), coyote 0.35 s, `block` after a let go. New faces = an ARC (virtual quarter pipe): linvel rotated and angvel
    set about n × m at v / R each step until the angle is used up. Concave: forward probe from the COM (body origin is
    on the GROUND under PlayerVehicle: probes / radii use `com` = pos + rotated localCom) → R = (d0 − h) / (1 − cos θ),
    starts when R ≤ v × climbTime / θ; needs a 2nd hit 1.2 m higher on the same face (`faceMin`: no kerbs / car flanks,
    trucks yes). Convex: front wheels off + rear on → ray down-and-back 60° from the front axle, hit must be ≥ 0.3 m
    below the surface (`wrapDepth`), no wrap ≥ 45 m/s. Wall flip = hop along n + roll re-imposed every step.
  - `Clingtread.ts`: host = PlayerVehicle chassis + `raycast` (car / fleet / trucks Become), bikes `ride.fv`, heavy
    `machine.fv` (+ `BikeRig.up` / `TrackedRig.clingG` hooks, mine); `vehicle.setUp(n)` while gripping (air
    auto-level + upside-down use it); camera `cameraRig.setUpFrame('clingtread', n, centre once)` on walls, eased back
    to UP then null; controls (M toggle, hold Space 0.6 s let go, horn 1 s = Follow me / pad toggle, Q/E consumed only
    on walls = wall flip); tyre fx on faces > 20° (prints / glass.shatterAt ≤ 20/s / D01 debris chips ≤ 6/s); falls
    (start on let go / grip lost, land = contact or the fall speed collapsing) → D01 impact, dust, debris, shockwave
    > 80 m, crater > 150 m, `splitCar` > 60 m/s, slow-mo + director side shot on a let go > 100 m; tyre glow = the
    hero `carTyre` material's emissive (uniform, no recompile; GenVisual cars don't glow).
  - `Convoy.ts`: crumbs (LOCAL, ring 600, every 2 m while cling is on), followers = fleet cars near you, R04 traffic
    cars (duck-typed `traffic.sim`: queryNear / kindId / remove → fleet.spawn same pose + speed), top-up cars dropped
    on the trail before the foot crumb. FleetVehicle.driveHook = own Clinger step + steer to the crumb 12 m ahead +
    speed PD. letGoAll → falls → D01 directed damage on landing > 30 m.
  - `Prints.ts` one InstancedPool (2 400 / phone 600) MeshBasic + uNight green mix; `sound.ts` WebAudio.
  - PlayerVehicle hook: bump stops use the closing speed along groundN (was −v.y). CarBuild `tyres?: { cling }`
    (normalizeBuild keeps it only when true), garage Wheels page toggle.
- **T6-N12 Fuse** `src/features/fuse/` (feature `fuse`, slot postVehicle order 10, `ctx.features.fuse` = FuseSystem
  (IFuse in types.ts), events `fuse.lit|knot|ring|done`, config `CONFIG.features.fuse`, command `fuse …` (alias `cord`,
  FUSE_DOC in Fuse.ts; index.ts passes the RAW words so `write "Text"` keeps quotes), agent state `fuse`, Codex T6-N12,
  X01 weapons `fuse.det|slow|thermite` (custom no-op FIRE; Fuse parses `fireHeld()` hold ≥ 0.2 s = lay / tap = knot and
  `altHeld()` tap = light near, double = other end, hold 1 s = cut), god items Weapons ▸ Fuse + World ▸ Fuse).
  - `Store.ts`: pooled samples (LOCAL xyz + normal, kind, knot flag, prev/next links, `join` = junction partner,
    `ord` along the line, `ring` id, `gen` bumped on free), 64 lines, 12 rings (decimated polygon ≤ 256 pts),
    4 m hash grid (doubly linked, rebuilt on originShift). `free()` keeps links consistent (a live sample never points
    at a freed one). `check(i)` after each laid sample: join ≤ 1.5 m (not within 12 ords of itself), loop close ≤ 8 m
    (≥ 30 ords back, after the previous ring's end → successive donuts = successive rings), shoelace area ≥ 200 m².
  - `Burn.ts`: ≤ 96 fronts (cursor + dir + carry, game dt). Burning a sample = effects by distance accumulators, char
    ribbon, knot blast, free, then junction `ignite(join)`, ring `remaining--` → `fireRing` (Rapier ball query →
    polygon test → upward impulse by mass; D01 apply with a polygon `skip` + push false; D02 activate+collapse inside;
    crater cut ≤ 120; inward dust ring; slow-mo). Sparks / curtains / dust = the F01 particle kit (0 draws).
  - `Render.ts`: 3 InstancedPools (cord cylinders with stripe instance colours, knots, flat char ribbons FIFO 8000;
    thermite ribbons cool via setColor). `Fuse.ts`: source per host kind (car rear axle with its OWN down when on a
    wall, foot hand, air hosts drop ray ≤ 600 m, analytic ground fallback), catch-up interpolation, spool, write/ring
    (analytic ground, spacing grows to fit the sample budget), overhead `director.cut(kind 'top')` + chase request.
  - Decisions: detcord craters `cut: false` (W06 has 96 terrain modifiers for everyone; D04 caps craters anyway, the
    char ribbon is the persistent drawing); thermite marks use D04 'molten' (no new 'melt' kind); D01 `chain` not
    used (direct applies every 6 m follow the spark exactly); a `craters.added` crater (kind 'crater', not within 25 m
    of a front) frees the cord under it (r × 0.8). NEVER SEEN ON SCREEN. First look: `teleport downtown; fuse ring here
    radius 120 kind det; wait 1; fuse light all` (top shot, ring lift), `fuse write "GCA" here size 300; fuse light all`,
    `become car; fuse slow; fuse lay on; gas 1; wait 8; fuse lay off; fuse light near` (cord visible? stripes, ribbon
    z-fight, spark particles).
- **T6-N07 Sever** (landed v1030 + follow-up) `src/features/sever/` (feature `sever`, slot postVehicle order 9,
  `ctx.sever` / `ctx.features.sever` = SeverSystem (ISever in types.ts: cut / register / sweep / heal / stats), events
  `sever.cut|slide|fall` (+ `collapse.fall` / `collapse.impact` kind 'sever' so Audio's D03 hook voices it), config
  `CONFIG.features.sever`, command `sever …` (SEVER_DOC), `?sever=<gca cmds>` deep link, agent state `sever`, Codex
  T6-N07, god items World ▸ Sever (skyline 40/80/120, nearest 20°/45°, heal) + Weapons ▸ Sever wire, X01 weapon
  'sever', playable + spawnable `sever.saw` (mode `saw`)).
  - `clip.ts` pure: box corners (section convention: centre x/z, base y, yaw x' = x c + z s), box × plane → upper /
    lower point sets (corners + edge crossings) + the ordered cap polygon. Pooled arrays (result reused).
  - Buildings (Sever.cutBuildings → `Piece.ts` SeveredLot): candidates via `cd.forEachSection` + `cd.lotOf`, capsule
    test round the region segment; live (fracture) lots → `cd.collapse(slabAt(cut))` instead. A cut lot = D02
    `takeLot` (hidden, collider off, handle killed silently: D01 restore / auto-restore brings it back → my pieces go
    via `damage.restored` or the 1 s `lot.ruined` poll). Upper = ONE body (kinematic for holdS, then Dynamic) with a
    convexHull per clipped section (≤ 48, density 260, cut faces friction 0.21 Min-combine → < 12° stays); stump = a
    Fixed body with the lower hulls (G.WORLD). Rooftop tanks are drawn as solid boxes; gable roofs are NOT drawn (houses
    lose their roof on a cut). D01 handles: the top (kind structure, hp ∞, onHit = push Δv + creep force; 'shake' hits
    start a creep), the stump (building, hp 2500 + 90 h, onDestroyed → rubble + the top drops).
  - Render (`render.ts`): `CutFacades` = ONE InstancedMesh (world facade shader + per-instance `aClip` discard plane in
    the section frame + `aCutT` glow; shadow depth material with the same discard; noOriginShift, `shift()` moves the
    LOCAL matrices) for every upper and stump section; `CapMesh` = ONE dynamic triangle-fan buffer for all cut faces
    (hot mirror material, `aBirth`). Upper instances = anchor matrix × rest (T(−P0)·section). 2 draws total.
  - Fall: postStep Δvy spike → onLand (D01 crush with sourceRef = piece, dust ring, debris, F02 shockwave via
    `features.shockwave.spawn`, blastTrees, slow-mo ≥ bigFall, bigMoment); moving > 3 m/s → 'crush' sweep at 3 points
    along the long axis every 0.1 s (neighbours get hit → D02 activates / collapses them). Shavings = DebrisPool slabs.
  - `adapters.ts`: structures (D01 query → owner with breakSegment/segment → lowest crossed segment → `topple(dir,
    {segment})`), fleet (`FleetSystem.damage2.split`), player (`PlayerVehicle.splitCar`: V05 mid-plane, not the cut
    plane), trees (`terrain.hitTrees` thin box along the line), d01 (directed beam 4000 dp on anything else crossed).
  - `Weapon.ts` (alt 'mark': ALT edge polled via `weapons.altHeld()`; guide box + plane disc), `Sweep.ts` (real-time
    wire, lots queued by along-distance, ≤ 2 cuts/frame, holdS = remaining sweep game time + 0.9 → all tops go
    together; strips every 25 m to the other adapters), `Saw.ts` (kinematic ABSOLUTE pose, far mast = ray from
    sawReach back toward us at 3 heights; `segBox` wire vs lot OBB → Cutting entries, commit on exit with the swept
    plane, min tilt `sawMinTilt` 14° toward the drive direction (decision: flat saw cuts never slid = no show); camera in
    uiUpdate after the rig, C = rig mode change cycles 4 views), `sound.ts` (hiss / groan / creak / saw voice).
  - NEVER SEEN LIVE (one smoke: see follow-ups). First look: `teleport downtown; sever at nearest height 40 tilt 30`
    (discard plane side, cap winding/normal, glow line, hold → slide), `sever skyline 80`, `sever saw; sever wire 25;
    sever saw gas 1` (far mast placement, wire through buildings).
- **T6-N08 Mole** (landed v1005 + v1009) `src/features/mole/` (feature `mole`, slot postCamera order 7 (it writes the
  camera), mode `mole` (PlayerModes augmentation, generic block: moveY thrust, moveX steer, up/down pitch, boost
  overdrive), playable `mole` (Machines), spawnable `mole.portal` (launch pit, nose down), `ctx.mole` /
  `ctx.features.mole` = MoleSystem (IMole in types.ts), events `mole.crack|breakout|blast|dive`, config
  `CONFIG.features.mole`, command `mole …` (MOLE_DOC in MoleSystem.ts, parser in index.ts), deep link `?mole=`, agent
  state `mole`, Codex T6-N08, god items World ▸ Mole (run / here / x-ray toggle / fill)).
  - ONE machine, kinematic path-follower: ABSOLUTE nose (ax, ay, az) + yaw / pitch (rate-limited), `cover` = ground −
    (axis + R) is "depth" everywhere (spec's depth). `Path.ts` = ABSOLUTE ring buffer, node i at s = i·1.5 m (3D arc),
    extrapolates past both ends; `place()` pre-bores 140 m behind the start (the train needs it) + a launch shaft
    portal 70 m back. Reverse (S) walks back along the path and truncates it. `gen` bumps on every place / reset / fill.
  - `Tunnel.ts`: rings = InstancedPool (2 LOD bands, instance colour marker bands every 50) in their OWN FIFO (they stay
    when the line restarts), placed at the shield tail only where the node was ≥ R + 0.5 under the ground (no rings
    poking out). Unlit `tunnelMaterial()` (vc MeshBasic + onBeforeCompile: view-distance fade to black, `TUNNEL_UNIFORMS`
    light flicker). Portals = InstancedPool of a concrete collar (+Z = into the tunnel; exit = yaw+π; shaft = straight
    down). Chamber (rock face in front of the cutter, child of the machine root) only for the head cam. `xrayGrid()` =
    ABSOLUTE 10/50 m grid plane on the ground above the nose while x-ray is on.
  - `Surface.ts` (0.25 s tick above the nose; S = power × (24 − cover)/20 × (od 2), r = 6 + cover/2 (×2 od)): Rapier
    ball query (thawNear first) → hop impulses; lagged point 30 m behind → pull toward the line; cracks = `fx.gouge`
    strips (they chain when the next starts within 1.5 m) zig-zag + branches + dust; cover < 4 → small D04 craters;
    D01 'shake' hit r each tick (props); D08 nearestNode → leak (every 20 m) / ignite (every 70 m, S > 0.6); water
    geysers (city only, fx kit particles, lift cars standing on them); D02 `forEachSection` lean accumulator per lot
    (stages: base impact, glass, then `collapse(set, lot, 0)` past 6°; NO lean visual: D02 has no lean API, follow-up);
    W06 trench runs every 40 m outside flat zones (≤ 20 per session shared with breakout mounds / explode calderas),
    trees via hitTrees.
  - Breakout: armed only after cover > 4 once; cover ≤ 2 (or hold E: pitch forced 30°, 9 m/s) → dome (W06 mound or
    12 DebrisPool slabs in flat zones), hold time 0.35 for 2.2 real s, cinematic, own low shot camera 4.6 s, bigMoment;
    0.6 game s later the eruption (D01 explosion r 22 impulse 16, D04 crater r 12, F02 medium, glass 45 m, exit portal);
    surfaced when the axis reaches ground + R − 0.8. Surfaced = slow driveable (D01 'impact' r 8 at the nose every
    0.25 s: NOT 'crush', D04 would crater every tick), Ctrl dives (entry portal + crater). FIRE (weapons `lend`,
    read `input.pressed('weapon.fire')`) = blast ring; X = huge blast (fx.blast huge r 60, D04 r 30, caldera, D02
    collapses ≤ 80 m) then auto reset after 6 s.
  - `Ride.ts` (Slice C): the PLAYER car only, via `PlayerVehicle.lockTo` (T6-N02 hook): portal within 9 m heading in
    (shafts: drive over the 7 m mouth, any heading) → dip → path at max(18, speed) on the walkway → out of the partner
    (entry ↔ exit/shaft forward, exit ↔ entry/shaft backward, middle node must be underground) → released with its
    velocity (shaft = fired up). Camera rides behind inside the tube (after the rig).
  - `Cam.ts`: xray (default) / bore (walkway beside the train, 34 m back) / surface / head; C = every rig mode change.
  - NEVER SEEN ON SCREEN. The one smoke (`--params "mole=mole here depth 10;…"`): no Mole errors, but the deep link
    did not visibly fire (screenshot in car mode) and the run showed the ICE_HOOK recursion below. First live look:
    `teleport downtown; mole here depth 10; mole gas 1; mole cam xray` (x-ray additive colours, grid), `mole cam bore`
    (is the tube closed around the eye? the gantry y on the invert), `mole cam head` (chamber), `mole run downtown;
    wait 30; mole breakout; wait 8` (shot camera, dome slabs, crater), then `become car` and drive into the shaft.
- **T6-N04 Railbreaker** `src/features/railbreaker/` (feature `railbreaker`, slot postCamera (it drives the camera),
  mode `breaker`, playable `railbreaker` (Become ▸ Machines), spawnable `railbreaker.train` (driverless, autopilot gas
  0.6), `ctx.features.railbreaker` = Breaker (IRailbreaker in types.ts), events `railbreaker.derail|lay|cut|tanker`,
  config `CONFIG.features.railbreaker` (config.ts), command `breaker …` (alias railbreaker), agent state, Codex T6-N04,
  god items World ▸ Railbreaker + Chaos ▸ Trains ▸ concertina).
  - `Path.ts`: ABSOLUTE ring buffer (8 000 nodes × 2 m), node i at s = i·step (O(1) sample), flags BROKEN / START /
    TRESTLE / PONTOON / NOTCH. `brokenAt(s)` = past the end or a gap; BEFORE the first node = virtual straight track
    (Breaker.sampleExt extrapolates: +WAGONS at the tail can hang behind the start).
  - `TrackMesh.ts`: ballast (or deck over trestles / pontoons) + 2 rails as ribbons in 128-segment chunks (one
    preallocated geometry each, 9 quads per segment, shared index, top-level mesh anchored at its first node, recycled
    via a free list, hidden beyond `drawDist`); sleepers / trestle bents (y-scaled unit bent, instance colour timber /
    steel) / pontoons = 3 InstancedPools, slot per ring slot (Int32Array). Gaps collapse the quads.
  - `Breaker.ts`: units (loco 'engine' + wagons wrapping R03 `Car` for the R03 WagonRenderer; own instance of it,
    LooseContainers, RailSound). States ON (coupled: s = prev.s − len − 1.2) / ROLL (own v, tailBrake, clamped behind the
    unit ahead, derails at `jam`) / DYN. Derail = setBodyType Dynamic + spherical joint to the unit ahead (yank life
    0.25–0.6 s when that one is still on the rails); every unit behind becomes ROLL with jam = this unit's front s →
    they leave the rails one by one at the same spot (concertina / cliff pour). Lateral g per kind (config derailG) held
    0.3 s; gaps derail at any speed > 0.3, the end of the line only > 2.5 m/s (slower = stop at the end).
    Laying: κ = −steerFrac / rMin(v), grade-limited height (12 m look, 0.4 %/node rate), trestle / pontoon / notch flags;
    a notch run = ONE terrain trench (≤ 30 per session: the terrain keeps 96 modifiers for everyone).
    Gantry: shape query at the lay point every 3 steps (dynamic bodies shoved + D01 impact), D01 query r 7 every 0.25 s
    (buildings / structures / props / trees / vehicles; tower > 90 m below 70 km/h = stop dead, wagons pile in), trees via
    terrain.hitTrees. `explosion` events tear 6–20 node gaps. Tankers: D01 explodes (r 34), cook 0.4–1.2 s after the
    derail, chain within 14 m, V03 fire river via `(ctx.trucks as …).river.start`, first one = F02 'huge' (×0.75) +
    bigMoment. Hoppers → rubble.addPile; car flats → fleet.spawn live cars (batch slots while riding); containers → Loose.
    Surprise: OUROBOROS (selfHit): a loop back across your own line = the nose T-bones your own wagon.
  - `Cam.ts`: chase / gantry / side / tail, cycled by watching `cameraRig.mode` change (core C / R3); pins on the lip
    0.25 s after the loco runs off a CUT end.
  - R03 hook (mine, rails): `RailLine.openEnd`, `RailSystem.addExternalLine / removeExternalLine / trainsOn` (no ambient
    spawns, no end braking, no shuttle, syncR01 keeps it). Ghost = snapshot of the path every 10 m, gaps → Track.broken.
- **T6-N05 Thin Ice** `src/features/thinice/` (feature `thinice`, slot postVehicle order 8, `ctx.features.thinice` =
  IThinIce (IceSystem.ts), events `thinice.freeze|crack|break|through`, config `CONFIG.features.thinice`, command `ice …`
  (ICE_DOC), agent state `thinice`, Codex T6-N05, places `thinice.<sheetId>` (with `ay` = ice top), spawnable
  `thinice.pond`, god items World ▸ Thin Ice, phone context button `thinice.freeze`).
  - `Sheet.ts`: 16 m tile grid anchored at an ABSOLUTE corner (ax0, az0), flood fill from the seed through
    `waterInfoAbs` (flat zones: terrain.waterInfo) in ctx.tasks slices (1.6 ms), same bodyId / level ± 0.4, depth > 0.6.
    Tile arrays (stress / crack / thick / depth / shore 0..1 / state SOLID·CRACKED·BROKEN). Mesh = 4 verts per tile,
    `aIce` vec4 (corner crack = max of the 4 tiles sharing it, broken, shore, thickness) uploaded by dirty range. Group
    top-level at (ax0, top, az0) − offset, re-synced every frame. Colliders: fixed cuboids per X run per row (top = level
    + freeboard 0.18 lake / 0.55 sea, 1 m thick, G.WORLD, tag ground/snow), `queueRow` → ≤ 2 rows per fixed step;
    floes of a broken tile spawn only after its row rebuilt (`isRowPending`). Ice road = longest of 8 chords through the
    seed; road strip 1.2 m / sides 0.4 m unless the thickness was given (uniform). Shore rim × 0.55 when ≥ 1 m.
  - `IceSystem.ts`: loads = one `intersectionsWithShape` cuboid over the sheet bounds per step (PLAYER|PARKED|NPC|DEBRIS|
    PLANE|PROP, ≤ 48 bodies, sleeping skipped), ratio mass / capacity (gold 6 × cm²) × (1 + waveK·gauss around
    √(g·depth)), neighbours × 0.45, a wave tile 2 ahead; landing Δv spikes. Active tile list: decay, crack seed > 0.6
    (boom + 2 tips), break > 1 on cracked tiles. Tips walk the grid at crackSpeed with jitter / branching. Blasts via
    `damage.hit` (kind scale, power = impulse/10, falloff 1/(1+(d/(0.3r+8))²) / (thick/0.5)²): core = open water + ice
    debris, ring = floes kicked up. Sinkers (non-player bodies below level − 0.4): applyBuoyancy float 1.05 → 0.3.
    Player below level − 0.6 over a sheet → under-ice camera (cameraRig.setOverride, cinematic, DOM murk), 6 s →
    fade → reset on the nearest solid tile + emit carReset (water system resets its timeline) + watchdogs.
    Auto freeze every 2 s: lakesInRect within 1.5 km, arctic / alpine (terrain.regionAt key) or snow > 0.6.
  - `Floes.ts`: one shared jagged 9-gon slab geometry (InstancedPool, castShadow) + slush pool; floe = convex hull,
    density 917 × floeMassK 0.4, group PARKED (wheel rays ride on them), buoyancy float solved for a 8 % freeboard;
    loads on a floe push its edge (tipK 3.5 × weight). Refreeze after 90 s still → tile back as CRACKED.
  - `Dressing.ts`: poles / banks / huts InstancedMesh children of the sheet group (vc.flat; huts with instanceColor),
    huts = D01 'prop' wood (sink on break / destroy), skaters = C01 characters on circles, ragdoll on a cracked tile.
  - Hooks: PlayerVehicle.updateSurface reads `ICE_HOOK.gripAt` (thinice/hook.ts, 0.35 / 0.55 over 6 t, drag 0);
    trucks AiRig `holdHeading` (convoy on ice: no road pursuit).
  - NEVER SEEN IN A BROWSER. First live look: `ice freeze nearest 0.4; wait 6; ice go; wait 3; ice convoy; wait 20`
    (does the road chord sit on the ice? convoy heading, crack speed visuals), `ice freeze nearest 0.15; ice go; gas 8`
    (eggshell → under-ice cam), `ice crack centre 6` (floe tipping: tune floeMassK / tipK), the shader (Voronoi scale,
    black vs milky, the freeze front), sea sheets vs ocean waves (freeboardSea 0.55 may still z-fight on rough seas).
  - Slice 2 (v903+): light shaft cone under the hole during the under cam (additive, `shaftMaterial`), slow-mo dips,
    > 15 t through = slow-mo + `bigMoment` 'thinice.through'; `ice freeze at X Z` / `<place>` (commands.findTarget),
    G14 bookmark part 'thinice'. The FREEZE button scan (waterBodiesNear, 2 s) runs only on touch devices.
  - T6-N05-b polish (v913–): `Ridges.ts` pressure ridges (blast power ≥ `ridgeMin` 3, ring at 1.6 r + T/4 ≤ 170 m,
    ≤ 6 alive): Sheet `aLift` float vertex channel (corner lift from `sheet.ridges` RidgeLift list, hashed jagged;
    `writeTile` writes it, `flush` uploads both attributes with `setUpdateRange`), the shader lifts `transformed.y` and
    uses the derivative face normal where vLift > 0 (flat ice: identical). Slabs = an InstancedPool of the floe slab
    geometry (Floes.slabGeometry/slabMaterial), 3 per ~3.6 m segment, each segment a tilted cuboid collider (±0.36 rad
    alternating: wall / kicker); a segment whose tile breaks tips into the water. Command `ice ridge [here|centre] [r]|clear`,
    event `thinice.ridge`. Fleet ice grip: `FleetVehicle.iceGrip` (5 Hz, ICE_HOOK.gripAt at body y − 1.5, scales
    frictionSlip / side stiffness of healthy wheels; reset to 1 on build / repair). `Rink.ts` hockey rink: lines in the
    ice shader (`uRink` = abs centre, theta, on; length axis (cos θ, −sin θ) = rink group local X; sizes RINK_HL/HW/CR in
    shader.ts), boards = InstancedMesh sections + fixed cuboid + D01 'prop' wood each (colliders: [handle] → cars break
    them), goals (3 collider walls each), masts, benches, 6 C01 players (setLook jerseys + helmet) chasing a Rapier puck
    (CCD, rotations Y only), goals → horn (sound.ts goalHorn) + toast within 200 m, faceoff after 3–4 s. Placement:
    Dressing.placeRink (lakes + ponds, 50–150 m off the road, `Rink.fits` = 4 m grid of standing interior ice).
    Car (> 3 m/s within 2.4 m) → ragdolls for rink players AND lake skaters. Place `thinice.rink.<id>`, `ice rink go|faceoff`.
    `Pond.ts`: pond level = highest ground + `pondDepth` 2.4; dark single-sided water disc + inward basin wall + snow berm
    (4 rings, trimesh collider); spawn point moved R + 42 ahead. F11: `sound.ts` ridgeSound / throughSound also call
    `ctx.audio.cineCreaks.onCollapseFall/onCollapseImpact` with kind 'ice' (T6 hook in Creaks.ts STRUCT_MAT); asked T8
    for a dedicated ice voice. STILL NEVER SEEN IN A BROWSER (no smoke run: user rule): first live look `ice rink go`
    ×2 (rink orientation vs the painted lines, board ring closes, players skate / shoot, puck stays in), `ice ridge
    here 50` (slab look, swell height, normals), `spawn thinice.pond` (berm meets the ice, water through a hole).
- **T6-N06 Pinball Valley** `src/features/pinball/` (feature `pinball`, slot postCamera order 9, `ctx.features.pinball` =
  IPinball, events `pinball.flip|bumper|jackpot|drain|tilt`, config `CONFIG.features.pinball`, command `pinball …`,
  agent state `pinball`, Codex T6-N06, place `pinball` (site), spawnable `pinball.table`, playable `pinball.car`
  (wraps the core car + a chrome sphere on `vehicle.object`), god items World ▸ Pinball).
  - Files: `layout.ts` (pure deck-space layout, written in u = screen-right, X = −u; section edges), `Table.ts` (one
    table: build in 6 task steps, colliders, kinematic flippers, ball logic, destruction, collapse), `Board.ts` (128 ×
    32 dot InstancedMesh, font, anims, attract), `Survey.ts` (NE hillside 4–9°, towns / highways / city out,
    `fitHeight` = min leg 20 m), `PinballSystem.ts` (balls, input, scoring, multiball, cams, commands), `materials.ts`.
  - DECK frame: root group (top-level, yaw) → deck child (rotation.x = −tilt). `Table.M/Minv/q` recomputed from
    `root.position` every fixed step (shift-safe). Deck X = the player's LEFT (car convention), Z up the slope.
  - SECTION SHADER: the 3 static meshes (vc / chrome / neon) carry `aSec` = slot × 8 + section; `SEC_UNIFORM` (16
    mat4, shared) = identity at rest, `Minv · body · T(−secZ)` during the collapse, index 6 = static (backbox),
    7 = zero (hidden: broken elements get their vertex ranges pointed at it, `hideEl`). Max 2 tables (slots 0 = the
    surveyed one, lazy within 4.5 km / dropped beyond 7 km; 1 = `pinball here` / spawn).
  - Sections = 6 Fixed bodies with the colliders attached (slab density gives 300 t; everything else density 0);
    TILT turns them Dynamic bottom first + fixed joints that snap after 0.5–2.2 s. Colliders must NOT cross section
    edges (walls are split at the edges by `wallPieces`; ramps tear into debris at the collapse start for that reason).
  - Gameplay = distance tests against the balls only (player chassis + multiball fleet bodies, deck coords in
    `Ball.d/dv`): arcade flipper swat on the rising stroke (velocity set, 36–62 m/s), bumper / sling kicks, drop
    targets → jackpot lit → ramp top = JACKPOT, loop stick force, drains (pit / outlanes) → kicker ballistic throw
    into the plunger lane (`Table.throwTo`), saver 3 / min.
  - Input: PlayerVehicle hook `flipperOwner` (barrel roll suppressed on the table); flippers read raw keys Q / E +
    `padDown('SPECIAL1/2')` + touch r5 / r6; plunger = handbrake / turbo held in the lane (+ context LAUNCH);
    `pinball.nudge` = T / pad HORN (L3) gated on the table (pad SPECIAL3 clashed with hivemind.recallPad).
  - Smoke (the one run): boot clean, `pinball go` put the car on the table (FLIP / NUDGE buttons up, car at y 77),
    but the shot after `pinball tilt` showed only sky (director cut far away?): the tilt now uses our own wide side
    camera (`tiltCamT`, director suspended) instead of `director.cut`. The table itself was NOT seen on screen yet.
  - **T6-N06-b polish** (no live look yet, all by maths): `Far.ts` FarLod = merged low mesh (sec 'vc' material, aSec =
    SEC_STATIC so no new program) + neon outline + board GLOW CARD (additive vertex-colour quad + halo, fog-free,
    `setGlow` = pulse × night). Table build step 0 = the far LOD (shown until built, and > 2 km ± 150 standing);
    `Table.near` group = legs + board (deck + near hidden when far; Table.update returns early when far, the board
    sleeps). System `farMain` = the surveyed table's FarLod while slot 0 is not spawned, ≤ 12 km.
    Ball fields (`newBall()`): glide (after any `kick`: per-step plane-speed losses < 0.45 m/s = tyre scrub, given
    back; brake ends it), swat shot assist (`aimShot`: ramp mouths, loop, bank, spinner, unlit lanes within 18°),
    RAIL rides (`stepRail`: ramps = Catmull-Rom of pts, 64 spaced points; loop = loopPt; velocity = tangent × v
    (gravity along it, floors 17 / 24 m/s) + pull to the ride line, angvel from the quaternion error → nose along the
    track; leaves at the end, or when |dv − cmd| > 18 = a crash). Old loop stick code removed (config `loop.stick`
    unused). Rollover lanes: `LANES` (3 lanes z 1500–1580, 4 guide walls in walls()), lamps InstancedMesh (3 lane + 2
    ramp jackpot arrows, the flashes' additive material), Q / E rotate the lit lanes, all lit → 'lanes' hit → bonusX
    (+ mult) until endGame. CHUTE moved to z 1420 (clear of the guides). C: system watches `cameraRig.mode` (car
    cycle = 3 views = ours chase/table/flipper). Collapse: section colliders carry `G_PINSEC` (1 << 13); after the
    build a sliced task (`pinball.g<slot>`) samples an ABSOLUTE ground grid (≤ 96², 32 m) → heightfield (filter
    PINSEC only, cars never touch it) created at the TILT: sections far from the player no longer fall through the
    world. Damping 0.08 / 0.6, +2 solver iters, angvel cap 0.9 rad/s. Command `pinball shot left|right|loop|lanes`.
- **T6-N01 scrapyard** `src/features/scrapyard/` (feature `scrapyard`, slot postVehicle order 7, `ctx.scrapyards` =
  IScrapyards {addSite/removeSite/sites/nearest/topple/crush/shred/command}, events `scrapyard.topple|crush|shred`,
  config `CONFIG.features.scrapyard`, command `yard …` (aliases scrapyard/s), agent state `scrapyard`, Codex T6-N01,
  places `scrapyard.city|<id>` (category site), spawnables `scrapyard.tower` / `scrapyard.yard`, playable `car.cube`,
  god items World ▸ Destruction topple / Chaos ▸ Vehicles jam + crush, phone context button `scrapyard.use`).
  - Site frame: u = local X (main aisle, gates at u = ±W/2), v = local Z; `Site.toWorld/toSite`; ABSOLUTE ax/az kept,
    `sync()` = LOCAL position each frame (no originShift handler needed: root, pools, parentless colliders shift).
    `layout.ts` (pure, seeded): canyon rows at |v| ≈ 6 from u = W·0.1 westward, crusher bay north at u = W·0.2,
    shredder plinth south at u = W/2 − 25 (ramp from the aisle), crane base, tyre cone NW, drums N fence, cabins SW.
    Sizes city 260×160 / town 120×80 / 'tower' (spawned free-standing column, no statics).
  - City yard: sliced survey (`scrapyard.survey` task, starts on first 'driving') of x ∈ cityMaxX+150…+470,
    z −300…160: flatness, dry, then the first with no `isOnHighway`/`roadHeightAt` sample (9 m grid). Town yards:
    `towns.loaded` → `layoutCached(key)` → beside the town across its main street (lots' principal axis), 10 cands.
  - Draws per site: statics (vc.flat merged), glow (emissive.neon), shredder (own mesh: hidden when it blows up),
    moving parts (InstancedMesh unit box, slots crusher 0–3 / rotors 4–15 / crane 16–31). Shared pools: slabs (2 LOD
    bands, cap 900 / 360 low), cubes (96), drums (120).
  - `Stacks.ts`: column = static cuboid (only within colNear 420 m); hit → queue (≤ 6 cols/frame) → slabs from the
    hit height up become dynamic DEBRIS cuboids (1.4 t, live cap 60 / 24; over cap the slowest settle), their pool
    slot follows the body (BodyInterpolator); falling slabs > 2.2 m/s hit-test columns (domino), aisle lean; settled
    slab = instance + fixed cuboid collider (`site.heap`; deviation from physicsBudget bury: my own rubble so it can
    be re-lifted by the player / blasts). physicsBudget onRemove → settle in place. D01 `damage.hit` (not
    `scrapyard.*` sources) → `blast()`; D01 restoreAll / `physicsBudget.cleanup` → `restack`.
  - Crusher: player car on the bed 0.8 s < 2 m/s, or F (carInteract chain) / phone CRUSH / `yard crush`: chassis
    pinned (setTranslation each frame), input blocked, hood cam, cinematic; strokes: crushRoof / crumpleAt nose+tail /
    flanks; stroke 3 → `vehicle.spawn(cubeBuild(build))`. Fleet cars: `editorHold(true)` + `editorPose` while pressed,
    `crush()`, dents, despawn → cube instance → ram → belt → bin (12, oldest recycled).
  - Cube car: `src/vehicle/CubeBuild.ts` (`cubeBuild`, `CubeVisual` implements CarVisual: 1.3 m cube, wheels at
    the corners, mass × 0.8). `CarBuild.body?: 'cube'` + `uncube` (normalizeBuild drops them: never saved).
    T6 hooks in my own files: CarFactory.create → CubeVisual; PlayerVehicle.reset WITHOUT pose (R / auto reset) →
    spawn(uncube); applyBuild re-spawns when cube-ness changes (garage over a cube).
  - Shredder: kill box = hole ± 0.3 m, y top−4.5 … top+2.5 (scan 10 Hz): fleet → editorHold + editorPose sinking
    1.2 m/s × rotor speed; live slabs → `stacks.takeLive`; D01 impact r 3 dp 25 every 0.25 s (sparks), chute debris
    (DebrisPool 'metal' 6/s), fuel fireball (fx.blast small, 40 % / tankers). Player car 1.5 s → splitCar + explode;
    other modes thrown up (control.place with velocity). > 30 t → stall 1 s → overload 2 s (alarm, sparks) → fx.blast
    'huge' r 18 + 8 concrete blocks + 3 hopper plates + D01 rubble pile; colliders entry re-added (broken → none).
    `yard shred jam` = bus + dumptruck (37 t).
  - Extras: drums = D01 'prop' destructibles (explodes r 9, delay 0.3–0.8; < 30 % hp → own fuse), instanced, fixed
    cylinder colliders. Tyre mountain: explosion / beam hit within r → 7 `fx.fuelFire` (240 s) + `fx.plume` smoke
    300 m glow 0.9 + a borrowed fx light.
  - Yard crane (`YardCrane.ts`): own mode `yardcrane` (PlayerModes augmentation; NOT Y06's 'crane': its UP/DOWN/
    PUMP touch buttons have no visible() and would show), playable `scrapyard.crane`. A second `Magnet` instance with
    `Magnet.mountOverride` (T6 change in magnet/Magnet.ts) returning a Heli-shaped stand-in: kinematic tip body under
    the trolley (setNextKinematicTranslation), model.bottomY 0.1, spec.mass 80 t, visual.root = an off-scene Object3D.
    Keys M / V / T (pad SPECIAL1–3), Space/Ctrl winch too, Shift supermagnet; camera written in uiUpdate (after the
    rig). Magnet over a tower top (≤ 3 m) → `stacks.lift` (top slab loose → the magnet grabs it). Moving slots 16–25.
  - Decisions: town yards are placed by my own `towns.loaded` listener (no T5 ask: a T5 `addSite` too would double
    them); Spawn has "Car tower" (size 'tower' site) + "Scrapyard" (a town yard), not separate Crusher / Shredder;
    pad SPECIAL1 at a box is impossible in car mode (fleet.special2 owns it; clashes ignore `when`) → INTERACT via
    the carInteract chain; tyre fire = fx.fuelFire × 7 + fx.plume (D05 has no 'rubber' material); `bigMoment` on big
    topples (cascade ≥ 9 slabs) and the shredder blast (F03 films them).
  - NEVER SEEN IN A BROWSER: the one smoke run (`--scenario idle --seconds 40 --params "fleet=yard go city;…"`) booted
    clean (no page errors, no overlay, 87 draws) but the boot command never fired (machine at 94 % CPU, 100 s load).
    First live look: `yard go city; wait 3; gas 8; turbo 2` (canyon fold; tune `CONFIG.features.scrapyard` pushK /
    dominoSpeed / margin), `yard crush` (the hood cam inside the press, the cube car's handling: wheelbase 1.2 m, may
    flip: widen `hz` in CubeVisual), `yard shred jam` (bus 11 t + dumptruck 26 t), `yard crane` (magnet reach vs
    tower tops, camera), `yard tyres` at night. Watch: the city survey spot (east of x 570: terrain / highway / beach
    overlaps?), the pad skirt on slopes, town yard placement vs country roads, merge hitch of the city statics.
- **T6-N02 Crash Lab** (slice 1) `src/features/crashlab/` (feature `crashlab`, slot postCamera order 8, `ctx.crashlab` /
  `ctx.features.crashlab` = ICrashLab (types.ts), events `crashlab.fire|impact|report`, config `CONFIG.features.crashlab`,
  command `lab …` (alias `crashlab`, LAB_DOC in CrashLab.ts), agent state `crashlab`, Codex T6-N02, place `crashlab`
  (only after the background survey: never forced at boot), god items World ▸ Crash Lab (go / fire / next / speed /
  target / payload / dummies / slow-mo / look / lab here)).
  - Site = ABSOLUTE frame {ax, az, yaw, L, a, b}: rail top = a + b·s (straight grade fitted ≥ ground + 0.7: W06 flatten is
    circular + capped at 96 mods, so the plinth IS the design). `Survey` (ctx.tasks, 100 candidates NE 2–5 km, avoids
    the city and the Colossus quarry). Lab frame for meshes: X = LEFT of the rail, Y = world height, Z = rail metres;
    the group is top-level (core shifts it), colliders parentless. `LabSite.forward` returns a SHARED vector.
  - Built when the camera is < 2 km from the strip (sync, one hitch), dropped > 2.6 km when idle. One merged vc mesh
    (plinth, rails, sleepers, gates, booths, hall frame, stand) + glow mesh + 48 instanced checker panels (ONE D01
    handle, 48 parts, collider per panel) + 60 instanced crowd + D06 skylights / blast glass.
  - Payload = ALWAYS the PlayerVehicle (`lab payload <id>` = become fleet.<id>). T6 hook in PlayerVehicle:
    `lock` / `lockTo()` / `lockLift` (fixedUpdate sets translation / rotation / linvel each step, Q / E land in
    `lock.cycle`). The lab writes lock.p for the sled position at the END of its step (the vehicle applies it at the
    start of the next one, physics integrates) → no lag. Head-on payload = a fleet body written directly at `sPrev`.
  - Contact is analytic (payload front vs face in rail metres, one step ahead) → target `hit()` verdict (block energy
    rule / glass / tower topple) sets the kept velocity; non-breaking fixed targets are left to Rapier (CCD on at
    release) so V05 crumples for real. Mach: absurd's generic boom fires by itself (V = 1235/3.6 + 0.02), the lab adds
    `shatterSphere` at the hall 160 m out and `tearAround` at the back wall.
  - Gate hold = `holdTimeScale('crashlab')` curve in real time (3 % for 2 s, linger 0.3), Grade.ts quad (multiplier
    blend like F08) + DOM (`keep`), booth cams written after the rig (`setCam('none')` restores fov + rig snap).
  - Controls without new keys: Shift / BOOST / phone FIRE hold = fire, Space = abort, Q / E = target / speed (through
    the lock), hold S = leave, R = carReset → re-board (only within ~600 m of the rail), Shift on the card = NEXT 2×.
  - Far boarding (`lab go` from > 800 m) = `ctx.game.teleportCar` (fade + Z09 prepare); its `carReset` boards with
    `arriving` set (else the reset path would see a far car and drop the test). Auto-reset (6 s after the payload
    blows up) during the aftermath only re-parks a fresh payload on the sled (`repark`): wreckage + card stay.
    The player chassis ALWAYS has CCD (W06): never `enableCcd(false)` it.
  - T6-N02-b polish: `Survey` pass 2 = ranked candidates, best first, ONE `townsInRect` (S05, non-cached: builds R01
    junctions on a cold area) per slice until a strip keeps ≥ 45 m off every town footprint (max(400, len·0.6) + 60);
    all touch a town → the least crowded; a throwing lattice = no towns known (the lab stands). `site.townsDodged` in
    `lab status`. Sled transit profile (Sled.launch / step, integrated, `timeToStop()` = a dry run for the head-on
    sync): slower tests cruise at `sled.transitKmh` 800, the water brakes (`decel` 100 m/s², spray every 0.2 s + hiss)
    take them to V for the last max(30 m, `finalS`·V): 120 km/h = ~11 s from FIRE (was 40). `lockLift` = rideOffset
    only (settled; the lock branch pins the wheel lengths at static sag) → tyres on the deck. Overhead cam = under the
    gantry booth (it sat inside the roof purlin), aftermath cam = behind the stand (`cam.after` 36.5 m right, yF + 5.9:
    the cheering heads in the foreground). Gate lead 0.05 s (the ease-in eats ~0.04 game s), maxDist 18, card 2 s.
    Deep link at boot (title / menu): `wantBoard` waits for 'driving' then boards through the teleport (the slice-1
    smoke showed the far direct reset losing the car to the city).
  - Shared dummies: `fleet/special/Dummies.ts` `DummySeats` (lazy C01 characters, model-space seats, `ride(matrix,
    scale, pitch)`, `leave(i)`, `hide()`), `playerSeat()` (fleet profile rows between A-pillar and rear glass, else the
    collider box; sunk so the head top (1.44 m over the feet) stays under the roof), `seatDummies(ctx, seats, n)`,
    `playerScale()`. The V02 bus hook and the lab both use it.
  - The T6-N02-b smoke (`?colossus=lab speed 120;lab go;lab fire`, idle 60 s, SwiftShader, boot 58 s): no errors, the
    deep link boarded through the teleport and the 3-2-1 was running ON the sled (car at rail height y 33) = boarding
    + countdown confirmed. But the frame was letterboxed sky: an F03 director shot (most likely the teleport's
    arrival-boom take) owned the camera → the lab now `director.suspend('crashlab')` from boarding to the end of the
    hold and `cancel()`s a running shot when the payload locks on. The hit itself is still unseen.
  - Still unseen in motion: mach / headon / tower / `lab here`. Read-through only.
- **T6-N09 Gigafactory** (landed v982 + workers) `src/features/gigafactory/` (feature `gigafactory`, slot postVehicle
  order 8, `ctx.gigafactory` / `ctx.features.gigafactory` = GigaSystem (IGigafactory in types.ts), events
  `gigafactory.build|haywire|weld|silo`, config `CONFIG.features.gigafactory`, command `giga …` (aliases gigafactory /
  factory), agent state, Codex T6-N09, places `gigafactory.city|<id>`, spawnables `gigafactory.plant` (town size) /
  `gigafactory.frankencar`, playable `gigafactory.frankencar` (Become ▸ Cars), god items World ▸ Gigafactory + Chaos,
  phone context button `giga.build`, F via the carInteract chain).
  - `layout.ts` (pure): site frame u = line (entry plate west at −u), v across (+v south). City 640×260: hall
    u −240..200, line A v −7 (hanging bodies), line B v +7 (customer lane = the ride), 20 stations × 20 m (kinds
    list), 48 arms (4 per arm station, ±3.5 u stagger, ±6 v from their line), 3 paint booths (stations 10–12), control
    room (station 6, y 10.5), lift at lineU1+6, deck (roof track) from lineU1+10, exit plateau SE + ramp down −u along
    v 40..51, silo (u deck.cu+6, v 92, r 12, h 60, 20 levels × 4), press shop NW (4 presses), yard trucks N. Town
    300×130 (spec said 260×120): 10 stations, 12 arms, 2 presses, no silo / yard.
  - `Plant.ts`: root group in the site frame (statics vc + wall glass + glow merged, 6 arm InstancedMeshes, hangers,
    roof/control panes (InstancedMesh, glass), parts InstancedMesh (SLOT: booths 0–14, presses 15–34, lifts 35–36,
    ride shuttle 37), silo group (frame + glass, pivoted for the lean)). Colliders: one static entry (pad, walls with
    gaps, pedestals, press shop, deck + banks + ramp, plinth, trucks) + Breakables' own entry (booths, presses, silo;
    removed + re-added when one breaks).
  - `Line.ts`: bodies = plain fleet batch slots (3 defs sedan / hatch / coupe2), LOCAL poses written every frame when
    within animR; look by station (hide mask for doors, F_NOWHEELS before wheels, booth colour). Roll-off → runner
    (lift, lap, ramp, silo door; far away = straight to a shelf) → silo shelf (80, rotating). Silo cars: st 0 shelf,
    1 sliding inside, 2 poured (ballistic visual), 3 resting, 4 taken by a live fleet car. Tumblers are LOCAL →
    `originShift` handled.
  - `Robots.ts`: IK = yaw + analytic 2-link + wrist pitched BETA down; modes work (weld cycles on line-A bodies;
    line-B arms swarm the ride car) / haywire: scan (player car, fleet cars, rip a body off its hook → live fleet car,
    else snatch a worker) → reach → grab (player: `PlayerVehicle.lockTo`, fleet: editorHold + editorPose) → hold →
    weld (a holding neighbour within ~12 m → `GigaSystem.fuse`) / windup+fling / spray / drop. Arms are D01 300 hp.
  - `Ride.ts`: lockTo pinned ride on line B, speed profile (slow at swap / paint), camera = rig override (orbit),
    blockInput + setCinematic, stations (tearPanel, booth paint + curtain particles, repairTyres, SWAP via
    `control.becomeNow('fleet.<id>')` / vehicle.spawn(order build) / Frankencar), lift, roll onto the deck. Window
    keydown / pointerdown = skip (fast-forward ×7) after 3 s.
  - `Franken.ts`: Frankencar = a hidden fleet def `franken<N>_<rand>` built from a recipe (base + weld poses): L0 =
    base L0 + other bodies' L0 baked in their own paint (part bits → misc, quirks collapsed) + baked wheel units;
    L1 = all L1s. Flat nose-to-tail welds lend real axles (≤ 6). Colliders = per-body AABBs. Recipes saved in
    `ctx.save.feature('gigafactory')` {recent, count} (NOT a CarBuild field: decision, keeps CarBuild untouched).
  - `Breakables.ts`: booths (D01, coloured fireball = F01 blast + tinted glow particles + fuelFire + debris, they
    chain), presses (stroke 6 s / haywire 2.4 s stamping fleet `crush()` / player crushRoof; destroyed = topple about
    the south foot), control room (glass, destroyed = HAYWIRE), panes (lift on any damage.hit near the hall, flight in
    the site frame, glassShards on landing, cap paneFly), silo (hits slide cars inside; D01 death or my ram check
    ≥ siloRamKmh closing speed → lean about the base edge, glass bursts, pour: ≤ siloLive real fleet cars + tumblers,
    lands with crush damage along the fall line + a lying collider).
  - `Workers.ts`: C01 characters (hi-vis + helmet) on walkways v ±(halfW − 9); car hit / blast → C03 ragdoll (owner
    'char', onReturn puts them back), HAYWIRE = flee to the hall ends.
  - Garage hook (mine): `Garage.openFactoryOrder(cb)` ("Factory order" mode: Drive = cb({build, defId?, color?}),
    Back = cb(null)). GigaSystem.openOrder spawns your previous car back on the plate and starts the build.
  - Smoke (the one run): booted clean, no page errors, but the screenshot caught the teleport warp. NEVER SEEN.
- **T6-N03 Colossus BW-1** (landed v781 + slice 2) `src/features/colossus/` (feature `colossus`, slot postCamera order 6,
  mode `colossus` by PlayerModes augmentation, `ctx.colossus` / `ctx.features.colossus` = IColossus (types.ts), events
  `colossus.bite|crush|runaway|collapse`, config `CONFIG.features.colossus`, command `colossus …` (agent.ts), deep link
  `?colossus=<commands>`, agent state `colossus`, Codex T6-N03, playable `colossus` (Machines), spawnables
  `colossus.wheel` (Props) + `colossus.machine`, place `colossus.parked` (ABSOLUTE 1900, −950 = CONFIG parked; the
  machine spawns there when the focus is within 1.5 km and none exists), god item World ▸ Destruction).
  - ONE machine (singleton). `geo.ts`: procedural flat vc boxes (`Geo` builder: box / beam / truss / rings, rust
    streaks, LOD0/1/2 per group base · upper · boom · wheel; LOD0 keeps vertex ranges per collapse piece →
    `rangeView` = geometry sharing the attributes with its own drawRange, no copies). Built in 12 ctx.tasks slices
    after boot (`ensureBuilt()` flushes). Draws: 4 groups + lights (night) + beacon (blink) + belt pool + spoil +
    cables line.
  - `Machine.ts`: one kinematic body, 11 colliders (upper ones re-posed per step WrtParent), collision bit
    `G_COLOSSUS = 1 << 12` (the wheel collider ignores DEBRIS: bites spawn debris inside it). Ground fit = plane through
    the 3 crawler groups (3 samples each, my own trench segments bridged at their bench level). Bites: 20 rim points,
    2 per step, token bucket 10/s: soil under the ground → belt; fleet car → `Conveyor.grab` (kinematic rider round the
    rim then along the belt, dynamic off the end; > 4 = crushed slab); traffic → `traffic.crush` + slab; D01 query →
    impact 48 r 3.5 `noDedupe` (dedupe is position-only!). Crawlers: OBB shape query 1 group / 2 steps (fleet crush +
    sideways shove, traffic crush, props), D01 impact at the leading end; boom / cw / discharge sweep D01 every 0.25 s.
    Trench = W06 `terrain.addModifier({ kind: 'trench' … })` (already exists, no T3 ask needed) every 14 m outside the
    flat zones, else `craters.mark(dirt)`. D01: TWO handles (base parts: 3 crawlers, frame, discharge · upper parts:
    superstructure, mast, cablesL/R, boom, wheel, cab, cwBoom; offsets at the default luff). Cables / boom / wheel part
    dead → runaway; 2 crawlers / mast / cwBoom / a handle dead → collapse.
  - `Collapse.ts`: sag (sagRoll) → hinge about the outer crawler edge (`Machine.hingeM/hingeOn` premultiplied on the
    root for body + drawing) → at 20° 9 dynamic pieces (group G.DEBRIS, filter ALL & ~DEBRIS: they overlap at release),
    v = ω × r, tracked `bury: true`; landings by vy jump → D01 crush + dust + first big one F02 shockwave 'huge' +
    bigMoment; slow-mo hold 'colossus' 0.35 for 3 real s; handles killed silently. R = `restoreWhole`.
  - `Conveyor.ts`: InstancedPool (ic.flat, colours) belt pieces on a 5-point path (base frame, from slew/luff),
    falling arcs (landing height predicted at launch), spoil piles = own instanced cone mesh (noOriginShift, LOCAL data
    shifted) + a fixed cone collider rebuilt per +1.2 m. Spill = D01 `debris.burst` along the belt.
  - `Cam.ts`: chase (300 m orbit; boom slews to the camera heading) / cab / wheel / belt ride; C = every change of the
    core rig mode advances our view. `sound.ts`: belt roar loop, steel groans, start-up horn (two blasts after ≥ 3 s
    still); V04 MachineSound for drone + clatter.
  - NEVER SEEN ON SCREEN: the one smoke run booted clean (no page / overlay errors) but its deep link sat behind the
    teleport's stream gate on SwiftShader. First live look: `teleport city.downtown; colossus here; colossus eat
    tallest; colossus cam wheel; wait 20`, `colossus parked; colossus drive 3 gear; colossus drop; wait 12`, X in it.
    Watch: geometry orientation (buckets' lips face +a = upward at the front), the belt path height over the boom
    (`beltPath`), the unfold, LOD swap distances, pieces exploding apart at release, the parked spot's terrain.
- **Y08 helicopter magnet** (landed v753) `src/features/magnet/` (feature `magnet`, slot postVehicle order 1 = after
  P05's heli, config `CONFIG.features.magnet`, events `magnet.grab|impact`, command `magnet …`, agent state `magnet`,
  Codex Y08, god items World/Chaos ▸ Helicopters, playable `magnet.chopper` = wrapper of `heli.atlas` that sets
  `fitted`, X01 tool weapon `magnet` (hosts heli; FIRE edge = toggle, ALT held 1.5 s = super, read via
  `Weapons.fireHeld/altHeld` like the gravity gun)).
  - P05 exposes no hook API: `Magnet.heliSys` duck-casts `ctx.features.heli` to HeliSystem → `playerHeli` (body,
    model.bottomY, place(), spec.mass, visual.root). TODO(Y08) marked. NO fallback drone (P05 exists).
  - `Magnet.ts`: disc = dynamic cylinder 1.2 t (DEBRIS, not vs PLAYER, CCD, +4 solver iters) on ONE rope joint from
    the heli belly (0, bottomY − 0.1, 0) to the shackle; winch = `cranes/Ball.ts setRopeLength`. Query Ball(6|25)
    every 0.1 s (metal tag, dynamic, not props parked cars / player / intact planes; fleet frozen → unfreeze);
    distance = `collider.projectPoint(centre)` − cylinder support; lock = fixed joint at the CURRENT relative pose
    (contacts off), fleet `pinned` (old value restored) + cruise → ai none, damping raised. Weight: the magnet
    levitates disc + load by (1 − feel/total) × taut (feel = min(0.15 × total, 0.35 × heli mass)) so even the
    Skyline lifts 40 t; over capacity = pulled, never locked, reaction on the disc capped 0.55 × heli weight (strain).
    Swing hits = per-step Δv > 8 → D01 impact. Mode change away from heli = unfitted; heli change / crash / reset =
    detach with the load WATCHED (it falls).
  - `DropWatch.ts`: CCD 20 s, first Δv > 45 % above 25 m/s = D01 impact (speed × √t), fleet explode > 35 m/s,
    crater > 45 m/s (D01 'impact' makes none), drop height = above groundHeightAt under the LOAD (the heli's AGL ray
    hits the hung load). > 150 m: one `bigMoment` with predictedAt + a subject Object3D riding the body, slow-mo hold
    'magnet' 0.4 for 0.8 real s at impact.
  - Keys: spec's `,` `.` are taken ('all': time loops / rewind) → winch = V / T, pad SPECIAL2 / SPECIAL3 (SPECIAL1 is
    heli.special). Phone: 🧲 chip (hold action), WINCH ▼ in r6 over heli.special (priority 2: NEWS CAM / ramp
    button hidden on phones while the magnet hangs), WINCH ▲ in context (priority 5).
  - Not done: 5-link chain look (one cable + 4 slings, 11 instances / 1 draw), scenario y08.mjs (user rule: no
    tests). Nothing was seen on screen: tuning numbers are by maths.
- **Y06 wrecking-ball cranes** (landed v733 / v736 / slice C) `src/features/cranes/` (feature `cranes`, slot postCamera
  order 5, `ctx.cranes` = ICranes {addSite, removeSite, sites}, mode `crane` by PlayerModes augmentation, events
  `cranes.hit|cut`, config `CONFIG.features.cranes`, command `crane …` (`cranes go|tower|…` = B01 lakecity's harbour command forwarding here, T1 HEALTH-712), agent state
  `cranes`, Codex Y06, god item World ▸ Destruction ▸ Wrecking ball, Places category 'site').
  - `CraneSystem.ts` owns cranes, free (cut) balls (≤ freeMax), site loads + released-load landing watch (vy jump
    after < −dropKill → D01 crush, fleet car `explode()`), sim budget (pickSim every 0.5 s: operated + maxSim nearest
    within simRadius; others `setSim(false)` = ball / hook bodies disabled), restore (D01 onRestore), origin shifts.
  - `Ball.ts`: 6 t sphere on ONE rope joint to a kinematic sheave body at the tip (deviation: no physical links, a
    6 t ball on 40 kg links blows the solver; links + hook are drawn along the cable). Cable length changes the rope's
    LinX limit in place (`setRopeLength`: raw `jointSetLimits(handle, 0, 0, len)`, fallback rebuild). Pump = 18 kN ⟂
    cable toward the aim, sign of the swing (winds up BACKWARDS at rest: the wall is usually right ahead). Hits = a
    step's velocity loss (Wrecker pattern) → D01 impact min(pre, dv × 1.6) × √t, punch-through 55 %.
  - `CrawlerCrane.ts`: kinematic base / house / sheave (3 bodies) + the ball; boom collider on the house body
    (setTranslation/RotationWrtParent); collision bit `G_CRANE = 1 << 11` (the ball / hook filter it out). DRIVE =
    boom at 30° + hold S 1 s (own kinematic drive, raycast blocking vs WORLD non-ground, crush ahead 5×/s), leaves
    after 1.5 s idle. D01 hp 1,500 → boom falls (luff dynamics) → crush along it. `aimAt` puts the tip over the facade
    (ball 1 m off it: hits at the bottom of the arc). After a cut a new ball hangs after 6 s (or V).
  - `TowerCrane.ts`: mast = D03 `column` (12 segs, crown r 2.5 = the slewing top; instance writes minus the shifted
    root; `crownM` cached + shifted by me), parentless mast colliders, kinematic trolley + 1.2 t hook on a rope
    (0–58 m), slings rope(3) hook → load; V = release, else hook a load / fleet car within 4 m; fleet cars set
    `pinned` while hooked. Falling crown → D01 crush along the jib every 0.12 s, landing → harder crush.
    `crane lift` teleports the load under the hook and hoists at 3× speed.
  - `Site.ts`: root group (shifted by core), fence (merged, per site), skeleton = ONE D03 `register` (30 columns + 5
    frames; frame support = corners 0.2 + mids 0.02 → 2 ground corners out = 0.44 < 0.45 → folds; upper columns =
    0.4 column below + 0.6 frame below), cabins = D01 'building' boxes (deviation: not D02 sections), 6 pipes + 4
    I-beams = sleeping bodies (instances written relative to the root while awake + 3 frames), 2 loads, 2 cranes.
  - `lot.ts pickCraneLot(data)` (pure, cached per data): lot ≥ 22 × 28, ≤ 70 m tall, not S04's, with the tallest
    neighbour within 75 m (score + seeded jitter). D02 `cityset.ts` skips it. The site's +Z faces the target.
    Lot collider: disabled after the claim and re-checked every 2 s (it streams).
  - Smoke (the one run, `--params "fleet=crane go;crane aim tallest;crane swing 8"`, 30 s): boots, no page errors,
    no cranes errors; the boot command never fired on SwiftShader (as with every `?fleet=` run). NOTHING OF Y06 WAS
    SEEN ON SCREEN.
- **ASK-T2 driveTo (T2-N18 war table)**: `FleetVehicleHandle.driveTo?(x, z, speed)` (LOCAL goal) / `stop?()` /
  `goalDistance?()` (types.ts) → FleetVehicle `goalX/goalZ` (NaN = none): the cruise AI re-aims `heading` at the goal
  every fixed step (not within max(2 m, 0.6 half-length): no circling), slows to speed × max(0.3, cos err) (≥ 6 m/s),
  stuck (speed > 2, vF < 0.8 for 1.6 s) → backs up 1.3 s with mirrored steering. No arrival braking (callers park).
  A sleeping body with a goal wakes itself. `setAi` clears the goal + `chase`; goals shift on originShift
  (FleetSystem). `chase` flag: FleetSystem.chaseStep (every 6th frame) moves the goal onto `control.handoff`.
  Commands `fleet goto <place|me|X Z> [speed V]` · `fleet chase [speed V]` · `fleet stop`. T2's Orders.ts still has
  its duck-typed TODO(T2-N18): T2 swaps it (told via ask).
- **ASK-T2 rewind (T2-N05)**: `PlayerVehicle.rewindable` (IRewindable, 32 floats, layout = `RW_*` consts at the top
  of PlayerVehicle.ts) exposed by the playables `car` (T6 hook in game/control/carPlayable.ts), `fleet.*`,
  `trucks.*`, `absurd.*` (fleetPlayable). Body = `DentLog.ts`: every dent / crumple goes through it (Damage →
  `host.dentBody`, crumpleAt, crushRoof, onDamageHit, `wreck zone`) → a ring of 512 ops; `rollTo(ra, s)` =
  `CarVisual.resetDeform()` + replay = exact floats (scrubbing: body + glass only; release: everything). New
  optional `CarVisual.resetDeform / reattachPart` (CarVisualImpl, GenVisual), `Debris.take(obj)` (un-detach),
  `Tyres.setFlat`, `Panels.rewindPack/rewindSet`, `Damage.rewindWrite/Read / bumperBits / setGlassLevel`, silent
  `hangBumper(end, true)`, `wheelClone[]`. Blown up after the cursor → rewindRead THROWS (sentinel) so T2's fallback
  rebuilds the car (vehicle.reset), the next read re-applies the sample (parts gone at the cursor detach silently,
  no debris). D04 `ICraters.remove(id)` (free at once; a W06 terrain bowl stays: no per-modifier removal in W06).
- **V07 absurd vehicles** (landed v676 / v684 / v690) `src/features/absurd/` (feature `absurd`, slot fx, config
  `CONFIG.features.absurd`, events `absurd.sonicBoom` / `absurd.toy`, command `absurd …`, agent state `absurd`).
  - Cars = V01 defs with `hidden: true` (defs.ts: `cometsled`, `ferrothrust`, `brambleswing`, `lumoplow`, `couchrocket`;
    custom `build` = recipe L0/L1 of a private base def + `addRaw` + extras), registered in AbsurdSystem.init (absurd <
    fleet alphabetically: ctx.fleet doesn't exist in create). Playables `absurd.<kind>` (group Other) = `fleetPlayable(ctx,
    defId, id)` (NEW optional id param in fleet/playable.ts) with a snap-to-road enter wrapper; spawnables `absurd.<kind>`.
  - Special hooks (`specials/*.ts`, wrapped so `AbsurdSystem.live` = the driven toy's hook): sled (rocket impulse + coast
    compensation, aero lift, fin yaw damper, chute drag / tear), jetcar (spool lag, afterburner, brakes hold it at a
    standstill, `push.ts conePush` = wind cone on every dynamic body + traffic wake, ragdollHit / throwAt, D01 impact +
    afterburner fire), balltruck (→ `Wrecker.ts`: 6 capsule links no-collide + spherical joints + safety rope; phones
    rope only; hits = per-step velocity loss → D01 impact + punch-through 55 %; a cut ball outlives the hook, 30 s),
    plow (two convexHull blade colliders on the PLAYER chassis, PLAYER vs PROP|PARKED|NPC|DEBRIS|PLANE, lift via
    setTranslationWrtParent, D01 crush round robin 3 of 9 points / 0.15 s, `wakeNear`), sofa (2 seated C01 chars,
    `FlyingTv` body, GenVisual.setExtraHide(1 << PART.hood) hides the batch TV).
  - Generic sonic boom in AbsurdSystem.fixedUpdate for ANY car (machKmh 1235, rearm 1150): glass.shatterSphere 250,
    D01 shake, slow-mo hold 'absurd.boom', vapour cone (AbsurdFx), mist / dust rings, people knocked, bigMoment.
  - `AbsurdFx.ts` = ONE top-level group posed by the hooks each frame (flame cones with shock diamonds, vapour cone,
    chute); hidden when no hook posed it (frame() runs in the fx slot after fleet's update).
  - `HamsterBall.ts` = its own Playable, mode 'ball' (PlayerModes augmented), own chase camera written in the fx slot,
    touch-only HOP (r2) / SPRINT (r3) buttons (core has no generic UP touch button), X = pop (ragdoll + new ball 3 s).
  - Meter chip `absurd.meter` (modes car + ball): hooks call `host.meterDue()` (~6 Hz) before building the text.
  - **V07-b** (polish): `FreeBalls.ts` = riderless Orbit Balls (spawnable `absurd.ball`, `absurd balls [n|pop|clear]`,
    god item Hamster-ball avalanche): ≤ 8, TWO InstancedMeshes (shell ShaderMaterial with a USE_INSTANCING vertex
    path + hoops `instanced: 'color'`), both `noOriginShift` (matrices written from interpolators); each ball = D01
    'misc'/'soft' destructible (hp 70, pushBody, bound collider, resist impact 0.12) → onDestroyed sets `popDue`
    (popped in fixedUpdate, never inside D01's apply), pop = glass ring + `damage.schedule` explosion 0.08 s later
    (chains). `hoopGeometry` / `SHELL_FS` exported from HamsterBall.ts. Tuning BY MATHS, not playtested (user rule):
    sled 60 kN vs drag solved for 1,450 km/h → Mach 1 ≈ 6.8 s (defs `SLED_THRUST` must match `ABSURD.sled.thrust`),
    lift from 1,100; jet cone 11° × 48 m, wind/share/lift/heavy/people in `ABSURD.jet`, V = SLAM (one share-1 push,
    slamDv 9, when spool > 0.85); chain: link 700 kg, `setAdditionalSolverIterations(4)`, link damping 0.15, ball
    speed relative to the truck capped 34 m/s while hung, `chainBroken` (link beyond snapK × reach or NaN) → re-attach;
    Wrecker `linkMesh.noOriginShift` (was double-shifted after an origin shift). Sofa: `wave()` per passenger, mood
    0 hello (animator aimArm R 2.4 s every 6 s) / 1 both arms up swaying (animator; `sitPanic` when no live row) /
    2 `sitPanic` (airborne, turbo, > 70 km/h).
  - Follow-ups: a real playtest of the numbers above (all live in ?debug `CONFIG.features.absurd`).

- **V06 motorbikes & quads** (landed v656) `src/features/bikes/` → `ctx.features.bikes` (IBikes in `types.ts`, mode
  `bike`, events `bikes.engine|eject|flip`, config `CONFIG.features.bikes`). Each bike = a V01 fleet vehicle (class
  'bike', custom `build` from `BikeBuilder.ts` in the VehGeoBuilder layout, `hidden: true`, hp 60, explodes r 6) made
  `pinned` + ai 'none' while ridden. NEW FleetVehicle hooks (fleet is ours): `driveHook(dt)` replaces the AI's
  per-wheel forces right before `updateVehicle` (and wakes the body), `visualRoll` = drawn lean about the model's
  forward axis through the ground (setPose only; `fv.quaternion` stays the physics one). Two-wheelers: each axle =
  two half tyres back to back (halfTrack = tyre width / 4, width / 2) → drawn as ONE tyre, 4 rays (deviation from the
  spec's 0.18 m track, the PD holds roll anyway); comH 0.1 so a parked bike stands without help.
  - `BikeRig.ts` (driveHook): drive / brakes = traction-capped impulses at the COM along the ground (no engine force),
    steering angle limited by speed (wb × latAcc / v²), upright roll PD on the ground, wheelie / stoppie pitch PDs with
    gravity feed-forward (loop-out 60°, over the bars −52°), air control (pitch 360°/s, roll 180°/s, auto-level to the
    flight path), flip counting (≥ 300°), landing check, impact Δv (horizontal, one step ≥ 9 m/s) → `host.eject`,
    riderless (upright 1.5 s, then a tip-over torque, sparks, boom on Δv ≥ 14), quad = no PD, rolled 0.4 s = eject.
  - `BikeSystem.ts`: playables `bikes.<kind>` (group Cars), enter/take/park/exit (exit steps off to the left),
    eject → C03 `ragdolls.launch` (look = `Rider.look`, from = rider matrix, clip sitPilot), holdTimeScale 'bikes'
    0.35 for 1 real s, camera on the pelvis, settled 0.8 s + 2 s → `backOn()` (teleport the same bike to findRespawn,
    or a fresh one if dead / > 250 m), F = bail > 15 km/h / foot when slow, NPC knock via `npcs.ragdollHit` at 20 Hz,
    CCD on the ridden body, footpeg sparks > 44° lean, chip HUD (speed / AIR / FLIP ×n / WHEELIE / THROWN m).
  - `Rider.ts` (C01 char, heroic look + jacket + EXT.helmet, sitPilot leaned forward per spec.lean), `BikeCam.ts`
    (chase, roll 30 % of lean, look orbit, ragdoll orbit), `sound.ts` (WebAudio voice until F11), `agent.ts` (`bike …`),
    Agent.ts hook `T6 hook (V06)`: `turbo S` sets the generic `boost`. Endpoint `V06.md`, Codex V06, god items.
- **Z08 leakWatch labels** (ask from T1): `fleet.<cls>` (FleetSystem spawn → released in `FleetVehicle.despawn`),
  `trucks.<kind>` (TrailerRig, released in its dispose) + `trucks.ai` (AiRig, released in letGo / dead / dispose),
  `showrooms.site`, `vehicle.debris.<kind>` (Object3D: detached = released; capped 'part' objects sit in
  `retired` until the next clear = a plateau, not a leak). D01 debris / fleet flying parts / collapse topplers are
  pooled instances: not tracked on purpose (a pool would read as permanent survivors). Check: `mem alive`.
- **G06 editor handles for fleet** (ask from T2): `fleet/index.ts spawnAt()` returns a wrapper handle (scaled, rotated,
  setFrozen / setPose / setScale, `bounds()` — no `object`: fleet is instanced). FleetVehicle `editorHold` (held =
  FIXED + `setEnabled(false)`, `unfreeze()` refuses while held), `editorPose` (contact point + `FleetVehicle.lift(s)`
  along the body's up), `editorRescale` (tears down body / controller / D01 handle and rebuilds at the new size, slot
  kept; `scale` is now mutable), `editorBounds`. `FleetSpawnOpts.rotation/editor/frozen`; `v.editor` skips budget
  freeze, cap eviction and despawnFar. Per-axis scale → geometric mean (uniform only).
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
  - Origin shift is O(near) (ask T1 · Z02-b, was the top shift listener at 0.9–2.7 ms): `shiftGen` bump +
    `Destructible.syncCenter()` (lazy `spec.center`, synced in query / raycast / byCollider / before every callback /
    setPose) + eager sync of the hash cells within `DAMAGE.shiftSyncRadius` (768 m) of the new offset. Unregister is
    O(1) (`listIdx` swap-remove). D01 internals must use `ax/az` / `localCenter()`, never `spec.center`.

- **Engine stall** (ask from T4 / E03 lightning) `src/vehicle/Stall.ts` (`EngineStall`) + `PlayerVehicle.stall(s)`
  (`IPlayerVehicle.stall?`): dead engine (drive 0, turbo cut, coast × `CONFIG.vehicle.stall.coastMul`), rpm spin-down /
  crank chug, lamp level → `CarVisual.setLampLevel?` + Headlights `level` + `VehicleState.stalled / lampLevel`, jolt on
  a fresh stall, blue arcs + exhaust cough via the duck-typed fx kit. Event `'vehicle.stall' {phase dead|crank|run}`.
  Hooks: `src/audio/Audio.ts` + `EngineSound.stall()` (T8: engine dies, starter on crank), `src/ui/hud/Hud.ts` (T1:
  speedo opacity flicker). Command `stall [s|off|status]`, god item Chaos ▸ Lightning ▸ Stall my engine, Codex
  `vehicle.stall`, endpoint `public/endpoint/features/V05-stall.md`.

- **Burst tyres** (ask T8 → F01 "pops its tyres and windows"; first slice of V05) `src/vehicle/Tyres.ts` (`Tyres`: per-wheel
  `radius` ×0.8 / `grip` ×0.4 / `flat` / `mask`, burst fx = pale puff + black shreds through the duck-typed fx kit `main`
  pool + sparks, WebAudio bang + hiss on the sfx bus, event `vehicle.tyre`) + PlayerVehicle: `burstTyre(i, cause, delay)`,
  `repairTyres()` (IPlayerVehicle optional), `stepFlats` (rim drag at the contact point = pull, one thump per wheel turn,
  rim scrape → `Damage.addScrape` → scrape events = fx sparks + audio), pivot squash in `update`, `VehicleState.flatTyres`
  bitmask. `blastWave` (T8's F01 hook) now bursts the 1–2 tyres facing the blast: PlayerVehicle records huge/nuke `blast`
  events (ABSOLUTE, ring of 4) and picks the one whose wave is due (|age − d/343| min). Config `CONFIG.vehicle.tyreBurst`.
  Command `wreck tyre fl|fr|rl|rr|front|rear|left|right|all|random [n]` / `wreck fix` / `wreck stats` (alias `tyre`),
  god item Chaos ▸ Vehicles ▸ Blow two of my tyres, Codex `vehicle.tyres`, endpoint `V05-tyres.md`.
- **V05 Damage 2.0** (zones, panels, wheels, engine, fuel, split, crush). Config `CONFIG.vehicle.damage2` + `CONFIG.vehicle.fuel`.
  - `Damage.ts`: 9 zones (front rear left right roof fl fr rl rr, `ZONE_NAMES` / `Z_*`), contact dp = Δv(force·dt/m) × 4 ×
    √t per step ≥ minDv, grouped into hit EPISODES per partner (0.3 s: crumple / split / wheel-off use the episode dp and
    closing speed); `classify` (face by contact point + normal), `cornerWheel`, `applyDp` (bumpers 40/70, panels via
    host.zonePanels, wheels 120 dp & > 18 m/s) → event `vehicle.zone {zone, dp, total, position, what}`; crumple ≥ 150 dp
    (≥ 8 m/s); split ≥ 230 thin (≤ 2 contacts within 0.8 m) / 380 any; `breakGlass`; roof dp from `crash()`.
  - `Panels.ts`: hinged doors / hood / trunk (hero meshes + GenVisual proxies; hinge from the part's local bounds):
    pendulum in the felt field (gravity − chassis accel, car space), wind (doors close, hood lifts), turbulence, ajar
    rest, bounce + clunk, wind rip > 33 m/s. PlayerVehicle remembers pristine poses BEFORE a panel moves.
  - PlayerVehicle: `wheelOff` (clone → vehicle Debris, raycast wheel radius 0.05 / no spring / no grip; `stepCorners`
    rays at the bare corner → sparks + drag), D01 registration (kind vehicle, hp ∞, noTarget, NO pushBody: X01 already
    pushes the car; `onDamageHit`: bullets burst tyres ≤ 0.5 m, fire/lava heat the engine, flood extinguishes, blasts
    ≥ 30 dp leak, ≥ 380 split), `selfBlast` guard around its own explosion event, D01 bridgeCarImpact sets sourceRef =
    ctx.vehicle. `wreckCommand()` = the V05 part of `wreck` (Tyres.ts routes to it first).
  - `Wreckage.ts`: engine smoke (front 150 / total 60 %) → fire (250 / total 400 / heat 60) via ONE fx attachTrail slot,
    cook-off after 6 s (explodeOrReset in car mode), power × 0.85 / misfire × 0.6; leak (rear/side ≥ 50, blast ≥ 30) 60 s:
    drips (fx kit) + FuelTrail chain, turbo flames light it at the exhausts.
  - `FuelTrail.ts` (singleton per ctx: `FuelTrail.of(ctx)`, updated by PlayerVehicle.update even without a car): ring of
    512 segments, ONE InstancedMesh (noOriginShift, LOCAL data shifted here), chains with arc length; ignition (scrape
    events ≤ 2 m, damage.hit explosion/fire/beam/lava, legacy explosion, igniteNear/igniteFar) → burn times min(T + |Δs|/12)
    both ways, new segments take the forward front (outrun it at > 12 m/s); front reaching the drawer's tank → `caught`.
    Every 4th lit segment: fx.fuelFire + D05 duck `ctx.fire.ignite` + D01 fire 10 dp r 2.2.
  - Split: `CarVisual.setSplit / splitClone` (contracts, optional): every hero car material has the clip compiled in
    (`patchSplit` in models/materials.ts: uSplitM world→car, torn plane noise, `discard`; side 0 = whole), clone =
    `models/SplitHalf.ts` (shared geometry, own materials from the same factories). PlayerVehicle.splitCar: chassis box
    rebuilt to the front half (`makeChassisCollider`), mass × 0.55 + com forward (applied after resolve in fixedUpdate),
    rear wheels hidden + gone (their corners scrape at the cut), half = vehicle Debris with an explicit Box3 (heavy, CCD),
    slow-mo hold 'vehicle.split', bigMoment kind 'split', leak. `unsplit` on reset / despawn(false).
  - Crush: `PlayerVehicle.crushRoof()` (6 roof crumples + glass), `FleetVehicle.crush()` (aState.y = 3 → FleetMaterial
    flattens above 0.3 m to 35 %, silent kill). Commands `wreck crush`, `fleet crush [N|all]`.
  - Fleet (`src/features/fleet/damage/FleetDamage.ts`, created by FleetSystem): partOpen 20 springs hinged parts as
    show-only batch instances (`sprungMask` = hidden but attached; nearestPart still hits them; FleetSystem.flyPart →
    `tear()` first = flies from the open pose), ≤ 24 vehicles / 16 simulated; `FleetVehicle.dropWheel` (+ dual tyres,
    controller wheel dead, `restoreWheels` on repair); rear-half dp ≥ 25 or blast ≥ 30 → leak chain (caught = explode);
    tanker ≥ 120 dp: leak (2.2× wide) + fleet fire, which lights its own trail 1.5 s later. Fleet crash applies now carry
    `velocity` (relative) for the wheel-off speed check. Split (one hit ≥ FLEET.splitDp 150 × hp/120, cars only): rear
    slice + trunk + bumperR + the wheels behind the cut = `FleetParts.spawnHalf` (F_FORCE instance, show-only mask,
    whHide for the front wheels, heavy round box, 2 × partLife), body `shrinkTo(zCut)` (new box via `makeBox`, D01
    bindCollider, mass × 0.55, `killWheel` for the rear raycast wheels); repair → `unshrink`.
  - `damage2.ts`: Codex vehicle.damage2 / vehicle.split / vehicle.fuse, god items (Wreck my car, Leak fuel, Set my engine
    on fire, Split my car in two), agent state `vehicle.damage`. `sfx.ts`: clunk / tear / whoomph (sfx bus).
  - VehicleState adds `hoodOpen` (0..1, hood-camera hint for T2), `wheelsOff`, `engine`, `leaking`, `split`.
    Endpoint `public/endpoint/features/V05.md`.
  - **V05-b** (landed v293 + v302):
    - Generated cars YOU drive split: `CarVisual.splitZ?` (contracts, add-only) = where a mask-based visual tears;
      `GenVisual.splitZ` = the PART.rear slice's front edge; `setSplit(_, 1)` hides the rear mask (rear slice + trunk +
      rear bumper still attached) via `splitHide`, `splitClone()` = `GenHalf` (same file): one F_FORCE show-only
      instance of the car's batch following its `root` (vehicle Debris moves it), wheels by pivot visibility, frees its
      slot when root leaves the scene (Debris cap) or on dispose. PlayerVehicle.splitCar uses `visual.splitZ ?? axles`.
    - Fleet engine smoke (`FleetDamage.engineCheck / setEngine / smokeFrame`): ≥ `FLEET.engineSmoke` (0.45) of hp or
      hood + bumperF dp ≥ `engineFront` → white puffs from the hood (fx kit `main` pool, NO emitter slot), ≥
      `engineFire` (0.75) → black puffs + flame licks (`glow` pool); cruise cars limp (× limpSmoke / limpFire), brake
      lamps blink as hazards; trailers / machines / torquePerT 0 have no engine. State lives in the VState (≤ hingeCars
      24), `drop()` keeps smoking states, `release()` restores lights + speed. Command `fleet smoke [N|all] [fire]`.
    - Container trailer buckle `src/features/trucks/Buckle.ts` (`TrailerBuckle`, `rig.buckle` for spec.kind
      'container'): geo.ts tags everything behind `BUCKLE.z` (0) with `BUCKLE.chassisBit` (PART.mid) / `boxBit`
      (PART.roof) via `boxCut` (+ `trailerBase(…, cut)`, `l1Wheels(…, part)`), dark caps at the torn ends. Trigger:
      D01 hit ≥ `TRUCKS.buckleDp` 85 (end hits count half) or a one-step jolt (horizontal, or vertical / 2.2) >
      `buckleJolt` 4.5 above `buckleSpeed` 15 m/s (`resetSense()` on placeBehind). The rear half = own dynamic body
      (def boxes clipped to z < cut + container rear half + one low-friction ball per wheel, lateral grip impulse while
      upright, half the mass) + an F_FORCE show-only batch slot written from its BodyInterpolator (TruckSystem.postStep
      → rig.postStep); front = `FleetVehicle.cutBoxes(z, keep)` (multi-box: `buildBoxes`, comZ moved forward;
      `unshrink` rebuilds the def boxes) + hidden rear bits + killed rear wheels; `ContainerCargo.splitAt` swaps its
      collider to the front half (`split` blocks free / doors). Revolute joint at the fold (hinge on the inside of the
      bend: chassis bottom for a Λ, the far side for a side V; contacts off; limits ± buckleMaxFold) + a kick at the
      fold, snaps after `buckleHold` 1 s (parting shove), torn ends drag sparks + scrape ≤ 13 s. Slow-mo hold
      'trucks.buckle' for the player's rig, bigMoment 'buckle', event `trucks.buckle {position, phase fold|tear}`.
      `FleetVehicle.onRepairCb` → `undo()` (fleet repair / D01 restore); R swaps a buckled player trailer for a fresh one
      (TruckSystem.resetRig). Command `truck buckle [side] [power P]`, god item Chaos ▸ Vehicles ▸ Buckle a container
      trailer, Codex `V05-buckle`, documented in V05.md.
  - **V05-c** (buckle polish): `FleetVehicle.fitHandle(zCut)` (from cutBoxes / shrinkTo, undone by unshrink): the D01
    handle's bounds + centre (`dZ`, re-posed in update) cover only the front part (also fleet cars split by V05).
    The buckled rear half has its OWN D01 handle (`Buckle.registerRear`: kind trailer, ½ hp, its colliders bound,
    explodes at 70 %): hits dent its slot (`FleetVehicle.dent(lp, amount, slot)`), death = char fade + a jump. The
    rear slot is no longer F_FORCE (culled / LOD'd). Mask-aware far silhouette: `FleetRenderer.visibleSpan` (partBox
    of the L0 build over the bits the hide mask leaves visible → z range + top y; 0 = L0 not built → request it and
    draw whole, -1 = nothing visible) for every far slot with a nonzero hide mask (buckled halves, split cars, a freed
    container, spilled coils = a low slab). Flatbed + log trailer geometry cut at BUCKLE.z (front deck / bolsters =
    PART.front, behind = CB, rear coils = BB; spine caps); `BUCKLE_KINDS` = container, flatbed, logs. `splitAt(zCut,
    carry)` gets the crash's lost velocity: logs leap out (`spill(…, up 4)`), coils are flung (`up 3`) and keep the
    momentum. Flatbed cargo = `cargo/Coils.ts` (CoilsCargo + CoilField: 4 × 3.5 t Rapier cylinders, ≤ 12 loose,
    40 s, drawn as slots of the hidden part def `steelcoil` (COIL_DEF) with F_PART|F_NOWHEELS|F_FORCE; the coil box is
    the cargo's collider now, not a def collider; V = CHAINS). New rig kind `flatbed` (Become, `truck flatbed`,
    convoys, spawn `trucks.ai.flatbed`). Road train: `TowLink.follows` + trailerLink `body()` = the tower's
    `buckle.rearBody ?? fv.body` → the dolly behind a buckled flatbed re-couples to its rear half in place;
    resetRig drops a train with a buckled link. `FleetVehicle.setLoad` skips killed wheels.

- **Invincible car** (ask T2 · G02-b, ☄ meteor arrival `invincibleS 2`) `src/vehicle/Shield.ts` (`Shield`: `left` game s,
  ticked at the top of PlayerVehicle.fixedUpdate even without a car; hex bubble = ONE IcosahedronGeometry(1,5) additive
  ShaderMaterial mesh, top-level, re-placed on the car every frame, warmed at boot; absorb() = ripple uniform + fx kit
  flash / glints + WebAudio ping) + PlayerVehicle `invincible(s)` (max(left, s); 0 ends), `invulnerable` / `onShielded`
  (DamageHost: Damage.onContact skips applyDamage, crash() no-op), gates in `blastWave` (ripple on the blast side),
  `crashLanding` (no dent / explode), `burstTyre` (cause ≠ 'command'). `VehicleState.invincible` = s left. Event
  `vehicle.invincible {phase on|off|absorb}`. Not reset by reset() / respawn (callers set it right after placing).
  Command `invincible [s|on|off|status]`, god toggle Chaos ▸ Vehicles ▸ Invincible car, Codex `vehicle.invincible`,
  config `CONFIG.vehicle.invincible`, endpoint `G02-b-invincible.md`.
- **V01 vehicle generator** `src/features/fleet/` → `ctx.fleet` (IFleet; `types.ts` = the FROZEN API V02–V08/R04/S04/Y08 import).
  - `gen/recipe.ts` (BodyRecipe → Profile: top contour, greenhouse, cowl/roof/rear-glass stations, door zone = slice cuts,
    bed/box floor with wheel tubs, arch clamp under low hoods), `gen/build.ts` (L0 sliced body + proud doors/hood/trunk
    over a dark cavity, pillars, bumpers, lamps, extras by name, personality quirk geometry; L1; 6 far classes; unit
    wheel), `gen/VehGeoBuilder.ts` (aVeh = paintMask, part bit, quirk mask; per-part bounds).
  - `render/FleetMaterial.ts` (ONE material + depth twin: instanceColor paint, aState char/glass/lights+256·quirks/hide
    mask (negative = show only), 4 packed dents aDentP/aDentS ±8 m), `render/FleetRenderer.ts` (DefBatch slot store per
    def = the FleetBatch API, LOCAL matrices shifted on originShift, per-frame pack: L0 <60 m×q, L1 <220 m, class
    silhouettes <1.2 km, shared wheel layer + loose wheels, ≤1 lazy build/frame, F_FORCE / F_PART / F_NOWHEELS flags).
  - `FleetVehicle.ts` (dynamic body + raycast wheels per axle side, AI parked/cruise/none, sleep, freeze = FIXED body,
    D01 destructible: dents / glass 30-60 / parts at 45 dp / char + pop + wheels + fire on death; D01 runs the blast),
    `FleetParts.ts` (flying panels = show-only instances + cuboid bodies; flying wheels = cylinder bodies + loose
    wheels), `FleetSystem.ts` (spawn w/ personality, budget manage every 15 frames, despawn, contact → D01 impact
    damage, fires, specials plumbing `fleet.special` V / `fleet.special2` G, previews, `?fleet=<cmd>` boot link),
    `GenVisual.ts` (CarVisual over one F_FORCE slot; part proxies with invisible boxes for vehicle Debris; spin.clone
    override tracks wheels thrown by PlayerVehicle.explode), `playable.ts` (Become fleet.<id>), `agent.ts` (`fleet …`).
  - PlayerVehicle `spawnDef()` + `resolveParamsDef()` (tuning.ts; final drive solved from topKmh·√s), fields
    `defId` / `playable`; hooks: ControlManager.active (car → vehicle.playable), carPlayable.enter (despawn a fleet car).
  - **Silent wrecks** (ask T2 · G03 'wreck stays'): `FleetSpawnOpts.wreck` (+ `smoulder` s, default
    `FLEET.wreckSmoulder` 40) → `FleetVehicle.makeWreck(R)`: dead, char 1, glass 2, lights 0, 4 seeded dents, panels
    hidden (hood 70 %), wheel dy lifted (flat tyres; dead = no suspension, the shell rests on its belly), D01 handle
    `kill(undefined, { silent: true })` (NEW D01 option: deadList only, no onDestroyed / event / blast / stat). No quirks,
    no `jobs.onSpawn`. `FleetSystem.smoulder()` = fx `attachTrail` embers + smoke fading over t0 (Fire.smoulder: never
    spreads fire, ≤ 3 at once). Commands `fleet spawn <id> wreck [smoulder S]`, `fleet wreck x5`, `fleet rain 15 wreck`,
    `fleet wrecks [N] [id] [ahead M]` (aftermath: 2 staggered lanes, 30 % roof / 15 % side via `teleport`, fx.scorch),
    spawnable `fleet.wreck`, god item Chaos ▸ Vehicles ▸ Aftermath, Codex `V01-wrecks`, endpoint in `V01.md`.

- **V02 · 28 cars** `src/features/fleet/defs/` (`common.ts` helpers: `ax`, `def()`, `autoDrag` = drag solved from topKmh so
  every def reaches its table speed; `cars.ts` 19 · `service.ts` 5 · `big.ts` 5). Registered FIRST in FleetSystem so they
  replace V01 starters of the same id (V01's `suv` renamed Oakridge Trail, `boxtruck` kept → 31 defs).
  - Generator additions (`gen/build.ts`): open tops (`body.open`: windshield frame, cockpit, seats, wheel; L1 too), kart
    builder (`cls 'kart'`), `box.style` 'cargo' | 'paint' | 'lockers', double-deck front band, bus doors clear of the
    front wheel (`oneDoor` extra = no middle door), ~20 extras (pushBar, policeLivery, fireLadder, monitor, cone,
    serveWindow, popTop, awning, slideTrack, mudFlaps, lightPod, roofLights, scoop, raceStripes, sideIntakes,
    schoolStripes, towBoom, monsterChassis (skips wheel wells), cargo, roofVent, stretch, rescueStripe, beacons).
    `specialPoint(def, 'nozzle' | 'hook')` = model-space points shared by geometry and specials.
  - `recipe.ts`: 'service' is one-box only when height > 2.1 (taxi / police keep glass greenhouses). farClass too.
  - Types (optional adds): `handling.rollAssist / rest / travel` (tuning.ts resolveParamsDef + FleetVehicle use them),
    `SpecialHook.update(dt)` (per frame, driven def) + `icon`, `box.style`. PlayerVehicle engine voice: kart → hatch,
    electric → coupe.
  - `special/` (FleetSpecials = `sys.jobs`, created in init): `Siren.ts` (GenVisual.setExtraLights(LIGHT.beacon), WebAudio
    voice wail / hi-lo / fire, nearest AI siren muffled, `fleet siren on` = all service vehicles + new spawns),
    `TowHook.ts` (RAPIER rope joint chassis → FleetVehicle body, snaps > 60 m/s / on explosion / > 15 m, cable mesh),
    `Dummies.ts` (20 C01 seated chars follow the visual root; bail out mid-air, crash > 15 m/s or explode → C03 launch
    queue ≤ 4/frame; spawned school bus death → burst), `IceCream.ts` (music-box Jingle, SprinkleBomb: 3 instanced pools
    + D01 candy chunks + F01 paper), `WaterCannon.ts` (X01 weapon `fleet.watercannon` hosts ['truck'], swapped into the
    'car' loadout while the fire truck is driven; droplets 256 instanced; landing march every 0.1 s → D01 flood,
    npcs.ragdollHit, ragdolls.throwAt, D05 duck-typed `ctx.fire.extinguish`, fleet `extinguishNear`, steam, mist),
    `Electric.ts` (hyper whine), `audio.ts` (sfx bus helper). Events `fleet.siren|tow|dummies|sprinkles`.
  - FleetSystem: `died(v)` FleetHost callback, `extinguishNear`, burning wrecks spread D01 'fire' on contact
    (`spreadFire`), `awaitGround` (no WORLD collider under a spawn → frozen until terrain streams in), preview
    turntable (`CONFIG.features.fleet.preview`, `fleet preview <id>`). Commands: `fleet lineup|siren|tow|spray|sprinkle|
    preview`, `spawn … behind M`. Codex: V02 + V02-siren/-cannon/-tow/-dummies/-icecream. Endpoint `V02.md`.

- **D02 destructible cities** `src/features/citydamage/` → `ctx.cityDamage` (ICityDamage in `types.ts`: registerSet /
  activate / collapse / slabs / forEachSection / stats; events `citydamage.activated|collapse|crush|down`).
  - World hook (T5 files, marked `T6 hook (D02)`): `BoxPart/RoofPart/TankPart.lot` set in `gen/buildings.ts lot()`;
    `BuildingRenderer.hiddenLots` + `setLotHidden` (in-place zero of the lot's instances, roofs/tanks re-pack; show =
    full rebuild); `World.buildingLot(id)` (LOCAL copies) + `World.setBuildingHidden`; IWorld augmented in types.ts.
  - `lots.ts` (LotRec = one D01 handle, hp ∞, one part per slab; slab layout: storefront floor then k floors per slab,
    ≤ 24 slabs, ≤ 400 chunks), `LiveBuilding.ts` (pooled SoA fracture set: perimeter bays + core per section×slab
    layer, trims = attachment chunks; merged-run colliders per layer on one fixed body; applyHit = D01 formula per chunk,
    sag cascade, facade peel, core → 4 slabs; support solve → startCollapse: crush-down through the stump, crush-up of
    the stack, cosmetic lean, dying lights, paper), `ChunkMesh.ts` (ONE InstancedMesh, fracture facade material +
    env wet patch, contiguous slot ranges, root-relative = ABSOLUTE − rootAbs), `RoofMesh.ts` (gable+tank merged
    geometry, `aWhich` selects), `DustWall.ts` (own billboard puffs, 1 draw), `CityDamage.ts` (registry, pending
    hits ABSOLUTE processed in update, ≤ 2 activations/frame, budgets, ruin = rubble + kill handle, punch-through,
    paper jobs, re-base > 4 km), `cityset.ts` (start city set; lot collider found by intersectionsWithPoint + tag id),
    `agent.ts` (`city …`, `?city=<cmd>` deep link), endpoint `public/endpoint/features/D02.md`.
  - Per-set chunk material (B27 asked for it): `BuildingSetSpec.material` → CityDamage.meshFor() makes one extra
    ChunkMesh (cap 2600) per material, patched once with D01's new `fracturize(mat, key)`; roofs stay in the main
    mesh's frame (`translationFor`), re-base per mesh (`rebaseChunks` / `rebaseRoofs`).
  - D01 changes: `onRestore(fn)` hooks receive restoreAll's options (partial restores near a point);
    `DestructibleSpec.noTarget` (city lots: X01's own 'buildings' source lists them, no duplicate lock targets).
  - Extras: punch-through (car keeps 55 % of its pre-impact speed into the hole), glass shards + `glassBreak` for
    glass bays, ground impact = D01 'crush' on the neighbours + big shake, overkill ruin queue (nukes past the live
    budget go straight to rubble, 2/frame), bullets × `bulletK` 0.3 with small-hit accumulation (`lot.acc`),
    audio hook in `src/audio/Audio.ts` (T8 file, marked): rumble on collapse, bang per crush, bigBoom on the ground.
  - D02-b: collider tiers (`CityDamage.updateTiers`, `LiveBuilding.setDetailed`, `CITY.colliders`): the 1/2/4 nearest
    live buildings (distance to the footprint, 15 m hysteresis) + any collapsing / hit in the last 10 s keep exact
    colliders; the rest one cuboid per standing layer (bbox of its intact chunks). A hit on a coarse building promotes
    it BEFORE debris spawns (applyHit marks every layer dirty). Night glow: `aParent.w` = chunk lit level (debris 0),
    fracture faces glow warm in `facadeMaterial.ts` (`INTERIOR_GLOW` uniform ← `CITY.interiorGlow`). Director:
    `bigMoment` kind 'collapse' at collapse start (predictedAt = `LiveBuilding.predictDown` dry run, subject =
    `LiveBuilding.subject`, an Object3D under the main chunk root at the falling block's top) + impact beat on
    buildingDown / `stackLanded`. `city blast|collapse|activate ahead` = building in the middle of the view.

- **D06 glass everywhere** `src/features/glass/` → `ctx.glass` (IGlass in `types.ts`: shatterSphere / shatterAt /
  registerPanes / shardBurst / restore / stats; event `glass.waterfall`). Config `CONFIG.features.glass`.
  - `WindowMath.ts` = TS MIRROR of the facade shader's window layout (world/render/materials.ts `createFacadeMaterial`):
    `FaceLayout.set(section, face)` (faces 0 +Z · 1 +X · 2 −Z · 3 −X, u/v as the vertex shader), `rect(idx)` (inner
    glass rect; hotel band / house + garage doors excluded), `forCells` (cells in a disc only), `toFace/fromFace`.
    If T5 changes the shader's grid constants, change them here too.
  - `GlassSystem.ts`: two-level schedule on GAME time, ABSOLUTE positions (no shift handler): shatterSphere →
    `cityDamage.forEachSection` → one FACE record per reached face (t = closest point / speed) → when due, the face's
    cells in the sphere → WINDOW records at d / 340 (`TimedQueue.ts` min-heaps, faces ≤ 48/frame, windows ≤ 140/frame).
    Broken state = per-lot per-section bitsets (lotKey = setIdx·2³² + lotId+2³¹). Break = `HoleMesh` slot (ONE
    InstancedMesh, MeshBasic + jagged-hole shader, night glow × uNight × lit), fx.glassShards (≤ 60 bursts/frame,
    scaled when a wave breaks > 60/frame), a D01 glass wedge every 8th (< 220 m), nearest `glassBreak` ≤ 12/s (fx also
    adds 34 shards for it). Over the cap: `reclaim` frees the oldest far holes (their bits clear = whole again).
    Curtain panes: `trackPane` (≥ 4 panes of one face in 1 s, ≥ 12 m tall) → `updateFalls` (fx.glassShards strips
    between the descending front and the break line, 2 s) + `craters.mark(..., 'glitter')`.
  - Rules (`onHit` on `damage.hit`): explosion 2.5 r quad falloff at 340 m/s · impact/bullet 1.5 m now · crush r at
    80 m/s 85 % · beam ≤ 17 spheres along its length · shake 10 % of sections taller than 30 m · fire 6 % now and then.
  - D02 hand-off: `citydamage.activated` → the lot's holes go + `liveLots` (deleted when forEachSection reports it
    standing again). `damage.restored` → all (or near the partial restore).
  - Panes (`registerPanes`): ABSOLUTE copies, `PaneMesh` (ONE instanced glossy quad set for `render: true`, slot
    ranges reused), broken through the window queue (kind 3, lot = group id). Nobody registers panes yet.
  - Command: `glass` belongs to biome-storm (glass scars) → marked T6 hook in `biome-storm/index.ts glassCommand`
    routes `wave|shoot|blast|stats|restore` to `ctx.glass.command`; mine is `windows …` (same verbs). God item World ▸
    Destruction ▸ Shatter wave, Codex D06, agent state `glass`, endpoint `public/endpoint/features/D06.md`.

- **V03 trucks** `src/features/trucks/` → `ctx.trucks` (ITrucks in TruckSystem.ts; events `trucks.jackknife|unhitch|spill`).
  - PlayerVehicle N-wheel (`MAX_WHEELS` 12, `nW` = dims.wheelPositions.length, 2 per axle, left first): per-wheel roles
    `steerK / frontW / hbW / radiusK / axleDrive` from the def's axles (`setupWheels`; hero cars = the old FL FR / RL RR
    split, same expressions); > 2 axles: drive by axle share, brakes spread evenly; `setHitchLoad(kg, z)` (IPlayerVehicle
    optional) scales spring stiffness / max force / √damping per wheel (`loadK`); multi-box chassis from
    `CarDimensions.colliders` (`extraCols`, contacts routed to `Damage.onContact(…, own)`); `VehicleState.rigLength /
    rigHeight` (gen vehicles at spawn, trucks with the trailer) + a marked T2 hook in `src/camera/CarFrame.ts` /
    `ChaseCam.ts` (sizeK / height). Tyres arrays 12 slots, `wreck` command N-wheel aware.
  - Fleet additions: `VehicleDef.colliders / hidden / exhausts / explodes.delay`, custom `build()` passes through when it
    has `aVeh` (gen/build.ts `passThrough`), `VehGeoBuilder.addColored / addRaw`; FleetVehicle `pinned` (no budget
    freeze / evict / despawn), `brakeOverride`, `onHitCb`, `onDeathCb`, `teleport`, `setLoad`, `showPart`, `paintHex`,
    multi-box bodies; GenVisual = one pivot per axle side; FleetSystem special labels / icons refresh live (`showBtn`).
  - `geo.ts` (semi, tanker, carrier, log trailer, container, flatbed, dolly, tipper + `tipbed`, mixer + `mixerdrum`),
    `defs.ts` (TRUCK_DEFS, TRAILERS specs: kingpin / rear pintle / dolly fifth wheel / legs / V function, ROAD_TRAIN),
    `TrailerRig.ts` (pinned fleet trailer + `JointData.spherical` hitch, contacts on; brakes 70 % of the pedal; jackknife
    > 60°, tear-off > 110° at speed / 80 dp at the kingpin / tower dead; legs = a support cuboid enabled when parked;
    nose-drag sparks + scrape; sway assist; tower frozen/kinematic → joint dropped + trailer frozen, re-placed on wake),
    `cargo/` (Carrier: 8 fleet batch slots + per-car colliders, spill = fleet.spawn + teleport at the slot pose, carry
    the pre-crash velocity; Logs: LogField = one InstancedMesh, loose logs = Rapier cylinders 900 kg 30 s; Container:
    PART.box/trunk hidden + D01 8 t debris box + 20 cardboard boxes), `FireRiver.ts` (greedy downhill walk, fx.fuelFire +
    duck-typed `ctx.fire.ignite`, D01 'fire' ticks), `RigidRigs.ts` (TipperRig / MixerRig: own batch slot of the hidden
    part def over `GenVisual.setExtraHide(PART.box)`), `AiRig.ts` (fleet cruise AI + pure pursuit on `world.findRespawn`
    every 0.4 s, freeze > 450 m), `playable.ts` (`trucks.<kind>`), `agent.ts` (`truck …`), endpoint `V03.md`.
  - Tanker death: def `explodes {r 20, impulse 14, delay [0, 0.03]}` = D01 stage 1; `onDeathCb` → +0.4 s `fx.blast`
    (huge, r 45, impulse 30, damage on → D01 + legacy event) + fire river + `bigMoment`.
  - Smoke (`--params "fleet=truck tanker"`, the boot link runs any command): no errors; the director filmed the tanker
    fireball after X (semi exploded → D01 bridge killed the tanker → two stages).

- **D03 structural collapse** `src/features/collapse/` → `ctx.collapse` (ICollapse in `types.ts`: register / column / chain /
  stats; handle: breakSegment / topple / segment / bindColliders / restore / unregister; events `collapse.fall|impact|boom|domino`;
  the header of types.ts has the integration recipes for B16 / S08 / S01 / B19).
  - `Structure.ts` (SoA segments: rest + current pose LOCAL, states INTACT/BROKEN/FALLING/LANDED/DOOMED, CSR links, one D01
    handle with a part per segment, re-posed when pieces land), `Collapse.ts` (pending breaks → ONE support solve per
    structure per batch → connected blocks → topple decision (mass vs support centroid; no support → away from the hit,
    tall; wide → vertical drop) → `activate`; staged structures doom with seeded delays and fall WITH what rests on them;
    sweep crush (D01 query per box every 0.1 s, `solidAt` / `structSolidNear` so a lot's handle that outlived its chunks
    doesn't drag) + drag; landing show (dust line, queued crush ≤ 8/frame, terrain.blastTrees, F02 ring (huge + reach ≤ 600
    m for ≥ 400 m giants), slow-mo ≥ 100 m, bigMoment); domino ring (ABSOLUTE segments + fall dir, chain n); rigid blocks;
    landed colliders within 300 m; restore via D01 onRestore), `Toppler.ts` (hinge θ'' = 3g/2L sin(φ0+θ+tilt0) − cθ',
    giant g, ≤ 16 rest boxes = ground samples + sweep probes + rigid cuboids, origin shift T += Q·d − d), `column.ts`,
    `chain.ts` (deck pieces, piers, 2 abutments; spans held 0.4 by each end support), `buildingTopple.ts` (D02 hand-off +
    BuildingSink), `Chimneys.ts` (collapse.chimney 120 m brick + `column` test, hollow tube InstancedMesh, brick shader),
    `Bridges.ts` (collapse.bridge viaduct + parked fleet cars, deck colliders tagged road), `agent.ts` (`collapse …`, alias
    `topple`), god item World ▸ Destruction ▸ Topple the tallest tower, Codex D03, endpoint `D03.md`.
  - **T5 hooks (S08, keep them in any refactor)**, marked `T5 hook (S08)`: `extentAlong()` (Collapse.ts, hinge extent
    from the ORIENTED rest box, not the AABB: diagonal bridge spans hinged ~9 m inside themselves), `StructureSpec.group`
    + `riders` (types.ts) and their check in `sweep()`. S08 registers one structure per bridge run per streamed chunk
    (`src/features/bridges/BridgeSystem.ts`, group `${key}#${run}`, riders on). Demo: `bridge go; bridge break ahead`.
    My follow-through: a queued crush hit everything in its radius but its own structure, so a tree / prop under the
    deck still took the riders and the next chunk's span with it → D01 `DamageInput.skip` filter (not hit, not pushed;
    copied by schedule) + `Structure.skipCrush` (group, every crush) / `skipSweep` (group + riders, sweep crushes,
    `Q[k+5] = 1`), built once in `registerInternal`. `ChainOpts.riders/group` pass through; the demo viaduct rides.
  - Rigid mode (≤ 120 m, ≤ 1 km, ≤ 3 / phone 1): a kinematicPositionBased body (origin = the rest pivot, cuboids per box,
    groups DEBRIS/ALL, CONTACT_FORCE_EVENTS > ½ M g → crush) driven along the hinge, turned Dynamic at max(28°, past the
    CoM-over-edge angle + 8°); lands on a far box touching ground/road (tag), settle, 14 s, or the kinematic ground check.
  - D02 hand-off: `CityDamage.startCollapse` asks `ctx.collapse.toppleBuilding(b, k)` first; LiveBuilding got topple mode
    (`toppling`, `gen`, `extQ/extT` → `extBlock` R/bt, `startTopple`, `balance`, `stackBoxes`, `cutSide`, `shatterTopple`,
    `cancelTopple`, `solidNear`); CityDamage got `toppleDown` (LiveHost) and `solidAt`. Pivot = the footprint's fall-side
    edge at the failed floor. A building hit by a falling block within 3.5 s falls on in that block's direction (domino).
  - Audio: marked T6 hook (D03) in `src/audio/Audio.ts` (rumble on fall, thud on the stump drop, bigBoom on landing,
    meteorBoom for the sonic boom; buildings are voiced by D02's events).

- **V08 slice C** (v584 / v590 / v595): `Carriers.ts` = armed AI fleet vehicles (`mounts.equip(handle|id, preset,
  {chase})`, `.chase(preset|'mixed', n, def?)`, commands `mount chase …` / `mount ai …`, god items Armed chasers / Arm
  the traffic / Disarm): shared `Hardware` instancing (new K_POD = 2×4 pod geometry, AI only; the player's pod is X02's
  rack), own X01 host per carrier (kind 'ai', team 'hostile', Object3D not in the scene, pose = FleetVehicle pose every
  frame), `weapons.fireFrom` bursts (CONFIG.features.mounts.ai), X02 carHoming volleys (custom fire uses fc.muzzle for
  non-player hosts), mines, chase steering via fleet 'cruise' heading/speed + reverse when stuck, `pinned` while chasing
  (restored), AI plough = real convex collider on their body (launches you too), AI hub spikes → player `burstTyre`.
  `Preview.ts` = garage turntable preview (plain meshes under the garage visual root, shared 'mounts.preview' material
  with a uPaint uniform); GarageUI tab 'weapons' + Garage host `weaponLoadout/weaponPreset/setWeaponPreset/
  setWeaponSlot` → `mounts.loadoutFor/setLoadoutFor/withSlot/presetLoadout/garagePreview` (key 'car'). Spike bar
  impales props (fixed joint chassis↔prop, contacts off, ≤ 3, released after impaleS with a fling). Plough self
  damage = `PlayerVehicle.wreckCommand('front', [dp])` (dp = closing × 2 × √t × selfK). Deck slot `deck: turret`
  (MountLoadout.deck): 2nd turret on `ctx.features.trucks.player.fv` roof (frameFromDef of the trailer def), mounts
  `deck.L/R` (store minigun) converted trailer-world → tractor-root-local every frame.
- **V08 vehicle weapon mounts** (slices A + B, landed v336 / v340 from ASK-T7-mxq2ki9i) `src/features/mounts/` →
  `ctx.features.mounts` (IMounts in `types.ts`: loadout / armoured / preset / set / clear / mountsFor; events
  `mounts.changed|mineDropped|plough|spikes`). Slot postCamera order 8 (after X01 0, X02 6, X04 7).
  - `MountPoints.ts`: `frameFromDef` (recipe profile × GenVisual.scale; V03 custom builds: the first collider = cab roof;
    `VehicleDef.mounts` overrides) / `frameFromVisual` (hero cars: part bounds hood/trunk/doorL + 16 centreline rays,
    once per visual; skips wheels and X02's rack by name) → `MountFrame` (roof, hood 0.35 × hood length ahead of the
    cowl, rear bumper top, front bumper, greenhouse stations for armour).
  - `geometry.ts` (merged vertex-coloured pieces + `aPaint`; `prismX` convex prism helper shared by the plough mesh and
    collider), `Hardware.ts` (immediate-mode instancing: one InstancedMesh per piece kind, top-level, noOriginShift,
    matrices = vehicle root × piece every frame; instanceColor = paint mixed by aPaint; armour = per-vehicle Mesh),
    `Mounts.ts` (loadout per vehicle key = defId or 'car', saved in `save.feature('mounts')` with the car's pre-V08 X01
    list `prevIds`; the mounted weapons become X01's 'car' loadout; X01 car host `gunL/gunR` moved onto the hood barrels
    (else the turret), turret mounts `tur.L/R` (store 'minigun'), chute mount `drop` (store 'mineDropper'); bolt-on drop
    + ratchet + clank + sparks; blown off as hot D01 debris on explode, re-bolted on R), `sound.ts`, `agent.ts`
    (`mount …`, bookmark part), `index.ts` (Codex V08, god items Weapons ▸ Vehicle mounts), endpoint `V08.md`.
  - Weapons: roof pod = X02's rack (carHoming / carSalvo / bunkerBuster), turret = X01 minigun (180°/s toward X01's
    aimPoint; auto = nearest target every 0.2 s via `weapons.targets`, `aimAt(target)` while FIRE is held), hood guns =
    X01 mg (barrels recoil on `weaponFired` mount gunL/gunR), rear = V08's own X01 weapon `mineDropper` (auto 2.5 Hz,
    custom fire → `explosives.dropMine(chute, carVel × 0.9 − fwd × 3 − up × 1.5)`, ALT → `detonate('mine')`; picking it
    folds the dropper out of ANY car's bumper).
  - Passive: plough = convex-hull collider on the chassis (density 0, friction 0.05 Min, groups PLAYER vs
    PROP|PARKED|DEBRIS, contact events) + launch assist (Δv up = 0.34 × closing ≤ 14, somersault spin about our left
    axis, D01 impact × 1.8, slow-mo 0.35 + bigMoment ≥ 18 m/s); spikes / hub spikes = our chassis contacts with a fleet
    collider → nearest wheel within reach → NEW `FleetVehicle.burstTyre(wi, gripK, kick)` (flatMask, restored by
    repair) + D01 bullet 60 dp; armour = NEW `PlayerVehicle.setArmour(on, {mass, hpK, glassMin})` (mass in
    applyMassProps, zoneScale × hpK, D01 glass needs ≥ glassMin, `Damage` contact glass only for huge hits via
    `DamageHost.glassArmoured`).

- **D04 craters & scorch marks** (landed v353 + v358, from ASK-T3-mxq1fr1r) `src/features/craters/` → `ctx.craters` (ICraters in
  `types.ts`: add / mark / clear / fill / command / stats; event `craters.added`; optional GameContext member).
  - `PatchBuffer.ts`: POLAR patch ring buffers (template rings × segs + centre; rings sit on the rim's bends: 0.82 inner
    foot, 0.97 / 1.03 crest, 1.6 outer foot), dead decal slots collapsed in the shader (aMark.x = −1), dead rim slots
    zero-area; `normals(slot)` from polar neighbours; root-relative data (`rebase` when the root drifts > 4 km).
  - `materials.ts`: ONE decal program for marks + craters (blend src·1 + dst·srcAlpha: rgb = premultiplied tint + glow,
    alpha = how much ground shows → darkens / tints / glows in one pass, ground keeps its lighting); kinds scorch,
    crater, molten (cells cracks cooling e^(−age/coolS)), glass (spec + fresnel), burnscar, glitter, lightning, dirt.
    Rims = vertex-coloured MeshStandard (env-patched). Ponds = instanced discs (muddy, rain rings, hot glow).
  - `CraterSystem.ts`: D01 `damage.hit` listener (explosion / crush / lava, ground, r ≥ 3, no annuli: rc = 0.35 r),
    direct `add` (meteors, lava bombs, falling planes, lightning already call it), merge (inside an older crater: fresh
    < 0.6 s = upgrade, else grow by 30 % of the smaller, ≤ 2× the biggest blast merged in), caps by quality (oldest far
    one sinks 3 s), decals + ponds use renderOrder −30..−28 (before smoke / fire in the transparent pass), ground sampled in
    ≤ buildMs slices (jobs FIFO), terrain cut (W06 `addModifier`) for rc ≥ cutMin 20 on open terrain (not city /
    airport / highway / deck; token bucket 6, +1 / 4 s; `cutting` guard against re-entry), else rim mesh + convex-hull
    colliders (16 / 24 per crater, one fixed body, ≤ 400 m from the focus, dropped > 600 m), D01 rubble heaps on big
    rims, fuelFires + duck-typed `ctx.fire.ignite` for rc ≥ 12 with fire, smoke wisps / embers / steam (fx kit pools),
    rim dirt kicked up by the car, pond spray (`fx.spraySheet`). `agent.ts` = `crater …` (terra's `crater` routes here
    via a marked T6 hook in `src/features/terra/index.ts`), also `craters …` / `scorch …`.
  - Codex D04, god items World ▸ Destruction ▸ Molten crater ahead / Cook-off / Flood the craters, endpoint `D04.md`.
  - D04 queue item (polish, the feature itself came from the ASK): `aMark3` per decal vertex (bowl depth, rim, lip in
    units of rc; flags bit 2 = paved). The shader FAKES the paraboloid bowl of rim-mesh craters (virtual normal →
    relative darkening of the sun-side wall, `CRATERS.bowlK` 0.25) and solves the sun shadow of wall + rim
    analytically (ray to the crest circle vs rim height: a crescent at low sun, ~nothing at noon); cuts get only the
    shadow (their N is real). Paved craters: broken asphalt slabs (cells, per-slab tilt shading, cracks, missing slabs
    = soil). Rim mesh `castShadow` (`rimShadows`). Hot floors bite: `heatTick` every 0.5 s, heat ≥ `hotMin` → D01
    query (vehicle / trailer / tree / prop / creature / misc / plane / train / pipe, ≤ 8) → one DIRECTED 'lava' hit
    each (r 1.5, `hotDp` × heat, × 2 on metal), source `craters.heat` (own listener skips it); tyre smoke + embers
    from the player's wheels in a hot bowl.
  - NEVER SEEN IN A BROWSER: the one smoke run (`--params "fleet=crater ahead 45 r 12 molten fire;wait 1;crater fill
    0.7"`) booted to driving with no shader / D04 errors (87 programs) but starved before the first screenshot (CPU
    100 %). First live look: `teleport downtown; crater ahead 50 r 16; wait 1; gas 6` (rim kicker), `farms go; wait 3;
    crater ahead 120 r 40 molten fire` (terrain cut + molten floor + rubble), `weather rain; crater fill 0.8` (ponds).
    Asked T8: H01 landings could call `ctx.craters.add` (kind 'impact' is not auto-cratered).

- **S04 showrooms** (landed v484 + v491) `src/features/showrooms/` → `ctx.showrooms` (IShowrooms in `types.ts`: addSite /
  removeSite / sites / nearest / driveOut / command; events `showrooms.smash|sign|paint|open|wall`; `ctx.carInteract`
  = the car-mode F claim, asked by a marked T6 hook in `src/game/Game.ts` handleTriggers before board / flip).
  - `lot.ts pickShowroomLot(data)` (pure, deterministic): the lot ≥ 20 × 16 nearest `CityData.garage` = the HUB garage
    building itself (35 × 35, yaw π/2, glass facing the spawn at x 228). D02's `cityset.ts` skips that lot; Sites hides
    its instances (`world.setBuildingHidden`) and disables its lot collider. Hall clamp 22–40 × 18–30 m, H 9.
  - `Showroom.ts` (one site, hall frame: origin = front-centre, glass at z 0 facing +Z): merged shell with `aPart`
    (per-site `shellMaterials(hideU)` + depth twin from `geometry.ts`: discard hidden parts, vColor > 1 glows), pane
    InstancedMesh + one cuboid collider per pane (D01 'glass' handle, parts = panes), platform InstancedMesh (+ cylinder
    colliders), booth roller doors InstancedMesh, canvas-texture neon sign (D01 'misc/neon' handle → flicker → own
    dynamic body). Shell D01 handle (kind building, parts roof/back/side/doorside/mezz/booth = aPart − 1, hp
    `SHOWROOM.partHp`): `breakPart` hides + colliders off + D01 debris + dust; support rule dooms the roof (back + a
    side, or both sides) → slabs + 'crush' 0.55 s later + all panes + sign + slow-mo. `restore()` on D01 onRestore.
  - Glass smash = PREDICTIVE (`Sites.glassCheck`): a body heading through the front plane faster than `breakSpeed`
    breaks the panes over its width + (|vz| − 4) × 0.16 m each side just before contact; slower = panes stay solid.
    Checked for the player (control.handoff, any mode) and awake display cars.
  - Display cars: fleet spawns `pinned`, `ai parked`, streamed in < 450 m / out > 700 m, one per frame; turntables
    rotate any car still on its platform while its body sleeps / is fixed (`setTranslation/Rotation(…, false)`).
  - Garage (`src/ui/garage`): `Garage.openShowroom({name, site})` (pendingTab → Showroom tab), `fleetSel` /
    `mountSel`, `FleetPreview.ts` (fleet.createPreview dressed as a CarVisual), `GarageUI.pageShowroom` (filters, hero +
    fleet cards, colour, size ×0.5–×4, Weapons presets). drive / back with a showroom → `showrooms.driveOut` (hero:
    spawn at the exit pose + 15 km/h; fleet: `setNextBecome` + `becomeNow` + `control.place` at the pose, because the
    car's handoff state is stale right after spawn; mounts preset applied 2 frames later, after V08 attached).
  - **S04-b** (v500 + v506): fleet paint FINISH = `aState.z` bits above the quirks (+ 65536 × code; `FINISH` /
    `finishCode` in `fleet/render/FleetMaterial.ts`: 0 stock (old look) · gloss · metallic · matte · pearl (fresnel hue
    slide) · chrome (paint → tinted mirror, metal 1); `FIN_R/FIN_M` const arrays, program key `gca-fleet-v2`).
    `DefBatch.setFinish / finishOf`; setQuirks + far silhouettes keep the finish; slot copies (parts, halves) carry it.
    `FleetSpawnOpts.finish`, `spawnDef(…, {finish})`, `setNextBecome(scale, color, finish)`, `GenVisual.setFinish` +
    `applyBuild` maps CarBuild finish (shift = pearl). Garage Showroom tab: Finish chips (hero: gloss…pearl only),
    `FleetPreview.setFinish` writes the preview's aState. Commands: `fleet spawn … chrome`, `fleet drive limo chrome`,
    `fleet finish <f> [N|all]`, `showroom pick super chrome`. Paint booth: + matte, generated cars 1 in 5 chrome.
  - Town showrooms (T5 never got to ASK-T6-mxqm4tr0; I wired it): `showrooms/towns.ts` `pickTownShowroom(L, ground)`
    (pure; towns only, ≥ 8 lots; garage > hall > shop > house frontage, hall 24–30 × 18–24 grown over neighbours ≤ 4
    plain lots; rejects streets / spurs / paved quads / gas / tower / square / ambient / foreign kit parts / back
    rise > 0.6 m / no clear 4 m door lane) memoised per town key. T6 hook (S04-b) in `towns/TownSystem.ts build()`:
    `ctx.showrooms?.claimTown?.(L)` → those lots `drawn = 0` (no box, roof, kit, label, collider, D02). `towns.loaded`
    → `ctx.tasks` job 'showrooms.towns' → addSite (LOCAL, `plinth` = solid floor slab collider kind 'road' + plinth
    box, `step` → ramps at the glass and the service door, merged into the shell); `towns.unloaded` → removeSite.
  - NEVER SEEN IN A BROWSER (still): the S04-b smoke (`--scenario idle --seconds 6 --params "fleet=showroom go
    nearest;…smash"`) booted clean (no page errors, fleet v2 shader compiles, generated cars render) but the `?fleet=`
    boot command (1.5 s after driving, realDt capped 0.1/frame) had not fired by the screenshot. First look:
    `showroom go nearest; wait 1; showroom smash`, `showroom collapse`, `showroom open; showroom pick bus color
    #ff7a6b chrome; showroom drive`, `towns go; wait 3; showroom go nearest`.
  - Follow-ups: D02-proper fracture of the shell (own part system instead: a hollow hall would fill with D02 core chunks);
    terrain scatter trees could poke through a town hall (towns' own lots don't get them, the grown part might).

- **V04 heavy machines** (landed v374 → v390+) `src/features/heavy/` → `ctx.features.heavy` (IHeavy in `types.ts`; new
  player mode `machine` by PlayerModes augmentation; events `heavy.fire|penetrate|plough|crush|quake`).
  - Machines are V01 defs (`defs.ts`, all `hidden`: their Spawn / Become entries are `heavy.*`, not `fleet.*`) with
    custom geometry (`geo.ts`: tank, dozer, excavator, tractor, miner; the behemoth is the V02 monster recipe as cls
    'offroad' at `BEHEMOTH_SCALE` 3.2 — cls 'machine' is ONE_BOX in the recipe generator). Moving parts carry their own
    part bit (tank turret roof / gun box, dozer blade bumperF, excavator house roof / boom box / stick trunk / bucket
    hood, tractor plough bumperR: `MOVING`): the driven one hides them on the hull slot (`fv.hideMask`) and draws them
    as show-only slots (`setHide(slot, -bit)`, F_PART) of the SAME def = no extra draw call.
  - The driven tracked machine (`Machine.ts`) = a pinned fleet vehicle (ai 'none') + `TrackedRig` (skid-steer velocity
    servo on its body: per-track speed targets → forward speed + yaw rate, impulses capped by grip × g × wheels in
    contact, side slip killed, side friction 0 on the raycast wheels while driven; `wheeled` for the tractor, `dragK`
    for the plough; `blocked` = pushing a wall) + its tool: `Turret` (yaw / pitch toward the camera aim, rates /
    limits in CONFIG.features.heavy.turret), `Blade` (moves the def's 4th collider with setTranslation/RotationWrtParent,
    BoxProbe every 0.2 s → D01 crush, vehicles get a gentler `skip`-filtered impact), `Arm` (2-link IK, kinematic scoop
    body with collision bit `G_TOOL` = 1 << 9 which the excavator's own colliders filter out; teleports on first
    placement / jumps > 5 m), `Plough` (4th collider, fx.gouge furrows, event). Leaving it (Become, F `leaveToCar`)
    parks it (a normal fleet vehicle; `become heavy.<kind>` within 16 m of a parked one of that kind climbs back in).
  - FIRE / ALT for machines: X01 host provider 'machine' (host kind 'turret'; the tank's loadout = heavy.cannon + mg +
    rocket + homing; dozer / excavator / tractor get no-op `category 'tool'` weapons heavy.blade / bucket / plough so
    FIRE / ALT are live and read with `input.held('weapon.fire' | 'weapon.alt')`). Cannon alt is 'none' (X01's zoom
    would halve MachineCam's 20° sight again). `heavy.tool` = V / SPECIAL1 / r4.
  - `Shells.ts`: own pooled rounds (one additive InstancedMesh, noOriginShift, data shifted on originShift); building
    hit → exit through the D01 box of the building (`dmg.query` + yawed-box slab exit) → entry / tunnel capsule
    (D01 `length` + `dir`) / exit applies, 60 % speed, `pens` 2; else F01 `fx.blast` r 10.
  - `MachineCam.ts` writes the camera in postCamera order −1 (before X01's aim), casts the aim ray, sight mode.
  - `Crush.ts`: per controller (machine's fleet controller or `PlayerVehicle.raycast` getter, NEW), sums
    `wheelSuspensionForce` per 'parkedCar' ground collider → `FleetVehicle.crush()` / props slammed down + D01 crush.
  - Big trucks (`bigtruck.ts`, mode 'car' via `spawnDef`): crush + behemoth landing quake in HeavySystem.fixedUpdate.
  - Turret blow-off (`TurretBlow.ts`): real 12 t body + fire trail; turret = a part via `fv.onHitCb` (600 dp);
    `FleetVehicle.afterRepairCb` (NEW) re-hides parts after a D01 restore; loose turrets ≤ 4 / 120 s.
  - Ram: 'contact' events of the machine's colliders vs building / prop above 4 m/s → D01 impact speed × √t.
  - Big trucks' V = the fleet's special hook of the driven def (`specials.ts`, `def.special` 'heavy.miner' /
    'heavy.behemoth', registered in HeavySystem.init): MinerBed (DUMP: bed + rock load (PART.trunk) as a show-only
    slot tipping about the rear hinge, 70 D01 stone debris + crush behind + rubble heap, `carReset` reloads) and
    BehemothJump (13 m/s up, 3 s recharge → the landing quake). `machine dump|jump` taps `fleet.special`.
  - Big tyres: `Crush.sweep` searches each tyre's volume 10×/s (a raycast wheel is one thin line).
  - Switching machine → machine / behemoth: `exit()` remembers the parked one, `clearSpot` despawns it if the next
    spawns on top (same kind = climb back in). Spawned machines capped (HEAVY.maxSpawned 4, phone / low 2).
  - Extras of mine: engine drone + track clatter (`MachineSound`, stops in pause via uiUpdate), the orange gun
    reticle while the turret lags, R on a wreck brings the new machine 25 m further on.
  - Hooks: `src/agent/Agent.ts` (T1, marked T6 hook (V04)): gas / brake / steer holds drive the generic block.
    PlayerVehicle: `raycast` getter; rigLength / rigHeight of gen vehicles = max(first box, def body × scale)
    (`GenPhysicsDef.body`): the chase cam was INSIDE the miner's bed.
  - The ONE smoke run (`--params "fleet=machine miner;wait 3;…;machine tank;…"`, 30 s): no page errors; SwiftShader
    game time crawled, so only the Colossus ran (it renders, drives, and its explosion is great). NOT SEEN: the tank,
    dozer, excavator, tractor, behemoth, shells, crush, quake. First live look: `teleport city.downtown; machine tank;
    machine aim tallest; wait 2; machine fire` (penetration; tune CONFIG.features.heavy.cannon entryDp / exitDp),
    `machine excavator` + `machine dig 3` at a facade, `machine dozer; machine blade down; gas 6` into a building,
    `teleport highway; fleet spawn sedan x4 ahead 30; machine behemoth; gas 6`.

- **D07 controlled demolition** (landed v419 + v426) `src/features/demolition/` → `ctx.features.demolition` (the system
  itself: phase / total / command / arm / clearAll / json; event `demolition {phase placed|armed|detonate|outcome|clear}`).
  - D02 / D03 pure exports it runs (KEEP THEM IN STEP with the live code): `citydamage/rules.ts` `slabSupport / slabFails`
    (LiveBuilding.failingSlab uses it), `citydamage/layout.ts` `ChunkLayout.fromLot` (a MIRROR of LiveBuilding.build /
    addChunk: same loops = same chunk indices; edit both together) / `fromLive` / `chunkAt`, `collapse/buildingTopple.ts`
    `toppleDecision(lot, k, bal, out)` (toppleBuilding's non-forced path uses it). LiveBuilding: `liveOf(slab, p)` (rest
    point → falling block transform), `slabStanding(j)`, exported consts (M_*, MAT_NAME, SL_*, F_*, MAXL).
  - `Planner.ts`: pure port of D02 applyHit (direct explosion, linear, sag, peel geometry) + support check after every
    step group + D03 toppleDecision + D02's lean rule → IMPLOSION / TOPPLE / KINK (fail slab ≥ kinkK × height) / FIZZLE.
    `orderSteps` = slab ascending, core first; `anchorOf` = blast point (bay: outer face middle 5 cm in; core: its
    centre, so the ring is out of reach). Preview = result because the sequence fires ONE group per frame and waits for
    a fixed step after D02 processed it (`stepFiring` frame / fixed handshake).
  - `Demolition.ts`: X01 weapon `demolitionCharges` (custom = place at the camera ray via D01 raycast, skips 2 non-lot
    hits; onAlt = preview, hold 0.6 s real = arm, ALT in the countdown = abort; counter on the phone chip), targets
    (wired buildings, charges by chunk; probe target for the aimed one), countdown (beeps, siren, F03 request at 1.3 s),
    per building activation at its turn (D02 budget: low quality may ruin instead = still IMPLOSION + dust), outcome from
    `citydamage.collapse / down` (+ D03 `active` toppler dir), slow-mo hold 'demolition', F02 dust wall (small tier,
    reach 3 × h, 24 m/s), spectators (`crowd block … cheer` via the command, police tape on the wires mesh, scatter =
    duck-typed `crowdbrush.hits.onBlast` when the dust arrives). `Render.ts` 3 draws (charges InstancedMesh + LED blink
    shader, wires LineSegments, x-ray overlay InstancedMesh: fwidth edges, depth test off, far side dimmed, ghost of the
    fall). `agent.ts` `demo …` (target / place / preset implode|topple <dir|nearest>|kink / chain / preview / arm /
    abort / status / clear / overlay), budget-aware even-by-angle bay picks. Codex D07, god items Weapons ▸ Demolition.
  - **Structure charges** (ask T4 · B19) `Structures.ts` (`StructCharges`, `sys.structs`): the aim probe stops on
    any non-lot D01 handle of kind 'structure' / 'wonder' (`structEligible`) → amber box outline + snap cross; FIRE
    pins a charge in the handle's yawed frame (+ ABSOLUTE fallback, `rebind` by owner + point when the handle was
    re-registered, e.g. walls drop handles > 1.5 km). ARM groups them (handle + part, by id / tier ascending,
    `structure.groupStep` apart, after the lot chain); each charge = ONE directed `damage.apply({ target, part,
    normal })` of `DEMO.structure.damage` (60k): the owner falls by its own hp. Prediction = MC.hp × baseMul (wall
    base = bottom 20 % of the handle box) / `structure.arcoTierHp` (MIRROR of arcology.ts `hp.fill(200000)`) / D01
    part / handle hp. Command `demo struct|wall|arcology [nearest|crosshair] [n] [tier N]`, god items Wire the
    nearest WALL panel / arcology bottom tier. Imports WallSystem / Arcologies / MC from biome-mega (T4) for
    instanceof + hp. Never seen live: `wall go; demo wall; demo arm` (4–5 charges at the base, 25 s fall).
  - NEVER SEEN IN A BROWSER (no smoke run: user rule). First live look: `teleport downtown ground; walk; demo target
    nearest; demo preset implode; demo arm` (overlay, charges, pops, PERFECT banner, dust wall, spectators), `demo preset
    topple nearest; demo arm` (domino), `demo chain 6; demo arm`. Tune in ?debug `CONFIG.features.demolition` (size,
    overlayAlpha, step, dustWall, crowd). Watch: the overlay hologram readability, charge size from 60 m, that the
    `crowd block … yaw` spectators face the tower, `demo status` outcome.match (preview vs result).

- **D05 wildfire** (landed v449 + follow-up) `src/features/wildfire/` → `ctx.fire` (IFireSpread in `types.ts`: ignite /
  extinguish / at / stats; events `wildfire.cluster` (1 Hz, nearest 3, for F11) / `wildfire.whirl` / `wildfire.ignite`).
  Slot fx order −6 (before D04). Config `CONFIG.features.wildfire` (`config.ts`).
  - `FireGrid.ts`: 16 m cells keyed by ABSOLUTE index (`keyOf`, Map → SoA, 16384 cells), FRESH → BURNING → BURNT → freed;
    FIFO rings (cell, gen) evict the oldest fresh / burnt when the pool is full; burning list swap-remove; each burning
    cell processed ≈ 4×/s round-robin (`step`: nBurning × 4 × dt cells per frame): timer × (1 + rain ramp), intensity
    ramp (grass / fields ½, buildings 1.6×) and end fade, spread by rejection sampling (roll p_max first, sample the
    neighbour only on a hit), edge firebreaks cached per direction (`edge` bits: 2–3 `world.surfaceAt` samples between
    the centres; asphalt / water always break, concrete / rock / sand / snow / glass / metal unless a building is on
    one side). Clusters at 2 Hz: 64 m supers in an open-addressing typed hash + BFS components.
  - `fuel.ts` `sampleCell`: water → 0; a D01 'building' handle within 3 m → building cell (fuel 0.7, wood 0.9, box kept
    ABSOLUTE in `BldInfo`); surface foliage 1 / wood 0.8 / dirt 0.2 / gravel 0.06 / grass by biome (forest biomes 1,
    farmland = `terrain.fieldFuel` × 0.8 with ease 1.5, city parks 0.5, GRASS table); `terrain.fuelNear(9 m)` trees →
    fuel up + crown fire (forest biome without loaded trees → grass 0.55); B14 magenta tint (`biomeDefAt().palette.fire`).
  - `FlameMesh.ts` (1 draw, additive, LOCAL, noOriginShift, rebuilt 10 Hz + on originShift / ignition): per cell a
    ground-glow quad on the 4 corner heights (sampled at ignition) + 1–3 cards that live / jump in the SHADER; building
    cells get facade cards (CPU, nearest box face, re-rolled every 2 s, climbing with the burn timer); whirl = helix
    cards driven by `uWhirl/uWhirl2`. `SmokeColumns.ts` (1 draw: one instance = 14 rising puffs, lean ∝ h², eased slots
    picked at 2 Hz from the busiest supers ≥ 90 m apart, + the whirl's column), `ScarLayer.ts` (1 draw, root-relative,
    core shifts the mesh, re-base > 20 km; decal blend like D04; swap-remove slots; ≤ 16 dirty ranges via core/nogc).
  - `WildfireSystem.ts`: ignition queue (ABSOLUTE cell indices, ≤ 2048, sampled ≤ samplesPerFrame × 2), D01 listener
    (fire / lava → r, explosion r ≥ 8 near the ground → 0.5 r @ 0.7, beam / electric along `dir × length` near the
    ground, flood → extinguish; skips `wildfire*` sources, directed hits and water), `planeImpact` (ground crashes,
    r 10–40), `lightning` (dry, fuel ≥ 0.5). Damage ticks ≤ 40/s round-robin (`falloff 'none'`, r 11.5, 4 dp/s × I,
    `noDedupe`), building cells also a DIRECTED hit on the lot's ground floors (≤ 1/s per handle, `buildingDps` 10,
    handle re-validated by a query). charTrees ≤ 2/frame; 15 % of burnt forest cells drop a charred tree (blastTrees).
    Caps by quality (burning: the oldest burn out + capScale; scars FIFO + 10 min life), freeze > 3 km, drop > 6 km
    (1024 cells / frame). Whirl spawn check at 2 Hz (cluster ≥ 40, wind ≥ 6, 1 in 3, not on low). npcStartled per
    cluster / 10 s. Near fx: smoke / embers / one pooled fuelFire light every 2.6 s, env ember particles at night.
    `sound.ts` = WebAudio fallback roar + crackle + whirl howl via the V02 sfx helper (`fleet/special/audio.ts`),
    driven from uiUpdate (silent in pause / garage).
  - `FireWhirl.ts`: ABSOLUTE random walk (wind + wander + pull back to the nearest cluster > 70 m), ignites r 10 every
    0.3 s (hops roads), D01 fire r 8, own reused Rapier Ball query at 10 Hz (light bodies lifted + spun, cars rocked),
    sparks / dust, `bigMoment` 'wildfire.whirl'.
  - `agent.ts` `burn …` (ahead / at / here / line / ring / whirl / out / clear / wind / stats), god items World ▸ Wildfire
    (5) + Time & Weather ▸ Fire weather (toggle = `burn wind 12`), Codex D05, agent state `wildfire`. My duck-typed
    callers (FuelTrail, FireRiver, WaterCannon, CraterSystem) now use the typed `ctx.fire` (optional calls kept: B03's
    stand-in, if it ever installs, has only `ignite`).

- **R03 railways & trains** (landed v536 + v544 + this) `src/features/rails/` → `ctx.features.rails` (IRailsFeature in
  `types.ts`; also declares the OPTIONAL `ctx.rails?: IRails` contract for R01 and player mode `train`).
  - No R01 rail lines exist (R01 lists railways out of scope) → `demoLine.ts` = the **Lakeside Loop** (9.1 km closed,
    ABS centre 2600,−2600, r 1400 + 2 harmonics + 2 bulges → four ~290 m curves at s ≈ 0.14 / 0.58 of the loop;
    gentlest stretch s ≈ 0.248 = `train go` / place `rails.lakeside`). Surveyed in `ctx.tasks` slices (phase 0 ground
    under each 10 m point, phase 1 the ground at both slope feet); `RailSystem.ensureLines()` finishes it on demand
    (a command / Become that arrives early). Profile = max-filter ±100 m → mean ±100 m + 0.6 → raise-only 2 % grade
    (never below ground: embankments, no cuttings); fill > 7 m = `line.bridges` (viaducts). `syncR01()` mirrors
    `ctx.rails` lines if T5 ever ships them (no mesh / earth of ours for those).
  - `Track.ts` (arc-length sampler, signed curvature + = turns toward +X-left, `ahead(a,b,dir)` on closed loops,
    `broken` per 50 m), `Train.ts` (Car + Train: consist builder, 1D dynamics `accel()` with RAILS.arcade traction,
    `poseCar` from two bogie samples + cant, kinematic bodies `makeBodies` (G.PARKED, tag kind 'misc' data {rails,car}),
    `derail()` → dynamic + spherical couplers (angle / seeded life), `postStep` capture + snap), `RailSystem.ts` (hub:
    spawner/ambient, AI `aiControl` + `limits` (curves ahead, train ahead `gapLimit`, obstacles), `trainVsTrain` (1D
    contacts: derail both > 8 m/s), `scan` (intersectionsWithShape box ahead — records in the callback, acts AFTER:
    never mutate the world inside a Rapier query), `hitHeavy` (≥ 20 t → crush + derail) / `launch` (< 20 t), derail
    orchestration (cap 24 / phone 10 dynamic, tail stops at 9 m/s², loco dig-in impulse 1.4 s, tank cook-off timers,
    container spill timers), `wreckStep` (containers off > 60° roll or on their timer, cook-offs, ground guard, freeze
    after settleS), contact-force crush (threshold 1.6 g on dynamic cars), bed colliders (`ensureBed`: convex hulls of the
    embankment crown + slopes, bridge deck boxes; near the focus every 2 s, around derails / blocks; `trimBeds`), D01:
    one handle per car (`registerCar`, tank `explodes` r 35) + 50 m rail segments near the focus (`syncSegments`, hp
    300, destroyed → `breakSegment`), `block()` (V03 `spawnAi(…, snap=false)` = tanker rig across the rails),
    `rerail()`, D01 restore), `Driver.ts` (Playable `rails.loco`, lever / e-brake / horn / runaway input, buttons r3–r6,
    get off → car beside the loco), `Cam.ts` (rig mode chase/hood/orbit → chase/cab/wheel-side), `Render.ts` (one
    InstancedMesh per wagon kind + bogies ≤ 320 m), `wagonGeo.ts` (WAGONS specs + generated stock), `material.ts` (ONE
    shared material: aMat tint/emit/surf + per-instance aLive livery/char; even the earth mesh is a 1-instance
    InstancedMesh so it shares the program), `TrackMesh.ts` (anchor-relative near/far pieces at 4 Hz, merged earthworks,
    bridge bays, kinked broken rails, `reprofile()`), `Crossings.ts` (runtime level crossings: sliced scan of
    `highways.roadHeightAt` near the focus, re-checked when `graphVersion` changes; the line dips to the road ±3.5 %,
    deck + crossbucks + blinking lamps + barrier arms, `rails.crossing`), `hud.ts` (+ css), `sfx.ts` (horn chord,
    rumble, clickety-clack, squeal, diesel), `agent.ts` (`train …`, `loopSpot`), `index.ts`. Endpoint `R03.md`.
  - **R03-b** (v563 + this): `lines.ts` = LINE_DEFS (Lakeside Loop, **Express Line** dead-straight 13 km ABS (700,−4750)
    → (13700,−5350), speedKmh 300, **Summit Railway** 12 km spiral on the Summit cone (`terrain/gen/geo features()`,
    march at 3.8 % of cone height, r + 60 sin 8θ kinks), each with its own profile params); `DemoLineBuilder(def, …)`
    handles open lines (clamped windows, bridges never in the first / last 2 points), RailSystem surveys them one after
    another (`builders[]`). Open lines: `spawnTrain` fits the train between the ends, `Train.reverse()` (AI shuttle after
    6 s at the buffer: cars reversed + flip toggled, a loco runs round to the new front; bodies rebuilt), `hitEnd` >
    crashSpeed = derail off the end, AI look-ahead = max(900, v²/2a + 300). Ambient: one train per open line, the express
    line only express at its line speed, the mountain freight/passenger/tank at 70–90. `train go [loop|express|summit]`,
    `train express`, `train mountain [ride]` (runaway from the top), `train viaduct [line] [here] [empty]`; places
    `rails.express` / `rails.summit`; god items Express 300 / Mountain runaway (watch / ride) / Viaduct collapse.
  - `Viaducts.ts`: every `line.bridges` run → 30 m bays (3 points), chunks ≤ 24 bays; 2 InstancedMeshes (girders unit-z,
    piers unit-height) for all lines, ABSOLUTE slot matrices compacted within farDist (group at −origin). Within 1.3 km
    (≤ 10, one per second; let go > 1.9 km when intact) a chunk is a D03 `collapse.chain` (one deck piece per bay,
    piers = interior points, maxSeg 46), our own deck (ground/gravel) + pier (building) cuboids bound per segment;
    `covers()` makes ensureBed skip those points, `dropBedRange` removes old bed boxes. `onFall` (added to D03
    ChainOpts) → hide the TrackMesh pieces (`hidePieces`), Track.broken on the span, `spanFalls` derails every train
    with cars over it (`derailTrain(t, cause, minDyn)` so all of them go dynamic) and thaws frozen wreck cars on it.
    D03 restore → `onRestore` un-hides / unbreaks. TrackMesh no longer draws bays.
  - `Loose.ts`: containers off the flats are our own 8 t bodies (G.DEBRIS, CCD when fast, BodyInterpolator) drawn via
    `WagonRenderer.container()` (cap 40 / phone 16, far ones go after 3 min, `physicsBudget.cleanup` clears).
  - Trees: derailed dynamic cars > 5 m/s call `terrain.hitTrees` (car box, 5 Hz each, felled trees brake them a
    little); running locos mow trees on the line (4 Hz, box 8 m ahead). Scatter.hitTrees loops every tree of the
    chunks it touches: keep the rates low.

  - **R03 phone perf** (ask T1 · Z07-b: rails was 31 draws / 113k tris on every phone city screen + #1 JS at 22 ms
    p95): `TrackMesh.ts` = per-line data + ONE `TrackDrawer` for all lines (near sleepered / mid ballast + rail tops
    `midDist` / far 30 m ballast spans (`spans`, unkinked) + ONE merged earth mesh in 32-piece chunks listed in a
    dynamic Uint32 index when within the draw distance; shared anchor = first line's first point). `config.ts`
    `railLowTier` / `railDrawDist` (phones + low: terrainViewDistance × `lowDrawK` 0.85 ≈ fog; desktop farDist):
    track, viaducts and trains stop there; near/mid × `lowNearK`. `Render.ts` far LOD = `rails.far` livery box per
    car beyond `trainLod` [700, 300]; bogies `bogieDist` [320, 150]. Trains out of range with no bodies only pose
    their loco (`Train.renderLoco`), no draw / sound. The survey task is TIME-budgeted (`surveyMs` [1.5, 0.8] ms,
    `step(8)` loops; `addLine` on a frame of its own) — the fixed 120 samples/frame was the 22 ms p95 (tasks time
    under 'rails'). Crossings meshes hide at count 0. No smoke run was made for this (BUILD rule).

- **D08 gas mains & pipelines** (landed, all 3 slices) `src/features/gasmains/` → `ctx.features.gasmains` (GasApi in
  `types.ts`: ignite / leak / nearestNode / restore / showLines / stats; events `gasBlast {kind manhole|pipeline|sphere|
  leak|meter}`, `gasmains.ignite`). Config `CONFIG.features.gasmains` (`config.ts`).
  - `Network.ts` `GasNet`: ONE node SoA (ABSOLUTE ax/az + y, kind K_MAN/VALVE/METER/PIPE/STATION/JUNC, state bits
    BURNT/DAMAGED/LEAK/HIDDEN/HELD, `next` = pipe span successor / meter lot id, `aux` = frame ground y / sphere R),
    32 m grid (`nearest`, `within`) + 256 m coarse grid (streaming). `buildCity` generator (ctx.tasks): mains per
    CityData road edge (no highway/ramp/lot), hub node per road node (30 % valves at ≥ 3-way), meters on lot facades.
    `HighwayIngest`: highway graph edges as they stream (generator, ≤ 24 terrain samples per slice): town streets
    (`street2` with sidewalk) = mains; `highway` edges = pipeline 25 m right of a→b, nodes every 18 m, hidden over
    water / in the city or airport / steep cuts, junction nodes K_JUNC at road nodes, station (2–3 spheres) with p = L/5000.
  - `Render.ts` `GasDraw`: 7 InstancedPools (covers, valves, meters, pipes + LOD, frames, spheres, flyers) with only
    the nodes near the camera holding slots (`consider`/`unshow`, radii per kind), hooks show/hide = D01 handles
    (valves r 0.7, pipe spans yawed boxes, spheres hp 600 → onDestroyed ignites). `GasXRay`: one LineSegments,
    depthTest off, absolute coords around an anchor (noOriginShift, position = anchor − offset), rebuilt ≤ 3 Hz.
  - `GasSystem.ts`: front = min-heap on GAME time (`Heap`), ignitions (budget 1.2 / 6 km, speed 80 / 150), straightest
    branch always continues, others p 0.75, intact valve = stop (S_HELD). Pops: manhole (cover, geyser, fx.blast small
    r 6, `flip` = Rapier ball query → linvel up + tumble, glass 25 m, D04 scorch, fx.gouge cracks, fuelFire, traffic
    panic), meter (15 % → facade blast + D05 fire), pipe (fireball every 30 m, D01 cylinder debris ≤ 8, jet fire at
    origin), station (`bleve`: huge blast + `GasFx.column` mushroom + F02 ring 600 m + rubble + shells + slow-mo).
    Own sources (`gasmains*`) never ignite nodes (onDamage + onNodeHit filter) — else every span hit restarts a front.
    Per-pop temp vectors (`_pm/_pp/_pt/_pf/_pb`): a pop's blast re-enters through damage.hit → leak detonation.
  - `Covers.ts` (≤ 24/16/8 pooled cylinder bodies, rest ballistic), `Effects.ts` `GasFx` (geysers / jets / BLEVE
    column on the fx kit, ABSOLUTE), `Leaks.ts` (n×n 8 m cells, 10 Hz diffusion + upwind wind, BFS detonation).
  - Hooks: `src/agent/Agent.ts` (T1) `case 'gas'`: a non-numeric word routes to the `gasmain` command; F06
    `chaos/catalog.ts gasChain()` (T4) lights the real network when `ctx.features.gasmains` exists; chaos event
    'gasmain' overridden in `index.ts create()`. Commands `gas …`/`gasmain …`, `pipeline …`; spawnable
    `gasmains.leak`; god items World ▸ Gas & pipelines (lines toggle, rupture pipeline, leak ahead); Codex D08.
  - **Z08-e window (ASK from T1, leak)**: GasNet has a free list (`free(i)`: out of grid + coarse cells, empty cells
    deleted, unlinked, neighbours' `next` → -1, counts down, kind `K_FREE` 255; `add` reuses slots; `live` = alive
    count; `onFree` → GasDraw.forget / Leaks.forgetNode / markNode). HighwayIngest keeps one `EdgeRec` per highway /
    town-street edge (WeakMap by edge OBJECT, absolute bounding circle), `sync(dt, fx, fz, busy)` every frame from
    GasSystem.update: new edges by index, a shrunk / reordered `graph.edges` (T5 prune) or a new graph → full resync
    (missing edges marked `gone` → freed + dropped). 1 Hz: built and > `windowDrop` 9 km → freed; unbuilt and <
    `windowBuild` 7 km → queued (nearest first; skipped if it left the window while queued). Hubs / junctions are
    ref-counted per RoadNode object. NOTHING is freed while fronts / pending pops exist (`busy`: they hold indices).
    City (`buildCity`) nodes are never freed. Re-laid edges come back intact (far damage heals). Leak re-check
    (`node scripts/perf/leak.mjs --mode flight --minutes 10`) NOT run by T6 (BUILD rule): T1 re-checks.

- **Z05 physics budget hooks** (ask from T1): D01 `DebrisPool.bodyCap` = `ctx.physicsBudget.debrisBodies` (quality ×
  capScale; `DAMAGE.debris.bodies` is only the fallback), pool grows on demand in `spawn()` when the cap rises live;
  `clearLoose()` on `'physicsBudget.cleanup'` (owner null|'damage': ownerless pieces go, pile dressings stay).
  `src/vehicle/Debris.ts`: every piece `track()`ed (owner 'vehicle', parts 1 / split half 4, onRemove → retire).
  NOT `bury: true` with the real mesh: car geometry + materials are per-visual and disposed with it (clearModel /
  dispose, split-clip uniforms) → `onFreeze` flags the item, next fixedUpdate buries a charred stand-in box (one shared
  BoxGeometry + sharedStandard = one graveyard pool for every car part) and retires the piece. Fleet: bodies tracked
  (owner 'fleet', priority 6); `despawnFar` keeps the newest `FLEET.keepWrecks` (48) wrecks (world remembers); cleanup
  (owner null|'fleet') despawns every wreck except editor / pinned. D02 LiveBuilding has no dynamic mesh bodies
  (chunks fly as D01 facade debris), so (1) covers it.

## Gotchas
- `thinice/hook.ts` ICE_HOOK.gripAt is a REGISTRY behind a setter (setting adds a provider, reading returns one
  re-entrancy-guarded combined fn, null clears): mall (`src/features/mall`) and biome-arctic both re-wrap it every frame
  as "prev" chains → they called each other forever (stack overflow in every wheel ray, fleet + vehicle). Don't turn
  it back into a plain field.
- Fleet hide masks live in a Float32 state: `-1 >>> 1` rounds to 2^31 and hides NOTHING in the shader (RigidRigs had
  it); "hide everything" = `0xffff`. Negative = show only those bits.
- Python edits on Windows: open(..., newline='\n') or files turn CRLF (git normalises, but Edit gets confused).
  Feed heredoc scripts with `python -X utf8 -` (non-ASCII match strings: ·, –, ≥); assertion messages print mojibake
  in the console even when the file is fine.
- land.mjs runs a nogc sweep (Math.hypot → len2/len3 in your files) and lists Rapier getters without a target:
  `node scripts/perf/nogc.mjs --list --mine --manual` (pass `this.rv`-style targets in per-step code).
- FleetSystem already has a private `specials` Map (registerSpecial); the V02 manager is `jobs`.
- V02 smoke (`?fleet=teleport airport;wait 2;lineup`, idle 10 s): no errors, but the lineup was not in the shot. Most
  likely it spawned before the far airport's terrain colliders streamed in and fell through → `awaitGround` added.
  All 31 defs were then built headlessly (node --experimental-transform-types + an extension loader): no NaNs,
  L0 1–2k tris, 2–10 ms each. The lineup itself is still unseen in a screenshot.
- D02: a lot's D01 handle has hp ∞ → never "damaged" for D01; live buildings are restored by the global onRestore
  hook, ruined ones by the handle's own onRestore (they are killed → D01 auto-restore brings them back far away).
- D02: hits are queued (D01's DamageHit is reused) and processed next update; colliders are rebuilt BEFORE debris
  spawns (else bodies spawn inside a stale cuboid and explode out). InstancedMesh slots start as identity → zeroed.
- D02 deep link: city sub-commands must be prefixed with `city` even when a global command has the same name (blast).
- `DamageSystem` IS the created FeatureSystem (so `ctx.features.damage` = `ctx.damage` = IDamage); it owns `tanks`.
- Queue slots stay taken while they run, bridge inputs are a 4-deep stack: callbacks may enqueue / emit legacy events.
- F01 contract: D01 calls `fx.blast({ damage: false })` AFTER its own apply and expects F01 to emit the legacy
  `explosion` event for it (D01 only emits it itself when `fx.blast` is absent). The dedupe ring absorbs F01's emit.
- Bridged legacy events never sweep G.DEBRIS (the emitters already push props/parked/debris); they only push
  registered `pushBody`s that are not in PROP/PARKED/DEBRIS.
- Debris root + rubble root + tank root are top-level groups shifted by core; dynamic instances are written as
  `bodyPos − root.position`; roots re-base (rewrite settled matrices) once they drift > 4 km.
- `DamageHit` and the `damage.hit` payload are reused per recursion depth (max 6, deeper applies are deferred).
- D01's dedupe ring is POSITION-only (kind-agnostic): any steady tick (fire, lava, heat) must pass `noDedupe: true`,
  else a legacy explosion right there (a car blowing up in the fire) is skipped as its echo. FuelTrail, FleetSystem
  fire spread and FireRiver ticks have it. Big-radius ticks also wake other listeners (rivers: dam bursts ≥ 60 m):
  prefer small DIRECTED hits (`target`) per handle from `query`.
- `fx.blast` is a METHOD of the fx system (F01 reads `this.kit`): never call it detached (`const b = fx.blast; b()`
  threw in `city blast` until D02-b), use `fx.blast(...)` or `.call(ctx.fx, …)`.
- F03 reads an `Object3D` subject only while it has a parent (`readSubject`: `!o.parent` = no subject).

- Fleet colliders are tagged `parkedCar` (data {fleet: id}), group PARKED: the player wheels ride over them; frozen = FIXED
  bodies (still solid). Slot matrices are LOCAL and shifted by the fleet on originShift (root is noOriginShift).
- V03: Rapier's raycast-vehicle spring AND damper forces scale with the chassis mass → a hitch load needs per-wheel
  stiffness × loadK, damping × √loadK (else the tractor bottoms out). Body-local = model space for both PlayerVehicle
  (body origin = the model origin) and FleetVehicle, so joint anchors are plain model points × scale.
- V03: a trailer's colliders must clear the tractor: trailer boxes start above the fifth wheel (y ≥ 1.32) or behind the
  tractor's tail; the tractor is cab box + low rails box (top 1.12). Swing radius kingpin → trailer corner ≈ 1.75 m,
  cab back 2.05 m ahead of the hitch. Cargo spawned at its slot must not overlap a remaining collider (remove the cargo
  collider first, then `teleport` the spawned body to the exact pose).
- GenVisual draws nothing itself: PlayerVehicle moves Object3D proxies, GenVisual.update copies them into the batch.

- V05: Rapier contact-force `force` → dv = F·dt/m (a cone barely registers, a wall gives the full Δv). Panel transforms
  are written every frame from Panels.update (visual only). Car material shaders all contain the split `discard`
  (always compiled, `uSplitSide` 0): don't add a material to the car without `patchSplit` or the split shows it whole.
- V05: hero part meshes sit UNROTATED at home (recentred geometry): Panels / crumple rely on root space = local + home.

- three r187: `vColor` is a **vec4** in every built-in shader (color_pars_vertex). An onBeforeCompile replacing
  `#include <color_vertex>` must write `vColor = vec4(1.0); vColor.rgb *= color;` (V08 shipped vec3 in v336: the
  hardware never compiled; fixed v340).
- X01's car host is ONE cached object: features move its mount locals in place (X02 pods, V08 guns) and may push / splice
  their own mounts (V08 `tur.L/R`, `drop` with `store`); a `store` mount makes that weapon fire only from there.

- R03: Rapier queries (`intersectionsWithShape`, castRay…) run their callback INSIDE wasm: setBodyType / applyImpulse /
  createCollider from the callback = "recursive use of an object" panic. Record handles, act after the query.
- R03: `new RAPIER.Cuboid(...)` at module level may run before RAPIER.init(): create shapes lazily.
- R03: kinematic train bodies only exist within RAILS.bodyRadius (1.4 km); a derail far away just stops the train.

## Decisions
- "ahead" for agent commands = the controlled thing (walker / plane / car) else the camera, flattened.
- `damage blast at X Z` uses ABSOLUTE coordinates.
- Player impact bridge: closing speed = speed × (0.35 + 0.65 strength), impulse = closing × √(car mass t), r 2.5.
- D02 "per-chunk colliders for the N nearest": the exact tier is merged runs of intact chunks (the same shape as one
  cuboid per chunk, fewer colliders, no seams for wheels to catch); chunk ids are not needed (hits re-evaluate every
  chunk from the hit position).

- R03: ambient radius 2.5 km (spec says 4 km: the city is ~2.2 km from the loop, so trains still run when you are at
  the east edge, without paying for them downtown). Runaway = brakes cut AND the lever jammed at full power (the loop
  is nearly flat: gravity alone would take minutes). Traction × RAILS.arcade 3.2 (a 24-car freight gets going in ~30 s).

## Follow-ups
- **T6-N11 Clingtread NEVER SEEN CLIMBING** (the one smoke booted clean, but SwiftShader was still in the teleport warp
  after 32 s). First live look: `?cling=teleport downtown;wait 4;cling climb` and read the `[cling] trace` lines (y must
  rise, surface wall). Likely tuning: `climbTime`, `faceMin`, `stick`; the camera up frame centre (set once at engage).
- **T6-N07 Sever NEVER SEEN ON SCREEN**: the one smoke (`--params "sever=teleport+downtown;wait+3;sever+at+nearest…"`)
  booted clean with no shader / page errors (the cut materials warm at boot), but SwiftShader spent the whole run in
  the teleport transition, so no cut was filmed. First live look: discard side + cap normals, the glow line, the hold
  → slide → landing show, `sever skyline 80` (≤ 2 cuts/frame, everything released together), the Wire Saw far-mast
  probe. Open: D02 lean for a half-sawn building (no lean API), gable roofs not drawn on cut houses, `sever me` uses
  V05's mid-plane split (not the cut plane), ships only get a D01 beam (asked T7 for a Sever adapter), parked planes
  only if they are D01-tracked.
- T6-N08 Mole: D02 lean visual (a `cityDamage.lean(set, lot, deg, dir)` that tilts the live sections; now only base
  hits + collapse), fleet / traffic cars through the tunnel ride (player car only now), conveyor belt scroll, cutter
  grind sound of its own (heavy MachineSound now), creaks heard from the surface (F11 cineCreaks).
- **T6-N09 Gigafactory NEVER SEEN ON SCREEN** (one smoke: boots clean). First live look: `giga go; wait 3` (where did
  the survey put it? north z ≈ −760 in the smoke; pad skirt height, glass look, arm proportions vs the line), `giga
  build surprise` (orbit camera inside the hall, lock height on the shuttle (lockLift), panel tearing, booth curtains,
  the swap via becomeNow while locked, lift + roll onto the deck), `giga haywire on` (grab offsets: the car hangs
  `drop` 1.25 m under the tool; weld pairing distance; throw feel), `giga silo ram` / `giga silo fall` (lean pivot,
  pour direction), `giga booth 2` (fireball colours). Ideas: D03 portal frames (columns that buckle), a conveyor you
  ride on foot, neon-realm factory, worker clipboards / forklifts.
- **T6-N04 Railbreaker NEVER SEEN ON SCREEN** (typecheck only, no smoke). First live look: `breaker here; breaker gas
  1; wait 5; breaker steer -1 for 2; wait 8` (gantry + boom look vs the arms position ARM_Z / BOOM_Y in geo.ts, ballast
  ribbon colours, sleeper spacing, does the consist follow cleanly, sway sign), `breaker overdrive on` + hard steer
  (concertina feel: tune `derailG`, `couplerLife`, `tailBrake`; the zig-zag kick in makeDynamic 'pile'), a lake / gully
  (trestle heights, pontoons), a hill (notch trench depth / rate), `breaker cut on` at a cliff (pin camera framing),
  `breaker ghost` after ~1 km (R03 freight on the line, runs off the end), a full circle (OUROBOROS). Watch: the gantry
  D01 impact numbers vs D02 lots (`hitDamageK`), R03 D01 rail segments on the ghost line can be broken by the gantry's
  query near its end, the loco has no collider for the boom (only the shape query shoves).
- **T6-N06 NEVER SEEN ON SCREEN**: first live look `pinball go; pinball cam table; pinball launch 1; wait 6` (the
  table look, legs, board, does the car leave the lane and arc over the top?), `pinball flip both` with the car on
  a flipper (swat feel: `CONFIG.features.pinball.flipper.minSwat/maxSwat/upS`), bumper kicks, `pinball multiball`,
  `pinball tilt` (does the collapse stay stable, sections sliding not exploding? joint break times, section mass),
  the loop (stick 1.2 g), ramps (can a car stay on the tube floor at speed?). Ideas: far LOD (> 2 km) mesh + board
  glow card (F10), a rubber band visual on slings, rollover lanes at the top, 2-player flipper battles.
- Queued by the INVENT session (2026-12-17): T6-N04 Railbreaker (track-laying freight train, reuses R03 wagonGeo /
  derail recipe, adds a RailSystem.addLine hook for the ghost train), T6-N05 Thin Ice (freezable lake sheets, stress /
  crack / floe model, PlayerVehicle ice-grip hook), T6-N06 Pinball Valley (1.6 km table, Q / E routed to flippers via a
  PlayerVehicle hook instead of new bindings). Specs in docs/part4/T6-N04..06.md.
- Y06 NEVER SEEN: first live look `crane go; crane aim tallest; crane swing 8; wait 8; slowmo 0.4; crane cut; wait 5`
  (swing speed ≥ 15? tune `CONFIG.features.cranes.ball.pumpN / maxSwing / hitK`; does the facade crumble chunk by
  chunk?), `crane tower; crane lift car; wait 7; crane drop` (sling look, drop kill), `crane tower` + X (mast fall,
  jib crush), the site layout on the claimed lot (crowding on small lots: crawler / tower / stacks overlap?), the
  orbit camera. S05 towns: asked T5 to call `ctx.cranes?.addSite({ position, yaw, seed })`. Scenario
  `scripts/scenarios/y06.mjs` not written (user rule). Ideas: a crane HUD compass, the ball's own whoosh audio (F11),
  skeleton welding sparks at night.
- V06 bikes: smoke run (boot link `?fleet=bike%20sport`) booted clean: rider seated on the Kestrel R9, X threw him as a
  ragdoll in slow-mo, R brought a fresh bike. RIDING never seen (smoke only taps W). First live look: `teleport jump;
  bike sport; gas 6; turbo 2; wait 3; bike flip back; wait 1.5; bike bail; slowmo 0.4; wait 4`, a 100 km/h slalom
  (`steer left 1; steer right 1` …), a full-speed wall hit. Tune live `CONFIG.features.bikes` (upright freq, steer
  latAcc, wheelie freq/targets, air rates, eject dv). Watch: wheelie PD jitter on the rear rays, rider hands vs bars
  (sitPilot reach, `spec.lean` / barY/Z in defs.ts), quad roll-over threshold, `scripts/scenarios/v06.mjs` not written
  (user rule). Ideas: F11 voicing `bikes.engine` (then mute sound.ts), tyre smoke on burnouts / stoppies, passengers.
- D06 NEVER SEEN IN A BROWSER (no smoke run). First look: `night; teleport city.downtown; wait 2; slowmo 0.5; glass
  wave r 500; wait 6` (ring speed, hole look / teeth, night glow, alignment on a deco facade zoomed in: holes must sit on
  the window frames), `glass blast r 25` at a glass tower (waterfall), X next to a shop front (storefront burst).
  Tune `CONFIG.features.glass`. Asks to send when useful: S03 greenhouses / bus shelters / R02 glass bridges / S04
  showroom fronts → `ctx.glass?.registerPanes`; B13 crystals → `shardBurst`; F02 / F15 / H01 → `shatterSphere`.
- **R03: NEVER SEEN IN A BROWSER** (the one smoke run booted clean with no rails errors, but its boot link fired
  `train go` before the survey finished, so nothing was filmed; `ensureLines()` fixes that). First live look: `train go;
  wait 3; train spawn freight cars 24 speed 110; wait 1; train block 600; cam orbit; wait 22` (derail pile-up, tank
  cook-offs, containers), `train ride; gas 3` (cab HUD, lever), C cycle (cab eye position `Cam.ts` cab offsets), `train
  stats` (how many viaducts / crossings the loop got), night (lit coach windows, lamps). Tune live in ?debug
  `CONFIG.features.rails` (arcade, derailK, couplerLife, groundFriction, cam). Watch: wagon pivot heights vs the rails
  (body bottoms at y 0.9–1.2, bogie wheels r 0.46 on y 0), embankment colours vs farmland, kinematic tail vs pile.
- R03-b NEVER SEEN: first look `train viaduct; wait 1; cam orbit; wait 11` (girder / pier look, the span swinging,
  wagons riding it down, D03 mode rigid vs kinematic), `train express; wait 24`, `train mountain ride; wait 60`,
  `train stats` (viaduct counts per line: the Express Line may be mostly viaduct, the Summit line may have tall ones;
  piers are drawn from the surveyed ground − 2 m). Watch: the spiral's real ground (other ridges around the Summit can
  push the line up onto tall viaducts), the shuttle reversal (loco run-round), express braking for the buffer stop.
- R03 ideas: stations, buffer-stop meshes at open line ends, R04 traffic stopping at `rails.crossing`, F11 Doppler horn
  (`rails.horn`), switches joining the lines, tunnels (needs terrain carving from T3).
- D05: NEVER SEEN ON SCREEN. The one smoke run (`--scenario idle --seconds 60 --params "fleet=burn wind 10;biome go
  forest car;wait 6;burn ahead 45 r 40;wait 12;burn whirl"`): boot clean, no page errors, no wildfire shader errors (its
  3 programs compile in the boot warm-up); SwiftShader was still inside the 13 km `biome go` teleport at the end, so no
  fire was in the shot. (It also showed T3's `terrain.river` shader failing: 'uNight' redefinition, reported.) First live look: `sunset; biome go forest car; wait 3;
  burn wind 10; burn ahead 120 r 40; wait 25; burn whirl` (front speed, flame card sizes, smoke lean / height, scar
  darkness), `night; teleport city.downtown; burn ahead 60 r 20` (facade flames, D02 collapse ≈ 90 s: tune
  `buildingDps`), `farms go; burn wind 12; burn line 250 ahead 90` (wheat). Tune live in ?debug `CONFIG.features.wildfire`.
  Asked T3: B03's ForestFire stand-in + Scatter / FarmSystem `TODO(D05)` duck types can go (ctx.fire is D05 now).
  Asked T8: F11 can voice `wildfire.cluster` (my sound.ts stays as the fallback). DONE by T8 (v467): F11 voices wildfire via
  `ctx.audio.cineFire`; a marked T8 hook in `WildfireSystem.uiUpdate` mutes sound.ts while `cineFire.active`. T8 reads
  `ctx.fire.whirl.{active,ax,az,y,strength,height}`: keep those public (contract comment in FireWhirl.ts). Ideas: spot fires from embers
  downwind of big fronts (out of scope in the spec), firefighting drops (P07 → `ctx.fire.extinguish`), heat haze over
  big fires once `env.setHeatHaze` exists, burning fuel slicks on water (S/SH lanes), T5 towns' wooden houses as
  `material 'wood'` D01 lots (they would burn hotter).
- Pre-existing nogc: per-frame Rapier getters without a target in DebrisPool.postStep (translation / rotation / linvel),
  FleetVehicle.update (translation), Dummies.fixedUpdate (`node scripts/perf/nogc.mjs --list --mine --manual`).
- V04: scenario `scripts/scenarios/v04.mjs` not written (user rule). Ideas: tank AI (spawned tanks that aim and fire:
  a `FleetVehicle` + X01 'ai' host + the same Turret math), the miner's bed tipping (V, like TipperRig), a machine HUD
  (speed / reload / turret compass), F in car mode next to a parked machine (needs a core interact hook), track
  tread scrolling (needs a FleetMaterial flag), excavator lifting cars by the bucket.
- D04: tune live in ?debug `CONFIG.features.craters` (rcK, cutMin, buildMs, caps, coolS, fillS, bowlK, hotDp). Still
  NEVER SEEN in a browser (incl. the bowl shading / slabs / cook-off): first live look `teleport downtown; time 18:30;
  crater ahead 45 r 14 molten quiet; fleet spawn sedan x3 ahead 45` (= Tab ▸ World ▸ Destruction ▸ Cook-off). Ideas: crater rims in
  the city could push lamp posts (D01 crush on props in the rim ring), snow-filled craters, a T3 terrain shading hook
  (like E01's `modShade`) so cut bowls show soil in the terrain colours instead of only my decal tint.
- V08 follow-ups: NOTHING of V08 was seen in a browser yet. First live looks: `car; teleport highway; gas 8; mount
  chase mixed 4` (chasers: tune `CONFIG.features.mounts.ai` spread / burst / rateK if they shred you too fast),
  `car; mount preset sentinel` (bolt-on, turret sweep), the garage Weapons tab (preview placement on each hero car),
  `teleport highway; mount preset wasteland; fleet spawn sedan x6 ahead 60; gas 6; turbo 3` (plough launches),
  `mount set front spikes` into cones (impale joint feel), `become fleet.semi; mount set deck turret`. AI armour is
  visual only (FleetVehicle has no hp multiplier); AI carriers on V04 machines / trains not handled. R06 could call
  `ctx.features.mounts.equip(policeHandle, 'interceptor', { chase: true })`.
- V05 (seen only through the one smoke run: boot + leak + split + blast command, X, R → no errors): tune live in ?debug
  `CONFIG.vehicle.damage2` / `fuel` / `features.fleet` (hinge wind / turbulence, crumple, split thresholds). T2 may
  use `vehicle.state.hoodOpen` in the hood camera. V04 can call `FleetVehicle.crush()` / `PlayerVehicle.crushRoof()`.
  Scenario `scripts/scenarios/v05.mjs` not written (user rule).
- V05-b/c: NOTHING of it was seen in a browser (no smoke runs: typecheck only). First live looks: `fleet drive muscle2;
  wreck split` (the GenHalf instance + the front's hidden rear slice), `fleet spawn sedan x3 ahead 30 ai cruise speed
  18; fleet smoke 2; fleet smoke 1 fire` (puff sizes / RAMP.SMOKE_LIGHT vs SMOKE_DARK tints), `truck container; gas 6;
  wait 4; truck buckle` and `… truck buckle side` (tune `CONFIG.features.trucks.buckle*`: kick 7, hold 1, maxFold 0.8,
  roll 0.08, grip 6; watch the Λ height and whether the halves jitter on the joint), `truck flatbed; gas 7; wait 5;
  truck buckle` (do the coils clear the folding deck or get pinched?), `truck flatbed; gas 8; truck dump` (coil roll
  speed / angular damping 0.08), `truck roadtrain; gas 8; wait 8; truck buckle` (the dolly re-coupling onto the rear
  half: watch for a yank). A jackknife into the cab at speed can buckle it (jolt) — intended, but watch it isn't too
  eager. Idea: rolling coils could D01-crush what they hit at speed (contact force events on the coil collider).
- Invincible (G02-b): the bubble was never seen in a screenshot (tune `CONFIG.vehicle.invincible` idle / pad / hexSize
  live in ?debug). A V03 truck's trailer is a separate fleet D01 handle: NOT covered (ok for G02: the crater blast
  fires before you are placed). T2 can delete Teleporter's local `shieldT` fallback (TODO(G02-b)); G03 Become / G14
  bookmarks can call `ctx.vehicle.invincible?.(s)` after placing the car.
- V05 tyres: X03 bullets → `ctx.vehicle.burstTyre(i, 'bullet')` when a hit lands within 0.5 m of `state.wheels[i]`
  (needs the D01 player registration of V05 slice A); fleet-driven cars (GenVisual) get no squash (the batch packs
  only pivot y / steer / spin) → the wheel sinks 0.2 r; `wreck` = the V05 command, extend it there (zones, leak, split).
- D08 NEVER SEEN IN A BROWSER (the one smoke run booted clean, no gasmains errors, but the `?fleet=` boot link never
  fired on a saturated machine). First live look: `teleport city.downtown; gas lines on; gas ignite nearest; wait 6`
  (geyser height, cover arcs, flip strength `flipUp`, x-ray colours), `pipeline go; wait 4; pipeline ignite nearest;
  cam director; wait 15` (zipper look, sphere scale / legs, BLEVE column), `gas leak ahead 30; wait 8; gas spark`
  (shimmer visibility: RAMP.HEAT alpha 0.1–0.28 may be too faint). Watch: meters' facade placement on rotated lots,
  pipelines crossing ramps / interchanges (offset 25 m + half width, right of a→b: two directions of one highway may
  give two pipes), station spheres on slopes. Ideas: water mains (out of scope), hiss audio (no sfx yet: steam puff
  only), D03 `collapse.chain` for the frames (spans are simply hidden + thrown now).
- D03: NEVER SEEN IN A BROWSER. The one smoke run (`--scenario idle --seconds 14 --params "city=director on; topple tallest
  toward nearest; spawn collapse.chimney ahead 70; wait 0.5; topple chimney"`) booted clean (no D03 errors, brick shader
  compiled) but the `?city=` deep link never logged within the 14 s: the 26 s SwiftShader load probably put `driving` too
  late for its 1.5 s timer (try `--seconds 30`, or the default scenario). First live look: `teleport city.downtown; wait 2;
  collapse topple tallest toward nearest; wait 12`, `collapse spawn chimney ahead 90; wait 1.5; collapse topple chimney`,
  `collapse spawn bridge ahead 80; wait 2; collapse topple bridge`, `collapse spawn column 3000` (sonic boom). Tune live in
  ?debug `CONFIG.features.collapse` (rigid.releaseDeg, buildings.minAspect / pushS, hitDrag, crushK).
- D03 follow-ups: S01 wonders keep their own kinematic collapse (TODO(D03) in wonders/Wonder.ts, plans.ts: T4 can move to
  `register` + `stageDelay`); B16 titan trees → `column()`; S08 bridges → `chain()` (asks sent). Rigid D02 blocks are
  plain cuboids per slab group (no holes): they bounce off what they hit, then shatter on the first far ground contact.
  Scenario script `scripts/scenarios/d03.mjs` not written (user rule).
- D02 (old note, done by D03): topple hand-off (unbalanced failures only lean now: `LiveBuilding.unbalanced/leanX/leanZ/leanMax`, block
  transform `blockFor`/`R`/`bt`); D06 glass via `forEachSection`; S05 towns / B16 / B27 / S02 terminals must call
  `ctx.cityDamage?.registerSet`.
- D02 seen once (D02-b smoke, `?city=blast tallest floor 2 power 40`, day): activation + pancake + director take
  ("TAKE 01 · COLLAPSE") work, no shader errors; the dust wall / rubble were not in frame (camera reset). Not seen:
  the night glow, the tuned lean (leanMax 0.24 / leanTime 1.6 / wobble 0.06), the anticipation lens with a subject,
  the crush-front billow (`CITY.dust.billow`, added because the crush rings stay below the neighbours' roofs).
- V01: R04 traffic still has its own models (`TODO(V01)` in TrafficRender) → T5 can draw through `fleet.batch(defId)`.
- V03 (not seen in a screenshot yet): the carrier / logs / container spills, the road train (5 joints, dolly mass ratio
  4.5 t vs 32 t: watch for jitter; raise the dolly mass or add sway damping if it shakes), the tipper / mixer parts.
  F03 (T2) may refine the rig framing (`VehicleState.rigLength / rigHeight`; my hook is in CarFrame / ChaseCam).
  AI rigs steer by `findRespawn` pure pursuit (crude in junctions; R04 lanes would be better). The scenario script
  `scripts/scenarios/v03.mjs` was not written (user rule: no scenario scripts). Ideas: tanker VENT (V leaks a fuel
  trail you can light), trailer reversing assist (out of scope), AI convoys in R04 traffic.
- V02 follow-ups: stop arm / ladder are static; police in traffic don't chase; nobody has SEEN the lineup / specials
  in a screenshot yet (first live look: `teleport downtown; fleet lineup`, `fleet spawn icecream ahead 22; fleet explode`).
  F11 may voice `fleet.siren` (the fallback stays). Cruising fleet cars use headlights at night (`FleetVehicle.lights`).
- V01: smoke never exercised spawning (boot link counted frames then); first live look at fleet rain is pending.
- D02 consumes `createFractureFacadeMaterial`, `debris.spawn({facade})`, `rubble.addPile`, `register({parts})`.
- ASK-T1-mxqojmvo (Z03 car draws): `CarVisualImpl` wheels = per car one `WheelSet` (InstancedMesh 4) for tyres + one
  for rims (low LOD: one for the merged wheel), instance i = pivot × spin × the hidden per-wheel 1-instance mesh still
  under each spin (shown when the pivot leaves the root: detachPart / `spin.clone` override for thrown wheels; same
  instanced programs → no compile when a wheel flies). Synced in `WheelSet.updateMatrixWorld` (render time). Rims
  share the lamp material on high LOD (`RU = LU`) and the trim material on low (`RU = TU`): lamps never tint, rims never
  glow. SPLIT_VERT applies `instanceMatrix` (USE_INSTANCING). MountPoints SKIP_NAMES hook skips the sets. −6 draws per
  high car, −3 per low car. Not seen in a browser (check `draws vehicle`, `xray on`, `wreck wheel`, car split).
- ASK-T3-mxqodzqz (W06 car vs real-scale terrain): `PlayerVehicle.killFloor` = min(world.groundHeightNear(x,y,z),
  terrain.heightAt) − 60, hard stop −3000 (cached, refreshed every 6 steps or on a 30 m / 40 m move); min() so a bridge
  deck above a falling car doesn't count, a tunnel road under a mountain does. Terrain suspended (flat worlds) → old
  absolute `CONFIG.world.killY`. `wallGuard`: chassis keeps hard CCD (always on since spawn); next to slopes > 60°
  (`terrain.steepNear(x,z,12)`, every 4 steps, > 20 m/s) it adds `setSoftCcdPrediction(2 frames of travel, ≤ 12 m)`.
  Tunables `CONFIG.vehicle.killFloor`. Planes / ragdolls / npcs / props still use the absolute killY (not V01's).
- ASK-T5-mxquv9ss (Z08-f leak): `DamageSystem` scratch candidate lists (`cands[depth]`) are nulled `[0, n)` after every
  gather (apply / query / raycast / collectTargets / origin-shift sync, `clearCands`), and the per-depth `HitRec.input` /
  hit-event `input` are parked on `IDLE_INPUT` after apply, so unloaded handles (bridges.chunk) don't survive.
  One spare list (`MAX_DEPTH + 1`): query/raycast from a callback at the deepest apply never null the list it walks.
  `rayOut.handle` still holds the last raycast hit (1 ref, returned object is reused by callers).
- ASK-T1-mxr3frcn (Z09-g rails hitch): the rails survey (`RailSystem.init`) samples the pure generator
  (`sampleTerrain` + `waterInfoAbs` from terrain/gen, memoized per point) instead of `terrain.heightAt/waterAt`
  (beyond colliders those fetch cold highway corridors, ~400 ms). City / airport flat zones still ask the terrain.
  Side effect: profiles ignore highway corridor carving (rails ride the natural ground there). Adding a surveyed line
  is staged (`addLineStep`: Track → TrackMesh → viaducts → crossings, one task call each; `ensureLines` finishes a
  half-added line). Kaiju / UFO `nearestCity` were already switched to `registry.placesCached` by T1.
- ASK-T1-mxr2b6oo (Z09-e teleport hitches, gasmains 180–950 ms / rails 222 ms after arrivals):
  - gasmains `HighwayIngest.ground(ax, az, roadY, edge)` no longer calls `world.groundHeightAt/isDeepWater` for the 7 km
    pipeline window (cold corridor cells + it pruned the terrain's corridor cache around the QUERY point = evicted the
    player's cells). It samples the pure generator (`sampleTerrain` + `waterInfoAbs`, wet = depth > 1 m) and clamps
    with the edge's own carve profile (formation 1.4 m, fill 0.62 / cut 1.05 from carve.ts, base = road y − 0.22).
    Other roads' corridors are ignored (small error at interchanges; deep cuts / fills still hide via |gy − roadY| > 14).
    Flat zones still ask the world. The highway-window task waits (`return false`) while `ctx.streaming?.quiet`.
  - rails: while `quiet`, the ambient spawn, bed hulls, D01 segment registration, viaduct D03 registration and the
    level-crossing scan (`hw.roadHeightAt` = cold corridors) pause; after quiet they restart staggered (spawn 0, seg
    0.2 s, bed 0.4 s). Crossing checks are capped at 1.5 ms per frame (was a fixed 24).
- ASK-T2-mxr4jpfa (T2-N10 size ray "ME" on the player car): `PlayerVehicle.setScale(s)` (0.1–12) + `sizeScale`
  (optional on IPlayerVehicle). Physics works in scaled metres, `visual.dims` stay in visual units: `resolve()` runs
  `scaleParams` (lengths × s, mass / torque·s / brakes / drag / rolling / maxSuspForce × s^2.2, stiffness ÷ s so the sag
  grows with s, damping × 1/√s); `syncSetup` writes hard points at `wp × sz` (re-written when `hardSz` changes);
  `applyColliderScale` resizes the chassis boxes IN PLACE (setHalfExtents / setRoundRadius / setTranslationWrtParent:
  handles kept); wheel pivots get `(hardY − len) / sz` (the root carries the scale); D01 box re-registered; the body
  is moved along its up by `b·(1 − k)` (b = mean wheel-bottom y) so the tyres stay on the ground. `despawn` resets to 1
  (R keeps the size). V05 split while scaled: front box / splitCom / half root scaled; unsplit re-applies the size.
  GenVisual (fleet bodies drawn by the batch) multiplies its instance scale by the root's world scale.
  Not scaled: Shield / burst-facing / bullet-tyre local offsets (use unscaled dims; cosmetic only).

## INVENT 2026-12-17 (session 3)
- Specs T6-N10 Flattener, T6-N11 Clingtread, T6-N12 Fuse queued. Keys checked: car-mode M is free (Clingtread);
  Fuse uses X01 FIRE/ALT only; Flattener is its own mode `roller` (generic block). D01 already has `damage.chain` (Fuse).

## ASK-T2-mxrcnana (T2-N14 pocket planets: radial up on the car) — KEEP the hook
- `PlayerVehicle.setUp(v|null)` (T2 hook, `upOv`) feeds airControl's landing ray / auto-level and the upside-down /
  Flip-car check (`upY`). Called every frame by Planetoid (car mode) and by Clingtread (wall riding). Keep it through
  refactors. `flip()` now branches to `flipRadial()` while `upOv` is set: ray toward the planet centre, lands wheels
  along U keeping the tangent heading; `FlipAnim.up` drives the hop lift (stepFlip no longer allocates a quaternion).

## IN-my14cfbv20 / FR-0007 (grey soot flicker in films, 2026-12-24)
- Cause (`src/fx/FarPlumes.ts`, T8's file): inside a plume the soot WhiteOut was re-`trigger`ed every 0.9 s, which restarts
  its envelope at 0 (one clear frame each time), and the inside test ignored the near fade (tint from an invisible column).
- Now `density()` (opacity × depth in the shader's profile × near fade) is the goal and `tint` eases to it in real time
  (`PLUMES.soot.easeIn/easeOut`), driven through `WhiteOut.set()`. If the VERT profile changes, change `density()` too.
- Merges set `toH / toW`; H / W and the near fade (`late`) ease (they jumped in one frame = a veil popping in / out).
- `plumes tint on|off` → `FarPlumes.setTint` (`PLUMES.soot.on`, session only), god item `farplumes.tint`, state
  `farplumes.stats.tint / tintOn`. Not seen on screen (build rule): typecheck + code reading only.

## IN-my18rv8q25 / FR-0012 (sand strip and black walls under a broken bridge, 2026-12-24)
- Sand strip: `Ocean`'s seabed bake sampled `world.groundHeightAt`, which answers the DECK on a highway / country bridge, so the
  sea was discarded (= land) under every bridge. `Environment.seabedAt` now samples `terrain.heightAt` (no roads) outside the
  city / airport. Rule: outside the city `groundHeightAt` / `groundHeightNear` never answer the ground below a bridge.
- Black walls: D04 compared deck and `groundHeightAt` (both the deck) → "not a deck" → a crater with a rim draped down to the
  seabed. `CraterSystem.landUnder` (terrain without roads) decides now; `breakAtSteps` ends every pattern at a jump steeper than
  ~55° (NaN vertices), rims fold back (`rimEdge`), no hull / pond / rubble / fire past an edge (`Rec.holed`).
- New event `bridges.deck` (ABSOLUTE route bounds, emitted when `route.down` rows change): D04 frees the marks of a missing deck,
  refits the rest, and `sweepDiscs` ends the flat fx scorch discs over the gap (`ParticlePool.dropWhere`, T8's file).
- Not seen on screen (build rule): typecheck, code reading and the channel's round 1 / 2 contact sheets only.

## IN-my1b03fg30 / FR-0017 (the crater cap dropped the big crater, 2026-12-24)
- `CraterSystem.evict` for craters = `smallest()`: smallest first, never `biggest()`; craters > `CRATERS.outOfSight` (6 km) from player AND
  camera go before the others; ties (5 %) = the oldest not around the player. Marks keep "oldest far one". Always on, not only in films.
- A newcomer smaller than all others still gets its slot (the smallest old one goes; the next tiny one then replaces the tiny one).
- `crater cap N|max|auto` (`setCap`, session only; the buffers always hold the high cap + 4), `crater expect R`, state `cap` / `biggest`.
- Not seen on screen (build rule): typecheck and code reading only.

## IN-my1b7q1l31 / FR-0018 (bomb counts per target, 2026-12-24)
- Cause: `FilmLog.bombRun` was ONE slot, so with overlapping `bombs` commands every bomb went to the newest (round 3: 0 / 8 / 22 of 10 / 10 / 10).
- `src/features/filming/Bombs.ts` `BombTally`: each falling bomb keeps its ABSOLUTE spot + run; `weaponHit` books the nearest falling one (they
  drop straight down; give FILM_BOMB drag / wind / inherit and this match must change). Works without a recorder too.
- `Log.ts`: bomb events (`Pending.bomb`) never merge with other blasts; `blast` (source `weapons.filming.bomb`) makes the event, `bombLanded`
  fills it; `targets[]`, `count` and `counts` are computed from the final events in `end()`. A spawned batch keys its subject by batch, not first thing.
- `film.mjs` recorder v7 writes `targets` + a "bombs:" line. Checked by replaying the round-3 pattern through Log + Bombs in Node (stub ctx), not in the game.

## IN-my1cm2s234 / FR-0021 (stuck fireball, shards in the lava, 2026-12-24)
- "Fireball" = E05 landslide dust (a `bridge unzip` pier blast at the island cliff released a slide 2.4 s before frame 0). `AshPuffs`
  (shared by eruption + slides) premultiplied BEFORE `<tonemapping_fragment>` / `<colorspace_fragment>`: encode(col·a)/a > 1, so stacked
  puffs saturate wherever there is no bloom target (low / medium). Rule: tone map + encode first, `rgb *= a` LAST (as FireballMesh).
- `slide auto off` (`SlidesSystem.auto`, session only): onHit / quake release nothing.
- "Shards" = the E07 lava ribbon poking out of the road embankment and of D05 scar quads. `ACROSS` 5 → 9 (lives in LavaChunks.ts, MAX_ROWS 7200
  for Uint16), `writeHead` lifts vertices over bumps between them / between rows (`drapeMax`, `drapeNear`), `ctx.fire.bury(ax, az)` (ABSOLUTE)
  drops the scar of a cell under lava and keeps later ones away; `unbury()` on `lava clear` / restore.
- Not seen on screen (build rule): diagnosis from the channel's takes at full resolution, code reading, a Node check of both formulas.

## IN-my1cm2s234-b (premultiply LAST in 7 more shaders, 2026-12-24)
- FR-0021's rule applied to biome-volcanic/plumes, islands/Plumes, landmarks/fx (RuinSmoke), meteors/Trail, moonfall/Crater, hero-struggle/visuals
  and, found on the way, moonfall/Puffs (its colour was premultiplied in the VERTEX shader: now straight colour + coverage `vK`).
- With bloom (linear target, encode = no-op) the output is unchanged; low / medium get darker, softer layers. ClashBall is AdditiveBlending
  (three multiplies by alpha again): the extra `rgb *= a` is kept on purpose so it matches the bloom look.
- Left alone: purely additive glows (`vec4(col * a, 1.0)`: beams, sparks, auroras, AshPuffs' own glow branch) and shaders where only an edge fade is premultiplied
  (hero-forms/Cracks, skybreak/Shell).
- Not seen on screen (build rule): typecheck and code reading only.

## IN-my1nof9w35 / FR-0022 (brake means stop, 2026-12-24)
- `ControlState.brakeHold` (Input.ts; only the agent override sets it, merge() clears it): `PlayerVehicle` never selects reverse while it is on and
  takes the gearbox out of reverse. The normal S / LT / touch pedal still reverses at rest.
- `Agent.ts`: `brake` = brake + brakeHold; new hold axis `reverse` (`reverse S`, `gas -S`, S key pressed at rest); `stop` = the `stopping` latch
  (ended by STARTERS, gas, reverse, hold throttle / moveY, release, mode change, real gas; without ?agent also at 0 km/h: parkHold keeps it).
- Generic modes: `brake` pushes moveY -1 only while `control.active.handoff()` says it rolls forward > 0.5 m/s. Lever vehicles (ships,
  locomotives) keep their lever position: not covered.
- Not driven in the game (build rule): typecheck and code reading only.

## IN-my1o3hw336 / FR-0023 (runaway truck through a queue, 2026-12-24)
- Why `truck convoy` jams: the cruise AI pushes at most ~40 kN, and fleet cars over the active cap (16 on medium) are FROZEN = Fixed bodies, a wall.
- `src/features/trucks/Runaway.ts`: `Runaway` drives an `AiRig` through the tractor's `driveHook` (throttle, lane, yaw and balance written as
  velocities on tractor + trailer, line kept in ABSOLUTE), `shove()` = a box at the bumper (fleet thawed first, `traffic.wake`, `props.topple`, any
  dynamic body < `runawayHeavy` 15 t), `sweepAhead()` 10 Hz (thaw ahead, people, D01 props). Ends in `hit()` (wall rays, sudden loss of half the
  speed, standstill, `burst M`) → 0.14 s → `burst()`. `RunawayHorn` = one voice with Doppler. `spawnQueue` = the `queue N` rows.
- `TrailerRig.armored`: hits neither shear the hitch nor buckle the trailer; the rig's D01 hp is held at ≥ `runawayHp` 600 each step until `hit()`.
- `AiRig.runaway.live` skips the lane pursuit and the 450 m freeze; let go beyond `runawayFar` 900 m. AI rig cap unchanged (1 on low / medium).
- Checked in plain Node (real FleetVehicle / TrailerRig / AiRig / Runaway on Rapier, flat ground, damage and fleet cap stubbed): the convoy jams
  at 53 m, the runaway clears its lane in 10 rows at 13 / 18 / 30 m/s, stays within 0.7 m of its line, bursts at a wall. The harness idea:
  bundle one .ts with `rolldown ./x.ts --platform node`, seconds per run. NOT seen on screen: the one smoke booted without errors but its
  `?fleet=` command never ran (machine at 100 % CPU). Open: how the burst, horn and car blasts look / sound in a take, bumpy or curved roads.

## IN-my1tu2gg40 / FR-0027 (the take ends like its rehearsal, 2026-12-24)
- Why it differed: `--seed` was ONE Math.random stream for the page, so one spark more or a chunk a frame later moved every number after it; staged
  collapse and chain-explosion delays were hashed from registration ids (= streaming order); jobs were cut by real ms.
- `src/core/take.ts` (mine, in T1's folder): while seeded, Math.random = a stream per (n-th scene command, arrivals, tick, `perf.owner`); a scene command
  has its own. `outcomeRng(kind, a, b, c)` = a stream per thing (ABSOLUTE rounded place), live = Math.random: use it for whatever decides which parts
  break. `takeSeeded()` = no real-ms budgets (Tasks.drain ≤ 40 ms per tick, collider streamer, spawn batches).
- Never keep `const r = Math.random` at module level (NpcSystem did: it was never seeded).
- Engine film ticks get their exact length (`1 / per`), `filmAlign()` puts engine.time on a multiple of 600 s. `filming.sync` event = a seeded take starts
  / a teleport arrived: TrafficSim.reseed() (hook in T5's file) respawns ordinary cars. Other ambient systems could listen (people do not).
- `Structure.salt` = name + place, `epoch` = restores (live variety). `broken()` on Collapse / CityDamage feeds `filming/Outcome.ts` (`outcome` command,
  events.json, recorder v8 `--like`).
- Checked: typecheck, a Node check of the streams (extra draws and longer loading change nothing after a sync). NOT filmed: no 10 fps / 30 fps pair
  was compared. First real pair with `--like` tells. Suspects if it says `different`: features with own ms budgets (towns, airports, biomes stream
  by performance.now), roads that load late, clocks a feature counts itself since boot (trains, cranes, signals follow uTime = aligned).

## IN-my2r0bzj45 / FR-0032 (dark streaks standing over a pile-up, 2026-12-25)
- The streaks = V05 fuel lines drawn in the AIR. `FleetDamage.update` dropped `FuelTrail` segments at `v.position.y` whenever the car was
  upright (never checked the ground): a leaking car thrown over the pile drew ribbons up from the road, pinwheels where it tumbled (drops joined
  across < 12 m), every 4th burning segment lit an fx fuel fire up there. Seen in the channel's shots 15–17 (crops at full resolution).
- Rule now: a fuel line lies on the ground. `FuelTrail.drop(id, x, GROUND y, z)`; `lift(id)` = the source is in the air (next drop starts a new
  piece, no segment across); `due(id, x, z)` = ask before a ground probe; a step steeper than 45° between two drops is a gap (`STEEP2`).
  Fleet: one ray down from the tank point against G.WORLD only (`FLEET.leakDrop` 1.4 m of air), only when `due`. Player (`Wreckage.frame`):
  wheel contacts as before + `lift` while airborne. A new dropper must do the same.
- `fuel leaks off|on` (`FuelTrail.leaks`, session only: `FleetDamage.leak` and `Wreckage.startLeak(forced)` gate on it; a tanker still ignites),
  `fuel clear` (`wipe()`: segments gone, leaking chains restart unlit), `fuel` stats, state `vehicle.fuel`, god items `vehicle.fuel.leaks / .clear`
  (all in `src/vehicle/damage2.ts`).
- The long thin dark line along the lane in the same shots is the real fuel line on the road burning to its scorch line: by design, `fuel leaks off` removes it.
- Not seen on screen (build rule): diagnosis from the channel's takes, typecheck and code reading only. Player wheel rays can touch another car's
  roof (line at roof height while driving over wrecks): not handled, rare.

## IN-my2rjlfc46 / FR-0033 (the pile-up ends on its biggest blast, 2026-12-25)
- Why the finale read small: every fleet car dies with its own D01 secondary (reach 7–14 m → fireball 2–4 m, × ∛`physics explosion`), in
  no order, for minutes (burning engines). Nothing made the end bigger than the start.
- `src/features/damage/PileFinale.ts` (owned by `DamageSystem.finale`, ticked from its update): a Set of every vehicle / trailer handle with
  a pushBody; 2 Hz scan (only while ≥ `cars` handles exist) → members = dead (< `fresh` 120 s) or hp < 92 %, slower than 5 m/s, not `spent`
  → densest car → centroid → pile. Auto: ≥ `cars` 20 members, ≥ 2 dead, quiet 5 s (no new member / death) or 30 s after reaching 20 →
  `start()`: hush zone, 3–6 chain blasts far → middle (`pileup.chain`), then the fuel blast (`pileup.finale`, fx.blast with explicit
  fireball and tier, `cookoffs: false`), fx.fuelFire pool, toast, event `pileup.finale {phase}`.
- Fireball = (10 + 1.6 √n) × size × ∛G09 explosion, ≥ 1.5 × the biggest `blast` event fireball of the last 300 s + 1 (ours excluded, reset
  on `filming.sync`, cleanup, full restore, and after each finale), ≤ 60. All in `DAMAGE.finale` (CONFIG.features.damage.finale).
- Hush = the promise "nothing smaller follows": `killHandle` skips the secondary and `runQueue` swallows a queued one (`Queued.veh`) inside
  a zone: vehicles / trailers for `hush` 60 s, every kind for chain + 3 s, only secondaries with reach ≤ `hushMax` 20 (a tanker still
  ruptures). `Destructible.spent` = no fuel: silent kills (spawned wrecks), old wrecks, everything a finale took; restore clears it.
- T8 hook: `BlastOpts.cookoffs` (false = a huge blast queues no small cook-off blasts 1–4 s later). T5 hook: `pileup finale|crash …` →
  `damage pileup …` (`finaleCommand.ts`). `pileup crash N` spawns through `ctx.fleet.spawn` + `driveTo` (cars face the player).
- Commands, state `pileup.finale`, god items Chaos → Vehicles, Codex FR-0033, fragment FR-0033.md, FILMING.md §3 cause line.
- NOT seen on screen (build rule): typecheck + reading only. Open: is 'huge' tier (from 17 m) too much shockwave for a 20-car pile; does
  the channel's pile really reach 20 "hurt and slow" members (else `pileup finale cars 12` or `in S`); `pileup crash` on a bend.
