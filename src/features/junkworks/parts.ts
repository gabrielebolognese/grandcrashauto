import { JGeo, CH_GLASS, CH_GLOW, type PartMesh } from './geo';

/**
 * T6-N15 · The Junkworks part shelf: 42 original parts. Sizes are grid cells (0.5 m) of the part's collider box in its
 * own frame (x = right, y = up, z = forward); a placed part's box is that rotated by one of the 24 cube rotations.
 * Directional parts push / face local +Z (jets, rockets, propellers, rams), wings lift along +Y, wheels / saws spin
 * about X. `bolt` = how much contact impulse (N·s) the bolts take before the part tears off.
 */

export type PartCat = 'frame' | 'wheels' | 'motion' | 'weapons' | 'body' | 'fun';
export type PartKind =
  | 'frame' | 'wheel' | 'track' | 'jet' | 'rocket' | 'prop' | 'wing' | 'spoiler' | 'engine' | 'saw' | 'ram' | 'ball' | 'boom'
  | 'gun' | 'plow' | 'spikes' | 'shell' | 'armour' | 'tank' | 'seat' | 'light' | 'horn' | 'balloon' | 'magnet' | 'chute' | 'flag';

export interface PartDef {
  id: string;
  name: string;
  cat: PartCat;
  kind: PartKind;
  icon: string;
  /** Collider box in cells (x, y, z), unrotated. */
  size: [number, number, number];
  mass: number;
  /** Bolt strength (N·s). */
  bolt: number;
  blurb: string;
  /** wheels: radius (m), grip multiplier, style for the instanced look. */
  radius?: number;
  grip?: number;
  style?: 'slick' | 'road' | 'knobby' | 'spiked' | 'monster' | 'mining';
  /** jets / rockets / props: thrust (N). engines: extra torque (Nm) and top speed (km/h). */
  thrust?: number;
  torque?: number;
  topKmh?: number;
  /** wings: area (m²). */
  area?: number;
  /** horn pitch (Hz). */
  pitch?: number;
  look(g: JGeo, hx: number, hy: number, hz: number): void;
}

export const CAT_LABEL: Record<PartCat, string> = { frame: 'Frame', wheels: 'Wheels', motion: 'Motion', weapons: 'Weapons', body: 'Body', fun: 'Fun' };
export const CATS: PartCat[] = ['frame', 'wheels', 'motion', 'weapons', 'body', 'fun'];

const C = {
  yellow: 0xf2b233, yellowD: 0xc88a1c, steel: 0x9aa3ad, steelD: 0x5f6670, dark: 0x2b2d33, rubber: 0x1f2024, rust: 0xa8552e,
  coral: 0xff7a6b, peach: 0xffb38a, mint: 0x9ee0c8, aqua: 0x5cc8d6, lilac: 0xb8a6e8, butter: 0xffe39a, cream: 0xfff4e0,
  red: 0xd8423a, white: 0xf2f2ee, chrome: 0xd9dde2, olive: 0x6f7d4a, wood: 0x9b6b43, blue: 0x3d6fd1, orange: 0xff8a2a,
  glow: 0xfff1b0, fire: 0xff7a2a, neon: 0x7ff0ff,
};

// ── shared look helpers ──
function girder(g: JGeo, hx: number, hy: number, hz: number, color = C.yellow): void {
  const t = Math.min(hx, hy) * 0.32;
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) g.box(sx * (hx - t), sy * (hy - t), 0, t, t, hz, color);
  const bays = Math.max(1, Math.round(hz / 0.5));
  for (let k = 0; k <= bays; k++) {
    const z = -hz + (2 * hz * k) / bays;
    g.box(0, hy - t, z, hx, t * 0.6, t * 0.6, C.yellowD);
    g.box(0, -hy + t, z, hx, t * 0.6, t * 0.6, C.yellowD);
    if (k < bays) {
      const z1 = -hz + (2 * hz * (k + 1)) / bays;
      const f = k & 1 ? 1 : -1;
      g.beam(hx - t, -hy * f, z, hx - t, hy * f, z1, t * 0.9, C.yellowD);
      g.beam(-hx + t, hy * f, z, -hx + t, -hy * f, z1, t * 0.9, C.yellowD);
    }
  }
}

function bolts(g: JGeo, hx: number, hy: number, hz: number): void {
  const r = Math.min(hx, hz) * 0.12;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.cyl(sx * hx * 0.75, hy + r * 0.3, sz * hz * 0.75, r, r * 0.4, C.chrome, 8, 0, 0, 0, Math.PI / 2);
}

/** A wheel about X at the origin: radius r, half width hw. Also used (r = 1) as the instanced wheel geometry. */
export function wheelLook(g: JGeo, r: number, hw: number, style: NonNullable<PartDef['style']>): void {
  const tyre = style === 'slick' ? C.rubber : C.dark;
  g.cyl(0, 0, 0, r, hw, tyre, 16);
  // sidewall bead + rim
  const rim = style === 'monster' || style === 'mining' ? C.yellow : style === 'slick' ? C.coral : C.chrome;
  const rr = r * (style === 'mining' ? 0.5 : style === 'monster' ? 0.55 : 0.62);
  g.cyl(0, 0, 0, rr, hw * 1.04, rim, 12);
  g.cyl(0, 0, 0, rr * 0.35, hw * 1.12, C.steelD, 8);
  // lugs on the hub
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2;
    g.box(0, Math.sin(a) * rr * 0.6, Math.cos(a) * rr * 0.6, hw * 1.1, rr * 0.07, rr * 0.07, C.steelD);
  }
  // tread
  const lugs = style === 'slick' ? 0 : style === 'road' ? 14 : style === 'mining' ? 18 : 16;
  for (let k = 0; k < lugs; k++) {
    const a = (k / lugs) * Math.PI * 2;
    const y = Math.sin(a) * r, z = Math.cos(a) * r;
    const d = style === 'road' ? 0.03 : style === 'mining' ? 0.1 : 0.07;
    if (style === 'spiked') {
      g.cone(0, y * 1.02, z * 1.02, r * 0.08, r * 0.12, C.chrome, 0, -Math.atan2(y, z) + 0, 0, 0);
    } else {
      g.box(0, y, z, hw * (k & 1 ? 0.9 : 0.6), r * d, r * 0.09, C.rubber, 0, -a + Math.PI / 2, 0, 0);
    }
  }
}

