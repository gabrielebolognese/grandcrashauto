### S09 · Live SAM sites (base air defence)

The air-defence turrets of the military bases are live: each one keeps its rounds (a quad = 4, reloading one at a time)
and shoots real surface-to-air missiles at sky-traffic planes within 6 km (one SAM per plane; it comes back for
survivors after 20 s). Once you attack a base, its turrets shoot at YOU too, whatever you drive or fly: the SAM pops
straight up out of the tube in a cloud of booster smoke, pitches over and curls after you ("🚨 SAM LAUNCH" warning +
vibration). They are heat-seekers: flares (H / pad SPECIAL2 / phone FLARES in a jet) decoy them, a lit afterburner
draws them. A hit on an airliner breaks its parts like any missile (engines on fire, wings off).

Commands (`gca.do("…")`):
- `sam` (alias `sams`): list the live sites (rounds, HOSTILE, distance) and the SAMs in flight.
- `sam here`: a hostile quad site 1.2 km in front of the camera (shoots at you within 6 km). `sam here calm` = sky
  planes only. `sam off` removes it.
- `gca.json().features.sam` = `{ sites, inFlight, atPlayer, fired }`.

Scene (flares vs SAMs, ~14 s): `fly viper agl 600 speed 260; wait 2; sam here; wait 3; cam chase; wait 3; flares; wait 4; sam off`.
Sky-traffic version: `traffic density 3; sam here calm; wait 10` near the home airport: airliners on approach get
picked off one by one.
