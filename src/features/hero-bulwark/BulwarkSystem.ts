import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { DamageInput } from '../damage/types';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroCameraFn, HeroPower } from '../hero/types';
import { addRadialPetal } from '../hero-forms/Radial';
import { libMaterial } from '../../core/materials';
import { BW } from './config';
import { DomeMesh, Halos } from './DomeMesh';
import { Shards } from './Shards';
import { K_METEOR, Shell, type DomeGeo } from './Shell';
import type { BulwarkApi, DomePhase } from './types';

const NAME = 'heroBulwark';
type Src = 'key' | 'pad' | 'touch' | 'latch' | 'cage';

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _f = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const ZERO = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const smooth = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};
const easeOut = (x: number) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);

/** D01 clip ring: pooled input copies (a hit's own skip closure per slot reads which side its centre was on). */
const CLIP_RING = 16;

/**
 * T8-N10 · BULWARK: Kestrel spreads his arms and a hex ki dome blooms out of him (base 220 m → violet 600 m, Atlas ×3),
 * catches meteors, missiles, planes, debris, lightning and blasts on its shell, drains and cracks, and on RELEASE
 * throws everything back out (slow-mo, rim shockwave, rim blasts, sky flash, a sky of falling hex glass). Cage mode
 * throws it round a target instead (what is inside stays inside). Under 15 %: the last stand. A HeroPower (priority
 * 29: it claims FIRE / ALT / burst / X / F only while the dome stands) + the feature system (stepping in the FEATURE
 * fixedUpdate, after the hero's step). Everything LOCAL: centre / catch list / shards shifted on originShift.
 */
