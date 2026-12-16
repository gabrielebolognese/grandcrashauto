import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { EXT, type Appearance } from '../../npc/appearance';
import { makeNpcAuraMaterial, makeNpcAuraUniforms, type NpcAuraUniforms } from '../../npc/material';
import type { CharacterHandle, CharacterShell } from '../characters/types';
import { CZ } from './config';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _eye = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _v = new THREE.Vector3();
const CAPE = 1 << EXT.cape;

/** Where the editor panel sits: the preview is framed in the free part of the screen. */
export type PreviewLayout = 'side' | 'sheet';

/**
 * C02 · the editor's live preview: ONE C01 pooled character (+0–1 draw call: it shares the pool's LOD meshes) a few
 * metres in front of you, turning on a turntable until you drag it, and a camera override (F03) framing it in the
 * free part of the screen (right of the side panel on desktop, the top half above the phone's bottom sheet). Its
 * clips run in REAL time (the world behind is slowed). The crash test borrows the camera through `shot`.
 */
export class Preview {
  handle: CharacterHandle | null = null;
  /** Feet, LOCAL. */
  readonly pos = new THREE.Vector3();
  yaw = 0;
  /** Camera azimuth: it looks along (sin camYaw, 0, cos camYaw). */
  camYaw = 0;
  camPitch = 0.08;
  zoom = CZ.zoomStart;
  air = false;
  spinning = true;
  layout: PreviewLayout = 'side';
  /** Crash test: a camera pose to blend to (null = the orbit). */
  shot: { eye: THREE.Vector3; target: THREE.Vector3; fov: number } | null = null;
  private shotK = 0;
  private gust = 0;
  private t = 0;
  private clip = 'idle';
  /** A one-shot reaction (cheer after a roll, wave on save) for this many real seconds. */
  private reactClip = '';
  private reactT = 0;
  // ── the aura preview (Aura tab): the C01 shell drawn with H04's aura material (+1 draw call while shown) ──
  private shell: CharacterShell | null = null;
  private auraMat: THREE.ShaderMaterial | null = null;
  private auraU: NpcAuraUniforms | null = null;
  private auraOn = false;
  private readonly auraCol = new THREE.Color();
  private readonly chest = new THREE.Vector3();
  private readonly ov: CameraOverride;

  constructor(private ctx: GameContext) {
    const self = this;
    this.ov = {
      owner: 'customizer',
      blendIn: 0.55,
      blendOut: 0.5,
      shake: true,
      cancellable: false,
      pose(dt: number, out: CameraOverridePose): boolean {
        return self.pose(dt, out);
      },
      pivot: () => this.chest,
    };
  }

