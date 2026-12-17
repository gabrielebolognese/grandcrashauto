import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { coneGround, type VolcanoSite } from '../../terrain/gen/volcano';

/**
 * B09 · the summit can go. When a big volcano is blown apart, its top (the ring between the crater and 3 × the crater
 * radius, up to 700 m thick: exactly what the W06 caldera removes) breaks into 8 wedge SECTORS split along the gully
 * lines: km-scale slabs of rock thrown up and out by the blast (the ones facing the blast hardest), that land, slide and
 * tumble down the flanks for ~30 s, crushing everything in their path (D01 'crush'), raising dust, shaking the camera,
 * their torn undersides glowing hot (cooling over 90 s), then come to rest as FIXED pieces (convex hull colliders) until
 * a world restore.
 * One mesh per blow-out: the 8 wedges in one geometry (aSec = sector index) moved by 8 matrices in the vertex shader
 * (ONE draw call). State ABSOLUTE; matrices rewritten every frame from absolute − origin (mesh noOriginShift).
 */

const NA = 8;
const NR = 10;
const SEC = 8;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _qp = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

interface Slab {
  k: number;
  /** ABSOLUTE pivot at the start */
  px: number;
  py: number;
  pz: number;
  /** outward unit (XZ) */
  ux: number;
  uz: number;
  s: number;
  vs: number;
  air: number;
  vy: number;
  airborne: boolean;
  phi: number;
  omega: number;
  psi0: number;
  /** pivot height above the ground under it */
  hb: number;
  gy: number;
  gTarget: number;
  gT: number;
  /** flank slope ahead (rad, + = falling away) */
  slope: number;
  dustT: number;
  crushT: number;
  done: boolean;
  /** hull points relative to the pivot */
  hull: Float32Array;
  body: RAPIER.RigidBody | null;
  /** current ABSOLUTE position + rotation */
  x: number;
  y: number;
  z: number;
  rot: THREE.Quaternion;
}

interface Run {
  id: string;
  site: VolcanoSite;
  t: number;
  slabs: Slab[];
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  mat: THREE.MeshStandardMaterial;
  uSec: { value: THREE.Matrix4[] };
  uHeat: { value: number };
}

function slabMaterial(uSec: { value: THREE.Matrix4[] }, uHeat: { value: number }): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.96, metalness: 0, side: THREE.DoubleSide });
  mat.name = 'volcanoes.slab';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSec = uSec;
    shader.uniforms.uHeat = uHeat;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aSec;\nattribute float aHot;\nuniform mat4 uSec[8];\nvarying float vHot;')
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nmat4 secM = uSec[int(aSec + 0.5)];\nobjectNormal = mat3(secM) * objectNormal;\nvHot = aHot;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (secM * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uHeat;\nuniform float uNight;\nvarying float vHot;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.3, 0.06) * vHot * uHeat * (0.8 + 1.4 * uNight);');
  };
  mat.customProgramCacheKey = () => 'b09-slab-v1';
  return mat;
}

