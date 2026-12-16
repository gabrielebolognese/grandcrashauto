### E03 · Avionics blackout (radome strike)

A lightning bolt into your plane's nose (E03's `nose` failure) kills the avionics for 4 s. The cockpit glass goes dark
and sputters, the flight HUD dies (alerts glitch, engine lamps grey out), the stall warning goes silent (you fly
blind) and weapon locks drop. Then the screens reboot: a backlight flash, red SPD / ALT / HDG / V/S fail flags that
clear one by one, "AVIONICS REBOOT · SELF TEST" and a two-tone chime. In the chase view an electric tear, a dark
scanline vignette and a CRT power-on sweep show it; a power-down whine plays on the strike.

Commands (`gca.do("…")`):
- `blackout [seconds]`: kill your plane's avionics now (default 4, range 0.3–30; a longer one restarts it).
  `blackout off` brings the power back at once. Only while flying a plane.
- `gca.json().features['planes.blackout']` = seconds left (0 = normal). God menu: Chaos → Planes → Avionics blackout.

Scene (cockpit blackout in a storm, ~12 s):
`weather storm; time 19:10; fly airliner agl 900 speed 140; wait 2; cam cockpit; wait 2; lightning strike plane nose nowarn; blackout 4; wait 6`.
Chase variant (the HUD dying on screen): the same with `cam chase`, plus `weapon homing; trigger alt 3` started just
before the strike, so the lock box disappears mid-lock.