function trackLook(g: JGeo, hx: number, hy: number, hz: number): void {
  const r = hy * 0.92;
  g.box(0, 0, 0, hx * 0.7, hy * 0.6, hz - r, C.steelD);
  for (const s of [-1, 1]) g.cyl(0, 0, s * (hz - r), r * 0.8, hx * 0.75, C.yellowD, 12);
  const n = Math.round(hz * 6);
  for (let k = 0; k < n; k++) {
    const z = -hz + r + ((2 * (hz - r)) * (k + 0.5)) / n;
    g.box(0, hy - 0.04, z, hx, 0.05, 0.07, C.rubber);
    g.box(0, -hy + 0.04, z, hx, 0.05, 0.07, C.rubber);
  }
  for (const s of [-1, 1]) for (let k = 0; k < 6; k++) {
    const a = (k / 5) * Math.PI;
    g.box(0, Math.cos(a) * hy, s * (hz - r + Math.sin(a) * r), hx, 0.05, 0.08, C.rubber, 0, -a * s, 0, 0);
  }
  for (let k = 0; k < Math.max(2, Math.round(hz)); k++) g.cyl(0, -hy * 0.45, -hz + r + k * ((2 * (hz - r)) / Math.max(1, Math.round(hz) - 1)), hy * 0.32, hx * 0.8, C.steel, 8);
}

function jetLook(g: JGeo, hx: number, hy: number, hz: number): void {
  const r = Math.min(hx, hy) * 0.92;
  g.cyl(0, 0, 0.1, r, hz * 0.8, C.steel, 16, 0, Math.PI / 2, 0);
  g.ring(0, 0, hz * 0.85, r * 0.95, C.chrome, 0, 0, Math.PI / 2, 0);
  g.cyl(0, 0, hz * 0.82, r * 0.82, 0.03, C.dark, 16, 0, Math.PI / 2, 0);
  g.cone(0, 0, hz * 0.75, r * 0.3, 0.2, C.chrome);
  for (let k = 0; k < 8; k++) g.box(0, 0, hz * 0.84, r * 0.78, 0.03, 0.02, C.steelD, 0, 0, 0, (k / 8) * Math.PI);
  g.cyl(0, 0, -hz * 0.85, r * 0.7, hz * 0.15, C.steelD, 12, 0, Math.PI / 2, 0);
  g.cyl(0, 0, -hz * 0.98, r * 0.5, 0.04, C.fire, 12, CH_GLOW, 0, Math.PI / 2, 0);
  g.box(0, r * 0.95, 0, 0.08, 0.12, hz * 0.4, C.coral);
}

function rocketLook(g: JGeo, hx: number, hy: number, hz: number): void {
  const r = Math.min(hx, hy) * 0.85;
  g.cyl(0, 0, -0.1, r, hz * 0.7, C.white, 16, 0, Math.PI / 2, 0);
  g.cone(0, 0, hz * 0.82, r, hz * 0.18, C.red);
  for (let k = 0; k < 3; k++) g.cyl(0, 0, -hz * 0.5 + k * hz * 0.35, r * 1.02, 0.05, k === 1 ? C.butter : C.red, 16, 0, Math.PI / 2, 0);
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
    g.box(Math.cos(a) * r * 1.2, Math.sin(a) * r * 1.2, -hz * 0.7, 0.03, r * 0.45, hz * 0.22, C.red, 0, 0, 0, a + Math.PI / 2);
  }
  g.cone(0, 0, -hz * 0.9, r * 0.75, hz * 0.12, C.steelD, 0, Math.PI, 0, 0);
  g.cyl(0, 0, -hz * 0.99, r * 0.55, 0.02, C.fire, 12, CH_GLOW, 0, Math.PI / 2, 0);
}

function propLook(g: JGeo, hx: number, hy: number, hz: number): void {
  const r = Math.min(hx, hy) * 0.95;
  g.ring(0, 0, 0, r, C.steelD, 0, 0, Math.PI / 2, 0);
  for (const s of [-1, 1]) g.box(s * r * 0.5, 0, -hz * 0.2, r * 0.44, 0.09, 0.05, C.wood, 0, 0.35 * s, 0, 0);
  for (const s of [-1, 1]) g.box(0, s * r * 0.5, -hz * 0.2, 0.09, r * 0.44, 0.05, C.wood, 0, 0, 0.35 * s, 0);
  g.cone(0, 0, hz * 0.4, 0.22, 0.25, C.coral);
  g.cyl(0, 0, -hz * 0.5, 0.25, hz * 0.4, C.dark, 12, 0, Math.PI / 2, 0);
  g.box(0, -r * 0.55, -hz * 0.5, 0.06, r * 0.45, 0.06, C.steelD);
}

