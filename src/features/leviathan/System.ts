import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from '../../terrain/gen/water';
import type { TargetSource, WeaponTarget } from '../weapons/types';
import { Ashore } from './Ashore';
import { LevCam } from './Cam';
import { LCFG } from './config';
import { Foam } from './Foam';
import { Craft, type CraftHost } from './Leviathan';
import { LevSound } from './sound';
import { LEV_CAMS, type LevCamMode, type LeviathanApi } from './types';
import { Wake } from './Wake';
import { LevWeapons, type LevWeaponHost } from './weapons';
import type { WigEvent } from './Wig';

/**
 * T7-N07 · LEVIATHAN: the system (feature `leviathan`, postVehicle; its camera = helper feature `leviathancam`,
 * postCamera −2). Player mode 'wig' (Become ▸ Planes ▸ Leviathan), the player's craft + retired hulks (exited / wrecked,
 * kept while their pieces live), 0–2 AI patrols on the outer sea + the beach assault, the shared foam / trench / wake
 * machinery, X01 weapons (cannon + sea-skimmers), the five cameras, the HUD and the synth.
 */

const DEG = Math.PI / 180;
const MODES = ['wig'] as const;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const WI: WaterInfo = newWaterInfo();
const AHEAD = [700, 1300, 2000];

interface Ai {
  craft: Craft;
  mode: 'patrol' | 'assault';
  /** ABSOLUTE aim (assault) */
  ax: number;
  az: number;
  brainT: number;
  wantYaw: number;
  /** seconds since it beached / wrecked */
  doneT: number;
  target: WeaponTarget;
}

export class LeviathanSystem implements FeatureSystem, LeviathanApi, CraftHost, LevWeaponHost {
  readonly name = 'leviathan';
  readonly foam: Foam;
  readonly ashore: Ashore;
  readonly wake: Wake;
  readonly cam: LevCam;
  readonly sound: LevSound;
  readonly weapons: LevWeapons;
  readonly mobile: boolean;
  player: Craft | null = null;
  private retired: Craft[] = [];
  readonly ais: Ai[] = [];
  private aiOff = false;
  private aiT = 3;
  private playable: Playable | null = null;
  private pending: { ax: number; az: number; yaw?: number; speed?: number } | null = null;
  private readonly focusV = new THREE.Vector3();
  private offs: (() => void)[] = [];
  private rigMode = '';
  private touchUp = false;
  private touchDown = false;
  private touchBlow = false;
  private holds: { owner: string; t: number }[] = [];
  /** beach mode: ABSOLUTE aim point (NaN = off) */
  private beachAx = NaN;
  private beachAz = NaN;
  beachName = '';
  /** autopilot heading (rad yaw, NaN = off) and height (m, NaN = off) */
  private hdgHold = NaN;
  private hHold = NaN;
  private liftToast = false;
  private cutT = 0;
  private cutPrev: LevCamMode = 'chase';
  private lastToastM = 0;
  /** player-facing stats */
  slideMetres = 0;
  lastWhy = '';

