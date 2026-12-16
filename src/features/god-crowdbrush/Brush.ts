import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { G, groups, RAPIER } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { BrushCam } from './BrushCam';
import { CB } from './config';
import type { CrowdBrush } from './CrowdBrush';
import { normalizeWord, wordCells } from './font';
import { BrushPanel } from './Panel';
import { PLACE_CAP, Placements, placeStroke, strokeCap } from './Shapes';
import { BEHAVIOURS, LOOKS, SHAPES, type Behaviour, type LookMode, type Shape, type StrokeDef } from './types';

/**
 * G05 · The brush (modal tool): Tab → Spawn → Crowd brush, `crowd brush`, or a god card. While open: gameplay input
 * is blocked ('crowdbrush'), the HUD steps aside, the camera is BrushCam (orbit over the paint focus) and one
 * instanced draw shows the cursor ring + the preview dots of the stroke in progress. Time keeps running (your painted
 * people dance while you paint) unless you are flying or speeding: then it holds at 5 %.
 *
 * PC: left drag paint · 1 line 2 block 3 circle 4 spray 5 text · wheel size · Ctrl+wheel / + − count · B behaviour ·
 *     L look · Ctrl+Z / Ctrl+Y undo / redo · right drag orbit · middle / Shift+right drag pan · Shift+wheel zoom ·
 *     WASD pan · Q/E turn · P poke dominoes · T type a word · Esc / Enter done.
 * Pad: right stick cursor · left stick pan · RB (FIRE) or A hold paint · LB (ALT) next shape (held + left stick =
 *     orbit / zoom) · D-pad ↓ behaviour · ↑ look · ←/→ size · LT (DOWN) undo · RT redo · Y count · X poke · B / View done.
 * Phone: one finger paints, two fingers pan / pinch-zoom / twist; the bottom sheet has the rest.
 */

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const FLAT = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
const COUNT_STEPS = [10, 25, 50, 100, 150, 200, 300, 400, 500];
const FACES = ['auto', 'you', 'along', 'random', 'in', 'out'];

const BEH_COLOR: Record<Behaviour, number> = {
  stand: 0xfff4e0,
  cheer: 0xffe39a,
  dance: 0xf4a6c0,
  film: 0x8fd0ec,
  march: 0xff7a6b,
  panic: 0xffb38a,
  domino: 0x9ee0c8,
};

interface PadPrev {
  b: boolean[];
}

export class Brush {
  isOpen = false;
  private readonly cam: BrushCam;
  private panel: BrushPanel | null = null;
  private mesh: THREE.InstancedMesh | null = null;
  private kind: THREE.InstancedBufferAttribute | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private ray: RAPIER_T.Ray | null = null;
  private readonly pl = new Placements();
  // cursor (LOCAL)
  private readonly cursor = new THREE.Vector3();
  private cursorOk = false;
  private cursorBad = false;
  private cursorRef: number | null = null;
  private mx = -1;
  private my = -1;
  private padMode = false;
  private padX = 0;
  private padY = 0;
  // stroke in progress (ABSOLUTE)
  private dragging = false;
  private dragPointer = -1;
  private dragSeed = 1;
  private dragYaw = 0;
  private dragRef: number | null = null;
  private sx = 0;
  private sz = 0;
  private cx = 0;
  private cz = 0;
  private path: number[] = [];
  private spray: number[] = [];
  private sprayAcc = 0;
  private sprayN = 0;
  private previewN = 0;
  private previewDirty = true;
  private readonly def: StrokeDef = {
    id: 0, shape: 'line', beh: 'stand', look: 'random', seed: 1, n: 1, pts: [], w: 1, d: 1, rot: 0, face: 0, word: '', fx: 0, fz: 0,
  };
  // camera gestures
  private orbiting = false;
  private panning = false;
  private lastX = 0;
  private lastY = 0;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private touchWait = -1;
  private downX = 0;
  private downY = 0;
  private pinch = { d: 0, a: 0, x: 0, y: 0 };
  private readonly keys = new Set<string>();
  private pad: PadPrev = { b: [] };
  private lbDown = -1;
  private holding = false;
  private time = 0;
  private openedAt = 0;
  private rect = { left: 0, top: 0, width: 1, height: 1 };
  private offs: (() => void)[] = [];
  private hintText = '';

  constructor(private readonly ctx: GameContext, private readonly cb: CrowdBrush) {
    this.cam = new BrushCam(ctx);
  }

