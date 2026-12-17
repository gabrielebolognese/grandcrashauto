import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DestructibleHandle } from '../damage/types';
import { ZEN } from './config';
import {
  ATRIUM_MOD, CAFE, CORE_R, CROWN, GLASS, H_ROOF, H_TOTAL, LIFT, LOBE_A, MOD_H, NEEDLE, N_BODY, N_MOD, RAMP,
  homeSite, lobeW, modOf, sectionOf, tipR, type ZenithSite,
} from './gen';
import { atriumGeometry, cabDoorGeometry, cabGeometry, farGeometry, gapAt, plazaGeometry, rampY, RAMP_SEG, towerGeometry } from './geo';
import { breakPanel, clearMask, disposeUniforms, makeDepthMaterial, makeFacadeMaterial, makeUniforms, writeSilhouette, writeTicker, type FacadeUniforms } from './facade';
import { Sway } from './Sway';
import { Damper } from './Damper';
import { Fall } from './Fall';
import { Elevator } from './Elevator';
import { Cradle } from './Cradle';
import { ZenSound } from './sound';

/** D02's dust wall (not on ICityDamage: reached structurally, optional). */
interface DustRing {
  ring(cx: number, y: number, cz: number, r: number, count: number, speed: number, size0: number, size1: number, life: number, alpha: number, floorY: number, up?: number): void;
}

const NAME = 'zenith';
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);
const _tr = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _upY = new THREE.Vector3(0, 1, 0);

/** Module state: standing (sway shear), rigid (falling / fallen pose), gone (hidden). */
export const ST_STAND = 0;
export const ST_RIGID = 1;
export const ST_GONE = 2;

const modY0 = (k: number): number => (k === NEEDLE ? H_ROOF : k * MOD_H);
const modY1 = (k: number): number => (k === NEEDLE ? H_TOTAL : (k + 1) * MOD_H);

/**
 * T5-N12 · Zenith (one tower per site; Lake City's for now). Owns the meshes (one facade draw for all 21 modules),
 * per-module matrices (uMod), kinematic module bodies, D01 module handles, sway, LED facade, and the parts:
 * Damper (ball + cables), Fall (topple / implode), Elevator (car lift), Cradle (window cradle playable).
 */
export class Zenith implements FeatureSystem {
  readonly name = NAME;
  readonly site: ZenithSite = homeSite();
  readonly U: FacadeUniforms = makeUniforms();
  readonly root = new THREE.Group();
  /** Module 18 frame (atrium glass, damper cables) and module 19 frame (glass floor). */
  readonly atriumG = new THREE.Group();
  readonly crownG = new THREE.Group();
  body: THREE.Mesh | null = null;
  atriumGlass: THREE.Mesh | null = null;
  panes: THREE.InstancedMesh | null = null;
  private mats: THREE.Material[] = [];
  private geos: THREE.BufferGeometry[] = [];
  readonly sway = new Sway();
  readonly modState = new Uint8Array(N_MOD);
  /** Rigid poses (tower-local): where the module's base centre (0, y0, 0) is, and its rotation. */
  readonly modPos: THREE.Vector3[] = [];
  readonly modQ: THREE.Quaternion[] = [];
  readonly bodies: (RAPIER_T.RigidBody | null)[] = [];
  readonly handles: (DestructibleHandle | null)[] = [];
  private paneCols: (RAPIER_T.Collider | null)[] = [];
  /** Barriers across the lift openings (café, top), off while the cab is there. */
  readonly gates: (RAPIER_T.Collider | null)[] = [null, null];
  readonly paneBroken = new Uint8Array(24);
  readonly damper: Damper;
  readonly fall: Fall;
  readonly lift: Elevator;
  readonly cradle: Cradle;
  built = false;
  private lodId = -1;
  private farGeo: THREE.BufferGeometry | null = null;
  /** Player focus relative to the axis (tower-local) and horizontal distance. */
  readonly focusT = new THREE.Vector3();
  dist = Infinity;
  private colT = 0;
  private maskDirty = false;
  private maskT = 0;
  private tickT = 0;
  private tickText = '';
  private damageTotal = 0;
  private lastStunt = '';
  private silT = 0;
  private gameT = 0;
  private popT = 0;
  /** Storm on Zenith: real seconds left of the tower-only 30 m/s gusts. */
  stormT = 0;
  private unsub: (() => void)[] = [];
  /** Blast queue (events can fire inside physics callbacks): applied in update. */
  private kickX = 0;
  private kickZ = 0;
  broken = 0;

  readonly sound: ZenSound;
  private groanT = 0;

  constructor(readonly ctx: GameContext) {
    this.sound = new ZenSound(ctx);
    for (let i = 0; i < N_MOD; i++) {
      this.modPos.push(new THREE.Vector3(0, modY0(i), 0));
      this.modQ.push(new THREE.Quaternion());
      this.bodies.push(null);
      this.handles.push(null);
    }
    this.damper = new Damper(this);
    this.fall = new Fall(this);
    this.lift = new Elevator(this);
    this.cradle = new Cradle(this);
  }

