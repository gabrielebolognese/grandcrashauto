import { PARTS, partDef } from './parts';
import { rotExtents, type JunkBuild, type JunkPart } from './Build';

/**
 * T6-N15 · 13 original ready-made machines (JunkBuild literals: min corners in 0.5 m cells, +z = forward, mirror =
 * also across the centre line). Each has a one-line pitch and a TRY IT script.
 */

export interface Blueprint {
  id: string;
  name: string;
  icon: string;
  pitch: string;
  tryIt: string;
  build: JunkBuild;
}

const p = (id: string, x: number, y: number, z: number, o: { rot?: number; m?: boolean } = {}): JunkPart => ({ id, x, y, z, rot: o.rot ?? 0, ...(o.m ? { mirror: true } : {}) });
const M = { m: true };
const bp = (id: string, name: string, icon: string, pitch: string, tryIt: string, parts: JunkPart[]): Blueprint => ({ id, name, icon, pitch, tryIt, build: { v: 1, name, parts } });

/** "Everything": a 6 × 12 m platform, every part packed on top by a height map, wheels down the sides. */
function everything(): JunkPart[] {
  const out: JunkPart[] = [];
  const X0 = -6, X1 = 6, Z0 = -12, Z1 = 12, Y = 6;
  for (const x of [-6, -2, 2]) for (const z of [-12, -4, 4]) out.push(p('deck', x, Y, z));
  const used = new Set(['deck']);
  // wheels and tracks down the sides (their boxes overlap the platform's height)
  let zr = Z1, zl = Z1;
  for (const d of PARTS) {
    // the big wheels and tracks hang down the sides, bottoms ≈ 0.5 m under the platform (kart / road ride on top)
    if (d.kind !== 'track' && !(d.kind === 'wheel' && (d.radius ?? 0) >= 0.5)) continue;
    used.add(d.id);
    const [ex, ey, ez] = d.size;
    const y = d.kind === 'track' ? Y - 1 : Math.round((2.5 + (d.radius ?? 0.5)) / 0.5 - ey / 2);
    if (zr - ez >= Z0 && (zr >= zl || zl - ez < Z0)) {
      zr -= ez;
      out.push(p(d.id, X1, y, zr));
    } else {
      zl -= ez;
      out.push(p(d.id, X0 - ex, y, zl));
    }
  }
  // the rest on a height map over the platform (cells x −6..6, z −12..12)
  const W = X1 - X0, D = Z1 - Z0;
  const h = new Int32Array(W * D).fill(Y + 1);
  for (const d of PARTS) {
    if (used.has(d.id)) continue;
    const ext = rotExtents(d.size, 0);
    let best = Infinity, bx = 0, bz = 0;
    for (let z = 0; z + ext[2] <= D; z++)
      for (let x = 0; x + ext[0] <= W; x++) {
        let top = 0;
        for (let k = z; k < z + ext[2]; k++) for (let i = x; i < x + ext[0]; i++) top = Math.max(top, h[k * W + i]);
        const score = top * 1000 + Math.abs(x + ext[0] / 2 - W / 2) + Math.abs(z + ext[2] / 2 - D / 2) * 0.5;
        if (score < best) (best = score), (bx = x), (bz = z);
      }
    if (!Number.isFinite(best)) continue;
    const top = Math.floor(best / 1000);
    for (let k = bz; k < bz + ext[2]; k++) for (let i = bx; i < bx + ext[0]; i++) h[k * W + i] = top + ext[1];
    out.push(p(d.id, X0 + bx, top, Z0 + bz));
  }
  return out;
}

