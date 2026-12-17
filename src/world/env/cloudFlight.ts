import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLSL_ENV_PARS, GLSL_OUTPUT, envUniforms } from './shaders';
import type { CloudProbe, Clouds } from './Clouds';
import type { CloudDeck } from './CloudDeck';

/**
 * F17 · Fly through clouds (T7, moved from T3): what happens around the camera when it meets a cloud.
 *  - Wisps: ONE instanced mesh of soft camera-facing billboards (pool 80 / 50 / 0 by quality) spawned ahead along the
 *    velocity when the camera is within 120 m of a puff at > 30 m/s, stretched by the speed, streaming past.
 *  - Turbulence: inside a cumulus vertical gusts ±3–6 m/s + roll jolts on the player's plane; inside a storm cell
 *    ±8–15 m/s, harder jolts and severe drops (−20 m/s); camera shake.
 *  - Tunnels: leaving a cloud at > 50 m/s carves every puff along the path inside it (Clouds.carvePath, heals in 60 s).
 *  - Storm cells: auto when the effective storm > 0.5 (one or two around the camera) or spawned; lightning flashes
 *    inside them (Clouds.flashU + env.addFlash when you are in / near one).
 *  - Blast holes: explosions ≥ 20 m radius in / near a cloud open a hole (Clouds + deck); a nuke punches a ring
 *    through the deck and a Wilson-cloud flash.
 *  - `cloud { phase, kind, speed }` events on enter / exit.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** F17: the camera entered / left a cloud (wind roar, music). */
    cloud: { phase: 'enter' | 'exit'; kind: 'cumulus' | 'cell' | 'deck'; speed: number };
  }
}

const WISP_VERT = /* glsl */ `
attribute vec4 aWisp; // size, alpha, seed, stretch
uniform vec3 uVelView; // view-space velocity direction (xy) and speed factor in z
varying vec2 vUv;
varying float vA;
varying float vSeed;
varying vec3 vWorld;
void main() {
  vec4 c = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vWorld = c.xyz;
  vec4 mv = viewMatrix * c;
  vec2 q = position.xy * aWisp.x;
  // stretch along the screen-space flow
  vec2 d = uVelView.xy;
  float dl = length(d);
  if (dl > 1e-3) {
    d /= dl;
    vec2 pd = vec2(-d.y, d.x);
    float along = dot(q, d) * (1.0 + aWisp.w);
    float across = dot(q, pd);
    q = d * along + pd * across;
  }
  mv.xy += q;
  vUv = uv;
  vA = aWisp.y;
  vSeed = aWisp.z;
  gl_Position = projectionMatrix * mv;
}
`;

const WISP_FRAG = /* glsl */ `
${GLSL_ENV_PARS}
varying vec2 vUv;
varying float vA;
varying float vSeed;
varying vec3 vWorld;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  if (r > 1.0) discard;
  float n = envHash12(floor(vUv * 7.0 + vSeed * 13.0)) * 0.35 + envHash12(floor(vUv * 3.0 + vSeed * 5.0)) * 0.65;
  float a = (1.0 - smoothstep(0.15, 1.0, r)) * (0.55 + 0.45 * n) * vA;
  if (a < 0.01) discard;
  float lit = clamp(uSunDir.y * 1.5 + 0.4, 0.0, 1.0);
  vec3 col = mix(uCloudShade, uCloudLit, 0.55 + 0.45 * lit) * 1.25;
  col += uFlashTint * uLightning * 0.6;
  gl_FragColor = vec4(col, a);
  ${GLSL_OUTPUT}
}
`;

const MAXW = 80;
const UP = new THREE.Vector3(0, 1, 0);

export interface CloudFlightState {
  inside: number;
  near: number;
  kind: 'cumulus' | 'cell' | 'deck' | null;
  depth: number;
  carved: number;
}

