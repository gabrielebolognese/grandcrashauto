import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { isJet, type JetTypeId } from '../../plane/types';
import { missileSystem } from '../weapons/compat';
import { weaponDef } from '../weapons/registry';
import type { WeaponDef, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { JCFG } from './config';
import { CANNON_OF, JET_STORES, JET_WEAPONS } from './defs';
import { Gunsight, type SightData } from './Gunsight';
import './jetweapons.css';

const _o = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _vm = new THREE.Vector3();
const _rv = new THREE.Vector3();
const _d = new THREE.Vector3();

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

  constructor(private ctx: GameContext) {
    this.attach();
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
    this.offs.push(
      ctx.events.on('planes.partDamage', (e) => this.onPartDamage(e)),
      ctx.events.on('planeSpawned', () => {
        this.loadType = null; // a fresh jet: its own cannon again
        this.target = null;
      }),
      // the pip is X01's aim assist until the next frame recomputes it: keep it in the shifted frame
      ctx.events.on('originShift', ({ delta }) => {
        const sd = this.sd;
        sd.pip.sub(delta);
        sd.bore.sub(delta);
        sd.tPos.sub(delta);
        this.lockLive.sub(delta);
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
    const stores = (seeded ? JET_STORES.filter((id) => ids.includes(id)) : JET_STORES.slice()).sort((a, b) => rank(a) - rank(b));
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
    const host = w.host;
    if (!host || host.kind !== 'jet') {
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
    const vis = !!w && w.armed && w.host?.kind === 'jet' && ctx.game.state === 'driving' && !ctx.replay?.active && !ctx.ui.recMode && !((ctx.planes.state.blackout ?? 0) > 0);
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
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.sight?.dispose();
    this.sight = null;
    if (this.w) this.w.assist = null;
  }
}
