import * as THREE from 'three';
import { playerPose } from '../../game/coreCommands';
import { PHOTO } from './config';
import { FILTERS } from './Grade';
import type { Photo } from './Photo';
import type { TrackOptions } from './Photo';
import { fmtDist, MASKS, TRACK_ANGLE, type MaskId, type TrackAngle } from './types';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _f = new THREE.Vector3();

const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));

/** Take "<key> N" out of words (returns N or undefined). */
function take(words: string[], key: string): number | undefined {
  const i = words.indexOf(key);
  if (i < 0) return undefined;
  const v = num(words[i + 1]);
  if (!Number.isFinite(v)) return undefined;
  words.splice(i, 2);
  return v;
}

/** Floor (ground or water) under a LOCAL point. */
function floorAt(p: Photo, x: number, z: number): number {
  return p.free.floor(x, z);
}

/**
 * A point phrase → LOCAL point into out: `X Y Z` (ABSOLUTE x/z, y = height), `X Z`, `ahead N`, `me|player|car|here`,
 * `cam`, or any place / target phrase (`commands.findTarget`). `up H` = height over the floor (default defUp).
 */
function parsePoint(p: Photo, words: string[], defUp: number, out: THREE.Vector3): string | null {
  const ctx = p.ctx;
  const w = words.slice();
  const up = take(w, 'up') ?? defUp;
  const o = ctx.origin.offset;
  if (!w.length) return 'missing point';
  const n = w.map(num);
  if (w.length >= 3 && Number.isFinite(n[0]) && Number.isFinite(n[1]) && Number.isFinite(n[2])) {
    out.set(n[0] - o.x, n[1], n[2] - o.z);
    return null;
  }
  if (w.length >= 2 && Number.isFinite(n[0]) && Number.isFinite(n[1])) {
    out.set(n[0] - o.x, 0, n[1] - o.z);
    out.y = floorAt(p, out.x, out.z) + up;
    return null;
  }
  const w0 = w[0];
  if (w0 === 'ahead' || w0 === 'behind') {
    const d = Number.isFinite(n[1]) ? n[1] : 50;
    const me = playerPose(ctx);
    out.copy(me.position).addScaledVector(me.forward, w0 === 'ahead' ? d : -d);
    out.y = floorAt(p, out.x, out.z) + up;
    return null;
  }
  if (w0 === 'me' || w0 === 'player' || w0 === 'car' || w0 === 'here' || w0 === 'you') {
    const me = playerPose(ctx);
    out.copy(me.position);
    out.y += Math.min(up, 2);
    return null;
  }
  if (w0 === 'cam' || w0 === 'camera') {
    out.copy(ctx.engine.camera.position);
    return null;
  }
  const t = ctx.commands.findTarget(w);
  if (!t) return `unknown point "${w.join(' ')}" (X Y Z · X Z · ahead N · me · a place)`;
  out.set(t.x - o.x, 0, t.z - o.z);
  const aim = ctx.commands.aimAt(t.x, t.z);
  out.y = aim !== null && Number.isFinite(aim) ? aim : floorAt(p, out.x, out.z) + up;
  return null;
}

/** Split "<a…> look <b…> fov F roll D snap" into parts. */
function split(words: string[]): { at: string[]; look: string[] | null; fov?: number; roll?: number; snap: boolean } {
  const w = words.slice();
  const fov = take(w, 'fov');
  const roll = take(w, 'roll');
  const si = w.indexOf('snap');
  const snap = si >= 0;
  if (snap) w.splice(si, 1);
  const li = w.indexOf('look');
  if (li < 0) return { at: w, look: null, fov, roll, snap };
  return { at: w.slice(0, li), look: w.slice(li + 1), fov, roll, snap };
}

function ensureFree(p: Photo): string | null {
  if (p.mode !== 'free') p.setMode('free');
  return p.mode === 'free' ? null : 'error: free cam needs the game running (state driving)';
}

const absText = (p: Photo, v: THREE.Vector3) => {
  const o = p.ctx.origin.offset;
  return `${Math.round(v.x + o.x)} ${Math.round(v.y)} ${Math.round(v.z + o.z)}`;
};

const ME = new Set(['me', 'you', 'player']);

