### ASK-T2 · Giant / tiny player car

**Your own car re-sizes live** under the size ray's "ME" (T2-N10): ×0.1 (a toy car you can lose under a bench) to ×12
(a 50 m monster truck of a coupe). Chassis box, wheels, suspension, ride height and centre of mass scale with it; mass,
engine force, brakes and suspension limits grow ~ s^2.2, so a giant car still accelerates like a car but shoves buses
aside, and a toy car is batted around by anything. The tyres stay on the ground while it grows or shrinks, speed is
kept, and ×1 restores the stock car exactly. Fleet vehicles you drive (`become fleet.<id>`) re-size the same way.
R keeps your size; a new car (garage, Become) starts at ×1.

- `sizeray me 8` · your car grows to ×8 on a spring · `sizeray me 0.2` · toy size · `sizeray me reset` · back to ×1
- `gca.json().features.size.me` · your current size

Scene: `sizeray me 10; wait 3; turbo` (or hold W) · a chase shot of a ×10 coupe flattening the traffic on the boulevard,
then `sizeray me 0.15` mid-drive: the camera dives in after the toy car.
