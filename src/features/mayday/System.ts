import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { AutopilotCmd, AutopilotFn, PlaneTypeId, PlaneVisual, TrackedPlane, WreckPiece } from '../../plane/types';
import type { PlaneSystem } from '../../plane/PlaneSystem';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { kinematicStep } from '../../missiles/AirTraffic';
import { CONFIG } from '../../config';
import { len2, len3 } from '../../core/math';
import { onPrewarm } from '../../core/warm';
import { mapEvents } from '../../ui/map/live';
import '../ragdolls/types';
import { MCFG, PAX } from './config';
import { Failures, FAILURE_LABEL, resolvePreset } from './Failures';
import { SiteFinder, SITE_WORDS, copySite, KIND_ICON } from './Sites';
import { GlideAp } from './Glide';
import { Ribbon, scarMaterial, siteMaterial } from './Scar';
import { Evac } from './Evac';
import { Radio } from './Radio';
import { MaydayHud } from './Hud';
import { LowCam } from './Cam';
import type { FailureKind, FailurePreset, MaydayCam, MaydayInfo, MaydayPhase, MaydayStartOpts, Site, SiteKind } from './types';

const DEG = Math.PI / 180;
const G = 9.81;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _lv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _av: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _bt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _br: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _ct: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const HARD = new Set(['asphalt', 'concrete', 'rock', 'metal', 'gravel', 'glass']);

/** One sliding body (the intact plane, or a piece after the fuselage broke). LOCAL caches, shifted on originShift. */
interface Tracker {
  body: RAPIER_T.RigidBody | null;
  obj: THREE.Object3D;
  main: boolean;
  init: boolean;
  last: THREE.Vector3;
  lastSweep: THREE.Vector3;
  lastScar: THREE.Vector3;
  lastFuel: THREE.Vector3;
  speed: number;
  stillT: number;
  sweeps: number;
  mat: string;
  matT: number;
}

const tracker = (obj: THREE.Object3D, body: RAPIER_T.RigidBody | null, main: boolean): Tracker => ({
  body, obj, main, init: false, last: new THREE.Vector3(), lastSweep: new THREE.Vector3(), lastScar: new THREE.Vector3(), lastFuel: new THREE.Vector3(),
  speed: 0, stillT: 0, sweeps: 0, mat: 'asphalt', matT: 0,
});

/** One Mayday (yours or an AI's). */
class Run {
  phase: MaydayPhase = 'flying';
  site: Site | null = null;
  braced = false;
  meter = 0;
  slideM = 0;
  scarM = 0;
  wings = 0;
  split = false;
  onWater = false;
  waterY = 0;
  flood = 0;
  touchT = -1;
  touchVn = 0;
  stopT = -1;
  fireT = -1;
  hasFire = false;
  evacOn = false;
  evacAt = -1;
  impactLoss = 0;
  safe = 0;
  lost = 0;
  doneT = -1;
  hitT = -9;
  vPrevX = 0;
  vPrevZ = 0;
  latG = 0;
  yawRate = 0;
  yawBias = 0;
  fuelN = 0;
  fx = 0;
  t = 0;
  trackers: Tracker[] = [];
  bellyY = -2;
  hw = 2;
  L = 40;
  wingJ: { L: string | null; R: string | null } = { L: null, R: null };
  fusJ: string[] = [];
  glide: GlideAp;
  /** AI: kinematic slide speed / heading, the restored crash callback. */
  speed = 0;
  yaw = 0;
  origOnCrash: TrackedPlane['onCrash'] | null = null;
  sky: SkyPlane | null = null;
  ended = false;

  constructor(ctx: GameContext, readonly ai: boolean, readonly skyId: number, readonly type: PlaneTypeId, readonly flight: string,
    readonly visual: PlaneVisual, readonly tracked: TrackedPlane, readonly kinds: FailureKind[], readonly pax: number) {
    this.glide = new GlideAp(ctx);
    const fc = visual.partByName.fuselageCenter;
    if (fc) {
      this.bellyY = fc.boxCenter.y - fc.halfExtents.y;
      this.hw = Math.max(1, Math.min(fc.halfExtents.x, fc.halfExtents.y));
    }
    this.L = visual.dims.length;
    const kindOf = (n: string) => visual.partByName[n]?.kind;
    for (const j of visual.joints) {
      const fa = kindOf(j.a) === 'fuselage' || kindOf(j.a) === 'cockpit';
      const fb = kindOf(j.b) === 'fuselage' || kindOf(j.b) === 'cockpit';
      if (fa && fb) this.fusJ.push(j.id);
      const w = fa && kindOf(j.b) === 'wing' ? j.b : fb && kindOf(j.a) === 'wing' ? j.a : null;
      if (w === 'wingL1' || (w === 'wingL2' && !this.wingJ.L)) this.wingJ.L = j.id;
      if (w === 'wingR1' || (w === 'wingR2' && !this.wingJ.R)) this.wingJ.R = j.id;
    }
    this.fusJ.sort((a, b) => (visual.joints.find((j) => j.id === a)?.strength ?? 1) - (visual.joints.find((j) => j.id === b)?.strength ?? 1));
    this.hasFire = kinds.includes('engines');
  }
}

/**
 * T7-N05 · MAYDAY: crippled airliners (dual engine fire / no hydraulics / fuel out / tail torn), the radio with ranked
 * landing sites and an auto-glide, the belly slide (Breakup outcome 'bellySlide': sparks, dust, spray, a burned scar,
 * cars and props thrown through D01, the "hold it together" structure meter that tears the wings and splits the
 * fuselage), ditching that floats and sinks, the evacuation (slides, crowd, muster point, rafts), the fire clock and the
 * final blast, AI maydays from the sky traffic, a news headline after each. See docs/part4/T7-N05.md.
 */
export class MaydaySystem implements FeatureSystem {
  readonly name = 'mayday';
  readonly failures: Failures;
  readonly finder: SiteFinder;
  private readonly aiFinder: SiteFinder;
  readonly hud: MaydayHud;
  readonly radioBox: Radio;
  readonly evac: Evac;
  private scar: Ribbon | null = null;
  private rib: Ribbon | null = null;
  private lowCam: LowCam;
  player: Run | null = null;
  ai: Run | null = null;
  private chosen: Site | null = null;
  private chosenIdx = -1;
  private want: SiteKind[] | null = null;
  private siteT = 0;
  private clock = 0;
  private glideOn = false;
  private radioFired = false;
  camMode: MaydayCam = 'auto';
  private whoopT = 0;
  private aiPinT = 0;
  private offs: (() => void)[] = [];
  private keyDown: ((e: KeyboardEvent) => void) | null = null;
  private keyUp: ((e: KeyboardEvent) => void) | null = null;
  private readonly apCmd: AutopilotCmd = { bank: 0, gamma: 0, speed: 0, brake: 0 };
  private evacRun: Run | null = null;
  /** The playable's start request (set before Become, read by its enter()). */
  pending: { preset: FailurePreset; alt: number; x: number; z: number; dirX: number; dirZ: number; site: Site | null } | null = null;
  private readonly apFn: AutopilotFn;
  lastReport = '';

  constructor(private ctx: GameContext) {
    this.failures = new Failures(ctx);
    this.finder = new SiteFinder(ctx);
    this.aiFinder = new SiteFinder(ctx);
    this.hud = new MaydayHud();
    this.radioBox = new Radio(ctx);
    this.evac = new Evac(ctx);
    this.lowCam = new LowCam(ctx, () => this.camSubject(), 4);
    this.apFn = (_dt, pos, vel, out) => {
      const r = this.player;
      if (!r || r.phase !== 'flying' || !this.glideOn) return false;
      const ok = r.glide.step(pos, vel, this.ps.state.heading, this.ps.pilotInput, out);
      if (!ok) {
        this.glideOn = false;
        this.failures.f.drag = 0;
        this.radioBox.say('CAPTAIN', 'My aircraft.', 2);
      }
      return ok;
    };
    const inp = ctx.input;
    inp.registerAction('mayday.radio', {
      label: 'Mayday radio: next landing site (hold = auto-glide to it)', keys: ['Home'], pad: ['SPECIAL3'], modes: ['plane'], kind: 'hold', touch: 'r5',
      when: () => !!this.player && this.player.phase === 'flying',
    });
    ctx.ui.addButton({
      id: 'mayday.radio', slot: 'r5', label: 'RADIO', icon: '📻', modes: ['plane'], action: 'mayday.radio', priority: 2,
      visible: () => !!this.player && this.player.phase === 'flying' && !ctx.walker?.active,
      active: () => this.glideOn,
    });
    ctx.ui.addButton({
      id: 'mayday.evac', slot: 'r3', label: 'EVACUATE', icon: '🛟', modes: ['plane'], priority: 2,
      visible: () => this.canEvac(),
      onPress: () => void this.evacuate(),
    });
  }

