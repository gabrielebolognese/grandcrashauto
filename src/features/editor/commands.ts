import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand, registry } from '../../game/registry';
import type { Editor } from './Editor';
import type { LayoutObject } from './Layout';

const DEG = Math.PI / 180;
const NAME = 'editor';
const FORMS = ['wall', 'line', 'grid', 'ring', 'spiral'] as const;
type Form = (typeof FORMS)[number];

interface PlaceArgs {
  query: string;
  at?: { x: number; z: number; y?: number };
  ahead?: number;
  yaw?: number;
  pitch?: number;
  roll?: number;
  scale?: number;
  count: number;
  spacing?: number;
  form?: Form;
  delay?: number;
}

const num = (w: string | undefined): number => (w === undefined ? NaN : Number(w));

/** Words → PlaceArgs (non-option words are the type query, so names with spaces work). */
function parsePlace(args: string[]): PlaceArgs | string {
  const out: PlaceArgs = { query: '', count: 1 };
  const q: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const n1 = num(args[i + 1]);
    switch (w) {
      case 'at': {
        const a = num(args[i + 1]);
        const b = num(args[i + 2]);
        const c = num(args[i + 3]);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return 'error: at X Z (ABSOLUTE metres) or at X Y Z';
        if (Number.isFinite(c)) {
          out.at = { x: a, y: b, z: c };
          i += 3;
        } else {
          out.at = { x: a, z: b };
          i += 2;
        }
        continue;
      }
      case 'ahead':
        if (!Number.isFinite(n1)) return 'error: ahead D (metres)';
        out.ahead = n1;
        i++;
        continue;
      case 'yaw':
      case 'heading':
        if (!Number.isFinite(n1)) return `error: ${w} DEG`;
        out.yaw = n1;
        i++;
        continue;
      case 'pitch':
        if (!Number.isFinite(n1)) return 'error: pitch DEG';
        out.pitch = n1;
        i++;
        continue;
      case 'roll':
        if (!Number.isFinite(n1)) return 'error: roll DEG';
        out.roll = n1;
        i++;
        continue;
      case 'scale':
      case 'size':
        if (!Number.isFinite(n1)) return 'error: scale S (0.1–10)';
        out.scale = n1;
        i++;
        continue;
      case 'count':
      case 'x':
        if (!Number.isFinite(n1)) return 'error: count N';
        out.count = Math.max(1, Math.min(500, Math.round(n1)));
        i++;
        continue;
      case 'spacing':
      case 'gap':
        if (!Number.isFinite(n1)) return 'error: spacing M';
        out.spacing = Math.max(0.2, n1);
        i++;
        continue;
      case 'delay':
        if (!Number.isFinite(n1)) return 'error: delay S';
        out.delay = Math.max(0, n1);
        i++;
        continue;
    }
    if ((FORMS as readonly string[]).includes(w)) {
      out.form = w as Form;
      continue;
    }
    const xn = /^x(\d+)$/.exec(w);
    if (xn) {
      out.count = Math.max(1, Math.min(500, parseInt(xn[1], 10)));
      continue;
    }
    // three bare numbers = ABSOLUTE x y z
    if (Number.isFinite(num(w)) && Number.isFinite(num(args[i + 1])) && Number.isFinite(num(args[i + 2])) && !out.at) {
      out.at = { x: num(w), y: num(args[i + 1]), z: num(args[i + 2]) };
      i += 2;
      continue;
    }
    q.push(w);
  }
  out.query = q.join(' ');
  if (!out.query) return 'error: put <type> [ahead D | at X Z | X Y Z] [yaw Y] [scale S] [count N spacing M] [wall|line|grid|ring|spiral] [delay S]';
  return out;
}

/** Offsets (right, forward) in metres for item i of n in a formation, + its yaw offset (rad). */
function formOffset(form: Form, i: number, n: number, sp: number, out: { r: number; f: number; yaw: number }): void {
  out.yaw = 0;
  switch (form) {
    case 'line':
      out.r = 0;
      out.f = i * sp;
      return;
    case 'grid': {
      const cols = Math.ceil(Math.sqrt(n));
      const c = i % cols;
      const row = Math.floor(i / cols);
      out.r = (c - (cols - 1) / 2) * sp;
      out.f = row * sp;
      return;
    }
    case 'ring': {
      const R = Math.max(3, (sp * n) / (2 * Math.PI));
      const a = (i / n) * Math.PI * 2;
      out.r = Math.sin(a) * R;
      out.f = R + Math.cos(a) * R * -1;
      out.yaw = -a; // tangent: they circle
      return;
    }
    case 'spiral': {
      // Archimedean spiral, constant spacing along the curve (r = b θ, arc ≈ b θ² / 2)
      const b = sp / (Math.PI * 0.9);
      const th = Math.sqrt((2 * (i + 1.5) * sp) / Math.max(0.01, b));
      const R = b * th;
      out.r = Math.cos(th) * R;
      out.f = Math.sin(th) * R;
      out.yaw = -th; // along the curve
      return;
    }
    default:
      out.r = (i - (n - 1) / 2) * sp;
      out.f = 0;
  }
}

