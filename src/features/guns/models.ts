import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CarVisual, GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import type { WeaponHost, WeaponMount } from '../weapons/types';
import type { HoodBounce } from './Casings';
import { GCFG } from './config';
import { JUNK_HOOK } from '../../vehicle/junkHook';

/**
 * X03 gun models (original designs): the HOOD PAIR (two compact machine guns on yokes that pop out of any car's hood,
 * track the crosshair, kick back in alternation) and the HELD guns on foot (a six-barrel minigun whose barrel cluster
 * spins, a light machine gun). Merged vertex-coloured geometry; the barrels are a separate mesh with a heat glow
 * (emissive ramp, no lights). Draw calls: hood 2 (instanced body ×2 + barrels ×2), held 2.
 */

const GUNMETAL = 0x3b3f47, STEEL = 0x767d88, DARK = 0x24272c, BRASS = 0xc9a24a, CORAL = 0xff7a6b, OLIVE = 0x5d6344;

function paint(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  const c = new THREE.Color(hex);
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return g;
}

type Parts = THREE.BufferGeometry[];
const box = (L: Parts, w: number, h: number, d: number, x: number, y: number, z: number, col: number) => {
  L.push(paint(new THREE.BoxGeometry(w, h, d).translate(x, y, z), col));
};
/** A cylinder along +Z centred at (x, y, z). */
const cylZ = (L: Parts, r: number, len: number, x: number, y: number, z: number, col: number, segs = 10) => {
  L.push(paint(new THREE.CylinderGeometry(r, r, len, segs, 1).rotateX(Math.PI / 2).translate(x, y, z), col));
};
const cylY = (L: Parts, r: number, len: number, x: number, y: number, z: number, col: number, segs = 10) => {
  L.push(paint(new THREE.CylinderGeometry(r, r, len, segs, 1).translate(x, y, z), col));
};
function merge(L: Parts): THREE.BufferGeometry {
  const g = mergeGeometries(L, false) ?? new THREE.BufferGeometry();
  for (const p of L) p.dispose();
  g.computeBoundingSphere();
  return g;
}

/** Hood gun body (origin = the yoke pivot; barrel axis y 0.05, +Z forward). */
function hoodBodyGeo(): THREE.BufferGeometry {
  const L: Parts = [];
  cylY(L, 0.042, 0.13, 0, -0.085, 0, DARK);
  box(L, 0.15, 0.05, 0.14, 0, -0.02, 0.03, GUNMETAL);
  box(L, 0.11, 0.115, 0.44, 0, 0.05, -0.02, GUNMETAL);
  box(L, 0.095, 0.03, 0.34, 0, 0.122, 0, STEEL);
  box(L, 0.116, 0.12, 0.045, 0, 0.05, -0.14, CORAL);
  cylZ(L, 0.016, 0.09, 0.032, 0.05, -0.28, DARK, 6);
  cylZ(L, 0.016, 0.09, -0.032, 0.05, -0.28, DARK, 6);
  box(L, 0.15, 0.1, 0.17, 0, -0.035, -0.2, OLIVE);
  box(L, 0.05, 0.03, 0.08, 0, 0.012, -0.11, BRASS);
  box(L, 0.012, 0.05, 0.012, 0, 0.16, 0.15, DARK);
  return merge(L);
}
/** Its barrel: a finned jacket, the barrel, a muzzle brake (tip z 0.88). */
function hoodBarrelGeo(): THREE.BufferGeometry {
  const L: Parts = [];
  cylZ(L, 0.033, 0.42, 0, 0.05, 0.41, STEEL);
  for (let k = 0; k < 5; k++) cylZ(L, 0.041, 0.012, 0, 0.05, 0.25 + k * 0.075, GUNMETAL);
  cylZ(L, 0.017, 0.2, 0, 0.05, 0.72, DARK, 8);
  cylZ(L, 0.027, 0.07, 0, 0.05, 0.84, GUNMETAL, 8);
  return merge(L);
}
const HOOD_TIP = new THREE.Vector3(0, 0.05, 0.88);