function wingLook(g: JGeo, hx: number, hy: number, hz: number, color: number): void {
  const t = Math.min(hy, 0.12);
  g.box(0, 0, hz * 0.15, hx, t, hz * 0.7, color);
  g.box(0, t * 0.4, hz * 0.85, hx, t * 0.8, hz * 0.1, color);
  g.box(0, -t * 0.2, -hz * 0.75, hx, t * 0.5, hz * 0.2, C.white);
  for (const s of [-1, 1]) g.box(s * hx * 0.98, t * 2, 0, 0.03, t * 3, hz * 0.8, C.coral);
  g.box(hx * 0.95, t * 1.2, hz * 0.3, 0.05, 0.05, 0.05, C.red, CH_GLOW);
  g.box(-hx * 0.95, t * 1.2, hz * 0.3, 0.05, 0.05, 0.05, 0x55ff88, CH_GLOW);
}

function shell(g: JGeo, hx: number, hy: number, hz: number, paint: number, roof: number, win: number): void {
  // a body shell: lower box, upper with a band of windows, a roof
  g.box(0, -hy * 0.45, 0, hx, hy * 0.55, hz, paint);
  g.box(0, hy * 0.42, 0, hx * 0.97, hy * 0.38, hz * 0.97, paint);
  g.box(0, hy * 0.95, 0, hx * 0.92, hy * 0.05, hz * 0.95, roof);
  const n = Math.max(2, Math.round(hz / 0.7));
  for (let k = 0; k < n; k++) {
    const z = -hz * 0.9 + (1.8 * hz * (k + 0.5)) / n;
    for (const s of [-1, 1]) g.box(s * hx * 0.98, hy * 0.42, z, 0.02, hy * 0.26, (hz * 0.8) / n, win, CH_GLASS);
  }
  g.box(0, hy * 0.42, hz * 0.98, hx * 0.85, hy * 0.28, 0.02, win, CH_GLASS);
  g.box(0, hy * 0.42, -hz * 0.98, hx * 0.85, hy * 0.28, 0.02, win, CH_GLASS);
  for (const s of [-1, 1]) {
    g.box(s * hx * 0.7, -hy * 0.35, hz, hx * 0.18, hy * 0.08, 0.03, C.glow, CH_GLOW);
    g.box(s * hx * 0.7, -hy * 0.35, -hz, hx * 0.18, hy * 0.08, 0.03, C.red, CH_GLOW);
  }
  g.box(0, -hy * 0.92, 0, hx * 1.01, hy * 0.06, hz * 1.005, C.dark);
}

// ── the shelf ──
const P: PartDef[] = [];
const add = (d: PartDef) => P.push(d);

// FRAME
add({ id: 'girder1', name: 'Girder 1 m', cat: 'frame', kind: 'frame', icon: '▬', size: [1, 1, 2], mass: 45, bolt: 26000, blurb: 'A short lattice girder: the bones of everything.', look: (g, x, y, z) => girder(g, x, y, z) });
add({ id: 'girder2', name: 'Girder 2 m', cat: 'frame', kind: 'frame', icon: '▬', size: [1, 1, 4], mass: 80, bolt: 30000, blurb: 'Two metres of yellow lattice.', look: (g, x, y, z) => girder(g, x, y, z) });
add({ id: 'girder4', name: 'Girder 4 m', cat: 'frame', kind: 'frame', icon: '━', size: [1, 1, 8], mass: 150, bolt: 34000, blurb: 'The long one. Chassis rails, booms, outriggers.', look: (g, x, y, z) => girder(g, x, y, z) });
add({ id: 'ibeam', name: 'I-beam 3 m', cat: 'frame', kind: 'frame', icon: 'I', size: [1, 1, 6], mass: 260, bolt: 42000, blurb: 'Solid rolled steel: heavy and very hard to tear off.', look: (g, hx, hy, hz) => { g.box(0, hy * 0.82, 0, hx, hy * 0.18, hz, C.rust); g.box(0, -hy * 0.82, 0, hx, hy * 0.18, hz, C.rust); g.box(0, 0, 0, hx * 0.2, hy * 0.7, hz, C.rust); } });
add({ id: 'plate', name: 'Deck plate 2×2', cat: 'frame', kind: 'frame', icon: '■', size: [4, 1, 4], mass: 170, bolt: 36000, blurb: 'Chequered deck plate: a floor to bolt things on.', look: (g, hx, hy, hz) => { g.box(0, 0, 0, hx, hy * 0.5, hz, C.steel); for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) if ((i + j) & 1) g.box(i * hx * 0.27, hy * 0.52, j * hz * 0.27, 0.05, 0.02, 0.12, C.steelD, 0, (i & 1) * 1.57, 0); bolts(g, hx, hy * 0.5, hz); } });
add({ id: 'deck', name: 'Long deck 2×4', cat: 'frame', kind: 'frame', icon: '▭', size: [4, 1, 8], mass: 320, bolt: 40000, blurb: 'A flatbed: the chassis of most good ideas.', look: (g, hx, hy, hz) => { g.box(0, 0, 0, hx, hy * 0.5, hz, C.wood); for (let k = -4; k <= 4; k++) g.box(0, hy * 0.52, k * hz * 0.22, hx, 0.02, 0.03, C.rust); for (const s of [-1, 1]) g.box(s * hx * 0.95, -hy * 0.2, 0, hx * 0.06, hy * 0.6, hz, C.yellow); } });
add({ id: 'ballast', name: 'Ballast block', cat: 'frame', kind: 'frame', icon: '◼', size: [2, 1, 2], mass: 900, bolt: 60000, blurb: 'Nine hundred kilos of cast iron. Low = stable, high = hilarious.', look: (g, hx, hy, hz) => { g.box(0, 0, 0, hx, hy, hz, C.dark); g.box(0, hy * 1.02, 0, hx * 0.6, 0.03, hz * 0.6, C.butter); } });
add({ id: 'cage', name: 'Roll cage', cat: 'frame', kind: 'frame', icon: '⌂', size: [4, 3, 4], mass: 110, bolt: 30000, blurb: 'Tubes around the seat. Looks safe. Is not.', look: (g, hx, hy, hz) => { const t = 0.09; for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(sx * (hx - t), 0, sz * (hz - t), t, hy, t, C.coral); for (const sz of [-1, 1]) g.box(0, hy - t, sz * (hz - t), hx, t, t, C.coral); for (const sx of [-1, 1]) g.box(sx * (hx - t), hy - t, 0, t, t, hz, C.coral); g.beam(-hx + t, -hy, -hz + t, hx - t, hy, -hz + t, t * 1.6, C.coral); } });

