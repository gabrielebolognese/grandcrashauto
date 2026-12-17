import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { G, RAPIER as R, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import { saltLevelAt } from '../../terrain/gen/saltflats';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { CFG } from './config';
import { len2 } from '../../core/math';
import type RAPIER from '@dimforge/rapier3d-compat';

/**
 * B11 · The mirage city. Around noon, on dry days, a shimmering city floats on the horizon of the salt flats: a band
 * of pale blue-lilac towers 15 km ahead with its upside-down twin floating above it (a superior mirage), wobbling in
 * the heat (one far-squashed billboard, procedural skyline; the mirror's reflection doubles it once more). It is anchored where it first appears: fly or drive at it and it thins out and is
 * gone by 3 km. One time in five something was really there: a lone 180 m tower stands where the city was (solid; a big
 * enough blast topples it). `mirage` forces one up now.
 */

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const BAND_W = 7000;
const BAND_H = 300;
const TOWER_H = 180;

export class Mirage {
  private readonly band: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private readonly tower: THREE.Mesh;
  private readonly towerMat: THREE.MeshStandardMaterial;
  /** ABSOLUTE anchor of the current mirage (NaN = none) */
  ax = NaN;
  az = NaN;
  private level = 0;
  private fade = 0;
  /** forced by the command until this real time (s) */
  private forceT = 0;
  private seq = 0;
  /** a real tower stands at the last mirage */
  towerAt: { ax: number; az: number; level: number; fallen: number; dir: number } | null = null;
  private body: RAPIER.RigidBody | null = null;
  private time = 0;
  shown = 0;
  towers = 0;

  constructor(private ctx: GameContext) {
    this.mat = mirageMaterial();
    const g = new THREE.PlaneGeometry(1, 1, 1, 1);
    this.band = new THREE.Mesh(g, this.mat);
    this.band.name = 'saltflats.mirage';
    this.band.userData.owner = 'saltflats';
    this.band.frustumCulled = false;
    this.band.visible = false;
    this.band.renderOrder = 2;
    ctx.engine.scene.add(this.band);
    // the real lone tower: a pale art-deco needle (stepped shaft, a lantern, a red beacon)
    this.towerMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.1 });
    this.towerMat.name = 'saltflats.tower';
    this.tower = new THREE.Mesh(towerGeometry(), this.towerMat);
    this.tower.name = 'saltflats.loneTower';
    this.tower.userData.owner = 'saltflats';
    this.tower.castShadow = true;
    this.tower.visible = false;
    ctx.engine.scene.add(this.tower);
    this.unsub = ctx.events.on('damage.hit', (e) => {
      const i = e.input;
      if (!this.towerAt || !i || !(i.radius > 0)) return;
      if (i.kind !== 'explosion' && i.kind !== 'impact' && i.kind !== 'beam') return;
      const o = ctx.origin.offset;
      this.blast(i.position.x + o.x, i.position.z + o.z, i.radius);
    });
  }
  private readonly unsub: () => void;

  get active(): boolean {
    return this.band.visible;
  }

  /** `mirage`: a city on the horizon ahead now (for 90 s whatever the clock and weather). */
  force(): string {
    this.forceT = this.time + 90;
    this.ax = NaN;
    return '🌆 a mirage city shimmers on the horizon ahead, ~15 km out: fly at it — it fades by 3 km (and 1 in 5 hides a real tower)';
  }

  /** Per frame. weight = salt-flat weight around the camera. */
  update(dt: number, weight: number): void {
    const ctx = this.ctx;
    this.time += ctx.engine.realDt;
    const cam = ctx.engine.view.camera;
    const o = ctx.origin.offset;
    const cx = cam.position.x + o.x;
    const cz = cam.position.z + o.z;
    const sunY = SKY_UNIFORMS.uSkySun.value.y;
    const w = ctx.env.weather as unknown as { rain?: number; cover?: number } | undefined;
    const dry = (w?.rain ?? 0) < 0.05;
    const forced = this.time < this.forceT;
    const noon = sunY > 0.72 && dry && (w?.cover ?? 0) < 0.75;
    const want = forced || (noon && weight > 0.6 && ctx.quality.level !== 'low');
    // anchor: 15 km ahead of the camera's heading the first time it appears
    if (want && !(this.ax === this.ax)) {
      cam.getWorldDirection(_p);
      const l = len2(_p.x, _p.z) || 1;
      const D = CFG.mirage.distance;
      this.ax = cx + (_p.x / l) * D;
      this.az = cz + (_p.z / l) * D;
      this.level = saltLevelAt(this.ax, this.az, CONFIG.game.seed);
      this.seq++;
      this.shown++;
    }
    let target = 0;
    if (this.ax === this.ax) {
      const dx = this.ax - cx;
      const dz = this.az - cz;
      const d = Math.sqrt(dx * dx + dz * dz);
      // gone when you get close: and maybe something real was there
      if (d < CFG.mirage.fadeNear) {
        if (this.fade < 0.02) this.consume();
      } else if (d > 30000) this.ax = NaN;
      target = want ? Math.min(1, Math.max(0, (d - CFG.mirage.fadeNear) / 2500)) : 0;
      if (!want && this.fade < 0.01) this.ax = NaN;
    }
    this.fade += (target - this.fade) * Math.min(1, dt * 0.8);
    const vis = this.fade > 0.01 && this.ax === this.ax;
    this.band.visible = vis;
    if (vis) {
      // billboard about Y, facing the camera, sitting on the horizon (its mirror line = the plain)
      const lx = this.ax - o.x;
      const lz = this.az - o.z;
      this.band.position.set(lx, this.level + 1 + BAND_H, lz);
      _q.setFromAxisAngle(UP, Math.atan2(cam.position.x - lx, cam.position.z - lz));
      this.band.quaternion.copy(_q);
      this.band.scale.set(BAND_W, BAND_H * 2, 1);
      this.band.updateMatrixWorld();
      const U = this.mat.uniforms;
      U.uFade.value = this.fade;
      U.uSeed.value = this.seq * 7.31;
    }
    this.updateTower(dt);
  }

  /** The mirage faded in front of you: one in five leaves a real lone tower. */
  private consume(): void {
    const ax = this.ax;
    const az = this.az;
    this.ax = NaN;
    this.forceT = 0;
    const odds = Math.max(1, CFG.mirage.towerOdds | 0);
    if (hash2(CONFIG.game.seed, Math.floor(ax / 500), Math.floor(az / 500), 4923) < 1 / odds) this.placeTower(ax, az);
  }

  placeTower(ax: number, az: number): void {
    this.removeTower();
    const level = saltLevelAt(ax, az, CONFIG.game.seed);
    this.towerAt = { ax, az, level, fallen: -1, dir: Math.random() * Math.PI * 2 };
    this.towers++;
    this.tower.visible = true;
    this.ctx.events.emit('toast', { text: '🗼 the mirage is gone… but something was really there: a lone tower on the salt', ms: 3600 });
  }

  /** A blast this close to the tower (ABSOLUTE) topples it. */
  blast(ax: number, az: number, r: number): void {
    const T = this.towerAt;
    if (!T || T.fallen >= 0) return;
    const d = len2(ax - T.ax, az - T.az);
    if (d > r + 12 || r < 12) return;
    T.fallen = 0;
    T.dir = Math.atan2(T.az - az, T.ax - ax);
  }

  private updateTower(dt: number): void {
    const T = this.towerAt;
    if (!T) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const x = T.ax - o.x;
    const z = T.az - o.z;
    this.tower.position.set(x, T.level, z);
    if (T.fallen >= 0 && T.fallen < 1) {
      // topple about its foot, away from the blast (accelerating), a dust wall when it lands
      T.fallen = Math.min(1, T.fallen + dt * (0.05 + T.fallen * 0.9));
      const ang = T.fallen * T.fallen * (Math.PI / 2 - 0.04);
      _p.set(Math.sin(T.dir), 0, -Math.cos(T.dir));
      this.tower.quaternion.setFromAxisAngle(_p, ang);
      if (T.fallen >= 1) {
        for (let k = 0; k < 7; k++) {
          const s = (k + 1) / 8;
          _p.set(x + Math.cos(T.dir) * TOWER_H * s, T.level + 2, z + Math.sin(T.dir) * TOWER_H * s);
          ctx.fx.dust(_p, 3, 0xf4f2ee);
        }
        _p.set(x + Math.cos(T.dir) * TOWER_H * 0.85, T.level + 4, z + Math.sin(T.dir) * TOWER_H * 0.85);
        ctx.cameraRig.shake(0.5, 1.2);
        if (this.body) this.dropBody();
      }
    }
    this.tower.updateMatrixWorld();
    // a solid shaft near the player (fixed cuboid), gone once it fell
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const near = len2(f.x - x, f.z - z) < 600 && T.fallen < 0;
    if (near && !this.body) {
      const w = ctx.physics.world;
      this.body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(x, T.level + TOWER_H / 2, z));
      const c = w.createCollider(R.ColliderDesc.cuboid(5, TOWER_H / 2, 5).setCollisionGroups(groups(G.WORLD, G.ALL)), this.body);
      ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
    } else if (this.body && (!near || T.fallen >= 0)) this.dropBody();
  }

  private dropBody(): void {
    if (!this.body) return;
    try {
      this.ctx.physics.world.removeRigidBody(this.body);
    } catch {
      /* gone */
    }
    this.body = null;
  }

  removeTower(): void {
    this.dropBody();
    this.towerAt = null;
    this.tower.visible = false;
    this.tower.quaternion.identity();
  }

  dispose(): void {
    this.unsub();
    this.removeTower();
    this.band.removeFromParent();
    this.band.geometry.dispose();
    this.mat.dispose();
    this.tower.removeFromParent();
    this.tower.geometry.dispose();
    this.towerMat.dispose();
  }
}

