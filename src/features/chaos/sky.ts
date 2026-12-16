import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { CC } from './config';

/** TODO(W07): sky overrides (pushSkyOverride with a registered 'apocalypse' preset, E08 registers it). */
interface EnvSkyLike {
  pushSkyOverride?(id: string, weight: number, fadeS: number): unknown;
  releaseSkyOverride?(h: unknown, fadeS: number): void;
  hasSkyPreset?(id: string): boolean;
}

const SKY = {
  zenith: new THREE.Color('#240504'),
  skyMid: new THREE.Color('#7c1607'),
  horizon: new THREE.Color('#ff5a1c'),
  ground: new THREE.Color('#3a0e08'),
  glow: new THREE.Color('#ff9a3a'),
  cloudLit: new THREE.Color('#ff7a3e'),
  cloudShade: new THREE.Color('#3e0c0a'),
};
/** Absolute haze target (linear-space lerps toward a hue-preserving bright colour read as salmon pink). */
const FOG = new THREE.Color('#8e3416');
const HUE = {
  fog: new THREE.Color('#b0461f'),
  hemiSky: new THREE.Color('#ff6e3e'),
  hemiGround: new THREE.Color('#5a1a12'),
  sun: new THREE.Color('#ff6424'),
};
const _c = new THREE.Color();

const lum = (c: THREE.Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/** Shift a colour's hue toward `to` keeping its brightness (lights, fog: the scene keeps its exposure). */
function hueShift(c: THREE.Color, to: THREE.Color, w: number, gain = 1): void {
  const l = lum(c);
  const lt = lum(to) || 1;
  _c.copy(to).multiplyScalar((l / lt) * gain);
  c.lerp(_c, w);
}

/**
 * F06 Apocalypse mood: the sky goes red. With W07 (sky overrides) it pushes the 'apocalypse' preset; until then it
 * tints what Environment wrote THIS frame (the chaos director updates after env in the sim order, so the tint is
 * applied once per env write, never compounded): sky gradient, clouds, fog, hemisphere light, sun colour and the
 * shader globals. 0 draw calls, no material changes. Smoothly in and out (τ 2.5 s).
 */
export class ApocalypseSky {
  k = 0;
  private hemi: THREE.HemisphereLight | null = null;
  private hemiLooked = false;
  private handle: unknown = null;

  constructor(private ctx: GameContext) {}

  /** Call from the director's update (after env). target 0..1. */
  update(target: number, realDt: number): void {
    const { ctx } = this;
    this.k += (target - this.k) * (1 - Math.exp(-realDt / 2.5));
    if (target === 0 && this.k < 0.004) this.k = 0;
    const env = ctx.env as unknown as EnvSkyLike;
    // W07 path: a registered preset does it properly (light direction, precip, palette mix)
    if (env.pushSkyOverride && env.hasSkyPreset?.('apocalypse')) {
      if (target > 0 && !this.handle) {
        try {
          this.handle = env.pushSkyOverride('apocalypse', 1, 3) ?? null;
        } catch {
          this.handle = null;
        }
      } else if (target === 0 && this.handle) this.release();
      if (this.handle) return;
    }
    // colours are linear: reach the full target at k ≈ 0.85 (a partial linear lerp still reads pastel)
    const w = Math.min(1, this.k * 1.18) * Math.max(0, Math.min(1, CC.skyTint));
    if (w <= 0.001) return;
    const day = 0.3 + 0.7 * (1 - Math.max(0, Math.min(1, ctx.env.nightFactor)));
    const U = SKY_UNIFORMS;
    U.uZenith.value.lerp(_c.copy(SKY.zenith).multiplyScalar(day), w);
    U.uSkyMid.value.lerp(_c.copy(SKY.skyMid).multiplyScalar(day), w);
    U.uHorizon.value.lerp(_c.copy(SKY.horizon).multiplyScalar(day), w);
    U.uSkyGround.value.lerp(_c.copy(SKY.ground).multiplyScalar(day), w);
    U.uGlow.value.lerp(SKY.glow, w);
    U.uCloudLit.value.lerp(_c.copy(SKY.cloudLit).multiplyScalar(day), w);
    U.uCloudShade.value.lerp(_c.copy(SKY.cloudShade).multiplyScalar(day), w);
    hueShift(U.uSunLight.value, HUE.sun, w * 0.85);
    hueShift(U.uAmbient.value, HUE.hemiSky, w * 0.9, 0.85);
    hueShift(U.uAmbientGround.value, HUE.hemiGround, w * 0.9, 0.85);
    const scene = ctx.engine.scene;
    _c.copy(FOG).multiplyScalar(day);
    const fog = scene.fog as { color?: THREE.Color } | null;
    if (fog?.color) fog.color.lerp(_c, w * 0.9);
    GLOBAL_UNIFORMS.uFogColor.value.lerp(_c, w * 0.9);
    const bg = scene.background as THREE.Color | null;
    if (bg && (bg as THREE.Color).isColor) bg.copy(U.uHorizon.value);
    hueShift(ctx.env.sun.color, HUE.sun, w * 0.8);
    hueShift(GLOBAL_UNIFORMS.uSunColor.value, HUE.sun, w * 0.8);
    const hemi = this.findHemi();
    if (hemi) {
      hueShift(hemi.color, HUE.hemiSky, w * 0.9, 0.85);
      hueShift(hemi.groundColor, HUE.hemiGround, w * 0.9, 0.85);
    }
    // the blue image-based light would keep the scene cool: dim it, and a touch less exposure (smoke-dark day)
    scene.environmentIntensity *= 1 - 0.4 * w;
    ctx.engine.renderer.toneMappingExposure *= 1 - 0.1 * w;
  }

  private findHemi(): THREE.HemisphereLight | null {
    if (this.hemiLooked) return this.hemi;
    this.hemiLooked = true;
    const own = (this.ctx.env as unknown as { hemi?: unknown }).hemi;
    if (own instanceof THREE.HemisphereLight) this.hemi = own;
    else this.ctx.engine.scene.traverse((o) => {
      if (!this.hemi && o instanceof THREE.HemisphereLight) this.hemi = o;
    });
    return this.hemi;
  }

  private release(): void {
    if (!this.handle) return;
    try {
      (this.ctx.env as unknown as EnvSkyLike).releaseSkyOverride?.(this.handle, 4);
    } catch {
      /* env */
    }
    this.handle = null;
  }

  dispose(): void {
    this.release();
  }
}
