import * as THREE from 'three';
import { JUNK } from './config';
import { CATS, CAT_LABEL, PARTS, partDef, type PartCat, type PartDef } from './parts';
import { cloneJunk, connected, decodeJunk, encodeJunk, expand, isWheelish, junkStats, layout, normalizeJunkBuild, rotExtents, rotUp, rotYaw, ROTS, type JunkBuild, type PlacedPart } from './Build';
import { BLUEPRINTS } from './blueprints';
import { JunkVisual, partGeometry } from './Visual';
import { len2 } from '../../core/math';
import { CH_BODY, CH_GLASS, CH_GLOW, type Channel } from './geo';
import type { JunkSystem } from './System';

/**
 * T6-N15 · The Junkworks studio inside the garage (Garage ▸ Junkworks tab). The build stands on the garage turntable
 * (stopped while building) over a 0.5 m grid; a ghost part follows the pointer, snapped against the face it points at
 * (or the floor), green = it bolts there, red = overlapping / touching nothing. Mouse: click bolt · right click remove ·
 * R rotate · Shift+R tip over · M mirror · Ctrl+Z undo · drag orbit · wheel zoom. Touch: tap = ghost, tap the same
 * spot again = bolt, long-press = remove. Pad: left stick moves a grid cursor, A bolt, B remove, X rotate, Y mirror,
 * LB / RB category, D-pad ← / → part, right stick orbit. Every change is saved (JunkSystem.setBuild).
 */

export interface StudioHost {
  /** the turntable mount the build stands on (its local y = 0 is the platform top) */
  mount: THREE.Object3D;
  camera: THREE.Camera;
  /** the transparent layer under the garage panels: pointer input */
  stage: HTMLElement;
  /** the garage DOM root (the stats card goes there) */
  root: HTMLElement;
  showCar(on: boolean): void;
  frame(size: THREE.Vector3, centerY: number, reset: boolean): void;
  orbitBy(dyaw: number, dpitch: number): void;
  pulse(): void;
}

const _ray = new THREE.Ray();
const _inv = new THREE.Matrix4();
const _box = new THREE.Box3();
const _hit = new THREE.Vector3();
const _best = new THREE.Vector3();
const _ndc = new THREE.Vector2();
const _rc = new THREE.Raycaster();
const _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

type V3 = [number, number, number];

interface Ghost {
  min: V3;
  ext: V3;
  ok: boolean;
  why: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, html?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}
function btn(cls: string, html: string, title: string, on: () => void): HTMLButtonElement {
  const b = el('button', cls, html);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    on();
  });
  return b;
}

function overlap(a: { min: V3 | number[]; ext: V3 | number[] }, b: { min: V3 | number[]; ext: V3 | number[] }): boolean {
  for (let k = 0; k < 3; k++) if (a.min[k] >= b.min[k] + b.ext[k] || b.min[k] >= a.min[k] + a.ext[k]) return false;
  return true;
}
function touches(a: { min: V3 | number[]; ext: V3 | number[] }, b: { min: V3 | number[]; ext: V3 | number[] }): boolean {
  let shared = 0;
  for (let k = 0; k < 3; k++) {
    const lo = Math.max(a.min[k], b.min[k]), hi = Math.min(a.min[k] + a.ext[k], b.min[k] + b.ext[k]);
    if (hi < lo) return false;
    if (hi > lo) shared++;
  }
  return shared >= 2;
}

export class Studio {
  private host: StudioHost | null = null;
  active = false;
  private build: JunkBuild;
  private cat: PartCat = 'frame';
  private partId = 'girder2';
  private rot = 0;
  private mirror = true;
  private undo: string[] = [];
  private placed: PlacedPart[] = [];
  private conn: boolean[] = [];
  private readonly group = new THREE.Group();
  private preview: JunkVisual | null = null;
  private grid: THREE.GridHelper;
  private axis: THREE.Mesh;
  private floatLines: THREE.LineSegments;
  private ghostRoot = new THREE.Group();
  private ghostMirror = new THREE.Group();
  private ghostMat = new THREE.MeshBasicMaterial({ color: 0x5cf08a, transparent: true, opacity: 0.45, depthWrite: false });
  private ghostOkCol = new THREE.Color(0x5cf08a);
  private ghostBadCol = new THREE.Color(0xff4f4f);
  private ghost: Ghost | null = null;
  private ghostFor = '';
  /** touch: the ghost waiting for its confirming tap */
  private pending = '';
  // pointer
  private down: { x: number; y: number; t: number; id: number; button: number; type: string } | null = null;
  private longT = 0;
  // pad
  private cursor = { x: 0, z: 0 };
  private padPrev: boolean[] = [];
  private padRep = 0;
  private padUsed = false;
  // DOM
  private page: HTMLElement | null = null;
  private hud: HTMLDivElement | null = null;
  private catBtns = new Map<PartCat, HTMLButtonElement>();
  private shelf: HTMLDivElement | null = null;
  private mirrorBtn: HTMLButtonElement | null = null;
  private slotBtns: HTMLButtonElement[] = [];
  private saveMode = false;
  private saveBtn: HTMLButtonElement | null = null;
  private bars: Record<string, { fill: HTMLElement; val: HTMLElement }> = {};
  private countEl: HTMLElement | null = null;
  private warnEl: HTMLElement | null = null;
  private nameEl: HTMLInputElement | null = null;
  private hintEl: HTMLElement | null = null;

