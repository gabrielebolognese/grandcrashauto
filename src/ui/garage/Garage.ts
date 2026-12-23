import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { CarModelInfo, CarVisual, GameContext, IGarage } from '../../game/contracts';
import { cloneBuild, stockBuild, PAINT_FINISHES, type CarBuild, type CarModelId, type PaintFinish } from '../../vehicle/CarBuild';
import { randomizeBuild } from '../../vehicle/customization/randomize';
import { decodeShareCode, encodeShareCode, quantizeBuild, runShareSelfTest, sameBuild, shareLink } from '../../vehicle/customization/shareCode';
import { GarageOrbit } from './GarageOrbit';
import { GarageScene } from './GarageScene';
import { GarageUI, type FleetCard, type GarageHost, type UISound } from './GarageUI';
import { createFleetPreview, type FleetPreviewVisual } from './FleetPreview';
import type { MountLoadout, MountPreset, MountSlot } from '../../features/mounts/types';

/**
 * Garage (spec §7, owner: garage): studio scene + orbit camera + customization UI + save slots + share codes.
 * open(): swaps the engine view to the garage scene and shows the DOM; close(): restores the world view and hides it.
 * Every change is previewed live (applied once per frame) and auto-saved to save.data.garage.current.
 */
export class Garage implements IGarage, GarageHost {
  readonly name = 'garage';
  readonly ready = true;
  isOpen = false;

  private build: CarBuild = stockBuild('coupe');
  private scene3d: GarageScene | null = null;
  private orbit: GarageOrbit | null = null;
  private ui: GarageUI | null = null;
  private visual: CarVisual | null = null;
  private visualModel: CarModelId | null = null;
  private appliedKey = '';
  private dirty = false;
  private spin = 0;
  private prevRenderScale = 1;
  private prevExposure = 1;
  private insetsDirty = true;
  /** S04: opened from a showroom door (drive out of it) / the fleet vehicle picked on the Showroom tab. */
  private showroom: { name: string; site: number } | null = null;
  private fleetSel: { defId: string; color: string; scale: number; finish: string } | null = null;
  private fleetVis: FleetPreviewVisual | null = null;
  /** S04: V08 preset bolted on when driving out of a showroom (null = keep the vehicle's saved loadout). */
  private mountSel: string | null = null;
  private pendingTab = false;
  /** T6-N15: the Junkworks tab is open (the studio runs on the turntable, DRIVE drives the build). */
  private junkOn = false;
  /** T6-N09: "Factory order" mode (opened from the gigafactory): Drive = send this build / the Showroom pick to the line. */
  private factory: ((o: { build: CarBuild; defId?: string; color?: string } | null) => void) | null = null;

  constructor(private ctx: GameContext) {}

  get models(): CarModelInfo[] {
    return this.ctx.cars.models;
  }

  init(): void {
    this.handleUrlShareCode();
    this.scene3d = new GarageScene(this.ctx.engine.renderer);
    this.ui = new GarageUI(this);
    this.orbit = new GarageOrbit(this.scene3d.camera, this.ui.stage, () => this.ui?.hideHint());
    this.scene3d.compile();
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('resize', this.onResize);
    window.visualViewport?.addEventListener('resize', this.onResize);
    this.ctx.events.on('qualityChanged', () => {
      if (this.isOpen) this.applyQuality();
    });
    if (this.ctx.debug) {
      const w = window as unknown as Record<string, unknown>;
      w.__shareTest = (n?: number) => runShareSelfTest(n ?? 200);
      w.__garage = this;
    }
  }

