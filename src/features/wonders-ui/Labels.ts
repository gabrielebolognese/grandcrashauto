import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len2, len3 } from '../../core/math';
import { WUI } from './config';
import { kmText, type Catalog, type WonderEntry } from './Catalog';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';

const POOL = 6;
const MAXC = 200;

interface Slot {
  el: HTMLButtonElement;
  ic: HTMLSpanElement;
  nm: HTMLSpanElement;
  km: HTMLSpanElement;
  e: WonderEntry | null;
  on: boolean;
  x: number;
  y: number;
  text: string;
}

/**
 * G12 · Horizon labels: a pool of 6 DOM labels, ≤ maxLabels (3) on screen. Every tickS (0.25 s real) the catalog's
 * ≤ 200 entries are tested (no allocations: preallocated candidate arrays): in front, on screen, labelMin–labelMax
 * away, within coneDeg of the screen centre, nearest-angle first, then ONE 16-sample terrain march each (≤ 6 per
 * tick) so a mountain hides what is behind it. A picked label fades in (CSS 0.3 s) and fades out lingerS after you
 * stopped looking. Per frame only the visible labels are projected (≤ 3 transform writes). Same scan: "seen" (within
 * seenRange, on screen, not hidden, ≥ seenS) → onSeen. W05 / anyone can feed the catalog; G12 owns the label pool.
 */
export class Labels {
  private root: HTMLDivElement | null = null;
  private readonly slots: Slot[] = [];
  private tickT = 0;
  private now = 0;
  private readonly frustumM = new THREE.Matrix4();
  private readonly v = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly cand: (WonderEntry | null)[] = new Array(MAXC).fill(null);
  private readonly candA = new Float32Array(MAXC);
  private readonly active: (WonderEntry | null)[] = new Array(POOL).fill(null);
  /** Session override: true = show even in rec mode (`labels on`), false = hidden (`labels off`), null = config. */
  forced: boolean | null = null;
  /** Names on screen (agent state; rebuilt per tick). */
  readonly shownNames: string[] = [];
  /** Most labels seen at once (acceptance: never > 3). */
  peak = 0;
  /** The entry the player looked at last (pad MAP opens the map on its card). */
  lastLooked: WonderEntry | null = null;
  lastLookedT = -1e9;
  onPick: ((e: WonderEntry) => void) | null = null;
  onSeen: ((e: WonderEntry, nx: number, ny: number) => void) | null = null;
  isSeen: ((id: string) => boolean) | null = null;