/** `freecam track me [side|left|behind|front|low] [dist D] [up H] [smooth S] [fov F] [over S]` · `freecam track off`. */
function cmdTrack(p: Photo, args: string[]): string {
  const w = args.slice();
  if (w[0] === 'off' || w[0] === 'stop') {
    if (!p.trackAngle) return 'freecam: was not tracking';
    p.track('off');
    return `freecam: tracking off, the camera stays at ${absText(p, p.free.pos)} (freecam off = the game camera)`;
  }
  const o: TrackOptions = { dist: take(w, 'dist'), up: take(w, 'up'), smooth: take(w, 'smooth'), fov: take(w, 'fov'), over: take(w, 'over') };
  let angle: TrackAngle | null = null;
  for (const x of w) {
    if (ME.has(x) || x === 'on') continue;
    if (x === 'low') o.low = true;
    else if (x === 'right') angle = 'side';
    else if (x in TRACK_ANGLE) angle = x as TrackAngle;
    else return `error: freecam track: "${x}"? (me · side left behind front low · dist D · up H · smooth S · fov F · over S · off)`;
  }
  // only numbers given: keep the angle on screen
  if (!angle && !o.low && p.trackAngle) {
    angle = p.trackAngle;
    o.low = p.tracksLow;
    o.dist ??= p.free.trackDist;
  }
  angle ??= o.low ? 'low' : 'side';
  const err = p.track(angle, o);
  if (err) return `error: ${err}`;
  return `freecam: tracking you, ${angle}${o.low && angle !== 'low' ? ' low' : ''}, ${Math.round((o.dist ?? p.trackGoal) * 10) / 10} m away, time ${Math.round(p.time * 100)} %`;
}

export function cmdFreecam(p: Photo, args: string[]): string {
  const a0 = args[0] ?? 'on';
  if (a0 === 'off' || a0 === 'exit') {
    p.setMode('off');
    return 'freecam: off (time, HUD and your camera back)';
  }
  if (a0 === 'on' || a0 === 'toggle') {
    if (a0 === 'toggle' && p.mode === 'free') {
      p.setMode('off');
      return 'freecam: off';
    }
    const e = ensureFree(p);
    return e ?? `freecam: on at ${absText(p, p.free.pos)}, time ${Math.round(p.time * 100)} % (F2 exits)`;
  }
  if (a0 === 'track' || a0 === 'follow') return cmdTrack(p, args.slice(1));
  if (a0 === 'speed') {
    const v = num(args[1]);
    if (!Number.isFinite(v)) return 'error: freecam speed <m/s>';
    p.setSpeed(v);
    return `freecam: speed ${Math.round(v)} m/s`;
  }
  if (a0 === 'at' || a0 === 'look') {
    const e = ensureFree(p);
    if (e) return e;
    const s = split(args.slice(1));
    const parts: string[] = [];
    if (a0 === 'at') {
      const err = parsePoint(p, s.at, 10, _a);
      if (err) return `error: ${err}`;
      let look: THREE.Vector3 | null = null;
      if (s.look) {
        const err2 = parsePoint(p, s.look, 12, _b);
        if (err2) return `error: look: ${err2}`;
        look = _b;
      }
      // a cut: no smoothing glide across the map
      p.free.place(_a, look, s.snap || _a.distanceTo(p.free.shown) > 30);
      parts.push(`at ${absText(p, _a)}`);
      if (look) parts.push(`looking at ${absText(p, _b)} (${fmtDist(_a.distanceTo(_b))})`);
    } else {
      if (p.free.tracking && ME.has(s.at[0])) {
        p.free.aimAt(null);
        parts.push('tracking, looking at you');
      } else {
        const err = parsePoint(p, s.at, 12, _b);
        if (err) return `error: ${err}`;
        p.free.aimAt(_b);
        parts.push(`looking at ${absText(p, _b)}${p.free.tracking ? ' (still tracking you)' : ''}`);
      }
    }
    if (s.fov !== undefined) {
      p.setFov(s.fov);
      parts.push(`fov ${Math.round(p.free.fov)}°`);
    }
    if (s.roll !== undefined) p.setRollDeg(s.roll);
    return `freecam: ${parts.join(', ')}`;
  }
  if (a0 === 'move') {
    const e = ensureFree(p);
    if (e) return e;
    const w = args.slice(1);
    const over = take(w, 'over') ?? 2;
    const fwd = take(w, 'forward') ?? 0;
    const back = take(w, 'back') ?? 0;
    const right = take(w, 'right') ?? 0;
    const left = take(w, 'left') ?? 0;
    const upv = take(w, 'up') ?? 0;
    const down = take(w, 'down') ?? 0;
    _a.copy(p.free.pos);
    if (fwd || back || right || left || upv || down) {
      p.free.forward(_f);
      _a.addScaledVector(_f, fwd - back);
      _b.set(-Math.cos(p.free.yaw), 0, Math.sin(p.free.yaw));
      _a.addScaledVector(_b, right - left);
      _a.y += upv - down;
    } else {
      const n = w.map(num);
      if (!(Number.isFinite(n[0]) && Number.isFinite(n[1]) && Number.isFinite(n[2]))) return 'error: freecam move <dx dy dz> over S · or forward N [up N] [right N] over S';
      _a.x += n[0];
      _a.y += n[1];
      _a.z += n[2];
    }
    p.free.moveTo(_a, over);
    return `freecam: moving to ${absText(p, _a)} over ${over} s`;
  }
  return 'error: freecam on|off|at|look|move|track|speed';
}