export class CloudFlight {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  private wAttr: THREE.InstancedBufferAttribute;
  private pos = new Float32Array(MAXW * 3);
  private size = new Float32Array(MAXW);
  private life = new Float32Array(MAXW);
  private maxLife = new Float32Array(MAXW);
  private seed = new Float32Array(MAXW);
  private alive = new Uint8Array(MAXW);
  private cap = MAXW;
  private probeOut: CloudProbe = { inside: 0, near: 0, h: 0.5, cell: false };
  private lastCam = new THREE.Vector3(NaN, 0, 0);
  private vel = new THREE.Vector3();
  private speed = 0;
  /** Whiteout shading: height fraction inside the cloud (0 base … 1 top), storm cell flag. */
  readonly state: CloudFlightState = { inside: 0, near: 0, kind: null, depth: 0.5, carved: 0 };
  /** Camera inside something: the path inside it (LOCAL) for the tunnel on exit. */
  private wasIn = false;
  private entry = new THREE.Vector3();
  private pathPts: THREE.Vector3[] = [];
  private pathN = 0;
  private pathT = 0;
  private gustT = 0;
  private gustV = 0;
  private jolt = 0;
  private dropT = 0;
  private shakeT = 0;
  private cellT = 0;
  private flashT = 1.5;
  private v1 = new THREE.Vector3();
  private v2 = new THREE.Vector3();
  private v3 = new THREE.Vector3();
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3();
  private rq = { x: 0, y: 0, z: 0, w: 1 };
  private rv = { x: 0, y: 0, z: 0 };
  private offs: (() => void)[] = [];
  /** 'auto' (follow the storm) / 'off'; cells spawned by the command stay until cleared. */
  cellsAuto = true;
  stats = { tunnels: 0, flashes: 0, holes: 0, severe: 0 };

