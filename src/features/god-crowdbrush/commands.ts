import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand } from '../../game/registry';
import { CB } from './config';
import { cameraYaw, type CrowdBrush } from './CrowdBrush';
import { normalizeWord } from './font';
import { strokeCap } from './Shapes';
import { isBehaviour, isLook, isShape, type Behaviour, type Facing, type LookMode, type Shape } from './types';

/**
 * G05 · `crowd …` (alias crowdbrush). Coordinates are ABSOLUTE x z (like `target`), or `here` (the crosshair /
 * your spot) / `ahead N` (N m in front of you). Words after the numbers in any order: a behaviour (stand cheer dance
 * film march panic domino), a look (random me teams uniform), `yaw D` (game yaw, 0 = +Z) / `heading D` (compass,
 * 0 = north), `cell M`, `ring` / `fill` / `rows N`, `in` / `out`, `seed N`, `quiet`.
 */
export const CROWD_DOC =
  'crowd line X1 Z1 X2 Z2 <n> [behaviour] [look] · crowd block X Z <w> <d> <n> [behaviour] [yaw D|heading D] · ' +
  'crowd circle X Z <r> <n> [behaviour] [ring|fill|rows N] [in|out] · crowd spray X Z <r> <n> [behaviour] · ' +
  'crowd text "WORD" X Z [cell M] [yaw D|heading D] [behaviour] · crowd here <n> <behaviour> [block|circle|line] · ' +
  '(X Z = absolute, or here / ahead N) · crowd poke [last] · crowd undo|redo|clear|restore|count · ' +
  'crowd wave · crowd film|cheer|panic [X Z|here|ahead N] (C04 reactions on painted people; film defaults to you) · ' +
  'crowd brush [open|close] [shape] [n] [behaviour] [look] [at X Z|ahead N] · crowd slowmo on|off · ' +
  'behaviours: stand cheer dance film march panic domino · looks: random me teams uniform · face you|along|random|in|out';

const _at = new THREE.Vector3();

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
};

interface Opts {
  beh: Behaviour | null;
  look: LookMode | null;
  rot: number | null;
  cell: number | null;
  rows: number | null;
  face: Facing;
  seed: number | undefined;
  quiet: boolean;
  shape: Shape | null;
}

function parseOpts(words: string[]): Opts {
  const o: Opts = { beh: null, look: null, rot: null, cell: null, rows: null, face: 0, seed: undefined, quiet: false, shape: null };
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (isBehaviour(w)) o.beh = w;
    else if (w === 'cheering' || w === 'clap') o.beh = 'cheer';
    else if (w === 'dancing') o.beh = 'dance';
    else if (w === 'filming' || w === 'phones') o.beh = 'film';
    else if (w === 'marching') o.beh = 'march';
    else if (w === 'dominoes' || w === 'dominos') o.beh = 'domino';
    else if (isLook(w)) o.look = w;
    else if (w === 'team') o.look = 'teams';
    else if (isShape(w)) o.shape = w;
    else if (w === 'yaw' && num(words[k + 1]) !== null) o.rot = (num(words[++k])! * Math.PI) / 180;
    else if ((w === 'heading' || w === 'facing') && num(words[k + 1]) !== null) o.rot = Math.PI - (num(words[++k])! * Math.PI) / 180;
    else if (w === 'cell' && num(words[k + 1]) !== null) o.cell = num(words[++k]);
    else if (w === 'rows' && num(words[k + 1]) !== null) o.rows = num(words[++k]);
    else if (w === 'ring') o.rows = o.rows ?? 1;
    else if (w === 'fill' || w === 'filled' || w === 'disc') o.rows = 0;
    else if (w === 'in' || w === 'inward') o.face = 4;
    else if (w === 'out' || w === 'outward') o.face = 5;
    else if (w === 'face' && words[k + 1]) {
      const f = words[++k];
      o.face = f === 'camera' || f === 'you' || f === 'me' ? 1 : f === 'along' ? 2 : f === 'random' ? 3 : f === 'in' ? 4 : f === 'out' ? 5 : 0;
    }
    else if (w === 'seed' && num(words[k + 1]) !== null) o.seed = num(words[++k])! | 0;
    else if (w === 'quiet') o.quiet = true;
  }
  return o;
}

