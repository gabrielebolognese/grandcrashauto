import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { G, groups, RAPIER } from '../../core/Physics';
import { BrushCam } from '../god-crowdbrush/BrushCam';
import { SR } from './config';
import type { ElementKind, ElementSpec, Ending } from './Path';
import type { SkyRoads } from './SkyRoads';
import './skyroads.css';

/**
 * T2-N15 · The sky-road painter (Shift+F9, GOD → World → Sky roads → ✏️, `skyroad paint`): the G05 / T2-N01 brush
 * feel. A modal orbit cam over you; drag on the ground to paint the road's line (left mouse / one finger); the mouse
 * wheel (or the slider) raises the brush HEIGHT 0–400 m above the ground, so a stroke can climb; 1 loop · 2 corkscrew
 * · 3 gap · 4 boost insert an element at the brush point; release builds it (Enter too). Right drag orbits, Ctrl+wheel
 * zooms, WASD pans, Backspace undoes the last stroke point run, Esc closes. Pad: left stick pans, right stick orbits,
 * A held paints at the centre, X loop, Y corkscrew, LB / RB height, B builds / closes.
 */

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const MAX_PTS = 400;

export class Painter {
  isOpen = false;
  height = 60;
  ending: Ending = 'kicker';
  private cam: BrushCam;
  private ray: RAPIER_T.Ray | null = null;
  private root: HTMLDivElement | null = null;
  private hEl: HTMLInputElement | null = null;
  private hLabel: HTMLSpanElement | null = null;
  /** ABSOLUTE x, y, z of the stroke + elements at point indices. */
  private pts: number[] = [];
  private els: { kind: ElementKind; i: number }[] = [];
  private drawing = false;
  private pointer = -1;
  private orbiting = false;
  private lx = 0;
  private ly = 0;
  private line: THREE.Line | null = null;
  private linePos: Float32Array | null = null;
  private readonly keys = new Set<string>();
  private padPrev: boolean[] = [];
  private offs: (() => void)[] = [];

  constructor(private readonly sys: SkyRoads) {
    this.cam = new BrushCam(sys.ctx, 'skyroads');
  }

  private offShift: (() => void) | null = null;

  init(): void {
    this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    // the orbit cam's focus is LOCAL
    this.offShift = this.sys.ctx.events.on('originShift', (e) => {
      if (this.isOpen) this.cam.shift(e.delta.x, e.delta.z);
    });
  }

  open(): string {
    const ctx = this.sys.ctx;
    if (this.isOpen) return 'painter already open';
    if (ctx.game.state !== 'driving') return 'error: the painter works in the game';
    const f = ctx.control.active.focus ?? ctx.engine.camera.position;
    this.isOpen = true;
    this.pts.length = 0;
    this.els.length = 0;
    this.cam.start(f.x, f.z, 260);
    this.cam.pitch = Math.max(this.cam.pitch, 0.9);
    ctx.game.blockInput('skyroads.paint', true);
    document.getElementById('ui-root')?.classList.add('skr-painting');
    this.panel(true);
    this.listen(true);
    this.showLine(true);
    ctx.features.god?.usePower?.('skyroads');
    return '✏️ paint a road: drag on the ground · wheel = height · 1 loop 2 corkscrew 3 gap 4 boost · release to build';
  }

  close(): string {
    if (!this.isOpen) return 'painter closed';
    const ctx = this.sys.ctx;
    this.isOpen = false;
    this.drawing = false;
    this.cam.stop();
    ctx.game.blockInput('skyroads.paint', false);
    document.getElementById('ui-root')?.classList.remove('skr-painting');
    this.panel(false);
    this.listen(false);
    this.showLine(false);
    this.keys.clear();
    return 'painter closed';
  }