export function cmdPhoto(p: Photo, args: string[]): string {
  const a0 = args[0] ?? '';
  const g = p.grade.params;
  const v1 = num(args[1]);
  switch (a0) {
    case '':
    case 'status':
      return `photo: ${JSON.stringify(p.json())}`;
    case 'filter':
    case 'look': {
      const id = (args[1] ?? 'none').replace(/-/g, '');
      if (!p.setFilter(id)) return `error: filters: ${FILTERS.map((f) => f.id).join(', ')}`;
      return `photo: filter ${g.filter}`;
    }
    case 'fov':
    case 'lens':
      if (!Number.isFinite(v1)) return 'error: photo fov <8..120>';
      if (p.mode !== 'free') p.setMode('free');
      p.setFov(v1);
      return `photo: fov ${Math.round(p.free.fov)}°`;
    case 'roll':
    case 'dutch':
      if (!Number.isFinite(v1)) return 'error: photo roll <-30..30>';
      p.setRollDeg(v1);
      return `photo: dutch roll ${Math.round(v1)}°`;
    case 'dof':
    case 'focus': {
      const w = args[1];
      if (w === 'off') {
        g.dof = false;
        p.view.sync();
        return 'photo: depth of field off';
      }
      p.grade.enabled = true;
      if (w === 'auto' || w === undefined) {
        const d = p.autoFocus();
        if (d === null) return 'error: nothing under the crosshair to focus on';
      } else if (Number.isFinite(v1)) {
        g.dof = true;
        p.setFocus(v1);
      } else return 'error: photo dof <focus m|auto|off> [f/N]';
      const fa = args.find((x) => x.startsWith('f/') || x.startsWith('f'));
      const fn = fa ? parseFloat(fa.replace(/^f\/?/, '')) : NaN;
      if (Number.isFinite(fn)) g.aperture = THREE.MathUtils.clamp(fn, 1.4, 22);
      p.view.sync();
      return `photo: focus ${fmtDist(g.focus)} f/${g.aperture} (${p.blurLabel()})`;
    }
    case 'tilt':
    case 'tiltshift':
      g.tilt = args[1] !== 'off';
      if (g.tilt) p.grade.enabled = true;
      p.view.sync();
      return `photo: tilt-shift ${g.tilt ? 'on' : 'off'}`;
    case 'letterbox':
    case 'mask':
    case 'aspect': {
      const m = (args[1] ?? '2.39') as MaskId;
      const id: MaskId = m === ('none' as string) ? 'off' : MASKS.includes(m) ? m : (m as string) === '239' ? '2.39' : (m as string) === '185' ? '1.85' : (m as string) === '916' || (m as string) === 'vertical' ? '9:16' : 'off';
      p.setMask(id);
      return `photo: mask ${id}${id !== 'off' && p.mode === 'off' ? ' (shows in free cam / drone)' : ''}`;
    }
    case 'time':
    case 'speed':
      if (!Number.isFinite(v1)) return 'error: photo time 0..1';
      p.setTime(v1 > 1 ? v1 / 100 : v1);
      return `photo: time ${Math.round(p.time * 100)} %`;
    case 'pause':
    case 'freeze':
      p.setTime(0);
      return 'photo: time frozen';
    case 'play':
      p.setTime(1);
      return 'photo: time 100 %';
    case 'exposure':
    case 'ev':
      if (!Number.isFinite(v1)) return 'error: photo exposure <-2..2>';
      g.ev = THREE.MathUtils.clamp(v1, -2, 2);
      p.grade.enabled = true;
      p.view.sync();
      return `photo: exposure ${g.ev} EV`;
    case 'vignette':
      g.vignette = Number.isFinite(v1) ? THREE.MathUtils.clamp(v1, 0, 1) : -1;
      p.grade.enabled = true;
      p.view.sync();
      return `photo: vignette ${g.vignette < 0 ? 'auto' : g.vignette}`;
    case 'grain':
      g.grain = Number.isFinite(v1) ? THREE.MathUtils.clamp(v1, 0, 1) : -1;
      p.grade.enabled = true;
      p.view.sync();
      return `photo: grain ${g.grain < 0 ? 'auto' : g.grain}`;
    case 'panel':
      if (p.mode === 'off') p.setMode('free');
      p.view.panel(args[1] !== 'off');
      return `photo: panel ${p.view.panelOpen ? 'open' : 'closed'}`;
    case 'underground':
      p.opts.underground = args[1] !== 'off';
      return `photo: underground ${p.opts.underground ? 'on' : 'off'}`;
    case 'leash':
      p.opts.leashOff = args[1] === 'off';
      return `photo: streaming leash ${p.opts.leashOff ? 'off' : `${PHOTO.leash} m (paused) / ${PHOTO.runLeash} m (running)`}`;
    case 'reset':
      g.filter = 'none';
      g.ev = 0;
      g.vignette = g.grain = -1;
      g.dof = g.tilt = false;
      p.setMask('off');
      p.setRollDeg(0);
      return 'photo: look reset';
    case 'off':
      p.setMode('off');
      return 'photo: off';
    case 'on':
    case 'free':
      p.setMode('free');
      return 'photo: free cam on';
    case 'drone':
      return cmdDrone(p, args.slice(1));
    case 'shot':
      return cmdShot(p, args.slice(1));
    case 'sweep':
      return p.sweep();
    default:
      return 'error: photo filter|fov|dof|tilt|letterbox|time|exposure|vignette|grain|roll|panel|reset|off';
  }
}

