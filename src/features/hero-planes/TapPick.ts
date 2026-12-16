import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { skySurface } from '../../missiles/ground';
import { type ShipInfoLike, shipDims, shipsOf } from './shipLink';

/**
 * H05 · phone PUPPET by touch (owner T8): POWER long-press with nothing in the sights arms a tap pick; a short tap on
 * the 3D view (not a drag: the camera orbit keeps working) picks the plane or ship drawn nearest the finger, the next
 * tap picks what it crashes into / the coast it rams. Taps are queued from the DOM and handled in the frame (HeroLink).
 * The canvas listeners are passive observers (nothing is consumed). Allocation-free per frame.
 */

const _a = new THREE.Vector3();
const _f = new THREE.Vector3();

export class TapPick {
  /** '' = off · 'source' = tap a plane / ship · 'target' = tap where it goes. */
  mode: '' | 'source' | 'target' = '';
  /** Seconds the armed mode stays up. */
  t = 0;
  private queued = false;
  private qx = 0;
  private qy = 0;
  private downId = -1;
  private downX = 0;
  private downY = 0;
  private downT = 0;
  /** The last tap in NDC (−1..1) and its view ray direction (unit, LOCAL). */
  readonly ndc = { x: 0, y: 0 };
  readonly dir = new THREE.Vector3();
  private readonly onDown = (e: PointerEvent) => {
    if (!this.mode || e.pointerType === 'mouse') return;
    this.downId = e.pointerId;
    this.downX = e.clientX;
    this.downY = e.clientY;
    this.downT = performance.now();
  };
  private readonly onUp = (e: PointerEvent) => {
    if (!this.mode || e.pointerId !== this.downId) return;
    this.downId = -1;
    const dx = e.clientX - this.downX, dy = e.clientY - this.downY;
    if (dx * dx + dy * dy > 14 * 14 || performance.now() - this.downT > 450) return;
    this.queued = true;
    this.qx = e.clientX;
    this.qy = e.clientY;
  };
  private bound: HTMLCanvasElement | null = null;

  constructor(private readonly ctx: GameContext) {}

  attach(): void {
    const cv = this.ctx.engine.canvas;
    if (!cv || this.bound) return;
    cv.addEventListener('pointerdown', this.onDown, { passive: true });
    cv.addEventListener('pointerup', this.onUp, { passive: true });
    this.bound = cv;
  }

  dispose(): void {
    const cv = this.bound;
    if (cv) {
      cv.removeEventListener('pointerdown', this.onDown);
      cv.removeEventListener('pointerup', this.onUp);
    }
    this.bound = null;
    this.off();
  }

  arm(mode: 'source' | 'target', seconds: number): void {
    this.mode = mode;
    this.t = seconds;
    this.queued = false;
  }

  off(): void {
    this.mode = '';
    this.t = 0;
    this.queued = false;
    this.downId = -1;
  }

  /** Per frame: count down; a queued tap → ndc + dir (true once per tap). */
  poll(realDt: number): boolean {
    if (!this.mode) return false;
    this.t -= realDt;
    if (this.t <= 0) {
      this.off();
      return false;
    }
    if (!this.queued) return false;
    this.queued = false;
    const cv = this.ctx.engine.canvas;
    const r = cv.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    this.ndc.x = ((this.qx - r.left) / r.width) * 2 - 1;
    this.ndc.y = -(((this.qy - r.top) / r.height) * 2 - 1);
    const cam = this.ctx.engine.camera;
    this.dir.set(this.ndc.x, this.ndc.y, 0.5).unproject(cam).sub(cam.position).normalize();
    return true;
  }

  /** Pixels between the last tap and LOCAL point p on screen (Infinity = behind the camera). */
  private px(p: THREE.Vector3): number {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_f);
    _a.subVectors(p, cam.position);
    if (_a.dot(_f) <= 1) return Infinity;
    _a.copy(p).project(cam);
    const cv = this.ctx.engine.canvas;
    const w = cv.clientWidth || 800, h = cv.clientHeight || 450;
    const dx = (_a.x - this.ndc.x) * w * 0.5, dy = (_a.y - this.ndc.y) * h * 0.5;
    return Math.sqrt(dx * dx + dy * dy);
  }

  /** The sky plane (any tier, not hit) drawn nearest the tap within maxPx (+ its size on screen); −1 = none. */
  planeAt(maxPx: number, exclude = -1): number {
    const sky = this.ctx.missiles?.sky;
    if (!sky?.length) return -1;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < sky.length; i++) {
      const sp = sky[i];
      if (sp.hit || sp.id === exclude) continue;
      _a.set(sp.ax - off.x, sp.alt, sp.az - off.z);
      const dist = _a.distanceTo(cam);
      if (dist > 12000) continue;
      const d = this.px(_a);
      // a jumbo filling the screen: the finger anywhere on it counts
      const slack = Math.min(160, (60 / Math.max(10, dist)) * 400);
      if (d < maxPx + slack && d < bd) {
        bd = d;
        best = sp.id;
      }
    }
    return best;
  }

  /** The ship (any tier) drawn nearest the tap within maxPx (+ its length on screen); '' = none. */
  shipAt(maxPx: number): string {
    const ships = shipsOf(this.ctx);
    if (!ships) return '';
    let list: readonly ShipInfoLike[];
    try {
      list = ships.list();
    } catch {
      return '';
    }
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    let best = '';
    let bd = Infinity;
    for (let i = 0; i < list.length; i++) {
      const sh = list[i];
      let L = 120;
      if (sh.visual) {
        _a.copy(sh.visual.root.position);
        L = shipDims(sh.visual).L;
      } else {
        _a.set(sh.ax - off.x, 0, sh.az - off.z);
        _a.y = skySurface(this.ctx, _a.x, _a.z) + 10;
      }
      const dist = _a.distanceTo(cam);
      if (dist > 14000) continue;
      const d = this.px(_a);
      const slack = Math.min(220, ((L * 0.5) / Math.max(10, dist)) * 500);
      if (d < maxPx + slack && d < bd) {
        bd = d;
        best = sh.id;
      }
    }
    return best;
  }
}