/** Minigun body (origin at the grips; +Z forward; its right side is −X like the walker's view proxy). */
function minigunBodyGeo(): THREE.BufferGeometry {
  const L: Parts = [];
  cylZ(L, 0.055, 0.2, 0, 0, -0.06, DARK, 12);
  box(L, 0.13, 0.13, 0.22, 0, 0, 0.12, GUNMETAL);
  box(L, 0.136, 0.136, 0.035, 0, 0, 0.02, CORAL);
  box(L, 0.022, 0.022, 0.22, 0, 0.115, 0.1, STEEL);
  box(L, 0.02, 0.05, 0.02, 0, 0.085, 0.01, STEEL);
  box(L, 0.02, 0.05, 0.02, 0, 0.085, 0.19, STEEL);
  box(L, 0.02, 0.11, 0.02, 0.055, -0.02, -0.19, DARK);
  box(L, 0.02, 0.11, 0.02, -0.055, -0.02, -0.19, DARK);
  box(L, 0.13, 0.02, 0.02, 0, 0.035, -0.2, DARK);
  box(L, 0.045, 0.05, 0.26, -0.09, -0.05, 0.03, BRASS);
  cylZ(L, 0.06, 0.03, 0, 0, 0.245, STEEL, 12);
  return merge(L);
}
/** The spinning cluster: six barrels around a rod, two clamps, a muzzle ring (tip z 0.88). */
function minigunBarrelGeo(): THREE.BufferGeometry {
  const L: Parts = [];
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    cylZ(L, 0.012, 0.62, Math.cos(a) * 0.036, Math.sin(a) * 0.036, 0.56, STEEL, 6);
  }
  cylZ(L, 0.012, 0.62, 0, 0, 0.56, DARK, 6);
  cylZ(L, 0.056, 0.022, 0, 0, 0.5, GUNMETAL, 12);
  cylZ(L, 0.056, 0.022, 0, 0, 0.8, GUNMETAL, 12);
  cylZ(L, 0.052, 0.02, 0, 0, 0.87, DARK, 12);
  return merge(L);
}
const MINI_TIP = new THREE.Vector3(0, 0, 0.9);

/** Light machine gun (mg on foot): receiver, stock, grip, box magazine. */
function rifleBodyGeo(): THREE.BufferGeometry {
  const L: Parts = [];
  box(L, 0.065, 0.1, 0.38, 0, 0, 0.06, GUNMETAL);
  box(L, 0.05, 0.1, 0.24, 0, -0.03, -0.24, DARK);
  box(L, 0.035, 0.11, 0.045, 0, -0.09, -0.05, DARK);
  box(L, 0.05, 0.13, 0.07, 0, -0.11, 0.12, OLIVE);
  box(L, 0.07, 0.105, 0.03, 0, 0, 0.2, CORAL);
  box(L, 0.035, 0.02, 0.28, 0, 0.06, 0.06, STEEL);
  return merge(L);
}
function rifleBarrelGeo(): THREE.BufferGeometry {
  const L: Parts = [];
  cylZ(L, 0.024, 0.3, 0, 0, 0.4, STEEL);
  for (let k = 0; k < 3; k++) cylZ(L, 0.03, 0.01, 0, 0, 0.3 + k * 0.08, GUNMETAL);
  cylZ(L, 0.011, 0.2, 0, 0, 0.64, DARK, 8);
  cylZ(L, 0.018, 0.05, 0, 0, 0.76, GUNMETAL, 8);
  return merge(L);
}
const RIFLE_TIP = new THREE.Vector3(0, 0, 0.79);

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _box = new THREE.Box3();
const _inv = new THREE.Matrix4();
const DOWN = new THREE.Vector3(0, -1, 0);
const easeBack = (t: number) => {
  const c = 1.9;
  const u = t - 1;
  return 1 + (c + 1) * u * u * u + c * u * u;
};

export type HeldVariant = 'minigun' | 'rifle';

