/**
 * T2-N17 · World clipboard (T2): copy any box of the world (a tower, a mountain slice with its forest, a ship, a pile-up)
 * and paste it anywhere as a heavy pre-fractured body that falls and breaks along its scan grid. Cut also removes the
 * original (city lots vanish, the ground is scooped out). Rotate / scale ×0.25–×8 / flip / stamp mode (a rain of copies).
 * PC Insert (Shift = paste, Ctrl = stamp), pad View + RB (POWER) when the clipboard was the last god power, phone
 * ☰ → World → Clipboard + the 📋 / 📌 button, map "Paste here" / "Copy this place", command `clip`.
 * Files: Clipboard.ts (system: input, ghost, scanner, cut), Scan.ts (scene → clip), Paste.ts (bodies, breaking),
 * Look.ts (chunk-matrix material, hologram), Thumbs.ts, Sound.ts, config.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { CB } from './config';
import { Clipboard, KEY_ACTION, type ClipboardApi } from './Clipboard';

const NAME = 'clipboard';

declare module '../../game/features' {
  interface FeatureMap {
    clipboard: ClipboardApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N17: a clip was scanned into the clipboard. */
    'clipboard.copied': { id: number; name: string; tris: number; cut: boolean };
    /** T2-N17: a paste appeared (LOCAL lowest point), mass kg. */
    'clipboard.pasted': { id: number; clip: number; position: THREE.Vector3; mass: number };
  }
}

let sys: Clipboard | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N17'],
  slot: 'postVehicle',
  order: 14,
  create: (ctx: GameContext) => {
    sys = new Clipboard(ctx);
    ctx.features.clipboard = sys;
    return sys;
  },
});

/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: () => string | undefined): void {
  window.setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
}

