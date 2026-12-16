import type { RailSystem } from './RailSystem';
import type { ConsistKind } from './types';

export const TRAIN_DOC =
  'train spawn freight|passenger|express|container|tanker [cars N] [speed KMH] [ahead M] · train ride · train speed KMH · ' +
  'train block [M] (tanker truck on the rails M ahead) · train break [M] (break the rail M ahead) · train derail · train runaway · ' +
  'train horn [S] · train stop · train explode [car N] · train lever -1..1 · train go (the Lakeside Loop) · train clear · train stats';

const KINDS: ConsistKind[] = ['freight', 'passenger', 'express', 'container', 'tanker'];

function numAfter(args: string[], key: string, def: number): number {
  const i = args.indexOf(key);
  if (i < 0 || i + 1 >= args.length) return def;
  const v = Number(args[i + 1]);
  return Number.isFinite(v) ? v : def;
}

/** The `train …` command (video maker / Codex TRY IT). */
export function runCommand(sys: RailSystem, args: string[]): string {
  const ctx = sys.ctx;
  const sub = args[0] ?? 'stats';
  if (!sys.ensureLines()) return 'error: no rail line (railways not initialised yet)';
  switch (sub) {
    case 'spawn': {
      const kind = (KINDS.find((k) => args.includes(k)) ?? 'freight') as ConsistKind;
      const cars = Math.round(numAfter(args, 'cars', kind === 'express' ? 8 : kind === 'passenger' ? 6 : 20));
      const speed = numAfter(args, 'speed', kind === 'express' ? 220 : kind === 'passenger' ? 120 : 100);
      const ahead = numAfter(args, 'ahead', 650);
      const t = sys.spawnNear(kind, cars, speed, ahead);
      if (!t) return 'error: no line near';
      return `${kind} train (${t.length} cars, ${Math.round(t.totalLen)} m) on the ${sys.lineName(t)}, ${Math.round(ahead)} m ahead, coming at ${Math.round(speed)} km/h`;
    }
    case 'ride':
    case 'drive': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train (train spawn freight first)';
      sys.driver.pendingAdopt = t;
      void ctx.control.become('rails.loco');
      return `riding the ${t.kind}'s loco (${t.length} cars, ${Math.round(t.v * 3.6)} km/h)`;
    }
    case 'speed': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      const kmh = Number(args[1]);
      if (!Number.isFinite(kmh)) return 'error: train speed KMH';
      t.v = Math.max(0, kmh / 3.6);
      t.cruise = Math.max(t.cruise, t.v);
      if (t.player) t.notch = 0.5;
      return `${t.kind} at ${Math.round(kmh)} km/h`;
    }
    case 'block': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      const m = Number(args[1]);
      return sys.block(t, Number.isFinite(m) ? Math.max(40, m) : 500);
    }
    case 'break': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      const m = Number(args[1]);
      const ahead = Number.isFinite(m) ? Math.max(20, m) : 300;
      const T = t.track;
      const s = T.wrap(t.s + t.dir * ahead);
      const seg = Math.floor(s / 50);
      sys.breakSegment(T, seg);
      return `rail broken ${Math.round(ahead)} m ahead of the ${t.kind} (${Math.round(t.v * 3.6)} km/h)`;
    }
    case 'derail': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      if (t.v < 5) t.v = 30;
      sys.ensureBodies(t);
      sys.derailTrain(t, 'command');
      return `${t.kind} derailed at ${Math.round(t.v * 3.6)} km/h`;
    }
    case 'runaway': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      sys.runaway(t);
      return `RUNAWAY: the ${t.kind} has no brakes`;
    }
    case 'horn': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      t.hornT = Math.max(0.3, Number(args[1]) || 2.5);
      if (t.player) t.horn = true;
      return 'horn';
    }
    case 'stop': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      t.ebrake = true;
      t.runaway = false;
      t.cruise = 0;
      return `${t.kind} emergency braking from ${Math.round(t.v * 3.6)} km/h`;
    }
    case 'lever': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      const v = Number(args[1]);
      if (!Number.isFinite(v)) return 'error: train lever -1..1';
      t.notch = Math.max(-1, Math.min(1, v));
      return `lever ${t.notch.toFixed(2)}`;
    }
    case 'explode': {
      const t = sys.focusTrain();
      if (!t) return 'error: no train';
      const i = Math.max(0, Math.min(t.cars.length - 1, Math.round(numAfter(args, 'car', 0))));
      sys.ensureBodies(t);
      sys.explodeCar(t, t.cars[i]);
      return `boom: car ${i} (${t.cars[i].kind}) of the ${t.kind}`;
    }
    case 'go':
    case 'loop': {
      // beside the loop, near its first point, looking along it
      const T = sys.tracks[0];
      const g = loopSpot(sys);
      const r = ctx.commands.exec(`teleport at ${Math.round(g.ax)} ${Math.round(g.az)} heading ${Math.round(g.heading)}`);
      return `beside the ${T.line.name ?? T.line.id} (${(T.length / 1000).toFixed(1)} km): ${r}`;
    }
    case 'clear': {
      const n = sys.trains.length;
      for (const t of [...sys.trains]) if (!t.player) sys.despawn(t);
      return `${n} trains cleared`;
    }
    case 'stats':
    default: {
      const t = sys.focusTrain();
      const s = sys.stats;
      const lines = sys.tracks.map((T) => `${T.line.name ?? T.line.id} ${(T.length / 1000).toFixed(1)} km (${T.line.bridges.length} viaducts, ${T.line.crossings.length} level crossings)`).join(', ');
      return `lines: ${lines} · trains ${s.trains} (${s.cars} cars, ${s.dynamic} dynamic) · derails ${s.derails} · launched ${s.launched}` +
        (t ? ` · nearest: ${t.kind} ${t.length} cars ${Math.round(t.v * 3.6)} km/h${t.derailed ? ' DERAILED' : ''}${t.runaway ? ' RUNAWAY' : ''}${t.player ? ' (you)' : ''}` : '');
    }
  }
}

/** A viewpoint 25 m beside the loop on a long gentle stretch, facing along it (ABSOLUTE; heading 0 = north). */
export function loopSpot(sys: RailSystem): { ax: number; az: number; heading: number } {
  const T = sys.tracks[0];
  const p = T.sample(T.length * 0.248, sys.pt); // the gentlest stretch (no curve under ~1.2 km within ±700 m)
  const yaw = Math.atan2(p.tx, p.tz);
  // 25 m to the train's right of +s (right = (−cos yaw, 0, sin yaw))
  const ax = p.x - Math.cos(yaw) * 25, az = p.z + Math.sin(yaw) * 25;
  const heading = ((Math.atan2(p.tx, -p.tz) * 180) / Math.PI + 360) % 360;
  return { ax, az, heading };
}
