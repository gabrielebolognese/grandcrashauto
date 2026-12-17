import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt, waterAt } from '../meteors/util';
import { SC } from './config';
import { SHAFTS } from './Cloud';
import type { Supercell } from './Storm';

/**
 * T4-N01 · Downbursts: a rain bomb drops out of the core (the 4th shaft collapses over SC.bombS), hits the ground and
 * rolls out as a curl ring (ONE instanced draw for every ring: a dust / rain torus whose vertex shader builds the curl
 * from LOCAL centre + radius) at SC.outflowSpeed. The front fells trees along radial lines (a starburst: trees fall
 * AWAY from the centre), pushes cars / props / people outward through D01 annuli, gives your car one shove, sprays
 * water and dust near you, and shears planes: sink + a headwind → tailwind flip across the centre. Centres ABSOLUTE.
 */

const MAX = 3;
const LINES = 24;

interface Burst {
  ax: number;
  az: number;
  gy: number;
  t: number;
  hit: boolean;
  r: number;
  seed: number;
  line: Float32Array;
  rr: number;
  pushT: number;
  shoved: boolean;
  warned: boolean;
  traffic: boolean;
  fanT: number;
  fanned: boolean;
}

/** D05's fire clusters (WildfireSystem.grid, duck-typed: ABSOLUTE centres, refreshed 2 Hz by the fire itself). */
type FireClusters = { nClu: number; cluAx: Float64Array; cluAz: Float64Array; cluY: Float32Array; cluR: Float32Array; cluN: Int32Array };

const RING_VS = /* glsl */ `
attribute vec4 iA;   // LOCAL centre x, ground y, z, radius
attribute vec4 iB;   // tube radius, alpha, seed, 0
uniform float uTime;
varying float vA;
varying float vV;
varying float vU;
varying float vSeed;
varying float vDist;
void main() {
  float u = position.x;           // round the ring 0..2π
  float v = position.y;           // round the tube 0..2π
  float tube = iB.x;
  vec3 dir = vec3(sin(u), 0.0, cos(u));
  // the curl: the outer face rolls up and over (taller, leaning out), the inner face is a thin skirt
  float roll = v - uTime * 1.6;
  float bulge = 1.0 + 0.25 * sin(u * 23.0 + iB.z * 7.0 + uTime * 0.7) + 0.15 * sin(u * 61.0 - uTime);
  float rad = iA.w + cos(v) * tube * 0.9 * bulge;
  float y = (sin(v) * 0.75 + 0.7) * tube * bulge;
  vec3 p = vec3(iA.x, iA.y, iA.z) + dir * rad + vec3(0.0, max(y, 0.0), 0.0);
  vA = iB.y;
  vV = v;
  vU = u;
  vSeed = iB.z;
  vDist = distance(cameraPosition, p);
  vec4 clip = projectionMatrix * viewMatrix * vec4(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const RING_FS = /* glsl */ `
