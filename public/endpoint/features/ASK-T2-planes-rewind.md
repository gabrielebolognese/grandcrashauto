### ASK-T2 · Planes rewind whole

Rewind (T2-N05) now knows your plane exactly: pose, velocity, throttle, gear, flaps, engines alive and afterburner
come back at the cursor. A plane that broke up, crashed, lost a part or blew an engine AFTER the cursor is rebuilt
whole at the recorded pose the moment you scrub across the crash (the wreck, its pieces and their fires never
happened); release = it flies on from there with its recorded speed. Engines already dead at the cursor stay dead.

Commands (all existing): `become plane.airliner; wait 3; split; wait 2; rewind 4` — the airliner splits,
then rebuilds whole in the air and flies on. Event `planes.rewound {type}` fires on every rebuild.

Filmable scene: a jumbo over the city, `split`, let the two halves fall 3 s, `rewind 5`: the halves dissolve
and the whole jumbo is back in the sky, engines spooled, cruising on.