  // ───────────────────────────── IGarage ─────────────────────────────
  open(): void {
    if (this.isOpen || !this.scene3d || !this.ui || !this.orbit) return;
    this.isOpen = true;
    const { engine } = this.ctx;
    this.build = quantizeBuild(this.ctx.save.data.garage.current);
    this.applyQuality();
    this.syncVisual(false);
    engine.setView({ scene: this.scene3d.scene, camera: this.scene3d.camera });
    // The garage is a still scene: render it crisp (up to the player's render-scale cap), restore on close.
    this.prevRenderScale = engine.getRenderScale();
    engine.setRenderScale(Math.max(this.prevRenderScale, Math.min(1, this.ctx.settings.values.renderScale ?? 1)));
    this.prevExposure = engine.renderer.toneMappingExposure;
    engine.renderer.toneMappingExposure = CONFIG.garage.exposure;
    this.ui.show();
    if (this.pendingTab) {
      this.pendingTab = false;
      this.ui.selectTab('showroom', false);
    }
    this.ui.refresh(this.build);
    if (this.ui.activeTab === 'junk') this.junkTab(true); // T6-N15: reopened on the Junkworks tab
    this.updateInsets();
    this.orbit.setEnabled(true);
    this.orbit.frame(this.scene3d.carSize, this.scene3d.carCenterY, true);
    this.orbit.intro();
    this.spin = CONFIG.garage.turntableSpeed;
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.factory = null;
    this.showroom = null;
    this.fleetSel = null; // next open: the hero car (the preview goes on the next sync)
    this.mountSel = null;
    this.mounts?.garagePreview(null, null, '#ffffff');
    this.junk?.activate(false, null); // T6-N15
    this.ui?.setShowroom(null);
    this.orbit?.setEnabled(false);
    this.ui?.hide();
    this.ctx.engine.setView(null);
    this.ctx.engine.setRenderScale(this.prevRenderScale);
    this.ctx.engine.renderer.toneMappingExposure = this.prevExposure;
    this.ctx.save.update((d) => (d.garage.current = cloneBuild(this.build)));
  }

