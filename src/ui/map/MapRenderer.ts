import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Nav } from '../../nav/Nav';
import type { NavPoi } from '../../nav/pois';
import type { DistrictId, RoadKind } from '../../world/types';
import { RING_COLORS, RING_WORDS } from '../../terrain/biomes/types';
import { radiusAlong } from '../../terrain/gen/field';
import { EVENT_STYLE, gatherLinks, gatherMarkers, mapEvents, mapHooks, type MapEvent, type MapLink, type MapMarker } from './live';
import type { TileCache } from './TileCache';
import { len2 } from '../../core/math';
import { ISLE_BLOCK, ISLE_COLORS, islandBlock, islandPoi } from './islands';
import { mapOverlays } from './overlays';
import { ISLAND_ICONS } from '../../terrain/gen/islands';
import '../../world/env/api';

/** U02 slice C · the map's layer switches (keys 1–6, chips along the top; saved). */
export interface MapLayers {
  places: boolean;
  wonders: boolean;
  roads: boolean;
  air: boolean;
  sea: boolean;
  chaos: boolean;
}
export const LAYER_IDS: readonly (keyof MapLayers)[] = ['places', 'wonders', 'roads', 'air', 'sea', 'chaos'];

/** Wonders layer = these place categories (the rest of the pins are the Places layer). */
const WONDER_CATS = new Set(['wonder', 'tower', 'site', 'island', 'megastructure', 'landmark']);

/** A drawn / picked polyline (ABSOLUTE). */
export interface MapLine {
  pts: { ax: number; az: number }[];
}

/** A plane cluster drawn this frame (tap = zoom in on it). */
interface Cluster {
  x: number;
  y: number;
  r: number;
  n: number;
  spread: number;
}

const PLANE_COL: Record<string, string> = { jumbo: '#ff7a6b', airliner: '#5cc8d6', bizjet: '#ffe39a', prop: '#9ee0c8' };
const JET_COL = '#ff4fd8';

const DISTRICT_TINT: Record<DistrictId, string> = {
  downtown: '#ece3ee',
  residential: '#f6ead6',
  beach: '#f7e4b8',
  park: '#c4e6b3',
  hub: '#ebe5da',
  highway: '#f1eadc',
  water: '#8fd0ec',
};
const BUILDING_TINT: Record<DistrictId, string> = {
  downtown: '#c9bcd8',
  residential: '#e8c9b4',
  beach: '#f0c9a6',
  park: '#a9cf9a',
  hub: '#d3c8bb',
  highway: '#d8cbbb',
  water: '#7cc0dc',
};
const ROAD_FILL: Record<RoadKind, string> = {
  street2: '#ffffff',
  street4: '#ffffff',
  boulevard: '#fff6e6',
  highway: '#f4a26b',
  ramp: '#f4a26b',
  lot: '#e9e4da',
};
const ROAD_ORDER: RoadKind[] = ['lot', 'street2', 'street4', 'boulevard', 'ramp', 'highway'];
const FONT = "'Avenir Next', Avenir, 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif";

export interface MapView {
  /** Absolute world point at the screen centre. */
  cx: number;
  cz: number;
  /** CSS pixels per metre. */
  ppm: number;
}

/**
 * Draws the big map onto a canvas in ABSOLUTE coordinates (absolute = local + origin offset), north up (+X right,
 * +Z down — the ocean is at the bottom-left). Layers: seeded terrain tiles (with coarser tiles as placeholders),
 * flight-limit line, city (districts, parks, buildings, roads), airport, generated highways, the route, POIs, car.
 */
