### V05 · Engine stall (lightning hits your car)

**Engine stall.** When lightning strikes the player car (E03, first hit) the engine dies for ~3 s: the lamps blaze with
the surge and go dark, blue arcs crawl over the paint and the tyres spit sparks into the road, the rpm needle falls to
zero, the engine sound dies with two coughs and the HUD speedometer flickers with the car's electrics. The gas does
nothing (no turbo either) and the car coasts down hard; brakes and steering still work. In the last half second the
starter cranks it over (the lamps dim on every stroke), then it catches: a rev blip, a black cough and a flame pop out
of the exhaust, and the lamps surge back. A second strike while stalled re-arcs it and extends the stall; a second hit
within 20 s still blows the car up (E03).

Commands (`gca.do("…")`):
- `stall [seconds]` — kill the engine now (default 3 s, max 30): the same stall the lightning causes, with the jolt.
- `stall off` — crank it back to life now (the engine catches ~0.5 s later).
- `stall status` — `{stalled, lamp, rpm}`; also `gca.json().features["vehicle.stall"]`.
- God menu: Chaos → Lightning → **Stall my engine (3 s)**.

Scene (night storm, the car dies under you, ~10 s):
`car; time 21:30; weather storm; cam chase; gas 9; wait 3; stall 3; wait 6`.
With the real bolt: `car; time 21:30; weather storm; gas 9; wait 3; lightning strike car; wait 6`.