// WHEELS
const wheel = (id: string, name: string, d: number, cells: [number, number, number], mass: number, bolt: number, grip: number, style: NonNullable<PartDef['style']>, blurb: string) =>
  add({ id, name, cat: 'wheels', kind: 'wheel', icon: '◉', size: cells, mass, bolt, radius: d / 2, grip, style, blurb, look: (g, hx) => wheelLook(g, d / 2, hx * 0.9, style) });
wheel('kart', 'Kart wheel', 0.5, [1, 1, 1], 12, 14000, 1.15, 'slick', 'Tiny, grippy, screams at 200 km/h.');
wheel('road', 'Road wheel', 0.7, [1, 2, 2], 22, 18000, 1.05, 'road', 'A normal car wheel. The only normal thing here.');
wheel('offroad', 'Off-road wheel', 1.0, [1, 2, 2], 40, 22000, 1.1, 'knobby', 'Knobbly tyre for dirt, kerbs and other people\'s cars.');
wheel('spiked', 'Spiked wheel', 1.0, [1, 2, 2], 55, 22000, 1.3, 'spiked', 'Steel spikes: grips walls of ice and shreds bumpers.');
wheel('monster', 'Monster tyre', 1.8, [2, 4, 4], 180, 32000, 1.15, 'monster', 'Drive over things instead of around them.');
wheel('mining', 'Mining tyre', 3.0, [4, 6, 6], 900, 52000, 1.2, 'mining', 'Six metres tall... no, three. Still taller than a bus.');
add({ id: 'track4', name: 'Track 4 m', cat: 'wheels', kind: 'track', icon: '▤', size: [2, 2, 8], mass: 700, bolt: 50000, blurb: 'A crawler track: 4 wheel rays, skid steering when nothing else steers.', grip: 1.25, radius: 0.45, look: trackLook });
add({ id: 'track8', name: 'Track 8 m', cat: 'wheels', kind: 'track', icon: '▥', size: [2, 2, 16], mass: 1300, bolt: 70000, blurb: 'The long track: tanks, sofas, cathedrals.', grip: 1.3, radius: 0.45, look: trackLook });

