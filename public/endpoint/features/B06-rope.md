### B06-rope · Jungle ravines & rope bridges

What it is: **the jungle (B06, ring 1, south across the Halcyon Sea) is cut by deep RAVINES, and most of them carry a
ROPE BRIDGE** you can drive across, walk, shoot down or blow off its gate. Generated with the world (same seed, same
ravines and bridges), streamed in within ~1.5 km of you. (Since this version the jungle also exists in every world:
before, some seeds had no jungle site at all and `biome go jungle` failed.)

- **Ravines**: about one per 1.5 km cell of jungle, 520–840 m long with a gentle S-bend, 70–190 m across at the rims,
  34–72 m deep: steep upper walls, a flat creek floor, tapering out at both ends. Never near a river, a coast or the
  city. Driving off-road through the jungle you can fall into one.
- **Rope bridges**: 60–220 m of verlet hemp and weathered planks (a few missing) across the middle of a ravine, a
  timber gate at each end (two posts, a lintel with a sign, guy ropes to stakes, landing planks) and paper lanterns
  swinging under the hand ropes (they glow gold at night). The deck **sags into a V under your car** and sways; below
  ~40 km/h it is calm, faster and **planks pop off under the wheels**. A truck heavier than ~9 t (monster truck, tank)
  **frays the ropes until they snap**. **Shoot a rope** (any gun aimed at a rope or its hand rope, or a hit on the
  deck): two hits and that side lets go, the deck flips and hangs from the other rope; both ropes = the two halves
  swing down into the ravine, **slap against the walls** (dust, splinters) and **planks rain** into the gorge; your car
  goes with them (slow-mo when you are on or near it). **Blow a gate** (rocket, bomb, `ropebridge drop`) and the whole
  span drops from that side and hangs down the far wall. Everything comes back with Tab → World → Restore destruction.

Commands:
- `ropebridge` · the nearest rope bridge: distance, bearing, span, drop, absolute x z, state.
- `ropebridge go` · your car 26 m before a gate, facing the span (from anywhere: it finds the jungle first).
- `ropebridge walk` · on foot at the gate (the planks bob under every step).
- `ropebridge cut` / `ropebridge cut left|right` · snap both ropes in the middle / one side (the deck flips).
- `ropebridge drop` / `ropebridge drop near` · blow the far gate / the one nearest to you: the span swings down.
- `ropebridge list` · the built bridges around you · `ropebridge stats` · streamer + site search counters.
- `ravine` / `ravine go` · the nearest jungle ravine (length, width, depth) / stand on its rim looking down its length.
- Teleport → Places → **Rope bridge** (place id `jungle.ropebridge`); God → World → Jungle: drive onto a rope bridge,
  cut the nearest one, blow its far gate. `gca.json().features.jungle` = { bridges, broken, keys, showcase, sites }.

Filmable scene ("Halfway across"): `time 16:00; weather clear; ropebridge go; wait 2; gas 7 0.45; wait 5; ropebridge cut; cam director; wait 8`
— the car rolls onto the sagging planks, the ropes snap under it and both halves swing down into the ravine with the
car, planks raining after it. Night version: `time 22:30` (the lanterns glow gold along the hand ropes as they fall).