export class BulwarkSystem implements FeatureSystem, BulwarkApi {
  readonly name = NAME;
  readonly phone: boolean;
  phase: DomePhase = 'idle';
  private t = 0;
  private time = 0;
  /** Real-time clock of the shader effects (ripples, veins). */
  private clock = 0;
  private src: Src | null = null;
  // ── geometry (LOCAL) ──
  readonly geo: DomeGeo = { c: new THREE.Vector3(), R: 0, hemi: true, cage: false };
  /** Explicit radius (command / wheel), null = by form. */
  private rWant: number | null = null;
  private rFull = BW.rBase;
  private rStart = BW.r0;
  private shrink = 1;
  integrityK = 1;
  private lastHitT = -10;
  lastStand = false;
  private lastStandCam = 0;
  private breakPending = false;
  private fadeS = 1;
  private shattered = false;
  /** Cage: energy of blasts held inside, and whether a nuke-sized one went off. */
  private ventE = 0;
  private nukeInside = false;
  private cageLabel = '';
  private filmT = 0;
  private hummed = 0;
  private whiteK = 0;
  private pulse = 0;
  private insideK = 0;
  // ── camera ──
  private camOn = false;
  private camMode = 0;
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camSnap = true;
  private shakeK = 0;
  private cycleFn: (() => boolean) | null = null;
  private cyclePrev: (() => boolean) | null = null;
  private inCycle = false;
  // ── input ──
  private keyPrev = false;
  private padPrev = false;
  private padUntil = -1;
  private firePrev = false;
  private altPrev = false;
  private hintShown = false;
  private limited = false;
  private slowT = -1;
  private poseT = -1;
  private chipT = 0;
  // ── parts ──
  readonly shell: Shell;
  readonly mesh: DomeMesh;
  readonly halos: Halos;
  readonly shards: Shards;
  private removePower: (() => void) | null = null;
  private offs: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];
  private chip: HudButtonHandle | null = null;
  // ── D01 clip ring ──
  private readonly clipIn: DamageInput[] = [];
  private readonly clipSrcIn = new Uint8Array(CLIP_RING);
  private readonly clipSkip: (((h: Parameters<NonNullable<DamageInput['skip']>>[0]) => boolean) | undefined)[] = [];
  private clipHead = 0;
  private readonly clipFns: NonNullable<DamageInput['skip']>[] = [];
  // ── siege ──
  private siegeId = -1;
  private siegeT = 0;
  last = '';
  stats = { raised: 0, cages: 0, releases: 0, shatters: 0, drops: 0, lastStands: 0, blasts: 0, bolts: 0, maxCaught: 0, maxR: 0 };

  readonly power: HeroPower = {
    id: NAME,
    priority: 29,
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.endNow(),
    onHardReset: () => this.endNow(),
    command: (args, raw) => (args[0] === 'dome' || args[0] === 'bulwark' ? this.command(args.slice(1), raw) : null),
    status: (out) => {
      out.dome = this.phase === 'idle' ? null : { phase: this.phase, r: Math.round(this.geo.R), integrity: +this.integrityK.toFixed(2), caught: this.shell.count, cage: this.geo.cage };
    },
  };

  constructor(readonly ctx: GameContext) {
    this.phone = !!ctx.quality?.isMobile;
    this.shell = new Shell(ctx, this.geo, this.phone);
    this.shell.onHit = (dir, e, kind, stuck) => this.onShellHit(dir, e, kind, stuck);
    this.mesh = new DomeMesh(this.phone);
    this.halos = new Halos(64, this.mesh.u.uKi);
    this.shards = new Shards(ctx, this.phone, this.phone ? BW.shardsPhone : BW.shards);
    for (let i = 0; i < CLIP_RING; i++) {
      this.clipIn.push({ position: new THREE.Vector3(), radius: 0, impulse: 0, kind: 'explosion' });
      this.clipSkip.push(undefined);
      // one closure per ring slot (made once): skip what is on the other side of the shell from this hit's centre
      this.clipFns.push((hd) => {
        const c = hd.spec.center;
        if (this.phase !== 'idle' && this.shell.inside(c.x, c.y, c.z) !== (this.clipSrcIn[i] === 1)) return true;
        const o = this.clipSkip[i];
        return o ? o(hd) : false;
      });
    }
    this.registerInput();
    addRadialPetal({ id: 'dome', label: 'DOME', icon: '🛡', color: '#9fe8ff', pick: () => this.say(this.up ? this.drop() : this.raise()) });
  }

  hero(): HeroSystem | null {
    const h = this.ctx.features.hero;
    return h instanceof HeroSystem ? h : null;
  }
  private atlasGiant(): boolean {
    return !!this.ctx.features.heroAtlas?.giant;
  }
  get up(): boolean {
    return this.phase === 'grow' || this.phase === 'hold' || this.phase === 'inhale';
  }
  get center(): THREE.Vector3 {
    return this.geo.c;
  }
  get radius(): number {
    return this.geo.R;
  }
  integrity(): number {
    return this.integrityK;
  }
  inside(p: THREE.Vector3): boolean {
    return this.phase !== 'idle' && this.shell.inside(p.x, p.y, p.z);
  }

  /** Full radius by form (Atlas × 3; in the air: a bubble ≤ 120 m). */
  private formR(): number {
    const h = this.hero();
    const f = h?.state.form ?? 'base';
    let r = f === 'gold' ? BW.rGold : f === 'blue' ? BW.rBlue : f === 'violet' ? BW.rViolet : BW.rBase;
    if (this.atlasGiant()) r *= BW.atlasK;
    return r;
  }
  /** Energy the shell can take (by form, Atlas × 3). */
  private capE(): number {
    const h = this.hero();
    const f = h?.state.form ?? 'base';
    let c = f === 'gold' ? BW.capGold : f === 'blue' ? BW.capBlue : f === 'violet' ? BW.capViolet : BW.capBase;
    if (this.atlasGiant()) c *= BW.atlasK;
    return Math.max(1, c);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.mesh.mesh, this.halos.points, this.shards.pool.object);
    try {
      warmMaterials(ctx, [
        { material: this.mesh.material, geometry: this.mesh.mesh.geometry },
        { material: this.halos.material, points: true, geometry: this.halos.points.geometry },
        { material: libMaterial('glass'), instanced: 'color' },
      ]);
    } catch (err) {
      reportError('[heroBulwark] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('physicsBudget.cleanup', () => {
        if (this.phase !== 'idle') this.endNow();
        this.shards.clear();
      }),
    );
    const h = this.hero();
    if (h && !this.removePower) this.removePower = h.addPower(this.power);
  }

  dispose(): void {
    this.endNow();
    for (const f of this.offs) f();
    this.offs = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    this.chip = null;
    const h = this.hero();
    if (h && this.cycleFn && h.camCycleFirst === this.cycleFn) h.camCycleFirst = this.cyclePrev;
    const rp = this.removePower;
    this.removePower = null;
    rp?.();
    this.shell.dispose();
    this.mesh.dispose();
    this.halos.dispose();
    this.shards.dispose();
  }

  private shift(dx: number, dz: number): void {
    for (const v of [this.geo.c, this.camPos, this.camLook]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.shell.shift(dx, dz);
    this.shards.shift(dx, dz);
  }

  // ───────────────────────────── input ─────────────────────────────
  private registerInput(): void {
    const { input, ui } = this.ctx;
    const H = ['hero'] as const;
    input.registerAction('heroBulwark.hold', { label: 'Bulwark: hold = raise the ki dome (fire = RELEASE everything it caught, alt = CAGE, wheel = size, let go = drop)', keys: ['KeyL'], modes: H, kind: 'hold' });
    input.registerAction('heroBulwark.bigger', { label: 'Bulwark: dome bigger', keys: ['WheelUp'], modes: H, when: () => this.up });
    input.registerAction('heroBulwark.smaller', { label: 'Bulwark: dome smaller', keys: ['WheelDown'], modes: H, when: () => this.up });
    const add = (b: HudButtonHandle | null | undefined) => b && this.btns.push(b);
    const heroOk = () => {
      const h = this.hero();
      return !!h && h.active;
    };
    add(ui.addButton({
      id: 'heroBulwark.release', slot: 'r1', label: 'RELEASE', icon: '💥', modes: H, touchOnly: true, priority: 7,
      visible: () => heroOk() && (this.phase === 'grow' || this.phase === 'hold'),
      onPress: () => this.say(this.release()),
      progress: () => (this.up ? this.integrityK : -1),
    }));
    add(ui.addButton({
      id: 'heroBulwark.cage', slot: 'r2', label: 'CAGE', icon: '🔒', modes: H, touchOnly: true, priority: 7,
      visible: () => heroOk() && (this.phase === 'grow' || this.phase === 'hold') && !this.geo.cage,
      onPress: () => this.say(this.cage(null)),
    }));
    add(ui.addButton({
      id: 'heroBulwark.drop', slot: 'r4', label: 'DROP', icon: '⤓', modes: H, touchOnly: true, priority: 6,
      visible: () => heroOk() && this.up && (this.src === 'latch' || this.src === 'cage' || this.src === 'touch'),
      onPress: () => this.say(this.drop()),
    }));
    this.chip = ui.addButton({
      id: 'heroBulwark.chip', slot: 'chip', label: 'DOME', icon: '🛡', modes: H, priority: 6,
      visible: () => heroOk() && this.up,
      onPress: () => this.say(this.release()),
      active: () => this.lastStand,
    });
    add(this.chip);
  }

  private onAction(a: HeroActionId, ph: 'press' | 'release'): boolean {
    const inp = this.ctx.input;
    // the pad chord (D-pad ↑ + ←): its own buttons' meanings are swallowed while it is down and 0.6 s after
    const chord = inp.padDown('SPECIAL3') && inp.padDown('SPECIAL1');
    if ((a === 'slam' || a === 'formNext' || a === 'orb') && (chord || this.ctx.engine.time < this.padUntil)) return true;
    if (!this.up) return false;
    switch (a) {
      case 'fire':
      case 'alt':
      case 'blast':
        // read as edges in uiUpdate (one source for mouse / pad / touch)
        return true;
      case 'burst':
        if (ph === 'press') this.say(this.release());
        return true;
      case 'interact':
        if (ph === 'press') this.say(this.drop());
        return true;
      case 'form1':
      case 'form2':
      case 'form3':
      case 'formNext':
      case 'powerMenu':
        // a transformation mid-hold grows the dome
        return false;
      default:
        return true;
    }
  }

  /** Per frame (every state): L / the pad chord, FIRE / ALT edges, wheel, chip, sound, camera slot, timers. */
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const h = this.hero();
    this.clock += realDt;
    this.mesh.u.uClock.value = this.clock;
    this.mesh.tick(realDt);
    const active = !!h && h.active && (ctx.game.mode as string) === 'hero' && ctx.game.state === 'driving';
    if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) ctx.game.holdTimeScale(NAME, null);
    }
    if (this.poseT >= 0) {
      this.poseT -= realDt;
      if (this.poseT < 0 && !this.up) h?.pose(null);
    }
    const inp = ctx.input;
    const key = active && inp.held('heroBulwark.hold');
    const pad = active && inp.padDown('SPECIAL3') && inp.padDown('SPECIAL1');
    if (pad) this.padUntil = ctx.engine.time + 0.6;
    if (active && this.phase === 'idle') {
      if (key && !this.keyPrev) this.say(this.raise({ src: 'key' }));
      else if (pad && !this.padPrev) this.say(this.raise({ src: 'pad' }));
    }
    this.keyPrev = key;
    this.padPrev = pad;
    if (active && (this.phase === 'grow' || this.phase === 'hold')) {
      const s = this.src;
      const held = s === 'key' ? key : s === 'pad' ? active && (inp.padDown('SPECIAL3') || inp.padDown('SPECIAL1')) : true;
      if (!held) this.say(this.drop());
      // FIRE / ALT edges (mouse, pad RB / LB, phone FIRE / ALT)
      const fh = inp.held('weapon.fire');
      const ah = inp.held('weapon.alt');
      if (this.up) {
        if (fh && !this.firePrev) this.say(this.release());
        else if (ah && !this.altPrev) this.say(this.geo.cage ? this.uncage() : this.cage(null));
      }
      this.firePrev = fh;
      this.altPrev = ah;
      if (inp.pressed('heroBulwark.bigger')) this.say(this.resize(1 + BW.resizeStep));
      if (inp.pressed('heroBulwark.smaller')) this.say(this.resize(1 - BW.resizeStep));
    } else {
      this.firePrev = active && inp.held('weapon.fire');
      this.altPrev = active && inp.held('weapon.alt');
    }
    // the chip: 🛡 DOME 72 % (4 Hz)
    this.chipT -= realDt;
    if (this.chipT <= 0 && this.chip && this.up) {
      this.chipT = 0.25;
      this.chip.setLabel(`${this.geo.cage ? 'CAGE' : 'DOME'} ${Math.round(this.integrityK * 100)} %${this.shell.count ? ` · ${this.shell.count}` : ''}`);
    }
    // sound: the shell's tone (distance-weighted), the shard tinkle bed
    const snd = ctx.audio.cineBulwark;
    if (snd) {
      let lvl = 0;
      if (this.phase !== 'idle' && this.phase !== 'fade') {
        const d = ctx.engine.camera.position.distanceTo(this.geo.c);
        const near = Math.abs(d - this.geo.R);
        lvl = clamp(1.4 - near / Math.max(80, this.geo.R * 1.5), 0.25, 1);
      } else if (this.phase === 'fade') lvl = Math.max(0, 1 - this.t / this.fadeS) * 0.5;
      snd.hum(lvl, this.integrityK, this.phase === 'grow' ? 1 : 0, this.lastStand);
      if (this.shards.live > 0 && this.shards.sample(_p)) snd.tinkle(_p, this.shards.airborne(), realDt);
    }
    // the camera slot: another shot ended → ours comes back; C cycles our shots while it stands
    if (h) {
      if (this.cycleFn === null) {
        this.cycleFn = () => {
          if (this.inCycle) return false;
          if (this.camOn && this.up) {
            this.camMode = (this.camMode + 1) % 4;
            this.camSnap = true;
            ctx.events.emit('toast', { text: ['🎥 wide', '🎥 hero close-up', '🎥 sky view', '🎥 inside, looking up'][this.camMode], ms: 1000 });
            return true;
          }
          this.inCycle = true;
          try {
            return this.cyclePrev ? this.cyclePrev() : false;
          } finally {
            this.inCycle = false;
          }
        };
      }
      if (h.camCycleFirst !== this.cycleFn) {
        this.cyclePrev = h.camCycleFirst;
        h.camCycleFirst = this.cycleFn;
      }
      if (this.phase !== 'idle') {
        this.camOn = h.cam.override === this.camFn;
        const want = (this.up || (this.phase === 'fade' && this.t < 1.6)) && (this.src !== 'pad' || this.t > 0.2);
        if (want && !this.camOn && !h.cameraBusy && active) {
          h.cameraOverride(this.camFn);
          this.camOn = true;
          this.camSnap = true;
        }
      }
    }
    this.shakeK = Math.max(0, this.shakeK - realDt * 1.6);
  }

  say(msg: string): void {
    if (!msg) return;
    this.last = msg;
    if (msg.startsWith('error:') || msg.startsWith('🛡')) this.ctx.events.emit('toast', { text: msg.replace(/^error: /, '🛡 '), ms: 1800 });
  }

  // ───────────────────────────── phases ─────────────────────────────
  /** Raise it round the hero (src: what holds it; latch = until release / drop). */
  raise(o: { r?: number; form?: string; src?: Src } = {}): string {
    const ctx = this.ctx;
    const h = this.hero();
    if (!h || !h.active) return 'error: become the hero first (become hero)';
    const src = o.src ?? 'latch';
    if (this.up) {
      if (src === 'latch') this.src = 'latch';
      if (o.r) this.rWant = clamp(o.r, 20, 6000);
      return `dome: already up (${Math.round(this.geo.R)} m)`;
    }
    if (ctx.features.heroGround?.busy) return 'error: put the slab down first';
    if (ctx.features.heroVortex?.busy) return 'error: the Maelstrom is up';
    if (h.state.grabbing) return 'error: let go of what you hold first';
    if (this.phase === 'fade') this.finish();
    this.src = src;
    this.rWant = o.r ? clamp(o.r, 20, 6000) : null;
    const s = h.state;
    this.geo.cage = false;
    this.geo.hemi = s.agl < BW.bubbleAgl || this.atlasGiant();
    this.placeCenter(h, 1);
    this.begin();
    if (!this.atlasGiant()) {
      h.pose('brace', false);
      h.limit?.(NAME, this.geo.hemi ? BW.walk : BW.fly);
      this.limited = true;
    }
    h.fovPunch?.(5);
    ctx.audio.cineBulwark?.raise(this.geo.c, this.rFull / 600);
    this.emit('raise');
    this.stats.raised++;
    if (!this.hintShown && ctx.input.lastDevice === 'keyboard' && src === 'key') {
      this.hintShown = true;
      ctx.events.emit('toast', { text: '🛡 BULWARK · keep L down · left mouse RELEASE (throw it all back) · right mouse CAGE · wheel size · let go = drop', ms: 4200 });
    }
    return `🛡 dome rising (${Math.round(this.rFull)} m${this.geo.hemi ? '' : ', a bubble'}, holds ${Math.round(this.capE())} meteor hits)`;
  }

  /** Common start of a dome / cage: grow from r0, fresh shell. */
  private begin(): void {
    this.phase = 'grow';
    this.t = 0;
    this.rFull = this.targetR();
    this.rStart = Math.min(BW.r0, this.rFull * 0.5);
    this.geo.R = 1;
    this.integrityK = 1;
    this.lastHitT = this.time;
    this.lastStand = false;
    this.breakPending = false;
    this.shattered = false;
    this.ventE = 0;
    this.nukeInside = false;
    this.shrink = 1;
    this.pulse = 0;
    this.whiteK = 0;
    this.camSnap = true;
    this.camMode = 0;
    this.filmT = 0.8;
    this.mesh.clearCracks();
    this.mesh.clearHits();
    this.mesh.mesh.visible = true;
    // a fresh shell body where the dome is now (a kinematic jump would fling what it sweeps)
    this.shell.removeCollider();
  }

  private targetR(): number {
    const h = this.hero();
    if (this.geo.cage) return this.rWant ?? BW.cagePoint;
    let r = this.rWant ?? this.formR();
    if (!this.geo.hemi) r = Math.min(r, BW.bubbleMax * (this.atlasGiant() ? BW.atlasK : 1));
    void h;
    return r;
  }

  /** The centre on the hero: the ground under him (hemisphere) or his body (bubble). k = follow rate (1 = snap). */
  private placeCenter(h: HeroSystem, k: number): void {
    const p = h.state.position;
    if (this.geo.hemi) {
      const g = this.ground(p.x, p.z);
      const c = this.geo.c;
      c.x += (p.x - c.x) * k;
      c.z += (p.z - c.z) * k;
      c.y += (g - c.y) * k;
      if (k >= 1) c.set(p.x, g, p.z);
    } else this.geo.c.lerp(p, k);
  }

  /** Throw it round a target (LOCAL point; null = the crosshair). */
  cage(target: THREE.Vector3 | null, r?: number, label?: string): string {
    const ctx = this.ctx;
    const h = this.hero();
    if (!h || !h.active) return 'error: become the hero first (become hero)';
    let kindR = BW.cagePoint;
    let what = label ?? 'the crosshair';
    if (!target) {
      const t = h.aimNow?.() ?? h.target;
      if (t) {
        _a.copy(t.point);
        const lab = (t.label || t.kind).toLowerCase();
        what = t.label || t.kind;
        if (/ufo|saucer|mothership/.test(lab)) kindR = BW.cageUfo;
        else if (t.kind === 'creature' || /kaiju|titan|monster/.test(lab)) kindR = BW.cageKaiju;
        else if (t.kind === 'plane') kindR = BW.cagePlane;
        else if (t.kind === 'building') kindR = 110;
      } else {
        const s = h.state;
        const cp = Math.cos(s.pitch);
        _a.set(s.position.x + Math.sin(s.yaw) * cp * 200, s.position.y + Math.sin(s.pitch) * 200, s.position.z + Math.cos(s.yaw) * cp * 200);
      }
    } else {
      _a.copy(target);
      const lab = what.toLowerCase();
      if (/ufo|saucer|mothership/.test(lab)) kindR = BW.cageUfo;
      else if (/kaiju|titan|monster|creature/.test(lab)) kindR = BW.cageKaiju;
      else if (/plane|jet|jumbo/.test(lab)) kindR = BW.cagePlane;
    }
    const R = clamp(r ?? kindR, 20, 3000);
    const g = this.ground(_a.x, _a.z);
    const air = _a.y - g > R * 0.8;
    // a running dome becomes the cage (what it caught is let go first)
    if (this.up) this.shell.dropAll();
    this.src = this.src === 'key' || this.src === 'pad' ? this.src : 'cage';
    this.geo.cage = true;
    this.geo.hemi = !air;
    this.geo.c.set(_a.x, air ? _a.y : g, _a.z);
    this.rWant = R;
    this.begin();
    this.cageLabel = what;
    // he stays OUTSIDE, arms out, keeping it shut
    const p = h.state.position;
    if (this.shell.inside(p.x, p.y, p.z, BW.cageStandOff * 0.5)) {
      this.shell.radial(p.x, p.y, p.z, _v);
      if (_v.lengthSq() < 0.01) _v.set(Math.sin(h.state.yaw), 0, Math.cos(h.state.yaw)).negate();
      _w.copy(this.geo.c).addScaledVector(_v, R + BW.cageStandOff);
      _w.y = Math.max(_w.y, this.ground(_w.x, _w.z) + 2);
      h.teleport(_w);
    }
    h.look?.(this.geo.c);
    if (this.limited) h.limit?.(NAME, null);
    this.limited = false;
    h.pose('brace', true);
    h.fovPunch?.(6);
    ctx.audio.cineBulwark?.raise(this.geo.c, R / 300);
    this.emit('cage');
    this.stats.cages++;
    return `🛡 CAGE round ${what} (${Math.round(R)} m): what is inside stays inside`;
  }

  /** Alt again in cage mode: the cage lets go of its target and comes back round him. */
  private uncage(): string {
    if (!this.geo.cage) return '';
    this.shell.dropAll();
    const src = this.src;
    this.geo.cage = false;
    this.phase = 'idle';
    const r = this.raise({ src: src === 'cage' ? 'latch' : (src ?? 'latch') });
    return r;
  }

  /** Wheel / command: ± size. */
  resize(k: number): string {
    if (!this.up) return 'error: no dome';
    const lim = this.geo.cage ? 3000 : this.formR();
    const cur = this.rWant ?? this.rFull;
    this.rWant = clamp(cur * k, Math.max(20, lim * BW.resizeMin), Math.max(40, lim * BW.resizeMax));
    if (!this.geo.hemi && !this.geo.cage) this.rWant = Math.min(this.rWant, BW.bubbleMax * 2);
    return `dome: ${Math.round(this.rWant)} m`;
  }

  /** RELEASE: inhale (0.35 s), then everything it caught goes back out. */
  release(): string {
    if (!this.up) return 'error: no dome to release (hold L / dome)';
    if (this.phase === 'inhale') return 'dome: releasing';
    const ctx = this.ctx;
    const h = this.hero();
    this.phase = 'inhale';
    this.t = 0;
    h?.fovPunch?.(-4);
    h?.pose('powerUp', false);
    this.stinger('hit');
    ctx.audio.cineBulwark?.inhale(this.geo.c, this.geo.R / 600);
    this.emit('inhale');
    return `🛡 RELEASE: ${this.shell.count} caught things going back out`;
  }

  /** The burst at the end of the inhale (or the shell breaking under the last stand). */
  private burst(forced: boolean): void {
    const ctx = this.ctx;
    const h = this.hero();
    const g = this.geo;
    const R = g.R;
    const spent = 1 - this.integrityK;
    const caught = this.shell.count;
    const E = this.shell.energy();
    // the slow-mo burst
    try {
      ctx.game.slowMo(BW.slow, BW.slowS);
    } catch {
      /* game */
    }
    const shatter = forced || this.integrityK <= BW.shatterBelow;
    // phase first: our D01 clip lets our own blasts through
    this.phase = 'fade';
    this.t = 0;
    this.fadeS = shatter ? 0.2 : 1.2;
    this.shattered = shatter;
    const n = this.shell.throwAll(1 + spent * 0.35);
    this.shell.removeCollider();
    // the rim shockwave (a full dome flattens what stands just outside)
    try {
      _p.copy(g.c);
      if (!g.hemi) _p.y = this.ground(_p.x, _p.z);
      ctx.features.shockwave?.spawn({
        position: _p, tier: R > 350 ? 'huge' : 'medium', reach: R + BW.rimReach, inner: g.cage ? 0 : R * 0.95,
        strength: 0.55 + spent * 0.9 + Math.min(0.6, E * 0.01), source: 'hero.bulwark', damage: true, airOnly: !g.hemi,
      });
    } catch (err) {
      reportError('[heroBulwark] rim wave failed', err);
    }
    // F01 'medium' blasts at 6 points on the rim
    const nb = this.phone ? 4 : 6;
    for (let i = 0; i < nb; i++) {
      const a = (i / nb) * Math.PI * 2 + this.time;
      _p.set(g.c.x + Math.sin(a) * R, 0, g.c.z + Math.cos(a) * R);
      _p.y = g.hemi ? this.ground(_p.x, _p.z) + 2 : g.c.y;
      try {
        ctx.fx.blast?.({ position: _p, tier: 'medium', damage: true, radius: 18 + R * 0.03, source: 'hero.bulwark', fires: false });
      } catch {
        /* fx */
      }
    }
    // the sky flash (pooled light)
    try {
      ctx.fx.flash?.(g.c.x, g.c.y + R * 0.4, g.c.z, 12 + R * 0.02, 1.6, R * 3);
    } catch {
      /* fx */
    }
    // cage: the held energy vents up as a column (+ a mushroom if a nuke went off inside)
    if (g.cage && (this.ventE > 0.2 || caught > 0)) {
      _p.set(g.c.x, g.hemi ? g.c.y : this.ground(g.c.x, g.c.z), g.c.z);
      try {
        ctx.fx.plume?.({ position: _p, kind: this.nukeInside ? 'mushroom' : 'smoke', height: R * (this.nukeInside ? 8 : 4), width: R * (this.nukeInside ? 3 : 1.4), life: 90, glow: 0.9, source: 'hero.bulwark' });
        _w.set(g.c.x, g.c.y + R * 0.85, g.c.z);
        ctx.fx.blast?.({ position: _w, tier: this.nukeInside ? 'huge' : 'medium', damage: false, fireball: R * 0.3, source: 'hero.bulwark', fires: false, shock: false });
      } catch {
        /* fx */
      }
    }
    // the shell: hex glass falling out of the sky, or it fades
    if (shatter) {
      const ki = h?.kiColor ?? [0.6, 0.85, 1];
      this.shards.burst(g.c, R, g.hemi, this.phone ? BW.shardsPhone : BW.shards, 18 + R * 0.04, ki);
      this.stats.shatters++;
    }
    // people: the shell held → the city cheers
    if (!g.cage) {
      try {
        ctx.npcs.cheerAway?.(g.c, 0, 5, R * 1.2);
      } catch {
        /* npcs */
      }
    }
    this.pulse = 1.4;
    this.stinger(shatter ? 'choir' : 'hit');
    ctx.audio.cineBulwark?.burst(g.c, R / 600, shatter);
    h?.fovPunch?.(12);
    this.shakeK = 1;
    h?.shake?.(0.8);
    ctx.events.emit('vibrate', { pattern: [60, 40, 260] });
    if (this.lastStand) this.exitLastStand(true);
    this.emit(shatter ? 'shatter' : 'burst');
    this.stats.releases++;
    this.releaseHero(true);
    this.say(`🛡 ${shatter ? 'SHATTER' : 'BURST'}: ${n} thrown back out`);
  }

  /** Let it fade (nothing thrown back: what it holds falls). */
  drop(): string {
    if (!this.up) return this.phase === 'idle' ? 'error: no dome' : `dome: ${this.phase}`;
    const ctx = this.ctx;
    const n = this.shell.dropAll();
    this.shell.removeCollider();
    this.phase = 'fade';
    this.t = 0;
    this.fadeS = 0.9;
    if (this.lastStand) this.exitLastStand(false);
    ctx.audio.cineBulwark?.drop(this.geo.c, this.geo.R / 600);
    this.emit('drop');
    this.stats.drops++;
    this.releaseHero(false);
    return `dome: dropped (${n} fell)`;
  }

  private releaseHero(burst: boolean): void {
    const h = this.hero();
    if (!h) return;
    if (this.limited) h.limit?.(NAME, null);
    this.limited = false;
    if (burst) {
      h.pose('powerBurst', false);
      this.poseT = 0.9;
    } else h.pose(null);
    this.src = null;
  }

  private finish(): void {
    this.phase = 'idle';
    this.t = 0;
    this.mesh.mesh.visible = false;
    this.shell.clear();
    const h = this.hero();
    if (h && h.cam.override === this.camFn) h.cameraOverride(null);
    this.camOn = false;
    this.geo.cage = false;
  }

  /** Everything off now (R, Become away, cleanup, dispose): held things fall where they are. */
  endNow(): void {
    if (this.lastStand) this.exitLastStand(false);
    if (this.phase === 'idle' && !this.limited && !this.camOn) return;
    this.shell.clear();
    this.releaseHero(false);
    this.ctx.game.holdTimeScale(NAME, null);
    this.slowT = -1;
    this.finish();
    this.releaseSiege();
  }

  // ───────────────────────────── the last stand ─────────────────────────────
  private enterLastStand(): void {
    if (this.lastStand) return;
    this.lastStand = true;
    const ctx = this.ctx;
    const h = this.hero();
    try {
      ctx.audio.music?.holdNote(NAME, true);
    } catch {
      /* f14 */
    }
    if (h && !this.atlasGiant()) h.pose('kneel', false);
    h?.charge(0.6);
    h?.fovPunch?.(6);
    this.lastStandCam = 2.2;
    this.camSnap = true;
    ctx.ui.setCinematic?.(NAME, true);
    this.emit('lastStand');
    this.stats.lastStands++;
    ctx.events.emit('toast', { text: '🛡 LAST STAND · hold it!', ms: 1600 });
  }

  private exitLastStand(cheer: boolean): void {
    if (!this.lastStand) return;
    this.lastStand = false;
    const ctx = this.ctx;
    try {
      ctx.audio.music?.holdNote(NAME, false);
    } catch {
      /* f14 */
    }
    ctx.ui.setCinematic?.(NAME, false);
    if (this.up && !this.atlasGiant()) this.hero()?.pose('brace', this.geo.cage);
    if (cheer) {
      try {
        ctx.npcs.cheerAway?.(this.geo.c, 0, 6, this.geo.R * 1.5);
      } catch {
        /* npcs */
      }
    }
  }

  // ───────────────────────────── hits ─────────────────────────────
  private onShellHit(dir: THREE.Vector3, e: number, kind: 'meteor' | 'body' | 'plane' | 'blast' | 'bolt', stuck: boolean): void {
    if (!this.up) return;
    const g = this.geo;
    const drain = e / this.capE();
    this.integrityK = Math.max(0, this.integrityK - drain);
    this.lastHitT = this.time;
    const k = clamp(0.35 + Math.sqrt(e) * 0.3, 0.35, 1.8);
    this.mesh.hit(dir, this.clock, k);
    const cell = (g.R * 1.4) / BW.cells;
    this.mesh.paint(dir, g.R, cell * (0.8 + Math.sqrt(e) * 0.6), clamp(drain * 5 + 0.12, 0.08, 0.9));
    if (kind === 'bolt') this.mesh.bolt(dir, this.clock);
    _p.copy(g.c).addScaledVector(dir, g.R);
    this.ctx.audio.cineBulwark?.hit(_p, Math.min(1.5, k), kind);
    this.shakeK = Math.min(1, this.shakeK + 0.08 + e * 0.03);
    const h = this.hero();
    if (e > 4) h?.shake?.(Math.min(0.6, e * 0.02));
    if (this.integrityK < BW.lastStand && !this.lastStand) this.enterLastStand();
    if (this.integrityK <= 0) this.breakPending = true;
    if (kind === 'blast') this.stats.blasts++;
    if (kind === 'bolt') this.stats.bolts++;
    this.stats.maxCaught = Math.max(this.stats.maxCaught, this.shell.count);
    if (e > 2 || stuck) this.emit('hit');
  }

  /**
   * D01 hook: a hit whose reach crosses the shell → a pooled copy whose targets on the other side from its centre are
   * skipped (a dome keeps the inside safe, a cage keeps the blast in). Splashes on the shell (ripple, cracks, drain).
   */
  clip(input: DamageInput): DamageInput {
    if (!this.up) return input;
    const g = this.geo;
    const p = input.position;
    const d = this.shell.radial(p.x, p.y, p.z, _f);
    const r = Math.max(0, input.radius);
    if (Math.abs(d - g.R) > r) return input;
    // on the glass itself (a rocket / meteor that hit the collider) counts as the side it came from
    const srcIn = g.cage ? d < g.R + 2 : d < g.R - 2;
    const e = (Math.max(1, input.impulse) * Math.max(1, r)) / BW.blastE;
    if (input.source !== 'hero.bulwark') {
      this.onShellHit(_f, e, 'blast', false);
      if (g.cage && srcIn) {
        this.ventE += e;
        if (r > 150 || (input.source ?? '').includes('nuke')) this.nukeInside = true;
      }
    }
    const i = this.clipHead;
    this.clipHead = (i + 1) % CLIP_RING;
    const out = this.clipIn[i] as unknown as Record<string, unknown>;
    for (const key in out) out[key] = undefined;
    Object.assign(out, input);
    const orig = input.skip;
    this.clipSkip[i] = orig;
    this.clipSrcIn[i] = srcIn ? 1 : 0;
    const ci = out as unknown as DamageInput;
    ci.skip = this.clipFns[i];
    return ci;
  }

  /** E03 hook: a bolt ending inside the dome ends on its shell, right above, and crawls over it. */
  bolt(p: THREE.Vector3): boolean {
    if (!this.up || this.geo.cage) return false;
    const g = this.geo;
    if (!this.shell.inside(p.x, p.y, p.z, 1)) return false;
    const dx = p.x - g.c.x, dz = p.z - g.c.z;
    const h2 = g.R * g.R - dx * dx - dz * dz;
    p.y = g.c.y + Math.sqrt(Math.max(0, h2)) + 0.5;
    this.shell.radial(p.x, p.y, p.z, _f);
    this.onShellHit(_f, 1.5, 'bolt', false);
    return true;
  }

  // ───────────────────────────── stepping ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.phase === 'idle') return;
    const h = this.hero();
    if (!h) {
      this.endNow();
      return;
    }
    this.time += dt;
    this.t += dt;
    try {
      if (this.breakPending && this.up) {
        this.breakPending = false;
        this.burst(true);
        return;
      }
      const g = this.geo;
      // the centre follows him (not a cage); a teleport far away = he lets go
      if (!g.cage && this.up) {
        const p = h.state.position;
        if (len2xz(p.x - g.c.x, p.z - g.c.z) > Math.max(200, g.R * 1.5)) {
          this.say(this.drop());
          return;
        }
        this.placeCenter(h, Math.min(1, dt * 6));
      } else if (g.cage && this.up) {
        const p = h.state.position;
        if (len2xz(p.x - g.c.x, p.z - g.c.z) > g.R + 1500) {
          this.say(this.drop());
          return;
        }
      }
      switch (this.phase) {
        case 'grow': {
          this.rFull += (this.targetR() - this.rFull) * Math.min(1, dt * 2);
          const fs = BW.firstS, gs = Math.max(fs + 0.1, BW.growS);
          if (this.t < fs) g.R = this.rStart * smooth(this.t / fs) + 1;
          else g.R = this.rStart + (this.rFull - this.rStart) * easeOut((this.t - fs) / (gs - fs));
          if (this.t >= gs) {
            this.phase = 'hold';
            this.t = 0;
            this.emit('full');
            this.ctx.audio.cineBulwark?.full(g.c, g.R / 600);
          }
          break;
        }
        case 'hold':
          // form changes / resizes ease in
          this.rFull += (this.targetR() - this.rFull) * Math.min(1, dt * 1.5);
          g.R += (this.rFull - g.R) * Math.min(1, dt * 3);
          // regeneration after a quiet spell
          if (this.time - this.lastHitT > BW.regenDelay) this.integrityK = Math.min(1, this.integrityK + BW.regen * dt);
          if (this.lastStand && this.integrityK > BW.lastStand + 0.1) this.exitLastStand(true);
          break;
        case 'inhale': {
          const u = clamp(this.t / BW.inhaleS, 0, 1);
          this.shrink = 1 - 0.08 * smooth(u);
          this.pulse = u * 0.8;
          g.R = this.rFull * this.shrink;
          if (u >= 1) {
            this.burst(false);
            return;
          }
          break;
        }
        case 'fade':
          if (this.t >= this.fadeS) this.finish();
          break;
      }
      if (this.up) {
        this.shell.stepCollider(dt, true);
        if (this.phase !== 'inhale') this.shell.step(dt);
        this.stats.maxR = Math.max(this.stats.maxR, Math.round(g.R));
        this.stepPeople(dt);
      }
      this.stepSiege(dt);
    } catch (err) {
      reportError('[heroBulwark] step failed', err);
      this.endNow();
    }
  }

  private stepPeople(dt: number): void {
    this.filmT -= dt;
    if (this.filmT > 0) return;
    this.filmT = 4;
    const g = this.geo;
    try {
      // people come out and film the fire pressed against the glass
      this.ctx.npcs.film?.(g.c, true, 0, g.R * 1.3, 0.35);
    } catch {
      /* npcs */
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    void alpha;
    this.shards.update(dt, BW.shardLife);
    const m = this.mesh.mesh;
    if (this.phase === 'idle') {
      m.visible = false;
      this.halos.begin();
      this.halos.end();
      return;
    }
    const ctx = this.ctx;
    const h = this.hero();
    const g = this.geo;
    const u = this.mesh.u;
    m.position.copy(g.c);
    m.visible = true;
    u.uR.value = Math.max(1, g.R);
    u.uHemi.value = g.hemi ? 1 : 0;
    u.uCells.value = BW.cells;
    u.uRipple.value = BW.rippleSpeed;
    u.uIntegrity.value = this.integrityK;
    let fade = 1;
    if (this.phase === 'grow') fade = smooth(this.t / 0.25);
    else if (this.phase === 'fade') fade = 1 - smooth(this.t / Math.max(0.05, this.fadeS));
    u.uFade.value = fade;
    this.whiteK += ((this.lastStand ? 1 : 0) - this.whiteK) * Math.min(1, dt * 2.5);
    u.uWhite.value = this.whiteK;
    this.pulse = Math.max(0, this.pulse - dt * (this.phase === 'inhale' ? 0 : 1.6));
    u.uPulse.value = this.pulse + (this.lastStand ? 0.25 + 0.25 * Math.sin(this.time * 9) : 0);
    const cam = ctx.engine.camera.position;
    const inside = this.shell.inside(cam.x, cam.y, cam.z) ? 1 : 0;
    this.insideK += (inside - this.insideK) * Math.min(1, dt * 4);
    u.uInside.value = this.insideK;
    if (h) {
      const ki = h.kiColor;
      u.uKi.value.setRGB(ki[0], ki[1], ki[2]);
    }
    // halos round what it holds
    this.halos.begin();
    if (this.shell.count) {
      this.haloGlow = (0.75 + 0.25 * Math.sin(this.time * 5)) * fade;
      this.shell.forEachHeld(this.haloVisit);
    }
    this.halos.end();
  }

  private haloGlow = 1;
  private readonly haloVisit = (x: number, y: number, z: number, size: number, kind: number): void => {
    this.halos.push(x, y, z, size * (kind === K_METEOR ? 1.6 : 1.2), this.haloGlow);
  };

  // ───────────────────────────── camera ─────────────────────────────
  private readonly camFn: HeroCameraFn = (dt, out) => {
    const h = this.hero();
    if (!h || this.phase === 'idle' || (this.phase === 'fade' && this.t > 1.6)) {
      this.camOn = false;
      return false;
    }
    const s = h.state;
    const g = this.geo;
    const c = h.centerOf ? h.centerOf(_a) : _a.copy(s.position);
    const R = Math.max(20, g.R);
    const kL = this.camSnap ? 1 : 1 - Math.exp(-dt * 3.5);
    this.camSnap = false;
    let fov = BW.camFov;
    const cp = Math.cos(s.pitch);
    _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    this.lastStandCam = Math.max(0, this.lastStandCam - dt);
    const mode = this.lastStandCam > 0 ? 1 : this.camMode;
    if (g.cage && mode === 0) {
      // the cage: over his shoulder, the dome in front of him
      _v.set(c.x - fx * 14 - fz * 4, c.y + 6, c.z - fz * 14 + fx * 4);
      _w.copy(g.c);
      _w.y += R * 0.35;
      fov = 66;
    } else if (mode === 1) {
      // hero close-up from a low angle in front of him, the shell above
      _v.set(c.x + fx * 4.5 - fz * 1.6, c.y - 0.6, c.z + fz * 4.5 + fx * 1.6);
      _w.set(c.x, c.y + 1.6, c.z);
      fov = 58;
    } else if (mode === 2) {
      // sky view: high outside, the whole shell in frame
      _v.copy(g.c).addScaledVector(_f.set(fx, 0, fz), -R * 1.7);
      _v.y = g.c.y + R * 0.9;
      _w.copy(g.c);
      _w.y += R * 0.25;
      fov = 55;
    } else if (mode === 3) {
      // inside, at his feet, looking up at the lattice
      _v.set(c.x - fx * 3, c.y - 0.4, c.z - fz * 3);
      _w.set(c.x + fx * 40, c.y + 120, c.z + fz * 40);
      fov = 80;
    } else {
      // wide low angle behind him on the look: the arc of the shell fills the frame
      const D = 14 + R * 0.11;
      _v.copy(c).addScaledVector(_f, -D);
      _v.y = c.y + 2 + D * 0.18;
      _w.copy(c).addScaledVector(_f, D * 0.8);
      _w.y += R * 0.18 * (1 - Math.max(0, Math.sin(s.pitch)));
      fov = BW.camFov;
    }
    const gy = this.ground(_v.x, _v.z) + 1.2;
    if (_v.y < gy) _v.y = gy;
    this.camPos.lerp(_v, kL);
    this.camLook.lerp(_w, kL);
    out.position.copy(this.camPos);
    if (this.shakeK > 0) {
      const k = this.shakeK * 0.35;
      out.position.x += Math.sin(this.clock * 37.1) * k;
      out.position.y += Math.sin(this.clock * 29.3) * k;
    }
    _m.lookAt(out.position, this.camLook, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = fov;
    return true;
  };

  // ───────────────────────────── siege ─────────────────────────────
  /** A scripted mix aimed at the dome: meteors, artillery + cruise missiles, one airliner (whatever exists). */
  siege(meteors: boolean, missiles: boolean, plane: boolean): string {
    if (!this.up) return 'error: raise the dome first (dome)';
    const ctx = this.ctx;
    const g = this.geo;
    const parts: string[] = [];
    const ms = ctx.features.meteors;
    if (meteors && ms) {
      const n = this.phone ? 14 : 26;
      let ok = 0;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const rr = Math.sqrt(Math.random()) * Math.max(g.R, this.rFull) * 0.7;
        _p.set(g.c.x + Math.sin(a) * rr, g.c.y, g.c.z + Math.cos(a) * rr);
        const id = ms.drop({ target: _p, size: i % 9 === 4 ? 'giant' : i % 4 === 1 ? 'big' : 'small', eta: 3 + i * 0.45, breakup: false, source: 'bulwark.siege' });
        if (id) ok++;
      }
      parts.push(`${ok} meteors`);
    }
    if (missiles && ctx.commands?.has?.('strike')) {
      const o = ctx.origin.offset;
      const ax = Math.round(g.c.x + o.x), az = Math.round(g.c.z + o.z);
      try {
        ctx.commands.run(`strike artillery ${ax} ${az}; strike cruise ${ax} ${az}`);
        parts.push('artillery + cruise missiles');
      } catch {
        /* x05 */
      }
    }
    if (plane) {
      const sky = ctx.skyTraffic;
      let best: SkyPlane | null = null;
      let bd = Infinity;
      if (sky) {
        for (const p of sky.all()) {
          if (p.hit || p.gone || p.ctrl) continue;
          const d = p.pos.distanceToSquared(g.c);
          if (d < bd) {
            bd = d;
            best = p;
          }
        }
      }
      if (sky && best && sky.control(best.id, this.siegeCtrl)) {
        sky.pin(best.id, 180);
        this.siegeId = best.id;
        this.siegeT = 0;
        parts.push(`${best.name} turning in`);
      } else parts.push('no airliner near');
    }
    return parts.length ? `🛡 SIEGE: ${parts.join(', ')}` : 'error: nothing to siege with';
  }

  private readonly siegeCtrl = (p: SkyPlane, body: RAPIER_T.RigidBody, dt: number): void => {
    const g = this.geo;
    const t = body.translation(_rv);
    _v.set(g.c.x - t.x, g.c.y + g.R * 0.45 - t.y, g.c.z - t.z);
    const d = _v.length();
    // close enough: hand it to the sky again, flying straight in (the shell catches it next step)
    if (d < g.R + 120 || !this.up) {
      this.releaseSiege();
      return;
    }
    _v.multiplyScalar(Math.min(210, p.speed + 60 * dt) / Math.max(1, d));
    _rv.x = _v.x;
    _rv.y = _v.y;
    _rv.z = _v.z;
    body.setLinvel(_rv, true);
    const yaw = Math.atan2(_v.x, _v.z);
    const pitch = Math.atan2(_v.y, len2xz(_v.x, _v.z));
    _q.setFromEuler(_e.set(-pitch, yaw, 0, 'YXZ'));
    _rq.x = _q.x;
    _rq.y = _q.y;
    _rq.z = _q.z;
    _rq.w = _q.w;
    body.setRotation(_rq, true);
    body.setAngvel(ZERO, true);
    p.yaw = yaw;
    p.pos.set(t.x, t.y, t.z);
    p.vel.copy(_v);
    p.speed = _v.length();
  };

  private stepSiege(dt: number): void {
    if (this.siegeId < 0) return;
    this.siegeT += dt;
    if (this.siegeT > 45 || !this.up) this.releaseSiege();
  }

  private releaseSiege(): void {
    if (this.siegeId < 0) return;
    const id = this.siegeId;
    this.siegeId = -1;
    try {
      const sky = this.ctx.skyTraffic;
      const p = sky?.byId(id);
      if (p && p.ctrl === this.siegeCtrl) sky?.control(id, null);
    } catch {
      /* sky */
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────
  private ground(x: number, z: number): number {
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      const wy = this.ctx.terrain?.waterAt?.(x, z);
      if (wy !== null && wy !== undefined && wy > g) g = wy;
    } catch {
      /* world */
    }
    return Number.isFinite(g) ? g : 0;
  }

  private stinger(kind: string): void {
    try {
      this.ctx.features.music?.stinger(kind, 3);
    } catch {
      /* f14 */
    }
  }

  private emit(kind: string): void {
    this.ctx.events.emit('heroBulwark.event', { kind, position: this.geo.c, r: this.geo.R, integrity: this.integrityK, caught: this.shell.count });
  }

  // ───────────────────────────── commands ─────────────────────────────
  command(args: string[], raw: string): string {
    void raw;
    const sub = (args[0] ?? '').toLowerCase();
    const h = this.hero();
    const formWord = (w: string) => w === 'base' || w === 'gold' || w === 'blue' || w === 'violet';
    // dome [r] [gold|blue|violet|atlas]
    if (sub === '' || sub === 'on' || sub === 'up' || /^\d+$/.test(sub) || formWord(sub) || sub === 'atlas') {
      let r: number | undefined;
      for (const w of args) {
        const lw = w.toLowerCase();
        if (/^\d+(\.\d+)?$/.test(lw)) r = Number(lw);
        else if (formWord(lw) && h) h.command(['form', lw, 'quiet'], `hero form ${lw} quiet`);
        else if (lw === 'atlas' && h && !this.atlasGiant()) h.command(['atlas'], 'hero atlas');
      }
      return this.raise({ r, src: 'latch' });
    }
    switch (sub) {
      case 'cage': {
        const words = args.slice(1).filter((w) => w !== 'round' && w !== 'around');
        let r: number | undefined;
        if (words.length && /^\d+$/.test(words[words.length - 1])) r = Number(words.pop());
        if (!words.length) return this.cage(null, r);
        if (!h?.lookWords) return 'error: no hero';
        const name = h.lookWords(words, _w);
        if (!name) return `error: no target "${words.join(' ')}"`;
        return this.cage(_w.clone(), r, `${words.join(' ')} (${name})`);
      }
      case 'release':
      case 'throw':
      case 'burst':
        return this.release();
      case 'drop':
      case 'off':
      case 'down':
        return this.drop();
      case 'size':
      case 'resize': {
        const v = Number(args[1]);
        if (!Number.isFinite(v) || v <= 0) return 'error: dome size <m>';
        if (!this.up) return this.raise({ r: v });
        this.rWant = clamp(v, 20, 6000);
        return `dome: ${Math.round(v)} m`;
      }
      case 'siege': {
        const w = args.slice(1).map((s) => s.toLowerCase());
        const all = w.length === 0;
        if (!this.up) {
          const r = this.raise({ src: 'latch' });
          if (r.startsWith('error')) return r;
        }
        return this.siege(all || w.includes('meteors') || w.includes('meteor'), all || w.includes('missiles') || w.includes('missile'), all || w.includes('plane') || w.includes('airliner'));
      }
      case 'stats':
      case 'status':
        return JSON.stringify(this.agentState());
      default:
        return 'bulwark (or hero dome) [r] [gold|blue|violet|atlas] · cage <target> [r] · release · drop · size <m> · siege [meteors] [missiles] [plane] · stats';
    }
  }

  agentState(): Record<string, unknown> {
    const o = this.ctx.origin.offset;
    const g = this.geo;
    return {
      phase: this.phase,
      r: Math.round(g.R),
      full: Math.round(this.rFull),
      center: this.phase === 'idle' ? null : { x: Math.round(g.c.x + o.x), y: Math.round(g.c.y), z: Math.round(g.c.z + o.z) },
      hemi: g.hemi,
      cage: g.cage ? this.cageLabel || true : false,
      integrity: +this.integrityK.toFixed(3),
      lastStand: this.lastStand,
      caught: this.shell.count,
      stored: +this.shell.energy().toFixed(1),
      vent: +this.ventE.toFixed(1),
      shards: this.shards.live,
      shell: { ...this.shell.stats },
      stats: { ...this.stats },
      last: this.last,
    };
  }
}

function len2xz(x: number, z: number): number {
  return Math.sqrt(x * x + z * z);
}
