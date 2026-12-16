import { LINE_DEFS } from './lines';
import type { RailSystem } from './RailSystem';
import type { Track } from './Track';
import type { ConsistKind } from './types';

export const TRAIN_DOC =
  'train spawn freight|passenger|express|container|tanker [cars N] [speed KMH] [ahead M] · train ride · train speed KMH · ' +
  'train block [M] (tanker truck on the rails M ahead) · train break [M] (break the rail M ahead) · train derail · train runaway · ' +
  'train horn [S] · train stop · train explode [car N] · train lever -1..1 · train go [loop|express|summit] · ' +
  'train express (300 km/h past you) · train mountain [ride] (a gravity runaway down the Summit Railway) · ' +
  'train viaduct (the nearest viaduct collapses under a train) · train clear · train stats';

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
      // beside a line on a long gentle stretch, looking along it
      const T = trackFor(sys, args[1] ?? (sub === 'loop' ? 'loop' : ''));
      if (!T) return 'error: no such line (loop | express | summit)';
      const g = lineSpot(sys, T);
      const r = ctx.commands.exec(`teleport at ${Math.round(g.ax)} ${Math.round(g.az)} heading ${Math.round(g.heading)}`);
      return `beside the ${T.line.name ?? T.line.id} (${(T.length / 1000).toFixed(1)} km): ${r}`;
    }
    case 'express': {
      // beside the Express Line; an express comes past at 300 km/h
      const T = trackFor(sys, 'express');
      if (!T) return 'error: no Express Line';
      const g = lineSpot(sys, T);
      ctx.commands.exec(`teleport at ${Math.round(g.ax)} ${Math.round(g.az)} heading ${Math.round((g.heading + 200) % 360)}`);
      const t = sys.spawnOn(T, 'express', 8, g.s - 2300, 1, 300, 300);
      if (!t) return 'error: no express';
      return `express on the ${T.line.name} 2.3 km away, coming at 300 km/h`;
    }
    case 'mountain':
    case 'summit': {
      // a freight at the top of the Summit Railway, brakes cut, heading down: gravity does the rest
      const T = trackFor(sys, 'summit');
      if (!T) return 'error: no Summit Railway';
      const cars = Math.round(numAfter(args, 'cars', 16));
      const t = sys.spawnOn(T, 'freight', cars, T.length - 60, -1, 25, 40);
      if (!t) return 'error: no train';
      sys.runaway(t);
      if (args.includes('ride')) {
        sys.driver.pendingAdopt = t;
        void ctx.control.become('rails.loco');
        return `riding a ${t.length}-car runaway down the ${T.line.name} (${Math.round(T.py[T.n - 1] - T.py[0])} m of drop)`;
      }
      // watch from beside the line 2.2 km below the top
      const p = T.sample(T.length - 2200, sys.pt);
      const yaw = Math.atan2(p.tx, p.tz);
      const ax = p.x - Math.cos(yaw) * 30, az = p.z + Math.sin(yaw) * 30;
      const heading = ((Math.atan2(-p.tx, p.tz) * 180) / Math.PI + 360) % 360;
      ctx.commands.exec(`teleport at ${Math.round(ax)} ${Math.round(az)} heading ${Math.round(heading)}`);
      return `RUNAWAY: ${t.length}-car freight with no brakes from the top of the ${T.line.name}, 2.2 km up the line from you`;
    }
    case 'viaduct':
      return viaductCommand(sys, args.slice(1));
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

/** Line by id / word (loop | lakeside | express | summit | mountain); '' = the first. */
export function trackFor(sys: RailSystem, word: string): Track | null {
  const w = word.toLowerCase();
  const id = w === 'loop' || w === 'lakeside' ? 'lakeside' : w === 'mountain' || w === 'summit' ? 'summit' : w === 'express' || w === 'highspeed' ? 'express' : '';
  if (!id) return sys.tracks[0] ?? null;
  return sys.tracks.find((t) => t.line.id === id) ?? null;
}

/** A viewpoint beside a line on a long gentle stretch, facing along it (ABSOLUTE; heading 0 = north) + its s. */
export function lineSpot(sys: RailSystem, T: Track): { ax: number; az: number; heading: number; s: number } {
  const def = LINE_DEFS.find((d) => d.id === T.line.id);
  const f = def?.spot.f ?? 0.5, side = def?.spot.side ?? 25;
  const s = T.length * f;
  const p = T.sample(s, sys.pt);
  const yaw = Math.atan2(p.tx, p.tz);
  // to the train's right of +s (right = (−cos yaw, 0, sin yaw))
  const ax = p.x - Math.cos(yaw) * side, az = p.z + Math.sin(yaw) * side;
  const heading = ((Math.atan2(p.tx, -p.tz) * 180) / Math.PI + 360) % 360;
  return { ax, az, heading, s };
}

/** The Lakeside Loop's viewpoint (the first line). */
export function loopSpot(sys: RailSystem): { ax: number; az: number; heading: number } {
  return lineSpot(sys, sys.tracks[0]);
}

/**
 * `train viaduct [loop|express|summit] [here] [empty]`: the nearest viaduct (of that line) is registered with D03 now,
 * you are put 70 m beside its middle (unless `here`), a freight rolls onto it (unless `empty`) and its middle pier
 * goes 2.5 s later (+ the next one 0.7 s after: a span drops flat with the wagons on it).
 */
function viaductCommand(sys: RailSystem, args: string[]): string {
  const v = sys.viaducts;
  const ctx = sys.ctx;
  if (!v) return 'error: no viaducts';
  if (!ctx.collapse) return 'error: D03 collapse is not running';
  const word = args.find((a) => a !== 'here' && a !== 'empty');
  const T = word ? trackFor(sys, word) : null;
  const off = ctx.origin.offset;
  const f = ctx.control.active.focus ?? ctx.engine.camera.position;
  const r = v.nearest(f.x + off.x, f.z + off.z, T ?? undefined);
  if (!r) return 'error: no viaduct on the lines';
  const ms = v.midS(r);
  if (!args.includes('here')) {
    const p = r.T.sample(ms, sys.pt);
    const yaw = Math.atan2(p.tx, p.tz);
    const ax = p.x - Math.cos(yaw) * 70, az = p.z + Math.sin(yaw) * 70;
    const heading = ((Math.atan2(Math.cos(yaw), Math.sin(yaw)) * 180) / Math.PI + 360) % 360;
    ctx.commands.exec(`teleport at ${Math.round(ax)} ${Math.round(az)} heading ${Math.round(heading)}`);
  }
  let train = '';
  if (!args.includes('empty')) {
    const t = sys.spawnOn(r.T, 'freight', 18, ms + 60, 1, 45, 45);
    if (t) train = ` · a ${t.length}-car freight is on it at 45 km/h`;
  }
  return v.collapse(r, 2.5) + train;
}
