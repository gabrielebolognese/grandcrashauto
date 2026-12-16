import type { GameContext } from '../../game/contracts';
import type { Guns } from './Guns';

const headingTo = (x: number, z: number, tx: number, tz: number) => Math.round(((Math.atan2(tx - x, -(tz - z)) * 180) / Math.PI + 360) % 360);

/**
 * The Codex demo (TRY IT): on foot on a rooftop with the minigun, a road below with a fuel tanker in the near lane.
 * Picks a city building 14–70 m tall (within 900 m of you) that stands 18–75 m from a wide road, puts you on the roof
 * edge facing the road, parks a tanker on it. Returns a gca script (run by the caller) or an error.
 */
export function rooftopScript(ctx: GameContext, night: boolean): string {
  const data = ctx.world?.data;
  if (!data?.buildings?.length || !data.roads?.edges?.length) return 'error: no city here — "teleport downtown" first';
  const me = ctx.engine.camera.position;
  const edges = data.roads.edges;
  let best: { bx: number; bz: number; y: number; rx: number; rz: number; s: number; half: number } | null = null;
  for (const b of data.buildings) {
    if (!(b.h >= 14 && b.h <= 70)) continue;
    const dme = (b.x - me.x) * (b.x - me.x) + (b.z - me.z) * (b.z - me.z);
    if (dme > 900 * 900) continue;
    // the nearest road point (wide roads score higher)
    let rd = Infinity, rx = 0, rz = 0, rw = 0;
    for (const e of edges) {
      const pts = e.points;
      for (let k = 0; k < pts.length; k += 2) {
        const p = pts[k];
        const dd = (p.x - b.x) * (p.x - b.x) + (p.z - b.z) * (p.z - b.z);
        if (dd < rd) {
          rd = dd;
          rx = p.x;
          rz = p.z;
          rw = e.width;
        }
      }
    }
    const r = Math.sqrt(rd);
    if (r < 18 || r > 75) continue;
    const s = Math.min(b.h, 45) + rw * 1.5 - Math.sqrt(dme) * 0.01 - Math.abs(r - 35) * 0.2;
    if (!best || s > best.s) best = { bx: b.x, bz: b.z, y: b.y + b.h, rx, rz, s, half: Math.min(b.w, b.d) * 0.5 };
  }
  if (!best) return 'error: no rooftop over a road within 900 m — "teleport downtown" first';
  const o = ctx.origin.offset;
  // stand near the roof edge on the road side
  const dx = best.rx - best.bx, dz = best.rz - best.bz;
  const dl = Math.sqrt(dx * dx + dz * dz) || 1;
  const edge = Math.max(0, best.half - 2.5);
  const ax = Math.round(best.bx + (dx / dl) * edge + o.x);
  const az = Math.round(best.bz + (dz / dl) * edge + o.z);
  const tx = Math.round(best.rx + o.x), tz = Math.round(best.rz + o.z);
  const head = headingTo(ax, az, tx, tz);
  return `${night ? 'night; ' : ''}teleport at ${ax} ${az} exact y ${(best.y + 0.6).toFixed(1)} foot heading ${head}; wait 2; spawn fleet.tanker at ${tx} ${tz}; wait 0.5; weapon minigun`;
}

/** `guns` command. */
export function gunsCommand(ctx: GameContext, sys: Guns, args: string[]): string {
  const a = (args[0] ?? 'info').toLowerCase();
  if (a === 'info' || a === 'log') return JSON.stringify(sys.info());
  if (a === 'clear') {
    sys.clearAll();
    return 'guns: brass, bullet holes, rounds in flight and sparks cleared';
  }
  if (a === 'seed' || a === 'reseed') {
    sys.core?.reseed();
    return 'guns: every spread sequence restarts (the same burst twice)';
  }
  if (a === 'setup' || a === 'try' || a === 'demo') {
    const how = (args[1] ?? 'foot').toLowerCase();
    const night = args.includes('night');
    let script: string;
    if (how === 'car') script = `${night ? 'night; ' : ''}car; wait 1; weapon twinMg; aim nearest building`;
    else if (how === 'ricochet' || how === 'graze') {
      // the car's hood guns at the road 35 m ahead: grazing hits skip off with a whine
      const v = ctx.vehicle;
      if (!v.active || !v.object) script = 'car; wait 1; weapon twinMg; guns setup ricochet';
      else {
        const p = v.state.position;
        const q = v.state.quaternion;
        // the car's forward (+Z) flattened
        const fx = 2 * (q.x * q.z + q.w * q.y), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
        const fl = Math.sqrt(fx * fx + fz * fz) || 1;
        const o = ctx.origin.offset;
        const x = p.x + (fx / fl) * 35, z = p.z + (fz / fl) * 35;
        let y = 0;
        try {
          y = ctx.world.groundHeightAt(x, z);
        } catch {
          y = p.y - 0.5;
        }
        script = `weapon twinMg; aim ${Math.round(x + o.x)} ${y.toFixed(1)} ${Math.round(z + o.z)}`;
      }
    } else script = rooftopScript(ctx, night);
    if (script.startsWith('error')) return script;
    const out = ctx.commands.run(script);
    return `guns setup ${how}: ${script}\n${out}`;
  }
  return 'error: guns [info | setup [foot | car | ricochet] [night] | clear | seed]';
}