  init(): void {
    const ctx = this.ctx;
    this.root.name = 'zenith';
    this.root.userData.owner = NAME;
    this.place();
    ctx.engine.scene.add(this.root);
    // the build in two slices behind the loading bar (geometry, then bodies + handles)
    let step = 0;
    ctx.tasks.enqueue(NAME, () => {
      try {
        if (step === 0) this.buildMeshes();
        else if (step === 1) this.buildBodies();
        else {
          this.buildHandles();
          this.built = true;
          this.ctx.events.emit('zenith.built', { name: this.site.name });
          return true;
        }
      } catch (err) {
        reportError('[zenith] build failed', err);
        return true;
      }
      step++;
      return false;
    }, 2);
    this.unsub.push(
      ctx.events.on('blast', (e) => this.onBlast(e.position, e.radius, e.tier === 'nuke' ? 3 : e.tier === 'huge' ? 1.6 : 1)),
      ctx.events.on('planeExplosion', (e) => this.onPlaneExplosion(e.position, e.velocity, e.radius)),
      ctx.events.on('damageTally', (e) => (this.damageTotal = e.total)),
      ctx.events.on('stunt', (e) => this.onStunt(e.kind, e.rolls ?? 0, e.airTime)),
      ctx.events.on('originShift', () => this.place()),
    );
    const restoreOff = ctx.damage?.onRestore((o) => {
      if (!o?.near) this.reset();
    });
    if (restoreOff) this.unsub.push(restoreOff);
  }

  /** The root at the site's LOCAL anchor (also after an origin shift: the scene shift already moved it). */
  private place(): void {
    const o = this.ctx.origin.offset;
    this.root.position.set(this.site.ax - o.x, this.site.y0, this.site.az - o.z);
    this.root.updateMatrixWorld(true);
    this.cradle.snap = true;
  }

  // ─────────────────────────────── build ───────────────────────────────
  private buildMeshes(): void {
    const ctx = this.ctx;
    const U = this.U;
    const mat = makeFacadeMaterial(U);
    const depth = makeDepthMaterial(U);
    this.mats.push(mat, depth);
    const g = towerGeometry();
    this.geos.push(g);
    const body = new THREE.Mesh(g, mat);
    body.customDepthMaterial = depth;
    body.castShadow = true;
    body.receiveShadow = true;
    body.frustumCulled = false;
    body.userData.owner = NAME;
    this.body = body;
    this.root.add(body);
    // module frames
    for (const gr of [this.atriumG, this.crownG]) {
      gr.matrixAutoUpdate = false;
      this.root.add(gr);
    }
    const ag = atriumGeometry();
    this.geos.push(ag);
    const glass = libMaterial('glass');
    this.atriumGlass = new THREE.Mesh(ag, glass);
    this.atriumGlass.frustumCulled = false;
    this.atriumG.add(this.atriumGlass);
    // glass floor panes (module 19 frame)
    const pg = new THREE.BoxGeometry(GLASS.pane - 0.08, 0.12, GLASS.pane - 0.08);
    this.geos.push(pg);
    const pm = new THREE.InstancedMesh(pg, glass, 24);
    pm.frustumCulled = false;
    this.panes = pm;
    let i = 0;
    for (let a = 0; a < 6; a++)
      for (let b = 0; b < 4; b++) {
        _m.makeTranslation(GLASS.x0 - GLASS.pane / 2 - a * GLASS.pane, H_ROOF - 0.06, -GLASS.halfZ + GLASS.pane / 2 + b * GLASS.pane);
        pm.setMatrixAt(i++, _m);
      }
    pm.instanceMatrix.needsUpdate = true;
    this.crownG.add(pm);
    // plaza (static)
    const plg = plazaGeometry();
    this.geos.push(plg);
    const plaza = new THREE.Mesh(plg, sharedStandard({ vertexColors: true, roughness: 0.75, metalness: 0.05, side: THREE.DoubleSide }));
    plaza.receiveShadow = true;
    plaza.castShadow = true;
    this.root.add(plaza);
    this.damper.build();
    this.lift.build(cabGeometry(), cabDoorGeometry());
    this.cradle.build();
    this.writeMatrices();
    // far silhouette (W04 squash via the lod material)
    this.farGeo = farGeometry();
    this.addLod();
    warmMaterials(ctx, [{ material: mat }, { material: depth }, { material: glass, instanced: true }]);
  }

  private addLod(): void {
    const lod = this.ctx.lod;
    if (!lod || !this.farGeo || this.lodId >= 0) return;
    this.lodId = lod.add({ owner: NAME, ax: this.site.ax, ay: this.site.y0, az: this.site.az, radius: 620, centerY: 600, near: this.root, far: this.farGeo, nearMax: 7000 });
  }

  private dropLod(): void {
    if (this.lodId < 0) return;
    this.ctx.lod?.remove(this.lodId);
    this.lodId = -1;
    this.root.visible = true;
  }

