import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import './shrapnel.css';

const MAX = 6;
const _p = new THREE.Vector3();

/**
 * T2-N12 · Shrapnel cam DOM (T2, 0 draw calls): a pool of 6 brackets on the other flying pieces (screen corners like
 * the director's slate; not hidden in cinematic moments), the CHAIN ×N punch-in, the hop whip streaks, the impact
 * flash and the ride's tag line. Positions are written only when they change (transform), labels only on change.
 */
export class Brackets {
  private root: HTMLDivElement | null = null;
  private readonly els: HTMLDivElement[] = [];
  private readonly labels: HTMLElement[] = [];
  private readonly text: string[] = [];
  private readonly on: boolean[] = [];
  private readonly aim: boolean[] = [];
  /** Screen positions (CSS px) of the shown brackets (tap / centre picking). */
  readonly sx = new Float32Array(MAX);
  readonly sy = new Float32Array(MAX);
  private chainEl: HTMLDivElement | null = null;
  private whipEl: HTMLDivElement | null = null;
  private flashEl: HTMLDivElement | null = null;
  private tagEl: HTMLDivElement | null = null;
  private tagText = '';

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 't2n12 keep';
    root.dataset.feature = 'shrapnelcam';
    for (let i = 0; i < MAX; i++) {
      const el = document.createElement('div');
      el.className = 't2n12-br';
      el.innerHTML = '<i></i><i></i><i></i><i></i><b></b>';
      root.appendChild(el);
      this.els.push(el);
      this.labels.push(el.querySelector('b') as HTMLElement);
      this.text.push('');
      this.on.push(false);
      this.aim.push(false);
    }
    const mk = (cls: string): HTMLDivElement => {
      const d = document.createElement('div');
      d.className = cls;
      root.appendChild(d);
      return d;
    };
    this.whipEl = mk('t2n12-whip');
    this.flashEl = mk('t2n12-flash');
    this.chainEl = mk('t2n12-chain');
    this.tagEl = mk('t2n12-tag');
    host.appendChild(root);
    this.root = root;
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
    this.els.length = 0;
    this.labels.length = 0;
  }

  /** Project a LOCAL point with the live camera: false when behind / off screen. Writes CSS px into out. */
  project(p: THREE.Vector3, out: { x: number; y: number }): boolean {
    const cam = this.ctx.engine.camera;
    _p.copy(p).applyMatrix4(cam.matrixWorldInverse);
    if (_p.z > -0.5) return false;
    _p.applyMatrix4(cam.projectionMatrix);
    if (_p.x < -1 || _p.x > 1 || _p.y < -1 || _p.y > 1) return false;
    const w = window.innerWidth;
    const h = window.innerHeight;
    out.x = (_p.x * 0.5 + 0.5) * w;
    out.y = (0.5 - _p.y * 0.5) * h;
    return true;
  }

  /** Show bracket i at (x, y) CSS px with a label; aim = the one a click / J / pad would hop to. */
  set(i: number, x: number, y: number, label: string, aim: boolean): void {
    const el = this.els[i];
    if (!el) return;
    const moved = !this.on[i] || Math.abs(this.sx[i] - x) > 0.4 || Math.abs(this.sy[i] - y) > 0.4;
    this.sx[i] = x;
    this.sy[i] = y;
    if (moved) el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    if (!this.on[i]) {
      this.on[i] = true;
      el.classList.add('on');
    }
    if (this.aim[i] !== aim) {
      this.aim[i] = aim;
      el.classList.toggle('aim', aim);
    }
    if (this.text[i] !== label) {
      this.text[i] = label;
      this.labels[i].textContent = label;
    }
  }

  hide(i: number): void {
    if (!this.on[i]) return;
    this.on[i] = false;
    this.els[i]?.classList.remove('on');
  }

  hideAll(): void {
    for (let i = 0; i < MAX; i++) this.hide(i);
  }

  shown(i: number): boolean {
    return this.on[i];
  }

  private replay(el: HTMLElement | null): void {
    if (!el) return;
    el.classList.remove('go');
    void el.offsetWidth; // restart the animation
    el.classList.add('go');
  }

  chain(n: number): void {
    if (!this.chainEl) return;
    this.chainEl.textContent = `CHAIN ×${n}`;
    this.replay(this.chainEl);
  }

  whip(): void {
    this.replay(this.whipEl);
  }

  flash(): void {
    this.replay(this.flashEl);
  }

  /** The ride's tag (kind · speed · eta + the hint line); '' hides it. */
  tag(text: string): void {
    const el = this.tagEl;
    if (!el || text === this.tagText) return;
    this.tagText = text;
    if (!text) {
      el.classList.remove('on');
      return;
    }
    const nl = text.indexOf('\n');
    if (nl < 0) el.textContent = text;
    else {
      el.textContent = text.slice(0, nl);
      const s = document.createElement('small');
      s.textContent = text.slice(nl + 1);
      el.appendChild(s);
    }
    el.classList.add('on');
  }
}