  /** Spawn the preview in front of the camera (on the ground, or hovering when you are up in the air). */
  start(look: Appearance): boolean {
    const ctx = this.ctx;
    const chars = ctx.characters;
    if (!chars) return false;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_v);
    _v.y = 0;
    if (_v.lengthSq() < 1e-6) _v.set(0, 0, 1);
    _v.normalize();
    this.camYaw = Math.atan2(_v.x, _v.z);
    const focus = ctx.control?.active?.focus ?? cam.position;
    const fy = focus.y;
    const g0 = this.ground(focus.x, focus.z);
    this.pos.set(focus.x + _v.x * CZ.previewAhead, 0, focus.z + _v.z * CZ.previewAhead);
    const g = this.ground(this.pos.x, this.pos.z);
    this.air = !Number.isFinite(g0) || fy - g0 > 3 || !Number.isFinite(g) || Math.abs(g - g0) > 6;
    this.pos.y = this.air ? fy - 1 : g;
    this.yaw = this.camYaw + Math.PI;
    this.zoom = CZ.zoomStart;
    this.camPitch = 0.08;
    this.spinning = true;
    this.shot = null;
    this.shotK = 0;
    this.clip = this.air ? 'hover' : 'idle';
    try {
      this.handle = chars.create({ look, shadow: true, rubberneck: false, clip: this.clip });
    } catch {
      this.handle = null;
      return false;
    }
    this.handle.setPose(this.pos.x, this.pos.y, this.pos.z, this.yaw);
    this.gust = (look.ext ?? 0) & CAPE ? 0.9 : 0;
    ctx.cameraRig.setOverride?.(this.ov);
    return true;
  }

  private ground(x: number, z: number): number {
    try {
      return this.ctx.world.groundHeightAt(x, z);
    } catch {
      return NaN;
    }
  }

  setLook(look: Appearance): void {
    this.handle?.setLook?.(look);
  }

  /** The cape catches a gust (it was just put on, a roll landed). */
  gustNow(k = 0.9): void {
    this.gust = Math.max(this.gust, k);
  }

  play(clip: string): void {
    this.clip = clip;
    this.reactT = 0;
  }

  /** A short reaction clip, then back to the stance. */
  react(clip: string, seconds: number): void {
    this.reactClip = clip;
    this.reactT = seconds;
  }

  /** Show / hide the aura (sRGB hex) around the preview. */
  setAura(on: boolean, hex: number): void {
    this.auraOn = on;
    if (!on) return;
    this.auraCol.setHex(hex);
    if (this.shell) return;
    const chars = this.ctx.characters;
    if (!chars?.shell || !chars.uniforms) return;
    try {
      this.auraU = makeNpcAuraUniforms();
      this.auraMat = makeNpcAuraMaterial(chars.uniforms, this.auraU);
      this.shell = chars.shell(this.auraMat);
      warmMaterials(this.ctx, [{ material: this.auraMat, instanced: true, geometry: this.shell.mesh.geometry }]);
    } catch {
      this.shell = null;
    }
  }

  drag(dx: number, dy: number): void {
    this.spinning = false;
    this.yaw += dx * CZ.dragYaw;
    this.camPitch = Math.max(-0.25, Math.min(0.6, this.camPitch + dy * 0.004));
  }

  zoomBy(k: number): void {
    this.zoom = Math.max(CZ.zoomMin, Math.min(CZ.zoomMax, this.zoom * k));
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    if (this.shot) {
      this.shot.eye.x -= dx;
      this.shot.eye.z -= dz;
      this.shot.target.x -= dx;
      this.shot.target.z -= dz;
    }
  }

  /** Real-time step: turntable, clip at real speed, the cape's breeze. */
  update(realDt: number, visible: boolean): void {
    const h = this.handle;
    if (!h?.alive) return;
    this.t += realDt;
    if (this.spinning) this.yaw += CZ.spin * realDt;
    h.visible = visible;
    h.setPose(this.pos.x, this.pos.y, this.pos.z, this.yaw);
    const ts = Math.max(0.02, this.ctx.engine.timeScale);
    if (this.reactT > 0) this.reactT -= realDt;
    h.play(this.reactT > 0 ? this.reactClip : this.clip, 0.25, 1 / ts);
    // aura: flames lick up around the body, breathing
    if (this.shell) {
      const on = this.auraOn && h.visible;
      this.shell.target = on ? h : null;
      const u = this.auraU!;
      u.uAura.value.set(this.auraCol.r * 1.3, this.auraCol.g * 1.3, this.auraCol.b * 1.3, on ? 0.8 + 0.15 * Math.sin(this.t * 3.1) : 0);
      u.uAuraT.value.set(this.t, 1.6, 0.06, 0.2);
      u.uAuraDir.value.set(0, 1, 0);
    }
    this.gust = Math.max(0, this.gust - realDt * 0.7);
    h.setCape?.(0.16 + 0.1 * Math.sin(this.t * 0.8) + 0.06 * Math.sin(this.t * 2.3) + this.gust);
    h.setHeadLook(null);
    this.shotK += ((this.shot ? 1 : 0) - this.shotK) * Math.min(1, realDt * 3.5);
  }

  private pose(_dt: number, out: CameraOverridePose): boolean {
    const s = this.handle?.appearance.scale ?? 1;
    this.chest.set(this.pos.x, this.pos.y + 1.12 * s, this.pos.z);
    const fx = Math.sin(this.camYaw), fz = Math.cos(this.camYaw);
    const z = this.zoom * (0.75 + 0.25 * s);
    const cp = Math.cos(this.camPitch), sp = Math.sin(this.camPitch);
    _eye.set(this.chest.x - fx * z * cp, this.chest.y + z * sp + 0.15, this.chest.z - fz * z * cp);
    // frame the subject in the free part of the screen: right of the side panel / above the bottom sheet
    const fov = 40;
    const tv = Math.tan((fov * Math.PI) / 360);
    const aspect = Math.max(0.5, this.ctx.engine.camera.aspect || 1.6);
    _tgt.copy(this.chest);
    if (this.layout === 'side') {
      const k = 0.32 * z * tv * aspect;
      _tgt.x += fz * k; // right = (-cos yaw, 0, sin yaw) → the target moves LEFT so the body sits right of centre
      _tgt.z -= fx * k;
    } else _tgt.y -= 0.42 * z * tv;
    if (this.shot && this.shotK > 0.001) {
      _eye.lerp(this.shot.eye, this.shotK);
      _tgt.lerp(this.shot.target, this.shotK);
    }
    out.pos.copy(_eye);
    _m.lookAt(_eye, _tgt, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.shot ? fov + (this.shot.fov - fov) * this.shotK : fov;
    return true;
  }

  dispose(): void {
    const rig = this.ctx.cameraRig;
    if (rig.override === this.ov) rig.setOverride?.(null, 0.5);
    if (this.shell) this.shell.target = null;
    this.auraOn = false;
    this.handle?.dispose();
    this.handle = null;
    this.shot = null;
    this.reactT = 0;
  }

  /** Feature unload: the aura shell and its material too (kept across editor sessions otherwise). */
  destroy(): void {
    this.dispose();
    this.shell?.dispose();
    this.auraMat?.dispose();
    this.shell = null;
    this.auraMat = null;
  }
}