  constructor(readonly ctx: GameContext) {
    this.mobile = ctx.quality.isMobile;
    this.foam = new Foam(ctx, this.mobile ? Math.round(LCFG.foamCap / 2) : LCFG.foamCap, LCFG.foamLife, 'leviathan');
    this.ashore = new Ashore(ctx);
    this.wake = new Wake(ctx);
    this.cam = new LevCam(ctx);
    this.sound = new LevSound(ctx);
    this.weapons = new LevWeapons(this);

    const inp = ctx.input;
    inp.registerAction('leviathan.salvo', { label: 'Leviathan: SALVO all six sea-skimmers (lock / nearest ship)', keys: ['KeyV'], pad: ['SPECIAL1'], touch: 'r4', modes: MODES });
    inp.registerAction('leviathan.beach', { label: 'Leviathan: BEACH MODE (aim at the nearest coast and floor it)', keys: ['KeyB'], pad: ['SPECIAL2'], touch: 'r5', modes: MODES });
    const ui = ctx.ui;
    ui.addButton({ id: 'leviathan.climb', slot: 'r1', label: 'CLIMB', icon: '▲', modes: MODES, onHold: (d) => (this.touchUp = d) });
    ui.addButton({ id: 'leviathan.dive', slot: 'r2', label: 'DIVE', icon: '▼', modes: MODES, onHold: (d) => (this.touchDown = d) });
    ui.addButton({ id: 'leviathan.blow', slot: 'r3', label: 'BLOW', icon: '≋', modes: MODES, onHold: (d) => (this.touchBlow = d), active: () => (this.player?.sim.blow ?? 0) > 0.5 });
    ui.addButton({ id: 'leviathan.salvo', slot: 'r4', label: 'SALVO', icon: '🚀', modes: MODES, action: 'leviathan.salvo', active: () => this.weapons.inFlight > 0 });
    ui.addButton({ id: 'leviathan.beach', slot: 'r5', label: 'BEACH ⤴', icon: '🏖', modes: MODES, action: 'leviathan.beach', active: () => this.beachAx === this.beachAx });
    ui.setModeCard('wig', () => {
      const c = this.player;
      if (!c) return null;
      const s = c.sim;
      const st = s.state === 'cushion' ? `CUSHION ${s.h.toFixed(1)} m` : s.state === 'air' ? `AIR ${Math.round(s.h)} m · HEAVY` : s.state === 'slide' ? `ASHORE · ${Math.round(s.slideM)} m` : s.state.toUpperCase();
      return {
        big: `${Math.round(s.speed * 3.6)}`,
        unit: 'km/h',
        line: `${st} · THR ${Math.round(this.player!.ctl.throttle * 100)}%${s.blow > 0.3 ? ' · BLOW' : ''}${this.beachAx === this.beachAx ? ' · BEACH' : ''}`,
        meter: Math.max(0, Math.min(1, s.cushion)),
      };
    });
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.player?.shift(delta.x, delta.z);
        for (const c of this.retired) c.shift(delta.x, delta.z);
        for (const a of this.ais) a.craft.shift(delta.x, delta.z);
        this.cam.shift(delta.x, delta.z);
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.cleanup()),
    );
  }

  init(): void {
    this.ashore.init();
    this.foam.attach();
    warmMaterials(this.ctx, [{ material: libMaterial('vc.glossy', this.ctx), shadow: true }, { material: this.foam.material }, { material: this.ashore.scar.mesh.material as THREE.Material }]);
    const w = this.ctx.weapons;
    if (w) {
      const src: TargetSource = {
        id: 'leviathan',
        collect: (center, radius, out) => {
          for (const a of this.ais) {
            if (a.craft.wrecked || a.craft.removed) continue;
            const t = a.target;
            t.pos.copy(a.craft.sim.pos);
            t.vel.copy(a.craft.sim.vel);
            if (t.pos.distanceToSquared(center) <= radius * radius) out.push(t);
          }
        },
      };
      try {
        w.registerTargetSource(src);
      } catch {
        /* X01 off */
      }
    }
  }

  // ─────────────────────────────── CraftHost / LevWeaponHost ───────────────────────────────
  get hostObject(): THREE.Object3D | null {
    const c = this.player;
    return c && !c.wrecked ? c.model.root : null;
  }

  hostVelocity(out: THREE.Vector3): THREE.Vector3 {
    return this.player ? out.copy(this.player.sim.vel) : out.set(0, 0, 0);
  }

  get hostBody(): import('@dimforge/rapier3d-compat').RigidBody | null {
    return this.player?.body ?? null;
  }

  event(c: Craft, e: WigEvent): void {
    const s = c.sim;
    if (!c.player) {
      if (e === 'cartwheel' && this.camDist(s.pos) < 4000) this.toast(`💥 A Leviathan ${s.why}`, 2200);
      if (e === 'beached' && this.camDist(s.pos) < 4000) this.toast(`🐋 A Leviathan beached itself · ${Math.round(s.slideM)} m of town`, 2600);
      return;
    }
    switch (e) {
      case 'skip':
        if (s.skipN === 1) this.slowmo('leviathan.skip', LCFG.skipSlowmo, LCFG.skipSlowmoS);
        this.cam.shake(0.55);
        this.sound.boom(Math.max(0.4, 1 - (s.skipN - 1) * 0.25));
        this.toast(`🪨 SKIP ×${s.skipN}`, 900);
        break;
      case 'cartwheel':
        this.lastWhy = s.why;
        this.slowmo('leviathan.wreck', 0.3, 2.4);
        this.cam.shake(1);
        this.sound.boom(1);
        this.beachOff();
        this.toast(`💥 The Leviathan ${s.why}! · R = a fresh one · F = swim`, 3600);
        break;
      case 'ashore':
        // the director's cut: a ground camera planted on the shore ahead, letterboxed, then back to your view
        if (this.cam.mode !== 'beach') {
          this.cutPrev = this.cam.mode;
          this.cam.set('beach');
          this.cutT = 4.5;
          this.ctx.ui.setCinematic('leviathan', true);
        }
        this.slowmo('leviathan.ashore', 0.45, 1.0);
        this.cam.shake(0.8);
        this.sound.boom(0.7);
        this.toast('🏖 ASHORE!', 1200);
        break;
      case 'beached': {
        this.slideMetres = s.slideM;
        this.cam.shake(0.4);
        this.sound.groan();
        this.beachOff();
        const m = s.slideM;
        this.toast(`🐋 Leviathan beached · ${m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`} of town`, 4200);
        break;
      }
      case 'liftoff':
        if (!this.liftToast) {
          this.liftToast = true;
          this.toast('⬆ In the cushion · Space climbs out (heavy) · Ctrl dips (skip!)', 2200);
        }
        break;
      case 'slam':
        this.cam.shake(0.35);
        break;
      default:
        break;
    }
  }

  shake(k: number): void {
    this.cam.shake(k);
  }

  private camDist(p: THREE.Vector3): number {
    return this.ctx.engine.camera.position.distanceTo(p);
  }

  toast(text: string, ms = 2000): void {
    if (text) this.ctx.events.emit('toast', { text: text.replace(/^error:\s*/, '⚠ '), ms });
  }

  /** A slow-mo hold for `realS` real seconds. */
  private slowmo(owner: string, scale: number, realS: number): void {
    this.ctx.game.holdTimeScale(owner, scale);
    const h = this.holds.find((x) => x.owner === owner);
    if (h) h.t = realS;
    else this.holds.push({ owner, t: realS });
  }

  // ─────────────────────────────── water search ───────────────────────────────
  /** Water at a LOCAL point: depth (m, 0 = dry) + level. */
  private water(x: number, z: number): WaterInfo {
    const T = this.ctx.terrain as { waterInfo?: (x: number, z: number, out?: WaterInfo) => WaterInfo } | undefined;
    if (T?.waterInfo) return T.waterInfo(x, z, WI);
    const o = this.ctx.origin.offset;
    return waterInfoAbs(x + o.x, z + o.z, WI);
  }

  private deep(x: number, z: number, min: number): boolean {
    const I = this.water(x, z);
    return I.kind !== 'none' && I.kind !== 'river' && I.depth >= min;
  }

  /** Nearest water deep and wide enough for a Leviathan around a LOCAL point (spiral). null = none in reach. */
  findSea(x: number, z: number, reach = 30000, min = 8): { x: number; z: number } | null {
    const ok = (px: number, pz: number) => this.deep(px, pz, min) && this.deep(px + 120, pz, min * 0.5) && this.deep(px - 120, pz, min * 0.5) && this.deep(px, pz + 120, min * 0.5) && this.deep(px, pz - 120, min * 0.5);
    if (ok(x, z)) return { x, z };
    let step = 250;
    for (let r = step; r <= reach; r += step) {
      if (r > 3000) step = 700;
      const n = Math.max(8, Math.ceil((2 * Math.PI * r) / step));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + r * 0.013;
        const px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
        if (ok(px, pz)) return { x: px, z: pz };
      }
    }
    return null;
  }

  /** The heading (yaw) toward the deepest water 1.2 km around a LOCAL point. */
  private openHeading(x: number, z: number, fallback: number): number {
    let best = fallback, bd = -1;
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      let d = 0;
      for (const r of [500, 1200]) {
        const I = this.water(x + Math.sin(a) * r, z + Math.cos(a) * r);
        d += I.kind !== 'none' ? Math.min(60, I.depth) : -100;
      }
      if (d > bd) {
        bd = d;
        best = a;
      }
    }
    return best;
  }

  /** The nearest land along 24 bearings within `reach` m of a LOCAL point → its LOCAL point (null = open sea). */
  private nearestCoast(x: number, z: number, reach = 6000): { x: number; z: number } | null {
    let best: { x: number; z: number } | null = null;
    let bd = Infinity;
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      const sx = Math.sin(a), sz = Math.cos(a);
      for (let r = 150; r <= Math.min(reach, bd); r += 150) {
        const I = this.water(x + sx * r, z + sz * r);
        if (I.kind === 'none' || I.depth < 0.5) {
          if (r < bd) {
            bd = r;
            best = { x: x + sx * r, z: z + sz * r };
          }
          break;
        }
      }
    }
    return best;
  }

  // ─────────────────────────────── the playable ───────────────────────────────
  getPlayable(): Playable {
    if (this.playable) return this.playable;
    const self = this;
    this.playable = {
      id: 'leviathan',
      mode: 'wig',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => self.placeAt(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        const c = self.player;
        if (!c) return null;
        if (c.wrecked) {
          const p = c.pieces.list[0]?.obj.position;
          return p ? self.focusV.copy(p) : self.focusV;
        }
        return self.focusV.copy(c.model.root.position);
      },
      explode: () => {
        const c = self.player;
        if (c && !c.wrecked) c.sim.breakUp('was scuttled');
      },
      reset: () => self.respawn(),
      interact: () => {
        // F: out of the hatch, into the sea (swim) or onto the beach
        void self.ctx.control.become('foot');
        return true;
      },
      get crashed() {
        return !!self.player?.wrecked;
      },
    };
    return this.playable;
  }

  private enter(h: Handoff): void {
    const ctx = this.ctx;
    this.weapons.ensure();
    const o = ctx.origin.offset;
    const P = this.pending;
    this.pending = null;
    let x = P ? P.ax - o.x : h.position.x;
    let z = P ? P.az - o.z : h.position.z;
    let yaw = P?.yaw ?? h.yaw;
    const hv = Math.sqrt(h.velocity.x * h.velocity.x + h.velocity.z * h.velocity.z);
    let speed = P?.speed ?? (h.agl < 60 && hv > 40 ? Math.min(130, hv) : 0);
    if (!this.deep(x, z, 4)) {
      const f = this.findSea(x, z) ?? this.findSea(-o.x, 2600 - o.z, 30000);
      if (f) {
        // started on land: from the nearest sea, facing open water
        x = f.x;
        z = f.z;
        yaw = this.openHeading(x, z, yaw);
        speed = P?.speed ?? 0;
      }
    }
    this.retire();
    const c = new Craft(this, true);
    c.place(x, z, yaw, speed);
    this.player = c;
    this.focusV.copy(c.model.root.position);
    this.liftToast = speed > 40;
    this.beachOff();
    this.hHold = NaN;
    this.hdgHold = NaN;
    this.cam.set('chase');
    this.cam.snap();
    this.rigMode = ctx.cameraRig.mode;
    ctx.weapons?.setLoadout('wig', ['leviathan.cannon', 'leviathan.missile']);
    ctx.events.emit('perf.prewarm', { key: 'became:leviathan' });
    this.toast(speed > 40 ? '🐋 LEVIATHAN · in the cushion · W/S throttle · A/D turn · Ctrl dip = skip · B beach mode · V salvo' : '🐋 LEVIATHAN · hold Shift = PAR BLOW (lifts her out of the water) · W throttle · A/D turn · B beach mode · V salvo', 4500);
  }

  private exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.retire();
    this.ctx.weapons?.trigger(false);
    this.weapons.clearQueue();
    this.beachOff();
    for (const h of this.holds) this.ctx.game.holdTimeScale(h.owner, null);
    this.holds.length = 0;
    return out;
  }

  /** The player's craft becomes a hulk (engines off, drifting / beached / its wreck pieces): kept while near. */
  private retire(): void {
    const c = this.player;
    if (!c) return;
    this.player = null;
    c.ctl.throttle = 0;
    c.ctl.turn = 0;
    c.ctl.climb = 0;
    c.ctl.dive = 0;
    c.ctl.blow = false;
    c.ctl.hHold = NaN;
    this.retired.push(c);
    while (this.retired.length > 3) this.retired.shift()!.remove();
  }

  private handoff(out: Handoff): Handoff {
    const c = this.player;
    if (!c) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    const s = c.sim;
    if (c.wrecked) {
      const p = c.pieces.list[0]?.obj.position ?? s.pos;
      out.position.set(p.x + 20, Math.max(p.y, s.surfY) + 3, p.z + 20);
      out.velocity.set(0, 0, 0);
      out.yaw = s.yaw;
      out.pitch = 0;
      out.agl = 3;
      out.grounded = false;
      return out;
    }
    // on top of the hull behind the cockpit
    s.point(_v.set(0, 7.5, 26), out.position);
    out.velocity.copy(s.vel);
    out.yaw = s.yaw;
    out.pitch = 0;
    out.agl = Math.max(0, out.position.y - s.surfY);
    out.grounded = s.state === 'beached';
    return out;
  }

  private placeAt(h: Handoff): void {
    const c = this.player;
    if (!c) return;
    let x = h.position.x, z = h.position.z, yaw = h.yaw;
    if (!this.deep(x, z, 4)) {
      const f = this.findSea(x, z);
      if (!f) return;
      x = f.x;
      z = f.z;
      yaw = this.openHeading(x, z, yaw);
    }
    if (c.wrecked) {
      this.retire();
      const n = new Craft(this, true);
      this.player = n;
      n.place(x, z, yaw, 0);
    } else c.place(x, z, yaw, 0);
    this.cam.snap();
  }

  /** R: a fresh Leviathan on the nearest sea. */
  private respawn(): void {
    const c = this.player;
    if (!c) return;
    const s = c.sim;
    const p = c.wrecked ? (c.pieces.list[0]?.obj.position ?? s.pos) : s.pos;
    const f = this.deep(p.x, p.z, 4) ? { x: p.x, z: p.z } : this.findSea(p.x, p.z);
    if (!f) return;
    const yaw = this.openHeading(f.x, f.z, s.yaw);
    if (c.wrecked) {
      this.retire();
      const n = new Craft(this, true);
      this.player = n;
      n.place(f.x, f.z, yaw, 0);
    } else c.place(f.x, f.z, yaw, 0);
    this.beachOff();
    this.cam.set('chase');
    this.toast('🐋 A fresh Leviathan on the water · hold Shift to blow', 1600);
  }

  private cleanup(): void {
    for (const c of this.retired) c.remove();
    this.retired.length = 0;
    for (const a of this.ais) a.craft.remove();
    this.ais.length = 0;
    this.ashore.clear();
    this.foam.clear();
  }

  get active(): boolean {
    return this.ctx.game.mode === 'wig' && !!this.player;
  }

  // ─────────────────────────────── API ───────────────────────────────
  async become(at?: { ax: number; az: number; yaw?: number; speed?: number }): Promise<string> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    if (at) this.pending = at;
    else {
      const f = ctx.control.active.focus ?? ctx.engine.camera.position;
      const w = this.findSea(f.x, f.z);
      if (!w) return 'error: no sea within 30 km';
      this.pending = { ax: w.x + o.x, az: w.z + o.z, yaw: this.openHeading(w.x, w.z, 0) };
    }
    if (this.active) {
      const P = this.pending!;
      this.pending = null;
      const c = this.player!;
      const lx = P.ax - o.x, lz = P.az - o.z;
      if (c.wrecked) {
        this.retire();
        const n = new Craft(this, true);
        this.player = n;
        n.place(lx, lz, P.yaw ?? 0, P.speed ?? 0);
      } else c.place(lx, lz, P.yaw ?? c.sim.yaw, P.speed ?? 0);
      this.cam.snap();
      return '🐋 Leviathan moved';
    }
    const rep = await ctx.control.become('leviathan');
    if (rep.startsWith('error')) return rep;
    return '🐋 Leviathan on the water';
  }

  setPending(p: { ax: number; az: number; yaw?: number; speed?: number } | null): void {
    this.pending = p;
  }

  /** Throttle 0..1 (agent). */
  throttle(v: number): string {
    const c = this.player;
    if (!c) return 'error: not in the Leviathan (leviathan here)';
    c.ctl.throttle = Math.max(0, Math.min(1, v));
    return `⚙ throttle ${Math.round(c.ctl.throttle * 100)} %`;
  }

  blow(on: boolean): string {
    if (!this.player) return 'error: not in the Leviathan';
    this.agentBlow = on;
    if (on && this.player.ctl.throttle < 0.9) this.player.ctl.throttle = 1;
    return on ? '≋ PAR BLOW on: the nacelles swing down' : '≋ blow off';
  }
  private agentBlow = false;

  height(m: number): string {
    if (!this.player) return 'error: not in the Leviathan';
    this.hHold = Math.max(2, Math.min(600, m));
    if (this.player.ctl.throttle < 0.7) this.player.ctl.throttle = 0.9;
    return `↕ holding ${Math.round(this.hHold)} m${this.hHold > LCFG.span ? ' (out of the cushion: heavy)' : ''}`;
  }

  heading(yaw: number | null): string {
    if (!this.player) return 'error: not in the Leviathan';
    this.hdgHold = yaw === null ? NaN : yaw;
    return yaw === null ? 'heading free' : `🧭 heading ${Math.round(((180 - (yaw / DEG)) % 360 + 360) % 360)}°`;
  }

  beach(toward?: { ax: number; az: number; name?: string } | null): string {
    const c = this.player;
    if (!c || c.wrecked) return 'error: not in the Leviathan (leviathan here)';
    if (c.sim.state === 'slide' || c.sim.state === 'beached') return 'error: already ashore';
    const o = this.ctx.origin.offset;
    if (toward) {
      this.beachAx = toward.ax;
      this.beachAz = toward.az;
      this.beachName = toward.name ?? 'the target';
    } else {
      const k = this.nearestCoast(c.sim.pos.x, c.sim.pos.z, 12000);
      if (!k) return 'error: no coast within 12 km';
      // aim 1.5 km past the coast point (into the town)
      const dx = k.x - c.sim.pos.x, dz = k.z - c.sim.pos.z;
      const d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      this.beachAx = k.x + (dx / d) * 1500 + o.x;
      this.beachAz = k.z + (dz / d) * 1500 + o.z;
      this.beachName = `the coast ${Math.round(d)} m away`;
    }
    c.ctl.throttle = 1;
    this.hHold = 3;
    this.hdgHold = NaN;
    return `🏖 BEACH MODE → ${this.beachName}: full power, 3 m over the waves`;
  }

  private beachOff(): void {
    if (this.beachAx === this.beachAx) this.hHold = NaN;
    this.beachAx = NaN;
    this.beachAz = NaN;
  }

  skip(): string {
    const c = this.player;
    if (!c || c.wrecked) return 'error: not in the Leviathan';
    const s = c.sim;
    if (s.speed < LCFG.skipV) {
      c.ctl.throttle = 1;
      return `error: too slow to skip (${Math.round(s.speed * 3.6)} km/h, needs 250): full power…`;
    }
    s.forceSkip = true;
    s.skipN = 0;
    s.vel.y = Math.min(s.vel.y, -5);
    s.pitch = Math.min(s.pitch, -3 * DEG);
    return '🪨 skipping stone: nose down…';
  }

  /** Salvo: n at the X01 lock, a ship, or words (a place / 'nearest ship'). */
  salvo(n = 6, words: string[] = []): string {
    const c = this.player;
    if (!c || c.wrecked) return 'error: not in the Leviathan (leviathan here)';
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const lock = ctx.weapons?.lock;
    if (!words.length && lock?.target && lock.locked) return this.weapons.salvo(n, { tgt: lock.target, ax: lock.target.pos.x + o.x, az: lock.target.pos.z + o.z, name: lock.target.label });
    const S = ctx.ships;
    const w = words.filter((x) => x !== 'nearest' && x !== 'ship' && x !== 'the' && x !== 'at');
    if (S && (!w.length || (S.specs as Record<string, unknown>)[w[0]] !== undefined || w[0]?.startsWith('#'))) {
      let best: { id: string; ax: number; az: number; name: string } | null = null;
      if (w[0]?.startsWith('#')) {
        const r = S.get(w[0].slice(1));
        if (r) best = { id: r.id, ax: r.ax, az: r.az, name: r.name };
      } else {
        let bd = LCFG.missileRange * LCFG.missileRange;
        for (const r of S.list()) {
          if (w.length && r.type !== w[0]) continue;
          if (r.state === 'sinking') continue;
          const dx = r.ax - o.x - c.sim.pos.x, dz = r.az - o.z - c.sim.pos.z;
          const d = dx * dx + dz * dz;
          if (d < bd) {
            bd = d;
            best = { id: r.id, ax: r.ax, az: r.az, name: `${r.name} (${(Math.sqrt(d) / 1000).toFixed(1)} km)` };
          }
        }
      }
      if (best) return this.weapons.salvo(n, { ship: best.id, ax: best.ax, az: best.az, name: best.name });
      if (!w.length) return 'error: no ship within 14 km (ship spawn container ahead 6000)';
    }
    const f = ctx.commands?.findTarget?.(words);
    if (f) return this.weapons.salvo(n, { ax: f.x, az: f.z, name: f.name ?? words.join(' ') });
    return `error: no target "${words.join(' ')}"`;
  }

  /** AI: 'patrol' / 'assault' / 'off'. */
  spawnAi(mode: 'patrol' | 'assault' | 'off'): string {
    if (mode === 'off') {
      this.aiOff = true;
      for (const a of this.ais) a.craft.remove();
      this.ais.length = 0;
      return '🐋 AI Leviathans off';
    }
    this.aiOff = false;
    return mode === 'assault' ? this.assault() : this.patrol();
  }

  private aiTarget(c: Craft): WeaponTarget {
    return {
      key: `leviathan:${c.id}`, kind: 'ship', label: 'Leviathan', pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 30, heat: 0.8, stealth: 0,
      alive: () => !c.wrecked && !c.removed,
      refresh: () => {
        const t = this.ais.find((a) => a.craft === c)?.target;
        if (t) {
          t.pos.copy(c.sim.pos);
          t.vel.copy(c.sim.vel);
        }
      },
    };
  }

  private patrol(): string {
    const ctx = this.ctx;
    const f = ctx.control.active.focus ?? ctx.engine.camera.position;
    const R = LCFG.aiPatrolKm * 1000;
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + Math.random() * 0.3;
      const x = f.x + Math.sin(a) * R, z = f.z + Math.cos(a) * R;
      if (!this.deep(x, z, 15) || !this.deep(x + 600, z, 10) || !this.deep(x - 600, z, 10)) continue;
      const c = new Craft(this, false);
      // tangential course
      const yaw = a + Math.PI / 2 * (Math.random() < 0.5 ? 1 : -1);
      c.place(x, z, yaw, 118);
      c.ctl.throttle = 0.88;
      const o = ctx.origin.offset;
      this.ais.push({ craft: c, mode: 'patrol', ax: x + o.x, az: z + o.z, brainT: 0, wantYaw: yaw, doneT: 0, target: this.aiTarget(c) });
      return `🐋 an AI Leviathan patrols ${LCFG.aiPatrolKm} km out (${this.ais.length} now)`;
    }
    return 'error: no open sea 9 km around you';
  }

  /** One comes in from the sea at the nearest coast, toward the camera, and slides ashore. */
  assault(): string {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const f = ctx.control.active.focus ?? cam;
    const sea = this.findSea(f.x, f.z, 30000, 12);
    if (!sea) return 'error: no sea within 30 km';
    // 3.5 km out from that sea point, on the line from you through it
    let dx = sea.x - f.x, dz = sea.z - f.z;
    let d = Math.sqrt(dx * dx + dz * dz);
    if (d < 1) {
      const k = this.nearestCoast(sea.x, sea.z, 8000);
      if (k) {
        dx = sea.x - k.x;
        dz = sea.z - k.z;
        d = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      } else {
        dx = 0;
        dz = 1;
        d = 1;
      }
    }
    let sx = sea.x + (dx / d) * 3500, sz = sea.z + (dz / d) * 3500;
    if (!this.deep(sx, sz, 8)) {
      sx = sea.x + (dx / d) * 1500;
      sz = sea.z + (dz / d) * 1500;
      if (!this.deep(sx, sz, 6)) {
        sx = sea.x;
        sz = sea.z;
      }
    }
    // the oldest assault goes
    const old = this.ais.filter((a) => a.mode === 'assault');
    if (old.length >= 2) {
      old[0].craft.remove();
      this.ais.splice(this.ais.indexOf(old[0]), 1);
    }
    const c = new Craft(this, false);
    const yaw = Math.atan2(f.x - sx, f.z - sz);
    c.place(sx, sz, yaw, 125);
    c.ctl.throttle = 1;
    c.ctl.hHold = 3;
    this.ais.push({ craft: c, mode: 'assault', ax: f.x + o.x, az: f.z + o.z, brainT: 0, wantYaw: yaw, doneT: 0, target: this.aiTarget(c) });
    return `🐋 LEVIATHAN BEACH ASSAULT: one comes in from ${(Math.sqrt((sx - f.x) ** 2 + (sz - f.z) ** 2) / 1000).toFixed(1)} km out, straight at you`;
  }

  /** The craft the camera / AI commands should look at (agent: `leviathan view` on an AI = no). */
  info(): Record<string, unknown> {
    const c = this.player;
    const s = c?.sim;
    return {
      active: this.active,
      speedKmh: s ? Math.round(s.speed * 3.6) : null,
      height: s ? Math.round(s.h * 10) / 10 : null,
      cushion: s ? Math.round(s.cushion * 100) / 100 : null,
      blow: s ? Math.round(s.blow * 100) / 100 : null,
      throttle: c ? Math.round(c.ctl.throttle * 100) / 100 : null,
      state: s ? s.state : null,
      missiles: this.weapons.inFlight,
      fired: this.weapons.fired,
      slideMetres: s ? Math.round(s.state === 'slide' || s.state === 'beached' ? s.slideM : this.slideMetres) : Math.round(this.slideMetres),
      view: this.cam.mode,
      beach: this.beachAx === this.beachAx ? this.beachName : null,
      ais: this.ais.map((a) => ({ mode: a.mode, state: a.craft.sim.state, kmh: Math.round(a.craft.sim.speed * 3.6) })),
      why: this.lastWhy || null,
    };
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    const c = this.player;
    if (c && this.active) c.fixed(dt);
    for (const r of this.retired) r.fixed(dt);
    for (const a of this.ais) a.craft.fixed(dt);
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    const c = this.player;
    if (c && this.active) {
      this.readInput(realDt);
      c.update(dt, alpha);
      if (!c.wrecked) this.focusV.copy(c.model.root.position);
      else {
        const p = c.pieces.list[0]?.obj.position;
        if (p) this.focusV.copy(p);
      }
      this.aimTurret(c);
    } else if (c && ctx.game.mode !== 'wig') this.retire();
    // retired hulks: until their pieces are gone / far away
    const cam = ctx.engine.camera.position;
    for (let i = this.retired.length - 1; i >= 0; i--) {
      const r = this.retired[i];
      r.update(dt, alpha);
      const p = r.wrecked ? r.pieces.list[0]?.obj.position : r.model.root.position;
      if (!p || p.distanceTo(cam) > 4000) {
        r.remove();
        this.retired.splice(i, 1);
      }
    }
    this.updateAi(dt, alpha);
    this.weapons.update();
    this.ashore.flush();
    const s = c?.sim;
    this.sound.update(realDt, this.active && !!s && !c!.wrecked, s?.spool ?? 0, s?.blow ?? 0, s?.speed ?? 0, !!s && s.clear < 0.4 && s.wet, s?.state === 'slide', !!c?.hardGround);
  }

  uiUpdate(realDt: number): void {
    this.foam.update(realDt);
    if (this.cutT > 0) {
      this.cutT -= realDt;
      if (this.cutT <= 0 || !this.active) {
        this.cutT = 0;
        this.ctx.ui.setCinematic('leviathan', false);
        if (this.active && this.cam.mode === 'beach' && this.cutPrev !== 'beach') this.cam.set(this.cutPrev);
      }
    }
    for (let i = this.holds.length - 1; i >= 0; i--) {
      const h = this.holds[i];
      h.t -= realDt;
      if (h.t <= 0) {
        this.ctx.game.holdTimeScale(h.owner, null);
        this.holds.splice(i, 1);
      }
    }
  }

  private readInput(realDt: number): void {
    const c = this.player!;
    const st = this.ctx.input.state;
    const inp = this.ctx.input;
    const ctl = c.ctl;
    // W/S: throttle up / down (held = keeps moving)
    if (Math.abs(st.moveY) > 0.08) ctl.throttle = Math.max(0, Math.min(1, ctl.throttle + st.moveY * 0.55 * realDt));
    const climb = Math.max(st.up || 0, this.touchUp ? 1 : 0);
    const dive = Math.max(st.down || 0, this.touchDown ? 1 : 0);
    if (climb > 0.05 || dive > 0.05) this.hHold = this.beachAx === this.beachAx ? 3 : NaN;
    ctl.climb = climb;
    ctl.dive = dive;
    ctl.blow = !!st.boost || this.touchBlow || this.agentBlow;
    // the PAR blow is a take-off: it brings the fans up to take-off power
    if (ctl.blow && ctl.throttle < 0.9 && c.sim.speed < 60) ctl.throttle = 0.9;
    ctl.hHold = this.hHold;
    let turn = st.moveX || 0;
    const s = c.sim;
    const o = this.ctx.origin.offset;
    // autopilots: beach mode (toward the coast / the place) or a held heading; the stick overrides
    let want = NaN;
    if (this.beachAx === this.beachAx) want = Math.atan2(this.beachAx - o.x - s.pos.x, this.beachAz - o.z - s.pos.z);
    else if (this.hdgHold === this.hdgHold) want = this.hdgHold;
    if (want === want && Math.abs(turn) < 0.2) {
      let e = want - s.yaw;
      e = Math.atan2(Math.sin(e), Math.cos(e));
      turn = Math.max(-1, Math.min(1, -e * 2.2));
    }
    ctl.turn = turn;
    if (inp.pressed('leviathan.salvo')) this.toast(this.salvo(6), 1800);
    if (inp.pressed('leviathan.beach')) {
      if (this.beachAx === this.beachAx) {
        this.beachOff();
        this.toast('🏖 beach mode off', 1000);
      } else this.toast(this.beach(), 2200);
    }
  }

  /** The turret head follows the camera's aim point (root space yaw / pitch). */
  private aimTurret(c: Craft): void {
    if (c.wrecked) return;
    const root = c.model.root;
    _v.copy(this.cam.look).sub(root.position);
    _q.copy(root.quaternion).invert();
    _v.applyQuaternion(_q);
    _w.copy(_v).sub(c.model.turret.position);
    const yaw = Math.atan2(_w.x, _w.z);
    const pitch = Math.atan2(_w.y, Math.sqrt(_w.x * _w.x + _w.z * _w.z));
    c.turretYaw = yaw;
    c.turretPitch = Math.max(-0.1, Math.min(1.2, pitch));
  }

  private updateAi(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    for (let i = this.ais.length - 1; i >= 0; i--) {
      const a = this.ais[i];
      const c = a.craft;
      c.update(dt, alpha);
      const s = c.sim;
      const far = s.pos.distanceTo(cam);
      if (c.wrecked || s.state === 'beached') {
        a.doneT += dt;
        if ((c.wrecked && c.pieces.count === 0 && a.doneT > 5) || a.doneT > 300 || (a.doneT > 60 && far > 3000)) {
          c.remove();
          this.ais.splice(i, 1);
        }
        continue;
      }
      if (far > 22000) {
        c.remove();
        this.ais.splice(i, 1);
        continue;
      }
      a.brainT -= dt;
      if (a.brainT <= 0) {
        a.brainT = 0.5;
        if (a.mode === 'assault') {
          a.wantYaw = Math.atan2(a.ax - o.x - s.pos.x, a.az - o.z - s.pos.z);
          c.ctl.throttle = 1;
        } else {
          // patrol: turn away from land seen ahead
          const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
          let land = false;
          for (const r of AHEAD) if (!this.deep(s.pos.x + fx * r, s.pos.z + fz * r, 6)) land = true;
          if (land) {
            const l = this.deep(s.pos.x + Math.sin(s.yaw + 1.1) * 1200, s.pos.z + Math.cos(s.yaw + 1.1) * 1200, 6);
            a.wantYaw = s.yaw + (l ? 1.1 : -1.1);
          } else if (Math.random() < 0.05) a.wantYaw = s.yaw + (Math.random() - 0.5) * 0.8;
          c.ctl.throttle = 0.88;
        }
      }
      let e = a.wantYaw - s.yaw;
      e = Math.atan2(Math.sin(e), Math.cos(e));
      c.ctl.turn = Math.max(-1, Math.min(1, -e * 2));
    }
    // keep the patrol count (traffic density: normal 1, dense 2; phones only on dense)
    this.aiT -= dt;
    if (this.aiT <= 0) {
      this.aiT = 6;
      if (this.aiOff) return;
      const dens = ctx.ships?.traffic ?? 1;
      const want = dens >= 2 ? LCFG.aiDense : dens >= 1 && !this.mobile ? LCFG.aiNormal : 0;
      let n = 0;
      for (const a of this.ais) if (a.mode === 'patrol') n++;
      if (n < want && ctx.game.state === 'driving') {
        try {
          this.patrol();
        } catch {
          /* no sea */
        }
      }
    }
  }

  /** Camera (helper feature `leviathancam`, postCamera). */
  camera(realDt: number): void {
    const c = this.player;
    if (!c || !this.active) return;
    const rm = this.ctx.cameraRig.mode;
    if (rm !== this.rigMode) {
      // C: the rig's mode changed → the next Leviathan view
      this.rigMode = rm;
      this.cam.set(LEV_CAMS[(LEV_CAMS.indexOf(this.cam.mode) + 1) % LEV_CAMS.length]);
      this.cutPrev = this.cam.mode;
      this.toast(`🎥 ${this.cam.mode}`, 800);
    }
    this.cam.update(realDt, c);
  }

  view(m: LevCamMode): string {
    if (!this.active) return 'error: not in the Leviathan';
    this.cutPrev = m;
    this.cam.set(m);
    return `🎥 ${m}`;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.player?.remove();
    this.player = null;
    for (const c of this.retired) c.remove();
    this.retired.length = 0;
    for (const a of this.ais) a.craft.remove();
    this.ais.length = 0;
    for (const h of this.holds) this.ctx.game.holdTimeScale(h.owner, null);
    this.holds.length = 0;
    this.weapons.dispose();
    this.foam.dispose();
    this.ashore.dispose();
    this.wake.dispose();
    this.sound.dispose();
  }
}
