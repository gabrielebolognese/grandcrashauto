import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { JCFG } from './config';
import { len2 } from '../../core/math';

/** What the gunsight draws this frame (filled by JetWeapons; LOCAL world points). */
export interface SightData {
  /** The gun cross: the nose ray 1 km ahead. */
  bore: THREE.Vector3;
  /** A tracked air target (null = none). */
  target: boolean;
  tPos: THREE.Vector3;
  tRadius: number;
  /** The lead point (where the cannon must point), range (m), in gun range, pip within pipDeg of the cross. */
  pip: THREE.Vector3;
  range: number;
  inRange: boolean;
  aligned: boolean;
  /** Gun heat 0..1 (overheat = 1). */
  heat: number;
  /** The selected weapon is a cannon (pip + range bar) / a lock weapon (the seeker circle). */
  gun: boolean;
  seeker: boolean;
  /** Seeker field (rad) and the lock state: 'none' | 'seek' | 'lock'. */
  seekerCone: number;
  lockState: 'none' | 'seek' | 'lock';
  lockPos: THREE.Vector3 | null;
  /** CCIP: predicted bomb impact (null = none) + the fall line points. */
  ccip: THREE.Vector3 | null;
  ccipLine: THREE.Vector3[];
  ccipN: number;
  /** Flares ready 0..1 (cooldown). */
  flares: number;
}

const _v = new THREE.Vector3();
const _p = { x: 0, y: 0 };
const _q = { x: 0, y: 0 };
const DASH = [5, 5];
const SOLID: number[] = [];
const GREEN = '#9dffc0';
const AMBER = '#ffd166';
const RED = '#ff5a4a';

/**
 * P03 gunsight: ONE 2D canvas over the game (pointer-events none, no backdrop-filter), redrawn every frame only
 * while you fly a jet with a weapon: the gun cross on the nose ray, the LCOS lead pip with its range bar, the target
 * box (red → green inside 1,200 m with the pip on the cross), the lead line, an edge arrow for off-screen targets,
 * a heat arc around the cross, the heat-seeker's 2.5° lock circle, the CCIP bomb-fall line and impact cross.
 */
export class Gunsight {
  readonly cv: HTMLCanvasElement;
  private g: CanvasRenderingContext2D | null;
  private on = false;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private root: HTMLElement | null;
  private t = 0;

  constructor(private ctx: GameContext) {
    const cv = (this.cv = document.createElement('canvas'));
    cv.className = 'gsight fade-cine'; // U03: hidden under the letterbox
    cv.style.display = 'none';
    this.g = cv.getContext('2d');
    this.root = document.getElementById('ui-root');
    // first child of the HUD root: under every button and panel
    (this.root ?? document.body).prepend(cv);
  }

  hide(): void {
    if (!this.on) return;
    this.on = false;
    this.cv.style.display = 'none';
    this.root?.classList.remove('gsight-on');
  }

  private show(): void {
    if (this.on) return;
    this.on = true;
    this.cv.style.display = 'block';
    this.root?.classList.add('gsight-on');
  }

