### V05 · Blown tyres (blast waves pop them)

**Blown tyres.** When the pressure wave of a huge blast (within 250 m) or a nuke (within 1.5 km) reaches your car, it
bursts the glass, dents the roof and now also **pops the tyres facing the blast**: one tyre, or two for a nuke or a
close huge blast, a beat apart. Each one goes BANG with a hiss of escaping air, a pale puff and a spray of black rubber
shreds. The corner drops onto the rim: that wheel is drawn squashed, its radius shrinks by 20 % and its grip falls to
40 %. The dragging rim pulls the car toward that side (with a twitch at the moment it blows), the carcass thumps once
per wheel turn, and on asphalt or concrete the bare rim throws a fan of sparks with a scrape sound (more once the rubber
has shredded, after ~2 s). Steer against the pull. R / RESET / ↺ repairs everything. The tyres of a parked car pop too.
The event `vehicle.tyre {wheel, position, cause, flat}` fires for every burst.

Commands (`gca.do("…")`):
- `wreck tyre fl|fr|rl|rr` — burst one tyre (front-left, front-right, rear-left, rear-right). Alias: `tyre fl`.
- `wreck tyre front|rear|left|right|all` — burst a pair, or all four.
- `wreck tyre random [n]` — burst n random intact tyres (default 1).
- `wreck fix` — repair the whole car in place (tyres, zones, panels, wheels, glass, dents; see V05 · Damage 2.0).
- `wreck stats` — JSON with `flatTyres` (bit mask) and the Damage 2.0 zones; also `gca.json().features["vehicle.tyres"]` → `{flat: "FL RR"}`.
- God menu: Chaos → Vehicles → **Blow two of my tyres**.

Scene (a huge blast ahead pops the front tyres, the car limps on its rims in a shower of sparks, ~10 s):
`day; weather clear; car; teleport highway; wait 2; gas 9; wait 2; blast huge ahead 170; wait 7`.
On demand at speed: `car; teleport highway; gas 8; wait 3; wreck tyre fl; wait 4`.