  constructor(private sys: JunkSystem) {
    this.build = cloneJunk(sys.build);
    this.group.name = 'junkworks.studio';
    this.grid = new THREE.GridHelper(24, 48, 0xb48c3c, 0xd8c7a6);
    const gm = this.grid.material as THREE.LineBasicMaterial;
    gm.transparent = true;
    gm.opacity = 0.55;
    gm.depthWrite = false;
    this.grid.position.y = 0.006;
    this.axis = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.01, 24), new THREE.MeshBasicMaterial({ color: 0xff7a6b }));
    this.axis.position.y = 0.012;
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(24 * 3 * 64), 3));
    fg.setDrawRange(0, 0);
    this.floatLines = new THREE.LineSegments(fg, new THREE.LineBasicMaterial({ color: 0xff4f4f, depthTest: false, transparent: true }));
    this.floatLines.renderOrder = 5;
    this.floatLines.frustumCulled = false;
    this.group.add(this.grid, this.axis, this.floatLines, this.ghostRoot, this.ghostMirror);
    this.ghostRoot.visible = this.ghostMirror.visible = false;
  }

  // ─────────────────────────── garage wiring ───────────────────────────
  activate(on: boolean, host: StudioHost | null): void {
    if (on === this.active && host === this.host) return;
    if (on && host) {
      this.host = host;
      this.active = true;
      this.build = cloneJunk(this.sys.build);
      host.mount.add(this.group);
      host.showCar(false);
      host.stage.addEventListener('pointerdown', this.onDown);
      host.stage.addEventListener('pointermove', this.onMove);
      host.stage.addEventListener('pointerup', this.onUp);
      host.stage.addEventListener('pointercancel', this.onCancel);
      host.stage.addEventListener('contextmenu', this.onContext);
      window.addEventListener('keydown', this.onKey);
      this.ensureHud(host.root);
      this.hud!.classList.add('is-on');
      this.rebuild(true);
      this.refreshSlots();
    } else {
      this.active = false;
      const h = this.host;
      if (h) {
        h.mount.remove(this.group);
        h.showCar(true);
        h.stage.removeEventListener('pointerdown', this.onDown);
        h.stage.removeEventListener('pointermove', this.onMove);
        h.stage.removeEventListener('pointerup', this.onUp);
        h.stage.removeEventListener('pointercancel', this.onCancel);
        h.stage.removeEventListener('contextmenu', this.onContext);
      }
      window.removeEventListener('keydown', this.onKey);
      this.hud?.classList.remove('is-on');
      this.host = null;
    }
  }

  /** DRIVE (garage top bar) while the Junkworks tab is open. */
  drive(): void {
    this.sys.setBuild(this.build);
    this.sys.sound.clunk(2000);
    this.sys.drive();
  }

  // ─────────────────────────── the page (2 rows in the garage dock) ───────────────────────────
  mountPage(page: HTMLElement): void {
    this.page = page;
    const row1 = el('div', 'gar-row jw-row');
    for (const c of CATS) {
      const b = btn('gar-chip jw-cat', CAT_LABEL[c], `${CAT_LABEL[c]} parts`, () => this.setCat(c));
      this.catBtns.set(c, b);
      row1.appendChild(b);
    }
    row1.appendChild(el('i', 'gar-sep'));
    row1.appendChild(btn('gar-chip jw-tool', '↻ <span>Rotate</span>', 'Rotate 90° (R)', () => this.rotate(false)));
    row1.appendChild(btn('gar-chip jw-tool', '⤾ <span>Tip</span>', 'Tip over: next up axis (Shift+R)', () => this.rotate(true)));
    this.mirrorBtn = btn('gar-chip jw-tool', '⇋ <span>Mirror</span>', 'Mirror left / right (M)', () => this.toggleMirror());
    row1.appendChild(this.mirrorBtn);
    row1.appendChild(btn('gar-chip jw-tool', '↶ <span>Undo</span>', 'Undo (Ctrl+Z)', () => this.doUndo()));
    row1.appendChild(btn('gar-chip jw-tool', '🗑 <span>Clear</span>', 'Remove every part', () => this.edit((b) => (b.parts.length = 0))));
    row1.appendChild(el('i', 'gar-sep'));
    row1.appendChild(el('span', 'gar-glabel', 'Blue-<br>prints'));
    for (const bp of BLUEPRINTS) row1.appendChild(btn('gar-chip jw-bp', `${bp.icon} ${bp.name}`, bp.pitch, () => this.load(bp.build)));
    row1.appendChild(el('i', 'gar-sep'));
    row1.appendChild(el('span', 'gar-glabel', 'Slots'));
    this.saveBtn = btn('gar-chip jw-tool', '💾 <span>Save</span>', 'Save mode: the next slot you tap stores this build', () => {
      this.saveMode = !this.saveMode;
      this.refreshSlots();
    });
    row1.appendChild(this.saveBtn);
    for (let i = 0; i < 8; i++) {
      const b = btn('gar-chip gar-sq jw-slot', String(i + 1), `Slot ${i + 1}`, () => this.slot(i));
      this.slotBtns.push(b);
      row1.appendChild(b);
    }
    row1.appendChild(el('i', 'gar-sep'));
    row1.appendChild(btn('gar-chip jw-tool', '🔗 <span>Copy code</span>', 'Copy the share code', () => void this.copyCode()));
    row1.appendChild(btn('gar-chip jw-tool', '📋 <span>Paste code</span>', 'Load a share code', () => this.pasteCode()));
    this.mirrorBtn.classList.toggle('is-on', this.mirror);
    const row2 = el('div', 'gar-row jw-row jw-shelf');
    this.shelf = row2;
    page.append(row1, row2);
    this.setCat(this.cat, true);
  }

  private setCat(c: PartCat, quiet = false): void {
    this.cat = c;
    for (const [k, b] of this.catBtns) b.classList.toggle('is-on', k === c);
    const shelf = this.shelf;
    if (!shelf) return;
    shelf.textContent = '';
    const list = PARTS.filter((p) => p.cat === c);
    if (!list.some((p) => p.id === this.partId)) this.partId = list[0]?.id ?? this.partId;
    for (const p of list) {
      const b = btn('gar-chip jw-part', `<b>${p.icon}</b><span>${p.name}</span><small>${p.mass >= 1000 ? (p.mass / 1000).toFixed(1) + ' t' : p.mass + ' kg'}</small>`, `${p.name}: ${p.blurb}`, () => this.pick(p.id));
      b.dataset.part = p.id;
      b.classList.toggle('is-on', p.id === this.partId);
      shelf.appendChild(b);
    }
    if (!quiet) this.sys.sound.unclunk();
    this.ghostFor = '';
    this.refreshGhost();
  }

  private pick(id: string): void {
    this.partId = id;
    this.pending = '';
    if (this.shelf) for (const b of Array.from(this.shelf.children) as HTMLElement[]) b.classList.toggle('is-on', b.dataset.part === id);
    const d = partDef(id);
    if (d && isWheelish(d)) this.rot = 0;
    this.ghostFor = '';
    this.refreshGhost();
    this.toastHint(d ? `${d.name}: ${d.blurb}` : '');
  }

  private ensureHud(root: HTMLElement): void {
    if (this.hud) return;
    const hud = el('div', 'jw-hud');
    const head = el('div', 'jw-head');
    head.appendChild(el('span', 'jw-kicker', 'JUNKWORKS'));
    const name = el('input', 'jw-name');
    name.maxLength = 24;
    name.spellcheck = false;
    name.addEventListener('change', () => this.edit((b) => (b.name = name.value.trim().slice(0, 24) || 'My machine'), false));
    name.addEventListener('keydown', (e) => e.stopPropagation());
    this.nameEl = name;
    head.appendChild(name);
    hud.appendChild(head);
    for (const [k, label] of [['mass', 'Mass'], ['tw', 'Thrust / weight'], ['top', 'Top speed'], ['grip', 'Grip'], ['bolts', 'Bolts']] as const) {
      const row = el('div', 'jw-bar');
      row.appendChild(el('span', 'jw-bl', label));
      const track = el('i', 'jw-track');
      const fill = el('i', 'jw-fill');
      track.appendChild(fill);
      row.appendChild(track);
      const val = el('b', 'jw-bv');
      row.appendChild(val);
      hud.appendChild(row);
      this.bars[k] = { fill, val };
    }
    this.countEl = el('div', 'jw-count');
    this.warnEl = el('div', 'jw-warn');
    const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    this.hintEl = el('div', 'jw-hint', touch ? 'Tap a face: ghost · tap again: bolt · long-press: remove · drag: orbit' : 'Click: bolt · right click: remove · R rotate · Shift+R tip · M mirror · Ctrl+Z undo · drag: orbit');
    hud.append(this.countEl, this.warnEl, this.hintEl);
    root.appendChild(hud);
    this.hud = hud;
  }

  private hintTimer = 0;
  private toastHint(text: string): void {
    if (!this.hintEl || !text) return;
    this.hintEl.textContent = text;
    clearTimeout(this.hintTimer);
    this.hintTimer = window.setTimeout(() => {
      if (!this.hintEl) return;
      const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
      this.hintEl.textContent = touch ? 'Tap a face: ghost · tap again: bolt · long-press: remove · drag: orbit' : 'Click: bolt · right click: remove · R rotate · Shift+R tip · M mirror · Ctrl+Z undo · drag: orbit';
    }, 3500);
  }

  // ─────────────────────────── editing ───────────────────────────
  private edit(fn: (b: JunkBuild) => void, sound = true): void {
    this.undo.push(JSON.stringify(this.build));
    if (this.undo.length > JUNK.undo) this.undo.shift();
    const b = cloneJunk(this.build);
    fn(b);
    this.build = b;
    this.sys.setBuild(b);
    if (sound) this.sys.sound.unclunk();
    this.rebuild(false);
  }

  private doUndo(): void {
    const s = this.undo.pop();
    if (!s) return;
    const b = normalizeJunkBuild(JSON.parse(s), this.sys.cap) ?? { v: 1 as const, name: 'My machine', parts: [] };
    this.build = b;
    this.sys.setBuild(b);
    this.sys.sound.unclunk();
    this.rebuild(false);
  }

  private load(b: JunkBuild): void {
    this.edit((x) => {
      x.name = b.name;
      x.parts = cloneJunk(b).parts;
    }, false);
    this.sys.sound.clunk(1500);
    this.host?.pulse();
    this.rebuild(true);
  }

  private slot(i: number): void {
    const slots = this.sys.slots();
    if (this.saveMode || !slots[i]) {
      if (!this.build.parts.length) return this.toastHint('Nothing to save yet: bolt some parts on first');
      this.sys.saveSlot(i, this.build);
      this.saveMode = false;
      this.sys.sound.clunk(600);
      this.toastHint(`Saved "${this.build.name}" in slot ${i + 1}`);
    } else this.load(slots[i]!);
    this.refreshSlots();
  }

  private refreshSlots(): void {
    const slots = this.sys.slots();
    this.slotBtns.forEach((b, i) => {
      b.classList.toggle('is-on', !!slots[i]);
      b.title = slots[i] ? `Slot ${i + 1}: ${slots[i]!.name} (tap = load)` : `Slot ${i + 1}: empty (tap = save)`;
    });
    this.saveBtn?.classList.toggle('is-on', this.saveMode);
  }

  private async copyCode(): Promise<void> {
    const code = encodeJunk(this.build);
    let ok = false;
    try {
      if (navigator.clipboard?.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(code);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) window.prompt('Junkworks share code', code);
    else this.toastHint('Share code copied');
  }

  private pasteCode(): void {
    const s = window.prompt('Paste a Junkworks share code (starts with J)');
    if (!s) return;
    const b = decodeJunk(s);
    if (!b) return this.toastHint('That is not a Junkworks code');
    this.load(b);
  }

  private rotate(up: boolean): void {
    const d = partDef(this.partId);
    if (d && isWheelish(d)) return this.toastHint('Wheels and tracks always roll forward');
    this.rot = up ? rotUp(this.rot) : rotYaw(this.rot, 1);
    this.ghostFor = '';
    this.sys.sound.unclunk();
    this.refreshGhost();
    if (this.lastPointer) this.hover(this.lastPointer.x, this.lastPointer.y);
  }

  private toggleMirror(): void {
    this.mirror = !this.mirror;
    this.mirrorBtn?.classList.toggle('is-on', this.mirror);
    this.refreshGhost();
  }

  private place(g: Ghost): void {
    if (!g.ok) {
      this.toastHint(g.why);
      return;
    }
    const d = partDef(this.partId);
    if (!d) return;
    const cost = this.mirror && -g.min[0] - g.ext[0] !== g.min[0] ? 2 : 1;
    if (this.placed.length + cost > this.sys.cap) return this.toastHint(`Part limit reached (${this.sys.cap})`);
    this.edit((b) => b.parts.push({ id: d.id, x: g.min[0], y: g.min[1], z: g.min[2], rot: isWheelish(d) ? 0 : this.rot, ...(this.mirror ? { mirror: true } : {}) }), false);
    this.sys.sound.clunk(d.mass);
    this.host?.pulse();
    this.pending = '';
  }

  private removeAt(src: number): void {
    if (src < 0 || src >= this.build.parts.length) return;
    this.edit((b) => b.parts.splice(src, 1));
  }

  // ─────────────────────────── preview ───────────────────────────
  private rebuild(frame: boolean): void {
    const cap = this.sys.cap;
    this.placed = expand(this.build).slice(0, cap);
    this.conn = connected(this.placed);
    this.preview?.dispose();
    this.preview = null;
    if (this.placed.length) {
      const L = layout(this.build, cap, true);
      const v = new JunkVisual(L);
      v.update(0);
      this.group.add(v.root);
      this.preview = v;
    }
    // red outlines round the floating parts (dropped on DRIVE)
    const pos = this.floatLines.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    let n = 0;
    const c = JUNK.cell;
    for (let i = 0; i < this.placed.length && n + 72 <= arr.length; i++) {
      if (this.conn[i]) continue;
      const p = this.placed[i];
      const x0 = p.min[0] * c, y0 = p.min[1] * c, z0 = p.min[2] * c, x1 = (p.min[0] + p.ext[0]) * c, y1 = (p.min[1] + p.ext[1]) * c, z1 = (p.min[2] + p.ext[2]) * c;
      const E: number[][] = [
        [x0, y0, z0, x1, y0, z0], [x0, y1, z0, x1, y1, z0], [x0, y0, z1, x1, y0, z1], [x0, y1, z1, x1, y1, z1],
        [x0, y0, z0, x0, y1, z0], [x1, y0, z0, x1, y1, z0], [x0, y0, z1, x0, y1, z1], [x1, y0, z1, x1, y1, z1],
        [x0, y0, z0, x0, y0, z1], [x1, y0, z0, x1, y0, z1], [x0, y1, z0, x0, y1, z1], [x1, y1, z0, x1, y1, z1],
      ];
      for (const e of E) for (const v of e) arr[n++] = v;
    }
    pos.needsUpdate = true;
    this.floatLines.geometry.setDrawRange(0, n / 3);
    this.refreshHud();
    if (this.nameEl && document.activeElement !== this.nameEl) this.nameEl.value = this.build.name;
    if (frame && this.host) {
      const s = new THREE.Vector3(4, 2, 6);
      let cy = 1;
      if (this.placed.length) {
        const L = layout(this.build, cap, true);
        s.set(L.max.x - L.min.x, L.max.y - L.min.y, L.max.z - L.min.z).max(new THREE.Vector3(2, 1.5, 3));
        cy = (L.max.y + L.min.y) / 2;
      }
      this.host.frame(s, cy, false);
    }
    this.ghostFor = '';
    this.refreshGhost();
  }

  private refreshHud(): void {
    const s = junkStats(this.build, this.sys.cap);
    const set = (k: string, f: number, v: string) => {
      const b = this.bars[k];
      if (!b) return;
      b.fill.style.width = `${Math.round(Math.max(0, Math.min(1, f)) * 100)}%`;
      b.val.textContent = v;
    };
    set('mass', s.mass / 12000, s.mass >= 1000 ? `${(s.mass / 1000).toFixed(1)} t` : `${s.mass} kg`);
    set('tw', s.tw / 1.5, s.thrustKN > 0 ? `${s.tw.toFixed(2)} · ${Math.round(s.thrustKN)} kN` : 'no thrust');
    set('top', s.topKmh / 400, `~${s.topKmh} km/h`);
    set('grip', s.wheels ? (s.grip - 0.6) / 0.8 : 0, s.wheels ? `${s.wheels} wheel${s.wheels > 1 ? 's' : ''}` : 'no wheels');
    set('bolts', s.bolts / 3000, `${s.bolts} kN·s`);
    if (this.countEl) this.countEl.textContent = `${this.placed.length} / ${this.sys.cap} parts`;
    if (this.warnEl) {
      const w: string[] = [];
      if (s.dropped) w.push(`${s.dropped} floating part${s.dropped > 1 ? 's' : ''} (red) will be left behind`);
      if (this.placed.length && !s.wheels) w.push('no wheels: it will slide on its belly');
      this.warnEl.textContent = w.join(' · ');
    }
  }

  // ─────────────────────────── ghost ───────────────────────────
  private setGhostMeshes(d: PartDef): void {
    if (this.ghostFor === d.id) return;
    this.ghostFor = d.id;
    for (const g of [this.ghostRoot, this.ghostMirror]) {
      g.clear();
      for (const ch of [CH_BODY, CH_GLASS, CH_GLOW] as Channel[]) {
        const geo = partGeometry(d, ch);
        if (geo) g.add(new THREE.Mesh(geo, this.ghostMat));
      }
    }
  }

  private refreshGhost(): void {
    const d = partDef(this.partId);
    const g = this.ghost;
    if (!d || !g || !this.active) {
      this.ghostRoot.visible = this.ghostMirror.visible = false;
      return;
    }
    this.setGhostMeshes(d);
    // validity with the current rotation / mirror
    this.validate(g);
    const c = JUNK.cell;
    const rot = isWheelish(d) ? 0 : this.rot;
    this.ghostRoot.position.set((g.min[0] + g.ext[0] / 2) * c, (g.min[1] + g.ext[1] / 2) * c, (g.min[2] + g.ext[2] / 2) * c);
    this.ghostRoot.quaternion.copy(ROTS[rot]);
    this.ghostRoot.visible = true;
    const mx = -g.min[0] - g.ext[0];
    this.ghostMirror.visible = this.mirror && mx !== g.min[0];
    if (this.ghostMirror.visible) {
      this.ghostMirror.position.set((mx + g.ext[0] / 2) * c, this.ghostRoot.position.y, this.ghostRoot.position.z);
      // the mirrored rotation (same table the build uses)
      const mb = expand({ v: 1, name: '', parts: [{ id: d.id, x: g.min[0], y: g.min[1], z: g.min[2], rot, mirror: true }] });
      this.ghostMirror.quaternion.copy(ROTS[mb[1]?.rot ?? rot]);
    }
    this.ghostMat.color.copy(g.ok ? this.ghostOkCol : this.ghostBadCol);
    this.ghostMat.opacity = this.pending && this.pending === this.key(g) ? 0.75 : 0.45;
  }

  private validate(g: Ghost): void {
    const d = partDef(this.partId);
    if (!d) return;
    g.ext = rotExtents(d.size, isWheelish(d) ? 0 : this.rot);
    g.ok = true;
    g.why = '';
    const boxes: { min: V3; ext: V3 }[] = [{ min: g.min, ext: g.ext }];
    const mx = -g.min[0] - g.ext[0];
    if (this.mirror && mx !== g.min[0]) {
      const m = { min: [mx, g.min[1], g.min[2]] as V3, ext: g.ext };
      if (overlap(boxes[0], m)) {
        g.ok = false;
        g.why = 'The mirror copy overlaps this part: move it off the centre line or turn Mirror off';
        return;
      }
      boxes.push(m);
    }
    for (const b of boxes) {
      if (b.min[1] < 0) {
        g.ok = false;
        g.why = 'Below the floor';
        return;
      }
      for (const p of this.placed)
        if (overlap(b, p)) {
          g.ok = false;
          g.why = `Overlaps the ${p.def.name}`;
          return;
        }
    }
    if (this.placed.length && !this.placed.some((p) => touches(boxes[0], p))) {
      g.ok = false;
      g.why = 'Not touching the build: bolt it to a face';
    }
  }

  private key(g: Ghost): string {
    return `${g.min[0]},${g.min[1]},${g.min[2]},${this.rot},${this.partId}`;
  }

  /** Ghost from a screen point: the nearest part face or the floor. Returns the part hit (placed index) or −1. */
  private pickAt(cx: number, cy: number): { ghost: Ghost | null; part: number } {
    const host = this.host;
    const d = partDef(this.partId);
    if (!host || !d) return { ghost: null, part: -1 };
    _ndc.set((cx / window.innerWidth) * 2 - 1, -(cy / window.innerHeight) * 2 + 1);
    _rc.setFromCamera(_ndc, host.camera);
    this.group.updateWorldMatrix(true, false);
    _inv.copy(this.group.matrixWorld).invert();
    _ray.copy(_rc.ray).applyMatrix4(_inv);
    const c = JUNK.cell;
    let best = Infinity, bestPart = -1, axis = 1, sign = 1;
    for (let i = 0; i < this.placed.length; i++) {
      const p = this.placed[i];
      _box.min.set(p.min[0] * c, p.min[1] * c, p.min[2] * c);
      _box.max.set((p.min[0] + p.ext[0]) * c, (p.min[1] + p.ext[1]) * c, (p.min[2] + p.ext[2]) * c);
      if (!_ray.intersectBox(_box, _hit)) continue;
      const dist = _hit.distanceToSquared(_ray.origin);
      if (dist >= best) continue;
      best = dist;
      bestPart = i;
      _best.copy(_hit);
      // which face
      let bd = Infinity;
      for (let k = 0; k < 3; k++) {
        const lo = Math.abs(_hit.getComponent(k) - _box.min.getComponent(k)), hi = Math.abs(_hit.getComponent(k) - _box.max.getComponent(k));
        if (lo < bd) (bd = lo), (axis = k), (sign = -1);
        if (hi < bd) (bd = hi), (axis = k), (sign = 1);
      }
    }
    const ext = rotExtents(d.size, isWheelish(d) ? 0 : this.rot);
    let floor = false;
    if (bestPart < 0) {
      if (!_ray.intersectPlane(_plane, _best)) return { ghost: null, part: -1 };
      if (_best.lengthSq() > 30 * 30) return { ghost: null, part: -1 };
      floor = true;
      axis = 1;
      sign = 1;
    }
    const min: V3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const pc = _best.getComponent(k) / c;
      if (k === axis) {
        if (floor) min[k] = 0;
        else {
          const p = this.placed[bestPart];
          min[k] = sign > 0 ? p.min[k] + p.ext[k] : p.min[k] - ext[k];
        }
      } else min[k] = Math.round(pc - ext[k] / 2);
    }
    const g: Ghost = { min, ext, ok: true, why: '' };
    return { ghost: g, part: bestPart };
  }

  // ─────────────────────────── input ───────────────────────────
  private lastPointer: { x: number; y: number } | null = null;

  private hover(x: number, y: number): void {
    const r = this.pickAt(x, y);
    this.ghost = r.ghost;
    this.refreshGhost();
  }

  private onDown = (e: PointerEvent): void => {
    if (!this.active) return;
    this.down = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId, button: e.button, type: e.pointerType };
    this.padUsed = false;
    if (e.pointerType !== 'mouse') {
      clearTimeout(this.longT);
      const dn = this.down;
      this.longT = window.setTimeout(() => {
        if (this.down !== dn) return;
        const r = this.pickAt(dn.x, dn.y);
        if (r.part >= 0) {
          this.removeAt(this.placed[r.part].src);
          this.toastHint('Part removed');
        }
        this.down = null;
      }, 520);
    }
  };

  private onMove = (e: PointerEvent): void => {
    if (!this.active) return;
    this.lastPointer = { x: e.clientX, y: e.clientY };
    const dn = this.down;
    if (dn && Math.abs(e.clientX - dn.x) + Math.abs(e.clientY - dn.y) > 8) {
      clearTimeout(this.longT);
      if (dn.type !== 'mouse') this.down = null;
    }
    if (e.pointerType === 'mouse' && !e.buttons) {
      this.padUsed = false;
      this.hover(e.clientX, e.clientY);
    }
  };

  private onUp = (e: PointerEvent): void => {
    clearTimeout(this.longT);
    const dn = this.down;
    this.down = null;
    if (!this.active || !dn || dn.id !== e.pointerId) return;
    const moved = Math.abs(e.clientX - dn.x) + Math.abs(e.clientY - dn.y);
    if (moved > 8 || performance.now() - dn.t > 450) return;
    const r = this.pickAt(e.clientX, e.clientY);
    if (dn.type === 'mouse') {
      if (dn.button === 2) {
        if (r.part >= 0) this.removeAt(this.placed[r.part].src);
        return;
      }
      if (dn.button !== 0) return;
      this.ghost = r.ghost;
      if (r.ghost) this.place(r.ghost);
      return;
    }
    // touch / pen: first tap shows the ghost, a second tap on the same spot bolts it
    this.ghost = r.ghost;
    if (!r.ghost) return;
    this.validate(r.ghost);
    const k = this.key(r.ghost);
    if (this.pending === k) this.place(r.ghost);
    else {
      this.pending = k;
      this.toastHint(r.ghost.ok ? 'Tap again to bolt it here' : r.ghost.why);
    }
    this.refreshGhost();
  };

  private onCancel = (): void => {
    clearTimeout(this.longT);
    this.down = null;
  };

  private onContext = (e: Event): void => {
    if (this.active) e.preventDefault();
  };

  private onKey = (e: KeyboardEvent): void => {
    if (!this.active) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.code === 'KeyR') this.rotate(e.shiftKey);
    else if (e.code === 'KeyM') this.toggleMirror();
    else if (e.code === 'KeyZ' && (e.ctrlKey || e.metaKey)) this.doUndo();
    else if ((e.code === 'Delete' || e.code === 'Backspace') && this.lastPointer) {
      const r = this.pickAt(this.lastPointer.x, this.lastPointer.y);
      if (r.part >= 0) this.removeAt(this.placed[r.part].src);
    } else if (/^Digit[1-6]$/.test(e.code)) this.setCat(CATS[Number(e.code.slice(5)) - 1]);
    else return;
    e.preventDefault();
  };

  /** Pad: a grid cursor on the build's top surface. */
  private padGhost(): void {
    const d = partDef(this.partId);
    if (!d) return;
    const ext = rotExtents(d.size, isWheelish(d) ? 0 : this.rot);
    const x0 = Math.round(this.cursor.x - ext[0] / 2), z0 = Math.round(this.cursor.z - ext[2] / 2);
    let top = 0;
    for (const p of this.placed) {
      if (p.min[0] >= x0 + ext[0] || x0 >= p.min[0] + p.ext[0] || p.min[2] >= z0 + ext[2] || z0 >= p.min[2] + p.ext[2]) continue;
      top = Math.max(top, p.min[1] + p.ext[1]);
    }
    this.ghost = { min: [x0, top, z0], ext, ok: true, why: '' };
    this.refreshGhost();
  }

  update(dt: number): void {
    if (!this.active) return;
    this.pollPad(dt);
  }

  private pollPad(dt: number): void {
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : null;
    let gp: Gamepad | null = null;
    if (pads) for (const p of pads) if (p && p.connected) (gp = gp ?? p);
    if (!gp) return;
    const b = (i: number) => !!gp!.buttons[i]?.pressed;
    const edge = (i: number) => {
      const now = b(i);
      const was = this.padPrev[i] ?? false;
      this.padPrev[i] = now;
      return now && !was;
    };
    const ax = gp.axes[0] ?? 0, ay = gp.axes[1] ?? 0, rx = gp.axes[2] ?? 0, ry = gp.axes[3] ?? 0;
    if (Math.abs(rx) > 0.2 || Math.abs(ry) > 0.2) this.host?.orbitBy(-rx * 2.2 * dt, ry * 1.4 * dt);
    this.padRep -= dt;
    if ((Math.abs(ax) > 0.5 || Math.abs(ay) > 0.5) && this.padRep <= 0) {
      this.padRep = 0.11;
      // move along the camera's view on the grid (stick up = away from the camera)
      const cam = this.host?.camera;
      let fx = 0, fz = 1;
      if (cam) {
        const f = new THREE.Vector3();
        cam.getWorldDirection(f);
        this.group.updateWorldMatrix(true, false);
        f.transformDirection(_inv.copy(this.group.matrixWorld).invert());
        const l = len2(f.x, f.z) || 1;
        fx = f.x / l;
        fz = f.z / l;
      }
      const sx = Math.abs(ax) > 0.5 ? Math.sign(ax) : 0, sy = Math.abs(ay) > 0.5 ? -Math.sign(ay) : 0;
      // right = forward × up
      const mx = fx * sy - fz * sx, mz = fz * sy + fx * sx;
      if (Math.abs(mx) >= Math.abs(mz)) this.cursor.x += Math.sign(mx);
      else this.cursor.z += Math.sign(mz);
      this.cursor.x = Math.max(-24, Math.min(24, this.cursor.x));
      this.cursor.z = Math.max(-24, Math.min(24, this.cursor.z));
      this.padUsed = true;
      this.padGhost();
    }
    const A = edge(0), B = edge(1), X = edge(2), Y = edge(3), LB = edge(4), RB = edge(5), L = edge(14), R = edge(15);
    if (A) {
      if (!this.padUsed || !this.ghost) this.padGhost();
      this.padUsed = true;
      if (this.ghost) this.place(this.ghost);
      this.padGhost();
    }
    if (B && this.ghost) {
      // the top part under the cursor
      let bi = -1, top = -Infinity;
      for (let i = 0; i < this.placed.length; i++) {
        const p = this.placed[i];
        if (this.cursor.x < p.min[0] || this.cursor.x >= p.min[0] + p.ext[0] || this.cursor.z < p.min[2] || this.cursor.z >= p.min[2] + p.ext[2]) continue;
        if (p.min[1] + p.ext[1] > top) (top = p.min[1] + p.ext[1]), (bi = i);
      }
      if (bi >= 0) this.removeAt(this.placed[bi].src);
      this.padGhost();
    }
    if (X) {
      this.rotate(false);
      this.padGhost();
    }
    if (Y) this.toggleMirror();
    if (LB || RB) this.setCat(CATS[(CATS.indexOf(this.cat) + (RB ? 1 : CATS.length - 1)) % CATS.length]);
    if (L || R) {
      const list = PARTS.filter((p) => p.cat === this.cat);
      const i = list.findIndex((p) => p.id === this.partId);
      const n = list[(i + (R ? 1 : list.length - 1)) % list.length];
      if (n) this.pick(n.id);
      this.padGhost();
    }
  }

  dispose(): void {
    this.activate(false, null);
    this.preview?.dispose();
    this.grid.geometry.dispose();
    (this.grid.material as THREE.Material).dispose();
    this.axis.geometry.dispose();
    (this.axis.material as THREE.Material).dispose();
    this.floatLines.geometry.dispose();
    (this.floatLines.material as THREE.Material).dispose();
    this.ghostMat.dispose();
    this.hud?.remove();
  }
}
