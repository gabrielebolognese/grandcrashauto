import * as THREE from 'three';
import type { AvatarHandle } from '../game/contracts';
import type { Appearance } from './appearance';
import { CLIP, type ClipInfo } from './clips';
import { makeNpcDepthMaterial, makeNpcMaterial, npcExtraW, type NpcUniforms } from './material';
import { buildHero, EXT } from './model';
import { GestureLayer, type GestureName } from './gestures';
import { PoseLayer, type PoseFn } from './poser';
import { peekNpcSkin } from './skin';

/**
 * The player's on-foot character (walking in plane cabins, falling, on the ground): one hero-LOD instance of the
 * pedestrian GPU-skinned mesh, driven directly (clip crossfades, world matrix written each frame by the owner).
 */
export class Avatar implements AvatarHandle {
  readonly object: THREE.InstancedMesh;
  private animA: THREE.InstancedBufferAttribute;
  private animB: THREE.InstancedBufferAttribute;
  private clipA: number = CLIP.idle;
  private clipB: number = CLIP.idle;
  private tA = 0;
  private tB = 0;
  private rateA = 1;
  private rateB = 1;
  private wB = 0;
  private fadeRate = 4;
  private m = new THREE.Matrix4();
  private scl = new THREE.Matrix4();
  private fill = { value: 0 };
  /** H06: the player's own look (setLook(null) brings it back); C02 setOwnLook replaces it. */
  private own: Appearance;
  /** C02: cape lift 0..1 (written into iExtra.w). */
  private cape = 0;
  private col0: THREE.InstancedBufferAttribute;
  private col1: THREE.InstancedBufferAttribute;
  private extra: THREE.InstancedBufferAttribute;
  /** FR-0002: the gesture layered on the clips (a live skin row while one plays, -1 = none taken). */
  private readonly layer = new GestureLayer();
  private row = -1;
  /** FR-0004: a scripted body (ladder, door, seat) on the same row; it wins over a gesture. */
  private readonly poser = new PoseLayer();

  constructor(private clips: ClipInfo[], uniforms: NpcUniforms, private app: Appearance) {
    const g = buildHero();
    const mk = () => new THREE.InstancedBufferAttribute(new Float32Array(4), 4).setUsage(THREE.DynamicDrawUsage);
    this.animA = mk();
    this.animB = mk();
    const col0 = mk(), col1 = mk(), extra = mk();
    g.setAttribute('iAnimA', this.animA);
    g.setAttribute('iAnimB', this.animB);
    g.setAttribute('iCol0', col0);
    g.setAttribute('iCol1', col1);
    g.setAttribute('iExtra', extra);
    this.own = app;
    this.col0 = col0;
    this.col1 = col1;
    this.extra = extra;
    this.writeLook(app);
    const mat = makeNpcMaterial(uniforms, false);
    // fill light (cabin lights at night / a little outdoors at night): emissive on top of the pedestrian shading
    const base = mat.onBeforeCompile;
    mat.onBeforeCompile = (sh, r) => {
      base.call(mat, sh, r);
      sh.uniforms.uAvatarFill = this.fill;
      sh.fragmentShader = sh.fragmentShader
        .replace('void main() {', 'uniform float uAvatarFill;\nvoid main() {')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * uAvatarFill;');
    };
    mat.customProgramCacheKey = () => 'npc-skin-v2-avatar';
    const mesh = new THREE.InstancedMesh(g, mat, 1);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.customDepthMaterial = makeNpcDepthMaterial(uniforms, false);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.name = 'player-avatar';
    mesh.userData.noOriginShift = true; // the owner writes absolute matrices every frame
    mesh.visible = false;
    this.object = mesh;
    this.scl.makeScale(app.scale, app.scale, app.scale);
  }

  /** H06: wear another look (Kestrel walking a plane cabin), null = the player's own again. */
  setLook(app: Appearance | null): void {
    const a = app ?? this.own;
    if (a === this.app) return;
    this.app = a;
    this.writeLook(a);
    this.scl.makeScale(a.scale, a.scale, a.scale);
  }

  /** C02: the player's own look becomes `app` (the customizer); shown at once unless another look is worn (H06). */
  setOwnLook(app: Appearance): void {
    const wearingOwn = this.app === this.own;
    this.own = app;
    if (wearingOwn) {
      this.app = app;
      this.writeLook(app);
      this.scl.makeScale(app.scale, app.scale, app.scale);
    }
  }

  /** C02: cape lift 0 (hanging) … 1 (streaming); no-op without a cape. */
  setCape(k: number): void {
    const c = k > 0 ? Math.min(1, k) : 0;
    if (!((this.app.ext ?? 0) & (1 << EXT.cape)) || Math.abs(c - this.cape) < 0.004) return;
    this.cape = c;
    const ex = this.extra.array as Float32Array;
    ex[3] = npcExtraW(0, c, this.app.ext ?? 0);
    this.extra.needsUpdate = true;
  }

  private writeLook(app: Appearance): void {
    (this.col0.array as Float32Array).set([app.skin, app.top, app.bottom, app.shoes]);
    (this.col1.array as Float32Array).set([app.hair, app.acc, app.inner, app.flags]);
    (this.extra.array as Float32Array).set([0, 0, app.shape, npcExtraW(0, this.cape, app.ext ?? 0)]);
    this.col0.needsUpdate = true;
    this.col1.needsUpdate = true;
    this.extra.needsUpdate = true;
  }