  update(dt: number): void {
    if (!this.isOpen || !this.scene3d || !this.orbit) return;
    if (this.dirty) {
      this.dirty = false;
      this.syncVisual(true);
    }
    if (this.insetsDirty) this.updateInsets();
    this.orbit.update(dt);
    const cfg = CONFIG.garage;
    const want = this.junkOn || this.orbit.interacting || this.orbit.idle < cfg.idleResume ? 0 : cfg.turntableSpeed; // T6-N15: the studio holds still
    if (this.junkOn) this.junk?.update(dt);
    this.spin += (want - this.spin) * (1 - Math.exp(-dt * (want > this.spin ? 0.9 : 7)));
    this.ctx.engine.renderer.toneMappingExposure = CONFIG.garage.exposure;
    this.scene3d.update(dt, this.spin);
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKey);
    window.removeEventListener('resize', this.onResize);
    window.visualViewport?.removeEventListener('resize', this.onResize);
    this.visual?.dispose();
    this.visual = null;
    this.fleetVis?.dispose();
    this.fleetVis = null;
    this.scene3d?.dispose();
    this.ui?.dispose();
  }

  // ───────────────────────────── GarageHost (called by the UI) ─────────────────────────────
  getBuild(): CarBuild {
    return this.build;
  }

  change(fn: (b: CarBuild) => void, sound: UISound | null = null): void {
    const next = cloneBuild(this.build);
    fn(next);
    const q = quantizeBuild(next);
    if (JSON.stringify(q) === JSON.stringify(this.build)) {
      this.ui?.refresh(this.build);
      return;
    }
    this.build = q;
    this.dirty = true;
    if (sound) this.sound(sound);
    this.ui?.refresh(this.build);
    this.ctx.save.update((d) => (d.garage.current = cloneBuild(this.build)));
  }

  setModel(id: CarModelId): void {
    // An untouched stock car switches to the new model's stock look; a customized one keeps its customization.
    const wasStock = sameBuild(this.build, stockBuild(this.build.model));
    this.change((b) => {
      if (wasStock) Object.assign(b, stockBuild(id));
      else b.model = id;
    }, 'click');
  }

  drive(): void {
    if (this.junkOn && this.junk) {
      // T6-N15: DRIVE on the Junkworks tab drives the machine on the turntable
      this.junk.drive();
      return;
    }
    this.sound('confirm');
    const b = cloneBuild(this.build);
    this.ctx.save.update((d) => (d.garage.current = cloneBuild(b)));
    if (this.factory) {
      // T6-N09: the order goes to the gigafactory's line
      const cb = this.factory;
      const f = this.fleetSel;
      this.factory = null;
      cb({ build: b, defId: f?.defId, color: f?.color });
      return;
    }
    const rooms = this.ctx.showrooms;
    const f = this.fleetSel;
    // S04: a fleet vehicle (or any car picked in a showroom) rolls out of the showroom's service door
    const mounts = this.mountSel;
    if (rooms && f) rooms.driveOut({ defId: f.defId, color: f.color, scale: f.scale, finish: f.finish, mounts });
    else if (rooms && (this.showroom || mounts)) rooms.driveOut({ build: b, mounts });
    else this.ctx.game.driveFromGarage(b);
  }

  back(): void {
    this.sound('back');
    if (this.factory) {
      const cb = this.factory;
      this.factory = null;
      cb(null);
      return;
    }
    // S04: leaving a showroom puts you back at its door in your car
    if (this.showroom && this.ctx.showrooms) this.ctx.showrooms.driveOut({ build: cloneBuild(this.build) });
    else this.ctx.game.toMainMenu();
  }

  // ───────────────────────────── S04 showroom ─────────────────────────────
  openShowroom(o: { name: string; site: number }): void {
    if (this.isOpen) {
      this.showroom = o;
      this.ui?.selectTab('showroom', false);
      this.ui?.setShowroom(o.name);
      return;
    }
    this.pendingTab = true;
    this.ctx.game.openGarage();
    this.showroom = o;
    this.ui?.setShowroom(o.name);
  }

  /** T6-N09 · the gigafactory's LINE ORDER: the garage (the current build is the template); Drive confirms, Back cancels. */
  openFactoryOrder(cb: (o: { build: CarBuild; defId?: string; color?: string } | null) => void): void {
    if (!this.isOpen) this.ctx.game.openGarage();
    this.factory = cb;
    this.ui?.setShowroom('Factory order');
  }

  mountPick(): string | null {
    return this.mountSel;
  }

  setMount(m: string | null): void {
    this.mountSel = m;
    this.sound('click');
    this.ui?.refresh(this.build);
  }

  showroomName(): string | null {
    return this.showroom?.name ?? null;
  }

  fleetCards(): FleetCard[] {
    const f = this.ctx.fleet;
    if (!f) return [];
    return f.defs
      .filter((d) => !d.hidden && d.cls !== 'trailer' && d.cls !== 'machine')
      .map((d) => ({ id: d.id, name: d.name, brand: d.brand, cls: d.cls, icon: d.icon, topKmh: d.engine.topKmh, mass: d.mass, color: d.body.palette[0] ?? '#ff7a6b' }));
  }

  fleetPick(): { defId: string; color: string; scale: number; finish: string } | null {
    return this.fleetSel;
  }

  pickFleet(defId: string): void {
    const def = this.ctx.fleet?.def(defId);
    if (!def) return;
    const prev = this.fleetSel;
    this.fleetSel = { defId, color: prev?.color ?? def.body.palette[0] ?? '#ff7a6b', scale: prev?.scale ?? 1, finish: prev?.finish ?? 'stock' };
    this.sound('click');
    this.dirty = true;
    this.ui?.refresh(this.build);
  }

  setFleet(o: { color?: string; scale?: number; finish?: string }): void {
    const f = this.fleetSel;
    if (!f) return;
    if (o.color) f.color = o.color;
    if (o.finish) f.finish = o.finish;
    if (o.scale !== undefined) f.scale = Math.min(4, Math.max(0.5, o.scale));
    this.dirty = true;
    this.ui?.refresh(this.build);
  }

  /** Back to the hero car (any hero tab, a hero card). */
  leaveFleet(): void {
    if (!this.fleetSel) return;
    this.fleetSel = null;
    this.dirty = true;
    this.ui?.refresh(this.build);
  }

  /** Agent: `showroom pick <id> [color #hex] [size s] [finish f]`. */
  showroomPick(id: string, color?: string, scale?: number, mounts?: string, finish?: string): string {
    if (mounts) this.mountSel = mounts === 'keep' ? null : mounts;
    if (!this.isOpen) return 'error: the garage is not open';
    const hero = this.models.find((m) => m.id === id || m.name.toLowerCase() === id);
    if (hero) {
      this.leaveFleet();
      if (this.build.model !== hero.id) this.setModel(hero.id);
      if (color) this.change((b) => (b.paint.color = color), 'click');
      const hf = finish === 'shift' || finish === 'chrome' ? (finish === 'chrome' ? 'metallic' : 'shift') : finish;
      if (hf && hf !== 'stock' && (PAINT_FINISHES as readonly string[]).includes(hf)) this.change((b) => (b.paint.finish = hf as PaintFinish), 'click');
      this.ui?.refresh(this.build);
      return `picked ${hero.name}${color ? ` in ${color}` : ''}${hf ? ` (${hf})` : ''}`;
    }
    const def = this.ctx.fleet?.def(id);
    if (!def) return `error: no vehicle "${id}" (try: ${this.fleetCards().slice(0, 12).map((c) => c.id).join(', ')}, …)`;
    this.pickFleet(def.id);
    this.setFleet({ color, scale, finish });
    this.syncVisual(true);
    this.dirty = false;
    const f = this.fleetSel!;
    return `picked ${def.name} in ${f.color}${f.finish !== 'stock' ? ` ${f.finish}` : ''} at ×${f.scale}`;
  }

  randomize(): void {
    this.change((b) => Object.assign(b, randomizeBuild(b)), 'confirm');
    this.scene3d?.pulse(1);
  }

  stock(): void {
    const s = stockBuild(this.build.model);
    if (sameBuild(s, this.build)) {
      this.sound('click');
      return;
    }
    this.change((b) => Object.assign(b, s), 'confirm');
    this.scene3d?.pulse(0.8);
    this.toast('Back to stock');
  }

  slots(): (CarBuild | null)[] {
    return this.ctx.save.data.garage.slots;
  }

  saveSlot(i: number): void {
    this.ctx.save.update((d) => (d.garage.slots[i] = cloneBuild(this.build)));
    this.ctx.save.flush();
    this.sound('confirm');
    this.toast(`Saved to slot ${i + 1}`);
    this.ui?.refresh(this.build);
  }

  loadSlot(i: number): void {
    const s = this.slots()[i];
    if (!s) return;
    this.change((b) => Object.assign(b, quantizeBuild(s)), 'confirm');
    this.scene3d?.pulse(1);
    this.toast(`Loaded slot ${i + 1}`);
  }

  clearSlot(i: number): void {
    this.ctx.save.update((d) => (d.garage.slots[i] = null));
    this.ctx.save.flush();
    this.sound('back');
    this.ui?.refresh(this.build);
  }

  shareCode(): string {
    return encodeShareCode(this.build);
  }

  shareLinkText(): string {
    return shareLink(this.build);
  }

  async copyLink(): Promise<boolean> {
    const ok = await copyText(this.shareLinkText());
    this.sound(ok ? 'confirm' : 'back');
    if (ok) this.toast('Link copied — share your car!');
    return ok;
  }

  loadCode(text: string): boolean {
    const b = decodeShareCode(text);
    if (!b) {
      this.sound('back');
      this.toast("That code doesn't look right");
      return false;
    }
    this.change((x) => Object.assign(x, b), 'confirm');
    this.scene3d?.pulse(1);
    this.toast('Shared car loaded');
    return true;
  }

  sound(kind: UISound): void {
    try {
      this.ctx.audio.ui(kind);
    } catch {
      /* audio is optional */
    }
  }

  speedUnit(): 'kmh' | 'mph' {
    return this.ctx.settings.values.units === 'mph' ? 'mph' : 'kmh';
  }

  layoutChanged(): void {
    this.insetsDirty = true;
  }

  // ───────────────────────────── internals ─────────────────────────────
  private toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 1800 });
  }

  private applyQuality(): void {
    const level = this.ctx.quality.level;
    this.scene3d?.setReflections(level !== 'low', level === 'high');
  }

  private updateInsets(): void {
    if (!this.ui || !this.orbit) return;
    const { top, bottom } = this.ui.getInsets();
    this.orbit.setViewInsets(top, bottom);
    this.insetsDirty = false;
  }

  /** Create / update the preview car for the current build. */
  private syncVisual(animate: boolean): void {
    const scene = this.scene3d;
    if (!scene) return;
    if (this.syncFleet(scene, animate)) {
      this.syncMounts();
      return;
    }
    const b = this.build;
    const key = `${b.model}|${b.wheels.size}|${b.wheels.tyre}|${b.kit.spoiler}|${b.kit.splitter}|${b.kit.skirts}|${b.kit.scoop}`;
    try {
      if (!this.visual || this.visualModel !== b.model) {
        const old = this.visual;
        const v = this.ctx.cars.create(cloneBuild(b), { lod: 'high' });
        scene.setCar(v, animate);
        this.visual = v;
        this.visualModel = b.model;
        if (old) {
          try {
            old.dispose();
          } catch (err) {
            reportError('[garage] dispose of previous car failed', err);
          }
        }
        this.orbit?.frame(scene.carSize, scene.carCenterY, !old);
      } else {
        this.visual.applyBuild(cloneBuild(b));
        if (key !== this.appliedKey) {
          scene.refreshCar();
          this.orbit?.frame(scene.carSize, scene.carCenterY, false);
        }
        if (animate) scene.pulse(0.35);
      }
      this.appliedKey = key;
      scene.applyStance(b);
      this.visual.setLights({ brake: false, reverse: false, headlights: true, underglow: b.extras.underglow !== null });
      scene.setAccent(b.extras.underglow ?? '#ff8a7a');
    } catch (err) {
      reportError('[garage] car preview failed', err);
    }
    this.syncMounts();
  }

  // ───────────────────────────── T6-N15 Junkworks tab ─────────────────────────────
  private get junk() {
    return this.ctx.features.junkworks?.studio ?? null;
  }

  junkPage(el: HTMLElement): void {
    this.junk?.mountPage(el);
  }

  junkTab(on: boolean): void {
    this.junkOn = on;
    const s = this.junk;
    const sc = this.scene3d, orbit = this.orbit, ui = this.ui;
    if (!s || !sc || !orbit || !ui) return;
    if (!on || !this.isOpen) {
      s.activate(false, null);
      return;
    }
    s.activate(true, {
      mount: sc.carMount,
      camera: sc.camera,
      stage: ui.stage,
      root: ui.root,
      showCar: (show) => {
        if (sc.visual) sc.visual.root.visible = show;
      },
      frame: (size, cy, reset) => orbit.frame(size, cy, reset),
      orbitBy: (dy, dp) => {
        orbit.yaw += dy;
        orbit.pitch += dp;
        orbit.idle = 0;
      },
      pulse: () => sc.pulse(),
    });
  }

  // ───────────────────────────── V08 Weapons tab (the garage car's weapon mounts) ─────────────────────────────
  private get mounts() {
    return this.ctx.features.mounts ?? null;
  }

  /** The hero car's hardware on the turntable (none while a fleet vehicle is shown or the garage is closed). */
  private syncMounts(): void {
    const m = this.mounts;
    if (!m) return;
    try {
      const show = this.isOpen && !this.fleetSel && this.visual ? this.visual : null;
      m.garagePreview(show, show ? m.loadoutFor('car') : null, this.build.paint.color);
    } catch (err) {
      reportError('[garage] weapon mounts preview failed', err);
    }
  }

  weaponLoadout(): Readonly<MountLoadout> | null {
    return this.mounts?.loadoutFor('car') ?? null;
  }

  weaponPreset(): string {
    const m = this.mounts;
    if (!m) return 'none';
    const L = m.loadoutFor('car');
    if (!L.hubs && !L.armour && L.roof === 'none' && L.hood === 'none' && L.rear === 'none' && L.front === 'none') return 'none';
    for (const name of ['interceptor', 'wasteland', 'artillery', 'sentinel'] as MountPreset[]) {
      const P = m.presetLoadout(name);
      if (P && P.roof === L.roof && P.hood === L.hood && P.rear === L.rear && P.front === L.front && P.hubs === L.hubs && P.armour === L.armour) return name;
    }
    return 'custom';
  }

  setWeaponPreset(name: string): void {
    const m = this.mounts;
    if (!m) return;
    const bare: MountLoadout = { roof: 'none', hood: 'none', rear: 'none', front: 'none', deck: 'none', hubs: false, armour: false, auto: false };
    const L = name === 'none' ? bare : m.presetLoadout(name as MountPreset);
    if (!L) return;
    m.setLoadoutFor('car', L);
    this.weaponChanged(name === 'none' ? 'toggle' : 'click');
  }

  setWeaponSlot(slot: string, value: string | boolean): void {
    const m = this.mounts;
    if (!m) return;
    const r = m.withSlot(m.loadoutFor('car'), slot as MountSlot, value);
    if (!r) return;
    m.setLoadoutFor('car', r.L, r.first);
    this.weaponChanged('click');
  }

  private weaponChanged(sound: UISound): void {
    this.sound(sound);
    this.syncMounts();
    this.scene3d?.pulse(0.5);
    this.ui?.refresh(this.build);
  }

  /** S04: the picked fleet vehicle on the turntable (true = handled; false = the hero car path runs). */
  private syncFleet(scene: GarageScene, animate: boolean): boolean {
    const f = this.fleetSel;
    const fleet = this.ctx.fleet;
    if (!f || !fleet) {
      if (this.fleetVis) {
        // back to the hero car: drop the preview, force a fresh hero visual
        const old = this.fleetVis;
        this.fleetVis = null;
        scene.setCar(null, false);
        old.dispose();
        this.visual?.dispose();
        this.visual = null;
        this.visualModel = null;
      }
      return false;
    }
    try {
      const def = fleet.def(f.defId);
      if (!def) return false;
      if (!this.fleetVis || this.fleetVis.defId !== f.defId) {
        const v = createFleetPreview(fleet, def, f.color, f.scale);
        v.setFinish(f.finish);
        const old = this.fleetVis;
        scene.setCar(v, animate);
        this.fleetVis = v;
        old?.dispose();
        if (this.visual) {
          this.visual.dispose();
          this.visual = null;
          this.visualModel = null;
        }
        this.orbit?.frame(scene.carSize, scene.carCenterY, false);
      } else {
        this.fleetVis.setColor(f.color);
        this.fleetVis.setFinish(f.finish);
        const was = scene.carSize.z;
        this.fleetVis.setScale(f.scale);
        scene.refreshCar();
        if (Math.abs(scene.carSize.z - was) > 0.01) this.orbit?.frame(scene.carSize, scene.carCenterY, false);
        if (animate) scene.pulse(0.35);
      }
      scene.setAccent(f.color);
    } catch (err) {
      reportError('[garage] fleet preview failed', err);
    }
    return true;
  }

  /** `?car=CODE` in the URL → becomes the current car; the param is removed from the address bar. */
  private handleUrlShareCode(): void {
    let params: URLSearchParams;
    try {
      params = new URLSearchParams(location.search);
    } catch {
      return;
    }
    const code = params.get('car');
    if (code === null) return;
    const b = decodeShareCode(code);
    params.delete('car');
    try {
      const qs = params.toString().replace(/=(&|$)/g, '$1');
      history.replaceState(history.state, '', `${location.pathname}${qs ? '?' + qs : ''}${location.hash}`);
    } catch {
      /* ignore (sandboxed iframes) */
    }
    if (b) {
      this.ctx.save.update((d) => (d.garage.current = cloneBuild(b)));
      this.announce('Shared car loaded');
    } else this.announce("That share link didn't work");
  }

  /** Toast once the player can see it (after the title screen). */
  private announce(text: string): void {
    const visible = (s: string) => s === 'menu' || s === 'driving' || s === 'garage';
    if (visible(this.ctx.game.state)) {
      this.ctx.events.emit('toast', { text, ms: 2600 });
      return;
    }
    const off = this.ctx.events.on('stateChanged', ({ to }) => {
      if (!visible(to)) return;
      off();
      window.setTimeout(() => this.ctx.events.emit('toast', { text, ms: 2600 }), 300);
    });
  }

  private onKey = (e: KeyboardEvent): void => {
    if (!this.isOpen) return;
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    if (e.key === 'Escape') {
      if (typing) t!.blur();
      else this.back();
      e.preventDefault();
    }
  };

  private onResize = (): void => {
    this.insetsDirty = true;
  };
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