  init(): void {
    const geo = new THREE.PlaneGeometry(1, 1);
    this.kind = new THREE.InstancedBufferAttribute(new Float32Array(PLACE_CAP + 1), 1);
    this.kind.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iKind', this.kind);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uDot: { value: new THREE.Color(0xfff4e0) }, uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute float iKind;
        varying vec2 vUv;
        varying float vK;
        void main() {
          vUv = uv;
          vK = iKind;
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uDot;
        uniform float uTime;
        varying vec2 vUv;
        varying float vK;
        void main() {
          vec2 d = vUv * 2.0 - 1.0;
          float r = length(d);
          if (vK < 0.5 || vK > 2.5) {
            float a = 1.0 - smoothstep(0.62, 1.0, r);
            if (a < 0.02) discard;
            float ghost = vK > 2.5 ? 0.5 : 0.95;
            gl_FragColor = vec4(mix(uDot, vec3(1.0), 0.35 * (1.0 - r)), a * ghost);
          } else {
            float a = smoothstep(0.8, 0.88, r) * (1.0 - smoothstep(0.95, 1.0, r));
            float ang = atan(d.y, d.x);
            a *= 0.5 + 0.5 * step(0.0, sin(ang * 10.0 + uTime * 2.5));
            a += (1.0 - smoothstep(0.0, 0.12, r)) * 0.9;
            if (a < 0.02) discard;
            vec3 c = vK > 1.5 ? vec3(1.0, 0.3, 0.22) : vec3(0.45, 0.95, 1.0);
            gl_FragColor = vec4(c, a);
          }
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, PLACE_CAP + 1);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.count = 0;
    mesh.visible = false;
    mesh.renderOrder = 5;
    mesh.name = 'crowdbrush-cursor';
    mesh.userData.noOriginShift = true; // LOCAL matrices rewritten every frame while open
    mesh.userData.owner = 'crowdbrush';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    try {
      warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: geo }]);
    } catch {
      /* best effort */
    }
    this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  }

  // ───────────────────────────── open / close ─────────────────────────────
  open(o: { shape?: Shape; beh?: Behaviour; look?: LookMode; count?: number; ax?: number; az?: number; dist?: number } = {}): string {
    const ctx = this.ctx;
    const st = ctx.game.state;
    if (st !== 'driving') return `error: the brush works in the game (state ${st})`;
    if (o.shape) this.cb.setting('shape', o.shape);
    if (o.beh) this.cb.setting('beh', o.beh);
    if (o.look) this.cb.setting('look', o.look);
    if (o.count) this.cb.setting('count', clampCount(o.count));
    if (this.isOpen) {
      if (o.ax !== undefined && o.az !== undefined) this.focusAt(o.ax - ctx.origin.offset.x, o.az - ctx.origin.offset.z, o.dist);
      this.previewDirty = true;
      return 'brush: settings changed';
    }
    this.isOpen = true;
    this.openedAt = performance.now();
    if (!this.panel) this.panel = new BrushPanel(this.handlers(), this.phone, Math.round(CB.strokeMin), strokeCap());
    this.panel.show(true);
    ctx.game.blockInput('crowdbrush', true);
    document.getElementById('ui-root')?.classList.add('g05-brush');
    // focus: the given place, else the ground under the screen centre, else ahead of the camera
    let fx: number;
    let fz: number;
    if (o.ax !== undefined && o.az !== undefined) {
      fx = o.ax - ctx.origin.offset.x;
      fz = o.az - ctx.origin.offset.z;
    } else if (this.pick(0.5, 0.5, true)) {
      fx = this.cursor.x;
      fz = this.cursor.z;
    } else {
      ctx.engine.camera.getWorldDirection(_d);
      const p = ctx.engine.camera.position;
      fx = p.x + _d.x * 40;
      fz = p.z + _d.z * 40;
    }
    const camP = ctx.engine.camera.position;
    const dist = o.dist ?? Math.max(35, Math.min(160, Math.sqrt((camP.x - fx) ** 2 + (camP.z - fz) ** 2) * 1.1 + 20));
    this.cam.start(fx, fz, dist);
    this.listen(true);
    this.mx = -1;
    this.my = -1;
    this.padMode = false;
    this.padX = 0;
    this.padY = 0;
    this.previewDirty = true;
    this.cb.sound.swish(true);
    if (this.mesh) this.mesh.visible = true;
    return `brush open: ${this.cb.settings.shape}, ${this.cb.settings.count} people, ${this.cb.settings.beh}`;
  }

  close(): string {
    if (!this.isOpen) return 'brush: already closed';
    this.cancelStroke();
    this.isOpen = false;
    this.panel?.show(false);
    this.ctx.game.blockInput('crowdbrush', false);
    document.getElementById('ui-root')?.classList.remove('g05-brush');
    this.cam.stop();
    this.listen(false);
    this.keys.clear();
    this.touches.clear();
    this.orbiting = this.panning = false;
    if (this.holding) {
      this.ctx.game.holdTimeScale('crowdbrush.brush', null);
      this.holding = false;
    }
    if (this.mesh) {
      this.mesh.visible = false;
      this.mesh.count = 0;
    }
    this.cb.sound.swish(false);
    return `brush closed (${this.cb.crowd.painted()} painted)`;
  }

  private focusAt(x: number, z: number, dist?: number): void {
    this.cam.focus.x = x;
    this.cam.focus.z = z;
    if (dist) this.cam.dist = dist;
  }

  get phone(): boolean {
    return this.ctx.quality.isMobile || matchMedia?.('(pointer: coarse)').matches === true;
  }

  private handlers() {
    return {
      shape: (s: Shape) => this.setShape(s),
      beh: (b: Behaviour) => this.setBeh(b),
      look: (l: LookMode) => this.setLook(l),
      count: (n: number) => {
        this.cb.setting('count', clampCount(n));
        this.previewDirty = true;
      },
      word: (w: string) => {
        this.cb.setting('word', w.slice(0, 14));
        this.previewDirty = true;
      },
      undo: () => this.toast(this.cb.undo()),
      redo: () => this.toast(this.cb.redo()),
      poke: () => this.toast(this.cb.poke()),
      clear: () => this.toast(this.cb.clear()),
      done: () => this.close(),
    };
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, ''), ms: 1600 });
  }

  setShape(s: Shape): void {
    this.cancelStroke();
    this.cb.setting('shape', s);
    this.previewDirty = true;
    if (s === 'text' && !this.phone) setTimeout(() => this.panel?.focusWord(), 0);
  }

  setBeh(b: Behaviour): void {
    this.cb.setting('beh', b);
    this.previewDirty = true;
  }

  setLook(l: LookMode): void {
    this.cb.setting('look', l);
  }

  private cycleBeh(dir: number): void {
    const k = BEHAVIOURS.findIndex((b) => b.id === this.cb.settings.beh);
    const n = BEHAVIOURS.length;
    this.setBeh(BEHAVIOURS[(k + dir + n) % n].id);
    this.toast(`${BEHAVIOURS[(k + dir + n) % n].icon} ${BEHAVIOURS[(k + dir + n) % n].label}`);
  }

  private cycleLook(): void {
    const k = LOOKS.findIndex((b) => b.id === this.cb.settings.look);
    const l = LOOKS[(k + 1) % LOOKS.length];
    this.setLook(l.id);
    this.toast(`${l.icon} Looks: ${l.label}`);
  }

  private cycleFace(): void {
    const f = (this.cb.settings.face + 1) % FACES.length;
    this.cb.setting('face', f);
    this.previewDirty = true;
    this.toast(`🧭 Facing: ${FACES[f]}`);
  }

  private cycleShape(): void {
    const k = SHAPES.findIndex((s) => s.id === this.cb.settings.shape);
    const s = SHAPES[(k + 1) % SHAPES.length];
    this.setShape(s.id);
    this.toast(`${s.icon} ${s.label}`);
  }

  /** Wheel / [ ] / D-pad: the current shape's size (spacing · density · rows · radius · cell). */
  private sizeStep(dir: number): void {
    const s = this.cb.settings;
    switch (s.shape) {
      case 'line':
        this.cb.setting('spacing', clampN(round1(s.spacing + dir * 0.1), CB.line.min, CB.line.max));
        break;
      case 'block':
        this.cb.setting('density', clampN(round1(s.density + dir * 0.1), CB.block.min, CB.block.max));
        break;
      case 'circle':
        this.cb.setting('rows', (s.rows + (dir > 0 ? 1 : 3)) % 4);
        break;
      case 'spray':
        this.cb.setting('sprayR', clampN(Math.round(s.sprayR + dir), CB.spray.min, CB.spray.max));
        break;
      case 'text':
        this.cb.setting('cell', clampN(round1(s.cell + dir * 0.2), CB.text.min, CB.text.max));
        break;
    }
    this.previewDirty = true;
  }

  private countStep(dir: number, big = false): void {
    const c = this.cb.settings.count;
    this.cb.setting('count', clampCount(c + dir * (big ? 50 : 10)));
    this.previewDirty = true;
  }

  private sizeLabel(): string {
    const f = this.cb.settings.face;
    return f ? `${this.shapeSize()} · facing ${FACES[f]}` : this.shapeSize();
  }

  private shapeSize(): string {
    const s = this.cb.settings;
    switch (s.shape) {
      case 'line':
        return `spacing ${s.spacing.toFixed(1)} m`;
      case 'block':
        return `${s.density.toFixed(1)} people / m²`;
      case 'circle':
        return s.rows === 0 ? 'filled disc' : `${s.rows} row${s.rows > 1 ? 's' : ''}`;
      case 'spray':
        return `brush ${s.sprayR} m`;
      case 'text':
        return `cell ${s.cell.toFixed(1)} m`;
    }
  }

  // ───────────────────────────── listeners ─────────────────────────────
  private listen(on: boolean): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (!on) return;
    const el = this.ctx.engine.renderer.domElement;
    const add = <K extends keyof HTMLElementEventMap>(t: K, fn: (e: HTMLElementEventMap[K]) => void, opts: AddEventListenerOptions) => {
      el.addEventListener(t, fn as EventListener, opts);
      this.offs.push(() => el.removeEventListener(t, fn as EventListener, opts));
    };
    add('pointerdown', (e) => this.onDown(e), { capture: true });
    add('pointermove', (e) => this.onMove(e), { capture: true });
    add('pointerup', (e) => this.onUp(e), { capture: true });
    add('pointercancel', (e) => this.onUp(e, true), { capture: true });
    add('wheel', (e) => this.onWheel(e), { capture: true, passive: false });
    add('contextmenu', (e) => e.preventDefault(), { capture: true });
    const kd = (e: KeyboardEvent) => this.onKey(e, true);
    const ku = (e: KeyboardEvent) => this.onKey(e, false);
    window.addEventListener('keydown', kd, true);
    window.addEventListener('keyup', ku, true);
    this.offs.push(() => window.removeEventListener('keydown', kd, true), () => window.removeEventListener('keyup', ku, true));
    this.measure();
    const rs = () => this.measure();
    window.addEventListener('resize', rs);
    this.offs.push(() => window.removeEventListener('resize', rs));
  }

  private measure(): void {
    const r = this.ctx.engine.renderer.domElement.getBoundingClientRect();
    this.rect.left = r.left;
    this.rect.top = r.top;
    this.rect.width = Math.max(1, r.width);
    this.rect.height = Math.max(1, r.height);
  }

  /** Another overlay owns the keys / pointer (god menu, Codex, a text box). */
  private foreign(): boolean {
    const f = this.ctx.features as { god?: { isOpen?: boolean } };
    if (f.god?.isOpen) return true;
    const a = document.activeElement;
    if (a && a !== this.panel?.word && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || (a as HTMLElement).isContentEditable)) return true;
    return false;
  }

  private onDown(e: PointerEvent): void {
    if (!this.isOpen || this.foreign()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.panel?.word.blur();
    const x = e.clientX - this.rect.left;
    const y = e.clientY - this.rect.top;
    this.padMode = false;
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, { x, y });
      try {
        this.ctx.engine.renderer.domElement.setPointerCapture(e.pointerId);
      } catch {
        /* fine */
      }
      if (this.touches.size === 1) {
        this.mx = x;
        this.my = y;
        this.downX = x;
        this.downY = y;
        this.touchWait = performance.now();
        this.dragPointer = e.pointerId;
      } else {
        // a second finger: camera gesture (drop a stroke that just started)
        this.touchWait = -1;
        if (this.dragging) this.cancelStroke();
        this.startPinch();
      }
      return;
    }
    this.mx = x;
    this.my = y;
    try {
      this.ctx.engine.renderer.domElement.setPointerCapture(e.pointerId);
    } catch {
      /* fine */
    }
    this.lastX = x;
    this.lastY = y;
    if (e.button === 0 && !e.shiftKey) {
      this.dragPointer = e.pointerId;
      this.beginStroke();
    } else if (e.button === 2 && !e.shiftKey) this.orbiting = true;
    else if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey)) this.panning = true;
  }

  private onMove(e: PointerEvent): void {
    if (!this.isOpen) return;
    const x = e.clientX - this.rect.left;
    const y = e.clientY - this.rect.top;
    if (e.pointerType === 'touch') {
      const t = this.touches.get(e.pointerId);
      if (!t) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      t.x = x;
      t.y = y;
      if (this.touches.size >= 2) this.stepPinch();
      else if (e.pointerId === this.dragPointer) {
        this.mx = x;
        this.my = y;
      }
      return;
    }
    if (this.foreign()) return;
    e.stopImmediatePropagation();
    const dx = x - this.lastX;
    const dy = y - this.lastY;
    this.lastX = x;
    this.lastY = y;
    this.mx = x;
    this.my = y;
    this.padMode = false;
    if (this.orbiting) this.cam.orbit(-dx * 0.006, dy * 0.005);
    else if (this.panning) {
      // grab the ground: it follows the pointer
      const k = this.cam.metersPerPixel();
      this.cam.pan(-dx * k, dy * k);
    }
  }

  private onUp(e: PointerEvent, cancel = false): void {
    if (!this.isOpen) return;
    if (e.pointerType === 'touch') {
      const had = this.touches.delete(e.pointerId);
      if (!had) return;
      e.stopImmediatePropagation();
      if (e.pointerId === this.dragPointer) {
        if (this.dragging) {
          if (cancel) this.cancelStroke();
          else this.commit();
        } else if (this.touchWait >= 0 && !cancel) {
          // a quick tap: a click-stroke at the finger
          this.beginStroke();
          this.commit();
        }
        this.touchWait = -1;
        this.dragPointer = -1;
      }
      if (this.touches.size < 2) this.pinch.d = 0;
      return;
    }
    e.stopImmediatePropagation();
    if (e.pointerId === this.dragPointer && this.dragging) {
      if (cancel) this.cancelStroke();
      else this.commit();
    }
    this.dragPointer = -1;
    this.orbiting = false;
    this.panning = false;
  }

  private startPinch(): void {
    let ax = 0;
    let ay = 0;
    let bx = 0;
    let by = 0;
    let k = 0;
    for (const t of this.touches.values()) {
      if (k === 0) {
        ax = t.x;
        ay = t.y;
      } else if (k === 1) {
        bx = t.x;
        by = t.y;
      }
      k++;
    }
    this.pinch.d = Math.max(10, Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2));
    this.pinch.a = Math.atan2(by - ay, bx - ax);
    this.pinch.x = (ax + bx) / 2;
    this.pinch.y = (ay + by) / 2;
  }

  private stepPinch(): void {
    let ax = 0;
    let ay = 0;
    let bx = 0;
    let by = 0;
    let k = 0;
    for (const t of this.touches.values()) {
      if (k === 0) {
        ax = t.x;
        ay = t.y;
      } else if (k === 1) {
        bx = t.x;
        by = t.y;
      }
      k++;
    }
    if (this.pinch.d <= 0) {
      this.startPinch();
      return;
    }
    const d = Math.max(10, Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2));
    const a = Math.atan2(by - ay, bx - ax);
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const kk = this.cam.metersPerPixel();
    this.cam.pan(-(mx - this.pinch.x) * kk, (my - this.pinch.y) * kk);
    this.cam.zoom(this.pinch.d / d);
    let da = a - this.pinch.a;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    this.cam.orbit(-da, 0);
    this.pinch.d = d;
    this.pinch.a = a;
    this.pinch.x = mx;
    this.pinch.y = my;
  }

  private onWheel(e: WheelEvent): void {
    if (!this.isOpen || this.foreign()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const dir = e.deltaY < 0 ? 1 : -1;
    if (e.altKey) return; // Alt+wheel = bullet-time speed (F08)
    if (e.shiftKey) this.cam.zoom(dir > 0 ? 0.85 : 1.18);
    else if (e.ctrlKey || e.metaKey) this.countStep(dir);
    else this.sizeStep(dir);
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    if (!this.isOpen) return;
    if (this.panel?.typing || this.foreign()) return;
    const c = e.code;
    if (!down) {
      this.keys.delete(c);
      return;
    }
    const ctrl = e.ctrlKey || e.metaKey;
    let used = true;
    if (/^(Digit|Numpad)[1-5]$/.test(c) && !ctrl) {
      if (!e.repeat) this.setShape(SHAPES[Number(c.slice(-1)) - 1].id);
    } else if (c === 'KeyZ' && ctrl) {
      if (e.shiftKey) this.toast(this.cb.redo());
      else this.toast(this.cb.undo());
    } else if (c === 'KeyY' && ctrl) this.toast(this.cb.redo());
    else if (c === 'KeyB' && !ctrl) {
      if (!e.repeat) this.cycleBeh(e.shiftKey ? -1 : 1);
    } else if (c === 'KeyL' && !ctrl) {
      if (!e.repeat) this.cycleLook();
    } else if (c === 'Escape' || c === 'Enter' || c === 'NumpadEnter') {
      if (this.dragging && c === 'Escape') this.cancelStroke();
      else this.close();
    } else if (c === 'KeyP' && !ctrl) {
      if (!e.repeat) this.toast(this.cb.poke());
    } else if (c === 'KeyT' && !ctrl) {
      if (this.cb.settings.shape !== 'text') this.setShape('text');
      else this.panel?.focusWord();
    } else if (c === 'BracketLeft' || c === 'BracketRight') this.sizeStep(c === 'BracketRight' ? 1 : -1);
    else if (c === 'Equal' || c === 'NumpadAdd' || c === 'Minus' || c === 'NumpadSubtract') this.countStep(c === 'Equal' || c === 'NumpadAdd' ? 1 : -1, e.shiftKey);
    else if (c === 'Delete' && e.shiftKey) this.toast(this.cb.clear());
    else if (c === 'KeyV' && !ctrl) {
      if (!e.repeat) this.cycleFace();
    }
    else if (/^(Key[WASDQERF]|Arrow(Up|Down|Left|Right)|PageUp|PageDown)$/.test(c) && !ctrl) this.keys.add(c);
    else used = false;
    if (used) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // ───────────────────────────── strokes ─────────────────────────────
  private beginStroke(): void {
    if (!this.cursorOk || this.cursorBad) {
      if (this.cursorBad) this.toast('🌊 Can’t paint people on water');
      return;
    }
    const off = this.ctx.origin.offset;
    this.dragging = true;
    this.dragSeed = ((Math.random() * 0x7fffffff) | 0) + 1;
    this.ctx.engine.camera.getWorldDirection(_d);
    this.dragYaw = Math.atan2(_d.x, _d.z);
    this.dragRef = this.cursorRef;
    this.sx = this.cursor.x + off.x;
    this.sz = this.cursor.z + off.z;
    this.cx = this.sx;
    this.cz = this.sz;
    this.path.length = 0;
    this.path.push(this.sx, this.sz);
    this.spray.length = 0;
    this.sprayAcc = 1; // one burst right away
    this.sprayN = 0;
    this.previewDirty = true;
  }

  private cancelStroke(): void {
    this.dragging = false;
    this.path.length = 0;
    this.spray.length = 0;
    this.sprayN = 0;
    this.previewDirty = true;
  }

  /** Fill this.def from the settings + the drag (ABSOLUTE); false = nothing to paint. */
  private buildDef(click: boolean): boolean {
    const s = this.cb.settings;
    const d = this.def;
    const off = this.ctx.origin.offset;
    d.shape = s.shape;
    d.beh = s.beh;
    d.look = s.look;
    d.seed = this.dragSeed;
    d.face = (Math.max(0, Math.min(5, Math.round(s.face))) as StrokeDef['face']);
    d.word = '';
    d.rot = this.dragYaw;
    d.n = s.count;
    const cam = this.ctx.engine.camera.position;
    d.fx = cam.x + off.x;
    d.fz = cam.z + off.z;
    const dx = this.cx - this.sx;
    const dz = this.cz - this.sz;
    const dragLen = Math.sqrt(dx * dx + dz * dz);
    switch (s.shape) {
      case 'line':
        d.pts = this.path;
        d.w = s.spacing;
        d.d = 0;
        break;
      case 'block': {
        const rx = -Math.cos(d.rot);
        const rz = Math.sin(d.rot);
        const fx = Math.sin(d.rot);
        const fz = Math.cos(d.rot);
        const lx = dx * rx + dz * rz;
        const lz = dx * fx + dz * fz;
        if (click || (Math.abs(lx) < 1.5 && Math.abs(lz) < 1.5)) {
          const side = Math.sqrt(s.count / Math.max(0.2, s.density));
          d.w = side * 1.3;
          d.d = side / 1.3;
          d.pts = this.pt2(this.sx, this.sz);
          d.n = s.count;
        } else {
          d.w = Math.max(1, Math.abs(lx));
          d.d = Math.max(1, Math.abs(lz));
          d.pts = this.pt2(this.sx + dx / 2, this.sz + dz / 2);
          d.n = Math.max(1, Math.min(s.count, Math.round(d.w * d.d * s.density)));
        }
        break;
      }
      case 'circle': {
        const rows = s.rows;
        const R = click || dragLen < 1.5 ? clampN((s.count * CB.circle.spacing) / (2 * Math.PI * Math.max(1, rows)), 3, 40) : Math.max(1.5, dragLen);
        d.pts = this.pt2(this.sx, this.sz);
        d.w = R;
        d.d = rows;
        break;
      }
      case 'spray':
        d.pts = this.spray;
        d.w = s.sprayR;
        d.n = Math.max(1, this.sprayN);
        if (!this.sprayN) return false;
        break;
      case 'text': {
        const word = normalizeWord(s.word || 'HI', Math.max(1, Math.round(CB.text.letters)));
        if (!word) return false;
        d.word = word;
        if (!click && dragLen > 3) {
          // the drag is the baseline: left → right, letters stand up away from it (toward the far side of the view)
          const ux = dx / dragLen;
          const uz = dz / dragLen;
          d.rot = Math.atan2(uz, -ux);
          const cols = wordCols(word);
          d.w = clampN(dragLen / Math.max(1, cols), CB.text.min, CB.text.max);
          const H = 7 * d.w;
          d.pts = this.pt2(this.sx + dx / 2 + Math.sin(d.rot) * H * 0.5, this.sz + dz / 2 + Math.cos(d.rot) * H * 0.5);
        } else {
          d.w = s.cell;
          d.pts = this.pt2(this.cx, this.cz);
        }
        break;
      }
    }
    return true;
  }

  /** A reused 2-number point array (previews rebuild every frame while dragging; commit copies it). */
  private readonly two = [0, 0];
  private pt2(x: number, z: number): number[] {
    this.two[0] = x;
    this.two[1] = z;
    return this.two;
  }

  private commit(): void {
    if (!this.dragging) return;
    this.dragging = false;
    const dx = this.cx - this.sx;
    const dz = this.cz - this.sz;
    const click = Math.sqrt(dx * dx + dz * dz) < 1.2 && this.cb.settings.shape !== 'spray';
    if (!this.buildDef(click)) {
      this.cancelStroke();
      return;
    }
    const d = this.def;
    const def = this.cb.makeDef(d.shape, d.beh, d.look, d.n, d.pts.slice(), d.w, d.d, d.rot, d.face, d.word, d.seed);
    def.fx = d.fx;
    def.fz = d.fz;
    const rt = this.cb.paint(def, this.dragRef);
    if (!rt) this.toast('Nothing to paint there (water, walls?)');
    this.cancelStroke();
  }

  // ───────────────────────────── per frame ─────────────────────────────
  uiUpdate(realDt: number): void {
    if (!this.isOpen) return;
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') {
      this.close();
      return;
    }
    this.time += realDt;
    if (this.mat) this.mat.uniforms.uTime.value = this.time;
    if (!this.cam.live) this.cam.start(this.cam.focus.x, this.cam.focus.z, this.cam.dist);
    this.timeHold();
    this.stepKeys(realDt);
    this.pollPad(realDt);
    // touch: one finger held still for 90 ms (or moved) = paint
    if (this.touchWait >= 0 && this.touches.size === 1 && !this.dragging) {
      const t = this.touches.get(this.dragPointer);
      const moved = t ? Math.abs(t.x - this.downX) + Math.abs(t.y - this.downY) > 10 : false;
      if (performance.now() - this.touchWait > 90 || moved) {
        this.touchWait = -1;
        this.beginStroke();
      }
    }
    // cursor
    const foreign = this.foreign();
    if (this.padMode) this.pick(0.5 + this.padX / this.rect.width, 0.5 + this.padY / this.rect.height, false);
    else if (this.mx >= 0) this.pick(this.mx / this.rect.width, this.my / this.rect.height, false);
    else this.pick(0.5, 0.5, false);
    if (this.dragging) {
      const off = ctx.origin.offset;
      const ax = this.cursor.x + off.x;
      const az = this.cursor.z + off.z;
      if (Math.abs(ax - this.cx) + Math.abs(az - this.cz) > 0.05) {
        this.cx = ax;
        this.cz = az;
        this.previewDirty = true;
        const s = this.cb.settings.shape;
        if (s === 'line') {
          const n = this.path.length;
          if ((ax - this.path[n - 2]) ** 2 + (az - this.path[n - 1]) ** 2 > 0.36 && n < 4000) this.path.push(ax, az);
        }
      }
      if (this.cb.settings.shape === 'spray' && !foreign) this.sprayTick(realDt);
    } else if (this.cb.settings.shape === 'text' && (Math.abs(this.cursor.x - this.lastCx) + Math.abs(this.cursor.z - this.lastCz) > 0.2)) {
      // the word stamp follows the cursor
      this.lastCx = this.cursor.x;
      this.lastCz = this.cursor.z;
      this.previewDirty = true;
    }
    if (this.previewDirty) this.rebuildPreview();
    this.drawCursor();
    if (this.panel) {
      const s = this.cb.settings;
      this.panel.sync({
        shape: s.shape,
        beh: s.beh,
        look: s.look,
        count: s.count,
        word: s.word,
        painted: this.cb.crowd.painted(),
        cap: this.cb.crowd.liveCap(),
        preview: this.previewN,
        size: this.cursorBad ? '🌊 water: can’t paint here' : this.sizeLabel(),
        hint: this.hint(),
        bad: this.cursorBad,
      });
    }
  }

  private hint(): string {
    if (!this.hintText) {
      this.hintText = this.padMode
        ? 'RB/A hold paint · R-stick cursor · L-stick pan · LB shape (hold + L-stick orbit/zoom) · D-pad ↓ behaviour ↑ look ←/→ size · LT undo · RT redo · Y count · X poke · B done'
        : 'Left drag paint · 1–5 shape · wheel size · Ctrl+wheel or +/− count · B behaviour · L look · V facing · Ctrl+Z/Y undo/redo · right drag orbit · Shift+wheel zoom · WASD pan · P poke dominoes · Esc done';
    }
    return this.hintText;
  }

  private sprayTick(realDt: number): void {
    const s = this.cb.settings;
    const cap = s.count;
    if (this.sprayN >= cap) return;
    this.sprayAcc += Math.max(1, CB.spray.rate) * realDt;
    let c = Math.floor(this.sprayAcc);
    if (c <= 0) return;
    this.sprayAcc -= c;
    c = Math.min(c, cap - this.sprayN);
    const off = this.ctx.origin.offset;
    const ax = this.cursor.x + off.x;
    const az = this.cursor.z + off.z;
    const n = this.spray.length;
    if (n >= 3 && (this.spray[n - 3] - ax) ** 2 + (this.spray[n - 2] - az) ** 2 < 0.25) this.spray[n - 1] += c;
    else this.spray.push(Math.round(ax * 100) / 100, Math.round(az * 100) / 100, c);
    this.sprayN += c;
    this.previewDirty = true;
  }

  /** While open: hold time when you are flying or speeding (painting must not crash you). */
  private timeHold(): void {
    const ctx = this.ctx;
    let need = false;
    const m = ctx.game.mode as string;
    if (m === 'plane') need = !!ctx.planes?.active && !ctx.planes.crashed;
    else if (m === 'car') need = ctx.vehicle.active && Math.abs(ctx.vehicle.state.speed) > 8;
    else if (m === 'hero' || m === 'heli') need = true; // can be in the air
    if (need !== this.holding) {
      ctx.game.holdTimeScale('crowdbrush.brush', need ? 0.05 : null);
      this.holding = need;
    }
  }

  private stepKeys(dt: number): void {
    if (!this.keys.size) return;
    const k = this.keys;
    const sp = this.cam.dist * 0.9 * dt;
    let r = 0;
    let f = 0;
    if (k.has('KeyD') || k.has('ArrowRight')) r += sp;
    if (k.has('KeyA') || k.has('ArrowLeft')) r -= sp;
    if (k.has('KeyW') || k.has('ArrowUp')) f += sp;
    if (k.has('KeyS') || k.has('ArrowDown')) f -= sp;
    if (r || f) this.cam.pan(r, f);
    if (k.has('KeyQ')) this.cam.orbit(1.4 * dt, 0);
    if (k.has('KeyE')) this.cam.orbit(-1.4 * dt, 0);
    if (k.has('KeyR') || k.has('PageUp')) this.cam.zoom(Math.exp(-1.2 * dt));
    if (k.has('KeyF') || k.has('PageDown')) this.cam.zoom(Math.exp(1.2 * dt));
  }

  private pollPad(dt: number): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) {
      gp = g;
      break;
    }
    if (!gp) {
      this.pad.b.length = 0;
      return;
    }
    if (this.foreign()) return;
    const btn = (i: number) => gp!.buttons[i]?.pressed ?? false;
    const edge = (i: number) => {
      const now = btn(i);
      const was = this.pad.b[i] ?? true; // held when the brush opened = not a press
      this.pad.b[i] = now;
      return now && !was;
    };
    const dz = (v: number) => (Math.abs(v) < 0.15 ? 0 : (v - Math.sign(v) * 0.15) / 0.85);
    const lx = dz(gp.axes[0] ?? 0);
    const ly = dz(gp.axes[1] ?? 0);
    const rx = dz(gp.axes[2] ?? 0);
    const ry = dz(gp.axes[3] ?? 0);
    const lb = btn(4);
    if (lx || ly || rx || ry) this.padMode = true;
    if (lb && (lx || ly)) {
      this.cam.orbit(-lx * 1.8 * dt, 0);
      this.cam.zoom(Math.exp(ly * 1.4 * dt));
      if (this.lbDown >= 0) this.lbDown = -2; // used as a modifier: no shape change on release
    } else if (lx || ly) this.cam.pan(lx * this.cam.dist * 0.9 * dt, -ly * this.cam.dist * 0.9 * dt);
    if (rx || ry) {
      const w = this.rect.width;
      const h = this.rect.height;
      this.padX = clampN(this.padX + rx * w * 0.55 * dt, -w * 0.45, w * 0.45);
      this.padY = clampN(this.padY + ry * h * 0.55 * dt, -h * 0.4, h * 0.4);
      // pushing at the edge pans the view
      if (Math.abs(this.padX) >= w * 0.44 || Math.abs(this.padY) >= h * 0.39) this.cam.pan(rx * this.cam.dist * 0.5 * dt, -ry * this.cam.dist * 0.5 * dt);
    }
    // LB: tap = next shape, hold = camera modifier
    if (edge(4)) this.lbDown = performance.now();
    else if (!lb && this.lbDown !== -1) {
      if (this.lbDown >= 0 && performance.now() - this.lbDown < 350) this.cycleShape();
      this.lbDown = -1;
    }
    const paint = btn(5) || btn(0);
    const was = (this.pad.b[50] ?? true) as boolean;
    this.pad.b[50] = paint;
    if (paint && !was) {
      this.padMode = true;
      this.beginStroke();
    } else if (!paint && was && this.dragging && this.padMode) this.commit();
    if (edge(13)) this.cycleBeh(1);
    if (edge(12)) this.cycleLook();
    if (edge(14)) this.sizeStep(-1);
    if (edge(15)) this.sizeStep(1);
    if (edge(6)) this.toast(this.cb.undo());
    if (edge(7)) this.toast(this.cb.redo());
    if (edge(2)) this.toast(this.cb.poke());
    if (edge(3)) {
      const c = this.cb.settings.count;
      const k = COUNT_STEPS.findIndex((v) => v > c);
      const n = COUNT_STEPS[k < 0 ? 0 : k];
      this.cb.setting('count', clampCount(n));
      this.previewDirty = true;
      this.toast(`👥 ${n} people per stroke`);
    }
    if (edge(1)) {
      if (this.dragging) this.cancelStroke();
      else this.close();
    }
    if (edge(8) || edge(9)) this.close();
    if (this.padMode && !this.hintText.startsWith('RB')) this.hintText = '';
  }

  /** Cursor = where the screen point (u, v in 0..1) meets the world (LOCAL). open = only to find the focus. */
  private pick(u: number, v: number, open: boolean): boolean {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.updateMatrixWorld();
    _o.setFromMatrixPosition(cam.matrixWorld);
    _d.set(u * 2 - 1, -(v * 2 - 1), 0.5).unproject(cam).sub(_o).normalize();
    const range = open ? 600 : 3000;
    let t = -1;
    const ray = this.ray;
    if (ray) {
      ray.origin.x = _o.x;
      ray.origin.y = _o.y;
      ray.origin.z = _o.z;
      ray.dir.x = _d.x;
      ray.dir.y = _d.y;
      ray.dir.z = _d.z;
      try {
        const hit = ctx.physics.world.castRay(ray, range, true, undefined, groups(G.ALL, G.WORLD));
        if (hit) t = hit.timeOfImpact;
      } catch {
        t = -1;
      }
    }
    const w = ctx.world;
    if (t < 0) {
      // far ground has no colliders: march the terrain height
      let a = 1;
      let s = 3;
      for (let dd = 3; dd <= range; dd += s) {
        _p.copy(_o).addScaledVector(_d, dd);
        if (_p.y <= w.groundHeightAt(_p.x, _p.z)) {
          let lo = a;
          let hi = dd;
          for (let k = 0; k < 7; k++) {
            const m = (lo + hi) / 2;
            _p.copy(_o).addScaledVector(_d, m);
            if (_p.y <= w.groundHeightAt(_p.x, _p.z)) hi = m;
            else lo = m;
          }
          t = hi;
          break;
        }
        a = dd;
        s = 3 + dd * 0.03;
      }
    }
    if (t < 0) {
      this.cursorOk = false;
      return false;
    }
    this.cursor.copy(_o).addScaledVector(_d, t);
    const g = w.groundHeightAt(this.cursor.x, this.cursor.z);
    this.cursorRef = Number.isFinite(g) && this.cursor.y - g > 1.5 ? this.cursor.y : null;
    this.cursorBad = this.cursorRef === null && w.isDeepWater(this.cursor.x, this.cursor.z);
    this.cursorOk = true;
    return true;
  }

  // ───────────────────────────── preview ─────────────────────────────
  private rebuildPreview(): void {
    this.previewDirty = false;
    this.previewN = 0;
    this.stamp++;
    const mesh = this.mesh;
    if (!mesh) return;
    let show = this.dragging;
    // text: the word follows the cursor before you click (a stamp preview)
    if (!this.dragging && this.cb.settings.shape === 'text' && this.cursorOk) {
      const off = this.ctx.origin.offset;
      this.dragSeed = this.dragSeed || 1;
      this.ctx.engine.camera.getWorldDirection(_d);
      this.dragYaw = Math.atan2(_d.x, _d.z);
      this.sx = this.cx = this.cursor.x + off.x;
      this.sz = this.cz = this.cursor.z + off.z;
      show = true;
    }
    if (!show) {
      this.pl.clear();
      return;
    }
    if (!this.buildDef(!this.dragging)) {
      this.pl.clear();
      return;
    }
    const off = this.ctx.origin.offset;
    placeStroke(this.def, off.x, off.z, this.pl);
    this.previewN = this.pl.n;
    if (this.mat) (this.mat.uniforms.uDot.value as THREE.Color).setHex(BEH_COLOR[this.cb.settings.beh] ?? 0xffffff);
  }

  private drawCursor(): void {
    const mesh = this.mesh;
    const kind = this.kind;
    if (!mesh || !kind) return;
    const arr = mesh.instanceMatrix.array as Float32Array;
    const ka = kind.array as Float32Array;
    const n = this.pl.n;
    const w = this.ctx.world;
    // dots grow with distance so a word stays readable from high up
    const cam = this.ctx.engine.camera.position;
    const dist = cam.distanceTo(this.cursor);
    const size = Math.max(0.42, dist * 0.006);
    const ref = this.dragging ? this.dragRef : this.cursorRef;
    const ghost = this.dragging ? 0 : 3;
    // rebuilt only when the preview changed (dots), the ring every frame
    const dotsChanged = this.previewTouched !== this.previewStamp();
    if (dotsChanged) {
      for (let k = 0; k < n; k++) {
        const x = this.pl.x[k];
        const z = this.pl.z[k];
        const g = w.groundHeightAt(x, z);
        const y = (ref !== null ? ref : Number.isFinite(g) ? g : this.cursor.y) + 0.22;
        _s.set(size, size, size);
        _m.compose(_p.set(x, y, z), FLAT, _s);
        _m.toArray(arr, k * 16);
        ka[k] = ghost;
      }
      this.previewTouched = this.previewStamp();
    }
    // the ring (radius by shape) at the cursor
    const s = this.cb.settings;
    const R = s.shape === 'spray' ? s.sprayR : s.shape === 'circle' && this.dragging ? Math.max(1.5, Math.sqrt((this.cx - this.sx) ** 2 + (this.cz - this.sz) ** 2)) : s.shape === 'text' ? s.cell * 1.2 : Math.max(1.1, dist * 0.012);
    let rx = this.cursor.x;
    let rz = this.cursor.z;
    if (s.shape === 'circle' && this.dragging) {
      const off = this.ctx.origin.offset;
      rx = this.sx - off.x;
      rz = this.sz - off.z;
    }
    const ry = (this.cursorRef ?? this.cursor.y) + 0.3;
    _s.set(R * 2, R * 2, R * 2);
    _m.compose(_p.set(rx, ry, rz), FLAT, _s);
    const ringAt = n; // right after the dots
    _m.toArray(arr, ringAt * 16);
    ka[ringAt] = this.cursorOk ? (this.cursorBad ? 2 : 1) : 2;
    mesh.count = n + 1;
    mesh.visible = this.cursorOk || n > 0;
    if (dotsChanged) {
      setUpdateRange(mesh.instanceMatrix, (n + 1) * 16);
      setUpdateRange(kind, n + 1);
    } else {
      setUpdateRange(mesh.instanceMatrix, 16, ringAt * 16);
      setUpdateRange(kind, 1, ringAt);
    }
  }

  private previewTouched = -1;
  private stamp = 0;
  private lastCx = 0;
  private lastCz = 0;
  private previewStamp(): number {
    return this.stamp;
  }

  shift(dx: number, dz: number): void {
    // LOCAL state only (strokes in progress are ABSOLUTE; the camera override is shifted by the rig)
    this.cursor.x -= dx;
    this.cursor.z -= dz;
    this.previewDirty = true;
    this.cam.shift(dx, dz); // T1 hook (HEALTH-446): BrushCam's focus / smoothed frame are LOCAL too
  }

  dispose(): void {
    if (this.isOpen) this.close();
    this.listen(false);
    this.panel?.dispose();
    this.panel = null;
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mat?.dispose();
      this.mesh.removeFromParent();
      this.mesh.dispose();
      this.mesh = null;
    }
  }
}

function clampN(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function clampCount(n: number): number {
  return Math.max(Math.round(CB.strokeMin), Math.min(strokeCap(), Math.round(n)));
}

const colsTmp: number[] = [];
function wordCols(word: string): number {
  return wordCells(word, colsTmp).cols;
}