  constructor(private ctx: GameContext, private clouds: Clouds, private deck: CloudDeck | null) {
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.deleteAttribute('normal');
    this.wAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAXW * 4), 4);
    this.wAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aWisp', this.wAttr);
    this.material = new THREE.ShaderMaterial({
      name: 'env.wisps',
      uniforms: { ...envUniforms(), uVelView: { value: new THREE.Vector3() } },
      vertexShader: WISP_VERT,
      fragmentShader: WISP_FRAG,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.InstancedMesh(geo, this.material, MAXW);
    this.mesh.name = 'env.wisps';
    this.mesh.userData.owner = 'env';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.renderOrder = 3;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 24; i++) this.pathPts.push(new THREE.Vector3());
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        for (let i = 0; i < MAXW; i++) {
          this.pos[i * 3] -= delta.x;
          this.pos[i * 3 + 2] -= delta.z;
        }
        for (const p of this.pathPts) {
          p.x -= delta.x;
          p.z -= delta.z;
        }
        this.lastCam.x -= delta.x;
        this.lastCam.z -= delta.z;
        this.entry.x -= delta.x;
        this.entry.z -= delta.z;
        this.clouds.shift(delta.x, delta.z);
        this.deck?.shift(delta.x, delta.z);
      }),
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius, false)),
      ev.on('planeExplosion', (e) => {
        if (!e.replay) this.onBlast(e.position, e.radius, e.kind === 'nuke');
      }),
    );
  }

  /** Quality: 0 low (no wisps), 1 medium, 2 high. */
  setQuality(level: number): void {
    this.cap = level >= 2 ? 80 : level >= 1 ? 50 : 0;
  }

  /** Blasts ≥ 20 m in / near a cloud open holes; a nuke (or ≥ 250 m) under the deck punches a ring through it. */
  private onBlast(p: THREE.Vector3, radius: number, nuke: boolean): void {
    if (!(radius >= 20)) return;
    const big = nuke || radius >= 250;
    const pr = this.clouds.probe(p, this.probeOut, radius * 1.5);
    const deckNear = this.deck?.near(p, radius * 1.5) ?? false;
    if (!big && pr.near <= 0 && !deckNear) return;
    this.clouds.addBlastHole(p, Math.min(2500, radius * 2.5), 90);
    this.stats.holes++;
    if (big) {
      // the ring through the whole deck + the Wilson cloud flash
      this.deck?.ringHole(p, 1000, 120);
      this.deck?.wilson(p, Math.min(1500, radius * 3));
      this.ctx.env.addFlash?.(0.6, 1.2, 0xffffff);
    } else if (deckNear) this.deck?.addHole(p, Math.min(1200, radius * 2.5), 90);
  }

  update(dt: number, realDt: number, whiteoutFrom: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const cp = cam.position;
    // camera velocity (teleports / origin jumps ignored)
    if (this.lastCam.x === this.lastCam.x && realDt > 0) {
      this.v1.subVectors(cp, this.lastCam).multiplyScalar(1 / Math.max(1e-3, dt > 0 ? dt : realDt));
      if (this.v1.lengthSq() < 600 * 600) this.vel.lerp(this.v1, 1 - Math.exp(-realDt * 8));
    }
    this.lastCam.copy(cp);
    this.speed = this.vel.length();

    // where are we (the "near" shell grows with the speed: wisps stream ≥ 1.3 s before entry at any speed)
    const pr = this.clouds.probe(cp, this.probeOut, Math.min(420, Math.max(120, this.speed * 1.6)));
    const deckIn = this.deck?.insideAmount(cp) ?? 0;
    const inside = Math.max(pr.inside, deckIn);
    const kind: CloudFlightState['kind'] = inside > 0.05 ? (deckIn > pr.inside ? 'deck' : pr.cell ? 'cell' : 'cumulus') : pr.near > 0 ? (pr.cell ? 'cell' : 'cumulus') : null;
    this.state.inside = inside;
    this.state.near = Math.max(pr.near, deckIn > 0 ? 1 : 0);
    this.state.kind = kind;
    this.state.depth = deckIn > pr.inside ? this.deck!.heightFrac(cp) : pr.h;
    this.state.carved = this.clouds.carved;
    void whiteoutFrom;

    // enter / exit + the tunnel path
    const isIn = inside > 0.25;
    if (isIn && !this.wasIn) {
      this.wasIn = true;
      this.entry.copy(cp);
      this.pathN = 0;
      this.pathT = 0;
      ctx.events.emit('cloud', { phase: 'enter', kind: kind ?? 'cumulus', speed: this.speed });
    } else if (isIn) {
      this.pathT += realDt;
      if (this.pathT > 0.2 && this.pathN < this.pathPts.length) {
        this.pathT = 0;
        this.pathPts[this.pathN++].copy(cp);
      }
    } else if (!isIn && this.wasIn && inside < 0.08) {
      this.wasIn = false;
      ctx.events.emit('cloud', { phase: 'exit', kind: kind ?? 'cumulus', speed: this.speed });
      if (this.speed > 50 && kind !== 'deck') this.tunnel(cp);
    }

    this.turbulence(dt, realDt, inside, kind);
    this.hail(kind === 'cell' ? inside : 0);
    this.wisps(realDt, pr.near, inside, cp);
    this.stormCells(realDt, cp);
  }

  /** Carve the path we just flew through a cloud (wingspan-ish radius). */
  private tunnel(exit: THREE.Vector3): void {
    const span = this.wingspan();
    const r = 1.2 * span + 15;
    const cam = this.ctx.engine.camera.position;
    let prev = this.entry;
    let n = 0;
    for (let i = 0; i < this.pathN; i++) {
      n += this.clouds.carvePath(prev, this.pathPts[i], r, cam);
      prev = this.pathPts[i];
    }
    n += this.clouds.carvePath(prev, exit, r, cam);
    if (n > 0) this.stats.tunnels++;
  }

  private wingspan(): number {
    const st = this.ctx.planes?.state as { type?: string } | undefined;
    const t = st?.type ?? '';
    return t === 'jumbo' ? 64 : t === 'airliner' ? 36 : t === 'bizjet' ? 18 : t === 'prop' ? 11 : 13;
  }

  private turbulence(dt: number, realDt: number, inside: number, kind: CloudFlightState['kind']): void {
    const ctx = this.ctx;
    if (inside < 0.15 || kind === null || dt <= 0) {
      this.gustV *= Math.exp(-realDt * 2);
      return;
    }
    const cell = kind === 'cell';
    const amp = (cell ? 8 + 7 * inside : 3 + 3 * inside) * (kind === 'deck' ? 0.6 : 1);
    // smoothed noise gust (sum of sines with drifting phases)
    this.gustT += dt;
    const t = this.gustT;
    const target = amp * (0.55 * Math.sin(t * 1.7 + 0.3) + 0.3 * Math.sin(t * 3.1 + 1.9) + 0.15 * Math.sin(t * 7.3 + 4.1));
    let dv = target - this.gustV;
    this.gustV = target;
    // storm cells: 5 %/s a severe 1 s drop (−20 m/s)
    if (cell && this.dropT <= 0 && Math.random() < 0.05 * dt) {
      this.dropT = 1;
      this.stats.severe++;
      ctx.cameraRig.shake(0.9, 1);
    }
    if (this.dropT > 0) {
      dv -= 20 * dt;
      this.dropT -= dt;
    }
    const mode = ctx.game.mode as string;
    const body =
      mode === 'plane' ? ctx.planes?.currentTracked?.body : mode === 'heli' ? (ctx.features.heli?.active?.body ?? null) : null;
    if (mode === 'hero') {
      // the flying hero: the gusts move him directly (knock() would tumble him and drop his autopilot)
      const hero = ctx.features.hero;
      if (hero?.active && hero.state.mode === 'air') hero.state.velocity.y += dv * 0.7;
    }
    if (body) {
      try {
        const m = body.mass();
        body.applyImpulse({ x: 0, y: m * dv, z: 0 }, true);
        // roll jolts
        this.jolt -= dt;
        if (this.jolt <= 0) {
          this.jolt = 0.25 + Math.random() * 0.6;
          const q = body.rotation(this.rq);
          this.q.set(q.x, q.y, q.z, q.w);
          const fwd = this.v2.set(0, 0, 1).applyQuaternion(this.q);
          const k = (cell ? 0.35 : 0.12) * (Math.random() * 2 - 1);
          const w = body.angvel(this.rv);
          body.setAngvel({ x: w.x + fwd.x * k, y: w.y + fwd.y * k, z: w.z + fwd.z * k }, true);
        }
      } catch {
        /* body gone */
      }
    }
    this.shakeT -= realDt;
    if (this.shakeT <= 0) {
      this.shakeT = 0.3;
      ctx.cameraRig.shake((cell ? 0.35 : 0.1) * inside, 0.35);
    }
  }

  private wisps(realDt: number, near: number, inside: number, cp: THREE.Vector3): void {
    const cap = this.cap;
    const sp = this.speed;
    const cam = this.ctx.engine.camera;
    // spawn ahead along the velocity, denser the closer we are
    if (cap > 0 && sp > 30 && (near > 0 || inside > 0)) {
      const dens = Math.max(near * 0.6, inside);
      const want = Math.min(cap, Math.floor(cap * dens));
      let alive = 0;
      for (let i = 0; i < cap; i++) alive += this.alive[i];
      let spawn = Math.min(4, want - alive);
      const dir = this.v2.copy(this.vel).multiplyScalar(1 / sp);
      const side = this.v3.crossVectors(dir, UP);
      if (side.lengthSq() < 1e-4) side.set(1, 0, 0);
      side.normalize();
      const upv = this.s.crossVectors(side, dir).normalize();
      for (let i = 0; i < cap && spawn > 0; i++) {
        if (this.alive[i]) continue;
        spawn--;
        const ahead = 60 + Math.random() * 160 + sp * 0.4;
        const lat = (Math.random() * 2 - 1) * (inside > 0.3 ? 30 : 55);
        const ver = (Math.random() * 2 - 1) * (inside > 0.3 ? 22 : 35);
        const k = i * 3;
        this.pos[k] = cp.x + dir.x * ahead + side.x * lat + upv.x * ver;
        this.pos[k + 1] = cp.y + dir.y * ahead + side.y * lat + upv.y * ver;
        this.pos[k + 2] = cp.z + dir.z * ahead + side.z * lat + upv.z * ver;
        this.size[i] = 14 + Math.random() * 26;
        this.life[i] = 0;
        this.maxLife[i] = 2 + Math.random() * 2;
        this.seed[i] = Math.random();
        this.alive[i] = 1;
      }
    }
    // view-space flow for the stretch
    const vv = (this.material.uniforms.uVelView.value as THREE.Vector3).copy(this.vel).transformDirection(cam.matrixWorldInverse);
    vv.z = 0;
    const stretch = Math.min(3, sp * 0.012);
    this.s.set(1, 1, 1);
    this.q.identity();
    let n = 0;
    const arr = this.wAttr.array as Float32Array;
    const dirx = sp > 1 ? this.vel.x / sp : 0;
    const diry = sp > 1 ? this.vel.y / sp : 0;
    const dirz = sp > 1 ? this.vel.z / sp : 0;
    for (let i = 0; i < MAXW; i++) {
      if (!this.alive[i]) continue;
      this.life[i] += realDt;
      const k = i * 3;
      const rx = this.pos[k] - cp.x;
      const ry = this.pos[k + 1] - cp.y;
      const rz = this.pos[k + 2] - cp.z;
      const along = rx * dirx + ry * diry + rz * dirz;
      if (this.life[i] > this.maxLife[i] || along < -40 || i >= cap) {
        this.alive[i] = 0;
        continue;
      }
      const d = Math.sqrt(rx * rx + ry * ry + rz * rz);
      const lt = this.life[i] / this.maxLife[i];
      const fade = Math.min(1, this.life[i] * 3) * (1 - lt * lt) * Math.min(1, Math.max(0, (d - 6) / 25));
      const a = fade * (inside > 0.3 ? 0.6 : 0.45);
      this.v1.set(this.pos[k], this.pos[k + 1], this.pos[k + 2]);
      this.m.compose(this.v1, this.q, this.s);
      this.mesh.setMatrixAt(n, this.m);
      arr[n * 4] = this.size[i];
      arr[n * 4 + 1] = a;
      arr[n * 4 + 2] = this.seed[i];
      arr[n * 4 + 3] = stretch;
      n++;
    }
    this.mesh.count = n;
    if (n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.wAttr.needsUpdate = true;
    }
  }

  /** Auto cells with the storm + flashes inside every active cell. */
  private stormCells(realDt: number, cp: THREE.Vector3): void {
    const ctx = this.ctx;
    const env = ctx.env as { stormEffective?: number; addFlash?: (p: number, d?: number, c?: THREE.ColorRepresentation) => void };
    this.cellT -= realDt;
    if (this.cellT <= 0) {
      this.cellT = 3;
      const storm = env.stormEffective ?? 0;
      if (this.cellsAuto && this.clouds.mesh.visible) {
        if (storm > 0.5 && this.clouds.cellCount < (storm > 0.8 ? 2 : 1)) {
          // a tower 4–9 km away, off to one side of the view
          const a = Math.random() * Math.PI * 2;
          const d = 2600 + Math.random() * 1400;
          this.clouds.spawnCell(cp.x + Math.cos(a) * d, cp.z + Math.sin(a) * d);
        } else if (storm < 0.3 && this.clouds.cellCount > 0) this.clouds.clearCells();
      }
    }
    if (!this.clouds.cellCount) return;
    this.flashT -= realDt;
    if (this.flashT > 0) return;
    this.flashT = 0.4 + Math.random() * 2.6;
    for (let i = 0; i < this.clouds.cells.length; i++) {
      const p = this.clouds.cellFlash(i, cp, 0.6 + Math.random() * 0.4, this.v1);
      if (!p) continue;
      this.stats.flashes++;
      const d = p.distanceTo(cp);
      if (this.state.kind === 'cell' || d < 1500) env.addFlash?.(0.3, 0.3);
      break;
    }
  }

  /** Hail rattling on the airframe inside a storm cell: sparse noise clicks, one looped source (lazy). */
  private hailOut: GainNode | null = null;
  private hailAc: AudioContext | null = null;
  private hailLevel = 0;
  private hail(level: number): void {
    const ac = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!ac || ac.state !== 'running') return;
    const sv = this.ctx.settings.values;
    const want = level > 0.1 ? Math.min(1, level * 1.4) * (sv.muted ? 0 : sv.masterVolume * sv.sfxVolume) * 0.55 : 0;
    if (ac !== this.hailAc) {
      if (want <= 0) return;
      this.hailAc = ac;
      const n = ac.sampleRate * 2;
      const buf = ac.createBuffer(1, n, ac.sampleRate);
      const d = buf.getChannelData(0);
      // ~260 stones per second: a short decaying crack each, random loudness
      for (let k = 0; k < 520; k++) {
        const at = Math.floor(Math.random() * (n - 400));
        const amp = 0.25 + Math.random() * 0.75;
        const len = 60 + Math.floor(Math.random() * 260);
        for (let i = 0; i < len; i++) d[at + i] += (Math.random() * 2 - 1) * amp * Math.exp(-i / (len * 0.25));
      }
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const hp = ac.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 1400;
      const pk = ac.createBiquadFilter();
      pk.type = 'peaking';
      pk.frequency.value = 3800;
      pk.gain.value = 6;
      this.hailOut = ac.createGain();
      this.hailOut.gain.value = 0;
      src.connect(hp).connect(pk).connect(this.hailOut).connect(ac.destination);
      src.start();
      this.hailLevel = 0;
    }
    if (Math.abs(want - this.hailLevel) < 0.01) return;
    this.hailLevel = want;
    this.hailOut?.gain.setTargetAtTime(want, ac.currentTime, want > 0 ? 0.25 : 0.6);
  }

  /** Camera speed (m/s, smoothed). */
  get speedNow(): number {
    return this.speed;
  }

  /** Spray off the edges of a skimming plane's wake (wisps beside it, just above the deck). */
  spray(p: THREE.Vector3): void {
    if (this.cap <= 0) return;
    for (let n = 0, i = 0; i < this.cap && n < 2; i++) {
      if (this.alive[i]) continue;
      n++;
      const side = n === 1 ? 1 : -1;
      const k = i * 3;
      const sp = Math.max(1, this.speed);
      // beside and a little behind the plane, perpendicular to its track
      this.pos[k] = p.x - (this.vel.z / sp) * 18 * side - (this.vel.x / sp) * 15;
      this.pos[k + 1] = p.y - 4 + Math.random() * 6;
      this.pos[k + 2] = p.z + (this.vel.x / sp) * 18 * side - (this.vel.z / sp) * 15;
      this.size[i] = 8 + Math.random() * 10;
      this.life[i] = 0;
      this.maxLife[i] = 1 + Math.random();
      this.seed[i] = Math.random();
      this.alive[i] = 1;
    }
  }

  /** `clouds cell here|x z` (LOCAL x z). */
  spawnCellAt(x: number, z: number): number {
    return this.clouds.spawnCell(x, z);
  }

  /** E03: is the LOCAL point inside a storm cell (× 2 strike attraction)? */
  insideCell(p: THREE.Vector3): boolean {
    return this.clouds.insideCell(p, this.ctx.engine.camera.position);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.hailOut?.disconnect();
    this.hailOut = null;
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