export function cmdDrone(p: Photo, args: string[]): string {
  const w = args.slice();
  const r = take(w, 'radius');
  const h = take(w, 'height');
  const spin = take(w, 'spin');
  if (r !== undefined) p.drone.radius = Math.max(0, r);
  if (h !== undefined) p.drone.height = Math.max(0, h);
  if (spin !== undefined) PHOTO.drone.spin = THREE.MathUtils.clamp(spin, -2, 2);
  const a0 = w[0] ?? 'on';
  if (a0 === 'off') {
    if (p.mode === 'drone') p.setMode('off');
    return 'drone: off';
  }
  if (a0 === 'auto') p.drone.radius = p.drone.height = 0;
  p.setMode('drone');
  if (p.mode !== 'drone') return 'error: the drone needs the game running';
  return `drone: orbiting${p.drone.radius > 0 ? ` at ${p.drone.radius} m` : ''}${p.drone.height > 0 ? `, ${p.drone.height} m up` : ''} · you keep control (drone off / F2 ends it)`;
}

export function cmdShot(p: Photo, args: string[]): string {
  const ss = args.includes('2x') || args.includes('ss');
  const save = !args.includes('nosave');
  const ctx = p.ctx;
  if (ctx.game.state === 'boot') return 'error: not ready';
  void p.shot({ ss, save }).then((r) => {
    if (r.startsWith('error')) p.view.caption(r, 3);
  });
  return `shot: taking it${ss ? ' (2× supersampled)' : ''} (features.photomode.lastShot has the size once encoded)`;
}