export class GunModels {
  readonly hoodBody: THREE.InstancedMesh;
  readonly hoodBarrel: THREE.InstancedMesh;
  readonly heldBody: THREE.Mesh;
  readonly heldBarrel: THREE.Mesh;
  readonly hoodBodyMat: THREE.MeshStandardMaterial;
  readonly hoodBarrelMat: THREE.MeshStandardMaterial;
  readonly heldBodyMat: THREE.MeshStandardMaterial;
  readonly heldBarrelMat: THREE.MeshStandardMaterial;
  private geo: Record<HeldVariant, [THREE.BufferGeometry, THREE.BufferGeometry]>;
  // hood pair
  private visual: CarVisual | null = null;
  private root: THREE.Object3D | null = null;
  deploy = 0;
  private foldT = 0;
  private scale = 1;
  private readonly pivots = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly yaw = [0, 0];
  private readonly pitch = [0, 0];
  private readonly recoil = [0, 0];
  private clacked = false;
  /** The hood box the brass bounces off (null when no hood guns are out). */
  readonly bounce: HoodBounce = { obj: new THREE.Object3D(), y: 0, halfX: 0.6, z0: 0, z1: 1 };
  bounceOn = false;
  // held
  private variant: HeldVariant | null = null;
  private spinA = 0;
  private heldRecoil = 0;
  heldOn = false;
  private ray = new THREE.Raycaster();
  private meshes: THREE.Object3D[] = [];
  /** Called once when the hood guns lock up (sound). */
  onClack: (() => void) | null = null;