// ─────────────────────────────── god menu: World → Clipboard ───────────────────────────────
const SEC = 'Clipboard';
registerGodItem({
  id: 'clipboard.copy', tab: 'world', section: SEC, label: 'Copy (tap the world / the 📋 button)', icon: '📋', feature: NAME, kind: 'button',
  onPress: () =>
    soon(() => {
      const s = sys;
      if (!s) return undefined;
      s.armedTouch = true;
      s.armedCopy = true;
      s.cutArmed = false;
      s.used();
      return s.phone ? '📋 tap what to copy (or press 📋 = the screen centre)' : s.copyAim(false);
    }),
  command: 'clip copy ahead 80',
});
registerGodItem({
  id: 'clipboard.cut', tab: 'world', section: SEC, label: 'Cut (copy + remove the original)', icon: '✂️', feature: NAME, kind: 'button',
  onPress: () =>
    soon(() => {
      const s = sys;
      if (!s) return undefined;
      s.armedTouch = true;
      s.armedCopy = true;
      s.cutArmed = true;
      s.used();
      return s.phone ? '✂️ tap what to cut out of the world' : s.copyAim(true);
    }),
  command: 'clip copy ahead 80 cut',
});
registerGodItem({
  id: 'clipboard.paste', tab: 'world', section: SEC, label: 'Paste (ghost at the crosshair)', icon: '📌', feature: NAME, kind: 'button',
  onPress: () =>
    soon(() => {
      const s = sys;
      if (!s) return undefined;
      s.armedTouch = true;
      return s.openGhost();
    }),
  command: 'clip paste last ahead 120',
});
registerGodItem({
  id: 'clipboard.sky', tab: 'world', section: SEC, label: 'Paste in the sky (drops from 800 m ahead)', icon: '🎯', feature: NAME, kind: 'button',
  onPress: () => soon(() => (sys ? command(['paste', 'last', 'ahead', '150', 'alt', String(CB.skyAlt)], sys.ctx) : undefined)),
  command: `clip paste last ahead 150 alt ${CB.skyAlt}`,
});
registerGodItem({
  id: 'clipboard.stamp', tab: 'world', section: SEC, label: 'Stamp mode (every click pastes, hold = a rain of copies)', icon: '🔁', feature: NAME, kind: 'toggle',
  get: () => !!sys?.stamp,
  set: (v) => {
    if (sys) sys.toast(sys.setStamp(!!v));
  },
  command: 'clip stamp on',
});
registerGodItem({
  id: 'clipboard.slot', tab: 'world', section: SEC, label: 'Clip to paste (the last 6)', icon: '🗂️', feature: NAME, kind: 'choice',
  options: [1, 2, 3, 4, 5, 6].map((i) => ({ value: String(i), label: `#${i}` })),
  get: () => String(Math.max(1, (sys?.active ?? 0) + 1)),
  set: (v) => {
    const s = sys;
    if (!s) return;
    const c = s.clipList[Number(v) - 1];
    if (c) s.toast(s.select(c.id));
    else s.toast(`clip #${v} is empty`);
  },
  command: 'clip use 1',
});
registerGodItem({
  id: 'clipboard.scale', tab: 'world', section: SEC, label: 'Paste scale', icon: '⤢', feature: NAME, kind: 'choice',
  options: CB.scales.map((x, i) => ({ value: String(i), label: `×${x}` })),
  get: () => String(sys?.scaleIdx ?? 4),
  set: (v) => {
    if (sys) sys.scaleIdx = THREE.MathUtils.clamp(Number(v) | 0, 0, CB.scales.length - 1);
  },
  command: 'clip paste last ahead 200 scale 4',
});
registerGodItem({ id: 'clipboard.rotate', tab: 'world', section: SEC, label: 'Rotate the paste 45°', icon: '↻', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.rotate(3)), command: 'clip paste last ahead 120 rot 45' });
registerGodItem({ id: 'clipboard.flip', tab: 'world', section: SEC, label: 'Upside-down', icon: '🙃', feature: NAME, kind: 'toggle', get: () => !!sys?.flip, set: (v) => sys && (sys.flip = !!v), command: 'clip paste last ahead 120 flip' });
registerGodItem({ id: 'clipboard.break', tab: 'world', section: SEC, label: 'Break every paste', icon: '💥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.breakPastes('all')), command: 'clip break all' });
registerGodItem({ id: 'clipboard.clear', tab: 'world', section: SEC, label: 'Clear pastes', icon: '🧹', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.clear()), command: 'clip clear' });
registerGodItem({
  id: 'clipboard.button', tab: 'world', section: SEC, label: 'Show the 📋 button (phone)', icon: '📋', feature: NAME, kind: 'toggle',
  get: () => !!sys?.armedTouch,
  set: (v) => sys && (sys.armedTouch = !!v),
  command: 'clip arm on',
});

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N17',
  title: 'World clipboard',
  pitch: 'Copy anything. Paste it anywhere. It falls, and breaks along the scan lines.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Insert = copy what is under the crosshair (hold: preview box, mouse wheel = bigger / smaller, R = CUT: the original goes) · Shift+Insert = paste ghost (wheel = rotate 15°, Shift+wheel = scale ×0.25 – ×8, Insert = upside-down, click = place, right-click / Esc = cancel; aim at the sky = it drops from 800 m) · Ctrl+Insert = stamp mode (every click pastes, hold + drag = a rain of copies from 300 m) · the last 6 clips sit in the tray (click to pick)',
    pad: 'View + RB (POWER) when the clipboard was the last god power: tap = copy at the screen centre (hold LT too = cut), hold 0.4 s = paste ghost: D-pad ←/→ rotate, ↑/↓ scale, RT = place, B = cancel',
    phone: '☰ GOD → World → Clipboard: 📋 Copy / ✂️ Cut (then tap what to copy), 📌 Paste (tap the world to place, or the 📌 button = the screen centre, long-press = rotate), 🎯 Paste in the sky, 🔁 Stamp mode, ⤢ scale, 🙃 upside-down · the tray of the last 6 clips (tap to pick)',
  },
  actions: [KEY_ACTION, 'god.power'],
  tryIt: 'teleport city; clip copy ahead 80; clip paste last ahead 120 alt 400',
  caption: { pc: 'Insert on a tower, then Shift+Insert at the sky', pad: 'View + RB on a tower, then hold it at the sky', phone: '☰ → World → Clipboard → 📋, then 🎯' },
  icon: '📋',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));
registerBookmarkPart(NAME, () => sys?.bookmarkLines() ?? '');

// ─────────────────────────────── map actions ───────────────────────────────
registerMapAction({
  id: 'clipboard.paste',
  label: (_t, _ctx) => (sys && sys.clipList.length ? `📌 Paste ${sys.current()?.name ?? 'clip'} here (drop from ${CB.skyAlt} m)` : null),
  icon: '📌',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 38,
  toast: 'all',
  aliases: ['paste'],
  doc: 'drop the active clip from 800 m onto the spot (copy something first)',
  run: (t: MapTarget, ctx: GameContext) => {
    const s = sys;
    if (!s) return 'error: the clipboard feature is off';
    const o = ctx.origin.offset;
    return s.paste('last', new THREE.Vector3(t.ax - o.x, 0, t.az - o.z), { alt: CB.skyAlt });
  },
});

