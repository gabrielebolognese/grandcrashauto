import type { GameContext } from '../../game/contracts';
import { hash32 } from '../../core/rng';
import { WUI } from './config';
import type { WonderEntry } from './Catalog';

/**
 * G12 · Thumbnails (160 × 120 JPEG data URLs, LRU `thumbCache`). Priority: (1) a real frame of the wonder (the postcard
 * grab, or the frame it was first seen in, cropped around it: grabbed in a microtask right after the frame rendered,
 * so no preserveDrawingBuffer and no second scene render), (2) a painted postcard: a 2D-canvas silhouette of the kind
 * over a seeded pastel sky (no WebGL, no shader, ≤ 1 painted per frame and only while a list / card asks for it),
 * (3) the icon (CSS fallback while queued). Zero draw calls in the world scene.
 */
export class Thumbs {
  private readonly cache = new Map<string, { url: string; real: boolean }>();
  private readonly queue: { e: WonderEntry; el: HTMLElement }[] = [];
  private canvas: HTMLCanvasElement | null = null;
  private g: CanvasRenderingContext2D | null = null;
  /** Real captures taken (agent state). */
  captures = 0;
  /** Bumped when a real capture lands (open lists refresh their cards). */
  version = 0;

  constructor(private readonly ctx: GameContext) {}

  private c2d(): CanvasRenderingContext2D | null {
    if (this.g) return this.g;
    const c = document.createElement('canvas');
    c.width = WUI.thumbW;
    c.height = WUI.thumbH;
    this.canvas = c;
    this.g = c.getContext('2d', { willReadFrequently: true });
    return this.g;
  }

  has(id: string): boolean {
    return this.cache.has(id);
  }

  isReal(id: string): boolean {
    return !!this.cache.get(id)?.real;
  }

  url(id: string): string | null {
    const c = this.cache.get(id);
    if (!c) return null;
    // LRU touch
    this.cache.delete(id);
    this.cache.set(id, c);
    return c.url;
  }

  /** Fill an icon element with the entry's thumbnail now, or queue the painting (≤ 1 per frame in pump()). */
  apply(e: WonderEntry, el: HTMLElement): void {
    el.classList.add('wui-th');
    const u = this.url(e.id);
    if (u) {
      setBg(el, u);
      return;
    }
    if (this.ctx.quality.level === 'low') return; // low: icons only
    if (this.queue.length > 64) this.queue.shift();
    this.queue.push({ e, el });
  }

  /** Per frame: paint at most one queued thumbnail. */
  pump(): void {
    const q = this.queue.shift();
    if (!q) return;
    let u = this.url(q.e.id);
    if (!u) {
      u = this.paint(q.e);
      if (!u) return;
      this.put(q.e.id, u, false);
    }
    setBg(q.el, u);
    // every other queued element of the same entry
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].e.id !== q.e.id) continue;
      setBg(this.queue[i].el, u);
      this.queue.splice(i, 1);
    }
  }

  clearQueue(): void {
    this.queue.length = 0;
  }

  private put(id: string, url: string, real: boolean): void {
    this.cache.delete(id);
    this.cache.set(id, { url, real });
    while (this.cache.size > WUI.thumbCache) {
      const k = this.cache.keys().next().value;
      if (k === undefined) break;
      this.cache.delete(k);
    }
  }

  /**
   * Grab the frame that was JUST rendered (call it from a microtask queued in uiUpdate: it runs after the render, before
   * the browser presents and clears the drawing buffer). (fx, fy) = the crop centre in 0..1 of the canvas, span = the
   * crop height as a fraction of the canvas height.
   */
  capture(id: string, fx: number, fy: number, span: number): boolean {
    const g = this.c2d();
    const src = this.ctx.engine.renderer.domElement;
    if (!g || !src.width || !src.height) return false;
    const W = WUI.thumbW, H = WUI.thumbH;
    const sh = Math.max(32, Math.min(src.height, src.height * span));
    const sw = Math.min(src.width, (sh * W) / H);
    const sx = Math.max(0, Math.min(src.width - sw, fx * src.width - sw / 2));
    const sy = Math.max(0, Math.min(src.height - sh, fy * src.height - sh / 2));
    try {
      g.drawImage(src, sx, sy, sw, sh, 0, 0, W, H);
      // reject an empty grab (the buffer was already cleared: all black)
      const px = g.getImageData(W / 2, H / 3, 1, 1).data;
      if (px[0] + px[1] + px[2] < 6) return false;
      this.put(id, this.canvas!.toDataURL('image/jpeg', 0.82), true);
      this.captures++;
      this.version++;
      return true;
    } catch {
      return false;
    }
  }

  // ─────────────────────────────── painted postcards ───────────────────────────────
  paint(e: WonderEntry): string | null {
    const g = this.c2d();
    if (!g || !this.canvas) return null;
    const W = WUI.thumbW, H = WUI.thumbH;
    const h = hash32(e.id.length * 7919, e.id.charCodeAt(e.id.length - 1) ?? 0, hashStr(e.id));
    const r = (k: number) => ((h >>> (k * 3)) & 1023) / 1023;
    const sky = SKIES[h % SKIES.length];
    // sky
    const grd = g.createLinearGradient(0, 0, 0, H);
    grd.addColorStop(0, sky[0]);
    grd.addColorStop(0.62, sky[1]);
    grd.addColorStop(1, sky[2]);
    g.fillStyle = grd;
    g.fillRect(0, 0, W, H);
    // sun
    const sx = 20 + r(1) * (W - 40), sy = 18 + r(2) * 26;
    const sun = g.createRadialGradient(sx, sy, 2, sx, sy, 34);
    sun.addColorStop(0, 'rgba(255,248,226,0.95)');
    sun.addColorStop(0.25, 'rgba(255,236,200,0.55)');
    sun.addColorStop(1, 'rgba(255,236,200,0)');
    g.fillStyle = sun;
    g.fillRect(0, 0, W, H);
    // far hills (haze)
    const horizon = H * 0.74;
    g.fillStyle = sky[3];
    g.beginPath();
    g.moveTo(0, horizon);
    for (let x = 0; x <= W; x += 10) g.lineTo(x, horizon - 6 - 7 * Math.abs(Math.sin(x * 0.045 + r(3) * 6)) - 4 * Math.sin(x * 0.13 + r(4) * 5));
    g.lineTo(W, H);
    g.lineTo(0, H);
    g.closePath();
    g.fill();
    // ground
    const gg = g.createLinearGradient(0, horizon, 0, H);
    gg.addColorStop(0, sky[4]);
    gg.addColorStop(1, shade(sky[4], -0.25));
    g.fillStyle = gg;
    g.fillRect(0, horizon, W, H - horizon);
    // the silhouette
    g.fillStyle = SIL;
    g.strokeStyle = SIL;
    const cx = W * (0.42 + r(5) * 0.16);
    paintKind(g, e, cx, horizon, W, H, r);
    // atmospheric wash over the silhouette's foot
    const wash = g.createLinearGradient(0, horizon - 22, 0, horizon + 4);
    wash.addColorStop(0, 'rgba(255,255,255,0)');
    wash.addColorStop(1, sky[5]);
    g.fillStyle = wash;
    g.fillRect(0, horizon - 22, W, 26);
    try {
      return this.canvas.toDataURL('image/jpeg', 0.8);
    } catch {
      return null;
    }
  }
}