  private resize(): void {
    const cv = this.cv;
    const w = window.innerWidth, h = window.innerHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === this.W && h === this.H && dpr === this.dpr) return;
    this.W = w;
    this.H = h;
    this.dpr = dpr;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }

  /** Screen position of a LOCAL point (false when behind the camera). */
  private proj(p: THREE.Vector3, out: { x: number; y: number }): boolean {
    const cam = this.ctx.engine.camera;
    _v.copy(p).applyMatrix4(cam.matrixWorldInverse);
    if (_v.z > -0.5) return false;
    _v.applyMatrix4(cam.projectionMatrix);
    out.x = (_v.x * 0.5 + 0.5) * this.W;
    out.y = (-_v.y * 0.5 + 0.5) * this.H;
    return true;
  }

  /** Two-pass stroke (dark halo, then the colour) of the current path: readable over sky and ground. */
  private stroke(col: string, w: number): void {
    const G = this.g!;
    G.strokeStyle = 'rgba(0, 0, 0, 0.5)';
    G.lineWidth = w + 2.4;
    G.stroke();
    G.strokeStyle = col;
    G.lineWidth = w;
    G.stroke();
  }

  private text(s: string, x: number, y: number, col: string, align: CanvasTextAlign = 'center'): void {
    const G = this.g!;
    G.textAlign = align;
    G.lineWidth = 3;
    G.strokeStyle = 'rgba(0, 0, 0, 0.6)';
    G.strokeText(s, x, y);
    G.fillStyle = col;
    G.fillText(s, x, y);
  }

  draw(d: SightData, realDt: number): void {
    const G = this.g;
    if (!G) return;
    this.show();
    this.resize();
    this.t += realDt;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    const W = this.W, H = this.H;
    G.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    G.clearRect(0, 0, W, H);
    G.lineCap = 'round';
    G.lineJoin = 'round';
    G.font = '600 12px ui-monospace, Menlo, Consolas, monospace';
    G.textBaseline = 'middle';
    const f = H / (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)));

    // gun cross (+ heat arc)
    const boreOn = this.proj(d.bore, _p);
    const bx = _p.x, by = _p.y;
    if (boreOn) {
      G.beginPath();
      G.moveTo(bx - 15, by);
      G.lineTo(bx - 5, by);
      G.moveTo(bx + 5, by);
      G.lineTo(bx + 15, by);
      G.moveTo(bx, by - 15);
      G.lineTo(bx, by - 5);
      G.moveTo(bx, by + 5);
      G.lineTo(bx, by + 9);
      G.moveTo(bx + 1.4, by);
      G.arc(bx, by, 1.4, 0, Math.PI * 2);
      this.stroke(GREEN, 1.6);
      if (d.heat > 0.04) {
        G.beginPath();
        G.arc(bx, by, 21, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, d.heat));
        this.stroke(d.heat > 0.85 ? RED : d.heat > 0.6 ? AMBER : GREEN, 2);
      }
      // the heat-seeker's field: a 2.5° circle on the cross, the seeker diamond on what it hears
      if (d.seeker) {
        const r = Math.max(18, Math.tan(d.seekerCone) * f);
        G.beginPath();
        G.arc(bx, by, r, 0, Math.PI * 2);
        this.stroke(d.lockState === 'lock' ? GREEN : d.lockState === 'seek' ? AMBER : GREEN, d.lockState === 'lock' ? 2.2 : 1.2);
      }
    }
    if (d.seeker && d.lockPos && this.proj(d.lockPos, _q)) {
      const s = d.lockState === 'lock' ? 12 : 9 + 3 * Math.sin(this.t * 18);
      G.beginPath();
      G.moveTo(_q.x, _q.y - s);
      G.lineTo(_q.x + s, _q.y);
      G.lineTo(_q.x, _q.y + s);
      G.lineTo(_q.x - s, _q.y);
      G.closePath();
      this.stroke(d.lockState === 'lock' ? GREEN : AMBER, d.lockState === 'lock' ? 2.4 : 1.6);
      if (d.lockState === 'lock') this.text('LOCK', _q.x, _q.y - s - 10, GREEN);
    }

    // target box, lead pip, range bar, lead line (air targets)
    if (d.target) {
      const col = d.inRange && d.aligned ? GREEN : d.inRange ? AMBER : RED;
      if (this.proj(d.tPos, _q)) {
        const tx = _q.x, ty = _q.y;
        const s = Math.max(26, Math.min(170, (2 * d.tRadius * f) / Math.max(1, d.range)));
        G.beginPath();
        G.rect(tx - s / 2, ty - s / 2, s, s);
        this.stroke(col, 1.8);
        this.text(d.range < 1000 ? `${Math.round(d.range)} m` : `${(d.range / 1000).toFixed(1)} km`, tx, ty + s / 2 + 11, col);
        if (d.gun && d.inRange && d.aligned && Math.sin(this.t * 22) > -0.4) this.text('IN RANGE', tx, ty - s / 2 - 11, GREEN);
        if (d.gun && this.proj(d.pip, _p)) {
          // lead line, pip, range bar (a full circle = rangeBar m) with the gun-range tick
          G.setLineDash(DASH);
          G.beginPath();
          G.moveTo(tx, ty);
          G.lineTo(_p.x, _p.y);
          this.stroke(col, 1);
          G.setLineDash(SOLID);
          G.beginPath();
          G.arc(_p.x, _p.y, 9, 0, Math.PI * 2);
          G.moveTo(_p.x + 1.6, _p.y);
          G.arc(_p.x, _p.y, 1.6, 0, Math.PI * 2);
          this.stroke(col, 1.8);
          const bar = Math.min(1, d.range / Math.max(100, JCFG.rangeBar));
          G.beginPath();
          G.arc(_p.x, _p.y, 15, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * bar);
          this.stroke(col, 2.6);
          const tk = -Math.PI / 2 + Math.PI * 2 * Math.min(1, JCFG.gunRange / Math.max(100, JCFG.rangeBar));
          G.beginPath();
          G.moveTo(_p.x + Math.cos(tk) * 12, _p.y + Math.sin(tk) * 12);
          G.lineTo(_p.x + Math.cos(tk) * 19, _p.y + Math.sin(tk) * 19);
          this.stroke(col, 1.4);
        }
      } else {
        // off screen: an arrow on the edge toward it
        _v.copy(d.tPos).applyMatrix4(cam.matrixWorldInverse);
        let ax = _v.x, ay = -_v.y;
        if (_v.z > 0) {
          ax = -ax;
          ay = -ay;
        }
        const l = len2(ax, ay) || 1;
        ax /= l;
        ay /= l;
        const k = Math.min((W * 0.5 - 40) / Math.max(1e-3, Math.abs(ax)), (H * 0.5 - 40) / Math.max(1e-3, Math.abs(ay)));
        const ex = W * 0.5 + ax * k, ey = H * 0.5 + ay * k;
        G.beginPath();
        G.moveTo(ex + ax * 12, ey + ay * 12);
        G.lineTo(ex - ay * 8 - ax * 6, ey + ax * 8 - ay * 6);
        G.lineTo(ex + ay * 8 - ax * 6, ey - ax * 8 - ay * 6);
        G.closePath();
        this.stroke(col, 2);
        this.text(d.range < 1000 ? `${Math.round(d.range)} m` : `${(d.range / 1000).toFixed(1)} km`, ex - ax * 26, ey - ay * 26, col);
      }
    }

    // CCIP: the bomb-fall line from the cross to the predicted impact, a cross on it
    if (d.ccip && d.ccipN > 1) {
      G.beginPath();
      let started = false;
      for (let i = 0; i < d.ccipN; i++) {
        if (!this.proj(d.ccipLine[i], _p)) {
          started = false;
          continue;
        }
        if (!started) G.moveTo(_p.x, _p.y);
        else G.lineTo(_p.x, _p.y);
        started = true;
      }
      this.stroke(GREEN, 1.4);
      if (this.proj(d.ccip, _p)) {
        G.beginPath();
        G.arc(_p.x, _p.y, 10, 0, Math.PI * 2);
        G.moveTo(_p.x - 18, _p.y);
        G.lineTo(_p.x - 10, _p.y);
        G.moveTo(_p.x + 10, _p.y);
        G.lineTo(_p.x + 18, _p.y);
        G.moveTo(_p.x, _p.y + 10);
        G.lineTo(_p.x, _p.y + 16);
        this.stroke(GREEN, 2);
      }
    }
  }

  dispose(): void {
    this.cv.remove();
    this.root?.classList.remove('gsight-on');
  }
}
