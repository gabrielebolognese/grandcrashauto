import * as THREE from 'three';
import { len2 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { ROOM } from '../../terrain/gen/roomsets';
import type { WonderDust } from '../wonders/Dust';
import { Furniture, GS, type SetRec } from './furniture';
import type { TableSound } from './sound';

/**
 * B21 · the room's quiet life:
 *  - grandfather clocks (≤ 8 km): the pendulum swings a full minute each way and back (a 900 m pendulum's real period
 *    is ~60 s), the hands show the game clock, a deep tick at each end of the swing, and on the hour the clock strikes
 *    the hours (bells, heard 20 km away);
 *  - teapots (≤ 6 km) breathe a steam plume out of the spout;
 *  - floor lamps at night: their shades glow (the furniture shader) and each throws a glow sprite (props night pass,
 *    S05 lamp source) and a warm pool of light on the floor around its foot (ONE additive instanced draw).
 */

const POOL_CAP = 32;
const POOL_R = 1500;

const POOL_VERT = /* glsl */ `
attribute float aK;
varying vec2 vQ;
varying float vK;
void main() {
  vQ = position.xz;
  vK = aK;
  vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const POOL_FRAG = /* glsl */ `
uniform float uNight;
uniform vec3 uColor;
varying vec2 vQ;
varying float vK;
void main() {
  float r = length(vQ);
  if (r > 1.0) discard;
  float a = pow(1.0 - r, 2.2) * 0.55 + exp(-r * r * 18.0) * 0.35;
  gl_FragColor = vec4(uColor * a * smoothstep(0.15, 0.7, uNight) * vK, 1.0);
}
`;

interface Lamp {
  r: SetRec;
  gi: number;
  x: number;
  y: number;
  z: number;
  floor: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class RoomLife {
  private lamps: Lamp[] = [];
  private listT = 0;
  private pools: THREE.InstancedMesh | null = null;
  private poolK: THREE.InstancedBufferAttribute | null = null;
  private poolMat: THREE.ShaderMaterial | null = null;
  private unLamps: (() => void) | null = null;
  private lastHour = -1;
  private strikes: { t: number; n: number; left: number }[] = [];
  private prevSwing = 0;
  private prevVel = 0;
  private steamT = 0;
  private t = 0;
  /** Pendulum period (s) and swing amplitude (rad). */
  period = 60;
  amp = 0.11;

  constructor(
    private ctx: GameContext,
    private F: Furniture,
    private dust: WonderDust,
    private sound: TableSound,
  ) {}

  init(): void {
    const ctx = this.ctx;
    const geo = new THREE.CircleGeometry(1, 40);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      vertexShader: POOL_VERT,
      fragmentShader: POOL_FRAG,
      uniforms: { uNight: GLOBAL_UNIFORMS.uNight, uColor: { value: new THREE.Color(0xffc878) } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    mat.name = 'table.lampPool';
    const m = new THREE.InstancedMesh(geo, mat, POOL_CAP);
    this.poolK = new THREE.InstancedBufferAttribute(new Float32Array(POOL_CAP), 1);
    geo.setAttribute('aK', this.poolK);
    m.count = 0;
    m.frustumCulled = false;
    m.name = 'table.lampPools';
    m.userData.noOriginShift = true; // LOCAL matrices rewritten every frame
    m.userData.owner = 'table';
    m.renderOrder = 2;
    ctx.engine.scene.add(m);
    this.pools = m;
    this.poolMat = mat;
    // the glow sprites through the props night pass (S05 lamp source)
    this.unLamps = ctx.props?.addLampSource?.((lamp, cx, _cy, cz) => {
      if (!this.F.isActive) return;
      const o = this.ctx.origin.offset;
      for (const L of this.lamps) {
        if (L.r.groups[L.gi].state !== GS.standing) continue;
        const x = L.x - o.x;
        const z = L.z - o.z;
        const d2 = (x - cx) * (x - cx) + (z - cz) * (z - cz);
        if (d2 > 16000 * 16000) continue;
        lamp(x, L.y, z, 420, 0, L.floor, false, d2, 0xffd88a);
      }
    }) ?? null;
  }

  materials(): THREE.Material[] {
    return this.poolMat ? [this.poolMat] : [];
  }

  update(dt: number, realDt: number): void {
    const ctx = this.ctx;
    this.t += dt;
    if (!this.F.isActive) {
      if (this.pools) this.pools.count = 0;
      return;
    }
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    if ((this.listT -= realDt) <= 0) {
      this.listT = 2;
      this.lamps.length = 0;
      for (const r of this.F.visible) {
        const s = r.set;
        for (let gi = 0; gi < s.groups.length; gi++) {
          const G = s.groups[gi];
          if (G.kind !== 'lamp') continue;
          this.lamps.push({ r, gi, x: G.x, y: G.y + ROOM.lampH - 330, z: G.z, floor: G.y });
        }
      }
      this.lamps.sort((a, b) => len2(a.x - cx, a.z - cz) - len2(b.x - cx, b.z - cz));
    }
    this.updatePools(cx, cz);
    // ── clocks: pendulum, hands, ticks, chimes ──
    const swing = Math.sin((this.t / this.period) * Math.PI * 2);
    const vel = swing - this.prevSwing;
    const tickNow = this.prevVel !== 0 && Math.sign(vel) !== Math.sign(this.prevVel);
    this.prevSwing = swing;
    if (vel !== 0) this.prevVel = vel;
    const hours = ctx.env.clockHours ?? 12;
    const hr = Math.floor(hours) % 24;
    if (this.lastHour >= 0 && hr !== this.lastHour) this.strikes.push({ t: 0, n: hr % 12 || 12, left: hr % 12 || 12 });
    this.lastHour = hr;
    let strike = false;
    for (let k = this.strikes.length - 1; k >= 0; k--) {
      const s = this.strikes[k];
      s.t -= realDt;
      if (s.t <= 0) {
        strike = true;
        s.t = 3.2;
        if (--s.left <= 0) this.strikes.splice(k, 1);
      }
    }
    for (const r of this.F.visible) {
      const s = r.set;
      if (s.landmark === 'clock' && s.lm >= 0 && r.items.length) {
        const g = r.groups[s.lm];
        const G = s.groups[s.lm];
        const d = len2(G.x - cx, G.z - cz);
        if (g.state === GS.standing && d < 8000) {
          // pendulum (item 1) about the face normal, hands (2 hour, 3 minute)
          this.spin(r, G.i0 + 1, this.amp * swing, 1, 1);
          this.spin(r, G.i0 + 2, -((hours % 12) / 12) * Math.PI * 2, 1.15, 0.68);
          this.spin(r, G.i0 + 3, -((hours % 1) * Math.PI * 2), 1, 1.05);
        }
        if (g.state === GS.standing && (tickNow || strike) && d < 20000) {
          _v.set(G.x - o.x, G.y + ROOM.clockH * 0.75, G.z - o.z);
          if (tickNow && d < 9000) this.sound.tick(_v, swing < 0);
          if (strike) this.sound.chime(_v, 82, 1.3);
        }
      }
      // ── teapots: steam ──
      if (s.landmark === 'teapot' && s.lm >= 0 && r.items.length && r.groups[s.lm].state === GS.standing) {
        const G = s.groups[s.lm];
        if (len2(G.x - cx, G.z - cz) < 6000 && (this.steamT -= dt) <= 0) {
          this.steamT = 0.3;
          const c = Math.cos(G.yaw);
          const sn = Math.sin(G.yaw);
          // spout tip (teapot frame +X = (cos, −sin) in the world)
          const tx = G.x + c * 400;
          const tz = G.z - sn * 400;
          this.dust.puff(tx - o.x + (Math.random() - 0.5) * 10, G.y + 340, tz - o.z + (Math.random() - 0.5) * 10, c * 5, 7 + Math.random() * 3, -sn * 5, 26, 7, 9, 0.32, -0.7, 0.12, 1.4);
        }
      }
    }
  }

  /** Item i = rest × rotation about its local Z (the clock face normal) × scale. */
  private spin(r: SetRec, i: number, a: number, sx: number, sy: number): void {
    const it = r.items[i];
    if (!it || it.hidden) return;
    if (!it.cur) it.cur = new THREE.Matrix4();
    _m.makeRotationZ(a);
    if (sx !== 1 || sy !== 1) _m.multiply(_m2.makeScale(sx, sy, 1));
    it.cur.multiplyMatrices(it.rest, _m);
    this.F.writeMatrix(r, it);
  }

  /** The warm pools of light around the lamps' feet (nearest first). */
  private updatePools(cx: number, cz: number): void {
    const m = this.pools;
    if (!m || !this.poolK) return;
    const night = GLOBAL_UNIFORMS.uNight.value as number;
    if (night < 0.1) {
      m.count = 0;
      return;
    }
    const o = this.ctx.origin.offset;
    let n = 0;
    const k = this.poolK.array as Float32Array;
    for (const L of this.lamps) {
      if (n >= POOL_CAP) break;
      if (L.r.groups[L.gi].state !== GS.standing) continue;
      if (len2(L.x - cx, L.z - cz) > 20000) break;
      _q.identity();
      _m.compose(_v.set(L.x - o.x, L.floor + 3, L.z - o.z), _q, _s.set(POOL_R, 1, POOL_R));
      m.setMatrixAt(n, _m);
      k[n] = 1;
      n++;
    }
    m.count = n;
    m.instanceMatrix.needsUpdate = true;
    this.poolK.needsUpdate = true;
    void UP;
  }

  dispose(): void {
    this.unLamps?.();
    this.unLamps = null;
    if (this.pools) {
      this.pools.removeFromParent();
      this.pools.geometry.dispose();
      this.pools.dispose();
    }
    this.poolMat?.dispose();
    this.pools = null;
  }
}