/** Procedural skyline band: upright towers above the mirror line, their wobbling upside-down twin below. */
function mirageMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'saltflats.mirage',
    uniforms: {
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uTime: GLOBAL_UNIFORMS.uTime,
      uFogColor: GLOBAL_UNIFORMS.uFogColor,
      uFade: { value: 0 },
      uSeed: { value: 0 },
    },
    vertexShader: /* glsl */ `
uniform vec4 uTHaze;
${FAR_SQUASH_PARS}
varying vec2 vUv;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float d = length(mv.xyz);
  if (uTHaze.z > 0.5 && d > uTSquash.x) mv = farSquash(mv);
  gl_Position = projectionMatrix * mv;
}`,
    fragmentShader: /* glsl */ `
uniform float uTime;
uniform vec3 uFogColor;
uniform float uFade;
uniform float uSeed;
varying vec2 vUv;
float h1(float x) { return fract(sin(x * 127.1 + uSeed) * 43758.5453); }
// skyline height (0..1 of the half band) at u: towers 60–180 m wide, a taller downtown in the middle
float sky(float u) {
  float cell = floor(u * 70.0);
  float f = fract(u * 70.0);
  float down = exp(-pow((u - 0.5) * 3.2, 2.0));
  float h = 0.12 + 0.3 * h1(cell) * (0.4 + 0.9 * down) + 0.32 * step(0.86, h1(cell + 31.0)) * down;
  // stepped crowns and needles
  h -= 0.06 * step(0.5, h1(cell + 7.0)) * step(abs(f - 0.5), 0.5) * step(0.3, abs(f - 0.5));
  h += 0.14 * step(0.93, h1(cell + 13.0)) * step(abs(f - 0.5), 0.06);
  return h * step(0.04, f) * step(f, 0.96) + 0.05;
}
void main() {
  float t = uTime;
  float v = vUv.y;                          // 0 = on the salt … 1 = the top of the band
  float wob = sin(v * 90.0 + t * 3.1) * 0.0016 + sin(v * 37.0 - t * 1.7) * 0.0012;
  float u = vUv.x + wob;
  // the city standing on the horizon
  float up = step(v, sky(u) * 0.5) * (0.75 + 0.25 * smoothstep(0.0, 0.05, v));
  // its upside-down twin floating above it (a superior mirage), broken into shimmering strips
  float u2 = vUv.x + wob * 3.0 + 0.004 * sin(t * 0.7);
  float strips = 0.6 + 0.4 * sin(v * 160.0 + t * 5.0);
  float dn = step(1.0 - v, sky(u2) * 0.4) * strips * smoothstep(0.55, 0.7, v);
  float edge = smoothstep(0.0, 0.18, vUv.x) * smoothstep(1.0, 0.82, vUv.x);
  // a hot shimmering line on the salt, a faint veil between the two images
  float line = exp(-v * 60.0) * 0.4 + 0.05 * smoothstep(0.35, 0.6, v) * (1.0 - smoothstep(0.6, 0.8, v));
  float a = (max(up * 0.55, dn * 0.42) + line) * edge * uFade;
  if (a < 0.003) discard;
  vec3 tint = mix(vec3(0.62, 0.66, 0.86), vec3(0.78, 0.72, 0.9), step(0.5, v));
  vec3 col = mix(uFogColor, tint * (uFogColor + 0.1), 0.5 + 0.2 * up);
  gl_FragColor = vec4(col, a);
}`,
    transparent: true,
    depthWrite: false,
    fog: false,
  });
}