  constructor(
    private readonly ctx: GameContext,
    private readonly cat: Catalog,
  ) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 'wui-labels';
    root.setAttribute('data-feature', 'wondersUi');
    host.append(root);
    this.root = root;
    for (let i = 0; i < POOL; i++) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'wui-lb';
      el.innerHTML = '<span class="wui-lb-ic"></span><span class="wui-lb-nm"></span><span class="wui-lb-km"></span><span class="wui-lb-pad">MAP</span>';
      const slot: Slot = {
        el,
        ic: el.querySelector('.wui-lb-ic') as HTMLSpanElement,
        nm: el.querySelector('.wui-lb-nm') as HTMLSpanElement,
        km: el.querySelector('.wui-lb-km') as HTMLSpanElement,
        e: null,
        on: false,
        x: -1e4,
        y: -1e4,
        text: '',
      };
      el.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (slot.e && slot.on) this.onPick?.(slot.e);
      });
      root.append(el);
      this.slots.push(slot);
    }
  }

  /** Should labels show at all right now? */
  allowed(): boolean {
    const ctx = this.ctx;
    if (this.forced === false || !WUI.labels) return false;
    if (ctx.game.state !== 'driving' || ctx.replay.active) return false;
    if (ctx.ui.recMode && this.forced !== true) return false;
    const ov = ctx.cameraRig.override;
    if (ov && (ov.owner === 'photo' || ov.owner === 'wondersUi.postcard' || ov.owner.startsWith('editor'))) return false;
    if (ctx.features.god?.isOpen || ctx.nav.mapOpen || ctx.features.teleport?.busy) return false;
    return true;
  }

  update(realDt: number): void {
    if (!this.root) return;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.now += dt;
    const ok = this.allowed();
    this.root.classList.toggle('pad', this.ctx.input.lastDevice === 'gamepad');
    this.tickT -= dt;
    if (this.tickT <= 0) {
      this.tickT = Math.max(0.05, WUI.tickS);
      this.scan(ok);
    }
    this.place(ok);
  }

  /** The 0.25 s scan: seen accounting (always while driving) + label picks (when allowed). */
  private scan(ok: boolean): void {
    const ctx = this.ctx;
    const list = this.cat.list;
    const cam = ctx.engine.camera;
    if (ctx.game.state !== 'driving' || !list.length) {
      this.retarget(false);
      return;
    }
    cam.updateMatrixWorld();
    this.frustumM.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    cam.getWorldDirection(this.fwd);
    const o = ctx.origin.offset;
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    const cosCone = Math.cos((WUI.coneDeg * Math.PI) / 180);
    const tick = Math.max(0.05, WUI.tickS);
    let n = 0;
    let seenTests = 0;
    for (let i = 0; i < list.length && i < MAXC; i++) {
      const e = list[i];
      const lx = e.ax - o.x, lz = e.az - o.z;
      const dx = lx - cx, dz = lz - cz;
      const hd = len2(dx, dz);
      const inBand = hd >= WUI.labelMin && hd <= WUI.labelMax;
      const seenCand = hd < WUI.seenRange && !(this.isSeen?.(e.id) ?? false);
      if (!inBand && !seenCand) continue;
      const ty = Math.min(e.ay + e.labelH, Math.max(e.ay + 30, e.ay + e.height * 0.5));
      const ay = (inBand ? e.ay + e.labelH : ty) - cy;
      const dist = len3(dx, ay, dz);
      const cos = (dx * this.fwd.x + ay * this.fwd.y + dz * this.fwd.z) / Math.max(1, dist);
      if (cos <= 0.05) continue;
      // on screen (NDC, ignoring the far plane: 40 km is past it)
      const ndc = this.v.set(lx, cy + ay, lz).applyMatrix4(this.frustumM); // divided by w (in front: w > 0)
      if (ndc.x < -1 || ndc.x > 1 || ndc.y < -1 || ndc.y > 1) continue;
      if (seenCand && seenTests++ < 8 && !this.occludedCached(e, lx, cy + ay, lz)) {
        e.seenAcc += tick;
        if (e.seenAcc >= WUI.seenS) this.onSeen?.(e, (ndc.x + 1) / 2, (1 - ndc.y) / 2);
      }
      if (inBand && ok && cos >= cosCone && n < MAXC) {
        // insertion by angle (small cos = big angle)
        let k = n++;
        while (k > 0 && this.candA[k - 1] < cos) {
          this.cand[k] = this.cand[k - 1];
          this.candA[k] = this.candA[k - 1];
          k--;
        }
        this.cand[k] = e;
        this.candA[k] = cos;
      }
    }
    let picked = 0, tests = 0;
    for (let k = 0; k < n && picked < WUI.maxLabels && tests < 6; k++) {
      const e = this.cand[k]!;
      this.cand[k] = null;
      tests++;
      if (this.occludedCached(e, e.ax - o.x, e.ay + e.labelH, e.az - o.z)) continue;
      e.lookT = this.now;
      if (picked === 0) {
        this.lastLooked = e;
        this.lastLookedT = this.now;
      }
      picked++;
    }
    for (let k = 0; k < n; k++) this.cand[k] = null;
    this.retarget(ok);
  }

  private readonly tinfo = newInfo();

  /** occluded() remembered per entry for 1 s (the ridge between you and a wonder 5 km away moves slowly). */
  private occludedCached(e: WonderEntry, px: number, py: number, pz: number): boolean {
    if (this.now - e.occT < 1) return e.occ;
    e.occT = this.now;
    e.occ = this.occluded(px, py, pz);
    return e.occ;
  }

  /**
   * The 16-sample terrain march from the camera to a LOCAL point: true when a ridge hides it. Near samples read the
   * loaded terrain (exact, cheap); far ones the pure natural height (`sampleTerrain`, no highway corridors): the full
   * `terrain.heightAt` rebuilds a highway corridor set for every unloaded 256 m cell it touches, and a 10 km march
   * over a 64-entry cache was the ~0.9 s phone hitch (T1 / Z07 report).
   */
  private occluded(px: number, py: number, pz: number): boolean {
    const ctx = this.ctx;
    const c = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const near2 = 450 * 450;
    for (let i = 1; i <= 16; i++) {
      const t = i / 17;
      const x = c.x + (px - c.x) * t, y = c.y + (py - c.y) * t, z = c.z + (pz - c.z) * t;
      let g: number;
      try {
        const ddx = x - c.x, ddz = z - c.z;
        g = ddx * ddx + ddz * ddz < near2 ? ctx.terrain.heightAt(x, z) : sampleTerrain(x + o.x, z + o.z, this.tinfo);
      } catch {
        return false;
      }
      if (Number.isFinite(g) && g > y + 4) return true;
    }
    return false;
  }

  /** Assign the most recently looked-at entries (within lingerS) to slots, ≤ maxLabels. */
  private retarget(ok: boolean): void {
    const act = this.active;
    for (let i = 0; i < POOL; i++) act[i] = null;
    let n = 0;
    const max = Math.max(0, Math.min(POOL, WUI.maxLabels | 0));
    if (ok && max > 0) {
      for (const e of this.cat.list) {
        if (this.now - e.lookT > WUI.lingerS) continue;
        let k: number;
        if (n < max) k = n++;
        else if (e.lookT > act[max - 1]!.lookT) k = max - 1;
        else continue;
        while (k > 0 && act[k - 1]!.lookT < e.lookT) {
          act[k] = act[k - 1];
          k--;
        }
        act[k] = e;
      }
    }
    // slots keep their entry when it is still active (no text churn), free ones take the new
    for (const s of this.slots) if (s.e && !act.includes(s.e)) this.hide(s);
    for (let i = 0; i < n; i++) {
      const e = act[i]!;
      if (this.slots.some((s) => s.e === e)) continue;
      const s = this.slots.find((x) => !x.e && !x.on) ?? this.slots.find((x) => !x.e);
      if (!s) break;
      s.e = e;
      s.x = s.y = -1e4;
    }
    this.shownNames.length = 0;
    for (const s of this.slots) {
      if (!s.e) continue;
      const seen = this.isSeen?.(s.e.id) ? ' ✓' : '';
      const text = `${s.e.icon}|${s.e.name}${seen}|${kmText(s.e.d)}`;
      if (text !== s.text) {
        s.text = text;
        s.ic.textContent = s.e.icon;
        s.nm.textContent = s.e.name + seen;
        s.km.textContent = kmText(s.e.d);
      }
      this.shownNames.push(s.e.name);
    }
    if (this.shownNames.length > this.peak) this.peak = this.shownNames.length;
  }

  private hide(s: Slot): void {
    s.e = null;
    if (s.on) {
      s.on = false;
      s.el.classList.remove('on');
    }
  }

  /** Per frame: project the visible labels (≤ 3 transform writes). */
  private place(ok: boolean): void {
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    cam.getWorldDirection(this.fwd);
    const W = window.innerWidth, H = window.innerHeight;
    for (const s of this.slots) {
      const e = s.e;
      if (!e) continue;
      if (!ok) {
        this.hide(s);
        continue;
      }
      this.v.set(e.ax - o.x, e.ay + e.labelH, e.az - o.z);
      // behind the camera: hide (keep the slot)
      const bx = this.v.x - cam.position.x, by = this.v.y - cam.position.y, bz = this.v.z - cam.position.z;
      const front = bx * this.fwd.x + by * this.fwd.y + bz * this.fwd.z > 0;
      this.v.project(cam);
      const vis = front && this.v.x > -1.05 && this.v.x < 1.05 && this.v.y > -1.05 && this.v.y < 1.05;
      if (vis !== s.on) {
        s.on = vis;
        s.el.classList.toggle('on', vis);
      }
      if (!vis) continue;
      const x = Math.round(((this.v.x + 1) / 2) * W);
      const y = Math.round(((1 - this.v.y) / 2) * H);
      if (Math.abs(x - s.x) < 1 && Math.abs(y - s.y) < 1) continue;
      s.x = x;
      s.y = y;
      s.el.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -100%)`;
    }
  }

  /** The entry looked at within maxAge s (a label up now or a moment ago), else null. */
  recent(maxAge: number): WonderEntry | null {
    return this.lastLooked && this.now - this.lastLookedT <= maxAge ? this.lastLooked : null;
  }

  /** Number of labels on screen now. */
  get count(): number {
    let n = 0;
    for (const s of this.slots) if (s.on) n++;
    return n;
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
    this.slots.length = 0;
  }
}