  /** Build what was painted, then close. */
  build(): string {
    const pts = this.pts;
    const n = pts.length / 3;
    if (n < 2) return this.close() && 'error: paint a longer line';
    // total length + element fractions
    const cum = [0];
    for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.sqrt((pts[i * 3] - pts[i * 3 - 3]) ** 2 + (pts[i * 3 + 2] - pts[i * 3 - 1]) ** 2));
    const L = cum[n - 1] || 1;
    if (L < 40) {
      this.close();
      return 'error: paint a longer line (40 m+)';
    }
    const elements: ElementSpec[] = this.els.map((e) => ({ kind: e.kind, at: cum[Math.min(n - 1, e.i)] / L, len: e.kind === 'gap' ? 120 : undefined }));
    // the road starts on the ground at the first point
    const ctrl = pts.slice();
    const r = this.sys.build(ctrl, { elements, ending: this.ending, name: 'painted' });
    this.close();
    return r;
  }

  // ───────────────────────────── input ─────────────────────────────
  private listen(on: boolean): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (!on) return;
    const canvas = this.sys.ctx.engine.renderer.domElement;
    const add = <K extends keyof WindowEventMap>(t: EventTarget, type: K, fn: (e: WindowEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      t.addEventListener(type, fn as EventListener, opts);
      this.offs.push(() => t.removeEventListener(type, fn as EventListener, opts));
    };
    add(canvas, 'pointerdown', (e) => this.down(e));
    add(window, 'pointermove', (e) => this.move(e));
    add(window, 'pointerup', (e) => this.up(e));
    add(canvas, 'contextmenu', (e) => e.preventDefault());
    add(window, 'wheel', (e) => this.wheel(e), { capture: true, passive: false });
    add(window, 'keydown', (e) => this.keyDown(e), { capture: true });
    add(window, 'keyup', (e) => this.keys.delete(e.code), { capture: true });
  }

  private down(e: PointerEvent): void {
    if (e.button === 2) {
      this.orbiting = true;
      this.lx = e.clientX;
      this.ly = e.clientY;
      return;
    }
    if (e.button !== 0 || this.drawing) return;
    this.drawing = true;
    this.pointer = e.pointerId;
    this.add(e.clientX, e.clientY);
  }

  private move(e: PointerEvent): void {
    if (this.orbiting) {
      this.cam.orbit(-(e.clientX - this.lx) * 0.005, (e.clientY - this.ly) * 0.004);
      this.lx = e.clientX;
      this.ly = e.clientY;
      return;
    }
    if (this.drawing && e.pointerId === this.pointer) this.add(e.clientX, e.clientY);
  }

  private up(e: PointerEvent): void {
    if (e.button === 2) {
      this.orbiting = false;
      return;
    }
    if (!this.drawing || e.pointerId !== this.pointer) return;
    this.drawing = false;
    // mouse: release builds; touch: keep painting / add elements, then 🛣 Build
    if (e.pointerType !== 'touch') this.sys.toast(this.build());
  }

  private wheel(e: WheelEvent): void {
    const t = e.target as HTMLElement | null;
    if (t && this.root?.contains(t)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.ctrlKey) this.cam.zoom(e.deltaY > 0 ? 1.12 : 1 / 1.12);
    else this.setHeight(this.height + (e.deltaY > 0 ? -10 : 10));
  }

  private keyDown(e: KeyboardEvent): void {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'text')) return;
    const c = e.code;
    let used = true;
    if (c === 'Escape') this.sys.toast(this.close());
    else if (c === 'Enter' || c === 'NumpadEnter') this.sys.toast(this.build());
    else if (c === 'Digit1') this.element('loop');
    else if (c === 'Digit2') this.element('corkscrew');
    else if (c === 'Digit3') this.element('gap');
    else if (c === 'Digit4') this.element('boost');
    else if (c === 'Backspace') this.undo();
    else if (c === 'KeyW' || c === 'KeyA' || c === 'KeyS' || c === 'KeyD' || c === 'KeyQ' || c === 'KeyE') this.keys.add(c);
    else if (c === 'F9') this.sys.toast(this.close());
    else used = false;
    if (used) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  private setHeight(h: number): void {
    this.height = Math.max(0, Math.min(400, Math.round(h)));
    if (this.hEl) this.hEl.value = String(this.height);
    if (this.hLabel) this.hLabel.textContent = `${this.height} m`;
  }

  private element(kind: ElementKind): void {
    const n = this.pts.length / 3;
    if (!n) {
      this.sys.toast('paint first, then drop elements on the line');
      return;
    }
    this.els.push({ kind, i: n - 1 });
    this.sys.toast(`${kind === 'loop' ? '➰' : kind === 'corkscrew' ? '🌀' : kind === 'gap' ? '🕳' : '⚡'} ${kind} here`);
  }

  private undo(): void {
    const n = this.pts.length / 3;
    const cut = Math.max(0, n - 10);
    this.pts.length = cut * 3;
    this.els = this.els.filter((e) => e.i < cut);
    this.updateLine();
  }

  /** Screen point → ground point (+ brush height) appended when ≥ 6 m from the last. */
  private add(cx: number, cy: number): void {
    if (this.pts.length / 3 >= MAX_PTS) return;
    const r = this.sys.ctx.engine.renderer.domElement.getBoundingClientRect();
    if (!this.pick((cx - r.left) / r.width, (cy - r.top) / r.height)) return;
    this.addPoint(_p);
  }

  private addPoint(at: THREE.Vector3): void {
    const o = this.sys.ctx.origin.offset;
    const n = this.pts.length / 3;
    const ax = at.x + o.x, az = at.z + o.z;
    if (n) {
      const dx = ax - this.pts[n * 3 - 3], dz = az - this.pts[n * 3 - 1];
      if (dx * dx + dz * dz < 36) return;
    }
    // the first point sits on the ground (drive on), the rest at the brush height
    const y = at.y + (n === 0 ? 0.06 : Math.max(0.06, this.height));
    this.pts.push(ax, y, az);
    this.updateLine();
  }

  private pick(u: number, v: number): boolean {
    const ctx = this.sys.ctx;
    const cam = ctx.engine.camera;
    cam.updateMatrixWorld();
    _o.setFromMatrixPosition(cam.matrixWorld);
    _d.set(u * 2 - 1, -(v * 2 - 1), 0.5).unproject(cam).sub(_o).normalize();
    const ray = this.ray;
    let t = -1;
    if (ray) {
      ray.origin.x = _o.x;
      ray.origin.y = _o.y;
      ray.origin.z = _o.z;
      ray.dir.x = _d.x;
      ray.dir.y = _d.y;
      ray.dir.z = _d.z;
      try {
        const hit = ctx.physics.world.castRay(ray, 1500, true, undefined, groups(G.ALL, G.WORLD));
        if (hit) t = hit.timeOfImpact;
      } catch {
        t = -1;
      }
    }
    if (t < 0) {
      const w = ctx.world;
      for (let dd = 4; dd <= 3000; dd += 6) {
        _p.copy(_o).addScaledVector(_d, dd);
        if (_p.y <= w.groundHeightAt(_p.x, _p.z)) {
          t = dd;
          break;
        }
      }
    }
    if (t < 0) return false;
    _p.copy(_o).addScaledVector(_d, t);
    return true;
  }

  /** Real-time: keys pan, pad drives the brush, the line follows the origin. */
  uiUpdate(rdt: number): void {
    if (!this.isOpen) return;
    const ctx = this.sys.ctx;
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') {
      this.close();
      return;
    }
    const k = this.keys;
    const sp = this.cam.dist * 1.1 * rdt;
    if (k.size) {
      this.cam.pan(((k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0)) * sp, ((k.has('KeyW') ? 1 : 0) - (k.has('KeyS') ? 1 : 0)) * sp);
      if (k.has('KeyQ')) this.cam.orbit(rdt * 1.4, 0);
      if (k.has('KeyE')) this.cam.orbit(-rdt * 1.4, 0);
    }
    // pad
    const gp = navigator.getGamepads?.()?.find((g) => g && g.connected) ?? null;
    if (gp) {
      const b = (i: number) => !!gp.buttons[i]?.pressed;
      const edge = (i: number) => b(i) && !this.padPrev[i];
      const lx = Math.abs(gp.axes[0] ?? 0) > 0.15 ? gp.axes[0] : 0, ly = Math.abs(gp.axes[1] ?? 0) > 0.15 ? gp.axes[1] : 0;
      const rx = Math.abs(gp.axes[2] ?? 0) > 0.15 ? gp.axes[2] : 0, ry = Math.abs(gp.axes[3] ?? 0) > 0.15 ? gp.axes[3] : 0;
      if (lx || ly) this.cam.pan(lx * sp, -ly * sp);
      if (rx || ry) this.cam.orbit(-rx * rdt * 2, ry * rdt * 1.4);
      if (b(0) && this.pick(0.5, 0.5)) this.addPoint(_p);
      if (edge(2)) this.element('loop');
      if (edge(3)) this.element('corkscrew');
      if (edge(4)) this.setHeight(this.height - 20);
      if (edge(5)) this.setHeight(this.height + 20);
      if (edge(1)) this.sys.toast(this.pts.length >= 6 ? this.build() : this.close());
      for (let i = 0; i < 8; i++) this.padPrev[i] = b(i);
    }
    // line pose (ABSOLUTE data, LOCAL draw)
    if (this.line) {
      const o = ctx.origin.offset;
      if (this.pts.length) this.line.position.set(this.pts[0] - o.x, 0, this.pts[2] - o.z);
    }
  }

  // ───────────────────────────── visuals ─────────────────────────────
  private showLine(on: boolean): void {
    const ctx = this.sys.ctx;
    if (on && !this.line) {
      const g = new THREE.BufferGeometry();
      this.linePos = new Float32Array(MAX_PTS * 3);
      g.setAttribute('position', new THREE.BufferAttribute(this.linePos, 3).setUsage(THREE.DynamicDrawUsage));
      g.setDrawRange(0, 0);
      const mat = sharedMaterial('skyroads.paintLine', () => new THREE.LineBasicMaterial({ color: 0x8ff0ff, transparent: true, opacity: 0.9, depthTest: false, toneMapped: false }));
      const m = new THREE.Line(g, mat);
      m.frustumCulled = false;
      m.renderOrder = 10;
      m.name = 'skyroads.paintLine';
      m.userData.owner = 'skyroads';
      m.userData.noOriginShift = true;
      this.line = m;
    }
    if (!this.line) return;
    if (on) ctx.engine.scene.add(this.line);
    else this.line.removeFromParent();
  }

  private updateLine(): void {
    const l = this.line, pos = this.linePos;
    if (!l || !pos) return;
    const n = this.pts.length / 3;
    const x0 = this.pts[0] ?? 0, z0 = this.pts[2] ?? 0;
    for (let i = 0; i < n; i++) {
      pos[i * 3] = this.pts[i * 3] - x0;
      pos[i * 3 + 1] = this.pts[i * 3 + 1];
      pos[i * 3 + 2] = this.pts[i * 3 + 2] - z0;
    }
    l.geometry.setDrawRange(0, n);
    (l.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  private panel(on: boolean): void {
    if (!on) {
      this.root?.remove();
      this.root = null;
      return;
    }
    const root = document.createElement('div');
    root.className = 'skr-panel keep';
    root.innerHTML = `
      <div class="skr-row"><b>✏️ Sky road</b><span class="skr-hint">drag on the ground · release builds</span></div>
      <div class="skr-row"><label>Height</label><input class="skr-h" type="range" min="0" max="400" step="5"><span class="skr-hv"></span></div>
      <div class="skr-row skr-chips">
        <button data-e="loop">➰ Loop</button><button data-e="corkscrew">🌀 Corkscrew</button><button data-e="gap">🕳 Gap</button><button data-e="boost">⚡ Boost</button>
      </div>
      <div class="skr-row skr-chips">
        <button data-end="kicker">🛫 Kicker</button><button data-end="wall">🧱 Crate wall</button>
        <button data-a="undo">↩ Undo</button><button data-a="build" class="skr-go">🛣 Build</button><button data-a="close">✕</button>
      </div>`;
    const h = root.querySelector('.skr-h') as HTMLInputElement;
    this.hEl = h;
    this.hLabel = root.querySelector('.skr-hv') as HTMLSpanElement;
    h.addEventListener('input', () => this.setHeight(Number(h.value)));
    root.addEventListener('pointerdown', (e) => e.stopPropagation());
    root.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      const el = b.getAttribute('data-e');
      const end = b.getAttribute('data-end');
      const a = b.getAttribute('data-a');
      if (el) this.element(el as ElementKind);
      else if (end) {
        this.ending = end as Ending;
        this.mark(root);
        this.sys.toast(`ending: ${end}`);
      } else if (a === 'undo') this.undo();
      else if (a === 'build') this.sys.toast(this.build());
      else if (a === 'close') this.sys.toast(this.close());
    });
    (document.getElementById('ui-root') ?? document.body).appendChild(root);
    this.root = root;
    this.setHeight(this.height);
    this.mark(root);
    void SR;
  }

  private mark(root: HTMLElement): void {
    root.querySelectorAll('[data-end]').forEach((b) => b.classList.toggle('on', b.getAttribute('data-end') === this.ending));
  }

  dispose(): void {
    if (this.isOpen) this.close();
    this.offShift?.();
    this.offShift = null;
    this.line?.geometry.dispose();
    this.line = null;
  }
}