/** The lone tower (base at y = 0): a stepped pale shaft, a glass lantern and a beacon. */
function towerGeometry(): THREE.BufferGeometry {
  const parts: [THREE.BufferGeometry, number, number][] = [];
  const add = (geo: THREE.BufferGeometry, y: number, color: number, emissive = 0) => {
    geo.translate(0, y, 0);
    parts.push([geo.toNonIndexed(), color, emissive]);
  };
  add(new THREE.BoxGeometry(14, 6, 14), 3, 0xe8e2d6);
  add(new THREE.CylinderGeometry(4.2, 5.2, 70, 8), 41, 0xf2eee6);
  add(new THREE.CylinderGeometry(3.4, 4.2, 50, 8), 101, 0xece6da);
  add(new THREE.CylinderGeometry(2.4, 3.4, 30, 8), 141, 0xe2dccf);
  add(new THREE.CylinderGeometry(3.2, 3.2, 8, 8), 160, 0x9fd0e0, 0.8);
  add(new THREE.ConeGeometry(2.6, 14, 8), 171, 0xd8d2c4);
  add(new THREE.SphereGeometry(0.9, 8, 6), 179, 0xd84a3a, 1);
  let total = 0;
  for (const [g] of parts) total += g.getAttribute('position').count;
  const pos = new Float32Array(total * 3);
  const nrm = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let o = 0;
  const c = new THREE.Color();
  for (const [g, color, em] of parts) {
    const n = g.getAttribute('position').count;
    pos.set(g.getAttribute('position').array as Float32Array, o * 3);
    nrm.set(g.getAttribute('normal').array as Float32Array, o * 3);
    c.set(color).convertSRGBToLinear();
    const k = 1 + em * 0.25;
    for (let i = 0; i < n; i++) {
      col[(o + i) * 3] = c.r * k;
      col[(o + i) * 3 + 1] = c.g * k;
      col[(o + i) * 3 + 2] = c.b * k;
    }
    o += n;
    g.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}