  private buildBodies(): void {
    const w = this.ctx.physics.world;
    if (!w) return;
    const rp = this.root.position;
    for (let k = 0; k < N_MOD; k++) {
      const y0 = modY0(k);
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(rp.x, rp.y + y0, rp.z));
      this.bodies[k] = body;
      const add = (d: RAPIER_T.ColliderDesc, mat: 'glass' | 'concrete' | 'metal'): RAPIER_T.Collider => {
        const c = w.createCollider(d.setFriction(0.9).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
        this.ctx.physics.tag(c, { kind: 'building', material: mat, id: k, data: { zenith: k } });
        return c;
      };
      if (k === NEEDLE) {
        add(RAPIER.ColliderDesc.cylinder(H_TOTAL / 2 - H_ROOF / 2, 3).setTranslation(0, (H_TOTAL - H_ROOF) / 2, 0), 'metal');
        continue;
      }
      const ym = y0 + MOD_H / 2;
      const s = sectionOf(ym);
      const t = tipR(s), hw = lobeW(s) / 2;
      add(RAPIER.ColliderDesc.cylinder(MOD_H / 2, CORE_R).setTranslation(0, MOD_H / 2, 0), 'concrete');
      for (const a of LOBE_A) {
        _q.setFromAxisAngle(_upY, -a);
        add(RAPIER.ColliderDesc.cuboid(t / 2, MOD_H / 2, hw).setTranslation((Math.cos(a) * t) / 2, MOD_H / 2, (Math.sin(a) * t) / 2).setRotation(_q), 'glass');
      }
      // mast columns
      for (const zs of [-1, 1]) add(RAPIER.ColliderDesc.cuboid(0.55, MOD_H / 2, 0.55).setTranslation(LIFT.x, MOD_H / 2, zs * (LIFT.half + 1.1)), 'metal');
      if (k === modOf(LIFT.lower - 0.01)) {
        const top = LIFT.lower - y0;
        const cx = (CAFE.x0 + CAFE.x1) / 2, hx = (CAFE.x1 - CAFE.x0) / 2;
        add(RAPIER.ColliderDesc.cuboid(hx, CAFE.thick / 2, CAFE.halfZ).setTranslation(cx, top - CAFE.thick / 2, 0), 'concrete');
        for (const zs of [-1, 1]) add(RAPIER.ColliderDesc.cuboid(hx, 0.6, 0.15).setTranslation(cx, top + 0.6, zs * (CAFE.halfZ - 0.15)), 'metal');
        const hz = (CAFE.halfZ - LIFT.half - 0.5) / 2;
        for (const zs of [-1, 1]) add(RAPIER.ColliderDesc.cuboid(0.15, 0.6, hz).setTranslation(CAFE.x1 - 0.15, top + 0.6, zs * (LIFT.half + 0.5 + hz)), 'metal');
        this.gates[0] = add(RAPIER.ColliderDesc.cuboid(0.2, 0.9, LIFT.half + 0.5).setTranslation(CAFE.x1 - 0.25, top + 0.9, 0), 'metal');
      }
      if (k === N_BODY - 1) {
        const top = H_ROOF - y0;
        add(RAPIER.ColliderDesc.cylinder(CROWN.thick / 2, CROWN.r).setTranslation(0, top - CROWN.thick / 2, 0), 'concrete');
        const ax = (CROWN.armX0 + CROWN.armX1) / 2, ahx = (CROWN.armX1 - CROWN.armX0) / 2;
        add(RAPIER.ColliderDesc.cuboid(ahx, CROWN.thick / 2, CROWN.armHalfZ).setTranslation(ax, top - CROWN.thick / 2, 0), 'concrete');
        for (const zs of [-1, 1]) add(RAPIER.ColliderDesc.cuboid(ahx, 0.6, 0.15).setTranslation(ax, top + 0.6, zs * (CROWN.armHalfZ - 0.15)), 'metal');
        this.gates[1] = add(RAPIER.ColliderDesc.cuboid(0.2, 0.9, CROWN.armHalfZ - 0.3).setTranslation(CROWN.armX1 - 0.25, top + 0.9, 0), 'metal');
        // parapet
        for (let i = 0; i < 48; i++) {
          const a = ((i + 0.5) / 48) * Math.PI * 2;
          if (gapAt(a)) continue;
          _q.setFromAxisAngle(_upY, -a);
          add(RAPIER.ColliderDesc.cuboid(0.15, 0.6, (Math.PI * CROWN.r) / 48 + 0.05).setTranslation(Math.cos(a) * (CROWN.r - 0.3), top + 0.6, Math.sin(a) * (CROWN.r - 0.3)).setRotation(_q), 'metal');
        }
        // ramp planks (rotated cuboids along the curve, top surface on the profile)
        for (let i = 0; i < RAMP_SEG; i++) {
          const t0 = (i / RAMP_SEG) * RAMP.len, t1 = ((i + 1) / RAMP_SEG) * RAMP.len;
          const h0 = rampY(t0), h1 = rampY(t1);
          const len = Math.sqrt((t1 - t0) ** 2 + (h1 - h0) ** 2);
          const pitch = Math.atan2(h1 - h0, t1 - t0);
          _q.setFromAxisAngle(_w.set(1, 0, 0), -pitch);
          const th = 0.6;
          const cz = RAMP.z0 + (t0 + t1) / 2 + Math.sin(pitch) * th, cy = top + (h0 + h1) / 2 - Math.cos(pitch) * th;
          add(RAPIER.ColliderDesc.cuboid(RAMP.halfW, th, len / 2 + 0.05).setTranslation(0, cy, cz).setRotation(_q), 'metal');
        }
        // glass floor panes (one cuboid each, toggled when broken) + frame
        const gcx = (GLASS.x0 + GLASS.x1) / 2, ghx = (GLASS.x0 - GLASS.x1) / 2;
        for (const zs of [-1, 1]) add(RAPIER.ColliderDesc.cuboid(ghx, 0.6, 0.1).setTranslation(gcx, top + 0.6, zs * (GLASS.halfZ - 0.1)), 'metal');
        add(RAPIER.ColliderDesc.cuboid(0.1, 0.6, GLASS.halfZ).setTranslation(GLASS.x1 + 0.1, top + 0.6, 0), 'metal');
        this.paneCols.length = 0;
        let i = 0;
        for (let a = 0; a < 6; a++)
          for (let b = 0; b < 4; b++) {
            const c = add(RAPIER.ColliderDesc.cuboid(GLASS.pane / 2, 0.08, GLASS.pane / 2).setTranslation(GLASS.x0 - GLASS.pane / 2 - a * GLASS.pane, top - 0.08, -GLASS.halfZ + GLASS.pane / 2 + b * GLASS.pane), 'glass');
            c.setEnabled(!this.paneBroken[i]);
            this.paneCols.push(c);
            i++;
          }
      }
    }
    this.lift.buildBody();
    this.damper.buildBody();
    this.syncBodies(true);
  }