// MOTION
add({ id: 'jet', name: 'Jet engine', cat: 'motion', kind: 'jet', icon: '✈', size: [2, 2, 4], mass: 650, bolt: 26000, thrust: 45000, blurb: '45 kN turbojet with an afterburner. Shift lights it.', look: jetLook });
add({ id: 'rocket', name: 'Rocket booster', cat: 'motion', kind: 'rocket', icon: '🚀', size: [2, 2, 4], mass: 320, bolt: 22000, thrust: 90000, blurb: '90 kN for 12 seconds. Refills on reset. Tears off and flies by itself.', look: rocketLook });
add({ id: 'prop', name: 'Propeller', cat: 'motion', kind: 'prop', icon: '✣', size: [4, 4, 1], mass: 140, bolt: 16000, thrust: 20000, blurb: 'A 2 m wooden prop on a buzzing motor. Works in water too.', look: propLook });
add({ id: 'wing', name: 'Wing 4 m', cat: 'motion', kind: 'wing', icon: '◇', size: [8, 1, 3], mass: 160, bolt: 15000, area: 6, blurb: 'Lift ∝ speed². Enough speed and the whole thing hops.', look: (g, x, y, z) => wingLook(g, x, y, z, C.white) });
add({ id: 'winglet', name: 'Winglet 2 m', cat: 'motion', kind: 'wing', icon: '◇', size: [4, 1, 2], mass: 60, bolt: 11000, area: 2, blurb: 'A small wing: steady the tail, or a nose.', look: (g, x, y, z) => wingLook(g, x, y, z, C.aqua) });
add({ id: 'spoiler', name: 'Spoiler', cat: 'motion', kind: 'spoiler', icon: '⊓', size: [4, 2, 2], mass: 35, bolt: 12000, blurb: 'Pushes the tail down at speed.', look: (g, hx, hy, hz) => { g.box(0, hy * 0.7, 0, hx, 0.05, hz * 0.8, C.coral, 0, -0.15, 0, 0); for (const s of [-1, 1]) g.box(s * hx * 0.6, 0, 0, 0.04, hy * 0.7, hz * 0.3, C.dark); for (const s of [-1, 1]) g.box(s * hx, hy * 0.7, 0, 0.02, hy * 0.25, hz * 0.8, C.coral); } });
add({ id: 'v8', name: 'V8 block', cat: 'motion', kind: 'engine', icon: '⚙', size: [2, 2, 2], mass: 260, bolt: 30000, torque: 700, topKmh: 40, blurb: '+700 Nm of chrome and noise.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.2, 0, hx * 0.7, hy * 0.6, hz * 0.9, C.red); for (const s of [-1, 1]) g.box(s * hx * 0.6, hy * 0.35, 0, hx * 0.25, hy * 0.2, hz * 0.85, C.chrome, 0, 0, 0, s * 0.6); g.cyl(0, hy * 0.75, 0, hy * 0.25, 0.08, C.chrome, 12, 0, 0, 0, Math.PI / 2); g.box(0, hy * 0.62, 0, 0.12, 0.12, 0.12, C.dark); for (let k = -2; k <= 2; k++) for (const s of [-1, 1]) g.cyl(s * hx * 0.85, hy * 0.2, k * hz * 0.3, 0.06, 0.12, C.steelD, 8, 0, 0, 0, s * 0.6); } });
add({ id: 'diesel', name: 'Diesel lump', cat: 'motion', kind: 'engine', icon: '⛭', size: [4, 3, 4], mass: 800, bolt: 40000, torque: 2200, topKmh: 10, blurb: '+2 200 Nm: pulls a building, slowly.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.15, 0, hx * 0.85, hy * 0.75, hz * 0.9, C.olive); g.box(0, hy * 0.7, -hz * 0.3, hx * 0.5, hy * 0.15, hz * 0.4, C.dark); g.cyl(hx * 0.5, hy * 0.9, hz * 0.4, 0.1, hy * 0.3, C.steelD, 8, 0, 0, 0, Math.PI / 2); g.cyl(hx * 0.5, hy * 1.2, hz * 0.4, 0.11, 0.02, C.dark, 8, 0, 0, 0, Math.PI / 2); for (let k = 0; k < 6; k++) g.box(0, hy * 0.62, -hz * 0.75 + k * hz * 0.3, hx * 0.86, 0.02, 0.05, C.steelD); } });
add({ id: 'motor', name: 'Electric motor', cat: 'motion', kind: 'engine', icon: '⚡', size: [2, 1, 2], mass: 110, bolt: 24000, torque: 450, topKmh: 30, blurb: '+450 Nm, silent, glows a little.', look: (g, hx, hy, hz) => { g.cyl(0, 0, 0, hy * 0.9, hx * 0.8, C.blue, 16); g.cyl(0, 0, 0, hy * 0.95, hx * 0.05, C.neon, 16, CH_GLOW); g.box(0, -hy * 0.85, 0, hx * 0.7, hy * 0.12, hz * 0.8, C.steelD); } });

// WEAPONS
add({ id: 'saw', name: 'Saw blade 2 m', cat: 'weapons', kind: 'saw', icon: '✺', size: [1, 4, 4], mass: 200, bolt: 24000, blurb: 'A spinning 2 m blade: cuts props, splits cars it touches fast enough.', look: (g, hx, hy, hz) => { const r = Math.min(hy, hz) * 0.95; g.cyl(0, 0, 0, r * 0.88, 0.03, C.chrome, 16); for (let k = 0; k < 16; k++) { const a = (k / 16) * Math.PI * 2; g.box(0, Math.sin(a) * r * 0.94, Math.cos(a) * r * 0.94, 0.035, r * 0.08, r * 0.08, C.steel, 0, -a + 0.785, 0, 0); } g.cyl(0, 0, 0, r * 0.2, hx * 0.9, C.orange, 12); g.box(-hx * 0.6, -r * 0.5, 0, hx * 0.3, r * 0.5, 0.12, C.yellowD); } });
add({ id: 'ram', name: 'Spiked ram', cat: 'weapons', kind: 'ram', icon: '➤', size: [2, 2, 4], mass: 600, bolt: 60000, blurb: 'A battering ram with spikes: double impact on whatever it meets.', look: (g, hx, hy, hz) => { g.box(0, 0, -hz * 0.3, hx * 0.6, hy * 0.6, hz * 0.7, C.wood); g.box(0, 0, hz * 0.55, hx * 0.95, hy * 0.95, hz * 0.18, C.steelD); for (const sx of [-0.5, 0.5]) for (const sy of [-0.5, 0.5]) g.cone(sx * hx, sy * hy, hz * 0.85, 0.14, hz * 0.15, C.chrome); for (const s of [-1, 1]) g.box(0, 0, s * hz * 0.4 - hz * 0.2, hx * 0.65, hy * 0.65, 0.05, C.steel); } });
add({ id: 'ball', name: 'Wrecking ball', cat: 'weapons', kind: 'ball', icon: '⚫', size: [2, 10, 2], mass: 400, bolt: 80000, blurb: 'A 5 m mast with a 4 t ball on a real chain. ALT swings it.', look: (g, hx, hy, hz) => { const t = hx * 0.55; for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(sx * t, 0, sz * t, 0.07, hy, 0.07, C.yellow); for (let k = 0; k < 8; k++) { const y = -hy + (k + 0.5) * (hy / 4); g.box(0, y, t, t, 0.04, 0.04, C.yellowD); g.box(0, y, -t, t, 0.04, 0.04, C.yellowD); g.box(t, y, 0, 0.04, 0.04, t, C.yellowD); g.box(-t, y, 0, 0.04, 0.04, t, C.yellowD); } g.box(0, hy * 0.95, hz * 0.4, 0.12, 0.12, hz * 0.9, C.yellowD); g.cyl(0, hy * 0.92, hz * 1.2, 0.18, 0.1, C.steelD, 8); }, });
add({ id: 'boom', name: 'Boom arm', cat: 'weapons', kind: 'boom', icon: '⟋', size: [2, 1, 10], mass: 300, bolt: 38000, blurb: 'A 5 m arm: the wrecking ball hangs from the farthest boom tip.', look: (g, x, y, z) => girder(g, x, y, z, C.orange) });
add({ id: 'gun', name: 'Mounted gun', cat: 'weapons', kind: 'gun', icon: '⌖', size: [2, 2, 3], mass: 140, bolt: 20000, blurb: 'Twin barrels on a pintle. FIRE uses the car loadout.', look: (g, hx, hy, hz) => { g.cyl(0, -hy * 0.6, 0, hx * 0.6, hy * 0.25, C.dark, 12, 0, 0, 0, Math.PI / 2); g.box(0, 0, -hz * 0.2, hx * 0.5, hy * 0.35, hz * 0.4, C.olive); for (const s of [-1, 1]) g.cyl(s * hx * 0.2, 0.05, hz * 0.4, 0.06, hz * 0.55, C.dark, 8, 0, Math.PI / 2, 0); g.box(0, hy * 0.45, -hz * 0.3, hx * 0.3, 0.05, hz * 0.2, C.steelD); } });
add({ id: 'turret', name: 'Turret', cat: 'weapons', kind: 'gun', icon: '◓', size: [4, 2, 4], mass: 380, bolt: 36000, blurb: 'A domed turret with a long barrel. Looks the part.', look: (g, hx, hy, hz) => { g.cyl(0, -hy * 0.6, 0, hx * 0.95, hy * 0.35, C.olive, 16, 0, 0, 0, Math.PI / 2); g.ball(0, -hy * 0.1, 0, hx * 0.75, C.olive, 0, 0.65); g.cyl(0, 0.05, hz * 0.55, 0.1, hz * 0.5, C.dark, 8, 0, Math.PI / 2, 0); g.cyl(0, 0.05, hz * 1.02, 0.13, 0.05, C.dark, 8, 0, Math.PI / 2, 0); } });
add({ id: 'spikes', name: 'Spike bar', cat: 'weapons', kind: 'spikes', icon: '⋀', size: [6, 1, 1], mass: 90, bolt: 26000, blurb: 'A bar of spikes: tyres hate it.', look: (g, hx, hy, hz) => { g.box(0, 0, -hz * 0.3, hx, hy * 0.3, hz * 0.3, C.dark); for (let k = -5; k <= 5; k++) g.cone(k * hx * 0.18, 0, hz * 0.3, 0.07, hz * 0.6, C.chrome); } });
add({ id: 'plow', name: 'Plough blade', cat: 'weapons', kind: 'plow', icon: '⊲', size: [6, 3, 2], mass: 420, bolt: 55000, blurb: 'A curved blade that shovels cars out of the way.', look: (g, hx, hy, hz) => { for (let k = 0; k < 5; k++) { const a = -0.5 + k * 0.25; g.box(0, -hy + (k + 0.5) * hy * 0.4, Math.sin(a) * hz * 0.6, hx, hy * 0.22, 0.06, C.butter, 0, a, 0, 0); } for (const s of [-1, 1]) g.box(s * hx * 0.5, 0, -hz * 0.5, 0.08, 0.08, hz * 0.5, C.dark); g.box(0, -hy * 0.95, hz * 0.45, hx, 0.05, 0.1, C.steelD); } });

// BODY
add({ id: 'bus', name: 'Bus body', cat: 'body', kind: 'shell', icon: '🚌', size: [6, 6, 20], mass: 2600, bolt: 90000, blurb: 'A whole city bus as a cabin. 50 seats, one driver.', look: (g, x, y, z) => shell(g, x, y, z, C.butter, C.cream, 0x9fd4e6) });
add({ id: 'sedan', name: 'Sedan shell', cat: 'body', kind: 'shell', icon: '🚗', size: [4, 3, 9], mass: 700, bolt: 50000, blurb: 'A sedan body with no wheels: put them somewhere better.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.35, 0, hx, hy * 0.6, hz, C.coral); g.box(0, hy * 0.5, -hz * 0.1, hx * 0.88, hy * 0.45, hz * 0.5, C.coral); for (const s of [-1, 1]) g.box(s * hx * 0.89, hy * 0.5, -hz * 0.1, 0.02, hy * 0.33, hz * 0.42, 0x9fd4e6, CH_GLASS); g.box(0, hy * 0.5, hz * 0.41, hx * 0.8, hy * 0.33, 0.02, 0x9fd4e6, CH_GLASS, 0.5, 0, 0); for (const s of [-1, 1]) g.box(s * hx * 0.65, -hy * 0.25, hz, hx * 0.2, hy * 0.1, 0.03, C.glow, CH_GLOW); } });
add({ id: 'container', name: 'Shipping container', cat: 'body', kind: 'shell', icon: '▦', size: [6, 5, 12], mass: 2200, bolt: 80000, blurb: 'Six metres of corrugated steel. Stack them.', look: (g, hx, hy, hz) => { g.box(0, 0, 0, hx * 0.97, hy * 0.97, hz * 0.99, 0x2f7fb8); const n = Math.round(hz * 4); for (let k = 0; k < n; k++) for (const s of [-1, 1]) g.box(s * hx * 0.985, 0, -hz + (2 * hz * (k + 0.5)) / n, 0.02, hy * 0.92, hz / n / 2.5, 0x286c9c); for (const sx of [-1, 1]) for (const sy of [-1, 1]) g.box(sx * hx * 0.97, sy * hy * 0.97, 0, 0.06, 0.06, hz, C.dark); g.box(0, 0, -hz, hx * 0.9, hy * 0.9, 0.02, 0x245f8a); for (const s of [-0.3, 0.3]) g.box(s * hx, 0, -hz - 0.03, 0.03, hy * 0.85, 0.02, C.steel); } });
add({ id: 'cab', name: 'Driver cab', cat: 'body', kind: 'shell', icon: '▣', size: [4, 4, 4], mass: 450, bolt: 45000, blurb: 'A boxy cab with big windows and a flashing beacon.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.45, 0, hx, hy * 0.55, hz, C.mint); g.box(0, hy * 0.45, 0, hx * 0.95, hy * 0.45, hz * 0.95, C.mint); for (const s of [-1, 1]) g.box(s * hx * 0.96, hy * 0.45, 0, 0.02, hy * 0.35, hz * 0.8, 0x9fd4e6, CH_GLASS); g.box(0, hy * 0.45, hz * 0.96, hx * 0.85, hy * 0.35, 0.02, 0x9fd4e6, CH_GLASS); g.box(0, hy * 0.95, 0, hx, 0.05, hz, C.white); g.box(0, hy * 1.08, 0, 0.12, 0.1, 0.12, C.orange, CH_GLOW); } });
add({ id: 'armour', name: 'Armour plate', cat: 'body', kind: 'armour', icon: '⛨', size: [4, 4, 1], mass: 380, bolt: 160000, blurb: 'Bolt strength × 4: the last thing to fall off.', look: (g, hx, hy, hz) => { g.box(0, 0, 0, hx, hy, hz * 0.8, C.steelD); g.box(0, 0, hz * 0.85, hx * 0.9, hy * 0.9, hz * 0.1, C.steel); for (const sx of [-1, 1]) for (const sy of [-1, 1]) g.cyl(sx * hx * 0.8, sy * hy * 0.8, hz * 0.95, 0.07, 0.04, C.chrome, 8, 0, Math.PI / 2, 0); } });
add({ id: 'bathtub', name: 'Bathtub', cat: 'body', kind: 'shell', icon: '🛁', size: [4, 2, 6], mass: 140, bolt: 18000, blurb: 'Clawfoot, enamel, plumbing optional.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.6, 0, hx * 0.95, hy * 0.35, hz * 0.95, C.white); for (const s of [-1, 1]) g.box(s * hx * 0.9, 0, 0, hx * 0.1, hy * 0.75, hz * 0.95, C.white); for (const s of [-1, 1]) g.box(0, 0, s * hz * 0.92, hx * 0.95, hy * 0.75, hz * 0.08, C.white); g.box(0, -hy * 0.2, 0, hx * 0.8, 0.02, hz * 0.85, 0x9fd4e6, CH_GLASS); g.cyl(0, hy * 0.65, -hz * 0.85, 0.06, 0.3, C.chrome, 8, 0, Math.PI / 2, 0); for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.ball(sx * hx * 0.7, -hy * 0.95, sz * hz * 0.75, 0.12, C.butter); } });
add({ id: 'sofa', name: 'Sofa', cat: 'body', kind: 'seat', icon: '🛋', size: [6, 2, 2], mass: 90, bolt: 15000, blurb: 'A three-seater in coral velvet. Drives like a dream.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.45, 0.05, hx * 0.95, hy * 0.35, hz * 0.85, C.coral); g.box(0, hy * 0.15, -hz * 0.7, hx * 0.95, hy * 0.75, hz * 0.25, C.coral); for (const s of [-1, 1]) g.box(s * hx * 0.9, -hy * 0.1, 0, hx * 0.1, hy * 0.55, hz * 0.9, C.coral); for (let k = -1; k <= 1; k++) g.box(k * hx * 0.6, -hy * 0.05, 0.08, hx * 0.28, hy * 0.08, hz * 0.7, C.peach); } });
add({ id: 'seat', name: 'Racing seat', cat: 'body', kind: 'seat', icon: '💺', size: [2, 2, 2], mass: 25, bolt: 12000, blurb: 'Bucket seat. Every machine needs a driver.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.6, 0.05, hx * 0.7, hy * 0.15, hz * 0.7, C.dark); g.box(0, hy * 0.1, -hz * 0.6, hx * 0.7, hy * 0.7, hz * 0.12, C.dark, 0, -0.2, 0, 0); for (const s of [-1, 1]) g.box(s * hx * 0.65, -hy * 0.3, -hz * 0.2, 0.06, hy * 0.35, hz * 0.6, C.coral); g.ball(0, hy * 0.35, -hz * 0.25, 0.28, C.butter); } });

// FUN
add({ id: 'tank', name: 'Fuel tank', cat: 'fun', kind: 'tank', icon: '⛽', size: [2, 2, 4], mass: 450, bolt: 18000, blurb: 'Full of fuel. Explodes (r 10 m) when it breaks off.', look: (g, hx, hy, hz) => { const r = Math.min(hx, hy) * 0.9; g.cyl(0, 0, 0, r, hz * 0.85, C.red, 16, 0, Math.PI / 2, 0); for (const s of [-1, 1]) g.ball(0, 0, s * hz * 0.82, r, C.red, 0); for (const s of [-1, 1]) g.cyl(0, 0, s * hz * 0.5, r * 1.04, 0.05, C.dark, 16, 0, Math.PI / 2, 0); g.box(0, r * 0.98, 0, 0.3, 0.05, 0.6, C.butter); g.cyl(0, r, hz * 0.4, 0.1, 0.08, C.dark, 8, 0, 0, 0, Math.PI / 2); } });
add({ id: 'lights', name: 'Light bar', cat: 'fun', kind: 'light', icon: '💡', size: [4, 1, 1], mass: 12, bolt: 6000, blurb: 'Six spot lamps. Night drives, rally style.', look: (g, hx, hy, hz) => { g.box(0, -hy * 0.6, 0, hx, 0.04, 0.04, C.dark); for (let k = 0; k < 6; k++) { const x = -hx * 0.85 + k * hx * 0.34; g.cyl(x, 0, 0, hy * 0.55, hz * 0.4, C.dark, 12, 0, Math.PI / 2, 0); g.cyl(x, 0, hz * 0.42, hy * 0.45, 0.02, C.glow, 12, CH_GLOW, 0, Math.PI / 2, 0); } } });
add({ id: 'horn', name: 'Air horn', cat: 'fun', kind: 'horn', icon: '📯', size: [1, 1, 2], mass: 8, bolt: 5000, pitch: 330, blurb: 'A train horn. H plays it, at a pitch set by its size.', look: (g, hx, hy, hz) => { g.cone(0, 0, hz * 0.2, hy * 0.7, hz * 0.7, C.chrome, 0, Math.PI, 0, 0); g.cyl(0, 0, -hz * 0.6, 0.06, hz * 0.3, C.chrome, 8, 0, Math.PI / 2, 0); } });
add({ id: 'balloon', name: 'Balloon', cat: 'fun', kind: 'balloon', icon: '🎈', size: [2, 3, 2], mass: 6, bolt: 3000, blurb: '2 kN of lift on a string. Pops when hit.', look: (g, hx, hy, hz) => { g.ball(0, hy * 0.3, 0, hx * 0.95, C.coral, 0, 1.15); g.box(0, -hy * 0.55, 0, 0.01, hy * 0.45, 0.01, C.white); g.cone(0, -hy * 0.82, 0, 0.12, 0.1, C.coral, 0, -Math.PI / 2, 0, 0); } });
add({ id: 'magnet', name: 'Magnet', cat: 'fun', kind: 'magnet', icon: '🧲', size: [4, 1, 4], mass: 420, bolt: 40000, blurb: 'Hold ALT: pulls cars, props and debris in.', look: (g, hx, hy, hz) => { g.cyl(0, 0, 0, hx * 0.95, hy * 0.7, C.red, 16, 0, 0, 0, Math.PI / 2); g.cyl(0, -hy * 0.75, 0, hx * 0.9, 0.04, C.steel, 16, 0, 0, 0, Math.PI / 2); g.box(0, hy * 0.75, 0, 0.3, 0.1, 0.3, C.dark); g.cyl(0, -hy * 0.8, 0, hx * 0.3, 0.02, C.neon, 12, CH_GLOW, 0, 0, Math.PI / 2); } });
add({ id: 'chute', name: 'Parachute pack', cat: 'fun', kind: 'chute', icon: '⛱', size: [2, 1, 2], mass: 25, bolt: 8000, blurb: 'ALT in the air: a drag chute blooms behind you.', look: (g, hx, hy, hz) => { g.box(0, 0, 0, hx * 0.8, hy * 0.8, hz * 0.8, C.olive); g.box(0, hy * 0.82, 0, hx * 0.5, 0.02, hz * 0.5, C.butter); g.box(0, 0, -hz * 0.82, 0.1, 0.1, 0.02, C.red); } });
add({ id: 'flag', name: 'Flag', cat: 'fun', kind: 'flag', icon: '⚑', size: [1, 4, 1], mass: 4, bolt: 2500, blurb: 'Every build needs a flag.', look: (g, hx, hy, hz) => { g.cyl(0, 0, 0, 0.03, hy, C.chrome, 8, 0, 0, 0, Math.PI / 2); g.box(0, hy * 0.7, -0.45, 0.01, hy * 0.22, 0.42, C.lilac); g.box(0, hy * 0.7, -0.45, 0.012, hy * 0.07, 0.42, C.butter); } });

export const PARTS: readonly PartDef[] = P;
export const PART_INDEX: ReadonlyMap<string, number> = new Map(P.map((p, i) => [p.id, i]));
export function partDef(id: string): PartDef | null {
  const i = PART_INDEX.get(id);
  return i === undefined ? null : P[i];
}

const meshCache = new Map<string, PartMesh>();
/** The part's look in its own frame (metres, centred on its box). Cached per part id. */
export function partMesh(d: PartDef, cell: number): PartMesh {
  const key = `${d.id}|${cell}`;
  let m = meshCache.get(key);
  if (!m) {
    const g = new JGeo((PART_INDEX.get(d.id) ?? 0) * 977 + 13);
    d.look(g, d.size[0] * cell * 0.5, d.size[1] * cell * 0.5, d.size[2] * cell * 0.5);
    m = g.finish();
    meshCache.set(key, m);
  }
  return m;
}

const wheelCache = new Map<string, PartMesh>();
/** Unit wheel (radius 1, half width hw/r) of a style: the instanced wheel geometry. */
export function unitWheelMesh(style: NonNullable<PartDef['style']>, hwOverR: number): PartMesh {
  const key = `${style}|${hwOverR.toFixed(2)}`;
  let m = wheelCache.get(key);
  if (!m) {
    const g = new JGeo(5);
    g.jitter = 0;
    wheelLook(g, 1, hwOverR, style);
    m = g.finish();
    wheelCache.set(key, m);
  }
  return m;
}
