### ASK-T2-mxrcnaro · Walk and fly on pocket planets

**Step out of the car and walk round a tiny planet.** On a pocket planet (T2-N14) the player on foot and Kestrel the
hero both take the planet's radial "up": walk / run along the curve, jump along up, gravity pulls toward the core,
the body stands on the sphere and the camera keeps the planet under your feet on whatever side you are. Walk 1.5 km on
Pebble and you are back where you started. Kestrel walks, jumps, holds Space to take off, flies in the planet's frame
(W toward where you look, Space / Ctrl up and down along the planet's up), lands with Ctrl, smashes through houses and
dives into superhero landings anywhere on the sphere (E / Q in the air = meteor dive toward the core). On **Twin's moon**
the pull is 0.6 g: you bound like an astronaut. Ragdolls (run over, blown up, falls > 25 m/s) fall toward the core and
lie on the sphere, and the player gets up from there along the planet's up.

How to try: `planet pebble`, then `become foot` (or `become hero`); god menu Become → On foot / Kestrel while on a
planet. Back on Earth (`planet leave`) everything is world-up again.

Commands (all existing): `planet pebble|town|twin` · `become foot` · `become hero` · `planet leave`. On a planet
`hero fly n|e|s|w|deg [speed N] [agl N]` flies a great circle around it (holding `agl` over the surface) and `hero land`
dives toward the core into a superhero landing.

Filmable scene: `planet pebble; wait 6; become hero; wait 1; hero fly e speed 60 agl 25; wait 25; hero land` (Kestrel
laps the whole planet low over the houses, then meteors into the ground). On foot: `planet twin; wait 6; become foot`
and walk: the horizon curves away a few hundred metres ahead.