/** A position at args[k] (ABSOLUTE): "X Z", "here" (the crosshair point, else you), "ahead N". */
function position(ctx: GameContext, args: string[], k: number): { ax: number; az: number; used: number } | null {
  const off = ctx.origin.offset;
  const w = args[k];
  if (w === 'ahead' || w === 'front') {
    const d = num(args[k + 1]) ?? 40;
    const p = playerPos(ctx);
    const yaw = cameraYaw(ctx);
    return { ax: p.x + Math.sin(yaw) * d + off.x, az: p.z + Math.cos(yaw) * d + off.z, used: num(args[k + 1]) !== null ? 2 : 1 };
  }
  if (w === 'here' || w === 'me') {
    const p = playerPos(ctx);
    return { ax: p.x + off.x, az: p.z + off.z, used: 1 };
  }
  const x = num(args[k]);
  const z = num(args[k + 1]);
  if (x === null || z === null) return null;
  return { ax: x, az: z, used: 2 };
}

function playerPos(ctx: GameContext): { x: number; z: number } {
  const m = ctx.game.mode;
  if (m === 'car' && ctx.vehicle.active) return ctx.vehicle.state.position;
  if (m === 'plane' && ctx.planes?.active) return ctx.planes.state.position;
  const a = ctx.control?.active as { position?: { x: number; z: number } } | undefined;
  if (a?.position) return a.position;
  return ctx.engine.camera.position;
}