const _p = new THREE.Vector3();

function placeCommand(ed: Editor, ctx: GameContext, args: string[]): string {
  const a = parsePlace(args);
  if (typeof a === 'string') return a;
  if (ed.state !== 'build') {
    const r = ed.open();
    if (r.startsWith('error')) return r;
  }
  const lay = ed.layout;
  if (!lay) return 'error: no layout';
  // the start marker
  if (/^(start|you|me|player)$/.test(a.query)) {
    const base = basePoint(ed, ctx, a);
    if (typeof base === 'string') return base;
    return ed.setStartFromCommand(_p, base.yaw / DEG - (a.yaw ?? 0));
  }
  const id = ed.resolveType(a.query);
  if (!id) return `error: nothing spawnable called "${a.query}" ("spawnables" lists them)`;
  const def = registry.spawnable(id)!;
  const base = basePoint(ed, ctx, a);
  if (typeof base === 'string') return base;
  const bx = _p.x;
  const by = _p.y;
  const bz = _p.z;
  const n = a.count;
  const form: Form = a.form ?? 'wall';
  const sp = a.spacing ?? Math.max(1.2, (def.footprint ?? 1.5) * 2.1);
  const fyaw = base.yaw;
  const fx = Math.sin(fyaw);
  const fz = Math.cos(fyaw);
  const rx = -Math.cos(fyaw);
  const rz = Math.sin(fyaw);
  const anchor = lay.world.anchor;
  const off = ctx.origin.offset;
  const ax = anchor.ax - off.x;
  const az = anchor.az - off.z;
  const objs: LayoutObject[] = [];
  const o = { r: 0, f: 0, yaw: 0 };
  for (let i = 0; i < n; i++) {
    formOffset(form, i, n, sp, o);
    const x = bx + rx * o.r + fx * o.f;
    const z = bz + rz * o.r + fz * o.f;
    const y = n > 1 || !a.at || a.at.y === undefined ? ed.surfaceAt(x, z, by + 4) : by;
    const yawDeg = (fyaw + o.yaw) / DEG - (a.yaw ?? 0);
    const rec: LayoutObject = {
      id: 0,
      t: id,
      p: [r3(x - ax), r3(y - anchor.ay), r3(z - az)],
      r: [r1(wrapDeg(yawDeg)), a.pitch ?? 0, a.roll ?? 0],
      s: a.scale !== undefined ? Math.max(0.1, Math.min(10, a.scale)) : 1,
    };
    if (a.delay !== undefined) rec.o = { delay: a.delay };
    objs.push(rec);
  }
  const made = ed.addObjects(objs);
  if (!made.length) return 'error: the layout is full';
  const first = made[0].o.id;
  const last = made[made.length - 1].o.id;
  return `placed ${made.length} × ${def.name}${made.length > 1 ? ` (${form}, ${r1(sp)} m apart)` : ''} · id${made.length > 1 ? `s ${first}–${last}` : ` ${first}`} · ${ed.count()} in the layout${def && /meteor|blast|lightning|strike|shockwave|traffic/.test(def.id) ? ' · fires on PLAY' : ''}`;
}

/** The base point of a place command into _p (LOCAL) + the frame yaw (rad). */
function basePoint(ed: Editor, ctx: GameContext, a: PlaceArgs): { yaw: number } | string {
  const off = ctx.origin.offset;
  if (a.at) {
    const x = a.at.x - off.x;
    const z = a.at.z - off.z;
    const y = a.at.y ?? ed.surfaceAt(x, z, ed.cam.ground(x, z) + 60);
    _p.set(x, y, z);
    return { yaw: ed.state === 'build' ? ed.cam.yaw : ctx.control.handoff().yaw };
  }
  if (a.ahead !== undefined) return ed.aheadPoint(a.ahead, _p);
  // the crosshair (screen centre), else 25 m ahead
  const el = ctx.engine.renderer.domElement.getBoundingClientRect();
  const h = ed.pick(el.left + el.width / 2, el.top + el.height / 2);
  if (h.ok && h.dist < 600) {
    _p.copy(h.p);
    return { yaw: ed.cam.yaw };
  }
  return ed.aheadPoint(25, _p);
}