  /** The breakup system's T7 hook (src/plane/breakup/Breakup.ts slideHook). */
  private get bk(): { slideHook: ((t: TrackedPlane) => boolean) | null } {
    return this.ctx.breakup as unknown as { slideHook: ((t: TrackedPlane) => boolean) | null };
  }

  private get ps(): PlaneSystem {
    return this.ctx.planes as unknown as PlaneSystem;
  }

  init(): void {
    const ctx = this.ctx;
    const ps = this.ps;
    this.scar = new Ribbon(ctx, 1400, scarMaterial(), 'mayday');
    this.scar.attach();
    this.rib = new Ribbon(ctx, 120, siteMaterial(), 'mayday');
    this.rib.attach();
    // hooks (both in T7's own files): F after a slide = evacuate; the breakup slides mayday planes
    ps.exitHook = () => (this.canEvac() ? (this.evacuate(), true) : false);
    this.bk.slideHook = (t) => (!!this.player && this.player.tracked === t) || (!!this.ai && this.ai.tracked === t);
    this.offs.push(ctx.events.on('planeImpact', (e) => this.onImpact(e.tracked, e.outcome, e.position, e.normalSpeed, e.surface)));
    this.offs.push(ctx.events.on('originShift', ({ delta }) => {
      for (const r of [this.player, this.ai]) {
        if (!r) continue;
        for (const k of r.trackers) {
          k.last.sub(delta);
          k.lastSweep.sub(delta);
          k.lastScar.sub(delta);
          k.lastFuel.sub(delta);
        }
      }
    }));
    this.offs.push(ctx.events.on('physicsBudget.cleanup', () => {
      this.scar?.clear();
      if (!this.evacRun || this.evacRun.ended) {
        this.evac.stop();
        this.evacRun = null;
      }
    }));
    this.offs.push(onPrewarm(ctx, 'became:plane.mayday', () => [scarMaterial(), siteMaterial(), ...this.evac.warmObjects()]));
    // ` (Backquote) is the debug key in every mode: while a mayday flies it is the radio (capture phase, before core)
    this.keyDown = (e) => {
      if (e.code !== 'Backquote' || e.repeat || !this.player || this.player.phase !== 'flying' || ctx.game.mode !== 'plane') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      ctx.input.setHeld('mayday.radio', true);
    };
    this.keyUp = (e) => {
      if (e.code !== 'Backquote') return;
      ctx.input.setHeld('mayday.radio', false);
      if (this.player) e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', this.keyDown, true);
    window.addEventListener('keyup', this.keyUp, true);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (this.keyDown) window.removeEventListener('keydown', this.keyDown, true);
    if (this.keyUp) window.removeEventListener('keyup', this.keyUp, true);
    this.endRun(this.player, true);
    this.endRun(this.ai, true);
    for (const r of this.parked) {
      try {
        this.ctx.skyTraffic?.control(r.skyId, null);
      } catch {
        /* gone */
      }
    }
    this.parked.length = 0;
    const ps = this.ps;
    if (ps.exitHook) ps.exitHook = null;
    if (this.bk.slideHook) this.bk.slideHook = null;
    this.lowCam.stop();
    this.scar?.dispose();
    this.rib?.dispose();
    this.evac.dispose();
    this.radioBox.dispose();
    this.hud.dispose();
    this.failures.stopTrail();
  }

  // ═══════════════════════════════ starting ═══════════════════════════════

  /** Words → wanted site kinds. */
  wantOf(words: readonly string[] | undefined): SiteKind[] | null {
    if (!words?.length) return null;
    const out: SiteKind[] = [];
    for (const w of words) for (const k of SITE_WORDS[w.toLowerCase()] ?? []) if (!out.includes(k)) out.push(k);
    return out.length ? out : null;
  }

  /** Where the player is (LOCAL) and the heading (x/z unit). */
  private focus(out: THREE.Vector3, dir: THREE.Vector3): void {
    const h = this.ctx.control.handoff();
    out.copy(h.position);
    dir.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
  }

  /**
   * Plan a start (pending pose) from the focus: with site words, a site of that kind within range is picked and the
   * plane starts ~6.5 × alt back from it, offset to the side, heading for its final approach fix.
   */
  plan(o: MaydayStartOpts): string | null {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const alt = clamp(o.alt ?? MCFG.alt, 300, 6000);
    this.focus(_p, _v);
    const want = this.wantOf(o.site);
    this.want = want;
    let x = _p.x, z = _p.z, dx = _v.x, dz = _v.z;
    let site: Site | null = null;
    let g = 0;
    try {
      g = Math.max(0, ctx.world.groundHeightAt(_p.x, _p.z));
    } catch {
      g = 0;
    }
    const list = this.finder.refresh(_p.x + off.x, _p.z + off.z, g + alt + 4000, want, this.clock);
    if (want) site = list.find((s) => want.includes(s.kind)) ?? null;
    if (want && !site) return `error: no ${o.site!.join(' ')} site within ${Math.round(MCFG.siteRange / 1000)} km (mayday sites lists them)`;
    if (site) {
      const D = clamp(alt * MCFG.startDistK, MCFG.startDistMin, MCFG.startDistMax);
      const side = Math.random() < 0.5 ? 1 : -1;
      const back = MCFG.finalM + D * 0.55;
      const sx = -site.uz * side, sz = site.ux * side;
      x = site.ax - off.x - site.ux * back + sx * D * 0.45;
      z = site.az - off.z - site.uz * back + sz * D * 0.45;
      const fx = site.ax - off.x - site.ux * MCFG.finalM, fz = site.az - off.z - site.uz * MCFG.finalM;
      const l = len2(fx - x, fz - z) || 1;
      dx = (fx - x) / l;
      dz = (fz - z) / l;
      site = copySite(site);
    }
    this.pending = { preset: o.preset ?? 'engines', alt, x, z, dirX: dx, dirZ: dz, site };
    return null;
  }

  /** Start a mayday you fly (Become ▸ Planes ▸ Mayday airliner does the same through the playable). */
  async start(o: MaydayStartOpts = {}): Promise<string> {
    const ctx = this.ctx;
    if (o.skyId !== undefined) return this.takeYoke(o.skyId, o.preset ?? 'engines');
    const err = this.plan(o);
    if (err) return err;
    const p = this.pending!;
    if (ctx.control.active.id === 'plane.mayday') {
      // already in one: a fresh airliner at the planned pose
      this.enterPlayable();
      return this.lastReport;
    }
    const r = await ctx.control.become('plane.mayday', { agl: p.alt, speed: MCFG.speed });
    if (r.startsWith('error')) return r;
    return this.lastReport || r;
  }

  /** The playable's enter(): spawn the airliner at the pending pose (else at the handoff) and arm the failures. */
  enterPlayable(h?: { position: THREE.Vector3; yaw: number; agl: number }): void {
    const ctx = this.ctx;
    const ps = this.ps;
    let p = this.pending;
    this.pending = null;
    if (!p) {
      this.want = null;
      const pos = h?.position ?? ctx.engine.camera.position;
      const yaw = h?.yaw ?? 0;
      p = { preset: 'engines', alt: Math.max(h?.agl ?? 0, 1200), x: pos.x, z: pos.z, dirX: Math.sin(yaw), dirZ: Math.cos(yaw), site: null };
    }
    ps.spawnAir('airliner', p.x, p.z, p.alt, p.dirX, p.dirZ, MCFG.speed);
    this.arm(p.preset, p.site);
  }

  /** "Take the yoke": board a sky plane and fail it. */
  private takeYoke(id: number, preset: FailurePreset): string {
    const sky = this.ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    const rep = sky.board(id);
    if (rep.startsWith('error')) return rep;
    this.arm(preset, null);
    return `${rep} · 📻 MAYDAY`;
  }

  /** Fail the plane you fly now and start the radio. */
  arm(preset: FailurePreset, site: Site | null): string {
    const ctx = this.ctx;
    const ps = this.ps;
    const tr = ps.currentTracked;
    const type = ps.currentType;
    if (!ps.active || !tr || !type || !tr.body || ps.crashed) return 'error: not flying an intact plane';
    this.endRun(this.player, true);
    const kinds = resolvePreset(preset);
    const num = 100 + Math.floor(Math.random() * 800);
    const run = new Run(ctx, false, -1, type, `SW ${num}`, tr.visual, tr, kinds, PAX[type] ?? 120);
    this.player = run;
    this.failures.apply(ps, kinds);
    this.chosen = site ? copySite(site) : null;
    this.chosenIdx = -1;
    this.siteT = 0;
    this.glideOn = false;
    this.rib?.clear();
    if (this.chosen) this.drawSite(this.chosen);
    const f = kinds.map((k) => FAILURE_LABEL[k]).join(' + ');
    this.radioBox.clear();
    this.radioBox.chime();
    this.radioBox.say('CAPTAIN', `Mayday, mayday, mayday. ${run.flight}, ${f.toLowerCase()}, ${PAX[type] ?? 120} souls on board.`, 4, true);
    this.radioBox.say('ATC', `${run.flight}, roger your mayday. Options on your screen. Radio (\` / Home) cycles them, hold it to glide.`, 4.2);
    ctx.events.emit('masterCaution', { text: kinds.includes('engines') ? 'ENG 1 + 2 FIRE' : f, level: 'warning' });
    ctx.events.emit('vibrate', { pattern: [60, 40, 120] });
    this.lastReport = `📻 MAYDAY · ${run.flight} · ${f} · ${Math.round(ps.state.altitudeAgl)} m · ${this.chosen ? `heading for ${this.chosen.name}` : 'pick a site (radio)'}`;
    return this.lastReport;
  }

  // ═══════════════════════════════ radio / sites ═══════════════════════════════

  sites(): readonly Site[] {
    return this.finder.list;
  }

  /** Choose site i (0-based), or the next one. */
  radio(i?: number): string {
    const L = this.finder.list;
    if (!L.length) return 'error: no landing site in reach yet';
    const k = i === undefined ? (this.chosenIdx + 1) % L.length : clamp(Math.floor(i), 0, L.length - 1);
    this.chosenIdx = k;
    this.chosen = copySite(L[k], this.chosen ?? undefined);
    this.drawSite(this.chosen);
    const s = this.chosen;
    this.radioBox.say('ATC', `${s.name}, ${(s.dist / 1000).toFixed(1)} km, bearing ${Math.round(s.bearing)}. ${s.feas === 'green' ? 'You make that.' : s.feas === 'amber' ? 'Marginal.' : 'You will not make it.'}`, 3, true);
    if (this.glideOn && this.player) this.player.glide.reset(s, this.vStall());
    return `📻 ${KIND_ICON[s.kind]} ${s.name} · ${(s.dist / 1000).toFixed(1)} km · ${s.feas}`;
  }

  private vStall(): number {
    const t = this.player?.type ?? 'airliner';
    return ((CONFIG.planes as unknown as Record<string, { stallKmh?: number }>)[t]?.stallKmh ?? 215) / 3.6;
  }

  /** Auto-glide to the chosen site (the P02 autopilot hook): it flies the approach and hands over at 150 m. */
  glide(): string {
    const r = this.player;
    const ps = this.ps;
    if (!r || r.phase !== 'flying') return 'error: no mayday in the air';
    if (!this.chosen) this.radio(0);
    if (!this.chosen) return 'error: no landing site in reach';
    r.glide.reset(this.chosen, this.vStall());
    r.glide.onHand = () => {
      this.radioBox.say('FO', 'One fifty. YOUR AIRCRAFT.', 2.6, true);
      this.radioBox.chime();
    };
    ps.autopilot = this.apFn;
    this.glideOn = true;
    this.radioBox.say('FO', `Autopilot to ${this.chosen.name}. I have the glide.`, 3);
    return `🛬 auto-glide → ${this.chosen.name} (${(this.chosen.dist / 1000).toFixed(1)} km)`;
  }

  brace(): string {
    const r = this.player ?? this.ai;
    if (!r) return 'error: no mayday';
    if (!r.braced) {
      r.braced = true;
      this.radioBox.say('CAPTAIN', 'BRACE, BRACE, BRACE!', 2.4, true);
      this.radioBox.chime();
    }
    return '🙇 brace for impact';
  }

  private drawSite(s: Site): void {
    const rib = this.rib;
    if (!rib) return;
    rib.clear();
    const off = this.ctx.origin.offset;
    const w = clamp(s.width * 0.5, 12, 40);
    const from = -500, to = Math.min(s.len, 1400);
    const step = 50;
    let px = 0, py = 0, pz = 0;
    for (let d = from, i = 0; d <= to; d += step, i++) {
      const x = s.ax - off.x + s.ux * d, z = s.az - off.z + s.uz * d;
      let y = s.y;
      if (s.kind !== 'lake' && s.kind !== 'sea') {
        try {
          const g = this.ctx.world.groundHeightAt(x, z);
          const rh = this.ctx.highways?.roadHeightAt(x, z, s.y);
          y = rh ?? (Number.isFinite(g) ? g : s.y);
        } catch {
          y = s.y;
        }
      }
      y += 0.3;
      if (i > 0) {
        const k = d <= 0 ? 0.35 : 1;
        rib.quad(px, py, pz, x, y, z, w, 0.1 * k, 1.0 * k, 0.45 * k);
      }
      px = x;
      py = y;
      pz = z;
    }
  }

  // ═══════════════════════════════ AI maydays ═══════════════════════════════

  aiMayday(id?: number): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    if (this.ai && !this.ai.ended) return `error: ${this.ai.flight} is still coming down`;
    const off = ctx.origin.offset;
    this.focus(_p, _v);
    const fx = _p.x + off.x, fz = _p.z + off.z;
    let pick = id ?? -1;
    if (pick < 0) {
      let bd = Infinity;
      for (const f of ctx.missiles?.sky ?? []) {
        if (f.hit || (f.phase && f.phase !== 'cruise')) continue;
        if (!['airliner', 'jumbo', 'bizjet', 'cargo', 'prop', 'flyingboat'].includes(f.type)) continue;
        const d = len2(f.ax - fx, f.az - fz);
        if (d > MCFG.aiRange || d >= bd) continue;
        bd = d;
        pick = f.id;
      }
    }
    if (pick < 0) return `error: no sky plane within ${MCFG.aiRange / 1000} km (traffic density?)`;
    const info = sky.info(pick);
    const p = sky.pin(pick, 900);
    if (!p || !info || p.hit || p.gone) return 'error: that plane is not flying';
    const kinds: FailureKind[] = Math.random() < 0.6 ? ['engines'] : resolvePreset('random');
    const run = new Run(ctx, true, pick, p.type, info.flightNo || `SKY ${pick}`, p.visual, p.tracked, kinds, info.pax || PAX[p.type] || 120);
    run.sky = p;
    run.speed = p.speed;
    run.yaw = p.yaw;
    // the crash callback marks it hit: off while we fly the slide
    run.origOnCrash = p.tracked.onCrash;
    p.tracked.onCrash = () => {};
    if (kinds.includes('engines')) {
      const n = p.visual.engines.length;
      for (let i = 1; i <= Math.min(2, n); i++) sky.damage(pick, `engine${n > 2 ? i * 2 - 1 : i}`, 80, 'impact');
    }
    if (kinds.includes('tail')) {
      const fin = p.visual.partByName.fin;
      if (fin) fin.object.visible = false;
    }
    // site
    const t = p.pos;
    const list = this.aiFinder.refresh(t.x + off.x, t.z + off.z, t.y, ['freeway', 'lake', 'sea'], this.clock);
    const best = list.find((s) => s.feas !== 'red') ?? list[0] ?? null;
    if (!best) {
      p.tracked.onCrash = run.origOnCrash;
      return 'error: no landing site for it (it would just crash)';
    }
    run.site = copySite(best);
    run.glide.reset(run.site, (((CONFIG.planes as unknown as Record<string, { stallKmh?: number }>)[p.type]?.stallKmh ?? 215) / 3.6));
    run.glide.onHand = () => {};
    this.ai = run;
    sky.control(pick, (sp, b, dt) => this.aiStep(run, sp, b, dt));
    p.visual.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: 0.5, gear: 0 });
    const eta = run.site.need / Math.max(40, p.speed * 0.6);
    const fl = kinds.map((k) => FAILURE_LABEL[k].toLowerCase()).join(', ');
    const line = `📻 MAYDAY · ${run.flight} · ${fl} · landing on ${run.site.name} · ETA ${Math.floor(eta / 60)}:${String(Math.round(eta % 60)).padStart(2, '0')}`;
    ctx.events.emit('toast', { text: line, ms: 4200 });
    this.radioBox.say(run.flight, `Mayday mayday mayday, ${fl}, ${run.pax} on board, we are putting it down on ${run.site.name}.`, 4.2, true);
    this.radioBox.chime();
    this.aiPinT = 0;
    return line;
  }

  /** The AI plane's fixed step (skyTraffic.control): glide → kinematic slide / ditch → stopped. LOCAL coordinates. */
  private aiStep(run: Run, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    if (run.ended) {
      // over (no blast): parked where it stopped until it is far from the camera (update removes it)
      b.setLinvel({ x: 0, y: 0, z: 0 }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
      return;
    }
    const ctx = this.ctx;
    const t = b.translation(_ct);
    const ground = this.surfaceY(t.x, t.z, t.y);
    const belly = t.y + run.bellyY;
    if (run.phase === 'flying') {
      const heading = ((Math.atan2(Math.sin(p.yaw), -Math.cos(p.yaw)) * 180) / Math.PI + 360) % 360;
      const ok = run.glide.step(t, p.vel, heading, 0, this.apCmd);
      const c = this.apCmd;
      const target = ok ? c.speed : p.speed;
      run.speed += clamp(target - run.speed, -2.2 * dt, 1.2 * dt);
      const sp = Math.max(30, run.speed);
      const turn = -G * Math.tan(clamp(c.bank, -0.6, 0.6)) / sp;
      const sink = Math.sin(c.gamma) * sp;
      kinematicStep(p, b, turn, t.y + sink * 3, sp, dt, Math.abs(sink) + 1.5);
      run.yaw = p.yaw;
      const agl = belly - ground.y;
      if (agl < MCFG.braceAgl && !run.braced) run.braced = true;
      if (agl < 0.6) this.touchdown(run, ground.water, Math.max(0, -sink), t);
      return;
    }
    // slide / ditched / stopped: kinematic, a hair above the surface (no contact, no breakup crash)
    const onWater = ground.water;
    const mu = onWater ? 0.9 : this.mu(ctx.world.surfaceAt(t.x, t.z));
    if (run.phase === 'slide' || run.phase === 'ditched') {
      run.speed = Math.max(0, run.speed - (mu * G + (onWater ? run.speed * 0.12 : 0)) * dt);
      run.yaw += (run.yawBias + Math.sin(run.t * 0.6) * 0.04) * dt * Math.min(1, run.speed / 50);
      if (run.speed < 0.5 && run.phase === 'slide') this.stopped(run);
    } else run.speed = Math.max(0, run.speed - 3 * dt);
    let yT = ground.y - run.bellyY + 0.25;
    let pitch = 0.02;
    if (onWater) {
      yT = ground.y - run.bellyY - run.hw * (0.5 + 1.6 * run.flood);
      pitch = -0.14 * run.flood;
    }
    _e.set(pitch, run.yaw, Math.sin(run.t * 0.9) * 0.02 * (onWater ? 1 : 0));
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    const vx = Math.sin(run.yaw) * run.speed, vz = Math.cos(run.yaw) * run.speed;
    p.vel.set(vx, (yT - t.y) * 4, vz);
    b.setLinvel(p.vel, true);
    p.speed = run.speed;
    p.yaw = run.yaw;
  }

  /** Ground / water surface under a LOCAL point (highway decks near y included). */
  private surfaceY(x: number, z: number, nearY: number): { y: number; water: boolean } {
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = 0;
      const rh = this.ctx.highways?.roadHeightAt(x, z, nearY);
      if (rh !== null && rh !== undefined && rh > g - 1) g = rh;
    } catch {
      /* keep */
    }
    let w: number | null = null;
    try {
      w = this.ctx.terrain?.waterAt?.(x, z) ?? null;
    } catch {
      w = null;
    }
    _surf.y = w !== null && w > g ? w : g;
    _surf.water = w !== null && w > g;
    return _surf;
  }

  private mu(m: string): number {
    return m === 'sand' || m === 'snow' ? MCFG.muSand : HARD.has(m) ? MCFG.muAsphalt : MCFG.muGrass;
  }

  // ═══════════════════════════════ touchdown / slide ═══════════════════════════════

  private runOf(tracked: unknown): Run | null {
    if (this.player && this.player.tracked === tracked) return this.player;
    if (this.ai && this.ai.tracked === tracked) return this.ai;
    return null;
  }

  private onImpact(tracked: unknown, outcome: string, pos: THREE.Vector3, vn: number, surface: string): void {
    const run = this.runOf(tracked);
    if (!run || run.ended) return;
    if (run.phase === 'flying') {
      if (outcome === 'bellySlide' || outcome === 'hardLanding') this.touchdown(run, false, vn, pos);
      else if (outcome === 'ditching') this.touchdown(run, true, vn, pos);
      else if (outcome === 'groundCrash' || outcome === 'building' || outcome === 'waterCrash') {
        run.phase = 'blown';
        run.impactLoss = 0.92;
        run.doneT = 0;
        this.radioBox.say('ATC', `${run.flight}, ${run.flight}… no reply.`, 3.5, true);
        this.glideOff();
      }
      return;
    }
    if (run.phase === 'slide') {
      // a hit while sliding: the structure takes it
      const hit = clamp((vn - 1.5) * 6, 0, 45) * (surface === 'building' ? 1.5 : 1);
      if (hit > 0) {
        run.meter += hit;
        run.hitT = run.t;
        if (hit >= 4 && run.meter >= MCFG.meterWing) this.tearWing(run, pos);
      }
    }
  }

  private glideOff(): void {
    const ps = this.ps;
    if (ps.autopilot === this.apFn) ps.autopilot = null;
    this.glideOn = false;
    this.failures.f.drag = 0;
  }

  /** Belly / ditch touchdown (either source): slow-mo, camera, slide fx state, radio, the director. */
  private touchdown(run: Run, water: boolean, vn: number, pos: { x: number; y: number; z: number }): void {
    const ctx = this.ctx;
    if (run.phase !== 'flying') return;
    run.phase = water ? 'ditched' : 'slide';
    run.onWater = water;
    run.touchT = run.t;
    run.touchVn = vn;
    run.impactLoss = clamp((vn - 2) * 0.02, 0, 0.14) + (water ? 0.02 : 0);
    run.yawBias = (Math.random() - 0.5) * 0.12;
    run.trackers = [tracker(run.visual.root, run.ai ? null : run.tracked.body, true)];
    if (!run.ai) this.glideOff();
    const engL = run.visual.engines.filter((e) => e.thrustPoint.x > 0).length, engR = run.visual.engines.length - engL;
    if (run.kinds.includes('engines')) run.yawBias += (engL - engR) * 0.02;
    _v.set(pos.x, pos.y, pos.z);
    ctx.events.emit('mayday.touchdown', { kind: water ? 'ditch' : 'slide', position: _v, ai: run.ai });
    ctx.events.emit('bigMoment', { position: _v.clone(), score: run.ai ? 2.6 : 3.2, kind: water ? 'mayday.ditch' : 'mayday.slide', subject: run.visual.root, radius: 60 });
    const camNear = ctx.engine.camera.position.distanceTo(_v) < 900;
    if (run.ai && camNear) ctx.game.slowMo(0.35, 1.6);
    if (!run.ai || camNear) {
      if (this.camMode === 'auto' || this.camMode === 'low') {
        if (!run.ai || this.camMode === 'low') {
          this.camRun = run;
          this.lowCam.start();
        }
      }
    }
    if (water) {
      run.waterY = pos.y;
      run.tracked.floating = true; // our float model (player) / the kinematic ditch (AI) carries the intact body
      if (!run.ai) {
        // the engines dig in and tear off in two walls of spray
        const mounts = run.visual.breakModes.engineMount;
        for (const e of run.visual.engines) {
          const id = mounts[e.index];
          if (!id || run.tracked.brokenJoints.has(id)) continue;
          run.visual.partByName[e.part]?.object.getWorldPosition(_v2);
          ctx.fx.splash?.({ position: _v2.clone().setY(run.waterY), velocity: new THREE.Vector3(0, 6, 0), size: 5 });
          try {
            ctx.breakup.breakJoints(run.tracked, [id], { center: _v2.clone(), energy: 0.005, kind: 'engine' });
          } catch {
            /* gone */
          }
        }
      }
      this.radioBox.say(run.ai ? run.flight : 'CAPTAIN', 'We are in the water! Evacuate onto the wings!', 3, true);
    } else this.radioBox.say(run.ai ? 'TOWER' : 'FO', run.ai ? `${run.flight} is down on ${run.site?.name ?? 'the road'}, sliding!` : 'Hold it straight! Rudder!', 2.4, true);
  }

  private camRun: Run | null = null;

  private camSubject(): THREE.Object3D | null {
    const r = this.camRun;
    if (!r) return null;
    const k = r.trackers[0];
    return k?.obj ?? r.visual.root;
  }

  private tearWing(run: Run, at: { x: number; y: number; z: number }): void {
    if (run.ai || run.split || run.wings >= 2) return;
    if (run.wings === 1 && run.meter < 80) return;
    run.visual.root.getWorldPosition(_v);
    _v2.set(1, 0, 0).transformDirection(run.visual.root.matrixWorld); // left wing direction
    const left = (at.x - _v.x) * _v2.x + (at.z - _v.z) * _v2.z > 0;
    let id = left ? run.wingJ.L : run.wingJ.R;
    if (!id || run.tracked.brokenJoints.has(id)) id = left ? run.wingJ.R : run.wingJ.L;
    if (!id || run.tracked.brokenJoints.has(id)) return;
    try {
      this.ctx.breakup.breakJoints(run.tracked, [id], { center: new THREE.Vector3(at.x, at.y, at.z), energy: 0.01, kind: 'impact' });
    } catch {
      return;
    }
    run.wings++;
    run.hasFire = true;
    run.impactLoss += 0.02;
    run.yawBias += left ? 0.18 : -0.18; // the stub digs in: it yaws toward the torn side
    this.radioBox.say('FO', 'We lost the wing!', 2, true);
    this.ctx.events.emit('vibrate', { pattern: [90, 40, 90] });
  }

  private splitFuselage(run: Run): void {
    if (run.ai || run.split) return;
    const ids = run.fusJ.filter((j) => !run.tracked.brokenJoints.has(j)).slice(0, 2);
    if (!ids.length || !run.tracked.body) return;
    run.split = true;
    run.hasFire = true;
    run.impactLoss += 0.08;
    run.visual.root.getWorldPosition(_v);
    let pieces: WreckPiece[] = [];
    try {
      pieces = this.ctx.breakup.breakJoints(run.tracked, ids, { center: _v.clone(), energy: 0.012, kind: 'impact' });
    } catch {
      pieces = [];
    }
    const big = pieces.filter((pc) => pc.mass > 0.08 * run.visual.mass).sort((a, b) => b.mass - a.mass).slice(0, 3);
    const next: Tracker[] = [];
    for (const pc of big) {
      const k = tracker(pc.object, pc.body, next.length === 0);
      next.push(k);
    }
    if (next.length) {
      const old = run.trackers[0];
      for (const k of next) {
        k.init = !!old?.init;
        if (old) {
          k.last.copy(old.last);
          k.lastSweep.copy(old.lastSweep);
          k.lastScar.copy(old.lastScar);
          k.lastFuel.copy(old.lastFuel);
        }
      }
      run.trackers = next;
    }
    this.radioBox.say('ATC', `${run.flight} is breaking up!`, 2.2, true);
    this.ctx.game.slowMo(0.3, 1.4);
    this.ctx.events.emit('bigMoment', { position: _v.clone(), score: 3.4, kind: 'mayday.split', subject: run.trackers[0]?.obj ?? null, radius: 50 });
  }

  /** Player slide physics (fixed step, after the planes): μ governor, rudder / nose-wheel steering, the yaw bias, meter. */
  fixedUpdate(dt: number): void {
    const run = this.player;
    if (!run || run.ended) return;
    if (run.phase === 'slide' && !run.split) this.slideStep(run, dt);
    else if (run.phase === 'ditched' || (run.phase === 'stopped' && run.onWater)) this.floatStep(run, dt);
  }

  private slideStep(run: Run, dt: number): void {
    const body = run.tracked.body;
    if (!body || !this.ctx.physics.world.bodies.contains(body.handle)) return;
    const lv = body.linvel(_lv);
    const vh = len2(lv.x, lv.z);
    const m = body.mass();
    const ux = vh > 0.1 ? lv.x / vh : 0, uz = vh > 0.1 ? lv.z / vh : 0;
    const axx = (lv.x - run.vPrevX) / dt, azz = (lv.z - run.vPrevZ) / dt;
    run.vPrevX = lv.x;
    run.vPrevZ = lv.z;
    const decel = -(axx * ux + azz * uz);
    const lat = Math.abs(axx * uz - azz * ux);
    run.latG += (lat / G - run.latG) * Math.min(1, dt * 8);
    const av = body.angvel(_av);
    run.yawRate = av.y;
    if (vh > 2) {
      run.meter += dt * (MCFG.meterLatG * Math.max(0, run.latG - 0.12) + MCFG.meterYaw * Math.max(0, Math.abs(av.y) - 0.07) + (0.6 * vh) / 70);
      if (run.meter >= 100) {
        this.splitFuselage(run);
        return;
      }
      if (run.meter >= MCFG.meterWing && run.latG > 0.45 && run.wings === 0) {
        // the wing on the side the slide is thrown toward goes
        const t = body.translation(_bt);
        const sg = axx * uz - azz * ux >= 0 ? 1 : -1;
        this.tearWing(run, { x: t.x + uz * 12 * sg, y: t.y, z: t.z - ux * 12 * sg });
      }
    }
    if (vh < 0.4) return;
    // μ governor: Rapier's friction + the aero leftovers → the spec's sliding friction for the surface underneath
    const k0 = run.trackers[0];
    const mu = this.mu(k0?.mat ?? 'asphalt');
    if (run.t - run.hitT > 0.5 && decel < 1.6 * G) {
      const corr = clamp(mu * G - decel, -0.45 * G, 0.3 * G) * 0.7;
      _imp.x = -ux * m * corr * dt;
      _imp.y = 0;
      _imp.z = -uz * m * corr * dt;
      body.applyImpulse(_imp, true);
    }
    // steering: rudder + nose-wheel (stick right = yaw right) while you are still in it; the dug-in drag yaws it
    const inp = this.ctx.input.state;
    const mine = this.ctx.game.mode === 'plane' && this.ps.currentTracked === run.tracked;
    const s = mine ? clamp((inp.yaw || 0) + (inp.roll || 0), -1, 1) : 0;
    const Iy = run.visual.inertia.y;
    const wander = Math.sin(run.t * 0.7) * 0.05 + Math.sin(run.t * 1.9 + 1) * 0.03;
    const tq = (-s * MCFG.steerK * Math.min(1, vh / 25) + (run.yawBias + wander) * Math.min(1, vh / 30) - av.y * 0.4) * Iy * dt;
    _imp.x = 0;
    _imp.y = tq;
    _imp.z = 0;
    body.applyTorqueImpulse(_imp, true);
  }

  /** Ditching (player): buoyancy stations along the keel, flooding (nose first), water drag. Impulses (one-shot). */
  private floatStep(run: Run, dt: number): void {
    const body = run.tracked.body;
    if (!body || !this.ctx.physics.world.bodies.contains(body.handle)) return;
    const m = body.mass();
    const W = m * G * body.gravityScale();
    const t = body.translation(_bt);
    const r = body.rotation(_br);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = body.linvel(_lv);
    const draft = Math.max(0.8, run.hw * 0.7);
    const L = run.L * 0.36;
    let wet = 0;
    for (let i = 0; i < 3; i++) {
      const z = i === 0 ? L : i === 1 ? 0 : -L;
      const fl = clamp(run.flood * (i === 0 ? 1.35 : i === 1 ? 1 : 0.7), 0, 1);
      _v.set(0, run.bellyY, z).applyQuaternion(_q);
      const wy = t.y + _v.y;
      const d = run.waterY - wy;
      if (d <= 0) continue;
      wet++;
      const s = Math.min(2.4, d / draft);
      // point velocity (linear + ω × r)
      const av = body.angvel(_av);
      const pvy = lv.y + (av.z * _v.x - av.x * _v.z);
      const F = (W / 3) * s * (1 - fl) - (m / 3) * 2.4 * pvy;
      _imp.x = 0;
      _imp.y = F * dt;
      _imp.z = 0;
      _pt.x = t.x + _v.x;
      _pt.y = t.y + _v.y;
      _pt.z = t.z + _v.z;
      body.applyImpulseAtPoint(_imp, _pt, true);
    }
    if (wet) {
      const vh = len2(lv.x, lv.z);
      const k = (MCFG.waterDrag + 0.004 * vh) * m * dt;
      _imp.x = -lv.x * k;
      _imp.y = 0;
      _imp.z = -lv.z * k;
      body.applyImpulse(_imp, true);
      const av = body.angvel(_av);
      const I = run.visual.inertia;
      _imp.x = -av.x * I.x * 1.4 * dt;
      _imp.y = -av.y * I.y * 1.4 * dt;
      _imp.z = -av.z * I.z * 1.4 * dt;
      body.applyTorqueImpulse(_imp, true);
      if (run.phase === 'ditched' && vh < 1.2) this.stopped(run);
    }
  }

  /** Per frame: the slide's fx / scar / sweep for every tracker, stop detection, the fuel trail. */
  private slideFx(run: Run, dt: number): void {
    const ctx = this.ctx;
    if (dt <= 0) return;
    run.fx -= dt;
    const fxTick = run.fx <= 0;
    if (fxTick) run.fx = 1 / 30;
    let moving = false;
    const scarCap = ctx.quality.isMobile ? MCFG.scarMaxPhone : MCFG.scarMax;
    for (let i = 0; i < run.trackers.length; i++) {
      const k = run.trackers[i];
      const o = k.obj;
      o.updateWorldMatrix(true, false);
      // contact point: the belly under the root (main) or under the piece centre
      if (k.main && !run.split) _p.set(0, run.bellyY, 0).applyMatrix4(o.matrixWorld);
      else {
        o.getWorldPosition(_p);
        _p.y -= run.hw;
      }
      if (!k.init) {
        k.init = true;
        k.last.copy(_p);
        k.lastSweep.copy(_p);
        k.lastScar.copy(_p);
        k.lastFuel.copy(_p);
      }
      const dx = _p.x - k.last.x, dz = _p.z - k.last.z;
      const d = len2(dx, dz);
      k.speed = d / dt;
      k.last.copy(_p);
      if (k.speed > 1.2) moving = true;
      if (k.main) run.slideM += d;
      k.matT -= dt;
      if (k.matT <= 0) {
        k.matT = 0.2;
        try {
          k.mat = run.onWater ? 'water' : ctx.world.surfaceAt(_p.x, _p.z);
        } catch {
          k.mat = 'asphalt';
        }
      }
      if (k.speed < 2) continue;
      const hard = HARD.has(k.mat);
      const vx = d > 1e-4 ? dx / d : 0, vz = d > 1e-4 ? dz / d : 0;
      // sparks / dust / spray at 30 Hz: the belly and the nose or tail (≤ 2 emitters)
      if (fxTick) {
        const kk = clamp(k.speed / 35, 0.3, 1.4);
        _v2.set(-vx, 0.45, -vz);
        if (run.onWater) ctx.fx.spraySheet?.(_p, _v.set(vx * k.speed, 0, vz * k.speed), clamp(k.speed / 20, 0.3, 2.5));
        else if (hard) {
          ctx.fx.sparks(_p, _v2, kk);
          if (k.main && !run.split) {
            _v.set(0, run.bellyY, (Math.floor(run.t * 30) & 1 ? 0.35 : -0.35) * run.L).applyMatrix4(o.matrixWorld);
            ctx.fx.sparks(_v, _v2, kk * 0.8);
          }
          if (Math.floor(run.t * 30) % 4 === 0) ctx.fx.dust(_p, kk * 0.6, 0xb5ada0);
        } else ctx.fx.dust(_p, kk * 1.4, k.mat === 'sand' ? 0xe6d3a8 : k.mat === 'snow' ? 0xffffff : 0x8f8060);
      }
      // the burned scar ribbon
      if (!run.onWater && this.scar && run.scarM < scarCap * Math.max(1, run.trackers.length)) {
        const ds = len2(_p.x - k.lastScar.x, _p.z - k.lastScar.z);
        if (ds >= MCFG.scarStep) {
          let gy = _p.y;
          try {
            const g = ctx.world.groundHeightAt(_p.x, _p.z);
            const rh = ctx.highways?.roadHeightAt(_p.x, _p.z, _p.y);
            gy = rh ?? (Number.isFinite(g) ? g : _p.y);
          } catch {
            gy = _p.y;
          }
          const c = hard ? 0.06 : 0.16;
          this.scar.quad(k.lastScar.x, k.lastScar.y, k.lastScar.z, _p.x, gy + 0.07, _p.z, run.hw * (k.main ? 0.9 : 0.7), c, c * 0.8, c * 0.7);
          k.lastScar.set(_p.x, gy + 0.07, _p.z);
          run.scarM += ds;
        }
      } else if (ds2(k.lastScar, _p) > 100) k.lastScar.copy(_p);
      // D01 sweep: the nose ploughs through (cars, lamp posts, props, small buildings), wingtips every other one
      if (ds2(_p, k.lastSweep) >= MCFG.sweepStep * MCFG.sweepStep) {
        k.lastSweep.copy(_p);
        k.sweeps++;
        this.sweep(run, k, vx, vz);
      }
      // the fuel trail burns behind it
      if (run.hasFire && run.fuelN < MCFG.fuelFires && ds2(_p, k.lastFuel) >= MCFG.fuelFireEvery * MCFG.fuelFireEvery) {
        k.lastFuel.copy(_p);
        run.fuelN++;
        ctx.fx.fuelFire?.({ position: _p.clone(), velocity: new THREE.Vector3(vx * k.speed * 0.25, 0, vz * k.speed * 0.25), size: 3 + Math.random() * 2, duration: 40 + Math.random() * 30, onWater: run.onWater });
      }
    }
    if (run.phase === 'slide') {
      if (!moving) run.stopT = run.stopT < 0 ? 0 : run.stopT + dt;
      else run.stopT = -1;
      if (run.stopT > 1 || run.t - run.touchT > 60) this.stopped(run);
    }
  }

  private sweep(run: Run, k: Tracker, vx: number, vz: number): void {
    const ctx = this.ctx;
    const o = k.obj;
    // the nose (main) or the piece's front
    if (k.main && !run.split) _v.set(0, run.bellyY + 1.5, run.L * 0.42).applyMatrix4(o.matrixWorld);
    else _v.set(_p.x + vx * 6, _p.y + 1.5, _p.z + vz * 6);
    const speed = k.speed;
    const impulse = MCFG.sweepImpulse * clamp(speed / 50, 0.3, 1.3);
    try {
      const reached = ctx.damage?.apply({
        position: _v.clone(), radius: MCFG.sweepR, impulse, kind: 'impact', source: 'plane.mayday', velocity: new THREE.Vector3(vx * speed, 2, vz * speed),
        falloff: 'smooth', skip: skipPlanes,
      }) ?? 0;
      if (!run.ai && reached > 0 && run.phase === 'slide') run.meter += Math.min(6, reached * 1.2);
    } catch {
      /* damage off */
    }
    try {
      ctx.features.traffic?.blast(_v, 10, 14 * clamp(speed / 40, 0.4, 1.4));
      if (k.sweeps % 6 === 1) ctx.features.traffic?.panic(_v2.set(_v.x + vx * 140, _v.y, _v.z + vz * 140), 160);
    } catch {
      /* traffic off */
    }
    try {
      ctx.ragdolls?.throwAt(_v, 7, vx * speed * 0.8, 4, vz * speed * 0.8);
    } catch {
      /* ragdolls off */
    }
    // wingtips every other sweep (the wings flick cars into the barriers)
    if (k.main && !run.split && k.sweeps % 2 === 0) {
      const span = run.visual.dims.span * 0.42;
      for (const side of [1, -1]) {
        if (side === 1 && run.wingJ.L && run.tracked.brokenJoints.has(run.wingJ.L)) continue;
        if (side === -1 && run.wingJ.R && run.tracked.brokenJoints.has(run.wingJ.R)) continue;
        _v2.set(side * span, run.bellyY + 2.5, -run.L * 0.05).applyMatrix4(o.matrixWorld);
        try {
          ctx.damage?.apply({ position: _v2.clone(), radius: 4, impulse: impulse * 0.7, kind: 'impact', source: 'plane.mayday', velocity: new THREE.Vector3(vx * speed, 1, vz * speed), falloff: 'smooth', skip: skipPlanes });
          ctx.features.traffic?.blast(_v2, 6, 10);
        } catch {
          /* off */
        }
      }
    }
  }

  /** It stopped: the fire clock (land, if anything burns), the doors. */
  private stopped(run: Run): void {
    if (run.phase !== 'slide' && run.phase !== 'ditched') return;
    run.phase = 'stopped';
    run.stopT = 0;
    run.fireT = run.onWater ? -1 : run.hasFire || run.wings > 0 || run.split || run.meter >= MCFG.meterWing ? 0 : -1;
    run.evacAt = run.t + (run.ai ? 3 : 7);
    if (this.camRun === run && this.camMode === 'auto') this.lowCam.done = false; // it ends `hold` s after the stop
    const who = run.ai ? run.flight : 'CAPTAIN';
    this.radioBox.say(who, run.onWater ? 'Everybody out, onto the wings!' : 'Evacuate, evacuate, evacuate!', 3, true);
    if (!run.ai) this.radioBox.say('FO', 'Doors! F to evacuate. The fire is spreading to the tanks.', 3.2);
    this.ctx.events.emit('vibrate', { pattern: [40] });
  }

  private canEvac(): boolean {
    const r = this.player;
    return !!r && !r.ended && r.phase === 'stopped' && !r.evacOn && this.ctx.game.mode === 'plane' && this.ps.currentTracked === r.tracked;
  }

  /** F / EVACUATE / `mayday evac`: the slides inflate, the crowd streams out, you walk out with them as 'foot'. */
  evacuate(): string {
    const r = this.player;
    if (!r || r.ended) return 'error: no mayday on the ground';
    if (r.phase === 'flying' || r.phase === 'slide' || r.phase === 'ditched') return 'error: wait until it stops';
    if (!r.evacOn) this.startEvac(r);
    if (this.ctx.game.mode === 'plane' && this.ps.currentTracked === r.tracked) {
      // you walk out with them: on foot beside the front door, after the first slide is up
      const ctx = this.ctx;
      r.visual.root.updateWorldMatrix(true, false);
      const side = (r.visual.boardPoint.x >= 0 ? 1 : -1) * (r.onWater ? 1 : 1);
      _v.set(side * (r.hw + (r.onWater ? 4 : 9)), r.bellyY + (r.onWater ? r.hw * 2 : 0), r.L * 0.25).applyMatrix4(r.visual.root.matrixWorld);
      const spot = _v.clone();
      if (!r.onWater) {
        try {
          const g = ctx.world.groundHeightAt(spot.x, spot.z);
          if (Number.isFinite(g)) spot.y = g + 0.1;
        } catch {
          /* keep */
        }
      }
      setTimeout(() => {
        void ctx.control.become('foot').then(() => {
          const h = ctx.control.handoff();
          h.position.copy(spot);
          h.velocity.set(0, 0, 0);
          h.agl = 0;
          h.grounded = true;
          ctx.control.place(h);
        });
      }, 1300);
    }
    return '🛟 evacuate: slides out, everybody off';
  }

  private startEvac(run: Run): void {
    run.evacOn = true;
    this.evacRun = run;
    this.evac.start(run.visual, Math.max(8, Math.min(this.evac.cap, Math.round(run.pax * (1 - run.impactLoss)))), run.onWater, run.waterY);
    this.radioBox.say('CABIN', run.onWater ? 'Life vests on, out onto the wings!' : 'Jump and slide! Leave everything!', 2.6);
  }

  /** The fire reaches the centre tank: the final blast. */
  private blast(run: Run): void {
    const ctx = this.ctx;
    run.phase = 'blown';
    run.doneT = 0;
    const fc = run.visual.partByName.fuselageCenter?.object ?? run.visual.root;
    fc.getWorldPosition(_v);
    const c = _v.clone();
    ctx.fx.blast?.({ position: c, tier: 'huge', radius: 70, fireball: 30, source: 'mayday.tank' });
    if (this.evacRun === run) this.evac.blast(c.x, c.y, c.z, MCFG.blastSafeM);
    if (run.ai && run.sky && run.origOnCrash) {
      run.sky.tracked.onCrash = run.origOnCrash;
      run.origOnCrash = null;
    }
    try {
      ctx.breakup.explodeTotal(run.tracked);
    } catch {
      /* already gone */
    }
    if (run.ai && run.sky && !run.sky.gone) {
      ctx.skyTraffic?.control(run.skyId, null);
      try {
        ctx.skyTraffic?.markHit(run.sky);
      } catch {
        /* gone */
      }
    }
    this.radioBox.say('TOWER', 'The tanks went up!', 2.4, true);
  }

  // ═══════════════════════════════ frame ═══════════════════════════════

  /** AI mayday planes that stopped without a blast: removed once the camera is 1.5 km away (or after 6 min). */
  private parked: Run[] = [];

  private sweepParked(): void {
    const sky = this.ctx.skyTraffic;
    const cam = this.ctx.engine.camera.position;
    for (let i = this.parked.length - 1; i >= 0; i--) {
      const r = this.parked[i];
      const p = r.sky;
      const far = !p || p.gone || cam.distanceTo(p.pos) > 1500 || r.t > 360;
      r.t += 0.5;
      if (!far) continue;
      this.parked.splice(i, 1);
      if (p && !p.gone && sky) {
        try {
          sky.control(r.skyId, null);
          sky.remove(r.skyId);
        } catch {
          /* gone */
        }
      }
    }
  }

  private parkT = 0;

  update(dt: number): void {
    this.clock += dt;
    const ctx = this.ctx;
    this.parkT -= dt;
    if (this.parkT <= 0 && this.parked.length) {
      this.parkT = 0.5;
      this.sweepParked();
    }
    const pr = this.player;
    if (pr && !pr.ended) this.updatePlayer(pr, dt);
    const ar = this.ai;
    if (ar && !ar.ended) this.updateAi(ar, dt);
    if (this.evac.active) this.evac.update(dt, this.evacRun?.flood ?? 0);
    this.scar?.flush();
    this.rib?.flush();
    void ctx;
  }

  private updatePlayer(run: Run, dt: number): void {
    const ctx = this.ctx;
    const ps = this.ps;
    run.t += dt;
    const mine = ps.currentTracked === run.tracked;
    if (run.phase === 'flying') {
      if (!mine || !ps.active) {
        // you left it (respawn, another plane, Become): the mayday is over, quietly
        this.endRun(run, true);
        return;
      }
      this.failures.update(dt);
      if (this.glideOn) this.failures.f.drag = run.glide.spoiler * MCFG.spoilerCd;
      // sites every 2 s
      this.siteT -= dt;
      if (this.siteT <= 0) {
        this.siteT = MCFG.sitesEvery;
        const off = ctx.origin.offset;
        const s = ps.state;
        this.finder.refresh(s.position.x + off.x, s.position.z + off.z, s.position.y, this.want, this.clock);
        if (!this.chosen && this.finder.list.length) this.radio(0);
        else if (this.chosen) {
          // refresh the chosen one's distance / feasibility (same kind + name)
          const c = this.chosen;
          const i = this.finder.list.findIndex((x) => x.kind === c.kind && x.name === c.name);
          this.chosenIdx = i;
          if (i >= 0) {
            c.dist = this.finder.list[i].dist;
            c.feas = this.finder.list[i].feas;
            c.bearing = this.finder.list[i].bearing;
          } else {
            c.dist = len2(c.ax - s.position.x - off.x, c.az - s.position.z - off.z);
            c.bearing = ((Math.atan2(c.ax - s.position.x - off.x, -(c.az - s.position.z - off.z)) * 180) / Math.PI + 360) % 360;
          }
        }
      }
      // radio key: tap = next site, hold = auto-glide
      const inp = ctx.input;
      if (inp.held('mayday.radio') && inp.heldFor('mayday.radio') > 0.5 && !this.radioFired) {
        this.radioFired = true;
        ctx.events.emit('toast', { text: this.glide(), ms: 1800 });
      }
      if (inp.released('mayday.radio')) {
        if (!this.radioFired) ctx.events.emit('toast', { text: this.radio(), ms: 1600 });
        this.radioFired = false;
      }
      inp.pressed('mayday.radio');
      const st = ps.state;
      if (st.altitudeAgl < MCFG.braceAgl && !run.braced && st.verticalSpeed < 0) this.brace();
      this.whoopT -= dt;
      if (st.altitudeAgl < 260 && st.verticalSpeed < -12 && this.whoopT <= 0) {
        this.whoopT = 2.2;
        this.radioBox.whoop();
        this.radioBox.say('GPWS', 'TERRAIN · PULL UP', 1.6);
      }
      // a normal (gear-down) landing that rolls to a stop still evacuates
      if (st.onGround && !ps.crashed && st.groundSpeedKmh < 20) {
        run.phase = 'slide';
        run.touchT = run.t;
        run.trackers = [tracker(run.visual.root, run.tracked.body, true)];
        this.glideOff();
        this.stopped(run);
      }
      return;
    }
    if (run.phase === 'slide' || run.phase === 'ditched') this.slideFx(run, dt);
    this.afterStop(run, dt);
  }

  /** Shared by both: flooding, the fire clock, evacuation timing, blast, done → ticker. */
  private afterStop(run: Run, dt: number): void {
    if (run.onWater && run.phase !== 'flying') {
      run.flood = Math.min(1, run.flood + (run.evacOn ? MCFG.floodRateOpen : MCFG.floodRate) * dt);
      if (run.flood >= 1 && run.doneT < 0) {
        if (this.evacRun === run) this.evac.sinkInside();
        run.doneT = 0;
        this.radioBox.say('TOWER', `${run.flight} has gone under.`, 2.6);
      }
    }
    if (run.phase === 'stopped') {
      run.stopT += dt;
      if (!run.evacOn && run.t >= run.evacAt) this.startEvac(run);
      if (run.fireT >= 0) {
        run.fireT += dt;
        // the fire walks up the fuel trail to the wing box
        if (Math.floor(run.fireT) !== Math.floor(run.fireT - dt) && Math.floor(run.fireT) % 5 === 2 && run.fuelN < MCFG.fuelFires + 6) {
          run.fuelN++;
          const fc = run.visual.partByName.fuselageCenter?.object ?? run.visual.root;
          fc.getWorldPosition(_v);
          this.ctx.fx.fuelFire?.({ position: _v.clone().add(_v2.set((Math.random() - 0.5) * 14, -1.5, (Math.random() - 0.5) * 18)), size: 4 + run.fireT * 0.2, duration: 60, onWater: false });
        }
        if (run.fireT >= MCFG.fireClockS) this.blast(run);
      } else if (!run.onWater && run.evacOn && this.evacRun === run && this.evac.waiting === 0 && run.doneT < 0 && run.stopT > 12) run.doneT = 0;
    }
    if (run.doneT >= 0) {
      run.doneT += dt;
      if (run.doneT > 4 && !run.ended) this.finish(run);
    }
  }

  private updateAi(run: Run, dt: number): void {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    const p = run.sky;
    run.t += dt;
    if (!sky || !p || p.gone || (p.hit && run.phase !== 'blown')) {
      // shot down / boarded / despawned: its mayday is over
      if (run.phase === 'flying' || run.phase === 'slide') {
        run.impactLoss = Math.max(run.impactLoss, 0.9);
        this.finish(run);
      } else this.endRun(run, true);
      return;
    }
    this.aiPinT -= dt;
    if (this.aiPinT <= 0) {
      this.aiPinT = 2;
      sky.pin(run.skyId, 600);
      const off = ctx.origin.offset;
      const lab = run.phase === 'flying' ? `📻 ${run.flight} MAYDAY → ${run.site?.name ?? ''}` : run.phase === 'stopped' ? `📻 ${run.flight} · evacuating` : `📻 ${run.flight}`;
      mapEvents.push({ kind: 'crash', ax: p.pos.x + off.x, az: p.pos.z + off.z, radius: 250, label: lab, key: 'mayday.ai', seconds: 4 }, 4);
    }
    if (run.phase === 'slide' || run.phase === 'ditched') {
      this.slideFx(run, dt);
      if (run.phase === 'ditched' && run.speed < 1) this.stopped(run);
    }
    this.afterStop(run, dt);
  }

  /** Counts, the news headline, the done event. */
  private finish(run: Run): void {
    if (run.ended) return;
    const ctx = this.ctx;
    const P = run.pax;
    const base = clamp(run.impactLoss * (run.braced ? 0.8 : 1), 0, 1);
    let lost = P * base;
    if (this.evacRun === run && run.evacOn) {
      const n = Math.max(1, this.evac.count);
      const per = (P * (1 - base)) / n;
      lost += (this.evac.caught + (run.phase === 'blown' ? this.evac.waiting : 0)) * per;
    } else if (run.phase === 'blown' || (run.onWater && run.flood >= 1)) lost = P * Math.max(base, run.phase === 'blown' && run.stopT < 0 ? 0.92 : 1);
    run.lost = Math.min(P, Math.round(lost));
    run.safe = P - run.lost;
    const site = run.site?.name ?? this.chosen?.name ?? 'open ground';
    const verb = run.onWater ? `ditches in ${site}` : run.slideM > 30 ? `belly-lands on ${site}` : `comes down near ${site}`;
    const tail = run.safe === P ? 'everyone walks away' : run.safe === 0 ? 'no survivors' : `${run.safe} of ${P} walk away`;
    const text = `📰 BREAKING · ${run.flight} ${verb}: ${tail}${run.braced && run.safe > 0 ? ' · "the brace call saved us"' : ''}${run.split ? ' · the fuselage broke in three' : ''}`;
    ctx.events.emit('toast', { text, ms: 6000 });
    ctx.events.emit('mayday.done', { safe: run.safe, lost: run.lost, pax: P, site, ai: run.ai });
    run.phase = 'done';
    this.lastReport = text;
    if (run.ai && run.onWater && run.sky && !run.sky.gone) {
      // sunk: out of the sky
      const sky = ctx.skyTraffic;
      try {
        if (run.origOnCrash) run.sky.tracked.onCrash = run.origOnCrash;
        run.origOnCrash = null;
        sky?.control(run.skyId, null);
        sky?.remove(run.skyId);
      } catch {
        /* gone */
      }
    }
    this.endRun(run, false);
  }

  /** Release hooks / control. quiet = nobody needs a headline (left the plane, feature off). */
  private endRun(run: Run | null, quiet: boolean): void {
    if (!run || run.ended) return;
    run.ended = true;
    if (quiet && run.phase !== 'done') run.phase = 'off';
    const ps = this.ps;
    if (!run.ai) {
      if (ps.autopilot === this.apFn) ps.autopilot = null;
      this.glideOn = false;
      if (ps.currentTracked === run.tracked && ps.failures === this.failures.f) {
        this.failures.f.drag = 0;
        if (run.phase === 'off') ps.failures = null;
      }
      this.failures.stopTrail();
      this.rib?.clear();
      this.chosen = null;
    } else if (run.sky) {
      const sky = this.ctx.skyTraffic;
      if (run.origOnCrash) run.sky.tracked.onCrash = run.origOnCrash;
      run.origOnCrash = null;
      if (sky && !run.sky.gone && run.sky.ctrl) {
        if (run.touchT >= 0) this.parked.push(run); // stopped on the ground: held still (aiStep) until far away
        else sky.control(run.skyId, null); // still flying: back to its route
      }
    }
    if (this.camRun === run) {
      this.lowCam.stop();
      this.camRun = null;
    }
    // the crowd stays at the muster point a while (until the next mayday)
    if (quiet && this.evacRun === run) {
      this.evac.stop();
      this.evacRun = null;
    }
  }

  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const r = this.player && !this.player.ended ? this.player : null;
    const ps = this.ps;
    const flying = !!r && r.phase === 'flying' && ctx.game.mode === 'plane' && ctx.game.state === 'driving';
    this.radioBox.update(realDt, flying && (this.failures.kinds.includes('engines') || this.failures.f.thrust < 0.3));
    if (flying && r) {
      const s = ps.state;
      const c = this.chosen;
      let rel = NaN;
      let dist = 0;
      if (c) {
        const off = ctx.origin.offset;
        const dx = c.ax - off.x - s.position.x, dz = c.az - off.z - s.position.z;
        dist = len2(dx, dz);
        rel = ((((Math.atan2(dx, -dz) * 180) / Math.PI - s.heading + 540) % 360) + 360) % 360 - 180;
      }
      const g = this.glideOn ? `🛬 AUTO-GLIDE · ${r.glide.phase.toUpperCase()}${r.glide.handed ? ' · YOUR AIRCRAFT' : ''}` : '';
      this.hud.flight(realDt, {
        title: '📻 MAYDAY', flight: `${r.flight} · ${this.failures.labels().join(' · ')}${this.failures.kinds.includes('fuel') ? ` · FUEL ${Math.round(this.failures.fuelLeft * 100)}%` : ''}`,
        agl: s.altitudeAgl, vs: s.verticalSpeed, kmh: s.airspeedKmh, sites: this.finder.list, chosen: c, chosenIdx: this.chosenIdx, ap: g,
        hint: ctx.input.lastDevice === 'touch' ? '📻 tap = next site · hold = glide' : '` or Home: next site · hold = auto-glide · G gear',
        rel, dist,
      });
    } else this.hud.flight(realDt, null);
    const sr = this.player && (this.player.phase === 'slide' || (this.player.phase === 'stopped' && this.player.stopT < 3)) && !this.player.ended ? this.player : null;
    this.hud.structure(sr && !sr.onWater ? sr.meter : null);
    const er = this.evacRun && !this.evacRun.ended ? this.evacRun : this.player && !this.player.ended && this.player.phase === 'stopped' ? this.player : null;
    if (er && (er.phase === 'stopped' || er.phase === 'blown')) {
      const n = Math.max(1, this.evac.count);
      const per = (er.pax * (1 - er.impactLoss)) / n;
      const out = Math.round(this.evac.out * per);
      const clock = er.fireT >= 0 ? Math.max(0, MCFG.fireClockS - er.fireT) : -1;
      const fire = clock >= 0 ? `\n<span class="hot">🔥 tanks in ${Math.floor(clock / 60)}:${String(Math.floor(clock % 60)).padStart(2, '0')}</span>` : er.onWater ? `\n🌊 flooding ${Math.round(er.flood * 100)}%` : '';
      this.hud.evacuation(`${er.flight}\n🧍 ${er.evacOn ? out : 0} / ${er.pax} out${fire}${er.evacOn || er.ai ? '' : '\nF · EVACUATE'}`);
    } else this.hud.evacuation(null);
  }

  info(): MaydayInfo {
    const r = this.player && !this.player.ended ? this.player : this.player;
    const a = this.ai;
    const s = this.ps.state;
    return {
      active: !!r && !r.ended,
      failures: r ? r.kinds.slice() : [],
      site: this.chosen?.name ?? r?.site?.name ?? null,
      agl: r && !r.ended ? Math.round(s.altitudeAgl) : 0,
      meter: r ? Math.round(r.meter) : 0,
      slideM: r ? Math.round(r.slideM) : 0,
      pax: r?.pax ?? 0,
      safe: r?.safe ?? 0,
      lost: r?.lost ?? 0,
      phase: r?.phase ?? 'off',
      ai: a ? { id: a.skyId, flight: a.flight, phase: a.phase, site: a.site?.name ?? null } : null,
    };
  }

  /** `mayday cam low|cabin|follow|auto`. */
  setCam(m: MaydayCam): string {
    this.camMode = m;
    const ctx = this.ctx;
    if (m === 'low') {
      this.camRun = this.player && !this.player.ended ? this.player : this.ai && !this.ai.ended ? this.ai : null;
      if (!this.camRun) return 'error: no mayday to film';
      this.lowCam.start();
      return '🎥 low side shot';
    }
    this.lowCam.stop();
    if (m === 'cabin') {
      ctx.cameraRig.setMode('hood');
      return '🎥 cockpit';
    }
    if (m === 'follow') ctx.cameraRig.setMode('chase');
    return `🎥 ${m}`;
  }

  toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 2600 });
  }

  /** Agent / HUD: is a mayday plane flying (the radio action's gate). */
  get flying(): boolean {
    return !!this.player && !this.player.ended && this.player.phase === 'flying';
  }
}

const _surf = { y: 0, water: false };
const ds2 = (a: { x: number; z: number }, b: { x: number; z: number }) => (a.x - b.x) * (a.x - b.x) + (a.z - b.z) * (a.z - b.z);
const skipPlanes = (h: { spec: { kind: string } }) => h.spec.kind === 'plane';
void len3;