  private buildHandles(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    for (let k = 0; k < N_MOD; k++) {
      const y0 = modY0(k), y1 = modY1(k);
      this.localOf(0, (y0 + y1) / 2, 0, _v);
      const s = sectionOf((y0 + y1) / 2);
      const r = k === NEEDLE ? 5 : tipR(s);
      const kk = k;
      this.handles[k] = dmg.register({
        kind: 'structure', material: 'concrete', center: _v, half: new THREE.Vector3(r * 0.8, (y1 - y0) / 2, r * 0.8), hp: k === NEEDLE ? 900 : ZEN.modules.hp,
        resist: { bullet: 0.05, fire: 0.1, shake: 0.2 }, owner: this, noTarget: false, height: y1 - y0,
        onHit: () => {},
        onDestroyed: (_h, hit) => this.onModuleDead(kk, hit ? hit.input.position : null),
      });
    }
    this.damper.buildHandles();
  }

  // ─────────────────────────────── coordinates ───────────────────────────────
  /** Tower-local (unswayed) → LOCAL scene. */
  localOf(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const r = this.root.position;
    return out.set(r.x + x, r.y + y, r.z + z);
  }

  /** Tower-local point of module k (its own model frame) → LOCAL scene through the module's live matrix. */
  modLocal(k: number, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(x, y, z).applyMatrix4(this.U.uMod.value[k]);
    return out.add(this.root.position);
  }

  /** Roof-sway factor at height h. */
  swayK(h: number): number {
    const t = h / H_ROOF;
    return t * t;
  }