const SIL = 'rgba(58,52,86,0.86)';

/** [sky top, sky low, horizon, far hills, ground, haze] pastel dawns / noons / dusks. */
const SKIES: string[][] = [
  ['#8fd0ec', '#cfe6f0', '#fff1dc', '#b9c4dc', '#c9d8a8', 'rgba(220,234,240,0.7)'],
  ['#6f86c9', '#ffb38a', '#ffe39a', '#b8a6e8', '#a89cc8', 'rgba(255,210,180,0.6)'],
  ['#5cc8d6', '#bfe0ff', '#fff4e0', '#9ee0c8', '#b6d6a0', 'rgba(220,240,240,0.7)'],
  ['#3c3f78', '#ff7a6b', '#ffb38a', '#7d6aa8', '#6e5d86', 'rgba(255,150,130,0.5)'],
  ['#9fb7e8', '#f3dcb2', '#fff4e0', '#c8b99a', '#e2cf9c', 'rgba(250,236,210,0.7)'],
];

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function shade(hex: string, k: number): string {
  const n = parseInt(hex.slice(1), 16);
  const f = (c: number) => Math.max(0, Math.min(255, Math.round(c * (1 + k))));
  return `rgb(${f((n >> 16) & 255)},${f((n >> 8) & 255)},${f(n & 255)})`;
}

function setBg(el: HTMLElement, url: string): void {
  el.style.backgroundImage = `url("${url}")`;
  el.classList.add('wui-has');
}