uniform float uTime;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uNight;
uniform float uLightning;
varying float vA;
varying float vV;
varying float vU;
varying float vSeed;
varying float vDist;
float rg_h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float rg_n(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rg_h(i), rg_h(i + vec2(1.0, 0.0)), f.x), mix(rg_h(i + vec2(0.0, 1.0)), rg_h(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float n = rg_n(vec2(vU * 40.0 + vSeed, vV * 2.0 - uTime * 1.2)) * 0.6 + rg_n(vec2(vU * 120.0, vV * 5.0 - uTime * 2.0)) * 0.4;
  float a = vA * (0.35 + 0.65 * n) * smoothstep(-0.2, 0.6, sin(vV) + 0.4) * smoothstep(15.0, 150.0, vDist);
  if (a < 0.004) discard;
  vec3 col = mix(vec3(0.42, 0.4, 0.37), vec3(0.62, 0.66, 0.68), n) * (0.6 + 0.4 * uSunColor) * (1.0 - 0.85 * uNight);
  col += vec3(0.5, 0.55, 0.8) * uLightning * 0.25;
  col = mix(col, uFogColor, clamp(vDist / 26000.0, 0.0, 0.7));
  gl_FragColor = vec4(col, min(a, 0.85));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const _p = new THREE.Vector3();
const _c = new THREE.Vector3();
const _v = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _t = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;

type BodyLike = { translation(t?: RAPIER_T.Vector3): RAPIER_T.Vector3; linvel(t?: RAPIER_T.Vector3): RAPIER_T.Vector3; setLinvel(v: RAPIER_T.Vector3, w: boolean): void; mass(): number; isKinematic?(): boolean };

export class Downbursts {
  private list: Burst[] = [];
  private mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private mat: THREE.ShaderMaterial;
  private iA: THREE.InstancedBufferAttribute;
  private iB: THREE.InstancedBufferAttribute;
  private nextT = 60;
  private clock = 0;
  private fellQ = 0;
  private warnOff = 0;

  constructor(private readonly ctx: GameContext, private readonly sc: Supercell) {
    // unit torus grid: x = ring angle, y = tube angle
    const SEG = 160, TUBE = 10;
    const pos: number[] = [];
    const idx: number[] = [];
    for (let j = 0; j <= TUBE; j++)
      for (let i = 0; i <= SEG; i++) pos.push((i / SEG) * Math.PI * 2, (j / TUBE) * Math.PI * 2, 0);
    for (let j = 0; j < TUBE; j++)
      for (let i = 0; i < SEG; i++) {
        const a = j * (SEG + 1) + i, b = a + SEG + 1;
        idx.push(a, b, a + 1, a + 1, b, b + 1);
      }
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.setIndex(idx);
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    this.iA = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.iB = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('iA', this.iA);
    this.geo.setAttribute('iB', this.iB);
    this.geo.instanceCount = 0;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: RING_VS,
      fragmentShader: RING_FS,
      uniforms: { uTime: { value: 0 }, uSunColor: G.uSunColor, uFogColor: G.uFogColor, uNight: G.uNight, uLightning: G.uLightning },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 3;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'supercell';
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
  }

  warmList(): { material: THREE.Material; geometry: THREE.BufferGeometry }[] {
    return [{ material: this.mat, geometry: this.geo }];
  }

  get count(): number {
    return this.list.length;
  }

  restart(): void {
    this.nextT = rnd(SC.downburstEvery[0], SC.downburstEvery[1]) * 0.6;
  }

  clear(): void {
    this.list.length = 0;
    this.mesh.visible = false;
    const s = this.sc.cloud.shaftA[SHAFTS - 1];
    s.w = 0;
  }

  /** A downburst at a LOCAL point (default: somewhere in the rain shaft). */
  trigger(at?: THREE.Vector3 | null): boolean {
    const { ctx } = this;
    if (!this.sc.active && !at) return false;
    const off = ctx.origin.offset;
    let x: number, z: number;
    if (at) {
      x = at.x;
      z = at.z;
    } else {
      const R = this.sc.R;
      const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * 0.5 * R;
      x = this.sc.ax - off.x + Math.sin(a) * r;
      z = this.sc.az - off.z + Math.cos(a) * r;
    }
    if (this.list.length >= MAX) this.list.shift();
    this.list.push({
      ax: x + off.x, az: z + off.z, gy: groundAt(ctx, x, z), t: 0, hit: false, r: 0, seed: Math.random() * 10,
      line: new Float32Array(LINES), rr: 0, pushT: 0, shoved: false, warned: false, traffic: false, fanT: 0, fanned: false,
    });
    return true;
  }

  update(dt: number): void {
    const { ctx } = this;
    this.clock = (this.clock + dt) % 600;
    if (this.warnOff > 0) {
      this.warnOff -= dt;
      if (this.warnOff <= 0) ctx.events.emit('stallWarning', { on: false });
    }
    if (this.sc.active && this.sc.phase !== 'forming' && this.sc.fade > 0.5) {
      this.nextT -= dt;
      if (this.nextT <= 0) {
        this.nextT = rnd(SC.downburstEvery[0], SC.downburstEvery[1]);
        this.trigger(null);
      }
    }
    const off = ctx.origin.offset;
    const sA = this.sc.cloud.shaftA[SHAFTS - 1], sB = this.sc.cloud.shaftB[SHAFTS - 1];
    sA.w = Math.max(0, sA.w - dt * 0.25);
    const ia = this.iA.array as Float32Array, ib = this.iB.array as Float32Array;
    let n = 0;
    const me = playerPose(ctx);
    const lines = this.lines();
    this.fellQ = 4;
    for (let k = this.list.length - 1; k >= 0; k--) {
      const b = this.list[k];
      b.t += dt;
      const lx = b.ax - off.x, lz = b.az - off.z;
      const top = b.gy + SC.base;
      if (!b.hit) {
        // the rain bomb: a dark curtain falls out of the base
        const f = Math.min(1, b.t / SC.bombS);
        sA.set(lx, lz, 520, 0.9);
        sB.set(top, top - (top - b.gy) * f * f, 0.25, 1);
        if (b.t >= SC.bombS) this.hit(b, lx, lz, me.position);
        continue;
      }
      b.r = SC.outflowSpeed * (b.t - SC.bombS);
      if (b.r > SC.outflowMax) {
        this.list.splice(k, 1);
        continue;
      }
      const life = b.r / SC.outflowMax;
      const dP = Math.sqrt((me.position.x - lx) ** 2 + (me.position.z - lz) ** 2);
      try {
        if (dP < SC.downburstNear + b.r) this.front(b, lx, lz, dt, lines, me.position, dP);
      } catch (err) {
        reportError('[supercell] downburst front failed', err);
      }
      const o = n * 4;
      ia[o] = lx;
      ia[o + 1] = b.gy;
      ia[o + 2] = lz;
      ia[o + 3] = b.r;
      ib[o] = 18 + b.r * 0.045;
      ib[o + 1] = Math.min(1, b.r / 60) * (1 - life * life) * 0.8;
      ib[o + 2] = b.seed;
      ib[o + 3] = 0;
      n++;
    }
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.iA.needsUpdate = true;
      this.iB.needsUpdate = true;
      this.mat.uniforms.uTime.value = this.clock;
    }
  }

  private lines(): number {
    const q = this.ctx.quality;
    const l = q.isMobile || q.level === 'low' ? SC.fellLines.low : q.level === 'medium' ? SC.fellLines.medium : SC.fellLines.high;
    return Math.max(4, Math.min(LINES, l));
  }

  private hit(b: Burst, lx: number, lz: number, me: THREE.Vector3): void {
    const { ctx } = this;
    b.hit = true;
    _c.set(lx, b.gy, lz);
    const sA = this.sc.cloud.shaftA[SHAFTS - 1], sB = this.sc.cloud.shaftB[SHAFTS - 1];
    sA.set(lx, lz, 700, 0.9);
    sB.set(b.gy + SC.base, b.gy - 5, 0.25, 1);
    const d = Math.sqrt((me.x - lx) ** 2 + (me.z - lz) ** 2);
    if (d < 9000) {
      try {
        ctx.features.shockwave?.spawn({ position: _c, tier: 'medium', reach: 500, strength: 0.35, damage: false, source: 'supercell.downburst' });
      } catch (err) {
        reportError('[supercell] downburst shock failed', err);
      }
    }
    if (d < 4000) ctx.cameraRig.shake(0.35 * (1 - d / 4000), 0.8);
    this.sc.sound.roar(_c, d);
    this.sc.emit('downburst', _c);
    if (d < 6000) ctx.events.emit('toast', { text: '💨 DOWNBURST: the rain shaft slams into the ground', ms: 1800 });
    // landing traffic under it: the shear slams them down
    const st = ctx.skyTraffic;
    if (st) {
      let n = 0;
      for (const p of st.all()) {
        if (n >= 2 || p.hit) continue;
        const dx = p.pos.x - lx, dz = p.pos.z - lz;
        if (dx * dx + dz * dz > SC.shearR * SC.shearR) continue;
        if (p.pos.y - groundAt(ctx, p.pos.x, p.pos.z) > 900) continue;
        try {
          st.damage(p.id, 'body', 260);
          st.markHit(p);
          n++;
        } catch (err) {
          reportError('[supercell] shear on traffic failed', err);
        }
      }
    }
  }

  /** The front near the player: felling lines, pushes, your car's shove, spray / dust. */
  private front(b: Burst, lx: number, lz: number, dt: number, lines: number, me: THREE.Vector3, dP: number): void {
    const { ctx } = this;
    const r = b.r;
    const decay = 1 - r / SC.outflowMax;
    // ── starburst felling: one line at a time, ≤ 4 blasts a frame (all bursts) ──
    const blast = ctx.terrain?.blastTrees;
    if (blast) {
      for (let s = 0; s < lines && this.fellQ > 0; s++) {
        const i = (b.rr + s) % lines;
        if (b.line[i] + SC.fellStep > r) continue;
        b.line[i] += SC.fellStep;
        const a = (i / lines) * Math.PI * 2 + b.seed;
        const d = b.line[i];
        const px = lx + Math.sin(a) * d, pz = lz + Math.cos(a) * d;
        if ((px - me.x) ** 2 + (pz - me.z) ** 2 > 2600 * 2600) continue;
        // centred a little behind the line point: the trees fall away from the burst
        _p.set(px - Math.sin(a) * SC.fellRadius * 0.6, 0, pz - Math.cos(a) * SC.fellRadius * 0.6);
        _p.y = groundAt(ctx, _p.x, _p.z);
        ctx.terrain.blastTrees!(_p, SC.fellRadius);
        this.fellQ--;
      }
      b.rr = (b.rr + 1) % lines;
    }
    // ── fires in its path: the front fans them (flare-up, embers flung ahead, spot fires downwind of the burst) ──
    b.fanT -= dt;
    if (b.fanT <= 0) {
      b.fanT = 0.5;
      try {
        this.fan(b, lx, lz, me);
      } catch (err) {
        reportError('[supercell] downburst fire fanning failed', err);
      }
    }
    // ── outward push on everything near the front (D01 annulus) ──
    b.pushT -= dt;
    if (b.pushT <= 0 && Math.abs(dP - r) < 1200) {
      b.pushT = 0.4;
      _c.set(lx, b.gy, lz);
      ctx.damage?.apply({
        position: _c, radius: r + 18, innerRadius: Math.max(0, r - 28), kind: 'impact', impulse: SC.pushDv * decay, damage: 10 * decay,
        push: true, source: 'supercell.downburst', falloff: 'none',
      });
    }
    // ── your car: one hard shove as the front passes ──
    if (!b.shoved && Math.abs(dP - r) < 22 && ctx.game.mode === 'car' && !this.sc.ride.busy) {
      b.shoved = true;
      const ch = ctx.vehicle.chassis;
      if (ch && dP > 1) {
        const m = ch.mass();
        const dv = SC.pushDv * decay;
        ch.applyImpulse({ x: ((me.x - lx) / dP) * dv * m, y: 1.5 * m, z: ((me.z - lz) / dP) * dv * m }, true);
        ctx.cameraRig.shake(0.3, 0.6);
      }
    }
    // ── spray and dust on the arc facing you ──
    const kit = fxKit(ctx);
    if (kit && Math.abs(dP - r) < 500 && dP > 1) {
      const base = Math.atan2(me.x - lx, me.z - lz);
      const nPuff = Math.ceil(30 * kit.q * dt * 4);
      for (let k = 0; k < nPuff; k++) {
        const a = base + rnd(-0.18, 0.18) * Math.min(3, 600 / Math.max(60, r));
        const x = lx + Math.sin(a) * r, z = lz + Math.cos(a) * r;
        const wat = waterAt(ctx, x, z);
        const gy = groundAt(ctx, x, z);
        const onWater = wat !== null && wat > gy;
        const sp = kit.s.reset();
        sp.x = x;
        sp.y = (onWater ? wat! : gy) + rnd(1, 8);
        sp.z = z;
        const sp2 = SC.outflowSpeed * rnd(0.6, 1.1);
        sp.vx = Math.sin(a) * sp2;
        sp.vy = rnd(3, 9);
        sp.vz = Math.cos(a) * sp2;
        sp.drag = 0.35;
        sp.life = rnd(1.6, 3);
        sp.size0 = rnd(6, 12);
        sp.size1 = rnd(20, 38);
        sp.rot = Math.random() * 6.28;
        sp.spin = rnd(-0.6, 0.6);
        sp.turb = 0.5;
        if (onWater) {
          sp.cell = CELL.WISP;
          sp.ramp = RAMP.VAPOR;
          sp.tint(0.85, 0.9, 0.95, 0.6);
        } else {
          sp.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.BILLOW;
          sp.ramp = RAMP.DUST;
          sp.tint(0.52, 0.48, 0.42, 0.7);
        }
        kit.main.emit(sp, kit.time);
      }
    }
  }

  /** The outflow front over D05 fire clusters near you: flare-up + embers + new fires ahead of the front. */
  private fan(b: Burst, lx: number, lz: number, me: THREE.Vector3): void {
    const { ctx } = this;
    const fire = ctx.fire;
    if (!fire || fire.stats.burning <= 0) return;
    const g = (fire as unknown as { grid?: FireClusters }).grid;
    if (!g || !(g.nClu > 0)) return;
    const off = ctx.origin.offset;
    const r = b.r;
    const kit = fxKit(ctx);
    let done = 0;
    for (let c = 0; c < g.nClu && done < SC.fanClusters; c++) {
      const cx = g.cluAx[c] - off.x, cz = g.cluAz[c] - off.z;
      const dx = cx - lx, dz = cz - lz;
      const d = Math.sqrt(dx * dx + dz * dz);
      // the front is on it now (it reaches through the cluster's extent)
      if (d < 1 || Math.abs(d - r) > g.cluR[c] + 40) continue;
      if ((cx - me.x) ** 2 + (cz - me.z) ** 2 > SC.downburstNear * SC.downburstNear) continue;
      done++;
      const ux = dx / d, uz = dz / d;
      const decay = 1 - r / SC.outflowMax;
      // spot fires ahead of the front, out of the cluster's far edge
      const n = 1 + Math.round(decay * 2);
      for (let k = 0; k < n; k++) {
        const reach = g.cluR[c] + SC.fanReach[0] + Math.random() * (SC.fanReach[1] - SC.fanReach[0]);
        const sd = rnd(-0.35, 0.35);
        _p.set(cx + (ux - uz * sd) * reach, 0, cz + (uz + ux * sd) * reach);
        _p.y = groundAt(ctx, _p.x, _p.z);
        fire.ignite(_p, SC.fanRadius * (0.7 + 0.6 * decay), 1);
      }
      if (!kit) continue;
      // the flare-up: flames laid over and a storm of embers streaming out with the wind
      const y = g.cluY[c];
      const ne = Math.round(40 * kit.q);
      for (let k = 0; k < ne; k++) {
        const sp = kit.s.reset();
        const a = Math.random() * Math.PI * 2, rr = Math.random() * g.cluR[c];
        sp.x = cx + Math.sin(a) * rr;
        sp.y = y + rnd(1, 6);
        sp.z = cz + Math.cos(a) * rr;
        const s0 = SC.outflowSpeed * rnd(0.7, 1.4);
        sp.vx = ux * s0 + rnd(-3, 3);
        sp.vy = rnd(2, 10);
        sp.vz = uz * s0 + rnd(-3, 3);
        sp.drag = 0.2;
        sp.turb = 0.8;
        sp.life = rnd(1.5, 3.5);
        sp.size0 = rnd(0.15, 0.35);
        sp.size1 = 0.08;
        sp.cell = CELL.SPARK;
        sp.ramp = RAMP.EMBER;
        sp.tint(1, 0.75, 0.4, 1);
        kit.main.emit(sp, kit.time);
      }
      const nf = Math.round(14 * kit.q);
      for (let k = 0; k < nf; k++) {
        const sp = kit.s.reset();
        const a = Math.random() * Math.PI * 2, rr = Math.random() * g.cluR[c];
        sp.x = cx + Math.sin(a) * rr;
        sp.y = y + rnd(0.5, 3);
        sp.z = cz + Math.cos(a) * rr;
        sp.vx = ux * rnd(8, 16);
        sp.vy = rnd(3, 7);
        sp.vz = uz * rnd(8, 16);
        sp.drag = 0.5;
        sp.life = rnd(0.6, 1.2);
        sp.size0 = rnd(3, 6);
        sp.size1 = rnd(8, 14);
        sp.rot = Math.random() * 6.28;
        sp.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
        sp.ramp = RAMP.FLAME;
        sp.tint(1, 0.9, 0.7, 1);
        kit.main.emit(sp, kit.time);
      }
      if (!b.fanned) {
        b.fanned = true;
        const dm = Math.sqrt((cx - me.x) ** 2 + (cz - me.z) ** 2);
        if (dm < 2500) ctx.events.emit('toast', { text: '🔥 The downburst fans the fire: embers flung ahead of the gust front', ms: 2000 });
      }
    }
  }

  /** Fixed step: wind shear on the player's plane (sink + headwind → tailwind across the centre). */
  fixedUpdate(dt: number): void {
    const { ctx } = this;
    if (!this.list.length || ctx.game.mode !== 'plane' || !ctx.planes.active) return;
    const body = (ctx.planes as unknown as { body?: BodyLike | null }).body;
    if (!body || body.isKinematic?.()) return;
    const off = ctx.origin.offset;
    const t = body.translation(_t);
    for (const b of this.list) {
      if (!b.hit || b.t > SC.bombS + 45) continue;
      const lx = b.ax - off.x, lz = b.az - off.z;
      const dx = t.x - lx, dz = t.z - lz;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > SC.shearR) continue;
      const agl = t.y - b.gy;
      if (agl > SC.shearAgl || agl < 1) continue;
      const fade = Math.min(1, (b.t - SC.bombS) / 2) * (1 - Math.max(0, b.t - SC.bombS - 30) / 15);
      const near = 1 - d / SC.shearR;
      const low = 1 - agl / SC.shearAgl;
      const sink = SC.shearSink * near * (0.5 + 0.5 * low) * fade;
      const out = SC.shearOut * Math.min(1, (d / SC.shearR) * 4) * near * fade;
      const v = body.linvel(_v);
      _v.x = v.x + (d > 1 ? (dx / d) * out * dt : 0);
      _v.y = v.y - sink * dt;
      _v.z = v.z + (d > 1 ? (dz / d) * out * dt : 0);
      body.setLinvel(_v, true);
      if (!b.warned && sink > 4) {
        b.warned = true;
        ctx.events.emit('masterCaution', { text: 'WINDSHEAR', level: 'warning' });
        ctx.events.emit('stallWarning', { on: true });
        this.warnOff = 3;
        ctx.events.emit('toast', { text: '⚠️ WINDSHEAR: the downburst pushes you into the ground', ms: 2200 });
      }
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