function r1(v: number): number {
  return Math.round(v * 10) / 10;
}

function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function wrapDeg(d: number): number {
  let v = d % 360;
  if (v > 180) v -= 360;
  if (v < -180) v += 360;
  return v;
}

/** `… over T`: seconds for a scripted live edit (0 = at once). */
function overArg(args: string[]): number {
  const i = args.indexOf('over');
  const v = i >= 0 ? Number(args[i + 1]) : 0;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

export function registerEditorCommands(get: () => Editor | null): void {
  const off = 'error: the editor feature is off (?no=editor)';
  registerAgentCommand(
    'editor',
    (args, _raw, ctx) => {
      const ed = get();
      if (!ed) return off;
      const w = args[0] ?? 'status';
      switch (w) {
        case 'on':
        case 'open':
          return ed.open();
        case 'off':
        case 'close':
          return ed.close();
        case 'toggle':
          return ed.toggle();
        case 'play':
          return ed.play();
        case 'build':
          return ed.build();
        case 'new':
        case 'fresh':
          return ed.fresh();
        case 'snap': {
          const v = args[1];
          return ed.setSnap(v === 'off' ? 0 : Number(v));
        }
        case 'gizmo':
          if (args[1] === 'move' || args[1] === 'rotate' || args[1] === 'scale') {
            ed.setGizmo(args[1]);
            return `gizmo ${args[1]}`;
          }
          return 'error: editor gizmo move|rotate|scale';
        case 'speed': {
          const v = Number(args[1]);
          if (!Number.isFinite(v) || v <= 0) return 'error: editor speed M/S';
          ed.cam.speed = v;
          return `fly speed ${v} m/s`;
        }
        case 'start': {
          if (args[1] === 'as' && args[2]) return ed.startAs(args.slice(2).join(' '));
          if (args[1] === 'speed') {
            const v = Number(args[2]);
            return ed.setStartSpeed(Number.isFinite(v) ? v : 0, args[3] === 'kmh');
          }
          if (args[1] === 'off' || args[1] === 'none') return ed.clearStart();
          return placeCommand(ed, ctx, ['start', ...args.slice(1)]);
        }
        case 'select':
          return ed.selectCommand(args.slice(1));
        case 'delete':
        case 'remove':
          return ed.deleteCommand(args.slice(1));
        case 'duplicate':
        case 'dup':
          return ed.duplicate();
        case 'align':
          ed.align = args[1] === 'on' ? true : args[1] === 'off' ? false : !ed.align;
          return `align to the surface ${ed.align ? 'on (new objects tilt with the slope)' : 'off'}`;
        case 'group':
          return ed.group(true);
        case 'ungroup':
          return ed.group(false);
        case 'look': {
          const x = Number(args[1]);
          const z = Number(args[2]);
          if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: editor look X Z (ABSOLUTE)';
          return ed.lookAtAbs(x, z);
        }
        case 'scale':
        case 'size':
        case 'grow': {
          const v = Number(args[1]);
          if (!Number.isFinite(v) || v <= 0) return 'error: editor scale S [over T] (the selection, ×0.1–10; over T s = it grows on camera)';
          return ed.editSelection('scale', [v], overArg(args));
        }
        case 'move':
        case 'nudge': {
          const v = [Number(args[1]), Number(args[2]), Number(args[3])];
          if (!v.every(Number.isFinite)) return 'error: editor move DX DY DZ [over T] (metres, +X east, +Y up, +Z south)';
          return ed.editSelection('move', v, overArg(args));
        }
        case 'turn':
        case 'rotate': {
          const v = Number(args[1]);
          if (!Number.isFinite(v)) return 'error: editor turn DEG [over T] (+ = to the right)';
          return ed.editSelection('turn', [v], overArg(args));
        }
        case 'cam':
        case 'camera':
          return ed.cameraCommand(args.slice(1));
        case 'place':
        case 'put':
          return placeCommand(ed, ctx, args.slice(1));
        case 'status':
        case 'json':
          return JSON.stringify(ed.json());
        default:
          return 'error: editor on|off|toggle|play|build|new|place <type> …|snap <1|5|0.5|off>|gizmo move|rotate|scale|speed V|start [as <id>|speed V [kmh]|ahead D|off]|select all|none|<id>…|delete [all|<id>…]|duplicate|scale S [over T]|move DX DY DZ [over T]|turn D [over T]|look X Z|cam X Y Z [yaw D] [pitch D]|status';
      }
    },
    'editor on|off|toggle|play|build|new|place <type> … (= put)|snap 1|5|0.5|off|gizmo move|rotate|scale|speed V|start as <playable>|start ahead D|start speed V [kmh]|select all|none|<ids>|delete [all|<ids>]|duplicate|group|ungroup|scale S [over T]|move DX DY DZ [over T]|turn D [over T]|align on|off|look X Z|cam X Y Z [yaw D] [pitch D]|status · G06 world editor: a free-fly BUILD camera, place / move / rotate / duplicate / delete with undo, PLAY drops you in (everything goes live), BUILD rewinds the scene exactly',
    { feature: NAME },
  );
  // `place` is X04's (place c4 6): the editor's is `put` (and `editor place …`)
  registerAgentCommand(
    'put',
    (args, _raw, ctx) => {
      const ed = get();
      if (!ed) return off;
      return placeCommand(ed, ctx, args);
    },
    'put <type> [ahead D | at X Z | at X Y Z | X Y Z] [yaw Y] [pitch P] [roll R] [scale S] [count N] [spacing M] [wall|line|grid|ring|spiral] [delay S] · G06: add to the editor layout (opens the editor; same as "editor place …"). Type = any spawnable (barrel, tanker, ramp, explosives.barrelstack…); no position = the crosshair; yaw Y = degrees to the right of your view; count N = a wall across your view (line = along it, ring, spiral, grid); delay = seconds after PLAY for meteors / blasts / strikes; "put start ahead 5" = where PLAY drops you',
    { feature: NAME },
  );
  registerAgentCommand(
    'layout',
    (args, raw) => {
      const ed = get();
      if (!ed) return off;
      const lib = ed.lib;
      const w = args[0] ?? 'list';
      // names and codes keep their case: read them from the raw text
      const rest = raw.replace(/^\s*\S+\s+\S+\s*/, '').trim();
      switch (w) {
        case 'save':
          return lib.save(rest || undefined);
        case 'load':
        case 'open':
          if (!rest) return 'error: layout load <name | n | GL1-code>';
          return lib.load(rest);
        case 'code':
        case 'share': {
          const c = lib.code(args[1] === 'copy' ? (x) => ed.copyCode(x) : undefined);
          return c.startsWith('GL0-') ? `${c}  (works as is; the shorter GL1 code is ready a moment later: run "layout code" again)` : c;
        }
        case 'link': {
          const c = lib.code();
          return c.startsWith('error') ? c : lib.link(c);
        }
        case 'list':
        case 'saved':
          return lib.list();
        case 'delete':
        case 'remove':
          if (!rest) return 'error: layout delete <name | n>';
          return lib.remove(rest);
        case 'clear':
          return ed.clear();
        case 'new':
          return ed.fresh();
        case 'json': {
          const l = lib.capture();
          return l ? JSON.stringify(l) : 'error: no layout';
        }
        default:
          return 'error: layout save [name] | load <name|n|code> | code | link | list | delete <name|n> | clear | new | json';
      }
    },
    'layout save [name] | load <name | n | GL1-code> | code | link | list | delete <name|n> | clear | new | json · G06 editor layouts: up to 20 saved; "layout code" prints a share code (GL0 at once, run it again a moment later for the short GL1); "layout load GL1-…" opens one anywhere (flat world / teleport to its spot first, then BUILD); also ?layout=GL1-… in the URL',
    { feature: NAME },
  );
  registerAgentCommand('undo', () => get()?.undo() ?? off, 'undo · G06 editor: undo the last edit (BUILD)', { feature: NAME });
  registerAgentCommand('redo', () => get()?.redo() ?? off, 'redo · G06 editor: redo', { feature: NAME });
  registerAgentCommand('build', () => get()?.build() ?? off, 'build · G06 editor: back to BUILD: everything snaps back exactly as placed, the camera where you left it, the last run as a ghost trail', { feature: NAME });
  registerAgentCommand(
    'play',
    (_args, _raw, ctx) => {
      const ed = get();
      if (ed && ed.state === 'build') return ed.play();
      if (ed && ed.state === 'play') {
        // play again = a fresh take: rewind, then go
        const b = ed.build();
        if (b.startsWith('error')) return b;
        return ed.play();
      }
      ctx.game.play();
      return 'playing';
    },
    'play · in the G06 editor: PLAY the layout (you become the start playable, everything goes live; again = rewind + a fresh take); otherwise starts the game from the menu (as before)',
    { feature: NAME, override: true },
  );
}