export const BLUEPRINTS: readonly Blueprint[] = [
  bp('rocket-truck', 'Rocket truck', '🚀', 'Six wheels, a cab and three boosters. Hold Shift and hold on.', 'junk drive rocket-truck; teleport highway; junk boost 8', [
    p('deck', -2, 2, -4), p('offroad', 2, 1, -4, M), p('offroad', 2, 1, -1, M), p('offroad', 2, 1, 2, M), p('cab', -2, 3, 0),
    p('rocket', 1, 3, -4, M), p('v8', -1, 3, -2), p('rocket', -1, 5, -4), p('lights', -2, 7, 2), p('horn', 2, 5, 1, M),
  ]),
  bp('ram-bus', 'Battering-ram bus', '🚌', 'A city bus with a spiked ram, side armour and a diesel on the roof.', 'junk drive ram-bus; teleport downtown; gas 1', [
    p('bus', -3, 2, -10), p('offroad', 3, 1, 5, M), p('offroad', 3, 1, -6, M), p('offroad', 3, 1, -8, M), p('ram', -1, 3, 10), p('spikes', -3, 2, 10),
    p('armour', 3, 3, -2, { rot: 1, m: true }), p('diesel', -2, 8, -9), p('flag', 2, 8, 8), p('lights', -2, 8, 8),
  ]),
  bp('bathtub', 'Twin-jet bathtub', '🛁', 'A clawfoot tub, four knobbly wheels, two turbojets. Bath time.', 'junk drive bathtub; teleport highway; junk boost 6', [
    p('bathtub', -2, 1, -3), p('offroad', 2, 0, 1, M), p('offroad', 2, 0, -3, M), p('jet', 2, 2, -2, M), p('horn', -2, 3, 2), p('flag', 1, 3, -3),
  ]),
  bp('harvester', 'Saw-blade harvester', '✺', 'Two 2 m saws at the nose, a spike bar below, a diesel behind the cab.', 'junk drive harvester; teleport downtown; gas 0.7', [
    p('deck', -2, 2, -4), p('offroad', 2, 1, -4, M), p('offroad', 2, 1, 2, M), p('saw', 1, 1, 4, M), p('cab', -2, 3, 0), p('diesel', -2, 3, -4),
    p('spikes', -3, 1, 8), p('lights', -2, 7, 2),
  ]),
  bp('monowheel', 'Monowheel', '◉', 'One 3 m mining tyre, a seat behind it and two outriggers for dignity.', 'junk drive monowheel; gas 1', [
    p('mining', -2, 0, -3), p('plate', -2, 2, -7), p('seat', -1, 3, -7), p('offroad', 2, 1, -7, M), p('v8', -1, 3, -5), p('flag', 1, 3, -7),
  ]),
  bp('wingcar', 'Wingcar', '◇', 'A sedan with a 4 m wing and a jet on the roof: it almost flies.', 'junk drive wingcar; teleport highway; junk boost 10', [
    p('sedan', -2, 1, -4), p('road', 2, 0, 2, M), p('road', 2, 0, -3, M), p('wing', -4, 4, -1), p('jet', -1, 4, -5), p('winglet', -2, 1, -6),
  ]),
  bp('centipede', '30-wheel centipede', '🐛', '16 metres of deck on 30 wheels, steering with the front 12.', 'junk drive centipede; teleport highway; gas 1', [
    p('deck', -2, 2, -16), p('deck', -2, 2, -8), p('deck', -2, 2, 0), p('deck', -2, 2, 8),
    ...Array.from({ length: 15 }, (_, k) => p('road', 2, 1, -16 + 2 * k, M)),
    p('cab', -2, 3, 12), p('lights', -2, 7, 14), p('v8', -1, 3, -2), p('v8', -1, 3, -6), p('flag', 1, 3, -16),
  ]),
  bp('sofa-tank', 'Tank-tread sofa', '🛋', 'A coral velvet sofa on two crawler tracks. Skid steering.', 'junk drive sofa-tank; gas 0.6; steer 1', [
    p('deck', -2, 2, -4), p('track4', 2, 1, -4, M), p('sofa', -3, 3, -1), p('v8', -1, 3, -4), p('lights', -2, 3, 3),
  ]),
  bp('pendulum', 'Pendulum demolisher', '⚫', 'A 4 t ball on a chain from a boom over the cab. Brake hard next to a building.', 'junk drive pendulum; teleport downtown; gas 0.6; wait 4; handbrake 1', [
    p('deck', -2, 2, -4), p('monster', 2, 0, -4, M), p('monster', 2, 0, 1, M), p('ballast', 0, 3, -4, M), p('ball', -1, 3, -2), p('cab', -2, 3, 0),
    p('boom', -1, 13, -2),
  ]),
  bp('tower', 'Container tower on legs', '▦', 'Two shipping containers on four girder legs. Top-heavy is a lifestyle.', 'junk drive tower; gas 0.5', [
    p('container', -3, 9, -6), p('girder4', 2, 1, 5, { rot: 16, m: true }), p('girder4', 2, 1, -6, { rot: 16, m: true }),
    p('offroad', 3, 0, 5, M), p('offroad', 3, 0, -7, M), p('container', -3, 14, -6), p('flag', 2, 19, 4),
  ]),
  bp('bobsled', 'Rocket bobsled', '🛷', 'Low, long, two boosters and a drag chute (ALT) for the end of the run.', 'junk drive bobsled; teleport highway; junk boost 6', [
    p('deck', -2, 1, -4), p('road', 2, 0, 2, M), p('road', 2, 0, -4, M), p('rocket', 1, 2, -4, M), p('seat', -1, 2, 0), p('chute', -1, 2, -4),
    p('winglet', -2, 1, 4), p('spoiler', -2, 4, -4),
  ]),
  // T6-N15-b: the gun / turret parts are real mounts (FIRE shoots from the barrels, every shot rocks it), balloons pop
  bp('gunwagon', 'Balloon gunwagon', '🎈', 'A turret, twin roof guns, a pusher prop and two balloons. FIRE shoots from the barrels; anything that touches a balloon pops it.', 'junk drive gunwagon; weapon rocket; trigger tap 3; wait 2; weapon mg; trigger 3; wait 3; junk pop', [
    p('deck', -2, 2, -4), p('offroad', 2, 1, -4, M), p('offroad', 2, 1, -1, M), p('offroad', 2, 1, 2, M), p('cab', -2, 3, 0),
    p('turret', -2, 7, 0), p('gun', 0, 9, 1, M), p('balloon', 0, 3, -4, M), p('v8', -1, 3, -2), p('prop', -2, 2, -5),
  ]),
  bp('everything', 'Everything', '★', 'One of every part on one platform. It drives. Mostly.', 'junk drive everything; gas 1; wait 4; junk explode', everything()),
];

export function blueprint(id: string): Blueprint | null {
  const k = id.toLowerCase().replace(/[\s_]+/g, '-');
  return BLUEPRINTS.find((b) => b.id === k || b.id.startsWith(k) || b.name.toLowerCase() === id.toLowerCase()) ?? null;
}

/** Part ids every blueprint uses exist (dev sanity: unknown ids are dropped by normalize anyway). */
export function blueprintPartsOk(): boolean {
  return BLUEPRINTS.every((b) => b.build.parts.every((q) => !!partDef(q.id)));
}