function sstep(a: number, b: number, v: number): number {
  let t = (v - a) / (b - a);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

export class SummitSlabs {
  readonly runs: Run[] = [];
  /** the warm-up material is kept (never disposed: its program stays compiled for the runs) */
  private warmMat: THREE.MeshStandardMaterial | null = null;

  constructor(private readonly ctx: GameContext) {}

  /** Compile the slab program behind the loading bar (its attributes are part of the key). */
  warm(): void {
    const uSec = { value: Array.from({ length: SEC }, () => new THREE.Matrix4()) };
    const mat = slabMaterial(uSec, { value: 0 });
    this.warmMat = mat;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
    geo.setAttribute('aSec', new THREE.BufferAttribute(new Float32Array(3), 1));
    geo.setAttribute('aHot', new THREE.BufferAttribute(new Float32Array(3), 1));
    warmMaterials(this.ctx, [{ material: mat, geometry: geo }]);
  }

  /** Break the summit of a site into 8 sliding sectors. dir = the blast direction (unit XZ, ABSOLUTE frame). */
  start(id: string, site: VolcanoSite, dirX: number, dirZ: number): void {
    if (this.runs.some((r) => r.id === id)) return;
    const ctx = this.ctx;
    const seed = CONFIG.game.seed;
    const cr = site.craterR;
    const r0 = cr * 0.95;
    const r1 = cr * 3;
    const pos: number[] = [];
    const col: number[] = [];
    const sec: number[] = [];
    const hot: number[] = [];
    const slabs: Slab[] = [];
    const off = ctx.origin.offset;
    const dl = Math.sqrt(dirX * dirX + dirZ * dirZ) || 1;
    const bx = dirX / dl;
    const bz = dirZ / dl;
    const topY = new Float64Array((NA + 1) * (NR + 1));
    const botY = new Float64Array((NA + 1) * (NR + 1));
    const gx = new Float64Array((NA + 1) * (NR + 1));
    const gz = new Float64Array((NA + 1) * (NR + 1));
    for (let k = 0; k < SEC; k++) {
      const gap = 0.006;
      const a0 = site.phi + (k / SEC) * Math.PI * 2 + gap;
      const a1 = site.phi + ((k + 1) / SEC) * Math.PI * 2 - gap;
      // grid: top = the original surface, bottom = what the caldera cuts away
      let cx = 0;
      let cy = 0;
      let cz = 0;
      const N = (NA + 1) * (NR + 1);
      for (let i = 0; i <= NR; i++) {
        const r = r0 + (r1 - r0) * Math.pow(i / NR, 1.15);
        const u = r / r1;
        const w = u < 0.7 ? 1 : 1 - sstep(0.7, 1, u);
        for (let j = 0; j <= NA; j++) {
          const a = a0 + ((a1 - a0) * j) / NA;
          const x = site.ax + Math.cos(a) * r;
          const z = site.az + Math.sin(a) * r;
          const g = i * (NA + 1) + j;
          const top = coneGround(site, x, z, seed);
          gx[g] = x;
          gz[g] = z;
          topY[g] = i === 0 ? Math.max(top, site.craterFloorY + 30) : top;
          botY[g] = topY[g] - Math.max(30, 700 * w);
          cx += x * 2;
          cy += topY[g] + botY[g];
          cz += z * 2;
        }
      }
      cx /= N * 2;
      cy /= N * 2;
      cz /= N * 2;
      const vOf = (g: number, bottom: boolean, out: number[]): void => {
        out.push(gx[g] - cx, (bottom ? botY[g] : topY[g]) - cy, gz[g] - cz);
      };
      const tmp: number[] = [];
      const tri = (a: number, ab: boolean, b: number, bb: boolean, c: number, cb: boolean, isHot: number, shade: number): void => {
        tmp.length = 0;
        vOf(a, ab, tmp);
        vOf(b, bb, tmp);
        vOf(c, cb, tmp);
        for (let q = 0; q < 9; q++) pos.push(tmp[q]);
        for (let q = 0; q < 3; q++) {
          if (isHot) col.push(0.11 * shade, 0.07 * shade, 0.06 * shade);
          else col.push(0.36 * shade, 0.335 * shade, 0.325 * shade);
          sec.push(k);
          hot.push(isHot);
        }
      };
      for (let i = 0; i < NR; i++) {
        for (let j = 0; j < NA; j++) {
          const g00 = i * (NA + 1) + j;
          const g01 = g00 + 1;
          const g10 = g00 + NA + 1;
          const g11 = g10 + 1;
          const sh = 0.85 + 0.3 * (((i * 7 + j * 13 + k * 5) % 9) / 9);
          // the top (ash / tephra), darker down the old gully lines at the wedge edges
          const edge = j === 0 || j === NA - 1 ? 0.75 : 1;
          tri(g00, false, g10, false, g11, false, 0, sh * edge);
          tri(g00, false, g11, false, g01, false, 0, sh * edge);
          // the torn underside: glowing hot
          tri(g00, true, g11, true, g10, true, 1, sh);
          tri(g00, true, g01, true, g11, true, 1, sh);
        }
      }
      // the side walls (cracks along the gullies) and the inner crater face: hot rock
      for (let i = 0; i < NR; i++) {
        for (const j of [0, NA]) {
          const a = i * (NA + 1) + j;
          const b = a + NA + 1;
          tri(a, false, a, true, b, true, 1, 0.9);
          tri(a, false, b, true, b, false, 1, 0.9);
        }
      }
      for (let j = 0; j < NA; j++) {
        const a = j;
        const b = j + 1;
        tri(a, false, b, true, a, true, 1, 0.8);
        tri(a, false, b, false, b, true, 1, 0.8);
        const o = NR * (NA + 1) + j;
        const p = o + 1;
        tri(o, false, o, true, p, true, 0, 0.6);
        tri(o, false, p, true, p, false, 0, 0.6);
      }
      // hull points (relative to the pivot)
      const hull = new Float32Array(N * 2 * 3);
      for (let g = 0; g < N; g++) {
        hull[g * 6] = gx[g] - cx;
        hull[g * 6 + 1] = topY[g] - cy;
        hull[g * 6 + 2] = gz[g] - cz;
        hull[g * 6 + 3] = gx[g] - cx;
        hull[g * 6 + 4] = botY[g] - cy;
        hull[g * 6 + 5] = gz[g] - cz;
      }
      const am = (a0 + a1) / 2;
      const ux = Math.cos(am);
      const uz = Math.sin(am);
      const face = Math.max(0, ux * bx + uz * bz);
      const g0 = ctx.world.groundHeightAt(cx - off.x, cz - off.z);
      const gy = Number.isFinite(g0) ? g0 : cy - 350;
      slabs.push({
        k,
        px: cx,
        py: cy,
        pz: cz,
        ux,
        uz,
        s: 0,
        vs: 45 + 75 * face + Math.random() * 25,
        air: 0,
        vy: 22 + 38 * face + Math.random() * 14,
        airborne: true,
        phi: 0,
        omega: (0.04 + Math.random() * 0.08) * (Math.random() < 0.25 ? -1 : 1),
        psi0: (Math.random() - 0.5) * 0.5,
        hb: cy - gy,
        gy,
        gTarget: gy,
        gT: 0,
        slope: 0,
        dustT: 0.3 + Math.random() * 0.3,
        crushT: 0.5,
        done: false,
        hull,
        body: null,
        x: cx,
        y: cy,
        z: cz,
        rot: new THREE.Quaternion(),
      });
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    geo.setAttribute('aSec', new THREE.BufferAttribute(new Float32Array(sec), 1));
    geo.setAttribute('aHot', new THREE.BufferAttribute(new Float32Array(hot), 1));
    geo.computeVertexNormals();
    const uSec = { value: Array.from({ length: SEC }, () => new THREE.Matrix4()) };
    const uHeat = { value: 2.6 };
    const mat = slabMaterial(uSec, uHeat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'volcanoes.summit';
    mesh.frustumCulled = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'volcanoes';
    mesh.receiveShadow = true;
    ctx.engine.scene.add(mesh);
    const run: Run = { id, site, t: 0, slabs, mesh, geo, mat, uSec, uHeat };
    this.runs.push(run);
    this.writeMatrices(run);
  }

  private writeMatrices(run: Run): void {
    const off = this.ctx.origin.offset;
    for (const s of run.slabs) {
      _pos.set(s.x - off.x, s.y, s.z - off.z);
      _m.compose(_pos, s.rot, _one);
      run.uSec.value[s.k].copy(_m);
    }
  }

  get active(): boolean {
    return this.runs.some((r) => r.slabs.some((s) => !s.done));
  }

  update(dt: number): void {
    if (!this.runs.length) return;
    for (const run of this.runs) {
      if (dt > 0) {
        run.t += dt;
        // the torn rock cools: white-hot → a dull glow that stays
        run.uHeat.value = 0.18 + 2.4 * Math.exp(-run.t / 30);
        for (const s of run.slabs) if (!s.done) this.step(run, s, dt);
      }
      this.writeMatrices(run);
    }
  }

  private ground(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    const g = this.ctx.world.groundHeightAt(x - off.x, z - off.z);
    return Number.isFinite(g) ? g : 0;
  }

  private step(run: Run, s: Slab, dt: number): void {
    const ctx = this.ctx;
    const site = run.site;
    // flight: thrown up and out, a slow tumble
    if (s.airborne) {
      s.air += s.vy * dt;
      s.vy -= 9.8 * dt;
      s.phi += s.omega * dt;
      if (s.air <= 0 && run.t > 0.3) {
        s.air = 0;
        s.airborne = false;
        this.impact(s, 1);
      }
    }
    // slide: friction on the flank, hard braking on the plains beyond the cone
    const d = Math.sqrt((s.x - site.ax) ** 2 + (s.z - site.az) ** 2);
    const decel = s.airborne ? 0.6 : d > site.coneR * 0.95 ? 7.5 : 2.3;
    s.vs = Math.max(0, s.vs - decel * dt);
    s.s += s.vs * dt;
    s.x = s.px + s.ux * s.s;
    s.z = s.pz + s.uz * s.s;
    // the ground under the slab (10 Hz, smoothed)
    s.gT -= dt;
    if (s.gT <= 0) {
      s.gT = 0.1;
      s.gTarget = this.ground(s.x, s.z);
      if (!s.airborne) s.slope = Math.atan2(s.gTarget - this.ground(s.x + s.ux * 120, s.z + s.uz * 120), 120);
    }
    s.gy += (s.gTarget - s.gy) * Math.min(1, dt * 6);
    // landed: lean with the flank (outer edge down) and wobble as it grinds
    if (!s.airborne) {
      const target = s.slope * 0.8 + 0.06 * Math.sin(run.t * 0.9 + s.k * 1.7);
      s.phi += (target - s.phi) * Math.min(1, dt * 1.2);
    }
    // the pivot rides the ground (no pop at t = 0: hb is the start height above the new caldera floor)
    s.y = s.gy + s.hb * (0.55 + 0.45 * Math.exp(-run.t / 6)) + s.air;
    // rotation: yaw drift + pitch about the horizontal tangent (outer edge down)
    _ax.set(-s.uz, 0, s.ux);
    _qp.setFromAxisAngle(_ax, -s.phi);
    _qy.setFromAxisAngle(UP, s.psi0 * (1 - Math.exp(-run.t / 5)));
    s.rot.copy(_qy).multiply(_qp);
    // dust off the leading edge, the path crushed
    const off = ctx.origin.offset;
    const lead = (site.craterR * 2) / 2;
    if (!s.airborne && s.vs > 2) {
      s.dustT -= dt;
      if (s.dustT <= 0) {
        s.dustT = 0.22 + Math.random() * 0.2;
        _p.set(s.x + s.ux * lead - off.x, s.gy + 10, s.z + s.uz * lead - off.z);
        ctx.fx.smoke(_p, 2.2 + s.vs * 0.04);
        _p.set(s.x - s.uz * lead * 0.8 - off.x, s.gy + 6, s.z + s.ux * lead * 0.8 - off.z);
        ctx.fx.smoke(_p, 1.6);
      }
      s.crushT -= dt;
      if (s.crushT <= 0) {
        s.crushT = 0.45;
        _p.set(s.x + s.ux * lead - off.x, s.gy + 5, s.z + s.uz * lead - off.z);
        try {
          ctx.damage?.apply({ position: _p, radius: 200, impulse: 260, kind: 'crush', source: 'volcanoes.slab', noDedupe: true });
        } catch (err) {
          reportError('[volcanoes] slab crush failed', err);
        }
      }
    }
    if (!s.airborne && s.vs <= 0.5) this.freeze(s);
  }

  /** A slab hits the flank: dust burst, a crushing blow, the ground shakes near the camera. */
  private impact(s: Slab, k: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    _p.set(s.x - off.x, s.gy + 20, s.z - off.z);
    for (let i = 0; i < 3; i++) {
      const a = Math.random() * Math.PI * 2;
      _p.set(s.x + Math.cos(a) * 250 - off.x, s.gy + 15, s.z + Math.sin(a) * 250 - off.z);
      ctx.fx.smoke(_p, 4 * k);
    }
    const cam = ctx.engine.camera.position;
    const dc = Math.sqrt((cam.x - (s.x - off.x)) ** 2 + (cam.z - (s.z - off.z)) ** 2);
    if (dc < 9000) ctx.cameraRig.shake(Math.min(1, 0.9 * (1 - dc / 9000)) * k, 1.4);
    _p.set(s.x - off.x, s.gy + 5, s.z - off.z);
    try {
      ctx.damage?.apply({ position: _p, radius: 320, impulse: 400, kind: 'crush', source: 'volcanoes.slab', noDedupe: true });
    } catch (err) {
      reportError('[volcanoes] slab impact failed', err);
    }
  }

  /** The slab comes to rest: a fixed body with its convex hull, for good. */
  private freeze(s: Slab): void {
    s.done = true;
    s.vs = 0;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    try {
      const W = ctx.physics.world;
      const body = W.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(s.x - off.x, s.y, s.z - off.z).setRotation({ x: s.rot.x, y: s.rot.y, z: s.rot.z, w: s.rot.w }));
      const desc = R.ColliderDesc.convexHull(s.hull);
      if (desc) {
        desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
        const c = W.createCollider(desc, body);
        ctx.physics.tag(c, { kind: 'building', material: 'rock', id: s.k, data: { volcanoSlab: true } });
      }
      s.body = body;
    } catch (err) {
      reportError('[volcanoes] slab collider failed', err);
    }
    this.impact(s, 0.5);
  }

  /** Sector descriptors for `sectors(id)` of a blown volcano (ABSOLUTE). */
  sectorsOf(id: string): { k: number; x: number; y: number; z: number; done: boolean }[] {
    const run = this.runs.find((r) => r.id === id);
    return run ? run.slabs.map((s) => ({ k: s.k, x: s.x, y: s.y, z: s.z, done: s.done })) : [];
  }

  /** World restore: every slab goes. */
  clear(): void {
    const W = this.ctx.physics.world;
    for (const run of this.runs) {
      for (const s of run.slabs) {
        if (s.body) {
          try {
            W.removeRigidBody(s.body);
          } catch {
            /* already gone */
          }
          s.body = null;
        }
      }
      run.mesh.removeFromParent();
      run.geo.dispose();
      run.mat.dispose();
    }
    this.runs.length = 0;
  }

  dispose(): void {
    this.clear();
  }
}