export class MapRenderer {
  readonly view: MapView = { cx: 0, cz: 0, ppm: 0.35 };
  W = 1;
  H = 1;
  dpr = 1;
  selected: NavPoi | null = null;
  /** Sky traffic (missiles): the selected plane id and the hit boxes drawn this frame. */
  skySelected: number | null = null;
  /** SHOOT picked: the turrets glow, a dashed line runs from each to the target plane — tap one to fire from it. */
  shootMode = false;
  private skyHits: { id: number; x: number; y: number }[] = [];
  private skyHitN = 0;
  // ── U02 slice C ──
  layers: MapLayers = { places: true, wonders: true, roads: true, air: true, sea: true, chaos: true };
  /** Phones / low quality: fewer plane glyphs (CONFIG.nav.mapSkyMaxPhone). */
  phone = false;
  /** The selected ship / vehicle marker (kind + id), null = none. */
  markSelected: { kind: string; id: string } | null = null;
  /** The drawn line (line card / pick-line draft), ABSOLUTE. */
  line: MapLine | null = null;
  /** Pick mode on screen: the centre reticle (pad / keyboard aim) + its colour. */
  pickReticle: 'point' | 'line' | 'target' | null = null;
  /** Planes / ships / rings counted in the last render (chrome + agent state). */
  stats = { planes: 0, shown: 0, clusters: 0, ships: 0, rings: 0, overlayPts: 0 };
  private clusters: Cluster[] = [];
  private clusterN = 0;
  private markHits: { m: MapMarker; x: number; y: number }[] = [];
  private markHitN = 0;
  private markers: MapMarker[] = [];
  private links: MapLink[] = [];
  private eventHits: { seq: number; x: number; y: number; r: number }[] = [];
  private eventHitN = 0;
  private eventList: MapEvent[] = [];
  // pooled clustering buffers (grown on demand)
  private px = new Float32Array(256);
  private py = new Float32Array(256);
  private pi = new Int32Array(256);
  private nextI = new Int32Array(256);
  private cellHead = new Int32Array(1024);
  private cellCnt = new Int32Array(1024);
  private glows = new Map<string, HTMLCanvasElement>();
  /** Player marker screen position from the last render (the screen positions a CSS pulse there). */
  playerX = -1e4;
  playerY = -1e4;
  /** Screen-space POI badge positions from the last render (for hit tests). */
  private hits: { p: NavPoi; x: number; y: number; r: number }[] = [];
  private g: CanvasRenderingContext2D;
  private t = 0;
  // ── U02 × O02 island layer ──
  /** Island badges drawn this frame (hit tests after the POIs). */
  private isleHits: { p: NavPoi; x: number; y: number; r: number }[] = [];
  private isleHitN = 0;
  private islePlaced: number[] = [];
  /** Some visible island blocks are still to be generated: the screen keeps redrawing until they are. */
  islesPending = false;
  /** Islands drawn in the last render (agent state / chrome). */
  islesShown = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private nav: Nav,
    private ctx: GameContext,
    private tiles: TileCache,
  ) {
    this.g = canvas.getContext('2d', { alpha: false })!;
  }

  resize(): boolean {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    const dpr = Math.min(window.devicePixelRatio || 1, this.ctx.quality?.level === 'low' ? 1.25 : 2);
    if (w === this.W && h === this.H && dpr === this.dpr) return false;
    this.W = w;
    this.H = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    return true;
  }

  sx(ax: number): number {
    return (ax - this.view.cx) * this.view.ppm + this.W / 2;
  }
  sy(az: number): number {
    return (az - this.view.cz) * this.view.ppm + this.H / 2;
  }
  wx(x: number): number {
    return (x - this.W / 2) / this.view.ppm + this.view.cx;
  }
  wz(y: number): number {
    return (y - this.H / 2) / this.view.ppm + this.view.cz;
  }

  hitSky(x: number, y: number): number | null {
    let best: number | null = null;
    let bd = 22;
    for (let i = 0; i < this.skyHitN; i++) {
      const h = this.skyHits[i];
      const d = len2(h.x - x, h.y - y);
      if (d < bd) {
        bd = d;
        best = h.id;
      }
    }
    return best;
  }

  /** A plane cluster under (x, y): where to zoom (ABSOLUTE centre + px per metre), else null. */
  hitCluster(x: number, y: number): { ax: number; az: number; ppm: number; n: number } | null {
    let best: Cluster | null = null;
    let bd = Infinity;
    for (let i = 0; i < this.clusterN; i++) {
      const c = this.clusters[i];
      const d = len2(c.x - x, c.y - y);
      if (d < c.r + 8 && d < bd) {
        bd = d;
        best = c;
      }
    }
    if (!best) return null;
    const k = Math.min(6, Math.max(2.2, 70 / Math.max(6, best.spread)));
    return { ax: this.wx(best.x), az: this.wz(best.y), ppm: this.view.ppm * k, n: best.n };
  }

  /** A ship / vehicle marker under (x, y). */
  hitMarker(x: number, y: number): MapMarker | null {
    let best: MapMarker | null = null;
    let bd = 24;
    for (let i = 0; i < this.markHitN; i++) {
      const h = this.markHits[i];
      const d = len2(h.x - x, h.y - y);
      if (d < bd) {
        bd = d;
        best = h.m;
      }
    }
    return best;
  }

  /** An explosion ring under (x, y) (its centre within its radius, at least 30 px): its seq, else 0. */
  hitEvent(x: number, y: number): number {
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < this.eventHitN; i++) {
      const h = this.eventHits[i];
      const d = len2(h.x - x, h.y - y);
      if (d < Math.max(30, h.r) && d < bd) {
        bd = d;
        best = h.seq;
      }
    }
    return best;
  }

  private pushSkyHit(id: number, x: number, y: number): void {
    let h = this.skyHits[this.skyHitN];
    if (!h) this.skyHits[this.skyHitN] = h = { id, x, y };
    h.id = id;
    h.x = x;
    h.y = y;
    this.skyHitN++;
  }

  private grow(n: number): void {
    if (this.px.length >= n) return;
    const m = Math.max(n, this.px.length * 2);
    this.px = new Float32Array(m);
    this.py = new Float32Array(m);
    this.pi = new Int32Array(m);
    this.nextI = new Int32Array(m);
  }

  /**
   * The busy skies (P04, every flight of every tier): planes on screen are bucketed into a screen grid; crowded cells
   * become count bubbles (tap = zoom in), the rest are glyphs along their heading (dots + heading ticks when there are
   * more than `mapGlyphMax`), at most `mapSkyMax` (phones `mapSkyMaxPhone`) drawn; the selected one is always drawn,
   * with its route ahead. Wrecks are grey crosses.
   */
  private drawSky(): void {
    this.skyHitN = 0;
    this.clusterN = 0;
    this.stats.planes = this.stats.shown = this.stats.clusters = 0;
    const list = this.ctx.missiles?.sky ?? [];
    if (!list.length) return;
    const g = this.g;
    const C = CONFIG.nav;
    const tgt = this.shootMode ? list.find((q) => q.id === this.skySelected) : null;
    if (tgt) this.drawShootLines(tgt.ax, tgt.az);
    // 1. visible planes → screen positions
    this.grow(list.length);
    const W = this.W;
    const H = this.H;
    let n = 0;
    let sel = -1;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const x = this.sx(p.ax);
      const y = this.sy(p.az);
      if (x < -30 || y < -30 || x > W + 30 || y > H + 30) continue;
      if (p.id === this.skySelected) {
        sel = i;
        continue;
      }
      this.px[n] = x;
      this.py[n] = y;
      this.pi[n] = i;
      n++;
    }
    this.stats.planes = n + (sel >= 0 ? 1 : 0);
    if (!this.layers.air) {
      if (sel >= 0) this.drawPlaneGlyph(list[sel], this.sx(list[sel].ax), this.sy(list[sel].az), true, true);
      return;
    }
    // 2. grid clustering (cells grow when there are more planes than the cap)
    const cap = Math.max(20, this.phone ? C.mapSkyMaxPhone ?? 150 : C.mapSkyMax ?? 400);
    const cell = Math.max(16, (C.mapClusterPx ?? 46) * (n > cap ? Math.sqrt(n / cap) : 1));
    const cols = Math.ceil((W + 60) / cell) + 1;
    const rows = Math.ceil((H + 60) / cell) + 1;
    const cells = cols * rows;
    if (this.cellHead.length < cells) {
      this.cellHead = new Int32Array(cells * 2);
      this.cellCnt = new Int32Array(cells * 2);
    }
    const head = this.cellHead;
    const cnt = this.cellCnt;
    head.fill(-1, 0, cells);
    cnt.fill(0, 0, cells);
    for (let k = 0; k < n; k++) {
      const c = Math.floor((this.px[k] + 30) / cell) + Math.floor((this.py[k] + 30) / cell) * cols;
      this.nextI[k] = head[c];
      head[c] = k;
      cnt[c]++;
    }
    const crowd = n > cap ? 2 : 3;
    // 3. singles first (counted), clusters after
    let singles = 0;
    for (let c = 0; c < cells; c++) if (cnt[c] > 0 && cnt[c] < crowd) singles += cnt[c];
    const glyphs = singles <= (C.mapGlyphMax ?? 90);
    const labels = this.view.ppm > 0.06;
    let labelN = 0;
    if (!glyphs) {
      // dots + heading ticks, batched by colour (one path per colour + one for the ticks)
      for (const col of ['#5cc8d6', '#ff7a6b', '#ffe39a', '#9ee0c8', JET_COL, '#7d7f86']) {
        g.beginPath();
        let any = false;
        for (let c = 0; c < cells; c++) {
          if (cnt[c] === 0 || cnt[c] >= crowd) continue;
          for (let k = head[c]; k >= 0; k = this.nextI[k]) {
            const p = list[this.pi[k]];
            if ((p.hit ? '#7d7f86' : PLANE_COL[p.type] ?? JET_COL) !== col) continue;
            g.moveTo(this.px[k] + 3.2, this.py[k]);
            g.arc(this.px[k], this.py[k], 3.2, 0, Math.PI * 2);
            any = true;
          }
        }
        if (!any) continue;
        g.fillStyle = col;
        g.fill();
        g.lineWidth = 1.2;
        g.strokeStyle = '#1b2030';
        g.stroke();
      }
      g.beginPath();
      for (let c = 0; c < cells; c++) {
        if (cnt[c] === 0 || cnt[c] >= crowd) continue;
        for (let k = head[c]; k >= 0; k = this.nextI[k]) {
          const p = list[this.pi[k]];
          if (p.hit) continue;
          const a = (p.heading * Math.PI) / 180;
          g.moveTo(this.px[k] + Math.sin(a) * 3.5, this.py[k] - Math.cos(a) * 3.5);
          g.lineTo(this.px[k] + Math.sin(a) * 10, this.py[k] - Math.cos(a) * 10);
        }
      }
      g.lineWidth = 1.6;
      g.strokeStyle = 'rgba(255,255,255,0.9)';
      g.stroke();
    }
    for (let c = 0; c < cells; c++) {
      if (cnt[c] === 0) continue;
      if (cnt[c] < crowd) {
        for (let k = head[c]; k >= 0; k = this.nextI[k]) {
          const p = list[this.pi[k]];
          if (glyphs) this.drawPlaneGlyph(p, this.px[k], this.py[k], false, labels && labelN++ < 40);
          if (!p.hit) this.pushSkyHit(p.id, this.px[k], this.py[k]);
          this.stats.shown++;
        }
        continue;
      }
      // a cluster: count bubble at the members' centroid
      let sx = 0;
      let sy = 0;
      for (let k = head[c]; k >= 0; k = this.nextI[k]) {
        sx += this.px[k];
        sy += this.py[k];
      }
      const m = cnt[c];
      const cx = sx / m;
      const cy = sy / m;
      let spread = 0;
      for (let k = head[c]; k >= 0; k = this.nextI[k]) spread = Math.max(spread, len2(this.px[k] - cx, this.py[k] - cy));
      const r = 12 + Math.min(10, 3 * Math.log2(m));
      let cl = this.clusters[this.clusterN];
      if (!cl) this.clusters[this.clusterN] = cl = { x: 0, y: 0, r: 0, n: 0, spread: 0 };
      cl.x = cx;
      cl.y = cy;
      cl.r = r;
      cl.n = m;
      cl.spread = spread;
      this.clusterN++;
    }
    // bubbles on top of the singles
    if (this.clusterN) {
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (let i = 0; i < this.clusterN; i++) {
        const cl = this.clusters[i];
        g.beginPath();
        g.arc(cl.x, cl.y + 2, cl.r + 1, 0, Math.PI * 2);
        g.fillStyle = 'rgba(10,16,30,0.28)';
        g.fill();
        g.beginPath();
        g.arc(cl.x, cl.y, cl.r, 0, Math.PI * 2);
        g.fillStyle = 'rgba(28,40,66,0.9)';
        g.fill();
        g.lineWidth = 2.5;
        g.strokeStyle = '#8fd0ec';
        g.stroke();
        g.font = `900 ${cl.n >= 100 ? 10.5 : 12}px ${FONT}`;
        g.fillStyle = '#fff';
        g.fillText(`✈${cl.n}`, cl.x, cl.y + 0.5);
      }
      this.stats.clusters = this.clusterN;
    }
    // the selected plane on top, with its route ahead (P04 skyTraffic.route)
    if (sel >= 0) {
      const p = list[sel];
      const x = this.sx(p.ax);
      const y = this.sy(p.az);
      this.drawSkyRoute(p.id, x, y);
      this.drawPlaneGlyph(p, x, y, true, true);
      if (!p.hit) this.pushSkyHit(p.id, x, y);
    }
  }

  /** The selected flight's route ahead to its destination (dashed, a ring at the end). */
  private drawSkyRoute(id: number, x: number, y: number): void {
    let r: [number, number][] = [];
    try {
      r = this.ctx.skyTraffic?.route(id) ?? [];
    } catch {
      r = [];
    }
    if (r.length < 2) return;
    const g = this.g;
    g.save();
    g.beginPath();
    g.moveTo(x, y);
    for (let i = 1; i < r.length; i++) g.lineTo(this.sx(r[i][0]), this.sy(r[i][1]));
    g.setLineDash([10, 8]);
    g.lineWidth = 2.5;
    g.strokeStyle = 'rgba(255,255,255,0.85)';
    g.stroke();
    g.setLineDash([]);
    const e = r[r.length - 1];
    g.beginPath();
    g.arc(this.sx(e[0]), this.sy(e[1]), 7, 0, Math.PI * 2);
    g.lineWidth = 3;
    g.strokeStyle = '#ff7a6b';
    g.stroke();
    g.restore();
  }

  /** SHOOT picked: each turret glows, a dashed line runs from it to the target plane. */
  private drawShootLines(tax: number, taz: number): void {
    const g = this.g;
    const tx = this.sx(tax);
    const ty = this.sy(taz);
    const pulse = 0.5 + 0.5 * Math.sin(this.t * 0.006);
    for (const s of this.ctx.missiles?.sites ?? []) {
      const x = this.sx(s.ax);
      const y = this.sy(s.az);
      g.save();
      g.setLineDash([8, 7]);
      g.strokeStyle = s.ready ? 'rgba(255,77,61,0.75)' : 'rgba(150,150,150,0.5)';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(tx, ty);
      g.stroke();
      g.setLineDash([]);
      g.beginPath();
      g.arc(x, y, 22 + 8 * pulse, 0, Math.PI * 2);
      g.strokeStyle = s.ready ? '#ff4d3d' : '#888';
      g.lineWidth = 4;
      g.stroke();
      g.font = `700 12px ${FONT}`;
      g.textAlign = 'center';
      g.textBaseline = 'top';
      const label = `${s.kind} · ${s.ready}/${s.tubes} · ${(len2(s.ax - tax, s.az - taz) / 1000).toFixed(1)} km`;
      g.lineWidth = 4;
      g.strokeStyle = 'rgba(0,0,0,0.7)';
      g.strokeText(label, x, y + 34);
      g.fillStyle = '#fff';
      g.fillText(label, x, y + 34);
      g.restore();
    }
  }

  private drawPlaneGlyph(p: { id: number; type: string; name: string; heading: number; alt: number; hit: boolean }, x: number, y: number, sel: boolean, label: boolean): void {
    const g = this.g;
    const s = p.type === 'jumbo' ? 1.25 : p.type === 'prop' ? 0.75 : 1;
    g.save();
    g.translate(x, y);
    if (sel) {
      g.beginPath();
      g.arc(0, 0, 18, 0, Math.PI * 2);
      g.strokeStyle = '#ff4d3d';
      g.lineWidth = 3;
      g.stroke();
    }
    g.rotate((p.heading * Math.PI) / 180);
    g.scale(s, s);
    g.beginPath();
    g.moveTo(0, -11);
    g.lineTo(2.2, -3);
    g.lineTo(11, 2);
    g.lineTo(11, 4.5);
    g.lineTo(2.2, 2);
    g.lineTo(1.6, 8);
    g.lineTo(5, 10.5);
    g.lineTo(5, 12);
    g.lineTo(0, 10.8);
    g.lineTo(-5, 12);
    g.lineTo(-5, 10.5);
    g.lineTo(-1.6, 8);
    g.lineTo(-2.2, 2);
    g.lineTo(-11, 4.5);
    g.lineTo(-11, 2);
    g.lineTo(-2.2, -3);
    g.closePath();
    g.fillStyle = p.hit ? '#7d7f86' : PLANE_COL[p.type] ?? JET_COL;
    g.strokeStyle = '#1b2030';
    g.lineWidth = 2;
    g.stroke();
    g.fill();
    g.restore();
    if (sel || label) {
      g.font = `600 11px ${FONT}`;
      g.textAlign = 'center';
      g.textBaseline = 'top';
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(0,0,0,0.6)';
      const t = p.hit ? '✖ shot down' : `${p.name.split(' · ')[0]} · ${Math.round(p.alt)} m`;
      g.strokeText(t, x, y + 14);
      g.fillStyle = '#fff';
      g.fillText(t, x, y + 14);
    }
  }

  // ─────────────────────────────── U02 slice C · sea layer (ships) ───────────────────────────────
  /** Ships (SH01) and other registered movers: hull glyphs along their heading with a wake, sized by length. */
  /** T2-N07: portal pairs: a dashed arc bulging to one side + a ring glyph at each end. */
  private drawLinks(): void {
    const list = gatherLinks(this.ctx, this.links);
    if (!list.length) return;
    const g = this.g;
    for (const l of list) {
      const x0 = this.sx(l.ax), y0 = this.sy(l.az);
      const x1 = this.sx(l.bx), y1 = this.sy(l.bz);
      const dx = x1 - x0, dy = y1 - y0;
      const len = Math.sqrt(dx * dx + dy * dy);
      g.save();
      if (len > 6) {
        const bulge = Math.min(160, len * 0.25);
        const cx = (x0 + x1) / 2 - (dy / len) * bulge, cy = (y0 + y1) / 2 + (dx / len) * bulge;
        const grad = g.createLinearGradient(x0, y0, x1, y1);
        grad.addColorStop(0, l.colorA);
        grad.addColorStop(1, l.colorB);
        g.beginPath();
        g.moveTo(x0, y0);
        g.quadraticCurveTo(cx, cy, x1, y1);
        g.setLineDash([7, 6]);
        g.lineDashOffset = -this.t * 18;
        g.strokeStyle = 'rgba(0,0,0,0.35)';
        g.lineWidth = 5;
        g.stroke();
        g.strokeStyle = grad;
        g.lineWidth = 2.5;
        g.stroke();
        g.setLineDash([]);
      }
      const end = (x: number, y: number, c: string, t: string | undefined, dim: boolean | undefined) => {
        g.beginPath();
        g.arc(x, y, 9, 0, Math.PI * 2);
        g.fillStyle = 'rgba(20,16,30,0.75)';
        g.fill();
        g.lineWidth = 3.5;
        g.strokeStyle = dim ? '#7a7f8c' : c;
        g.stroke();
        if (t) {
          g.fillStyle = '#fff';
          g.font = '700 10px system-ui,sans-serif';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(t, x, y + 0.5);
        }
      };
      end(x0, y0, l.colorA, l.labelA, l.dimA);
      end(x1, y1, l.colorB, l.labelB, l.dimB);
      g.restore();
    }
  }

  private drawMarkers(): void {
    this.markHitN = 0;
    this.stats.ships = 0;
    const list = gatherMarkers(this.ctx, this.markers);
    if (!list.length) return;
    const g = this.g;
    const ppm = this.view.ppm;
    const labels = ppm > 0.03;
    for (const m of list) {
      if (m.kind === 'ship' && !this.layers.sea) continue;
      const x = this.sx(m.ax);
      const y = this.sy(m.az);
      if (x < -60 || y < -60 || x > this.W + 60 || y > this.H + 60) continue;
      this.stats.ships++;
      const sel = !!this.markSelected && this.markSelected.kind === m.kind && this.markSelected.id === m.id;
      const len = Math.min(90, Math.max(m.kind === 'ship' ? 14 : 9, (m.length ?? 40) * ppm));
      const wid = Math.max(5, len * 0.24);
      g.save();
      g.translate(x, y);
      g.rotate((m.heading * Math.PI) / 180);
      // wake: a V behind the stern, longer with speed
      const sp = Math.max(0, m.speed ?? 6);
      if (!m.hit && sp > 0.5) {
        const wl = len * 0.5 + Math.min(40, sp * 2.2);
        g.beginPath();
        g.moveTo(-wid * 0.4, len * 0.45);
        g.lineTo(-wid * 1.6, len * 0.45 + wl);
        g.moveTo(wid * 0.4, len * 0.45);
        g.lineTo(wid * 1.6, len * 0.45 + wl);
        g.strokeStyle = 'rgba(255,255,255,0.55)';
        g.lineWidth = 2;
        g.stroke();
      }
      if (sel) {
        g.beginPath();
        g.arc(0, 0, len * 0.6 + 8, 0, Math.PI * 2);
        g.strokeStyle = '#ff4d3d';
        g.lineWidth = 3;
        g.stroke();
      }
      // hull: pointed bow at -y (north = heading 0)
      g.beginPath();
      g.moveTo(0, -len / 2);
      g.quadraticCurveTo(wid / 2, -len * 0.25, wid / 2, 0);
      g.lineTo(wid / 2, len * 0.42);
      g.lineTo(wid * 0.35, len / 2);
      g.lineTo(-wid * 0.35, len / 2);
      g.lineTo(-wid / 2, len * 0.42);
      g.lineTo(-wid / 2, 0);
      g.quadraticCurveTo(-wid / 2, -len * 0.25, 0, -len / 2);
      g.closePath();
      g.fillStyle = m.hit ? '#6f7480' : m.color ?? '#f4f6fa';
      g.strokeStyle = '#1b2030';
      g.lineWidth = 2;
      g.stroke();
      g.fill();
      // bridge block
      g.fillStyle = m.hit ? '#555' : '#22304d';
      g.fillRect(-wid * 0.28, len * 0.18, wid * 0.56, Math.max(2, len * 0.12));
      g.restore();
      if (sel || labels) {
        g.font = `700 11px ${FONT}`;
        g.textAlign = 'center';
        g.textBaseline = 'top';
        g.lineWidth = 3;
        g.strokeStyle = 'rgba(0,0,0,0.6)';
        const t = m.hit ? `✖ ${m.name}` : m.name;
        g.strokeText(t, x, y + len * 0.5 + 6);
        g.fillStyle = '#fff';
        g.fillText(t, x, y + len * 0.5 + 6);
      }
      if (!m.hit) {
        let h = this.markHits[this.markHitN];
        if (!h) this.markHits[this.markHitN] = h = { m, x, y };
        h.m = m;
        h.x = x;
        h.y = y;
        this.markHitN++;
      }
    }
  }

  // ─────────────────────────────── U02 slice C · live chaos layer ───────────────────────────────
  /** A soft radial glow sprite per colour (built once). */
  private glow(color: string): HTMLCanvasElement {
    let c = this.glows.get(color);
    if (c) return c;
    c = document.createElement('canvas');
    c.width = c.height = 64;
    const cg = c.getContext('2d')!;
    const gr = cg.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, color);
    gr.addColorStop(0.35, color + 'aa');
    gr.addColorStop(1, color + '00');
    cg.fillStyle = gr;
    cg.fillRect(0, 0, 64, 64);
    this.glows.set(color, c);
    return c;
  }

  /**
   * Every explosion of the world as an expanding ring in real time (scaled by its radius, coloured by kind: fire
   * orange, nuke white, chain-reaction red pulses, meteors violet, plane crashes red); older ones stay as faded scars
   * for `mapEventKeep` s; persistent marks (burning sites, countdowns, incoming meteors) glow with their label.
   */
  private drawEvents(): void {
    this.eventHitN = 0;
    this.stats.rings = 0;
    if (!this.layers.chaos) return;
    const list = mapEvents.list(this.eventList);
    if (!list.length) return;
    const g = this.g;
    const now = mapEvents.now();
    const ppm = this.view.ppm;
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      const x = this.sx(e.ax);
      const y = this.sy(e.az);
      if (x < -240 || y < -240 || x > this.W + 240 || y > this.H + 240) continue;
      const st = EVENT_STYLE[e.kind] ?? EVENT_STYLE.blast;
      const age = now - e.t0;
      const base = Math.max(8, e.r * ppm);
      let hitR = 18;
      if (e.glow) {
        // persistent mark: a pulsing glow + its label (countdown, "burning")
        const pulse = 0.75 + 0.25 * Math.sin(now * 5 + e.seq);
        const s = Math.min(160, Math.max(26, base * 2.2)) * pulse;
        g.globalAlpha = 0.85;
        g.drawImage(this.glow(st.color), x - s / 2, y - s / 2, s, s);
        g.globalAlpha = 1;
        g.font = `${14}px ${FONT}`;
        g.fillText(st.icon, x, y);
        if (e.label) this.tag(e.label, x, y - Math.max(16, s * 0.32) - 8, st.color);
        hitR = Math.max(22, s * 0.4);
      } else if (age < e.life) {
        const k = age / e.life;
        const ease = 1 - Math.pow(1 - k, 3);
        const rad = base * (0.25 + 0.95 * ease) + 34 * ease;
        const a = Math.pow(1 - k, 1.4);
        // flash fill in the first instant
        if (k < 0.12) {
          const s = rad * 2.6;
          g.globalAlpha = (1 - k / 0.12) * 0.9;
          g.drawImage(this.glow(st.color), x - s / 2, y - s / 2, s, s);
        }
        const rings = e.kind === 'chain' ? 3 : e.kind === 'nuke' ? 2 : 1;
        for (let j = 0; j < rings; j++) {
          const kk = e.kind === 'chain' ? (k * 3 + j / rings) % 1 : k;
          const rr = e.kind === 'chain' ? base * 0.4 + (base * 0.9 + 26) * kk : j === 0 ? rad : rad * 0.62;
          const aa = e.kind === 'chain' ? (1 - kk) * a : a * (j === 0 ? 1 : 0.6);
          g.globalAlpha = Math.max(0, aa);
          g.beginPath();
          g.arc(x, y, Math.max(2, rr), 0, Math.PI * 2);
          g.lineWidth = e.kind === 'nuke' ? 4.5 - 3 * k : 3.5 - 2.4 * k;
          g.strokeStyle = e.kind === 'nuke' && j === 1 ? '#8fe9ff' : st.color;
          g.stroke();
        }
        g.globalAlpha = Math.min(1, a * 1.4);
        g.beginPath();
        g.arc(x, y, 4, 0, Math.PI * 2);
        g.fillStyle = st.color;
        g.fill();
        if (k < 0.6) {
          g.font = `${16}px ${FONT}`;
          g.fillText(st.icon, x, y - 15);
        }
        if (e.label && k < 0.8) this.tag(e.label, x, y + Math.min(rad, 60) + 12, st.color);
        g.globalAlpha = 1;
        hitR = rad;
        this.stats.rings++;
      } else {
        // a scar: what happened here recently
        g.globalAlpha = 0.5;
        g.beginPath();
        g.arc(x, y, Math.max(5, Math.min(base, 40)), 0, Math.PI * 2);
        g.fillStyle = 'rgba(34,24,30,0.35)';
        g.fill();
        g.lineWidth = 1.5;
        g.strokeStyle = st.color;
        g.stroke();
        g.font = `${11}px ${FONT}`;
        g.fillText(st.icon, x, y);
        g.globalAlpha = 1;
      }
      let h = this.eventHits[this.eventHitN];
      if (!h) this.eventHits[this.eventHitN] = h = { seq: 0, x: 0, y: 0, r: 0 };
      h.seq = e.seq;
      h.x = x;
      h.y = y;
      h.r = hitR;
      this.eventHitN++;
    }
    g.restore();
  }

  /** A small dark pill with coloured text (ring labels, countdowns). */
  private tag(text: string, x: number, y: number, color: string): void {
    const g = this.g;
    g.font = `800 11px ${FONT}`;
    const w = g.measureText(text).width + 12;
    g.fillStyle = 'rgba(16,22,38,0.78)';
    roundRect(g, x - w / 2, y - 9, w, 18, 9);
    g.fill();
    g.fillStyle = color === '#ffffff' ? '#fff' : color;
    g.fillText(text, x, y + 0.5);
  }

  // ─────────────────────────────── ASK-T6-mxrdkz22 · feature overlays (scorch strokes) ───────────────────────────────
  /** Every registered stroke overlay (mapOverlays): halo + core, screen-space decimated, NaN pairs lift the pen. */
  private drawOverlays(): void {
    this.stats.overlayPts = 0;
    const n = mapOverlays.count;
    if (!n) return;
    const g = this.g;
    const now = performance.now() / 1000;
    const ppm = this.view.ppm;
    const W = this.W;
    const H = this.H;
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (let k = 0; k < n; k++) {
      const o = mapOverlays.at(k);
      if (o.kind !== 'stroke' || !this.layers[o.layer ?? 'chaos']) continue;
      const P = o.points;
      const cnt = Math.min(o.count ?? P.length >> 1, P.length >> 1);
      if (cnt < 2) continue;
      // one path, decimated to ≥ 1.2 px steps; whole strands off screen still cost only the projection
      g.beginPath();
      let pen = false;
      let lx = 0, ly = 0, ex = NaN, ey = NaN, drawn = 0;
      for (let i = 0; i < cnt; i++) {
        const ax = P[i * 2];
        if (ax !== ax) {
          if (pen && (ex !== lx || ey !== ly)) g.lineTo(ex, ey);
          pen = false;
          continue;
        }
        const x = this.sx(ax);
        const y = this.sy(P[i * 2 + 1]);
        ex = x;
        ey = y;
        if (!pen) {
          g.moveTo(x, y);
          lx = x;
          ly = y;
          pen = true;
          drawn++;
        } else if (Math.abs(x - lx) + Math.abs(y - ly) >= 1.2) {
          g.lineTo(x, y);
          lx = x;
          ly = y;
          drawn++;
        }
      }
      if (pen && (ex !== lx || ey !== ly)) g.lineTo(ex, ey);
      if (!drawn) continue;
      this.stats.overlayPts += drawn;
      const w = Math.max(o.width, (o.widthM ?? 0) * ppm);
      const a = o.alpha ?? 1;
      if (o.glow) {
        g.globalAlpha = 0.42 * a;
        g.lineWidth = w + Math.max(3, w * 0.9);
        g.strokeStyle = o.glow;
        g.stroke();
      }
      g.globalAlpha = a;
      g.lineWidth = w;
      g.strokeStyle = o.color;
      g.stroke();
      // a live front: an ember pulsing at the newest point
      const hot = o.hot !== undefined ? now - o.hot : Infinity;
      if (hot < 1.5 && ex === ex && ex > -40 && ey > -40 && ex < W + 40 && ey < H + 40) {
        const f = 1 - hot / 1.5;
        const s = (18 + 10 * Math.sin(now * 14)) * (0.5 + 0.5 * f) + w * 2;
        g.globalAlpha = 0.95 * f;
        g.drawImage(this.glow(o.glow && o.glow.length === 7 && o.glow[0] === '#' ? o.glow : '#ffb040'), ex - s / 2, ey - s / 2, s, s);
        g.beginPath();
        g.arc(ex, ey, 2.5 + w * 0.4, 0, Math.PI * 2);
        g.fillStyle = '#fff6d8';
        g.fill();
      }
      g.globalAlpha = 1;
    }
    g.restore();
  }

  // ─────────────────────────────── U02 slice C · drawn lines + pick reticle ───────────────────────────────
  private drawLine(): void {
    const L = this.line;
    if (!L || L.pts.length < 1) return;
    const g = this.g;
    const pts = L.pts;
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(this.sx(pts[0].ax), this.sy(pts[0].az));
    for (let i = 1; i < pts.length; i++) g.lineTo(this.sx(pts[i].ax), this.sy(pts[i].az));
    g.lineWidth = 11;
    g.strokeStyle = 'rgba(255,77,61,0.28)';
    g.stroke();
    g.setLineDash([14, 9]);
    g.lineDashOffset = -(this.t * 0.03) % 23;
    g.lineWidth = 4;
    g.strokeStyle = '#ff4d3d';
    g.stroke();
    g.setLineDash([]);
    // start dot, end arrow
    const a = pts[0];
    g.beginPath();
    g.arc(this.sx(a.ax), this.sy(a.az), 7, 0, Math.PI * 2);
    g.fillStyle = '#fff';
    g.fill();
    g.lineWidth = 3;
    g.strokeStyle = '#ff4d3d';
    g.stroke();
    if (pts.length >= 2) {
      const b = pts[pts.length - 1];
      const c = pts[pts.length - 2];
      const bx = this.sx(b.ax);
      const by = this.sy(b.az);
      const ang = Math.atan2(by - this.sy(c.az), bx - this.sx(c.ax));
      g.translate(bx, by);
      g.rotate(ang);
      g.beginPath();
      g.moveTo(10, 0);
      g.lineTo(-8, 8);
      g.lineTo(-4, 0);
      g.lineTo(-8, -8);
      g.closePath();
      g.fillStyle = '#ff4d3d';
      g.fill();
      g.lineWidth = 2;
      g.strokeStyle = '#fff';
      g.stroke();
    }
    g.restore();
  }

  private drawReticle(): void {
    if (!this.pickReticle) return;
    const g = this.g;
    const x = this.W / 2;
    const y = this.H / 2;
    const pulse = 0.5 + 0.5 * Math.sin(this.t * 0.008);
    g.save();
    g.strokeStyle = '#ff4d3d';
    g.lineWidth = 2.5;
    g.beginPath();
    g.arc(x, y, 14 + 4 * pulse, 0, Math.PI * 2);
    g.stroke();
    g.beginPath();
    g.moveTo(x - 26, y);
    g.lineTo(x - 9, y);
    g.moveTo(x + 9, y);
    g.lineTo(x + 26, y);
    g.moveTo(x, y - 26);
    g.lineTo(x, y - 9);
    g.moveTo(x, y + 9);
    g.lineTo(x, y + 26);
    g.stroke();
    g.restore();
  }

  hitPoi(x: number, y: number): NavPoi | null {
    let best: NavPoi | null = null;
    let bd = Infinity;
    for (const h of this.hits) {
      const d = len2(h.x - x, h.y - y);
      if (d < h.r + 10 && d < bd) {
        bd = d;
        best = h.p;
      }
    }
    if (best) return best;
    // U02 × O02: an island badge = a real Nav place from now on (card, teleport, actions find it by id)
    for (let i = 0; i < this.isleHitN; i++) {
      const h = this.isleHits[i];
      const d = len2(h.x - x, h.y - y);
      if (d < h.r + 10 && d < bd) {
        bd = d;
        best = h.p;
      }
    }
    return best ? this.nav.adoptPlace(best) : null;
  }

  render(time: number): void {
    this.t = time;
    const g = this.g;
    const { W, H, dpr } = this;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.imageSmoothingEnabled = true;
    if (mapHooks.view?.(g, W, H, time)) return; // T2-N14: a pocket planet draws its own disc
    // ocean background (tiles cover it as they arrive)
    g.fillStyle = '#2f9fc0';
    g.fillRect(0, 0, W, H);
    this.drawTiles();
    this.drawFlightLimit();
    this.drawRings();
    this.drawCity();
    this.drawAirport();
    if (this.layers.roads) this.drawGraphHighways();
    this.drawRoute();
    if (this.layers.places) this.drawCrowds();
    this.drawOverlays();
    this.drawEvents();
    this.drawLinks();
    this.drawMarkers();
    this.drawIslands();
    this.drawPois();
    this.drawSky();
    this.drawLine();
    this.drawPlayer();
    this.drawReticle();
  }

  // ─────────────────────────────── tiles ───────────────────────────────
  private drawTiles(): void {
    const g = this.g;
    const size = CONFIG.nav.mapTilePx;
    // one tile pixel ≈ 1–2 CSS pixels: terrain is soft, and it keeps generation fast (4× fewer tiles than 1:1 on HiDPI)
    const L = mapLevel(this.view.ppm);
    const minX = this.wx(0);
    const maxX = this.wx(this.W);
    const minZ = this.wz(0);
    const maxZ = this.wz(this.H);
    this.tiles.beginFrame();
    // coarse cover first (few tiles, fills the screen quickly), then the wanted level by distance to the centre
    const coarse = Math.min(MAP_MAX_LEVEL, L + 2);
    if (coarse !== L) this.requestLevel(coarse, minX, maxX, minZ, maxZ, -1e6);
    const tw = size * Math.pow(2, L);
    const tx0 = Math.floor(minX / tw);
    const tx1 = Math.floor(maxX / tw);
    const tz0 = Math.floor(minZ / tw);
    const tz1 = Math.floor(maxZ / tw);
    for (let tz = tz0; tz <= tz1; tz++)
      for (let tx = tx0; tx <= tx1; tx++) {
        const x = this.sx(tx * tw);
        const y = this.sy(tz * tw);
        const s = tw * this.view.ppm;
        const X = Math.floor(x);
        const Y = Math.floor(y);
        const S2 = Math.ceil(x + s) - X;
        const S3 = Math.ceil(y + s) - Y;
        const c = this.tiles.get(L, tx, tz);
        const cxw = (tx + 0.5) * tw - this.view.cx;
        const czw = (tz + 0.5) * tw - this.view.cz;
        const prio = len2(cxw, czw) * this.view.ppm;
        if (c) {
          g.drawImage(c, X, Y, S2, S3);
          if (L <= MAP_ROADS_MAX_LEVEL) this.tiles.needRoads(L, tx, tz, prio); // T3 hook (IN rings ×10)
          continue;
        }
        this.tiles.need(L, tx, tz, prio);
        // placeholder: the closest cached ancestor
        for (let up = 1; up <= 5 && L + up <= MAP_MAX_LEVEL; up++) {
          const f = 1 << up;
          const ptx = Math.floor(tx / f);
          const ptz = Math.floor(tz / f);
          const pc = this.tiles.get(L + up, ptx, ptz);
          if (!pc) continue;
          const sub = size / f;
          g.drawImage(pc, (tx - ptx * f) * sub, (tz - ptz * f) * sub, sub, sub, X, Y, S2, S3);
          break;
        }
      }
    this.tiles.flush();
  }

  private requestLevel(L: number, minX: number, maxX: number, minZ: number, maxZ: number, prio: number): void {
    const tw = CONFIG.nav.mapTilePx * Math.pow(2, L);
    for (let tz = Math.floor(minZ / tw); tz <= Math.floor(maxZ / tw); tz++)
      for (let tx = Math.floor(minX / tw); tx <= Math.floor(maxX / tw); tx++) if (!this.tiles.has(L, tx, tz)) this.tiles.need(L, tx, tz, prio);
  }

  // ─────────────────────────────── flight limit ───────────────────────────────
  private drawFlightLimit(): void {
    if (CONFIG.world.worldLimit === false) return; // part 4: no world edge (W01)
    const g = this.g;
    const c = CONFIG.world.coast;
    const ppm = this.view.ppm;
    const big = 1e5;
    const draw = (r: number, alpha: number, dash: number[]) => {
      g.beginPath();
      const wx = c.westX - r;
      const sz = c.southZ + r;
      const top = Math.max(this.wz(-50), -big);
      g.moveTo(this.sx(wx), this.sy(Math.min(top, c.southZ)));
      g.lineTo(this.sx(wx), this.sy(c.southZ));
      g.arc(this.sx(c.westX), this.sy(c.southZ), r * ppm, Math.PI, Math.PI / 2, true);
      g.lineTo(this.sx(Math.max(this.wx(this.W + 50), c.westX)), this.sy(sz));
      g.strokeStyle = `rgba(255, 122, 107, ${alpha})`;
      g.lineWidth = 2.5;
      g.setLineDash(dash);
      g.stroke();
    };
    const warn = CONFIG.world.planeWarnOffshore ?? 5500;
    const fail = CONFIG.world.planeFailOffshore ?? 6500;
    // only when part of it is near the view
    const minX = this.wx(0);
    const maxZ = this.wz(this.H);
    if (minX > c.westX - warn + 200 && maxZ < c.southZ + warn - 200) return;
    g.save();
    draw(fail, 0.35, [4, 8]);
    draw(warn, 0.9, [12, 8]);
    g.setLineDash([]);
    // label
    if (ppm > 0.01) {
      const lx = Math.min(Math.max(this.sx(c.westX - warn) + 10, 70), this.W - 70);
      const ly = this.sy(c.southZ + warn) - 10;
      g.font = `800 11px ${FONT}`;
      g.fillStyle = 'rgba(255,255,255,0.9)';
      g.textAlign = 'left';
      if (ly > 20 && ly < this.H - 10) {
        const x = Math.max(20, Math.min(this.W - 120, this.sx(Math.max(c.westX + 200, this.wx(this.W * 0.5)))));
        label(g, '✈ FLIGHT LIMIT', x, ly, '#e2584c');
      } else if (lx > 0 && lx < this.W) {
        const y = Math.max(40, Math.min(this.H - 40, this.H / 2));
        label(g, '✈ FLIGHT LIMIT', lx, y, '#e2584c');
      }
    }
    g.restore();
  }

  // ─────────────────────────────── U02 · ring labels ───────────────────────────────
  /** Cached border radius per ring per 0.5° of bearing (radiusAlong is a 20-step bisection). */
  private ringRad: Float64Array[] = [];
  private ringSig = '';

  private ringRadius(k: number, bearingDeg: number): number {
    const R = CONFIG.terrain.rings;
    const sig = `${CONFIG.game.seed}|${R.radii.join()}|${R.warp}|${R.warpScale}|${R.warpMax}`;
    if (sig !== this.ringSig) {
      this.ringSig = sig;
      this.ringRad = R.radii.map(() => new Float64Array(720).fill(NaN));
    }
    const arr = this.ringRad[k];
    if (!arr) return NaN;
    const b = ((Math.round(bearingDeg * 2) % 720) + 720) % 720;
    if (Number.isNaN(arr[b])) {
      try {
        arr[b] = radiusAlong((b / 2) * (Math.PI / 180), R.radii[k]);
      } catch {
        arr[b] = R.radii[k];
      }
    }
    return arr[b];
  }

  /**
   * The ring borders are drawn in the tiles (exact, dashed in the ring colours); here each visible border gets its
   * name: a pill on the border at the bearing that points at the view centre (else the nearest on-screen bearing),
   * "UNCANNY · 120 km" = crossing outward enters ring 2.
   */
  private drawRings(): void {
    if (!CONFIG.nav.mapRingLabels) return;
    const R = CONFIG.terrain?.rings;
    if (!R?.radii?.length) return;
    const g = this.g;
    const v = this.view;
    const c0 = len2(v.cx, v.cz);
    const base = c0 > 50 ? ((Math.atan2(v.cx, -v.cz) * 180) / Math.PI + 360) % 360 : 45;
    const mx = 70;
    const myTop = 80;
    const myBot = 96;
    g.save();
    g.font = `900 11px ${FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let k = 0; k < R.radii.length && k < 4; k++) {
      // quick reject: the whole ring band (± max warp) misses the view
      const rMax = R.radii[k] + (R.warpMax ?? 5000) + 3000;
      const halfDiag = len2(this.W, this.H) / 2 / v.ppm;
      if (c0 - halfDiag > rMax || c0 + halfDiag < R.radii[k] - (R.warpMax ?? 5000) - 3000) continue;
      let px = NaN;
      let py = NaN;
      for (let n = 0; n <= 36; n++) {
        const d = n === 0 ? 0 : (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 5;
        const bd = base + d;
        const r = this.ringRadius(k, bd);
        if (!Number.isFinite(r)) continue;
        const th = (bd * Math.PI) / 180;
        const x = this.sx(Math.sin(th) * r);
        const y = this.sy(-Math.cos(th) * r);
        if (x > mx && x < this.W - mx && y > myTop && y < this.H - myBot) {
          px = x;
          py = y;
          break;
        }
      }
      if (!Number.isFinite(px)) continue;
      const word = (RING_WORDS[k + 1] ?? '').toUpperCase();
      const text = `RING ${k + 1} · ${word} · ${Math.round(R.radii[k] / 1000)} km`;
      const w = g.measureText(text).width + 18;
      const h = 20;
      g.fillStyle = 'rgba(20, 24, 40, 0.55)';
      roundRect(g, px - w / 2 + 1.5, py - h / 2 + 2, w, h, 10);
      g.fill();
      g.fillStyle = RING_COLORS[k + 1] ?? '#fff';
      roundRect(g, px - w / 2, py - h / 2, w, h, 10);
      g.fill();
      g.fillStyle = k + 1 >= 3 ? '#fff' : '#22304d';
      g.fillText(text, px, py + 0.5);
    }
    g.restore();
  }

  // ─────────────────────────────── city + airport ───────────────────────────────
  /** Raster cache of the city layer (rebuilt when the zoom bucket or the city data change). */
  private cityCache: { canvas: HTMLCanvasElement; k: number; sig: string; x0: number; z0: number } | null = null;

  private citySig(): string {
    const d = this.ctx.world?.data;
    if (!d) return 'none';
    return `${d.seed}|${d.roads?.edges?.length ?? 0}|${d.buildings?.length ?? 0}|${d.wanderAreas?.length ?? 0}|${d.districtGrid?.length ?? 0}|${this.layers.roads ? 1 : 0}`;
  }

  private drawCity(): void {
    const b = CONFIG.world.cityBounds;
    const g = this.g;
    const ppm = this.view.ppm;
    if (this.sx(b.maxX) < 0 || this.sx(b.minX) > this.W || this.sy(b.maxZ) < 0 || this.sy(b.minZ) > this.H) return;
    const devK = ppm * this.dpr;
    const pad = 30;
    if (devK <= 1.6) {
      // cached raster at the next power-of-two scale (≥ the screen scale, ≤ 1.6 px/m)
      const k = Math.min(1.6, Math.max(1 / 32, Math.pow(2, Math.ceil(Math.log2(devK)))));
      const sig = `${k}|${this.citySig()}`;
      let c = this.cityCache;
      if (!c || c.sig !== sig) {
        const canvas = c?.canvas ?? document.createElement('canvas');
        const x0 = b.minX - pad;
        const z0 = b.minZ - pad;
        canvas.width = Math.max(8, Math.ceil((b.maxX - b.minX + pad * 2) * k));
        canvas.height = Math.max(8, Math.ceil((b.maxZ - b.minZ + pad * 2) * k));
        const cg = canvas.getContext('2d')!;
        cg.setTransform(1, 0, 0, 1, 0, 0);
        cg.clearRect(0, 0, canvas.width, canvas.height);
        this.drawCityLayer(cg, k, x0, z0, -1e9, -1e9, 1e9, 1e9, k / Math.max(1, this.dpr));
        c = this.cityCache = { canvas, k, sig, x0, z0 };
      }
      g.drawImage(c.canvas, this.sx(c.x0), this.sy(c.z0), (c.canvas.width / c.k) * ppm, (c.canvas.height / c.k) * ppm);
    } else {
      // zoomed in: vectors, culled to the view
      this.drawCityLayer(g, ppm, this.wx(0), this.wz(0), this.wx(-30), this.wz(-30), this.wx(this.W + 30), this.wz(this.H + 30), ppm);
    }
  }

  /**
   * City layer in a generic frame: canvas x = (ax - x0) · k, y = (az - z0) · k; cull rect in absolute metres;
   * `cssK` = CSS px per metre the result will be shown at (detail thresholds).
   */
  private drawCityLayer(g: CanvasRenderingContext2D, k: number, x0: number, z0: number, cx0: number, cz0: number, cx1: number, cz1: number, cssK: number): void {
    const d = this.ctx.world?.data;
    const o = this.ctx.origin.offset;
    const b = CONFIG.world.cityBounds;
    const X = (ax: number) => (ax - x0) * k;
    const Z = (az: number) => (az - z0) * k;
    g.fillStyle = '#efe7d6';
    roundRect(g, X(b.minX), Z(b.minZ), (b.maxX - b.minX) * k, (b.maxZ - b.minZ) * k, Math.min(18, 40 * k));
    g.fill();
    if (!d) return;
    // districts (grid in ABSOLUTE space, cell = size / n, covering [-size/2, size/2]) — merged into row runs
    const n = d.districtGridSize || 0;
    const size = d.size || CONFIG.world.size;
    if (n > 1 && d.districtGrid?.length === n * n && cssK > 0.06) {
      const cell = size / n;
      const half = size / 2;
      for (let iz = 0; iz < n; iz++) {
        const zA = -half + iz * cell;
        if (zA > cz1 || zA + cell < cz0) continue;
        let ix = 0;
        while (ix < n) {
          const id = d.districtGrid[iz * n + ix];
          let jx = ix + 1;
          while (jx < n && d.districtGrid[iz * n + jx] === id) jx++;
          if (id !== 'water') {
            g.fillStyle = DISTRICT_TINT[id] ?? '#efe7d6';
            g.fillRect(X(-half + ix * cell) - 0.5, Z(zA) - 0.5, (jx - ix) * cell * k + 1, cell * k + 1);
          }
          ix = jx;
        }
      }
    }
    // beach + wander areas
    for (const a of d.wanderAreas ?? []) {
      g.fillStyle = a.kind === 'park' ? '#b5dfa2' : a.kind === 'beach' ? '#f6dca4' : '#e9e1d2';
      g.fillRect(X(a.minX + o.x), Z(a.minZ + o.z), (a.maxX - a.minX) * k, (a.maxZ - a.minZ) * k);
    }
    // buildings
    if (cssK > 0.22 && d.buildings?.length) {
      for (const bl of d.buildings) {
        const ax = bl.x + o.x;
        const az = bl.z + o.z;
        if (ax < cx0 || ax > cx1 || az < cz0 || az > cz1) continue;
        g.fillStyle = BUILDING_TINT[bl.district] ?? '#d8cbbb';
        const x = X(ax);
        const y = Z(az);
        if (Math.abs(bl.yaw) < 1e-3 || Math.abs(Math.abs(bl.yaw) - Math.PI) < 1e-3) g.fillRect(x - (bl.w * k) / 2, y - (bl.d * k) / 2, bl.w * k, bl.d * k);
        else {
          g.save();
          g.translate(x, y);
          g.rotate(-bl.yaw);
          g.fillRect((-bl.w * k) / 2, (-bl.d * k) / 2, bl.w * k, bl.d * k);
          g.restore();
        }
      }
    }
    // roads: casing then fill, by kind order (U02: the Roads layer switch)
    const edges = this.layers.roads ? d.roads?.edges ?? [] : [];
    if (!edges.length) return;
    const px = k / Math.max(1e-6, cssK); // canvas px per CSS px
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (let pass = 0; pass < 2; pass++) {
      for (const kind of ROAD_ORDER) {
        g.beginPath();
        let any = false;
        let wsum = 0;
        let wn = 0;
        for (const e of edges) {
          if (e.kind !== kind || !e.points?.length) continue;
          const p0 = e.points[0];
          g.moveTo(X(p0.x + o.x), Z(p0.z + o.z));
          for (let i = 1; i < e.points.length; i++) g.lineTo(X(e.points[i].x + o.x), Z(e.points[i].z + o.z));
          any = true;
          wsum += e.width || 8;
          wn++;
        }
        if (!any) continue;
        const w = Math.max((kind === 'highway' || kind === 'ramp' ? 2 : 1.1) * px, (wsum / wn) * k);
        if (pass === 0) {
          g.strokeStyle = kind === 'highway' || kind === 'ramp' ? 'rgba(160,86,44,0.6)' : 'rgba(90,96,120,0.38)';
          g.lineWidth = w + (cssK > 0.3 ? 2 : 1) * px;
        } else {
          g.strokeStyle = ROAD_FILL[kind] ?? '#ffffff';
          g.lineWidth = w;
        }
        g.stroke();
      }
    }
  }

  private drawAirport(): void {
    const a = this.ctx.world?.data?.airport;
    const g = this.g;
    const o = this.ctx.origin.offset;
    const ppm = this.view.ppm;
    const b = a?.bounds ? { minX: a.bounds.minX + o.x, maxX: a.bounds.maxX + o.x, minZ: a.bounds.minZ + o.z, maxZ: a.bounds.maxZ + o.z } : CONFIG.world.airportBounds;
    if (!b || this.sx(b.maxX) < 0 || this.sx(b.minX) > this.W || this.sy(b.maxZ) < 0 || this.sy(b.minZ) > this.H) return;
    g.fillStyle = 'rgba(226, 232, 214, 0.92)';
    roundRect(g, this.sx(b.minX), this.sy(b.minZ), (b.maxX - b.minX) * ppm, (b.maxZ - b.minZ) * ppm, Math.min(14, 30 * ppm));
    g.fill();
    if (!a) return;
    g.lineCap = 'butt';
    for (const r of a.runways ?? []) {
      const x0 = this.sx(r.a.x + o.x);
      const y0 = this.sy(r.a.z + o.z);
      const x1 = this.sx(r.b.x + o.x);
      const y1 = this.sy(r.b.z + o.z);
      g.strokeStyle = '#5d6272';
      g.lineWidth = Math.max(3, r.width * ppm);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      if (ppm > 0.08) {
        g.strokeStyle = 'rgba(255,255,255,0.9)';
        g.lineWidth = Math.max(1, 1.2 * ppm);
        g.setLineDash([Math.max(3, 30 * ppm), Math.max(3, 20 * ppm)]);
        g.beginPath();
        g.moveTo(x0, y0);
        g.lineTo(x1, y1);
        g.stroke();
        g.setLineDash([]);
      }
    }
    const sq = (p: { x: number; z: number }, s: number, c: string) => {
      g.fillStyle = c;
      const w = Math.max(3, s * ppm);
      g.fillRect(this.sx(p.x + o.x) - w / 2, this.sy(p.z + o.z) - w / 2, w, w);
    };
    if (a.terminal) sq(a.terminal, 90, '#d9cfe6');
    if (a.tower) sq(a.tower, 16, '#ff7a6b');
    if (ppm > 0.1) for (const s of a.stands ?? []) sq(s.p, 24, 'rgba(255,255,255,0.75)');
  }

  /** Highways generated so far (crisper than the tiles, which show the seeded corridors at every zoom). */
  private drawGraphHighways(): void {
    const G = this.nav.graph;
    if (!G || this.view.ppm < 0.03) return;
    const g = this.g;
    const minX = this.wx(-40);
    const maxX = this.wx(this.W + 40);
    const minZ = this.wz(-40);
    const maxZ = this.wz(this.H + 40);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (let pass = 0; pass < 2; pass++) {
      g.beginPath();
      for (const e of G.base) {
        if (e.dead || !e.hw) continue;
        const p = e.pts;
        const n = p.length / 3;
        // cheap bbox reject on endpoints + midpoint (scalars: this runs per edge per redraw)
        const m3 = Math.floor(n / 2) * 3;
        const x0 = p[0], x1 = p[n * 3 - 3], x2 = p[m3];
        const z0 = p[2], z1 = p[n * 3 - 1], z2 = p[m3 + 2];
        if (Math.max(x0, x1, x2) < minX - 600 || Math.min(x0, x1, x2) > maxX + 600 || Math.max(z0, z1, z2) < minZ - 600 || Math.min(z0, z1, z2) > maxZ + 600) continue;
        g.moveTo(this.sx(p[0]), this.sy(p[2]));
        for (let i = 1; i < n; i++) g.lineTo(this.sx(p[i * 3]), this.sy(p[i * 3 + 2]));
      }
      const w = Math.max(2.2, 20 * this.view.ppm);
      g.strokeStyle = pass === 0 ? 'rgba(150,80,40,0.55)' : '#f4a26b';
      g.lineWidth = pass === 0 ? w + 2 : w;
      g.stroke();
    }
  }

  // ─────────────────────────────── route ───────────────────────────────
  private drawRoute(): void {
    const r = this.nav.active;
    if (!r || r.n < 2) return;
    const g = this.g;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const start = Math.max(0, r.seg);
    const onRoad = (i: number) => r.offroad[i] === 0;
    const path = (road: boolean) => {
      g.beginPath();
      let open = false;
      for (let i = start; i < r.n - 1; i++) {
        if (onRoad(i) !== road) {
          open = false;
          continue;
        }
        const ax = i === start ? r.x[i] + (r.x[i + 1] - r.x[i]) * r.t : r.x[i];
        const az = i === start ? r.z[i] + (r.z[i + 1] - r.z[i]) * r.t : r.z[i];
        if (!open) {
          g.moveTo(this.sx(ax), this.sy(az));
          open = true;
        }
        g.lineTo(this.sx(r.x[i + 1]), this.sy(r.z[i + 1]));
      }
    };
    // glow, body, core
    path(true);
    g.strokeStyle = 'rgba(92, 214, 230, 0.35)';
    g.lineWidth = 12;
    g.stroke();
    g.strokeStyle = '#2aa3c4';
    g.lineWidth = 6;
    g.stroke();
    g.strokeStyle = 'rgba(244,255,255,0.95)';
    g.lineWidth = 2.2;
    g.stroke();
    // off-road legs dashed
    path(false);
    g.setLineDash([8, 7]);
    g.strokeStyle = 'rgba(138, 119, 196, 0.95)';
    g.lineWidth = 4;
    g.stroke();
    g.setLineDash([]);
    // direction dots along the route (static: the map only redraws on change)
    const total = r.length;
    const step = Math.max(40, 70 / this.view.ppm);
    const phase = step * 0.5;
    g.fillStyle = '#ffffff';
    const tmp = { x: 0, y: 0, z: 0 };
    let count = 0;
    for (let s = r.s + phase; s < total && count < 200; s += step, count++) {
      r.pointAt(s, tmp);
      const x = this.sx(tmp.x);
      const y = this.sy(tmp.z);
      if (x < -10 || y < -10 || x > this.W + 10 || y > this.H + 10) continue;
      g.beginPath();
      g.arc(x, y, 2.2, 0, Math.PI * 2);
      g.fill();
    }
  }

  /** Mini crowds as lilac people badges (the concert has its own POI pin). */
  private drawCrowds(): void {
    const spots = this.ctx.npcs?.crowdSpots?.();
    if (!spots?.length) return;
    const g = this.g;
    const o = this.ctx.origin.offset;
    const ppm = this.view.ppm;
    const r = ppm > 0.6 ? 9 : ppm > 0.15 ? 7 : 4.5;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const s of spots) {
      if (s.concert) continue;
      const x = this.sx(s.x + o.x);
      const y = this.sy(s.z + o.z);
      if (x < -20 || y < -20 || x > this.W + 20 || y > this.H + 20) continue;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fillStyle = '#9b7fe0';
      g.fill();
      g.lineWidth = 2;
      g.strokeStyle = '#fff';
      g.stroke();
      if (r >= 7) {
        g.font = `${Math.round(r * 1.1)}px ${FONT}`;
        g.fillText('👥', x, y + 0.5);
      }
    }
  }

  // ─────────────────────────────── islands (U02 × O02) ───────────────────────────────
  /**
   * Every island in view (Wonders layer): a type-coloured dot far out, then a type-icon badge with the name, then the
   * type + size under it. Islands O02 already lists as places (the nearest 12, at their arrival poses) are drawn by
   * drawPois instead. Blocks are generated ≤ 2 per render; `islesPending` keeps the screen redrawing until done.
   */
  private drawIslands(): void {
    this.isleHitN = 0;
    this.islesPending = false;
    this.islesShown = 0;
    const ppm = this.view.ppm;
    if (!this.layers.wonders || ppm < (CONFIG.nav.mapIslePpm ?? 0.003)) return;
    if (this.ctx.env?.worldProfile?.profile === 'flat') return; // G07 flat worlds: no sea, no islands
    const m = 60 / ppm;
    const bi0 = Math.floor((this.wx(0) - m) / ISLE_BLOCK);
    const bi1 = Math.floor((this.wx(this.W) + m) / ISLE_BLOCK);
    const bj0 = Math.floor((this.wz(0) - m) / ISLE_BLOCK);
    const bj1 = Math.floor((this.wz(this.H) + m) / ISLE_BLOCK);
    if ((bi1 - bi0 + 1) * (bj1 - bj0 + 1) > 220) return;
    const g = this.g;
    const o = this.ctx.origin.offset;
    const dot = ppm < 0.012;
    const names = ppm >= 0.007;
    const sub = ppm >= 0.02;
    const r = dot ? 4 : ppm < 0.04 ? 9 : 11;
    const placed = this.islePlaced;
    placed.length = 0;
    let budget = 2;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let bj = bj0; bj <= bj1; bj++)
      for (let bi = bi0; bi <= bi1; bi++) {
        let list = islandBlock(bi, bj, false);
        if (!list && budget > 0) {
          budget--;
          list = islandBlock(bi, bj, true);
        }
        if (!list) {
          this.islesPending = true;
          continue;
        }
        for (const I of list) {
          const x = this.sx(I.ax);
          const y = this.sy(I.az);
          if (x < -60 || y < -60 || x > this.W + 60 || y > this.H + 60) continue;
          const p = islandPoi(I, o.x, o.z);
          if (this.nav.entry(p.id)) continue; // O02's own place pin (drawPois)
          this.islesShown++;
          const col = ISLE_COLORS[I.type];
          g.beginPath();
          g.arc(x, y, r, 0, Math.PI * 2);
          g.fillStyle = dot ? col : '#fffaf1';
          g.fill();
          g.lineWidth = dot ? 1.5 : 2.5;
          g.strokeStyle = dot ? '#fffaf1' : col;
          g.stroke();
          if (!dot) {
            g.font = `${Math.round(r * 1.05)}px ${FONT}`;
            g.fillText(ISLAND_ICONS[I.type], x, y + 1);
          }
          if (this.isleHitN >= this.isleHits.length) this.isleHits.push({ p, x, y, r: r + 4 });
          else {
            const h = this.isleHits[this.isleHitN];
            h.p = p;
            h.x = x;
            h.y = y;
            h.r = r + 4;
          }
          this.isleHitN++;
          if (!names) continue;
          // name (+ type and size) under the badge, skipped where it would overlap one already placed
          g.font = `800 ${dot ? 10.5 : 11.5}px ${FONT}`;
          const w = g.measureText(I.name).width + 8;
          const ly = y + r + (dot ? 9 : 11);
          const hh = sub ? 27 : 14;
          const x0 = x - w / 2;
          const y0 = ly - 7;
          let clash = false;
          for (let i = 0; i < placed.length && !clash; i += 4) clash = x0 < placed[i + 2] && x0 + w > placed[i] && y0 < placed[i + 3] && y0 + hh > placed[i + 1];
          if (clash) continue;
          placed.push(x0, y0, x0 + w, y0 + hh);
          label(g, I.name, x, ly, '#1f5f7a', true);
          if (sub) {
            g.font = `700 10px ${FONT}`;
            label(g, `${I.type} · ${p.blurb?.split(' · ')[1] ?? ''}`, x, ly + 13, col, true);
          }
          g.textAlign = 'center';
        }
      }
  }

  // ─────────────────────────────── POIs + player ───────────────────────────────
  /** Pin ring colour: biomes by ring, other registry places by category, POIs peach, the dropped pin coral. */
  private pinStroke(p: NavPoi, sel: boolean, isDest: boolean): string {
    if (sel) return '#ff7a6b';
    if (isDest) return '#ffffff';
    if (p.source === 'pin') return '#e2584c';
    if (p.id.startsWith('bm.')) return '#b8a6e8'; // G14 bookmarks: lilac
    if (p.cat === 'biome' && p.ring !== undefined) return RING_COLORS[Math.max(0, Math.min(4, p.ring))] ?? '#ffb38a';
    if (p.cat === 'airport') return '#5cc8d6';
    if (p.cat === 'site' || p.cat === 'island') return '#2aa3c4';
    if (p.cat === 'wonder') return '#ffe39a';
    return '#ffb38a';
  }

  private drawPois(): void {
    const g = this.g;
    this.hits.length = 0;
    const dest = this.nav.destination;
    const list = this.nav.entries();
    const ppm = this.view.ppm;
    const showLabels = ppm > 0.05;
    const far = ppm < 0.035; // zoomed out: small badges; POIs you have never been near as dots
    const labels: { p: NavPoi; x: number; y: number; sel: boolean; rk: number }[] = [];
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    // the selected / destination last (on top)
    const sorted = [...list].sort((a, b) => rank(a, this.selected, dest) - rank(b, this.selected, dest));
    const lay = this.layers;
    for (const p of sorted) {
      const x = this.sx(p.ax);
      const y = this.sy(p.az);
      if (x < -40 || y < -40 || x > this.W + 40 || y > this.H + 40) continue;
      const sel = p === this.selected;
      const isDest = !!dest && p.id === dest.id;
      // U02 slice C: the Places / Wonders layer switches (the pin, the selection and the destination always show)
      if (!sel && !isDest && p.source !== 'pin' && !(WONDER_CATS.has(p.cat ?? '') ? lay.wonders : lay.places)) continue;
      const place = p.source === 'place' || p.source === 'pin';
      const r = sel ? 19 : isDest ? 17 : far ? (place ? 11 : p.discovered ? 10 : 6) : 14;
      if (far && !place && !p.discovered && !sel && !isDest) {
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI * 2);
        g.fillStyle = 'rgba(255, 250, 241, 0.85)';
        g.fill();
        g.lineWidth = 1.5;
        g.strokeStyle = '#ffb38a';
        g.stroke();
        this.hits.push({ p, x, y, r: r + 4 });
        continue;
      }
      if (p.source === 'pin') {
        // a teardrop pin standing on the point
        g.save();
        g.translate(x, y);
        g.beginPath();
        g.moveTo(0, 0);
        g.bezierCurveTo(-4, -8, -13, -14, -13, -24);
        g.arc(0, -24, 13, Math.PI, 0);
        g.bezierCurveTo(13, -14, 4, -8, 0, 0);
        g.closePath();
        g.fillStyle = sel ? '#ff7a6b' : '#e2584c';
        g.strokeStyle = '#fff';
        g.lineWidth = 2.5;
        g.fill();
        g.stroke();
        g.beginPath();
        g.arc(0, -24, 5, 0, Math.PI * 2);
        g.fillStyle = '#fff';
        g.fill();
        g.restore();
        if (showLabels || sel || isDest) labels.push({ p, x, y: y + 12, sel, rk: 3 });
        this.hits.push({ p, x, y: y - 22, r: 16 });
        continue;
      }
      // pin shadow + badge
      g.beginPath();
      g.arc(x, y + 2, r + 1, 0, Math.PI * 2);
      g.fillStyle = 'rgba(34,48,77,0.25)';
      g.fill();
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fillStyle = isDest ? '#2aa3c4' : '#fffaf1';
      g.fill();
      g.lineWidth = sel ? 3.5 : place ? 3 : 2.5;
      g.strokeStyle = this.pinStroke(p, sel, isDest);
      g.stroke();
      g.globalAlpha = p.discovered || place ? 1 : 0.8;
      g.font = `${Math.round(r * 1.05)}px ${FONT}`;
      g.fillText(p.icon, x, y + 1);
      g.globalAlpha = 1;
      if (showLabels || sel || isDest || (place && p.cat === 'biome' && ppm < 0.03)) labels.push({ p, x, y: y + r + 12, sel, rk: rank(p, this.selected, dest) });
      this.hits.push({ p, x, y, r });
    }
    // labels: most important first, skipped when they would overlap one already placed
    labels.sort((a, b) => b.rk - a.rk);
    const placed: number[] = [];
    for (const L of labels) {
      g.font = `800 ${L.sel ? 13 : 11.5}px ${FONT}`;
      const w = g.measureText(L.p.name).width + 8;
      const hh = L.sel ? 17 : 15;
      const x0 = L.x - w / 2;
      const y0 = L.y - hh / 2;
      let clash = false;
      for (let i = 0; i < placed.length && !clash; i += 4) clash = x0 < placed[i + 2] && x0 + w > placed[i] && y0 < placed[i + 3] && y0 + hh > placed[i + 1];
      if (clash && L.rk < 2) continue;
      placed.push(x0, y0, x0 + w, y0 + hh);
      label(g, L.p.name, L.x, L.y, L.sel ? '#e2584c' : L.p.discovered ? '#22304d' : '#56607c', true);
    }
  }

  private drawPlayer(): void {
    const g = this.g;
    const f = this.nav.focusAbs();
    const yaw = this.nav.focusYaw();
    const x = this.sx(f.x);
    const y = this.sy(f.z);
    // screen direction of forward (sin yaw, cos yaw) in (x, z) → (x right, y down)
    const ang = Math.atan2(Math.cos(yaw), Math.sin(yaw));
    this.playerX = x;
    this.playerY = y;
    g.save();
    g.translate(x, y);
    g.rotate(ang);
    g.beginPath();
    g.moveTo(14, 0);
    g.lineTo(-9, 9.5);
    g.lineTo(-4.5, 0);
    g.lineTo(-9, -9.5);
    g.closePath();
    g.fillStyle = '#ff7a6b';
    g.strokeStyle = '#ffffff';
    g.lineWidth = 3;
    g.lineJoin = 'round';
    g.stroke();
    g.fill();
    g.restore();
    if (this.ctx.game.mode === 'plane') {
      g.font = `16px ${FONT}`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('✈️', x, y - 24);
    }
  }
}

/**
 * Coarsest tile level (16 km per tile pixel: 2,100 km per tile). T3 hook (IN rings ×10): was 11 (262 km tiles) for a
 * 500 km world; the ×10 rings zoom out to ~5,000 km (CONFIG.nav.mapMinPpm 0.0002 → level 12, + 2 for the coarse cover),
 * and a clamped level put ~800 tiles on screen (more than the LRU holds: the map never finished).
 */
export const MAP_MAX_LEVEL = 14;
/**
 * T3 hook (IN rings ×10): seeded highway corridors only on tiles up to 512 m per pixel (65 km tiles, the old
 * zoomed-out world). Coarser tiles span 130–2,100 km: thousands of routed edges each, all sub-pixel.
 */
export const MAP_ROADS_MAX_LEVEL = 9;

/** Tile level for a zoom (CSS px per metre): level L = 2^L metres per tile pixel. */
export function mapLevel(ppm: number): number {
  return Math.max(0, Math.min(MAP_MAX_LEVEL, Math.floor(Math.log2(1 / ppm) + 0.5)));
}

function rank(p: NavPoi, sel: NavPoi | null, dest: NavPoi | null): number {
  if (p === sel) return 3;
  if (dest && p.id === dest.id) return 2;
  return p.discovered || p.source === 'place' || p.source === 'pin' ? 1 : 0;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

/** Text with a soft cream halo for legibility over terrain. */
function label(g: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, center = false): void {
  g.textAlign = center ? 'center' : 'left';
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  g.lineWidth = 4;
  g.strokeStyle = 'rgba(255, 250, 241, 0.92)';
  g.strokeText(text, x, y);
  g.fillStyle = color;
  g.fillText(text, x, y);
}