registerMapAction({
  id: 'clipboard.copy',
  label: '📋 Copy this place',
  icon: '📋',
  targets: ['place'],
  feature: NAME,
  order: 39,
  toast: 'all',
  aliases: ['copyplace'],
  doc: 'scan an 80 m box around the place into the clipboard',
  run: (t: MapTarget, ctx: GameContext) => {
    const s = sys;
    if (!s) return 'error: the clipboard feature is off';
    const o = ctx.origin.offset;
    const x = t.ax - o.x, z = t.az - o.z;
    const g = s.groundAt(x, z);
    const box = new THREE.Box3(new THREE.Vector3(x - 40, g - 10, z - 40), new THREE.Vector3(x + 40, g + 70, z + 40));
    return s.copyBox(box, { name: t.name ?? 'Place' });
  },
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'clip copy [ahead N|at <ax> <az>|here|<place words>] [box W H D] [cut] (no place = the crosshair) · clip copy box <ax> <ay> <az> <w> <h> <d> (a recipe: scanned once the area is near) · ' +
  'clip paste [<n>|last] [here|ahead N|at <ax> <az>|<place words>] [alt A] [scale S] [rot DEG] [flip] · clip stamp <ax> <az> <bx> <bz> [n N] [alt A] · clip stamp on|off · ' +
  'clip use <n> · clip list · clip break [all|last] · clip clear · clip arm on|off';

registerAgentCommand('clip', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['clipboard'] });

/** Your heading on the ground (car forward, else the camera). */
function aheadPoint(ctx: GameContext, d: number, out: THREE.Vector3): THREE.Vector3 {
  const s = sys!;
  const me = s.me(new THREE.Vector3());
  const dir = new THREE.Vector3();
  ctx.engine.camera.getWorldDirection(dir);
  try {
    const f = ctx.vehicle.state?.forward;
    if (ctx.game.mode === 'car' && f && f.lengthSq() > 1e-6) dir.copy(f);
  } catch {
    /* no car */
  }
  dir.y = 0;
  if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
  dir.normalize();
  out.copy(me).addScaledVector(dir, d);
  out.y = s.groundAt(out.x, out.z);
  return out;
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the clipboard feature is off';
  const verb = w[0] ?? 'list';
  // modifiers
  let alt = NaN, scale = NaN, rot = NaN, n = NaN;
  let flip = false, cut = false;
  let bw = NaN, bh = NaN, bd = NaN;
  const words: string[] = [];
  for (let i = 1; i < w.length; i++) {
    const x = w[i];
    const nx = Number(w[i + 1]);
    if ((x === 'alt' || x === 'altitude') && Number.isFinite(nx)) (alt = nx), i++;
    else if ((x === 'scale' || x === 'x') && Number.isFinite(nx)) (scale = nx), i++;
    else if ((x === 'rot' || x === 'yaw') && Number.isFinite(nx)) (rot = nx), i++;
    else if (x === 'n' && Number.isFinite(nx)) (n = nx), i++;
    else if (x === 'flip' || x === 'upside-down' || x === 'upsidedown') flip = true;
    else if (x === 'cut') cut = true;
    else if (x === 'box' && verb === 'copy' && Number.isFinite(nx) && Number.isFinite(Number(w[i + 2])) && Number.isFinite(Number(w[i + 3]))) {
      // `box W H D` (3 numbers) or a recipe `box ax ay az w h d` (6 numbers)
      const v = [1, 2, 3, 4, 5, 6].map((k) => Number(w[i + k]));
      if (v.every((q) => Number.isFinite(q))) {
        return s.recipe(v[0], v[1], v[2], Math.abs(v[3]), Math.abs(v[4]), Math.abs(v[5]), 'Recipe');
      }
      bw = v[0];
      bh = v[1];
      bd = v[2];
      i += 3;
    } else words.push(x);
  }
  const p = new THREE.Vector3();
  /** A place from words → LOCAL point on the ground (null = none given / unknown). */
  const where = (ws: string[]): THREE.Vector3 | null | 'error' => {
    if (!ws.length) return null;
    const o = ctx.origin.offset;
    if (ws[0] === 'here') return s.me(p);
    if (ws[0] === 'ahead') {
      const d = Number(ws[1]);
      return aheadPoint(ctx, Number.isFinite(d) && d > 0 ? d : 80, p);
    }
    if (ws[0] === 'at') {
      const ax = Number(ws[1]), az = Number(ws[2]);
      if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error';
      p.set(ax - o.x, 0, az - o.z);
      p.y = s.groundAt(p.x, p.z);
      return p;
    }
    const t = ctx.commands.findTarget(ws);
    if (!t) return 'error';
    p.set(t.x - o.x, 0, t.z - o.z);
    p.y = s.groundAt(p.x, p.z);
    return p;
  };
  switch (verb) {
    case 'list':
    case 'status':
      return JSON.stringify({ clips: s.clips(), pastes: s.pastes(), stamp: s.stamp });
    case 'copy':
    case 'cut': {
      const isCut = cut || verb === 'cut';
      if (!words.length && !Number.isFinite(bw)) return s.copyAim(isCut);
      const at = where(words);
      if (at === 'error') return `error: no place "${words.join(' ')}"`;
      const c = at ?? aheadPoint(ctx, 80, p);
      if (Number.isFinite(bw)) {
        const box = new THREE.Box3(new THREE.Vector3(c.x - bw / 2, c.y - Math.min(10, bh * 0.1), c.z - bd / 2), new THREE.Vector3(c.x + bw / 2, c.y - Math.min(10, bh * 0.1) + bh, c.z + bd / 2));
        return s.copyBox(box, { cut: isCut, name: words.join(' ') || 'Box' });
      }
      // the auto box of what stands there: a downward ray finds the thing (building roofs, bodies), else ground
      const name = words[0] === 'ahead' || words[0] === 'here' || words[0] === 'at' ? '' : words.join(' ');
      const box = new THREE.Box3();
      const hitName = autoBoxDown(ctx, c, box);
      return s.copyBox(box, { cut: isCut, name: name ? cap(name) : hitName });
    }
    case 'paste': {
      let id: number | 'last' = 'last';
      let ws = words;
      if (ws[0] === 'last') ws = ws.slice(1);
      else if (/^#?\d+$/.test(ws[0] ?? '')) {
        const k = Number(ws[0].replace('#', ''));
        const c = s.clipList[k - 1] ?? s.clipList.find((x) => x.id === k);
        if (!c) return `error: no clip ${ws[0]}`;
        id = c.id;
        ws = ws.slice(1);
      }
      const at = where(ws);
      if (at === 'error') return `error: no place "${ws.join(' ')}"`;
      const c = at ?? aheadPoint(ctx, 120, p);
      return s.paste(id, c, {
        alt: Number.isFinite(alt) ? alt : undefined,
        scale: Number.isFinite(scale) ? scale : undefined,
        yaw: Number.isFinite(rot) ? rot * (Math.PI / 180) : undefined,
        flip: flip || undefined,
      });
    }
    case 'stamp': {
      if (words[0] === 'on' || words[0] === 'off' || !words.length) return s.setStamp(words[0] !== 'off');
      const ax = Number(words[0]), az = Number(words[1]), bx = Number(words[2]), bz = Number(words[3]);
      if (![ax, az, bx, bz].every((q) => Number.isFinite(q))) return 'error: clip stamp <ax> <az> <bx> <bz> [n N] [alt A]';
      const o = ctx.origin.offset;
      const a = new THREE.Vector3(ax - o.x, 0, az - o.z), b = new THREE.Vector3(bx - o.x, 0, bz - o.z);
      const len = a.distanceTo(b);
      const N = Number.isFinite(n) ? n : Math.max(2, Math.min(20, Math.round(len / CB.stampDist) + 1));
      return s.stampLine(a, b, N, Number.isFinite(alt) ? alt : CB.stampAlt);
    }
    case 'use':
    case 'select': {
      const k = Number((words[0] ?? '').replace('#', ''));
      const c = s.clipList[k - 1];
      return c ? s.select(c.id) : `error: no clip #${words[0] ?? ''}`;
    }
    case 'break':
      return s.breakPastes(words[0] === 'last' ? 'last' : 'all');
    case 'clear':
      return s.clear();
    case 'arm':
      s.armedTouch = words[0] !== 'off';
      return s.armedTouch ? '📋 button armed (phone fire slot)' : '📋 button hidden';
    case 'ghost':
      return words[0] === 'off' ? (s.closeGhost(), 'ghost closed') : s.openGhost();
    default:
      return `error: ${DOC}`;
  }
}

/** The thing standing at a LOCAL ground point: a ray from 1 km up; its auto box → out. Returns its name. */
function autoBoxDown(ctx: GameContext, at: THREE.Vector3, out: THREE.Box3): string {
  const s = sys!;
  let col = null;
  const hitP = at.clone();
  try {
    const o = new THREE.Vector3(at.x, at.y + 1000, at.z);
    const h = ctx.physics.raycast(o, new THREE.Vector3(0, -1, 0), 1100);
    if (h) {
      col = h.collider;
      hitP.set(at.x, o.y - h.toi, at.z);
    }
  } catch {
    /* no physics */
  }
  return s.autoBox(hitP, col, false, out);
}

function cap(x: string): string {
  return x ? x[0].toUpperCase() + x.slice(1) : x;
}