/** One silhouette per kind (base on the horizon line y0, centred on cx). */
function paintKind(g: CanvasRenderingContext2D, e: WonderEntry, cx: number, y0: number, W: number, H: number, r: (k: number) => number): void {
  const k = e.kind;
  g.beginPath();
  if (k === 'arch') {
    const half = W * 0.34, top = H * 0.12, th = 13;
    g.moveTo(cx - half - th, y0);
    for (let i = 0; i <= 24; i++) {
      const u = -1 + (2 * i) / 24;
      g.lineTo(cx + u * (half + th), y0 - (y0 - top) * Math.pow(1 - u * u, 0.62));
    }
    g.lineTo(cx + half - th * 0.2, y0);
    for (let i = 24; i >= 0; i--) {
      const u = -1 + (2 * i) / 24;
      g.lineTo(cx + u * (half - th * 0.6), y0 - (y0 - top - th * 1.5) * Math.pow(Math.max(0, 1 - u * u), 0.62));
    }
    g.closePath();
    g.fill();
  } else if (k === 'pyramid') {
    const half = W * 0.3, top = H * 0.16;
    g.moveTo(cx - half, y0);
    g.lineTo(cx, top);
    g.lineTo(cx + half, y0);
    g.closePath();
    g.fill();
    g.fillStyle = 'rgba(255,240,220,0.18)';
    g.beginPath();
    g.moveTo(cx, top);
    g.lineTo(cx + half, y0);
    g.lineTo(cx + half * 0.2, y0);
    g.closePath();
    g.fill();
  } else if (k === 'sentinel') {
    const n = 1 + Math.floor(r(6) * 3);
    for (let i = 0; i < n; i++) {
      const x = cx + (i - (n - 1) / 2) * 34;
      const hh = H * (0.5 + 0.08 * Math.sin(i * 2 + r(7)));
      g.fillRect(x - 11, y0 - 8, 22, 8); // plinth
      g.fillRect(x - 7, y0 - hh * 0.78, 14, hh * 0.72); // body
      g.fillRect(x - 10, y0 - hh * 0.74, 20, 10); // shoulders
      g.beginPath();
      g.arc(x, y0 - hh * 0.84, 5.5, 0, Math.PI * 2);
      g.fill();
    }
  } else if (k === 'tether') {
    g.lineWidth = 2.2;
    g.moveTo(cx, y0 - 10);
    g.lineTo(cx, 0);
    g.stroke();
    g.fillRect(cx - 18, y0 - 10, 36, 10);
    g.fillRect(cx - 4, H * 0.36, 8, 6);
    g.fillRect(cx - 3, H * 0.18, 6, 5);
  } else if (k === 'ringwall') {
    g.lineWidth = 9;
    g.beginPath();
    g.ellipse(cx, y0 - 6, W * 0.42, 15, 0, Math.PI, Math.PI * 2);
    g.stroke();
    g.fillRect(cx - W * 0.42 - 5, y0 - 26, W * 0.84 + 10, 10);
  } else if (k === 'monoliths') {
    for (let i = 0; i < 7; i++) {
      const x = cx + (i - 3) * 17 + (r(i + 2) - 0.5) * 8;
      const hh = 18 + r(i + 1) * 42;
      g.fillRect(x - 4, y0 - hh, 8, hh);
    }
  } else if (k === 'giant') {
    if (e.icon === '🍄') {
      g.fillRect(cx - 6, y0 - H * 0.46, 12, H * 0.46);
      g.beginPath();
      g.ellipse(cx, y0 - H * 0.46, 42, 22, 0, Math.PI, Math.PI * 2);
      g.fill();
    } else if (e.icon === '💎' || e.icon === '🧊') {
      g.moveTo(cx - 26, y0);
      g.lineTo(cx - 12, y0 - H * 0.5);
      g.lineTo(cx, y0 - H * 0.62);
      g.lineTo(cx + 14, y0 - H * 0.44);
      g.lineTo(cx + 28, y0);
      g.closePath();
      g.fill();
    } else if (e.icon === '🌳' || e.icon === '🌠') {
      g.fillRect(cx - 5, y0 - H * 0.42, 10, H * 0.42);
      g.beginPath();
      g.arc(cx, y0 - H * 0.5, 26, 0, Math.PI * 2);
      g.arc(cx - 20, y0 - H * 0.42, 17, 0, Math.PI * 2);
      g.arc(cx + 20, y0 - H * 0.44, 18, 0, Math.PI * 2);
      g.fill();
    } else {
      g.moveTo(cx - 14, y0);
      g.lineTo(cx - 8, y0 - H * 0.6);
      g.lineTo(cx + 8, y0 - H * 0.6);
      g.lineTo(cx + 14, y0);
      g.closePath();
      g.fill();
    }
  } else if (k === 'island') {
    g.fillStyle = 'rgba(42,163,196,0.75)';
    g.fillRect(0, y0 - 2, W, H - y0 + 2);
    g.fillStyle = SIL;
    g.beginPath();
    g.ellipse(cx, y0, 40, 16, 0, Math.PI, Math.PI * 2);
    g.fill();
  } else if (k === 'airport') {
    g.fillStyle = 'rgba(74,77,87,0.85)';
    g.beginPath();
    g.moveTo(cx - 8, y0 + 2);
    g.lineTo(cx + 8, y0 + 2);
    g.lineTo(cx + 46, H);
    g.lineTo(cx - 46, H);
    g.closePath();
    g.fill();
    g.fillStyle = SIL;
    g.fillRect(cx + 30, y0 - 26, 5, 26);
    g.fillRect(cx + 26, y0 - 32, 13, 7);
  } else {
    // towns, sites, towers: a skyline
    let x = cx - 44;
    for (let i = 0; i < 9; i++) {
      const w = 7 + r(i) * 6;
      const hh = (k === 'tower' && i === 4 ? 56 : 10 + r(i + 3) * 24);
      g.fillRect(x, y0 - hh, w, hh);
      x += w + 2;
    }
  }
}