  get standing(): boolean {
    return this.modState[0] === ST_STAND && this.modState[N_BODY - 1] === ST_STAND && !this.fall.active;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.built) return;
    // wind (+ storm on the tower only) → sway
    let wx = 0, wz = 0;
    const env = this.ctx.env;
    const W = env.weather;
    const wv = env.wind;
    const sp = W ? W.windSpeed + W.gust : 0;
    if (wv && wv.lengthSq() > 1e-6) {
      const l = Math.sqrt(wv.x * wv.x + wv.z * wv.z) || 1;
      wx = (wv.x / l) * sp;
      wz = (wv.z / l) * sp;
    } else wx = sp;
    if (this.stormT > 0) {
      const g = 30 + 8 * Math.sin(this.gameT * 0.7) + 5 * Math.sin(this.gameT * 2.3);
      const l = Math.sqrt(wx * wx + wz * wz) || 1;
      wx = l > 1e-3 && sp > 0.5 ? (wx / l) * g : g;
      wz = l > 1e-3 && sp > 0.5 ? (wz / l) * g : 0;
    }
    if (this.kickX || this.kickZ) {
      this.sway.kick(this.kickX, this.kickZ);
      this.kickX = this.kickZ = 0;
    }
    if (this.standing || !this.fall.active) this.sway.step(dt, wx, wz);
    this.damper.fixedUpdate(dt);
    this.fall.fixedUpdate(dt);
    this.lift.fixedUpdate(dt);
    // bodies: 10 Hz while only swaying, every step for rigid movers
    this.colT -= dt;
    const all = this.colT <= 0;
    if (all) this.colT = 0.1;
    this.syncBodies(all);
  }

  /** Kinematic module bodies follow the modules (standing: sway translation at mid height; rigid: the pose). */
  private syncBodies(all: boolean): void {
    const rp = this.root.position;
    const S = this.sway;
    for (let k = 0; k < N_MOD; k++) {
      const b = this.bodies[k];
      if (!b) continue;
      const st = this.modState[k];
      if (st === ST_GONE) continue;
      if (st === ST_STAND) {
        if (!all) continue;
        const ym = (modY0(k) + modY1(k)) / 2;
        const f = this.swayK(ym);
        _tr.x = rp.x + S.ux * f;
        _tr.y = rp.y + modY0(k);
        _tr.z = rp.z + S.uz * f;
        b.setNextKinematicTranslation(_tr);
        continue;
      }
      const p = this.modPos[k], q = this.modQ[k];
      _tr.x = rp.x + p.x;
      _tr.y = rp.y + p.y;
      _tr.z = rp.z + p.z;
      _rot.x = q.x;
      _rot.y = q.y;
      _rot.z = q.z;
      _rot.w = q.w;
      b.setNextKinematicTranslation(_tr);
      b.setNextKinematicRotation(_rot);
    }
  }

  /** Bodies of gone modules off (falling ones keep theirs: they shove what they hit). */
  setBodyOn(k: number, on: boolean): void {
    const b = this.bodies[k];
    if (!b) return;
    try {
      b.setEnabled(on);
    } catch {
      /* gone */
    }
  }

  update(dt: number): void {
    if (!this.built) return;
    this.gameT += dt;
    this.stormT = Math.max(0, this.stormT - this.ctx.engine.realDt);
    // focus
    const f = this.ctx.control?.active?.focus;
    if (f) {
      const r = this.root.position;
      this.focusT.set(f.x - r.x, f.y - r.y, f.z - r.z);
      this.dist = Math.sqrt(this.focusT.x * this.focusT.x + this.focusT.z * this.focusT.z);
    }
    this.fall.update(dt);
    this.watchLaunch();
    this.writeMatrices();
    this.damper.update(dt);
    this.lift.update();
    this.cradle.updateMesh();
    this.led(dt);
    this.shed(dt);
    // mask upload ≤ 5 Hz
    this.maskT -= dt;
    if (this.maskDirty && this.maskT <= 0) {
      this.U.uMask.value.needsUpdate = true;
      this.maskDirty = false;
      this.maskT = 0.2;
    }
  }

  /** A car leaving the top-deck ramp (slow-mo, toast, the `zenith` stunt on landing) + the glass floor under it. */
  private watchLaunch(): void {
    const v = this.ctx.vehicle;
    if (!v.active || this.dist > 80) return;
    const y = this.focusT.y;
    if (y < H_ROOF - 1 || y > H_ROOF + RAMP.lip + 4) return;
    this.checkPanes(v.state.position, Math.abs(v.state.velocity.y));
    const z = this.focusT.z, x = this.focusT.x;
    if (z > RAMP.z0 + RAMP.len - 3 && z < RAMP.z0 + RAMP.len + 4 && Math.abs(x) < RAMP.halfW + 1 && this.gameT - this.launchT > 5) {
      const vel = v.state.velocity;
      const sp = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
      if (sp < 8 || vel.z < 0) return;
      this.launchT = this.gameT;
      this.launchY = y;
      this.ctx.events.emit('zenith.launch', { speed: sp });
      this.ctx.events.emit('toast', { text: `🚀 off the top of Zenith at ${Math.round(sp * 3.6)} km/h · 1 020 m to the plaza`, ms: 2600 });
      this.ctx.game.slowMo(0.4, 1.5);
    }
  }
  private launchT = -100;
  private launchY = 0;

  uiUpdate(realDt: number): void {
    this.cradle.uiUpdate(realDt);
  }

  /** uMod matrices from the module states (sway shear, rigid pose, gone = zero scale). */
  writeMatrices(): void {
    const M = this.U.uMod.value;
    const S = this.sway;
    for (let k = 0; k < N_MOD; k++) {
      const st = this.modState[k];
      const m = M[k];
      if (st === ST_GONE) {
        m.makeScale(0, 0, 0);
        continue;
      }
      const y0 = modY0(k), y1 = modY1(k);
      if (st === ST_STAND) {
        const f0 = this.swayK(y0), f1 = this.swayK(y1);
        const ax = (S.ux * (f1 - f0)) / (y1 - y0), az = (S.uz * (f1 - f0)) / (y1 - y0);
        const bx = S.ux * f0 - ax * y0, bz = S.uz * f0 - az * y0;
        m.set(1, ax, 0, bx, 0, 1, 0, 0, 0, az, 1, bz, 0, 0, 0, 1);
        continue;
      }
      m.compose(this.modPos[k], this.modQ[k], _one);
      _m.makeTranslation(0, -y0, 0);
      m.multiply(_m);
    }
    this.atriumG.matrix.copy(M[ATRIUM_MOD]);
    this.atriumG.matrixWorldNeedsUpdate = true;
    this.crownG.matrix.copy(M[N_BODY - 1]);
    this.crownG.matrixWorldNeedsUpdate = true;
  }

  // ─────────────────────────────── facade ───────────────────────────────
  /** Break the panel at a tower-local angle / height (+ a shard burst there). */
  breakAt(ang: number, h: number, r = 0, burst = true): void {
    if (breakPanel(this.U, ang, h, r)) {
      this.maskDirty = true;
      this.broken++;
    }
    if (!burst) return;
    const k = modOf(h);
    if (this.modState[k] === ST_GONE) return;
    const rr = this.wallAt(ang, h);
    this.modLocal(k, Math.cos(ang) * rr, h, Math.sin(ang) * rr, _v);
    _w.set(Math.cos(ang) * 4, -1, Math.sin(ang) * 4);
    try {
      this.ctx.glass?.shardBurst(_v, 2.5 + r, 0x9fd8ff, _w);
    } catch {
      /* fx gone */
    }
  }

  wallAt(ang: number, h: number): number {
    const s = sectionOf(h);
    let best = CORE_R;
    for (let k = 0; k < 3; k++) {
      let d = ang - LOBE_A[k];
      d = Math.atan2(Math.sin(d), Math.cos(d));
      if (Math.abs(d) < 0.5) best = Math.max(best, tipR(s) * Math.cos(d));
    }
    return Math.max(best, lobeW(s) / 2);
  }

  /** A rolling wall of dust (D02's dust wall when it runs, else fx puffs). LOCAL point, radius r. */
  dustRing(p: THREE.Vector3, r: number, big: number): void {
    const dw = (this.ctx.cityDamage as unknown as { dust?: DustRing } | undefined)?.dust;
    try {
      if (dw) {
        dw.ring(p.x, p.y + 2, p.z, r, 10 + 14 * big, 14 + 16 * big, 10 + 8 * big, 30 + 30 * big, 9 + 4 * big, 0.85, p.y, 0.5);
        dw.ring(p.x, p.y + 12 * big, p.z, r * 0.6, 6 + 8 * big, 5 + 6 * big, 14 + 10 * big, 40 + 30 * big, 11, 0.7, p.y, 2.2);
      } else this.ctx.fx.dust(p, 3 + 3 * big);
    } catch {
      /* fx gone */
    }
  }

  markMask(): void {
    this.maskDirty = true;
  }

  /** Unbudgeted glass rain while the tower resonates (sway > popAbove). */
  private shed(dt: number): void {
    const A = this.sway.amp;
    if (A < ZEN.sway.popAbove || !this.standing) return;
    this.popT -= dt;
    if (this.popT > 0) return;
    this.popT = ZEN.sway.popEvery * (6 / Math.max(6, A * 2));
    const h = 300 + Math.random() * (H_ROOF - 320);
    const ang = Math.random() * Math.PI * 2;
    this.breakAt(ang, h, Math.random() < 0.3 ? 1 : 0, true);
    this.groanT -= ZEN.sway.popEvery;
    if (this.groanT <= 0 && this.dist < 4000) {
      this.groanT = 7;
      this.sound.groan(this.localOf(0, 600, 0, _v), 5, Math.min(1.5, A / 5));
    }
  }

  // ─────────────────────────────── LED ───────────────────────────────
  private led(dt: number): void {
    const U = this.U;
    const n = GLOBAL_UNIFORMS.uNight.value;
    const L = ZEN.led;
    const want = Math.max(0, Math.min(1, (n - L.night) / 0.2));
    U.uLed.value += (want - U.uLed.value) * Math.min(1, dt * 1.5);
    U.uZTime.value = this.gameT;
    U.uScroll.value = (U.uScroll.value + dt * 18) % 1024;
    const bt = this.gameT % 1.6;
    U.uBeacon.value = bt < 0.12 ? 1 : bt < 0.3 ? 0.3 * (1 - (bt - 0.12) / 0.18) : 0;
    this.silT = Math.max(0, this.silT - dt);
    U.uSilT.value = Math.min(1, this.silT / 1.5);
    U.uLedMode.value = this.damper.alarmT > 0 ? 1 : 0;
    this.tickT -= dt;
    if (this.tickT > 0 || U.uLed.value < 0.01) return;
    this.tickT = L.tick;
    const text = this.tickerText();
    if (text !== this.tickText) {
      this.tickText = text;
      writeTicker(U, text);
    }
  }

  private tickerText(): string {
    const d = this.damper;
    if (d.alarmT > 0) return `⚠ DAMPER CUT · ${d.cut}/8 CABLES · IMPACT ${Math.max(0, Math.ceil(d.alarmT))} s · ⚠ CLEAR THE PLAZA ·`;
    const money = this.damageTotal >= 1e9 ? `$${(this.damageTotal / 1e9).toFixed(1)}B` : this.damageTotal >= 1e6 ? `$${Math.round(this.damageTotal / 1e6)}M` : `$${Math.round(this.damageTotal / 1e3)}K`;
    const sway = this.sway.amp;
    return `CITY DAMAGE ${money} · ${this.lastStunt ? `LAST STUNT: ${this.lastStunt} · ` : ''}SWAY ${sway.toFixed(1)} m · ZENITH 1200 m · `;
  }

  private onStunt(kind: string, rolls: number, air: number): void {
    if (kind === 'zenith') return;
    // the landing after a launch off the top-deck ramp = a `zenith` stunt (height × airtime)
    if (this.launchT >= 0 && this.gameT - this.launchT < 90 && (kind === 'airborne' || kind === 'crashLanding' || kind === 'cleanLanding')) {
      const a = Math.max(air, this.gameT - this.launchT);
      this.launchT = -1;
      this.ctx.events.emit('stunt', { kind: 'zenith', airTime: a, distance: Math.round(this.launchY * a) });
      this.ctx.events.emit('toast', { text: `🏙 ZENITH DROP · ${Math.round(this.launchY)} m × ${a.toFixed(1)} s air`, ms: 3200 });
    }
    const label = kind === 'barrelRoll' ? `${Math.max(1, rolls)}× BARREL` : kind === 'airborne' ? `${air.toFixed(1)} s AIR` : kind.replace(/([A-Z])/g, ' $1').toUpperCase();
    this.lastStunt = label;
    if (this.dist < 2500 && GLOBAL_UNIFORMS.uNight.value > ZEN.led.night) this.drawSilhouette();
  }

  /** 24 × 24 side profile of what you drive, on all three lobes for 8 s. */
  drawSilhouette(): void {
    const obj = this.ctx.vehicle?.active ? this.ctx.vehicle.object : null;
    const pts: number[] = [];
    if (obj) {
      obj.updateMatrixWorld(true);
      _m.copy(obj.matrixWorld).invert();
      obj.traverse((o) => {
        const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
        const pa = g?.getAttribute?.('position');
        if (!pa || pts.length > 6000) return;
        const step = Math.max(1, Math.floor(pa.count / 300));
        for (let i = 0; i < pa.count; i += step) {
          _v.fromBufferAttribute(pa, i).applyMatrix4(o.matrixWorld).applyMatrix4(_m);
          pts.push(_v.z, _v.y);
        }
      });
    }
    if (pts.length < 6) {
      // a generic car profile
      const prof = [-2.2, 0.3, 2.2, 0.3, 2.2, 0.9, 1.2, 1.0, 0.5, 1.5, -1.0, 1.5, -1.8, 1.0, -2.2, 0.9];
      for (let i = 0; i < prof.length; i += 2) for (let t = 0; t <= 1; t += 0.1) pts.push(prof[i] + (prof[(i + 2) % prof.length] - prof[i]) * t, prof[i + 1] + (prof[(i + 3) % prof.length] - prof[i + 1]) * t);
    }
    writeSilhouette(this.U, pts, pts.length / 2);
    this.silT = 8;
  }

  // ─────────────────────────────── forcing / damage ───────────────────────────────
  private onBlast(pos: THREE.Vector3, radius: number, k: number): void {
    if (!this.built) return;
    const r = this.root.position;
    const dx = r.x - pos.x, dz = r.z - pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > ZEN.sway.blastReach) return;
    const dd = Math.max(40, d);
    const dv = Math.min(6, ZEN.sway.blastK * k * (radius / dd) * (radius / dd) * (Math.min(H_ROOF, Math.max(0, pos.y - r.y)) / H_ROOF + 0.3));
    this.kickX += (dx / (d || 1)) * dv;
    this.kickZ += (dz / (d || 1)) * dv;
    // a blast on the facade breaks the panels round it
    const ty = pos.y - r.y;
    if (ty > 0 && ty < H_ROOF && d < this.wallAt(Math.atan2(-dz, -dx), ty) + radius) {
      const ang = Math.atan2(pos.z - r.z, pos.x - r.x);
      this.breakAt(ang, ty, Math.min(6, Math.round(radius / 6)), true);
    }
  }

  private onPlaneExplosion(pos: THREE.Vector3, vel: THREE.Vector3, radius: number): void {
    if (!this.built || !this.standing) return;
    const r = this.root.position;
    const tx = pos.x - r.x, ty = pos.y - r.y, tz = pos.z - r.z;
    if (ty < 0 || ty > H_ROOF) return;
    const d = Math.sqrt(tx * tx + tz * tz);
    if (d > this.wallAt(Math.atan2(tz, tx), ty) + 25) return;
    const k = modOf(ty);
    this.breakAt(Math.atan2(tz, tx), ty, 8, true);
    if (radius >= ZEN.modules.jetR) {
      const vh = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
      const dir = vh > 5 ? Math.atan2(vel.z, vel.x) : Math.atan2(-tz, -tx);
      this.fall.topple(Math.max(2, Math.min(N_BODY - 3, k)), dir, 'jet');
    } else {
      const h = this.handles[k];
      if (h && !h.dead) h.hp -= radius * 120;
    }
  }

  private onModuleDead(k: number, from: THREE.Vector3 | null): void {
    if (this.fall.active || this.modState[k] !== ST_STAND) return;
    let dir = Math.PI; // default: toward downtown (west)
    if (from) {
      const r = this.root.position;
      const dx = r.x - from.x, dz = r.z - from.z;
      if (dx * dx + dz * dz > 1) dir = Math.atan2(dz, dx);
    }
    if (k === NEEDLE) {
      this.fall.dropNeedle(dir);
      return;
    }
    this.fall.topple(Math.max(1, Math.min(N_BODY - 2, k)), dir, 'damage');
  }

  /** Silence the D01 handles of modules that move (so blasts never re-kill them mid-fall). */
  killHandle(k: number): void {
    const h = this.handles[k];
    if (h && !h.dead) h.kill(undefined, { silent: true });
  }

  /** A glass-floor pane at index i broke. */
  breakPane(i: number): void {
    if (i < 0 || i >= 24 || this.paneBroken[i]) return;
    this.paneBroken[i] = 1;
    const c = this.paneCols[i];
    if (c) c.setEnabled(false);
    const pm = this.panes;
    if (pm) {
      pm.getMatrixAt(i, _m);
      _v.setFromMatrixPosition(_m);
      _m.makeScale(0, 0, 0);
      pm.setMatrixAt(i, _m);
      pm.instanceMatrix.needsUpdate = true;
      _v.applyMatrix4(this.U.uMod.value[N_BODY - 1]).add(this.root.position);
      try {
        this.ctx.glass?.shardBurst(_v, 3, 0xcfefff, _w.set(0, -6, 0));
      } catch {
        /* fx gone */
      }
    }
  }

  /** Glass-floor panes under / near a LOCAL point break (a car parked on them, a jump landing, a blast). */
  checkPanes(p: THREE.Vector3, speed: number): void {
    if (this.modState[N_BODY - 1] !== ST_STAND) return;
    const r = this.root.position;
    const x = p.x - r.x, y = p.y - r.y, z = p.z - r.z;
    if (y < H_ROOF - 1 || y > H_ROOF + 4 || x > GLASS.x0 || x < GLASS.x1 || Math.abs(z) > GLASS.halfZ) return;
    const a = Math.floor((GLASS.x0 - x) / GLASS.pane), b = Math.floor((z + GLASS.halfZ) / GLASS.pane);
    const i = a * 4 + b;
    if (i < 0 || i >= 24 || this.paneBroken[i]) return;
    // cracks under a heavy car: break after a moment or at once on a landing
    this.paneLoad[i] += speed > 6 ? 10 : 0.016;
    if (this.paneLoad[i] > 1.2) {
      this.breakPane(i);
      this.ctx.events.emit('toast', { text: '🧊 the glass floor gives way: 1 km of nothing under you', ms: 2200 });
    }
  }
  private paneLoad = new Float32Array(24);

  // ─────────────────────────────── reset ───────────────────────────────
  reset(): void {
    this.fall.reset();
    this.damper.reset();
    this.lift.reset();
    this.sway.reset();
    this.modState.fill(ST_STAND);
    for (let k = 0; k < N_MOD; k++) {
      this.modPos[k].set(0, modY0(k), 0);
      this.modQ[k].identity();
      this.setBodyOn(k, true);
      const h = this.handles[k];
      if (h) {
        h.restore();
        this.localOf(0, (modY0(k) + modY1(k)) / 2, 0, _v);
        h.setPose(_v, 0);
      }
    }
    clearMask(this.U);
    this.broken = 0;
    this.paneBroken.fill(0);
    this.paneLoad.fill(0);
    for (const c of this.paneCols) c?.setEnabled(true);
    const pm = this.panes;
    if (pm) {
      let i = 0;
      for (let a = 0; a < 6; a++)
        for (let b = 0; b < 4; b++) {
          _m.makeTranslation(GLASS.x0 - GLASS.pane / 2 - a * GLASS.pane, H_ROOF - 0.06, -GLASS.halfZ + GLASS.pane / 2 + b * GLASS.pane);
          pm.setMatrixAt(i++, _m);
        }
      pm.instanceMatrix.needsUpdate = true;
    }
    if (this.atriumGlass) this.atriumGlass.visible = true;
    this.stormT = 0;
    this.writeMatrices();
    this.syncBodies(true);
    this.addLod();
  }

  /** The tower is breaking: the near mesh stays on screen whatever the distance (the far silhouette would lie). */
  onBroken(): void {
    this.dropLod();
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.ctx.tasks.cancel(NAME);
    this.dropLod();
    this.damper.dispose();
    this.fall.dispose();
    this.lift.dispose();
    this.cradle.dispose();
    for (const h of this.handles) h?.unregister();
    for (const b of this.bodies) if (b) this.ctx.physics.removeBody(b);
    this.root.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.farGeo?.dispose();
    for (const m of this.mats) m.dispose();
    disposeUniforms(this.U);
  }
}