  /** C03: the look (the player's ragdoll wears it) and the current clip frame (the ragdoll starts from it). */
  get appearance(): Appearance {
    return this.app;
  }
  get clipId(): number {
    return this.clipA;
  }
  get clipTime(): number {
    return this.tA;
  }

  get visible(): boolean {
    return this.object.visible;
  }
  set visible(v: boolean) {
    this.object.visible = v;
  }

  get clipDone(): boolean {
    const c = this.clips[this.clipA];
    return !c.loop && this.tA >= c.duration;
  }

  play(name: string, fade = 0.2, rate = 1, restart = false): void {
    const id = (CLIP as Record<string, number>)[name];
    if (id === undefined) return;
    if (this.clipA === id && !restart) {
      this.rateA = rate;
      return;
    }
    if (fade <= 0) {
      this.wB = 0;
    } else if (this.wB < 0.5) {
      this.clipB = this.clipA;
      this.tB = this.tA;
      this.rateB = this.rateA;
      this.wB = 1;
    }
    this.fadeRate = fade > 0 ? 1 / fade : 1e6;
    this.clipA = id;
    this.tA = 0;
    this.rateA = rate;
  }

  /** ASK-T2 rewind scrub: the current clip shows time t (any crossfade dropped). */
  scrubClip(t: number): void {
    if (!Number.isFinite(t)) return;
    this.tA = t;
    this.wB = 0;
  }

  /** FR-0002: play a gesture over the current clip (needs the characters feature: it uploads the live rows). Seconds it lasts. */
  gesture(name: GestureName, seconds = 0): number {
    return this.layer.start(name, seconds);
  }
  stopGesture(now = false): void {
    this.layer.stop(now);
    if (now) this.dropRow();
  }
  get gesturing(): boolean {
    return this.layer.active;
  }
  /** Where it points / looks, degrees from the body (yaw + = left, pitch + = up); NaN = the gesture's own default. */
  aimGesture(yawDeg: number, pitchDeg: number): void {
    this.layer.yaw = yawDeg;
    this.layer.pitch = pitchDeg;
  }
  /** FR-0004: pose the whole body by a function until null (fades out; now = at once). */
  setPose(fn: PoseFn | null, now = false): void {
    if (fn) this.layer.stop(true);
    if (now && !fn) {
      this.poser.clear();
      this.dropRow();
    } else this.poser.set(fn);
  }
  private dropRow(): void {
    if (this.row < 0) return;
    peekNpcSkin()?.live.release(this.row);
    this.row = -1;
  }

  setFill(level: number): void {
    this.fill.value = level;
  }

  setMatrix(m: THREE.Matrix4): void {
    this.m.multiplyMatrices(m, this.scl);
    this.object.setMatrixAt(0, this.m);
    this.object.instanceMatrix.needsUpdate = true;
  }

  update(dt: number): void {
    this.tA += dt * this.rateA;
    this.tB += dt * this.rateB;
    this.wB = Math.max(0, this.wB - dt * this.fadeRate);
    const a = this.animA.array as Float32Array;
    const b = this.animB.array as Float32Array;
    this.rows(this.clipA, this.tA, a);
    a[3] = this.wB;
    this.rows(this.wB > 0.002 ? this.clipB : this.clipA, this.wB > 0.002 ? this.tB : this.tA, b);
    b[3] = 1; // fully faded in
    const posed = this.poser.active;
    if (posed || this.layer.active) {
      const skin = peekNpcSkin();
      const world = posed ? this.poser.evaluate(this.clipA, this.tA, dt) : this.layer.evaluate(this.clipA, this.tA, this.clipB, this.tB, this.wB, dt);
      if (world && skin && this.row < 0) this.row = skin.live.acquire();
      if (world && skin && this.row >= 0) {
        skin.live.write(this.row, world);
        a[0] = -(this.row + 1);
        a[1] = a[2] = a[3] = 0;
      } else if (!world) this.dropRow();
      if (posed && !this.poser.active) this.dropRow(); // faded out: the clip again from the next frame
    }
    this.animA.needsUpdate = true;
    this.animB.needsUpdate = true;
  }

  private rows(clip: number, t: number, out: Float32Array): void {
    const c = this.clips[clip];
    let f = t * c.fps;
    let i0: number, i1: number, fr: number;
    if (c.loop) {
      f %= c.frames;
      if (f < 0) f += c.frames;
      i0 = Math.floor(f);
      fr = f - i0;
      i1 = (i0 + 1) % c.frames;
    } else {
      const max = c.frames - 1;
      if (f >= max) {
        i0 = i1 = max;
        fr = 0;
      } else {
        if (f < 0) f = 0;
        i0 = Math.floor(f);
        i1 = i0 + 1;
        fr = f - i0;
      }
    }
    out[0] = c.start + i0;
    out[1] = c.start + i1;
    out[2] = fr;
  }

  dispose(): void {
    this.dropRow();
    this.object.geometry.dispose();
    (this.object.material as THREE.Material).dispose();
    this.object.customDepthMaterial?.dispose();
    this.object.removeFromParent();
    this.object.dispose();
  }
}
