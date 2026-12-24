import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { isJet, type JetTypeId } from '../../plane/types';
import { missileSystem } from '../weapons/compat';
import { PK_HOMING } from '../weapons/Projectiles';
import { weaponDef } from '../weapons/registry';
import type { WeaponDef, WeaponHost, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { JCFG } from './config';
import { CANNON_OF, JET_STORES, JET_WEAPONS } from './defs';
import { BombCam } from './BombCam';
import { Bombs } from './Bombs';
import { Flares } from './Flares';
import { Gunsight, type SightData } from './Gunsight';
import { heatSource } from './heat';
import './events';
import './jetweapons.css';

const _o = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _vm = new THREE.Vector3();
const _rv = new THREE.Vector3();
const _d = new THREE.Vector3();
const _lp = new THREE.Vector3();
const _sd = new THREE.Vector3();
const _up = new THREE.Vector3();
const _bk = new THREE.Vector3();
const _kick = new THREE.Vector3();
const _wq = new THREE.Quaternion();
const _q2 = new THREE.Vector3();

/** A pending flare pair (bursts and angel wings release in sequence). */
interface FlareQ {
  on: boolean;
  t: number;
  u: number;
  wing: boolean;
  first: boolean;
}

const PART_LABEL: Record<string, string> = {
  wingL3: 'LEFT WINGTIP', wingR3: 'RIGHT WINGTIP', wingL2: 'LEFT WING', wingR2: 'RIGHT WING', wingL1: 'LEFT WING ROOT', wingR1: 'RIGHT WING ROOT',
  fin: 'TAIL FIN', finL: 'LEFT FIN', finR: 'RIGHT FIN', tailplaneL: 'LEFT TAILPLANE', tailplaneR: 'RIGHT TAILPLANE', tailCone: 'TAIL',
  fuselageCenter: 'FUSELAGE', fuselageRear: 'REAR FUSELAGE', fuselageFwd: 'FRONT FUSELAGE', cockpit: 'COCKPIT', nose: 'NOSE',
};

interface SavedJet extends Record<string, unknown> {
  v: number;
  seeded: boolean;
}

/**
 * P03 · JET WEAPONS (the jet side of X01). Registers the jet weapon defs, keeps the 'jet' loadout in step with the jet
 * you fly (its own cannon, its own stores first), tracks the air target for the gunsight, computes the LCOS lead
 * (1,050 m/s rounds that inherit your speed, gravity drop) and hands it to X01 as an aim assist, draws the Gunsight
 * and plays the gun-kill beat (slow-mo + shake when your cannon takes a wing off). See docs/part4/P03.md.
 */
export class JetWeapons implements FeatureSystem {
  readonly name = 'jetweapons';
  w: Weapons | null = null;
  private sight: Gunsight | null = null;
  private loadType: JetTypeId | null = null;
  private cands: WeaponTarget[] = [];
  private candT = 0;
  private offs: (() => void)[] = [];
  private toastT = -9;
  private clock = 0;
  private saved: { readonly data: SavedJet; update(fn: (d: SavedJet) => void): void } | null = null;
  /** Gunsight state (agent state reads it too). */
  target: WeaponTarget | null = null;
  readonly sd: SightData = {
    bore: new THREE.Vector3(), target: false, tPos: new THREE.Vector3(), tRadius: 10, pip: new THREE.Vector3(), range: 0,
    inRange: false, aligned: false, heat: 0, gun: false, seeker: false, seekerCone: 0.044, lockState: 'none', lockPos: null,
    ccip: null, ccipLine: [], ccipN: 0, flares: 1,
  };
  private tVel = new THREE.Vector3();
  private lockLive = new THREE.Vector3();
  flares: Flares | null = null;
  private flareT = -99;
  private flareQ: FlareQ[] = [];
  private pairSlots: number[] = [];
  private wingsDone = false;
  private warnT = 0;
  private warned = 0;
  private btnFlares: HudButtonHandle | null = null;
  private flareEv = { position: new THREE.Vector3(), count: 0, wings: false };
  /** The AI launcher of `jetweapons incoming` (a film helper: an AAM fired at you). */
  private aiHost: WeaponHost | null = null;
  readonly bombs: Bombs;
  readonly bombCam: BombCam;
  private ccipLine: THREE.Vector3[] = Array.from({ length: 10 }, () => new THREE.Vector3());
  private ccipPt = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    this.attach();
    this.bombs = new Bombs(ctx, () => this.w);
    this.bombCam = new BombCam(ctx, () => this.w);
    this.bombs.cam = this.bombCam;
    this.sd.ccipLine = this.ccipLine;
    for (let i = 0; i < 24; i++) this.flareQ.push({ on: false, t: 0, u: 0, wing: false, first: false });
    const inp = ctx.input;
    const P = ctx.planes;
    // T1 hook (U01) pattern: seated only (cabin walking keeps its buttons); the pad's D-pad → only in a jet (civil
    // planes keep it for EXPLODE TAIL)
    const seated = () => !ctx.walker?.active;
    const flyingJet = () => P.active && !P.crashed && isJet(P.currentType ?? null);
    inp.registerAction('jet.flares', { label: 'Flares (hold 1 s: ANGEL WINGS)', keys: ['KeyH'], touch: 'r2', modes: ['plane'], kind: 'hold', when: () => seated() && P.active && !P.crashed });
    inp.registerAction('jet.flaresPad', { label: 'Flares (hold 1 s: ANGEL WINGS)', pad: ['SPECIAL2'], modes: ['plane'], kind: 'hold', when: () => seated() && flyingJet() });
    this.btnFlares = ctx.ui.addButton({
      id: 'jet.flares', slot: 'r2', label: 'FLARES', icon: '✨', modes: ['plane'], action: 'jet.flares', touchOnly: true, priority: 5,
      visible: () => seated() && flyingJet(),
      progress: () => {
        const left = JCFG.flares.cooldownS - (this.clock - this.flareT);
        return left > 0 ? 1 - left / JCFG.flares.cooldownS : -1;
      },
    });
  }

  /** X01 is created before us (same slot, lower order): register the defs at once so saved loadouts resolve them. */
  private attach(): void {
    if (this.w) return;
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w || typeof w.registerWeapon !== 'function') return;
    this.w = w;
    for (const d of JET_WEAPONS) w.registerWeapon(d);
  }

  init(): void {
    this.attach();
    const { ctx } = this;
    this.sight = new Gunsight(ctx);
    this.saved = ctx.save.feature<SavedJet>('jetweapons', { v: 1, seeded: false });
    const F = JCFG.flares;
    this.flares = new Flares(ctx, () => F);
    this.w?.registerTargetSource(this.flares.source);
    this.w?.registerTargetSource(heatSource(ctx));
    const reset = () => {
      this.flares?.clear();
      for (const q of this.flareQ) q.on = false;
      this.flareT = -99;
      this.aiHost = null;
      this.bombs.clear();
      this.bombCam.stop();
    };
    this.offs.push(
      ctx.events.on('planes.partDamage', (e) => this.onPartDamage(e)),
      ctx.events.on('weaponFired', (e) => this.bombs.onFired(e)),
      ctx.events.on('planeSpawned', () => {
        this.loadType = null; // a fresh jet: its own cannon again
        this.target = null;
        reset();
      }),
      ctx.events.on('carReset', (e) => void (e.keepScene || reset())),
      ctx.events.on('controlChanged', reset),
      // the pip is X01's aim assist until the next frame recomputes it: keep it in the shifted frame
      ctx.events.on('originShift', ({ delta }) => {
        const sd = this.sd;
        sd.pip.sub(delta);
        sd.bore.sub(delta);
        sd.tPos.sub(delta);
        this.lockLive.sub(delta);
        this.flares?.shift(delta.x, delta.z);
        this.bombs.shift(delta.x, delta.z);
        this.bombCam.shift(delta.x, delta.z); // T1 hook (HEALTH-277): BombCam.shift was never called (the cam lurched / held a stale spot)
        this.ccipPt.sub(delta);
        for (const p of this.ccipLine) p.sub(delta);
        if (this.aiHost) this.aiHost.object.position.sub(delta);
      }),
    );
  }

  // ───────────────────────────── loadout ─────────────────────────────
  /** The 'jet' loadout follows the jet you fly: its own cannon (the others leave), its own stores first. */
  private applyLoadout(t: JetTypeId): void {
    const w = this.w;
    if (!w) return;
    const L = w.loadoutFor('jet');
    const ids = L.slots.map((s) => s.def.id);
    const seeded = !!this.saved?.data.seeded;
    const own = (this.ctx.planes.visual?.hardpoints ?? []).map((h) => h.store).filter((s) => JET_STORES.includes(s));
    const rank = (id: string) => {
      const i = own.indexOf(id);
      return i >= 0 ? i : 10 + JET_STORES.indexOf(id);
    };
    // every jet store is in every jet (god mode; new ones appear in old saves too), the jet's own first
    const stores = JET_STORES.filter((id) => !!weaponDef(id)).sort((a, b) => rank(a) - rank(b));
    const rest = ids.filter((id) => !id.startsWith('cannon') && !JET_STORES.includes(id));
    const cannon = CANNON_OF[t];
    w.setLoadout('jet', [cannon, ...stores, ...rest]);
    if (!seeded) {
      this.saved?.update((d) => {
        d.seeded = true;
      });
      if (w.loadout === L) w.select(cannon);
      else L.current = 0;
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    this.attach();
    const w = this.w;
    if (!w) return;
    this.clock += dt;
    this.updateFlares(dt);
    this.bombs.update(dt);
    this.updateBombCam();
    const host = w.host;
    // T7 (P06): the bomb bay selected in a plane (the Stormcrow) gets the sight too: its CCIP line
    const bay = host?.kind === 'plane' && w.current?.id === 'bombBay';
    if (!host || (host.kind !== 'jet' && !bay)) {
      this.loadType = null;
      this.target = null;
      this.sd.target = false;
      w.assist = null;
      return;
    }
    const t = this.ctx.planes.currentType ?? null;
    if (isJet(t) && t !== this.loadType) {
      this.loadType = t;
      this.applyLoadout(t);
    }
    this.track(dt);
  }

  /** The air target, the LCOS lead point, gun range / alignment; the X01 aim assist. */
  private track(dt: number): void {
    const { ctx } = this;
    const w = this.w!;
    const host = w.host!;
    const sd = this.sd;
    host.object.updateWorldMatrix(true, false);
    _o.setFromMatrixPosition(host.object.matrixWorld);
    _f.set(0, 0, 1).applyQuaternion(host.object.getWorldQuaternion(_q)).normalize();
    sd.bore.copy(_o).addScaledVector(_f, 1000);
    this.candT -= dt;
    if (this.candT <= 0) {
      this.candT = 0.15;
      this.target = this.pick();
    }
    const T = this.target;
    const cur = w.current;
    sd.gun = !!cur && cur.category === 'gun' && cur.projectile.kind === 'ballistic';
    const slot = w.slot;
    sd.heat = w.overheatT > 0 ? 1 : cur?.heatMax && slot ? Math.min(1, slot.heat / cur.heatMax) : 0;
    // the heat-seeker: X01's lock (live position for sky planes)
    sd.seeker = !!cur && cur.alt === 'lock';
    sd.seekerCone = cur?.lock?.cone ?? 0.044;
    const L = w.lock;
    sd.lockState = L.tone;
    sd.lockPos = L.target ? this.livePos(L.target, this.lockLive, null) : null;
    // CCIP: a bomb selected → where it would land if released now (the release push of X01's drop included)
    if (cur && cur.projectile.kind === 'dropped') {
      host.velocity(_vm);
      _rv.copy(_vm);
      const sp = _rv.length();
      if (sp > 0.5) _rv.multiplyScalar((sp + (cur.projectile.speed ?? 0)) / sp);
      _rv.y -= 1.5;
      _d.copy(_o).addScaledVector(_q2.set(0, -1, 0).applyQuaternion(_q), 1.2);
      sd.ccipN = this.bombs.predict(_d, _rv, cur, this.ccipPt, this.ccipLine);
      sd.ccip = sd.ccipN > 0 ? this.ccipPt : null;
    } else {
      sd.ccip = null;
      sd.ccipN = 0;
    }
    if (!T || !T.alive()) {
      this.target = null;
      sd.target = false;
      w.assist = null;
      return;
    }
    this.livePos(T, sd.tPos, this.tVel);
    sd.target = true;
    sd.tRadius = T.radius;
    // LCOS: the rounds leave at v0 along the aim + your velocity and drop with gravity → aim at
    // pT + (vT − vM)·tof + ½·g·tof² UP, tof from |aim − me| / v0 (3 iterations)
    const gunDef = this.gunDef(cur);
    const v0 = gunDef?.projectile.speed ?? 1050;
    const g = Math.abs(CONFIG.physics.gravity);
    host.velocity(_vm);
    _rv.copy(this.tVel).sub(_vm);
    let tof = sd.tPos.distanceTo(_o) / v0;
    for (let k = 0; k < 3; k++) {
      sd.pip.copy(sd.tPos).addScaledVector(_rv, tof);
      sd.pip.y += 0.5 * g * tof * tof;
      tof = sd.pip.distanceTo(_o) / v0;
    }
    sd.range = sd.tPos.distanceTo(_o);
    _d.copy(sd.pip).sub(_o).normalize();
    sd.aligned = _d.angleTo(_f) < THREE.MathUtils.degToRad(JCFG.pipDeg);
    sd.inRange = sd.range < JCFG.gunRange;
    w.assistDeg = JCFG.assistDeg;
    w.assist = sd.gun && gunDef && sd.range < (gunDef.projectile.range ?? 2000) ? sd.pip : null;
  }

  /** The cannon the pip is computed for: the selected one, else this jet's own. */
  private gunDef(cur: WeaponDef | null): WeaponDef | null {
    if (cur && cur.category === 'gun' && cur.projectile.kind === 'ballistic') return cur;
    const t = this.ctx.planes.currentType ?? null;
    return isJet(t) ? weaponDef(CANNON_OF[t]) : null;
  }

  /** Live position (and velocity) of a target: sky planes straight from the traffic (target objects refresh at ~7 Hz). */
  private livePos(t: WeaponTarget, pos: THREE.Vector3, vel: THREE.Vector3 | null): THREE.Vector3 {
    if (t.refresh) {
      // targets that track themselves (sky planes, a part of one: `aim #id engine2`, flares, wrecks)
      t.refresh();
      pos.copy(t.pos);
      vel?.copy(t.vel);
      return pos;
    }
    if (t.skyId !== undefined) {
      const p = missileSystem(this.ctx)?.traffic.byId(t.skyId);
      if (p && !p.gone) {
        pos.copy(p.pos);
        vel?.copy(p.vel);
        return pos;
      }
    }
    pos.copy(t.pos);
    vel?.copy(t.vel);
    return pos;
  }

  /** The locked air target, else the SHOOT DOWN target, else the plane / heli nearest the nose (within sightCone). */
  private pick(): WeaponTarget | null {
    const { ctx } = this;
    const w = this.w!;
    // the agent's aim override (aim #id), then the lock
    const ov = w.override as WeaponTarget | null;
    if (ov && ov.key !== undefined && (ov.kind === 'plane' || ov.kind === 'heli') && ov.alive()) return ov;
    const lk = w.lock.target;
    if (lk && (lk.kind === 'plane' || lk.kind === 'heli') && lk.alive()) return lk;
    const list = w.targets(_o, JCFG.sightRange, this.cands);
    const icpt = ctx.missiles?.intercept?.targetId ?? -1;
    const cone = THREE.MathUtils.degToRad(JCFG.sightCone);
    let best: WeaponTarget | null = null;
    let bestA = Infinity;
    for (const t of list) {
      if ((t.kind !== 'plane' && t.kind !== 'heli') || t.key === 'player' || !t.alive()) continue;
      if (t.skyId !== undefined && t.skyId === icpt) return t;
      _d.copy(t.pos).sub(_o);
      const dist = _d.length();
      if (dist < 20) continue;
      const a = Math.acos(THREE.MathUtils.clamp(_d.dot(_f) / dist, -1, 1)) - Math.atan(t.radius / dist);
      if (a > cone) continue;
      const score = Math.max(0, a) + (dist / JCFG.sightRange) * 0.04;
      if (score < bestA) {
        bestA = score;
        best = t;
      }
    }
    return best;
  }

  // ───────────────────────────── flares ─────────────────────────────
  /** Press = a burst, hold 1 s = ANGEL WINGS; the release queue; the flare pool; the inbound-missile warning. */
  private updateFlares(dt: number): void {
    const { ctx } = this;
    const inp = ctx.input;
    const C = JCFG.flares;
    const p1 = inp.pressed('jet.flares');
    const p2 = inp.pressed('jet.flaresPad');
    if (p1 || p2) {
      this.burst(false);
      this.wingsDone = false;
    }
    const held = inp.held('jet.flares') || inp.held('jet.flaresPad');
    if (held && !this.wingsDone && Math.max(inp.heldFor('jet.flares'), inp.heldFor('jet.flaresPad')) >= C.wingsHoldS) {
      this.wingsDone = true;
      this.wings();
    }
    for (const q of this.flareQ) {
      if (!q.on || q.t > this.clock) continue;
      q.on = false;
      this.ejectPair(q.u, q.wing, q.first);
    }
    this.flares?.update(dt);
    this.flares?.render();
    // MISSILE INBOUND: a hostile homing projectile on you within 4 km (4 Hz scan, a caution per new one)
    this.warnT -= dt;
    if (this.warnT <= 0) {
      this.warnT = 0.25;
      const n = this.inbound(4000);
      if (n > this.warned && ctx.game.mode === 'plane') {
        ctx.events.emit('masterCaution', { text: 'MISSILE INBOUND — FLARES', level: 'warning' });
        ctx.events.emit('toast', { text: '⚠ MISSILE INBOUND — H / D-pad → / FLARES', ms: 1800 });
      }
      this.warned = n;
    }
  }

  /** Hostile homing projectiles chasing you within r m. */
  private inbound(r: number): number {
    const P = this.w?.pool;
    if (!P || !P.n) return 0;
    const me = this.ctx.planes.state.position;
    let n = 0;
    for (let i = 0; i < P.hi; i++) {
      if (!P.alive[i] || P.kind[i] !== PK_HOMING || P.targets[i]?.key !== 'player') continue;
      const dx = P.px[i] - me.x, dy = P.py[i] - me.y, dz = P.pz[i] - me.z;
      if (dx * dx + dy * dy + dz * dz < r * r) n++;
    }
    return n;
  }

  private enqueue(t: number, u: number, wing: boolean, first: boolean): void {
    const q = this.flareQ.find((x) => !x.on);
    if (!q) return;
    q.on = true;
    q.t = t;
    q.u = u;
    q.wing = wing;
    q.first = first;
  }

  /** A burst: perBurst flares in pairs, 0.06 s apart (cooldown 1.5 s unless forced). False = not now. */
  burst(force: boolean): boolean {
    const { ctx } = this;
    const P = ctx.planes;
    const C = JCFG.flares;
    if (!P.active || !P.visual || P.crashed || ctx.game.mode !== 'plane') return false;
    if (!force && this.clock - this.flareT < C.cooldownS) return false;
    this.flareT = this.clock;
    const pairs = Math.max(1, Math.round(C.perBurst / 2));
    for (let k = 0; k < pairs; k++) this.enqueue(this.clock + k * C.pairGapS, pairs > 1 ? k / (pairs - 1) : 0, false, k === 0);
    this.announce(pairs * 2, false);
    return true;
  }

  /** ANGEL WINGS: 24 flares in two curling arcs (an air-show display); also decoys like a burst. */
  wings(): boolean {
    const { ctx } = this;
    const P = ctx.planes;
    const C = JCFG.flares;
    if (!P.active || !P.visual || P.crashed || ctx.game.mode !== 'plane') return false;
    this.flareT = this.clock;
    const pairs = Math.max(2, Math.round(C.wings / 2));
    for (let k = 0; k < pairs; k++) this.enqueue(this.clock + k * C.wingsGapS, k / (pairs - 1), true, k === 0);
    this.announce(pairs * 2, true);
    ctx.events.emit('toast', { text: '😇 ANGEL WINGS', ms: 1600 });
    return true;
  }

  private announce(count: number, wings: boolean): void {
    const { ctx } = this;
    const p = ctx.planes.state.position;
    ctx.fx.flash?.(p.x, p.y - 2, p.z, 7, 3.3, 90); // decay = a rate (1/s)
    this.w?.sound.shot('thump', p, 0.5);
    const e = this.flareEv;
    e.position.copy(p);
    e.count = count;
    e.wings = wings;
    ctx.events.emit('flares', e);
    ctx.events.emit('vibrate', { pattern: [15, 20, 15] });
  }

  /**
   * One flare per side from under the rear fuselage: a burst fans 25 m/s sideways + down (u spreads the pairs), the
   * angel wings sweep from out-and-up to down-and-back so the 12 pairs draw two curling arcs behind you.
   */
  private ejectPair(u: number, wing: boolean, first: boolean): void {
    const { ctx } = this;
    const P = ctx.planes;
    const vis = P.visual;
    const F = this.flares;
    if (!F || !vis || !P.active) return;
    const C = JCFG.flares;
    const root = vis.root;
    root.updateWorldMatrix(true, false);
    root.getWorldQuaternion(_wq);
    const L = vis.dims.length, H = vis.dims.height;
    _up.set(0, 1, 0).applyQuaternion(_wq);
    _bk.set(0, 0, -1).applyQuaternion(_wq);
    this.pairSlots.length = 0;
    for (const side of [1, -1]) {
      _lp.set(side * 0.6, -H * 0.18, -L * 0.3).applyMatrix4(root.matrixWorld);
      _sd.set(side, 0, 0).applyQuaternion(_wq);
      const j = () => 1 + (Math.random() - 0.5) * 0.25;
      if (wing) {
        _kick.copy(_sd).multiplyScalar((38 - 24 * u) * j()).addScaledVector(_up, (16 - 44 * u) * j()).addScaledVector(_bk, (2 + 18 * u) * j());
      } else {
        const K = C.kick;
        _kick.copy(_sd).multiplyScalar(K * (0.7 + 0.3 * u) * j()).addScaledVector(_up, -K * (0.45 + 0.3 * Math.random())).addScaledVector(_bk, 3);
      }
      this.pairSlots.push(F.eject(_lp, P.state.velocity, _kick));
    }
    if (first && this.w) {
      const n = F.divert(this.w, P.state.position, this.pairSlots, C.divertP, C.divertR);
      if (n > 0) ctx.events.emit('toast', { text: `✨ ${n} missile${n > 1 ? 's' : ''} decoyed`, ms: 1500 });
    }
  }

  /** `flares` / `flares wings` (any plane you fly; the command ignores the cooldown). */
  flaresCommand(word: string | undefined): string {
    const P = this.ctx.planes;
    if (!P.active || this.ctx.game.mode !== 'plane') return 'error: fly a plane first (fly hammerhead)';
    if (word === 'wings' || word === 'angel') return this.wings() ? 'ANGEL WINGS: 24 flares in two curling arcs' : 'error: not now (crashed?)';
    return this.burst(true) ? `flares: ${JCFG.flares.perBurst} decoys fanned out behind you (heat 1.4 for ${JCFG.flares.heatS} s)` : 'error: not now (crashed?)';
  }

  /**
   * Film helper: n heat-seekers fired at you from `dist` m behind and below (an AI launcher riding with you), so the
   * flares have something to decoy. Returns a report.
   */
  incoming(n: number, dist: number): string {
    const { ctx } = this;
    const w = this.w;
    const P = ctx.planes;
    if (!w || !P.active || ctx.game.mode !== 'plane') return 'error: fly a plane first';
    const list = w.targets(P.state.position, 50, this.cands);
    const me = list.find((t) => t.key === 'player');
    if (!me) return 'error: you are not a target right now';
    let h = this.aiHost;
    if (!h) {
      const vel = new THREE.Vector3();
      h = this.aiHost = {
        id: 'jetweapons.incoming', kind: 'ai', team: 'ai', object: new THREE.Object3D(), aim: 'boresight',
        mounts: [{ name: 'pod', local: new THREE.Vector3(0, 0, 0), dir: new THREE.Vector3(0, 0, 1) }],
        velocity: (out) => out.copy(vel.copy(P.state.velocity)),
        excludeBody: null,
      };
    }
    const fwd = _d.copy(P.state.velocity);
    if (fwd.lengthSq() < 1) fwd.set(0, 0, 1);
    fwd.normalize();
    h.object.position.copy(P.state.position).addScaledVector(fwd, -dist);
    h.object.position.y -= dist * 0.15;
    h.object.lookAt(P.state.position);
    h.object.updateMatrixWorld(true);
    const k = Math.max(1, Math.min(4, n | 0));
    for (let i = 0; i < k; i++) w.fireFrom(h, 'aam', { target: me });
    return `${k} heat-seeker${k > 1 ? 's' : ''} fired at you from ${Math.round(dist)} m behind — flares now (H / "flares")`;
  }

  // ───────────────────────────── bomb cam ─────────────────────────────
  /** ALT held with a bomb selected = ride the last bomb; released = back (unless the command latched it). */
  private updateBombCam(): void {
    const w = this.w!;
    const cam = this.bombCam;
    const cur = w.current;
    const altHeld = w.armed && cur?.alt === 'cam' && (w.input.held('weapon.alt') || w.uiAlt || w.agentAltT > 0);
    if (altHeld && !cam.active) {
      const b = this.bombs.last;
      if (b.i >= 0 && w.isLive(b.i, b.seq)) cam.start(b.i, b.seq, false);
    } else if (!altHeld && cam.active && !cam.latched) cam.stop();
    if (cam.active) this.ctx.cameraRig.lateUpdate?.();
  }

  /** `bombcam` (latched: until the bomb hits) / `bombcam off`. */
  bombCamCommand(word: string | undefined): string {
    const w = this.w;
    if (word === 'off' || word === 'stop') {
      this.bombCam.stop();
      return 'bomb cam off';
    }
    const b = this.bombs.last;
    if (!w || b.i < 0 || !w.isLive(b.i, b.seq)) return 'error: no bomb in the air — "weapon bomb; trigger tap" first';
    return this.bombCam.start(b.i, b.seq, true) ? 'BOMB CAM: riding your last bomb down (holds on the blast, then back)' : 'error: no camera override available';
  }

  /** The gun-kill beat: your cannon takes a wing / tail off → slow-mo, shake, a callout; engine fires get a callout. */
  private onPartDamage(e: { plane: { visual: { dims: { span: number } } }; part: string; source: string; what: string; first: boolean; position: THREE.Vector3; skyId: number | null }): void {
    const { ctx } = this;
    if (!e.source.startsWith('weapons.')) return;
    const near = ctx.engine.camera.position.distanceTo(e.position) < JCFG.killBeat.range;
    if (!near) return;
    const cannon = e.source.startsWith('weapons.cannon');
    if (e.first && cannon) {
      const K = JCFG.killBeat;
      ctx.game.slowMo(K.scale, K.seconds);
      ctx.cameraRig.shake(0.25, 0.5);
      ctx.events.emit('vibrate', { pattern: [30, 20, 60] });
      this.toast(e.what === 'total' ? '💥 SPLASH ONE' : `✂ ${PART_LABEL[e.part] ?? e.part.toUpperCase()} OFF`, true);
    } else if (e.what === 'fire' && e.skyId !== null) {
      this.toast(`🔥 ${e.part.toUpperCase()} FIRE`, false);
    }
  }

  private toast(text: string, force: boolean): void {
    if (!force && this.clock - this.toastT < 1.2) return;
    this.toastT = this.clock;
    this.ctx.events.emit('toast', { text, ms: 1500 });
  }

  /** The gunsight: drawn every frame while a jet is armed (not in replays, rec mode or an avionics blackout). */
  uiUpdate(realDt: number): void {
    const { ctx } = this;
    const w = this.w;
    const S = this.sight;
    if (!S) return;
    const vis = !!w && w.armed && (w.host?.kind === 'jet' || (w.host?.kind === 'plane' && w.current?.id === 'bombBay')) && ctx.game.state === 'driving' && !ctx.replay?.active && !ctx.ui.recMode && !((ctx.planes.state.blackout ?? 0) > 0);
    if (!vis) {
      S.hide();
      return;
    }
    S.draw(this.sd, realDt);
  }

  /** gca.json().features.jetweapons */
  info(): Record<string, unknown> {
    const sd = this.sd;
    const t = this.target;
    return {
      jet: this.loadType,
      target: t ? { label: t.label, skyId: t.skyId ?? null, range: Math.round(sd.range), inRange: sd.inRange, pipOnCross: sd.aligned } : null,
      assist: !!this.w?.assist,
      heat: +sd.heat.toFixed(2),
      flares: this.flares?.n ?? 0,
      flaresReady: this.clock - this.flareT >= JCFG.flares.cooldownS,
      inbound: this.warned,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.sight?.dispose();
    this.sight = null;
    this.flares?.dispose();
    this.flares = null;
    this.btnFlares?.remove();
    this.btnFlares = null;
    if (this.w) this.w.assist = null;
  }
}