export function registerCrowdCommands(get: () => CrowdBrush | null): void {
  registerAgentCommand(
    'crowd',
    (args, raw, ctx) => {
      const cb = get();
      if (!cb) return 'error: the crowd brush is off';
      const sub = args[0] ?? 'count';
      const s = cb.settings;
      const report = (rt: { count: number } | null, what: string): string => {
        if (!rt) return `error: nothing to paint there (water, walls, or no ground streamed yet)`;
        const c = cb.count();
        return `painted ${rt.count} people (${what}) · ${c.painted} / ${c.cap} painted`;
      };
      switch (sub) {
        case 'count':
        case 'json':
          return JSON.stringify(cb.count());
        case 'undo':
          return cb.undo();
        case 'redo':
          return cb.redo();
        case 'clear':
          return cb.clear(!args.includes('now'));
        case 'restore':
        case 'reset':
          return cb.restore();
        case 'poke':
        case 'push':
          return cb.poke(args[1] === 'last');
        case 'wave': {
          const r = cb.wave();
          return r ? `🌊 ${r}` : 'error: no painted crowd within 3 km (paint one: crowd here 300 cheer block)';
        }
        case 'film':
        case 'phones':
        case 'cheer':
        case 'panic':
        case 'scare': {
          // at X Z / here / ahead N; default: you (filming = everyone films YOU)
          const at = args.length > 1 ? position(ctx, args, 1) : null;
          if (args.length > 1 && !at) return `error: crowd ${sub} [X Z | here | ahead N]`;
          const off = ctx.origin.offset;
          const pp = playerPos(ctx);
          const lx = at ? at.ax - off.x : pp.x;
          const lz = at ? at.az - off.z : pp.z;
          const gy = ctx.world.groundHeightAt(lx, lz);
          const py = (pp as { y?: number }).y;
          _at.set(lx, at || py === undefined ? (Number.isFinite(gy) ? gy : 0) + 1.5 : py + 1, lz);
          const kind = sub === 'phones' ? 'film' : sub === 'scare' ? 'panic' : sub;
          const n = cb.react(kind, _at);
          if (!n) return `error: no calm painted people in reach for ${kind} (paint some: crowd here 200 stand block)`;
          return kind === 'film' ? `📱 ${n} painted people raise their phones` : kind === 'cheer' ? `🙌 ${n} painted people cheer` : `😱 ${n} painted people run from the panic wave`;
        }
        case 'slowmo': {
          const on = args[1] !== 'off';
          cb.setting('slowmo', on);
          return `domino slow-mo ${on ? 'on' : 'off'}`;
        }
        case 'brush': {
          if (args[1] === 'close' || args[1] === 'off' || args[1] === 'done') return cb.brush.close();
          const rest = args.slice(args[1] === 'open' || args[1] === 'on' ? 2 : 1);
          const o = parseOpts(rest);
          let n: number | undefined;
          for (const w of rest) if (num(w) !== null && n === undefined) n = num(w)!;
          let at: { ax: number; az: number } | null = null;
          const ai = rest.findIndex((w) => w === 'at' || w === 'ahead');
          if (ai >= 0) {
            const p = rest[ai] === 'at' ? position(ctx, rest, ai + 1) : position(ctx, rest, ai);
            if (p) at = p;
            if (rest[ai] === 'ahead' && n !== undefined && num(rest[ai + 1]) === n) n = undefined;
          }
          return cb.brush.open({ shape: o.shape ?? undefined, beh: o.beh ?? undefined, look: o.look ?? undefined, count: n, ax: at?.ax, az: at?.az });
        }
        case 'shape':
          if (!isShape(args[1] ?? '')) return 'error: shapes: line block circle spray text';
          cb.setting('shape', args[1] as Shape);
          return `brush shape ${args[1]}`;
        case 'behaviour':
        case 'behavior':
          if (!isBehaviour(args[1] ?? '')) return 'error: behaviours: stand cheer dance film march panic domino';
          cb.setting('beh', args[1] as Behaviour);
          return `brush behaviour ${args[1]}`;
        case 'look':
        case 'looks':
          if (!isLook(args[1] ?? '')) return 'error: looks: random me teams uniform';
          cb.setting('look', args[1] as LookMode);
          return `brush look ${args[1]}`;
        case 'line': {
          const a = position(ctx, args, 1);
          if (!a) return 'error: crowd line X1 Z1 X2 Z2 <n> [behaviour]';
          const b = position(ctx, args, 1 + a.used);
          if (!b) return 'error: crowd line X1 Z1 X2 Z2 <n> [behaviour]';
          const k = 1 + a.used + b.used;
          const len = Math.sqrt((b.ax - a.ax) ** 2 + (b.az - a.az) ** 2);
          const n = num(args[k]) ?? Math.max(2, Math.round(len / s.spacing) + 1);
          const o = parseOpts(args.slice(k + 1));
          const beh = o.beh ?? 'stand';
          // the spacing that fits n people along the line (never tighter than 0.55 m)
          const spacing = Math.max(0.55, n > 1 ? len / (n - 1) : CB.line.spacing);
          const def = cb.makeDef('line', beh, o.look ?? 'random', n, [a.ax, a.az, b.ax, b.az], spacing, 0, 0, o.face, '', o.seed);
          return report(cb.paint(def, null, { quiet: o.quiet }), `line, ${beh}`);
        }
        case 'block': {
          const p = position(ctx, args, 1);
          if (!p) return 'error: crowd block X Z <w> <d> <n> [behaviour] [yaw D]';
          const k = 1 + p.used;
          const w = num(args[k]) ?? 20;
          const d = num(args[k + 1]) ?? 12;
          const n = num(args[k + 2]) ?? Math.round(w * d * s.density);
          const o = parseOpts(args.slice(k + 3));
          const beh = o.beh ?? 'stand';
          const rot = o.rot ?? cameraYaw(ctx);
          const def = cb.makeDef('block', beh, o.look ?? 'random', n, [p.ax, p.az], Math.max(1, w), Math.max(1, d), rot, o.face, '', o.seed);
          return report(cb.paint(def, null, { quiet: o.quiet }), `block ${w}×${d} m, ${beh}`);
        }
        case 'circle':
        case 'ring': {
          const p = position(ctx, args, 1);
          if (!p) return 'error: crowd circle X Z <r> <n> [behaviour] [ring|fill]';
          const k = 1 + p.used;
          const r = num(args[k]) ?? 12;
          const n = num(args[k + 1]) ?? Math.round((2 * Math.PI * r) / CB.circle.spacing);
          const o = parseOpts(args.slice(k + 2));
          const beh = o.beh ?? 'cheer';
          const rows = sub === 'ring' && o.rows === null ? 1 : o.rows ?? 1;
          const def = cb.makeDef('circle', beh, o.look ?? 'random', n, [p.ax, p.az], Math.max(1, r), rows, 0, o.face, '', o.seed);
          return report(cb.paint(def, null, { quiet: o.quiet }), `${rows ? 'ring' : 'disc'} r ${r} m, ${beh}`);
        }
        case 'spray':
        case 'mob': {
          const p = position(ctx, args, 1);
          if (!p) return 'error: crowd spray X Z <r> <n> [behaviour]';
          const k = 1 + p.used;
          const r = num(args[k]) ?? s.sprayR;
          const n = Math.min(strokeCap(), num(args[k + 1]) ?? 80);
          const o = parseOpts(args.slice(k + 2));
          const beh = o.beh ?? 'stand';
          const def = cb.makeDef('spray', beh, o.look ?? 'random', n, [p.ax, p.az, n], Math.max(1, r), 0, 0, o.face, '', o.seed);
          return report(cb.paint(def, null, { quiet: o.quiet }), `spray r ${r} m, ${beh}`);
        }
        case 'text':
        case 'word': {
          // the word keeps its case from the raw line: crowd text "HI MOM" X Z …
          const m = /(?:text|word)\s+(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(raw);
          const word = normalizeWord(m ? m[1] ?? m[2] ?? m[3] ?? '' : '', Math.max(1, Math.round(CB.text.letters)));
          if (!word) return 'error: crowd text "WORD" X Z [cell M] [yaw D]';
          // skip the word's tokens in the lowercased args
          const tokens = (m ? m[1] ?? m[2] ?? m[3] ?? '' : '').trim().split(/\s+/).filter(Boolean).length || 1;
          const k0 = 1 + tokens;
          const p = position(ctx, args, k0);
          if (!p) return 'error: crowd text "WORD" X Z [cell M] [yaw D]';
          const o = parseOpts(args.slice(k0 + p.used));
          const beh = o.beh ?? 'stand';
          const cell = Math.max(CB.text.min, Math.min(CB.text.max, o.cell ?? s.cell));
          const rot = o.rot ?? cameraYaw(ctx);
          const def = cb.makeDef('text', beh, o.look ?? 'random', strokeCap(), [p.ax, p.az], cell, 0, rot, o.face, word, o.seed);
          return report(cb.paint(def, null, { quiet: o.quiet }), `"${word}" cell ${cell} m, ${beh}`);
        }
        case 'here': {
          const n = num(args[1]) ?? s.count;
          const o = parseOpts(args.slice(2));
          const beh = o.beh ?? s.beh;
          const shape = o.shape ?? 'block';
          const p = playerPos(ctx);
          const off = ctx.origin.offset;
          const yaw = cameraYaw(ctx);
          const side = Math.sqrt(n / Math.max(0.3, s.density));
          const ringR = Math.max(3, (n * CB.circle.spacing) / (2 * Math.PI * Math.max(1, o.rows ?? 1)));
          const dist = shape === 'circle' ? ringR + 9 : 10 + side * 0.8;
          const ax = p.x + Math.sin(yaw) * dist + off.x;
          const az = p.z + Math.cos(yaw) * dist + off.z;
          let def;
          if (shape === 'circle') def = cb.makeDef('circle', beh, o.look ?? s.look, n, [ax, az], o.rows === 0 ? Math.max(3, Math.sqrt(n / 1.1 / Math.PI)) : ringR, o.rows ?? 1, 0, o.face, '', o.seed);
          else if (shape === 'line') {
            const rx = -Math.cos(yaw);
            const rz = Math.sin(yaw);
            const sp = beh === 'domino' ? CB.domino.spacing : s.spacing;
            const half2 = (n * sp) / 2;
            def = cb.makeDef('line', beh, o.look ?? s.look, n, [ax - rx * half2, az - rz * half2, ax + rx * half2, az + rz * half2], sp, 0, 0, o.face, '', o.seed);
          } else def = cb.makeDef('block', beh, o.look ?? s.look, n, [ax, az], side * 1.4, side / 1.4, yaw, o.face, '', o.seed);
          return report(cb.paint(def, null, { quiet: o.quiet }), `${shape} in front of you, ${beh}`);
        }
        case 'stroke': {
          // bookmark line: crowd stroke <shape> <beh> <look> seed S n N w W d D rot R face F focus X Z [word W] pts …
          const shape = args[1];
          const beh = args[2];
          const look = args[3];
          if (!isShape(shape ?? '') || !isBehaviour(beh ?? '') || !isLook(look ?? '')) return 'error: crowd stroke <shape> <behaviour> <look> …';
          const get1 = (key: string, def: number) => {
            const i = args.indexOf(key);
            return i >= 0 ? num(args[i + 1]) ?? def : def;
          };
          const pi = args.indexOf('pts');
          const pts: number[] = [];
          if (pi >= 0) for (let i = pi + 1; i < args.length; i++) {
            const v = num(args[i]);
            if (v !== null) pts.push(v);
          }
          if (!pts.length) return 'error: crowd stroke … pts X Z …';
          const wi = args.indexOf('word');
          const rawWord = wi >= 0 ? (/\bword\s+(\S+)/i.exec(raw)?.[1] ?? args[wi + 1] ?? '') : '';
          const def = cb.makeDef(
            shape as Shape, beh as Behaviour, look as LookMode, get1('n', 100), pts, get1('w', 1), get1('d', 0), get1('rot', 0),
            Math.max(0, Math.min(5, Math.round(get1('face', 0)))) as Facing, rawWord.replace(/_/g, ' '), get1('seed', 1) | 0,
          );
          const fi = args.indexOf('focus');
          if (fi >= 0) {
            def.fx = num(args[fi + 1]) ?? def.fx;
            def.fz = num(args[fi + 2]) ?? def.fz;
          }
          return report(cb.paint(def, null, { quiet: true }), `${shape}, ${beh}`);
        }
        default:
          return `error: ${CROWD_DOC}`;
      }
    },
    CROWD_DOC,
    { feature: 'crowdbrush', aliases: ['crowdbrush'] },
  );
}
