### P04 · The plane you leave keeps its damage (G03 hand-over)

When you leave a plane in the air (Become anything else, `become plane.<other>` / the flight HUD's plane picker /
`switch <type>` mid-air, or `board` another sky plane), the sky now takes over **the real airframe you flew**, not a
fresh copy: torn wingtips and half wings stay off, broken joints stay broken, charred skin stays black, burning engines
keep their own fire and smoke (no new blast). It becomes a pilotless sky plane (G03's ghost: it
noses over and spirals down, `ghost watch` follows it). Its stand at the airport gets a fresh plane of the type at once.
Pieces it shed before (a falling wingtip, a torn-off engine) keep falling and burning. A mid-air swap no longer wipes the
smoke and fires around you. Only an intact plane in the air (> 6 m up, and > 20 m/s or > 50 m up) with leave-behind on
(`ghost on`, the default); a crashed / split plane, one on the ground, or `ghost off` re-parks as before. Teleports and
`fly …` set-ups never leave one behind.

Filmable scene ("it limps away burning"): `become plane.jumbo agl 2200; wait 2; engine 1; wait 1; engine 4; wing left far;
wait 3; become foot; wait 1; ghost watch; wait 30` (you skydive; the jumbo with two burning engines and a missing
wingtip noses over and spirals into the ground, the director following it down). Side by side:
`become plane.airliner agl 1500; wait 2; engine 2; wing right far; wait 2; become plane.viper; wait 10` (the burning,
clipped airliner peels off your left wing).
