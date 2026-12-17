import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { CameraOverride, CameraOverridePose, GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { RAPIER } from '../../core/Physics';
import { Rng } from '../../core/rng';
import { randomAppearance, EXT, type Appearance } from '../../npc/appearance';
import { Army, BS, MODE, ST, UNIT, SIDE_NAMES, type Block, hash1 } from './Army';
import { Field } from './Field';
import { ClashRender, type ClashTheme } from './Render';
import { Arrows, type ArrowTarget } from './Arrows';
import { Siege, type SiegeHost } from './Siege';
import { Banners } from './Banners';
import { ClashHands } from './Hands';
import { CLASH } from './config';
import { meleeStep } from './Melee';
import { onDamage, onShock, playerStep, radial, sweepBody } from './Player';
import { startTruce, truceStep } from './Truce';

/**
 * T8-N12 · Clash (feature 'clash', slot postVehicle): two armies of 4 000 face each other across a field, bang their
 * shields to the war drums and charge; they meet in a line of impact that ripples down the front, fight in pairs,
 * fall, rout by morale, under arrow clouds and flaming boulders, siege towers rolling in. You are the third side:
 * whatever you are (car, truck, jet, hero, on foot) flings them, takes their arrows, draws their aggro; wreck enough
 * of them and the TRUCE comes: both armies turn, merge into one crescent and charge you; survive it and they cheer
 * you (the champion ending). LOCAL coordinates everywhere; one `originShift` handler moves the field, the blocks, the
 * soldiers, the arrows and the engines.
 */

export type ClashPhase = 'none' | 'standoff' | 'charge' | 'truce' | 'champion' | 'over';

export interface ClashStart {
  n?: number;
  theme?: ClashTheme;
  dusk?: boolean;
  /** LOCAL centre wish + the view direction (the armies' axis is perpendicular to it). */
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  cam?: boolean;
}

export interface ClashStats {
  phase: ClashPhase;
  theme: ClashTheme;
  perSide: number;
  iron: number;
  ember: number;
  fallen: { iron: number; ember: number };
  yourKills: number;
  yourSide: string;
  routed: number;
  engines: number;
  enginesDown: number;
  arrowsFlying: number;
  arrowsOnYou: number;
  hedgehog: number;
  volleys: number;
  shots: number;
  humans: number;
  ragdolls: number;
  truce: string;
  contact: boolean;
  near: number;
  centre: { x: number; z: number } | null;
}

const H = 0.1;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _xz = { x: 0, z: 0 };
const _hd: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _rt = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _look = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _camP = new THREE.Vector3();
const _camT = new THREE.Vector3();
const _UP = new THREE.Vector3(0, 1, 0);

export class ClashSystem implements FeatureSystem, SiegeHost {
  readonly name = 'clash';
  readonly cap: number;
  readonly capSide: number;
  A: Army | null = null;
  readonly F: Field;
  R: ClashRender | null = null;
  arrows: Arrows | null = null;
  readonly siege: Siege;
  banners: Banners | null = null;
  hands: ClashHands | null = null;
  private root = new THREE.Group();
  /** Sim clock (game s) = the GPU clock. */
  t = 0;
  private acc = 0;
  phase: ClashPhase = 'none';
  phaseT = 0;
  standoffLen = 11;
  theme: ClashTheme = 'legion';
  dusk = false;
  /** −1 = the third side, 0 iron, 1 ember. */
  playerSide = -1;
  perSide = 0;
  playerKills = 0;
  killsAtTruce = 0;
  playerEngines = 0;
  readonly fallen = [0, 0];
  readonly start0 = [0, 0];
  volleys = 0;
  ragdolls = 0;
  routed = 0;
  private volleyT = [0, 0];
  private hornDone = false;
  private bannerDone = false;
  private contactAt = -1;
  contactDone = false;
  // truce (Truce.ts)
  truceStage: '' | 'back' | 'form' | 'bang' | 'charge' = '';
  truceT = 0;
  truceX = 0;
  truceZ = 0;
  truceDX = 0;
  truceDZ = 1;
  // the player this frame (LOCAL)
  px = 0;
  py = 0;
  pz = 0;
  pvx = 0;
  pvy = 0;
  pvz = 0;
  pspeed = 0;
  pagl = 0;
  pmode = 'car';
  prevX = NaN;
  prevZ = NaN;
  ownBody: RAPIER_T.RigidBody | null = null;
  private scanT = 0;
  private ball: RAPIER_T.Ball | null = null;
  private readonly found = new Float64Array(16);
  private foundN = 0;
  readonly target: ArrowTarget = { x: 0, y: 0, z: 0, r: 2, vx: 0, vy: 0, vz: 0, kind: 'none', body: null };
  /** C03 bodies left this frame / this hit. */
  ragLeft = 0;
  /** Lastly deduped blast (Player.ts). */
  lastBlastT = -1;
  lastBlastX = 0;
  lastBlastZ = 0;
  /** Looks for C03 bodies (per side). */
  readonly looks: Appearance[][] = [[], []];
  // ui / camera / audio
  private chip: HudButtonHandle | null = null;
  private chipT = 0;
  private chipKey = '';
  private camOn = false;
  private camKind: 'standoff' | 'front' | 'truce' = 'standoff';
  private camT = 0;
  private camInit = false;
  private camPos = new THREE.Vector3();
  private camAt = new THREE.Vector3();
  private cam: CameraOverride;
  private crowdId = -1;
  private beatPrev = -1;
  private bang = [0, 0];
  private clangN = 0;
  private landN = 0;
  private landX = 0;
  private landZ = 0;
  private cheerT = 0;
  private offs: (() => void)[] = [];
  private readonly archerIds: number[] = [];
  private readonly groundFn = (x: number, z: number): number => this.F.ground(x, z);

  constructor(readonly ctx: GameContext) {
    const mobile = ctx.quality.isMobile;
    this.capSide = mobile ? CLASH.capSidePhone : ctx.quality.level === 'low' ? CLASH.capSideLow : CLASH.capSide;
    this.cap = this.capSide * 2;
    this.F = new Field(ctx);
    this.siege = new Siege(ctx, this);
    this.root.name = 'clash.root';
    this.root.userData.owner = 'clash';
    this.root.userData.noOriginShift = true;
    this.root.add(this.siege.root);
    this.cam = {
      owner: 'clash',
      blendIn: 1.2,
      blendOut: 1.2,
      pose: (dt, out) => this.camPose(dt, out),
      onEnd: () => {
        this.camOn = false;
      },
    };
  }

  init(): void {
    const ctx = this.ctx;
    this.A = new Army(this.cap, ctx.quality.isMobile ? CLASH.bodiesKeepPhone : CLASH.bodiesKeep);
    ctx.engine.scene.add(this.root);
    this.R = new ClashRender(ctx, this.cap, this.root);
    this.arrows = new Arrows(ctx, CLASH.arrowCap + CLASH.stuckMax, CLASH.stuckMax, this.root);
    this.banners = new Banners(ctx, 48, this.root);
    this.hands = new ClashHands(ctx, this.cap);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.onShift(e.delta.x, e.delta.z)),
      ev.on('damage.hit', (e) => {
        if (this.phase !== 'none') onDamage(this, e.input);
      }),
      ev.on('explosion', (e) => {
        if (this.phase !== 'none') onDamage(this, { position: e.position, radius: e.radius, impulse: 10, kind: 'explosion', source: 'legacy' });
      }),
      ev.on('shockwave.spawned', (e) => {
        if (this.phase !== 'none') onShock(this, e.position, e.reach);
      }),
      ev.on('carReset', () => this.arrows?.unstick()),
      ev.on('modeChanged', () => this.arrows?.unstick()),
    );
    this.chip = ctx.ui.addButton({
      id: 'clash.chip', slot: 'chip', label: 'CLASH', icon: '⚔', modes: 'all', priority: 5,
      visible: () => this.phase !== 'none',
      onPress: () => this.startCam('front'),
      onLongPress: () => this.toast(this.charge()),
    });
  }

  get alive(): boolean {
    return this.phase !== 'none';
  }

  toast(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `⚔ ${r.replace(/^clash: /, '')}`, ms: 2800 });
  }

  // ─────────────────────────────── API ───────────────────────────────

  start(o: ClashStart): string {
    const ctx = this.ctx;
    const A = this.A, R = this.R;
    if (!A || !R) return 'error: the clash feature is not ready';
    if (this.phase !== 'none') this.end(true);
    const n = Math.max(200, Math.min(this.capSide, Math.round(o.n ?? (ctx.quality.isMobile ? CLASH.perSidePhone : CLASH.perSide))));
    const dl = Math.sqrt(o.dirX * o.dirX + o.dirZ * o.dirZ) || 1;
    const dx = o.dirX / dl, dz = o.dirZ / dl;
    // the armies' axis is perpendicular to the view: the charge crosses the screen
    if (!this.F.place(o.x, o.z, -dz, dx, CLASH.fieldW, CLASH.fieldD, 420)) return 'error: no open ground here (all water): try somewhere else';
    this.theme = o.theme ?? this.biomeTheme(o.x, o.z);
    R.setTheme(this.theme);
    R.setTruce(false);
    this.banners?.setTruce(false);
    A.deploy(this.F, n, CLASH.gap);
    this.perSide = n;
    this.start0[0] = A.up[0];
    this.start0[1] = A.up[1];
    // a rolling fade-in across the field, block by block
    for (const b of A.blocks) {
      for (let i = b.first; i < b.first + b.count; i++) R.born(i, this.t + 0.15 + (b.id % 13) * 0.07 + hash1(i, 5) * 0.5);
    }
    R.all();
    this.arrows?.clear();
    this.siege.build(this.F, this.theme, A.rearU, A.frontU, A.lineHalf);
    this.buildLooks();
    this.phase = 'standoff';
    this.phaseT = 0;
    this.standoffLen = CLASH.standoff;
    this.playerKills = 0;
    this.killsAtTruce = 0;
    this.playerEngines = 0;
    this.fallen[0] = this.fallen[1] = 0;
    this.volleys = 0;
    this.ragdolls = 0;
    this.routed = 0;
    this.volleyT[0] = 2;
    this.volleyT[1] = 2 + CLASH.volleyEvery / 2;
    this.hornDone = false;
    this.bannerDone = false;
    this.contactDone = false;
    this.contactAt = -1;
    this.truceStage = '';
    this.siege.allOnPlayer = false;
    this.prevX = NaN;
    this.prevZ = NaN;
    this.dusk = !!o.dusk;
    if (this.dusk) {
      try {
        ctx.env.setTime?.(19.4);
      } catch {
        /* optional */
      }
    }
    this.spectators();
    try {
      ctx.audio.music?.sceneMood?.('clash', 'war', 2);
    } catch {
      /* optional */
    }
    ctx.audio.cineClash?.horn(_v.set(this.F.cx, this.F.y0 + 2, this.F.cz), 0, false);
    // dust where they form up
    for (let s = 0; s < 2; s++) {
      for (let k = 0; k < 4; k++) {
        const u = A.frontU[s], vv = (k - 1.5) * A.lineHalf * 0.5;
        _v.set(this.F.wx(u, vv), this.F.y0, this.F.wz(u, vv));
        _v.y = this.F.ground(_v.x, _v.z);
        ctx.fx.dust(_v, 2, 0xd9cbb0);
      }
    }
    if (o.cam ?? CLASH.autoCam) this.startCam('standoff');
    const wait = this.standoffLen > 0 ? ` They charge in ${Math.round(this.standoffLen)} s (or now: clash charge).` : ' Waiting for: clash charge.';
    return `clash: ${n.toLocaleString('en-US').replace(/,/g, ' ')} a side (${this.theme}${this.dusk ? ', dusk: fire arrows' : ''}), 600 m apart.${wait}`;
  }

  private biomeTheme(x: number, z: number): ClashTheme {
    try {
      const k = this.ctx.terrain?.biomeDefAt?.(x, z)?.key;
      if (k === 'bones') return 'bones';
      if (k === 'arctic') return 'snow';
    } catch {
      /* default */
    }
    return 'legion';
  }

  private buildLooks(): void {
    const arm = [0x56739b, 0xb4472e], trim = [0x232d47, 0x5e1a12];
    for (let s = 0; s < 2; s++) {
      this.looks[s].length = 0;
      for (let k = 0; k < 6; k++) {
        const a = randomAppearance(Rng.from(91, s, k));
        a.top = arm[s];
        a.bottom = trim[s];
        a.shoes = 0x3a2a1c;
        a.acc = s === 0 ? 0xc9d2dc : 0xd29a45;
        a.ext = (1 << EXT.helmet) | (k % 2 ? 1 << EXT.cape : 0);
        this.looks[s].push(a);
      }
    }
  }

  private spectators(): void {
    const ctx = this.ctx, F = this.F, A = this.A!;
    if (this.crowdId >= 0) ctx.npcs.removeCrowdArea?.(this.crowdId);
    this.crowdId = -1;
    const v = -(A.lineHalf + 95);
    const x = F.wx(0, v), z = F.wz(0, v);
    const hw = 40, hd = 16;
    try {
      this.crowdId = ctx.npcs.addCrowdArea?.({
        shape: { kind: 'rect', x, z, hw, hd, yaw: Math.atan2(F.ax, F.az) },
        density: CLASH.spectators / (4 * hw * hd),
        kind: 'plaza',
        facing: { x: F.cx, z: F.cz },
      }) ?? -1;
    } catch {
      this.crowdId = -1;
    }
  }

  /** Both armies charge now (the horn). */
  charge(): string {
    if (this.phase === 'none') return 'error: no battle (spawn one: clash 4000)';
    if (this.phase !== 'standoff') return 'clash: they are already charging';
    const A = this.A!;
    this.phase = 'charge';
    this.phaseT = 0;
    for (const b of A.blocks) {
      if (b.state === BS.gone) continue;
      b.state = BS.march;
      b.st = 0;
      b.pick = 0;
      b.bannerDrop = false;
    }
    const F = this.F;
    this.ctx.audio.cineClash?.horn(_v.set(F.cx, F.y0 + 3, F.cz), 2, false);
    this.ctx.audio.cineClash?.roar(1);
    try {
      this.ctx.audio.music?.sceneMood?.('clash', 'war', 3);
    } catch {
      /* optional */
    }
    return 'clash: CHARGE! 8 000 running at each other';
  }

  /** Every archer line looses a volley now. */
  volley(): string {
    if (this.phase === 'none') return 'error: no battle';
    let n = 0;
    for (let s = 0; s < 2; s++) n += this.loose(s, true);
    return n > 0 ? `clash: volley · ${n} arrows in the air` : 'error: no archers left (or nothing in range)';
  }

  catapults(human = false): string {
    if (this.phase === 'none') return 'error: no battle';
    if (this.phase === 'standoff') this.charge();
    const n = this.siege.fireAll(human);
    return n > 0 ? `clash: ${n} ${human ? 'human catapult' : 'catapult'}${n > 1 ? 's' : ''} loosing` : 'error: no loaded catapult left';
  }

  side(s: number): string {
    if (s !== 0 && s !== 1) s = -1;
    this.playerSide = s;
    const A = this.A;
    if (A && s >= 0) for (const b of A.blocks) if (b.side === s && b.target === -2) b.target = -1;
    return s < 0 ? 'clash: you are the third side again (everyone is your enemy)' : `clash: you fight for ${SIDE_NAMES[s].toUpperCase()}: they cheer your kills, the other side hunts you`;
  }

  truce(): string {
    if (this.phase === 'none') return 'error: no battle';
    if (this.phase === 'truce') return 'clash: the truce is on: run';
    if (this.phase === 'standoff') this.charge();
    startTruce(this);
    return 'clash: TRUCE. Both armies turn on you';
  }

  rout(side: number): string {
    if (this.phase === 'none') return 'error: no battle';
    if (this.phase === 'standoff') this.charge();
    let n = 0;
    for (const b of this.A!.blocks) if (b.side === side && b.state !== BS.rout && b.state !== BS.gone) {
      this.routBlock(b);
      n++;
    }
    return `clash: ${SIDE_NAMES[side]} breaks: ${n} blocks flee`;
  }

  /** End the battle (clear everything). */
  end(silent = false): string {
    if (this.phase === 'none') return 'clash: no battle';
    const ctx = this.ctx;
    this.hands?.releaseAll(this.R);
    this.A?.clear();
    this.R?.all();
    this.arrows?.clear();
    this.siege.clear();
    if (this.crowdId >= 0) ctx.npcs.removeCrowdArea?.(this.crowdId);
    this.crowdId = -1;
    try {
      ctx.audio.music?.sceneMood?.('clash', null);
    } catch {
      /* optional */
    }
    ctx.audio.cineClash?.clear();
    this.stopCam();
    this.phase = 'none';
    this.truceStage = '';
    this.R?.setTruce(false);
    this.banners?.setTruce(false);
    if (this.banners) this.banners.mesh.count = 0;
    if (!silent) this.R?.update(this.A!, this.t, 0.016, 0, 0, false);
    return 'clash: the field is empty';
  }

  stats(): ClashStats {
    const A = this.A;
    let routed = 0;
    if (A) for (const b of A.blocks) if (b.state === BS.rout) routed++;
    return {
      phase: this.phase,
      theme: this.theme,
      perSide: this.perSide,
      iron: A?.up[0] ?? 0,
      ember: A?.up[1] ?? 0,
      fallen: { iron: this.fallen[0], ember: this.fallen[1] },
      yourKills: this.playerKills,
      yourSide: this.playerSide < 0 ? 'none' : SIDE_NAMES[this.playerSide],
      routed,
      engines: this.siege.liveEngines(),
      enginesDown: this.siege.down,
      arrowsFlying: this.arrows?.flying ?? 0,
      arrowsOnYou: this.arrows?.hitsOnYou ?? 0,
      hedgehog: this.arrows?.stuck ?? 0,
      volleys: this.volleys,
      shots: this.siege.shots,
      humans: this.siege.humans,
      ragdolls: this.ragdolls,
      truce: this.truceStage,
      contact: this.contactDone,
      near: this.R?.nearN ?? 0,
      centre: this.phase === 'none' ? null : { x: Math.round(this.F.cx + this.ctx.origin.offset.x), z: Math.round(this.F.cz + this.ctx.origin.offset.z) },
    };
  }

  /** The front: the middle of the fighting (or the gap between the armies), LOCAL. */
  front(out: THREE.Vector3): THREE.Vector3 | null {
    const A = this.A;
    if (!A || this.phase === 'none') return null;
    let sx = 0, sz = 0, n = 0;
    for (const b of A.blocks) {
      if (b.state === BS.gone || b.unit === UNIT.archer) continue;
      if (this.contactDone && !b.near) continue;
      sx += b.ax;
      sz += b.az;
      n++;
    }
    if (n === 0) out.set(this.F.cx, 0, this.F.cz);
    else out.set(sx / n, 0, sz / n);
    out.y = this.F.ground(out.x, out.z);
    return out;
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number): void {
    const A = this.A, R = this.R;
    if (!A || !R) return;
    if (this.phase === 'none') {
      if (R.far.visible) R.update(A, this.t, dt, 0, 0, false);
      return;
    }
    this.readPlayer(dt);
    this.acc += Math.min(dt, 0.1);
    let n = 0;
    while (this.acc >= H && n < 3) {
      this.acc -= H;
      this.step(H);
      n++;
    }
    if (n === 3) this.acc = 0;
    this.t += dt;
    this.phaseT += dt;
    this.ragLeft = CLASH.ragPerFrame;
    playerStep(this, dt);
    this.landN = 0;
    this.arrows?.update(this.t, this.target, this.onLand, this.onArrowHit);
    if (this.landN > 0) this.ctx.audio.cineClash?.rain(_v.set(this.landX / this.landN, this.F.ground(this.landX / this.landN, this.landZ / this.landN), this.landZ / this.landN), this.landN);
    const active = this.phase === 'charge' || (this.phase === 'truce' && this.truceStage === 'charge');
    this.siege.update(dt, this.t, active);
    this.banners?.update(A, this.t, dt, this.groundFn);
    this.beat();
    const cam = this.ctx.engine.camera.position;
    this.hands?.pick(A, R, this.looks, cam.x, cam.z, dt);
    R.update(A, this.t, dt, cam.x, cam.z, true);
    this.hands?.place(A, R, this.t, dt, cam.x, cam.z);
    this.ctx.audio.cineClash?.feed(R.hear, R.hearRun, this.clangN, this.frontPoint());
    this.clangN = 0;
    this.chipUpdate(dt);
  }

  private _fp = new THREE.Vector3();
  private frontPoint(): THREE.Vector3 {
    return this.front(this._fp) ?? this._fp.set(this.F.cx, this.F.y0, this.F.cz);
  }

  private chipUpdate(dt: number): void {
    this.chipT -= dt;
    if (!this.chip || this.chipT > 0) return;
    this.chipT = 0.5;
    const A = this.A!;
    const f = (v: number) => v.toLocaleString('en-US').replace(/,/g, ' ');
    const key = this.phase === 'truce' ? `TRUCE ${f(A.up[0] + A.up[1])}` : this.phase === 'champion' ? 'CHAMPION' : `CLASH ${f(A.up[0])} · ${f(A.up[1])}`;
    if (key !== this.chipKey) {
      this.chipKey = key;
      this.chip.setLabel(key);
    }
  }

  /** The player: pose, speed, mode, the body you drive (car chassis / the nearest heavy body), the arrow target. */
  private readPlayer(dt: number): void {
    const ctx = this.ctx;
    const hd = ctx.control.handoff(_hd);
    this.px = hd.position.x;
    this.py = hd.position.y;
    this.pz = hd.position.z;
    this.pvx = hd.velocity.x;
    this.pvy = hd.velocity.y;
    this.pvz = hd.velocity.z;
    this.pspeed = Math.sqrt(this.pvx * this.pvx + this.pvz * this.pvz);
    this.pagl = hd.agl;
    this.pmode = ctx.game.mode;
    const mode = this.pmode;
    if (mode === 'car' && ctx.control.active.id.startsWith('car')) this.ownBody = ctx.vehicle.chassis;
    else if (mode === 'foot' || mode === 'hero' || mode === 'plane') this.ownBody = null;
    else {
      this.scanT -= dt;
      if (this.scanT <= 0) {
        this.scanT = 0.25;
        this.scanOwn();
      }
    }
    const T = this.target;
    T.vx = this.pvx;
    T.vy = this.pvy;
    T.vz = this.pvz;
    T.body = this.ownBody;
    T.x = this.px;
    T.y = this.py + 1;
    T.z = this.pz;
    if (mode === 'hero') {
      T.kind = 'deflect';
      T.r = 2.2;
    } else if (mode === 'plane') {
      const sp = Math.sqrt(this.pspeed * this.pspeed + this.pvy * this.pvy);
      T.kind = sp > 50 ? 'wake' : 'ping';
      T.r = 6;
    } else if (this.ownBody) {
      T.kind = 'stick';
      let m = 1500;
      try {
        m = this.ownBody.mass();
      } catch {
        /* gone */
      }
      T.r = 1.6 + Math.cbrt(Math.max(0.3, m / 1000)) * 0.9;
      try {
        const p = this.ownBody.translation(_rt);
        T.x = p.x;
        T.y = p.y;
        T.z = p.z;
      } catch {
        /* gone */
      }
    } else {
      T.kind = 'ping';
      T.r = mode === 'foot' ? 0.9 : 2.5;
    }
  }

  /** The heavy dynamic body under you (trucks, tanks…): ball query at the handoff. */
  private scanOwn(): void {
    const ctx = this.ctx;
    this.ownBody = null;
    if (!this.ball) this.ball = new RAPIER.Ball(4);
    this.foundN = 0;
    _v.set(this.px, this.py + 1, this.pz);
    try {
      ctx.physics.world.intersectionsWithShape(_v, _rot, this.ball, this.onCollider, RAPIER.QueryFilterFlags.EXCLUDE_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
    } catch {
      return;
    }
    let best = Infinity;
    for (let k = 0; k < this.foundN; k++) {
      const b = ctx.physics.world.getRigidBody(this.found[k]);
      if (!b || !b.isDynamic()) continue;
      if (b.mass() < 400) continue;
      const p = b.translation(_rt);
      const d = (p.x - this.px) ** 2 + (p.z - this.pz) ** 2;
      if (d < best) {
        best = d;
        this.ownBody = b;
      }
    }
  }

  private readonly onCollider = (col: RAPIER_T.Collider): boolean => {
    if (this.foundN >= this.found.length) return false;
    const body = col.parent();
    if (!body) return true;
    const h = body.handle;
    for (let k = 0; k < this.foundN; k++) if (this.found[k] === h) return true;
    this.found[this.foundN++] = h;
    return true;
  };

  // ─────────────────────────────── sim step ───────────────────────────────

  private step(h: number): void {
    this.phaseStep(h);
    this.blocksStep(h);
    this.agentsStep(h);
    this.gridBuild();
    meleeStep(this, h);
  }

  private phaseStep(h: number): void {
    const ctx = this.ctx;
    const A = this.A!;
    if (this.phase === 'standoff') {
      // you hit them before the horn: they charge at once
      if (this.playerKills > 15) {
        this.charge();
        return;
      }
      const L = this.standoffLen;
      if (L > 0) {
        if (!this.hornDone && this.phaseT > L - 3) {
          this.hornDone = true;
          ctx.audio.cineClash?.horn(_v.set(this.F.wx(A.frontU[0] - 30, 0), this.F.y0 + 3, this.F.wz(A.frontU[0] - 30, 0)), 1, false);
        }
        if (!this.bannerDone && this.phaseT > L - 2) {
          // a single banner falls: the signal
          this.bannerDone = true;
          const b = A.blocks[(Math.random() * A.blocks.length) | 0];
          if (b) b.bannerDrop = true;
        }
        if (this.phaseT >= L) this.charge();
      }
      return;
    }
    if (this.phase === 'charge') {
      // archers
      for (let s = 0; s < 2; s++) {
        this.volleyT[s] -= h;
        if (this.volleyT[s] <= 0) {
          this.volleyT[s] = CLASH.volleyEvery * (0.9 + Math.random() * 0.2);
          this.loose(s);
        }
      }
      // the truce: you wrecked too much
      if (this.playerKills >= CLASH.truceKills || this.playerEngines >= CLASH.truceEngines) startTruce(this);
      // one army is gone: the winners cheer
      for (let s = 0; s < 2; s++) {
        if (A.up[s] < Math.max(10, this.start0[s] * 0.04) && A.up[1 - s] > 0) {
          this.phase = 'over';
          for (const b of A.blocks) if (b.side === 1 - s && b.state !== BS.gone && b.state !== BS.rout) this.cheerBlock(b, -1);
          ctx.audio.cineClash?.horn(_v.set(this.F.cx, this.F.y0 + 3, this.F.cz), 1, false);
          this.toast(`clash: ${SIDE_NAMES[1 - s].toUpperCase()} holds the field`);
          break;
        }
      }
      return;
    }
    if (this.phase === 'truce') {
      truceStep(this, h);
      // the truce archers shoot at you
      if (this.truceStage === 'charge') {
        for (let s = 0; s < 2; s++) {
          if (s === this.playerSide) continue;
          this.volleyT[s] -= h;
          if (this.volleyT[s] <= 0) {
            this.volleyT[s] = CLASH.volleyEvery * 0.8;
            this.loose(s);
          }
        }
      }
    }
  }

  /** Blocks: the only things the battle AI moves. */
  private blocksStep(h: number): void {
    const A = this.A!;
    const t = this.t;
    const charging = this.phase === 'charge';
    for (const b of A.blocks) {
      b.st += h;
      b.near = false;
      if (b.state === BS.gone) continue;
      if (b.alive <= 0) {
        b.state = BS.gone;
        continue;
      }
      if (charging && b.state !== BS.rout && b.state !== BS.cheer && b.morale < CLASH.routBelow) this.routBlock(b);
      let gx = b.ax, gz = b.az, speed = 0;
      switch (b.state) {
        case BS.march:
        case BS.charge:
        case BS.fight:
        case BS.hunt: {
          if (t >= b.pick) {
            b.pick = t + 1 + Math.random() * 0.5;
            this.pickTarget(b);
          }
          if (b.target === -2) {
            gx = this.px;
            gz = this.pz;
          } else if (b.target >= 0) {
            const e = A.blocks[b.target];
            gx = e.ax;
            gz = e.az;
          } else {
            speed = 0;
            break;
          }
          const dx = gx - b.ax, dz = gz - b.az;
          const d = Math.sqrt(dx * dx + dz * dz);
          const ramp = Math.min(1, this.phaseT / 3);
          const run = b.unit === UNIT.cavalry ? CLASH.cavalry : CLASH.charge;
          if (b.unit === UNIT.archer && b.target !== -2) {
            // archers walk up until the enemy is in range, then stand and shoot
            speed = d > CLASH.arrowRange * 0.6 ? CLASH.march : 0;
          } else if (b.target === -2) {
            speed = d > 4 ? CLASH.march + (run - CLASH.march) * ramp : 0;
          } else {
            speed = d > 6 ? CLASH.march + (run - CLASH.march) * ramp : d > 1.5 ? 0.5 : 0;
            if (d < 10 && b.state !== BS.fight) {
              b.state = BS.fight;
              b.st = 0;
            }
          }
          if (d > 0.5) {
            // turn toward the goal (smoothly)
            const k = Math.min(1, h * 1.2);
            let fx = b.fx + (dx / d - b.fx) * k, fz = b.fz + (dz / d - b.fz) * k;
            const fl = Math.sqrt(fx * fx + fz * fz) || 1;
            fx /= fl;
            fz /= fl;
            b.fx = fx;
            b.fz = fz;
          }
          break;
        }
        case BS.rout:
          gx = b.ax - b.f0x * 100;
          gz = b.az - b.f0z * 100;
          speed = CLASH.flee * 0.8;
          if (b.st > 40) b.state = BS.gone;
          break;
        case BS.back:
          gx = b.ax - b.fx * 50;
          gz = b.az - b.fz * 50;
          speed = 6.5;
          break;
        case BS.crescent: {
          gx = b.tx;
          gz = b.tz;
          const dx = gx - b.ax, dz = gz - b.az;
          const d = Math.sqrt(dx * dx + dz * dz);
          speed = d > 2 ? Math.min(9, Math.max(4, d / 6)) : 0;
          // face the player
          const fx = this.px - b.ax, fz = this.pz - b.az;
          const fl = Math.sqrt(fx * fx + fz * fz) || 1;
          b.fx = fx / fl;
          b.fz = fz / fl;
          break;
        }
        default:
          speed = 0;
      }
      const dx = gx - b.ax, dz = gz - b.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (speed > 0 && d > 0.05) {
        const s = Math.min(speed, d / h);
        b.vx = (dx / d) * s;
        b.vz = (dz / d) * s;
      } else {
        b.vx = 0;
        b.vz = 0;
      }
      b.ax += b.vx * h;
      b.az += b.vz * h;
      // dust rolling behind the charge (blocks within 600 m of the camera, one puff per block every ~0.7 s)
      if (speed > 3 && t >= b.dustT) {
        b.dustT = t + 0.6 + Math.random() * 0.3;
        const cam = this.ctx.engine.camera.position;
        const rx = b.ax - b.fx * (b.depth + 2), rz = b.az - b.fz * (b.depth + 2);
        if ((rx - cam.x) ** 2 + (rz - cam.z) ** 2 < 600 * 600) {
          const side = (Math.random() - 0.5) * b.hw * 1.6;
          _v.set(rx - b.fz * side, 0, rz + b.fx * side);
          _v.y = this.F.ground(_v.x, _v.z) + 0.4;
          this.ctx.fx.dust(_v, b.unit === UNIT.cavalry ? 2.2 : 1.5, this.theme === 'snow' ? 0xf2f6fb : 0xd2c19e);
        }
      }
    }
    // near flags (an enemy block close: its soldiers look for fights)
    const bl = A.blocks;
    for (let i = 0; i < bl.length; i++) {
      const a = bl[i];
      if (a.state === BS.gone) continue;
      for (let j = i + 1; j < bl.length; j++) {
        const b = bl[j];
        if (b.side === a.side || b.state === BS.gone) continue;
        const r = a.depth + b.depth + a.hw + b.hw + 12;
        const dx = a.ax - b.ax, dz = a.az - b.az;
        if (dx * dx + dz * dz < r * r) {
          a.near = true;
          b.near = true;
        }
      }
    }
  }

  /** A block's target: you (aggro) or the nearest standing enemy block (cavalry prefer the archers). */
  private pickTarget(b: Block): void {
    const A = this.A!;
    const ps = this.playerSide;
    const dpx = this.px - b.ax, dpz = this.pz - b.az;
    const dp = Math.sqrt(dpx * dpx + dpz * dpz);
    const playerOk = ps !== b.side && this.pagl < 30 && this.pmode !== 'editor';
    if (this.phase === 'truce' && this.truceStage === 'charge' && b.side !== ps) {
      b.target = -2;
      return;
    }
    if (playerOk && b.unit !== UNIT.archer && (dp < CLASH.aggro || (b.target === -2 && dp < CLASH.aggro * 1.6))) {
      b.target = -2;
      return;
    }
    let best = -1, bd = Infinity;
    for (const e of A.blocks) {
      if (e.side === b.side || e.state === BS.gone || e.state === BS.rout) continue;
      let d = (e.ax - b.ax) ** 2 + (e.az - b.az) ** 2;
      if (b.unit === UNIT.cavalry && e.unit === UNIT.archer) d *= 0.35;
      if (d < bd) {
        bd = d;
        best = e.id;
      }
    }
    b.target = best;
  }

  routBlock(b: Block): void {
    const A = this.A!;
    if (b.state === BS.rout || b.state === BS.gone) return;
    b.state = BS.rout;
    b.st = 0;
    this.routed++;
    for (let i = b.first; i < b.first + b.count; i++) {
      if (!A.standing(i)) continue;
      const f = A.foe[i];
      if (f >= 0 && A.foe[f] === i) {
        A.foe[f] = -1;
        if (A.st[f] === ST.fight) A.st[f] = ST.form;
      }
      A.foe[i] = -1;
      A.st[i] = ST.flee;
      A.tm[i] = 0;
      const j = (hash1(i, 9) - 0.5) * 0.8;
      const c = Math.cos(j), s = Math.sin(j);
      const fx = -b.f0x * c + b.f0z * s, fz = -b.f0z * c - b.f0x * s;
      const sp = CLASH.flee * (0.8 + 0.4 * hash1(i, 10));
      A.vx[i] = fx * sp;
      A.vz[i] = fz * sp;
      A.urgent[i] = 1;
    }
    if (this.phase === 'charge') {
      this.ctx.audio.cineClash?.scream(this.ctx.engine.camera.position.distanceTo(_v.set(b.ax, this.F.y0, b.az)), 120);
    }
  }

  /** Block b cheers (seconds < 0 = for good). */
  cheerBlock(b: Block, seconds: number): void {
    const A = this.A!;
    b.state = BS.cheer;
    b.st = 0;
    for (let i = b.first; i < b.first + b.count; i++) {
      const s = A.st[i];
      if (s === ST.form || s === ST.fight || s === ST.hunt || s === ST.shoot || s === ST.down || s === ST.cheer) {
        A.foe[i] = -1;
        A.st[i] = ST.cheer;
        A.tm[i] = seconds < 0 ? -1 : seconds * (0.7 + 0.6 * hash1(i, 3));
        A.urgent[i] = 1;
      }
    }
  }

  private agentsStep(h: number): void {
    const A = this.A!, F = this.F, R = this.R!;
    const t = this.t;
    const px = this.px, pz = this.pz, ps = this.playerSide;
    const huntAll = this.phase === 'truce' && this.truceStage === 'charge';
    const top = A.top;
    for (let i = 0; i < top; i++) {
      const s = A.st[i];
      if (s === ST.none) continue;
      if (A.end[i] > 0 && t >= A.end[i]) {
        A.kill(i);
        continue;
      }
      let x = A.x[i], z = A.z[i];
      let vx = 0, vz = 0;
      let mode: number = A.mode[i];
      if (s === ST.fallen) continue;
      if (s === ST.fly) {
        A.vy[i] -= 9.8 * h;
        x += A.vx[i] * h;
        z += A.vz[i] * h;
        const y = A.y[i] + A.vy[i] * h;
        const g = F.ground(x, z);
        A.x[i] = x;
        A.z[i] = z;
        if (y <= g && A.vy[i] < 0) {
          A.y[i] = g;
          A.fall(i, t, CLASH.bodyFade, 0, 0, 0);
        } else A.y[i] = y;
        continue;
      }
      const b = A.blocks[A.blk[i]];
      switch (s) {
        case ST.form: {
          A.slot(i, _xz);
          const dx = _xz.x - x, dz = _xz.z - z;
          const d = Math.sqrt(dx * dx + dz * dz);
          const bs = Math.sqrt(b.vx * b.vx + b.vz * b.vz);
          vx = b.vx + dx * CLASH.slotK;
          vz = b.vz + dz * CLASH.slotK;
          const vmax = Math.max(2.2, bs * CLASH.catchUp);
          const vl = Math.sqrt(vx * vx + vz * vz);
          if (vl > vmax) {
            vx *= vmax / vl;
            vz *= vmax / vl;
          }
          if (d < 0.3 && bs < 0.05) {
            vx = 0;
            vz = 0;
          }
          // close to you and hunting: break ranks
          if ((b.target === -2 || huntAll) && A.side[i] !== ps) {
            const qx = px - x, qz = pz - z;
            if (qx * qx + qz * qz < 22 * 22) {
              A.st[i] = ST.hunt;
              A.urgent[i] = 1;
            }
          }
          const sp = vx * vx + vz * vz;
          mode = sp > 0.12 ? MODE.run : b.state === BS.cheer ? MODE.cheer : MODE.stand;
          if (mode === MODE.stand) A.yaw[i] = Math.atan2(b.fx, b.fz);
          break;
        }
        case ST.hunt: {
          const qx = px - x, qz = pz - z;
          const d = Math.sqrt(qx * qx + qz * qz);
          if (d > 34 || (b.target !== -2 && !huntAll) || A.side[i] === ps) {
            A.st[i] = ST.form;
            mode = MODE.run;
            break;
          }
          if (d < 1.5) {
            mode = MODE.fight;
            A.yaw[i] = Math.atan2(qx, qz);
          } else {
            const sp = (A.unit[i] === UNIT.cavalry ? CLASH.cavalry * 0.85 : CLASH.charge * 1.05) * (0.85 + 0.3 * A.seed[i]);
            vx = (qx / d) * sp;
            vz = (qz / d) * sp;
            mode = MODE.run;
          }
          break;
        }
        case ST.fight: {
          const f = A.foe[i];
          if (f < 0 || A.st[f] !== ST.fight) {
            A.st[i] = ST.form;
            A.foe[i] = -1;
            mode = MODE.run;
            break;
          }
          const qx = A.x[f] - x, qz = A.z[f] - z;
          const d = Math.sqrt(qx * qx + qz * qz) || 1;
          A.yaw[i] = Math.atan2(qx, qz);
          // keep a sword's length between them
          if (d > 1.5) {
            vx = (qx / d) * 1.2;
            vz = (qz / d) * 1.2;
          } else if (d < 0.9) {
            vx = (-qx / d) * 0.8;
            vz = (-qz / d) * 0.8;
          }
          mode = MODE.fight;
          break;
        }
        case ST.shoot:
          A.tm[i] -= h;
          mode = MODE.shoot;
          A.yaw[i] = Math.atan2(b.fx, b.fz);
          if (A.tm[i] <= 0) {
            A.st[i] = ST.form;
            mode = MODE.stand;
          }
          break;
        case ST.flee:
          A.tm[i] += h;
          vx = A.vx[i];
          vz = A.vz[i];
          mode = MODE.flee;
          if (A.tm[i] > 22 && A.end[i] === 0) {
            A.end[i] = t + 1.4;
            A.urgent[i] = 1;
          }
          break;
        case ST.cheer:
          mode = MODE.cheer;
          if (A.tm[i] > 0) {
            A.tm[i] -= h;
            if (A.tm[i] <= 0) {
              A.st[i] = b.state === BS.cheer ? ST.cheer : ST.form;
              if (b.state === BS.cheer) A.tm[i] = -1;
              mode = MODE.stand;
            }
          }
          break;
        case ST.down:
          A.tm[i] -= h;
          mode = MODE.fallen;
          if (A.tm[i] <= 0) {
            A.st[i] = ST.form;
            mode = MODE.run;
          }
          break;
      }
      x += vx * h;
      z += vz * h;
      const y = F.ground(x, z);
      A.x[i] = x;
      A.z[i] = z;
      A.y[i] = y;
      A.vx[i] = vx;
      A.vz[i] = vz;
      const moving = vx * vx + vz * vz > 0.04;
      A.vy[i] = moving ? (F.ground(x + vx * 0.5, z + vz * 0.5) - y) * 2 : 0;
      if (mode !== A.mode[i]) {
        A.mode[i] = mode;
        A.urgent[i] = 1;
      } else if (Math.abs(vx - R.vxOf(i)) + Math.abs(vz - R.vzOf(i)) > 0.35) A.urgent[i] = 1;
    }
  }

  /** Melee grid: per-cell linked lists of the standing soldiers. */
  private gridBuild(): void {
    const A = this.A!, F = this.F;
    const head = F.head;
    const top = A.top;
    for (let i = 0; i < top; i++) {
      const c = A.cell[i];
      if (c >= 0) head[c] = -1;
    }
    for (let i = 0; i < top; i++) {
      A.cell[i] = -1;
      A.next[i] = -1;
      if (!A.standing(i)) continue;
      const c = F.cell(A.x[i], A.z[i]);
      if (c < 0) continue;
      A.cell[i] = c;
      A.next[i] = head[c];
      head[c] = i;
    }
  }

  // ─────────────────────────────── archers ───────────────────────────────

  /** One side's archer lines loose a volley (returns the arrows). */
  loose(side: number, force = false): number {
    const A = this.A!, F = this.F, arrows = this.arrows;
    if (!arrows || this.phase === 'none') return 0;
    // the archers' centre
    let ax = 0, az = 0, na = 0, live = 0, total = 0;
    const archers = this.archerIds;
    archers.length = 0;
    for (const b of A.blocks) {
      if (b.side !== side || b.unit !== UNIT.archer) continue;
      total += b.total;
      if (b.alive > 0 && b.state !== BS.gone) archers.push(b.id);
      if (b.state === BS.gone || b.state === BS.rout) continue;
      live += b.alive;
      ax += b.ax * b.alive;
      az += b.az * b.alive;
      na += b.alive;
    }
    if (na < 3) return 0;
    ax /= na;
    az /= na;
    // the target: you (the truce, or you are close and their enemy), else the fullest enemy block in range
    let tx = 0, tz = 0, ok = false;
    const pd = Math.sqrt((this.px - ax) ** 2 + (this.pz - az) ** 2);
    const youOk = this.playerSide !== side && this.pagl < 60 && pd < CLASH.arrowRange * 1.15;
    if (youOk && (this.phase === 'truce' || Math.random() < 0.35)) {
      const T = Math.min(4.4, Math.max(1.8, pd / 95));
      tx = this.px + this.pvx * T * 0.8;
      tz = this.pz + this.pvz * T * 0.8;
      ok = true;
    } else {
      let best = 0;
      for (const e of A.blocks) {
        if (e.side === side || e.state === BS.gone) continue;
        const cx = e.ax - e.fx * e.depth * 0.5, cz = e.az - e.fz * e.depth * 0.5;
        const d = Math.sqrt((cx - ax) ** 2 + (cz - az) ** 2);
        if (d > CLASH.arrowRange) continue;
        const score = e.alive * (1.2 - d / CLASH.arrowRange);
        if (score > best) {
          best = score;
          tx = cx;
          tz = cz;
          ok = true;
        }
      }
      if (!ok && force) {
        // out of range (the standoff): the cloud falls short, toward the nearest enemy block
        let bd = Infinity;
        for (const e of A.blocks) {
          if (e.side === side || e.state === BS.gone) continue;
          const d = (e.ax - ax) ** 2 + (e.az - az) ** 2;
          if (d < bd) {
            bd = d;
            const dd = Math.sqrt(d) || 1;
            const k = Math.min(1, CLASH.arrowRange / dd);
            tx = ax + (e.ax - ax) * k;
            tz = az + (e.az - az) * k;
            ok = true;
          }
        }
      }
    }
    if (!ok) return 0;
    const mobile = this.ctx.quality.isMobile;
    const want = Math.max(24, Math.round((mobile ? CLASH.volleyArrowsPhone : CLASH.volleyArrows) * (live / Math.max(1, total))));
    const burn = this.dusk || this.theme === 'robots';
    const t = this.t;
    const ty0 = F.ground(tx, tz);
    let n = 0;
    for (let k = 0; k < want; k++) {
      // a random live archer
      let i = -1;
      for (let tries = 0; tries < 5 && i < 0 && archers.length; tries++) {
        const b = A.blocks[archers[(Math.random() * archers.length) | 0]];
        const j = b.first + ((Math.random() * b.count) | 0);
        if (A.st[j] === ST.form || A.st[j] === ST.shoot) i = j;
      }
      const sx = i >= 0 ? A.x[i] : ax + (Math.random() - 0.5) * 40, sz = i >= 0 ? A.z[i] : az + (Math.random() - 0.5) * 10;
      const sy = (i >= 0 ? A.y[i] : F.ground(sx, sz)) + 1.6;
      const sc = CLASH.arrowScatter;
      const gx = tx + (Math.random() + Math.random() - 1) * sc, gz = tz + (Math.random() + Math.random() - 1) * sc;
      const gy = F.ground(gx, gz) || ty0;
      const d = Math.sqrt((gx - sx) ** 2 + (gz - sz) ** 2);
      const T = Math.min(4.4, Math.max(1.8, d / 95)) * (0.92 + Math.random() * 0.16);
      arrows.launch(sx, sy, sz, gx, gy, gz, T, t + 0.25 + Math.random() * 0.7, side, 1 - side, burn);
      n++;
    }
    // every archer of the side draws (the pose) for the volley
    for (const b of A.blocks) {
      if (b.side !== side || b.unit !== UNIT.archer || b.state === BS.rout || b.state === BS.gone) continue;
      for (let i = b.first; i < b.first + b.count; i++) {
        if (A.st[i] !== ST.form) continue;
        A.st[i] = ST.shoot;
        A.tm[i] = 1.2 + Math.random() * 0.4;
        A.urgent[i] = 1;
      }
    }
    this.volleys++;
    this.ctx.audio.cineClash?.volley(_v.set(ax, F.ground(ax, az) + 2, az), n);
    return n;
  }

  /** An arrow lands (LOCAL): a soldier of the shot-at side under it may fall. */
  private readonly onLand = (x: number, y: number, z: number, foe: number, burn: boolean): void => {
    const A = this.A!, F = this.F;
    this.landN++;
    this.landX += x;
    this.landZ += z;
    if (this.landN === 1) {
      this.landX = x;
      this.landZ = z;
    }
    const c = F.cell(x, z);
    if (c < 0) return;
    let i = F.head[c], best = -1, bd = 0.9 * 0.9;
    while (i >= 0) {
      if (A.side[i] === foe) {
        const dx = A.x[i] - x, dz = A.z[i] - z;
        const d = dx * dx + dz * dz;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      i = A.next[i];
    }
    if (best < 0) return;
    const shielded = A.unit[best] === UNIT.shield && (A.mode[best] === MODE.stand || A.mode[best] === MODE.fight);
    if (Math.random() > CLASH.arrowKill * (shielded ? 0.35 : 1)) return;
    A.fall(best, this.t, CLASH.bodyFade);
    this.fallen[foe]++;
    const b = A.blocks[A.blk[best]];
    b.morale -= CLASH.moraleLoss / Math.max(1, b.total);
    if (burn && Math.random() < 0.08) {
      _v.set(x, y + 0.3, z);
      this.ctx.fx.sparks(_v, _UP, 0.3);
    }
  };

  private readonly onArrowHit = (x: number, y: number, z: number, kind: ArrowTarget['kind']): void => {
    this.ctx.audio.cineClash?.ping(_v.set(x, y, z), kind === 'deflect');
  };

  // ─────────────────────────────── siege host ───────────────────────────────

  aim(side: number, x: number, z: number, human: boolean, out: { x: number; z: number }): boolean {
    const A = this.A!;
    if (this.phase !== 'charge' && !(this.phase === 'truce' && this.truceStage === 'charge')) return false;
    const pd = Math.sqrt((this.px - x) ** 2 + (this.pz - z) ** 2);
    const youOk = this.playerSide !== side && this.pagl < 80 && pd < 700;
    if (youOk && (this.siege.allOnPlayer || this.phase === 'truce' || (pd < 350 && Math.random() < 0.3))) {
      out.x = this.px + this.pvx * 2.5;
      out.z = this.pz + this.pvz * 2.5;
      return true;
    }
    let best = 0, ok = false;
    for (const e of A.blocks) {
      if (e.side === side || e.state === BS.gone || e.alive < 6) continue;
      const cx = e.ax - e.fx * e.depth * (human ? 0.9 : 0.5), cz = e.az - e.fz * e.depth * (human ? 0.9 : 0.5);
      const d = Math.sqrt((cx - x) ** 2 + (cz - z) ** 2);
      if (d > 750 || d < 40) continue;
      const score = e.alive * (1.3 - d / 750) * (0.7 + Math.random() * 0.6);
      if (score > best) {
        best = score;
        out.x = cx + (Math.random() - 0.5) * 10;
        out.z = cz + (Math.random() - 0.5) * 10;
        ok = true;
      }
    }
    return ok;
  }

  human(side: number, x: number, y: number, z: number, vx: number, vy: number, vz: number): void {
    const rag = this.ctx.ragdolls;
    if (!rag) return;
    const looks = this.looks[side];
    try {
      const id = rag.launch({
        look: looks[(Math.random() * looks.length) | 0],
        seed: (Math.random() * 1e6) | 0,
        from: { x, y: y - 1, z, yaw: Math.atan2(vx, vz), clip: 'run', t: Math.random() },
        velocity: _v.set(vx, vy, vz),
        spin: _v2.set((Math.random() - 0.5) * 10, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 10),
        source: 'other',
        conscious: true,
      });
      if (id >= 0) this.ragdolls++;
    } catch {
      /* the pool is full */
    }
    this.ctx.audio.cineClash?.scream(this.ctx.engine.camera.position.distanceTo(_v.set(x, y, z)), 6);
  }

  impact(side: number, x: number, y: number, z: number, speed: number, theme: ClashTheme): void {
    const ctx = this.ctx;
    void side;
    _v.set(x, y + 0.6, z);
    if (theme === 'toys') {
      ctx.fx.dust(_v, 1.6, 0xd8b890);
      radial(this, x, y, z, 6, 9 + speed * 0.1, 'impact', false, 0);
      ctx.audio.cineClash?.bounce(_v);
      return;
    }
    if (theme === 'snow') {
      ctx.fx.powder?.(_v, 7, 0xffffff, 70, 1.6);
      radial(this, x, y, z, 6, 8, 'impact', false, 0);
      ctx.audio.cineClash?.bounce(_v);
      return;
    }
    const R = theme === 'robots' ? 7 : CLASH.boulderBlast;
    if (ctx.fx.blast) ctx.fx.blast({ position: _v, tier: 'small', radius: R, source: 'clash.boulder' });
    else {
      ctx.fx.explosion(_v, 0.8);
      ctx.damage?.apply({ position: _v, radius: R, impulse: 10, kind: 'explosion', source: 'clash.boulder' });
    }
    ctx.craters?.mark(_v.set(x, y, z), R * 0.45, 'scorch');
  }

  sweep(x: number, y: number, z: number, vx: number, vz: number, r: number): void {
    sweepBody(this, x - vx * 0.016, z - vz * 0.016, x, y, z, vx, vz, r, false);
  }

  engineDown(side: number, kind: 'catapult' | 'tower', x: number, z: number, source: string): void {
    void x;
    void z;
    const byYou = !source.startsWith('clash.');
    if (byYou && side !== this.playerSide) this.playerEngines++;
    this.toast(`clash: ${SIDE_NAMES[side]} ${kind} wrecked${byYou ? ' (yours)' : ''}`);
    // morale: the side that lost it wavers
    for (const b of this.A!.blocks) if (b.side === side) b.morale -= 0.05;
  }

  launched(side: number, x: number, y: number, z: number, human: boolean): void {
    void side;
    this.ctx.audio.cineClash?.catapult(_v.set(x, y, z), human);
  }

  /** Kill credit + morale (Player.ts / Melee.ts call this when a soldier leaves the fight). */
  credit(i: number, byPlayer: boolean): void {
    const A = this.A!;
    const s = A.side[i];
    this.fallen[s]++;
    const b = A.blocks[A.blk[i]];
    if (byPlayer && s !== this.playerSide) {
      this.playerKills++;
      b.morale -= (CLASH.moralePlayer * CLASH.moraleLoss) / Math.max(1, b.total);
      b.shotT = this.t;
      // your side cheers your kills (a block near you, now and then)
      if (this.playerSide >= 0 && this.t > this.cheerT) {
        this.cheerT = this.t + 2;
        let best: Block | null = null, bd = 120 * 120;
        for (const o of A.blocks) {
          if (o.side !== this.playerSide || o.state === BS.gone || o.state === BS.rout) continue;
          const d = (o.ax - this.px) ** 2 + (o.az - this.pz) ** 2;
          if (d < bd) {
            bd = d;
            best = o;
          }
        }
        if (best) {
          for (let k = best.first; k < best.first + best.count; k++) {
            if (A.st[k] === ST.form && Math.random() < 0.5) {
              A.st[k] = ST.cheer;
              A.tm[k] = 1.2 + Math.random();
              A.urgent[k] = 1;
            }
          }
        }
      }
    } else b.morale -= CLASH.moraleLoss / Math.max(1, b.total);
  }

  /** First contact of the lines: slow motion, the clang, the director. */
  onFirstContact(x: number, z: number): void {
    if (this.contactDone) return;
    this.contactDone = true;
    this.contactAt = this.t;
    const ctx = this.ctx;
    ctx.game.slowMo(0.3, 2.2);
    _v.set(x, this.F.ground(x, z) + 1, z);
    ctx.audio.cineClash?.impact(_v);
    if (!this.camOn) ctx.features.director?.request({ position: _v.clone(), kind: 'clash', radius: 70, duration: 5, score: 4, prefer: 'side' });
    // the spectators on the hill get their phones out
    try {
      ctx.npcs.film?.(_v, true, 40, 900, 0.7);
    } catch {
      /* optional */
    }
    try {
      ctx.features.music?.stinger('hit', 3);
    } catch {
      /* optional */
    }
  }

  // ─────────────────────────────── the shield bang + music ───────────────────────────────

  private beat(): void {
    const A = this.A!, R = this.R!;
    const bangOn = this.phase === 'standoff' || (this.phase === 'truce' && this.truceStage === 'bang');
    if (!bangOn) {
      this.bang[0] *= 0.8;
      this.bang[1] *= 0.8;
      R.setBang(this.bang[0], this.bang[1]);
      this.beatPrev = -1;
      return;
    }
    let beat: number | undefined;
    try {
      beat = this.ctx.features.music?.beatPhase();
    } catch {
      beat = undefined;
    }
    if (beat === undefined) beat = this.t * (this.phase === 'truce' ? 132 : 96) / 60;
    // standoff: Iron on the beat, Ember answers on the off-beat; the truce: one rhythm
    const one = this.phase === 'truce';
    const ph0 = beat - Math.floor(beat);
    const ph1 = one ? ph0 : (beat + 0.5) - Math.floor(beat + 0.5);
    const shape = (f: number) => (f < 0.82 ? f / 0.82 : 1 - (f - 0.82) / 0.18);
    this.bang[0] = shape(ph0);
    this.bang[1] = shape(ph1);
    R.setBang(this.bang[0], this.bang[1]);
    const half = Math.floor(beat * 2);
    if (this.beatPrev >= 0 && half !== this.beatPrev) {
      const sideHit = one ? (half % 2 === 0 ? 2 : -1) : half % 2 === 0 ? 0 : 1;
      if (sideHit >= 0) {
        const F = this.F;
        const k = Math.min(1, this.phaseT / 4);
        if (sideHit === 2 || sideHit === 0) this.ctx.audio.cineClash?.bang(_v.set(F.wx(A.frontU[0], 0), F.y0 + 1.5, F.wz(A.frontU[0], 0)), 0.5 + 0.5 * k);
        if (sideHit === 2 || sideHit === 1) this.ctx.audio.cineClash?.bang(_v.set(F.wx(A.frontU[1], 0), F.y0 + 1.5, F.wz(A.frontU[1], 0)), 0.5 + 0.5 * k);
      }
    }
    this.beatPrev = half;
  }

  ragdollApi(): import('../ragdolls/types').IRagdolls | null {
    return this.ctx.ragdolls ?? null;
  }

  /** Soldiers struck at a LOCAL point: screams (rate-limited inside the crowd bed). */
  hitSound(p: THREE.Vector3, n: number): void {
    this.ctx.audio.cineClash?.scream(this.ctx.engine.camera.position.distanceTo(p), n);
  }

  /** The dust of two blocks slamming together along `w` m of front. */
  contactDust(x: number, z: number, w: number): void {
    const F = this.F;
    const px = -F.az, pz = F.ax;
    for (let k = -1; k <= 1; k++) {
      _v.set(x + px * k * w * 0.35, 0, z + pz * k * w * 0.35);
      _v.y = F.ground(_v.x, _v.z) + 0.5;
      this.ctx.fx.dust(_v, 2.2, 0xcdb898);
    }
    this.ctx.audio.cineClash?.impact(_v);
  }

  /** Melee exchanges this step (Melee.ts), for the clang bed. */
  clang(n: number): void {
    this.clangN += n;
  }

  // ─────────────────────────────── camera ───────────────────────────────

  startCam(kind: 'standoff' | 'front' | 'truce'): void {
    if (this.phase === 'none') return;
    this.camKind = kind;
    this.camT = 0;
    this.camInit = false;
    this.camOn = true;
    this.ctx.cameraRig.setOverride?.(this.cam);
  }

  stopCam(): void {
    if (!this.camOn) return;
    this.camOn = false;
    if (this.ctx.cameraRig.override === this.cam) this.ctx.cameraRig.setOverride?.(null, 1);
  }

  private camPose(dt: number, out: CameraOverridePose): boolean {
    if (this.phase === 'none' || !this.camOn) return false;
    const A = this.A!, F = this.F;
    this.camT += dt;
    const lh = A.lineHalf;
    let u = 0, v = 0, hgt = 2, lu = 0, lv = 0, lh2 = 1.6, done = false;
    if (this.camKind === 'truce') {
      // over your shoulder, high: both armies stop and turn toward you
      let cx = 0, cz = 0, n = 0;
      for (const b of A.blocks) {
        if (b.state === BS.gone || b.side === this.playerSide) continue;
        cx += b.ax;
        cz += b.az;
        n++;
      }
      if (n === 0) return false;
      cx /= n;
      cz /= n;
      let dx = cx - this.px, dz = cz - this.pz;
      const dl = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= dl;
      dz /= dl;
      const k = Math.min(1, this.camT / 5);
      _camP.set(this.px - dx * (30 + 25 * k) - dz * 12, 0, this.pz - dz * (30 + 25 * k) + dx * 12);
      _camP.y = F.ground(_camP.x, _camP.z) + 14 + 26 * k;
      _camT.set(this.px + dx * Math.min(dl, 160) * 0.6, 0, this.pz + dz * Math.min(dl, 160) * 0.6);
      _camT.y = F.ground(_camT.x, _camT.z) + 2;
      if (this.camT > 5.5) return false;
      return this.camOut(dt, out, 40);
    }
    if (this.camKind === 'front') {
      const f = this.front(_v)!;
      const fu = F.uOf(f.x, f.z), fv = F.vOf(f.x, f.z);
      u = fu + 22 - this.camT * 2.5;
      v = fv + lh * 0.9 + 25;
      hgt = 4 + this.camT * 0.6;
      lu = fu;
      lv = fv;
      lh2 = 1.5;
      done = this.camT > 7;
    } else if (this.phase === 'standoff') {
      const T = this.phaseT;
      if (T < 5.5) {
        // a low dolly between the lines, shields banging on both sides
        u = 0;
        v = lh * 0.85 - T * 5;
        hgt = 1.9;
        lu = -150;
        lv = lh * 0.35 - T * 5;
        lh2 = 1.4;
      } else {
        // the crane behind the Iron ranks
        u = A.frontU[0] - 45;
        v = lh + 30;
        hgt = 3 + Math.min(22, (T - 5.5) * 3.5);
        lu = 40;
        lv = 0;
        lh2 = 1;
      }
    } else {
      // tracking the charge from the side, to the contact
      let fu0 = A.frontU[0], fu1 = A.frontU[1], n0 = 0, n1 = 0, s0 = 0, s1 = 0;
      for (const b of A.blocks) {
        if (b.unit !== UNIT.spear || b.state === BS.gone) continue;
        const bu = F.uOf(b.ax, b.az);
        if (b.side === 0) {
          s0 += bu;
          n0++;
        } else {
          s1 += bu;
          n1++;
        }
      }
      if (n0) fu0 = s0 / n0;
      if (n1) fu1 = s1 / n1;
      const mid = (fu0 + fu1) / 2;
      u = mid;
      v = lh + 55;
      hgt = 3.5;
      lu = mid;
      lv = lh * 0.3;
      lh2 = 1.5;
      done = (this.contactAt > 0 && this.t - this.contactAt > 4) || this.camT > 60;
    }
    if (done) return false;
    _camP.set(F.wx(u, v), 0, F.wz(u, v));
    _camP.y = F.ground(_camP.x, _camP.z) + hgt;
    _camT.set(F.wx(lu, lv), 0, F.wz(lu, lv));
    _camT.y = F.ground(_camT.x, _camT.z) + lh2;
    return this.camOut(dt, out, this.camKind === 'front' ? 42 : 48);
  }

  /** Smooth toward _camP / _camT and write the pose. */
  private camOut(dt: number, out: CameraOverridePose, fov: number): boolean {
    if (!this.camInit) {
      this.camInit = true;
      this.camPos.copy(_camP);
      this.camAt.copy(_camT);
    } else {
      const k = 1 - Math.exp(-dt * 1.6);
      this.camPos.lerp(_camP, k);
      this.camAt.lerp(_camT, k);
    }
    _look.lookAt(this.camPos, this.camAt, _UP);
    _q.setFromRotationMatrix(_look);
    out.pos.copy(this.camPos);
    out.quat.copy(_q);
    out.fov = fov;
    return true;
  }

  // ─────────────────────────────── shift / dispose ───────────────────────────────

  private onShift(dx: number, dz: number): void {
    if (!this.A) return;
    this.F.shift(dx, dz);
    this.A.shift(dx, dz);
    this.arrows?.shift(dx, dz);
    this.siege.shift(dx, dz);
    this.R?.all();
    this.truceX -= dx;
    this.truceZ -= dz;
    this.prevX -= dx;
    this.prevZ -= dz;
    this.lastBlastX -= dx;
    this.lastBlastZ -= dz;
    this.camPos.x -= dx;
    this.camPos.z -= dz;
    this.camAt.x -= dx;
    this.camAt.z -= dz;
  }

  dispose(): void {
    if (this.phase !== 'none') this.end(true);
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.hands?.dispose(this.R);
    this.R?.dispose();
    this.arrows?.dispose();
    this.banners?.dispose();
    this.siege.clear();
    this.root.removeFromParent();
    this.chip?.remove();
  }
}