  constructor(private ctx: GameContext) {
    const mk = () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.6 });
    this.hoodBodyMat = mk();
    this.hoodBarrelMat = mk();
    this.heldBodyMat = mk();
    this.heldBarrelMat = mk();
    this.hoodBodyMat.name = 'guns-hood';
    this.hoodBarrelMat.name = 'guns-hood-barrel';
    this.heldBodyMat.name = 'guns-held';
    this.heldBarrelMat.name = 'guns-held-barrel';
    this.geo = { minigun: [minigunBodyGeo(), minigunBarrelGeo()], rifle: [rifleBodyGeo(), rifleBarrelGeo()] };
    this.hoodBody = new THREE.InstancedMesh(hoodBodyGeo(), this.hoodBodyMat, 2);
    this.hoodBarrel = new THREE.InstancedMesh(hoodBarrelGeo(), this.hoodBarrelMat, 2);
    this.heldBody = new THREE.Mesh(this.geo.minigun[0], this.heldBodyMat);
    this.heldBarrel = new THREE.Mesh(this.geo.minigun[1], this.heldBarrelMat);
    for (const m of [this.hoodBody, this.hoodBarrel, this.heldBody, this.heldBarrel]) {
      m.frustumCulled = false;
      m.castShadow = false;
      m.receiveShadow = false;
      m.visible = false;
      m.userData.perfOwner = 'guns';
    }
    this.hoodBody.name = 'guns-hood-body';
    this.hoodBarrel.name = 'guns-hood-barrels';
    this.heldBody.name = 'guns-held-body';
    this.heldBarrel.name = 'guns-held-barrels';
    this.hoodBody.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.hoodBarrel.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (const m of [this.heldBody, this.heldBarrel]) {
      m.matrixAutoUpdate = false;
      m.userData.noOriginShift = true; // written from the walker's view proxy every frame
      ctx.engine.scene.add(m);
    }
  }

  /** Materials + geometries for the warm-up (instanced hood pair, plain held meshes). */
  warmItems(): { material: THREE.Material; instanced?: true; geometry: THREE.BufferGeometry }[] {
    return [
      { material: this.hoodBodyMat, instanced: true, geometry: this.hoodBody.geometry },
      { material: this.hoodBarrelMat, instanced: true, geometry: this.hoodBarrel.geometry },
      { material: this.heldBodyMat, geometry: this.heldBody.geometry },
      { material: this.heldBarrelMat, geometry: this.heldBarrel.geometry },
    ];
  }

  // ───────────────────────────── hood pair ─────────────────────────────
  /** Put the pair on the driven vehicle (re-measured when it changes); null = off. */
  attachCar(root: THREE.Object3D | null, visual: CarVisual | null): void {
    if (!root || !visual) {
      if (this.hoodBody.parent) {
        this.hoodBody.removeFromParent();
        this.hoodBarrel.removeFromParent();
      }
      this.visual = null;
      this.root = null;
      this.bounceOn = false;
      return;
    }
    if (this.visual === visual && this.hoodBody.parent === root) return;
    this.hoodBody.removeFromParent();
    this.hoodBarrel.removeFromParent();
    this.visual = visual;
    this.root = root;
    this.measureHood(root, visual);
    root.add(this.hoodBody);
    root.add(this.hoodBarrel);
    this.bounce.obj = root;
  }

  /**
   * Where the guns stand (root-local): the hood part's own box when the visual names one, else rays straight down
   * through the visible body meshes over the front third, else two thirds of the collider height.
   */
  private measureHood(root: THREE.Object3D, visual: CarVisual): void {
    const d = visual.dims;
    const hx = d.halfExtents.x, hz = d.halfExtents.z;
    const front = d.colliderOffset.z + hz;
    const top = d.colliderOffset.y + d.halfExtents.y;
    this.scale = THREE.MathUtils.clamp((hx * 2) / 1.8, 0.8, 2.2);
    let y = NaN, z0 = front - hz * 0.75, z1 = front - hz * 0.08, halfX = hx * 0.8;
    try {
      root.updateWorldMatrix(true, true);
      _inv.copy(root.matrixWorld).invert();
      const hood = visual.parts?.hood;
      if (hood) {
        let any = false;
        const b = _box.makeEmpty();
        hood.traverse((o) => {
          const g = (o as THREE.Mesh).geometry;
          if (!(o as THREE.Mesh).isMesh || !g) return;
          if (!g.boundingBox) g.computeBoundingBox();
          if (!g.boundingBox) return;
          _m.multiplyMatrices(_inv, o.matrixWorld);
          const bb = g.boundingBox;
          for (let k = 0; k < 8; k++) {
            _v.set(k & 1 ? bb.max.x : bb.min.x, k & 2 ? bb.max.y : bb.min.y, k & 4 ? bb.max.z : bb.min.z).applyMatrix4(_m);
            b.expandByPoint(_v);
          }
          any = true;
        });
        if (any && b.max.z > b.min.z + 0.3) {
          y = b.max.y;
          z0 = b.min.z;
          z1 = b.max.z;
          halfX = Math.max(0.3, Math.min(hx, Math.max(Math.abs(b.min.x), Math.abs(b.max.x))));
        }
      }
      if (!Number.isFinite(y)) {
        // rays down through the visible body over the hood area
        this.meshes.length = 0;
        root.traverseVisible((o) => {
          if ((o as THREE.Mesh).isMesh && o !== this.hoodBody && o !== this.hoodBarrel) this.meshes.push(o);
        });
        _q.copy(root.getWorldQuaternion(_q));
        _d.copy(DOWN).applyQuaternion(_q);
        let best = -Infinity;
        const zs = front - hz * 0.45;
        for (const dx of [-0.4, 0, 0.4]) {
          _o.set(dx * hx, top + 3, zs);
          root.localToWorld(_o);
          this.ray.set(_o, _d);
          this.ray.far = 8;
          const hits = this.ray.intersectObjects(this.meshes, false);
          if (hits.length) {
            _v.copy(hits[0].point);
            root.worldToLocal(_v);
            if (_v.y > best && _v.y < top + 1) best = _v.y;
          }
        }
        this.meshes.length = 0;
        if (Number.isFinite(best)) y = best;
      }
    } catch {
      y = NaN;
    }
    if (!Number.isFinite(y)) y = d.colliderOffset.y + d.halfExtents.y * 0.62;
    const s = this.scale;
    const zp = z0 + (z1 - z0) * 0.42;
    const xp = Math.min(halfX * 0.62, 0.62 * s);
    this.pivots[0].set(xp, y + 0.1 * s, zp);
    this.pivots[1].set(-xp, y + 0.1 * s, zp);
    this.bounce.y = y;
    this.bounce.halfX = halfX;
    this.bounce.z0 = z0 - 0.4;
    this.bounce.z1 = z1 + 0.2;
  }

  /** A shot left mount m: its barrel kicks back. */
  shot(host: WeaponHost, m: WeaponMount): void {
    if (host.kind === 'foot' && host.team === 'player') this.heldRecoil = 1;
    else if (!this.root || host.object !== this.root) return; // AI / turret hosts: not our barrels
    else if (m.name === 'gunL') this.recoil[0] = 1;
    else if (m.name === 'gunR') this.recoil[1] = 1;
  }

  /** The pair stands on this object (brass from its guns bounces off the hood). */
  isOn(obj: THREE.Object3D): boolean {
    return this.bounceOn && obj === this.root;
  }

  hasModel(host: WeaponHost): boolean {
    return host.kind === 'foot' ? this.heldOn : (host.kind === 'car' || host.kind === 'truck') && this.deploy > 0.05;
  }

  /** Per frame: deploy / fold, aim tracking, recoil, heat glow; the held gun on foot; mounts follow the muzzles. */
  update(realDt: number, w: Weapons): void {
    const { ctx } = this;
    const host = w.host;
    const cur = w.current;
    const slot = w.slot;
    const v = ctx.vehicle;
    // ── hood pair on the driven vehicle ──
    if (v.active && v.object && v.visual && !JUNK_HOOK.ownsGuns) this.attachCar(v.object, v.visual); // T6 hook (T6-N15-b): a Junkworks build fires from its own gun parts
    else this.attachCar(null, null);
    const carHost = !!host && (host.kind === 'car' || host.kind === 'truck') && host.object === v.object;
    // they pop out when you fire (or aim with ALT) a car gun and fold away a while after the last shot
    const gunSel = carHost && !!cur && cur.category === 'gun' && !!cur.gun && cur.gun.model !== 'none' && w.armed;
    const H = GCFG.hood;
    const gunOut = gunSel && (w.clock - w.lastShot < H.idleS || w.altHeld());
    if (gunOut) this.foldT = H.foldDelayS;
    else this.foldT = Math.max(0, this.foldT - realDt);
    const up = this.foldT > 0 && !!this.root && !v.state.exploded;
    const target = up ? 1 : 0;
    if (this.deploy !== target) {
      const st = realDt / Math.max(0.05, H.deployS);
      this.deploy = up ? Math.min(1, this.deploy + st) : Math.max(0, this.deploy - st * 1.4);
      if (this.deploy >= 1 && !this.clacked) {
        this.clacked = true;
        this.onClack?.();
      }
      if (this.deploy < 0.5) this.clacked = false;
    }
    const heat = slot?.def.heatMax ? slot.heat / slot.def.heatMax : 0;
    const glow = THREE.MathUtils.clamp((heat - 0.4) / 0.6, 0, 1);
    const hoodVis = this.deploy > 0.001 && !!this.root;
    this.hoodBody.visible = hoodVis;
    this.hoodBarrel.visible = hoodVis;
    this.bounceOn = hoodVis && this.deploy > 0.9;
    if (hoodVis) {
      const root = this.root!;
      root.updateWorldMatrix(true, false);
      _inv.copy(root.matrixWorld).invert();
      _v.copy(w.aimPoint).applyMatrix4(_inv);
      const s = this.scale;
      const e = easeBack(this.deploy);
      const grow = 0.35 + 0.65 * Math.min(1, this.deploy * 1.6);
      const yawL = THREE.MathUtils.degToRad(H.yawDeg), pu = THREE.MathUtils.degToRad(H.pitchUpDeg), pd = THREE.MathUtils.degToRad(H.pitchDownDeg);
      const k = Math.min(1, H.track * realDt);
      for (let u = 0; u < 2; u++) {
        const pv = this.pivots[u];
        const dx = _v.x - pv.x, dy = _v.y - pv.y, dz = _v.z - pv.z;
        // folded / looking backward: straight ahead
        const fwd = dz > 0.5 && gunOut;
        const yt = fwd ? THREE.MathUtils.clamp(Math.atan2(dx, dz), -yawL, yawL) : 0;
        const pt = fwd ? THREE.MathUtils.clamp(Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)), -pd, pu) : 0;
        this.yaw[u] += (yt - this.yaw[u]) * k;
        this.pitch[u] += (pt - this.pitch[u]) * k;
        this.recoil[u] = Math.max(0, this.recoil[u] - realDt * 14);
        _p.set(pv.x, pv.y - (1 - e) * 0.34 * s, pv.z);
        _e.set(-this.pitch[u], this.yaw[u], 0, 'YXZ');
        _q.setFromEuler(_e);
        _s.setScalar(s * grow);
        _m.compose(_p, _q, _s);
        this.hoodBody.setMatrixAt(u, _m);
        _m2.makeTranslation(0, 0, -0.045 * this.recoil[u]);
        _m2.premultiply(_m);
        this.hoodBarrel.setMatrixAt(u, _m2);
        // X01's car host mounts gunL / gunR follow the muzzles (root-local)
        if (carHost) {
          const m = host!.mounts;
          const name = u === 0 ? 'gunL' : 'gunR';
          for (let j = 0; j < m.length; j++) if (m[j].name === name) {
            m[j].local.copy(HOOD_TIP).applyMatrix4(_m2);
            break;
          }
        }
      }
      this.hoodBody.instanceMatrix.needsUpdate = true;
      this.hoodBarrel.instanceMatrix.needsUpdate = true;
      setGlow(this.hoodBarrelMat, carHost ? glow : 0);
    }
    // ── held gun on foot ──
    const footHost = !!host && host.kind === 'foot' && w.armed;
    const model = footHost && cur?.category === 'gun' ? cur.gun?.model : undefined;
    const variant: HeldVariant | null = model === 'minigun' ? 'minigun' : model === 'rifle' ? 'rifle' : null;
    this.heldOn = !!variant;
    this.heldBody.visible = this.heldOn;
    this.heldBarrel.visible = this.heldOn;
    if (!variant || !host) return;
    if (variant !== this.variant) {
      this.variant = variant;
      this.heldBody.geometry = this.geo[variant][0];
      this.heldBarrel.geometry = this.geo[variant][1];
    }
    const fp = !!ctx.walker.firstPerson;
    const spin = slot?.spin ?? 0;
    this.spinA = (this.spinA + spin * 38 * realDt) % (Math.PI * 2);
    this.heldRecoil = Math.max(0, this.heldRecoil - realDt * 16);
    const firing = w.moveK < 1 || this.heldRecoil > 0.01;
    const shake = firing ? 0.0025 : 0;
    const sc = fp ? 0.8 : 1;
    _p.set(fp ? -0.24 : -0.3, fp ? -0.26 : -0.3, fp ? 0.3 : 0.12);
    _p.x += (Math.random() - 0.5) * shake;
    _p.y += (Math.random() - 0.5) * shake;
    _p.z -= (variant === 'rifle' ? 0.05 : 0.02) * this.heldRecoil;
    _q.identity();
    _s.setScalar(sc);
    _m.compose(_p, _q, _s);
    _m2.multiplyMatrices(host.object.matrixWorld, _m);
    this.heldBody.matrix.copy(_m2);
    this.heldBody.matrixWorld.copy(_m2);
    if (variant === 'minigun') _m.makeRotationZ(this.spinA);
    else _m.identity();
    _m.premultiply(_m2);
    this.heldBarrel.matrix.copy(_m);
    this.heldBarrel.matrixWorld.copy(_m);
    setGlow(this.heldBarrelMat, glow);
    // the foot host's gun mount = the muzzle (proxy-local)
    const tip = variant === 'minigun' ? MINI_TIP : RIFLE_TIP;
    const ms = host.mounts;
    for (let j = 0; j < ms.length; j++) if (ms[j].name === 'gun') {
      ms[j].local.set(_p.x + tip.x * sc, _p.y + tip.y * sc, _p.z + tip.z * sc);
      break;
    }
  }

  /** Hood guns folded at once (reset, explosion). */
  hide(): void {
    this.deploy = 0;
    this.foldT = 0;
    this.clacked = false;
    this.hoodBody.visible = false;
    this.hoodBarrel.visible = false;
    this.bounceOn = false;
  }

  dispose(): void {
    for (const m of [this.hoodBody, this.hoodBarrel, this.heldBody, this.heldBarrel]) m.removeFromParent();
    this.hoodBody.geometry.dispose();
    this.hoodBarrel.geometry.dispose();
    for (const k of ['minigun', 'rifle'] as const) for (const g of this.geo[k]) g.dispose();
    for (const m of [this.hoodBodyMat, this.hoodBarrelMat, this.heldBodyMat, this.heldBarrelMat]) m.dispose();
    this.hoodBody.dispose();
    this.hoodBarrel.dispose();
  }
}

/** Barrel heat glow: dark → cherry → orange (emissive only: no lights, no recompiles). */
function setGlow(mat: THREE.MeshStandardMaterial, g: number): void {
  if (g <= 0.001) {
    if (mat.emissiveIntensity !== 0) mat.emissiveIntensity = 0;
    return;
  }
  mat.emissive.setRGB(1, 0.22 + 0.3 * g, 0.04 + 0.08 * g);
  mat.emissiveIntensity = g * g * 2.6;
}
