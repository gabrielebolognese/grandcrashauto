import * as THREE from 'three';

/**
 * Rain & snow (SPEC-PART3 §6): one instanced draw of camera-facing streaks living in a box around the camera.
 * Particles are world-anchored (absolute coords incl. the floating origin) and wrap inside the box, so driving
 * through rain looks right; streaks stretch along the velocity relative to the camera (fast driving slants them).
 * Each particle is rain or snow by a per-particle threshold → mixed precipitation around the snow line.
 */

// T4 hook (B24): rain falls UP in the Upside-down lands (src/features/biome-upsidedown writes 0..1 = its weight here)
export const PRECIP_UNIFORMS = { uRainUp: { value: 0 } };

const VERT = /* glsl */ `
uniform float uRainUp;
attribute vec4 aOff;
uniform vec3 uBox;
uniform vec3 uCamMod;   // absolute camera position mod box (CPU, double precision)
uniform vec3 uWind;
uniform vec3 uCamVel;
uniform float uTime;    // wrapped
uniform float uSnowFrac;
uniform float uStreak;
uniform float uGroundY;  // ground height under the camera (splashes)
uniform float uSplash;   // 0/1
uniform float uDust;     // G10: share of the particles that are blowing dust (sandstorm)
uniform float uDustStreak;
uniform float uHail;      // G10 (T2): share of the rain that falls as hail
uniform float uHailBounce;
varying float vAlpha;
varying vec2 vUv;
varying float vSnow;
varying float vSplash;
void main() {
  float isDust = step(fract(aOff.w * 3.97 + aOff.x * 0.31), uDust);
  float isSnow = step(fract(aOff.w * 7.31), uSnowFrac) * (1.0 - isDust);
  float isHail = step(fract(aOff.w * 5.13 + aOff.z * 0.7), uHail) * (1.0 - isSnow) * (1.0 - isDust);
  float speed = mix(mix(10.0 + aOff.w * 3.5, 1.2 + aOff.w * 0.7, isSnow), 17.0 + aOff.w * 7.0, isHail);
  vec3 vel = vec3(0.0, -speed * (1.0 - 2.0 * uRainUp * (1.0 - isSnow)), 0.0) + uWind * mix(0.85, 0.75, isSnow); // T4 hook (B24): × −1 = up
  // dust: rides the gale nearly flat (a little lift and sink per grain), faster near the ground in gusts
  vel = mix(vel, uWind * (1.05 + 0.35 * aOff.w) + vec3(0.0, (aOff.w - 0.5) * 1.6, 0.0), isDust);
  vec3 p = aOff.xyz * uBox + vel * uTime;
  p.xz += isSnow * vec2(sin(uTime * 1.3 + aOff.w * 40.0), cos(uTime * 1.07 + aOff.w * 31.0)) * 0.7;
  vec3 rel = mod(p - uCamMod, uBox) - 0.5 * uBox;
  vec3 centre = cameraPosition + rel;
  // G10 hail: a stone that went below the ground under the camera comes back up as a bounce (v0 3–6 m/s), skittering
  float hailHop = 0.0;
  if (isHail > 0.5 && uHailBounce > 0.5) {
    float below = uGroundY - centre.y;
    if (below > 0.0) {
      float t = below / speed;
      float v0 = 3.0 + 3.0 * fract(aOff.w * 11.0);
      float yb = v0 * t - 4.9 * t * t;
      hailHop = yb > 0.0 ? 1.0 : -1.0;
      centre.y = uGroundY + max(yb, 0.0) + 0.04;
      centre.xz += normalize(vec2(fract(aOff.x * 13.0) - 0.5, fract(aOff.z * 7.0) - 0.5) + 1e-3) * t * 1.6;
    }
  }
  vec3 rv = vel - uCamVel;
  float rl = length(rv);
  vec3 dir = rv / max(rl, 0.001);
  vec3 toCam = normalize(cameraPosition - centre);
  vec3 side = cross(dir, toCam);
  side = length(side) > 1e-3 ? normalize(side) : vec3(1.0, 0.0, 0.0);
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float len = mix(clamp(rl * uStreak, 0.35, 4.0), clamp(rl * uStreak * uDustStreak, 0.5, 7.0), isDust);
  float w = 0.028 + 0.016 * aOff.w + isDust * (0.03 + 0.05 * fract(aOff.w * 13.1));
  len = mix(len, clamp(rl * uStreak * 0.3, 0.14, 0.55), isHail);
  w = mix(w, 0.06 + 0.04 * fract(aOff.w * 3.3), isHail);
  vec3 wp;
  if (hailHop != 0.0 || isSnow > 0.5) {
    float s = hailHop != 0.0 ? (hailHop > 0.0 ? 0.07 + 0.04 * aOff.w : 0.0) : 0.1 + 0.08 * aOff.w;
    wp = centre + camRight * position.x * s + camUp * position.y * s;
  } else {
    wp = centre + side * position.x * w + dir * position.y * len;
  }
  vec3 e = abs(rel) / (0.5 * uBox);
  float edge = 1.0 - smoothstep(0.7, 1.0, max(max(e.x, e.y), e.z));
  vAlpha = edge * smoothstep(0.4, 1.6, length(rel));
  vUv = position.xy * 2.0;
  vSnow = isSnow + isDust * 2.0 + isHail * 3.0;
  vSplash = 0.0;
  // ~20 % of the rain drops are splash rings on the ground around the camera.
  float isSplash = step(0.8, aOff.w) * (1.0 - isSnow) * (1.0 - isDust) * (1.0 - isHail) * uSplash * step(uRainUp, 0.5); // T4 hook (B24)
  if (isSplash > 0.5) {
    float ph = fract(uTime * 1.9 + aOff.w * 37.0);
    float r = 0.05 + ph * 0.3;
    wp = vec3(centre.x, uGroundY + 0.04, centre.z) + vec3(position.x * r * 2.0, 0.0, position.y * r * 2.0);
    float hor = length(rel.xz) / (0.5 * uBox.x);
    vAlpha = (1.0 - smoothstep(0.55, 0.9, hor)) * (1.0 - ph) * (1.0 - smoothstep(6.0, 12.0, abs(cameraPosition.y - uGroundY)));
    vSplash = 1.0;
  }
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uRainColor;
uniform vec3 uSnowColor;
uniform vec3 uDustColor;
uniform float uOpacity;
varying float vAlpha;
varying vec2 vUv;
varying float vSnow;
varying float vSplash;
void main() {
  float a;
  vec3 c;
  if (vSplash > 0.5) {
    float l = length(vUv);
    a = smoothstep(0.55, 0.8, l) * (1.0 - smoothstep(0.85, 1.0, l)) * 1.6;
    c = uRainColor;
  } else if (vSnow > 2.5) {
    // G10 hail: small bright ice pellets
    a = (1.0 - smoothstep(0.25, 1.0, length(vUv * vec2(1.0, 0.8)))) * 2.4;
    c = mix(uSnowColor, vec3(0.86, 0.93, 1.0), 0.4);
  } else if (vSnow > 1.5) {
    // dust streak: soft, wide, warm
    a = (1.0 - abs(vUv.x)) * (1.0 - smoothstep(0.1, 1.0, abs(vUv.y))) * 1.7;
    c = uDustColor;
  } else if (vSnow > 0.5) {
    a = 1.0 - smoothstep(0.35, 1.0, length(vUv));
    c = uSnowColor;
  } else {
    a = (1.0 - abs(vUv.x)) * (1.0 - smoothstep(0.4, 1.0, abs(vUv.y)));
    c = uRainColor;
  }
  a *= vAlpha * uOpacity;
  if (a < 0.004) discard;
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Precip {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private mat: THREE.ShaderMaterial;
  private max = 0;
  private box = new THREE.Vector3(34, 22, 34);
  private lastCam = new THREE.Vector3();
  private camVel = new THREE.Vector3();
  private hasLast = false;

  constructor(maxCount: number) {
    this.geo = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    this.geo.index = quad.index;
    this.geo.setAttribute('position', quad.getAttribute('position'));
    this.max = 0;
    this.setMax(maxCount);
    this.mat = new THREE.ShaderMaterial({
      name: 'env.precip',
      uniforms: {
        uRainUp: PRECIP_UNIFORMS.uRainUp, // T4 hook (B24)
        uBox: { value: this.box },
        uCamMod: { value: new THREE.Vector3() },
        uWind: { value: new THREE.Vector3() },
        uCamVel: { value: this.camVel },
        uTime: { value: 0 },
        uSnowFrac: { value: 0 },
        uStreak: { value: 0.045 },
        uRainColor: { value: new THREE.Color(0.7, 0.75, 0.8) },
        uSnowColor: { value: new THREE.Color(1, 1, 1) },
        uOpacity: { value: 0.35 },
        uGroundY: { value: -1e4 },
        uSplash: { value: 0 },
        uDust: { value: 0 },
        uDustStreak: { value: 1.6 },
        uDustColor: { value: new THREE.Color(0.79, 0.54, 0.29) },
        uHail: { value: 0 },
        uHailBounce: { value: 1 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'env.precip';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 5;
    this.mesh.userData.noOriginShift = true;
    this.mesh.visible = false;
    this.mesh.userData.warmup = true; // hidden until needed: pre-compiled behind the loading bar
  }

  setMax(n: number): void {
    n = Math.max(16, Math.round(n));
    if (n === this.max) return;
    this.max = n;
    const off = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      off[i * 4] = Math.random();
      off[i * 4 + 1] = Math.random();
      off[i * 4 + 2] = Math.random();
      off[i * 4 + 3] = Math.random();
    }
    this.geo.setAttribute('aOff', new THREE.InstancedBufferAttribute(off, 4));
    this.geo.instanceCount = 0;
  }

  get triangleCount(): number {
    return this.mesh.visible ? this.geo.instanceCount * 2 : 0;
  }

  /**
   * @param amount 0..1 precipitation, snowFrac 0..1 share of snow, camAbs absolute camera position.
   */
  /** Splash rings on the ground (Medium/High), at this ground height under the camera. */
  setGround(y: number, enabled: boolean): void {
    this.mat.uniforms.uGroundY.value = y;
    this.mat.uniforms.uSplash.value = enabled ? 1 : 0;
  }

  /** G10 · share of the drawn particles that are blowing dust (0..1), its colour and streak length factor. */
  setDust(share: number, color: THREE.Color, streak: number): void {
    const u = this.mat.uniforms;
    u.uDust.value = THREE.MathUtils.clamp(share, 0, 1);
    u.uDustColor.value.copy(color);
    u.uDustStreak.value = streak;
  }

  /** G10 (T2) · share of the rain that falls as hail (0..1); bounce = stones hop off the ground (medium / high). */
  setHail(share: number, bounce: boolean): void {
    const u = this.mat.uniforms;
    u.uHail.value = THREE.MathUtils.clamp(share, 0, 1);
    u.uHailBounce.value = bounce ? 1 : 0;
  }

  update(realDt: number, time: number, camera: THREE.Camera, camAbs: THREE.Vector3, amount: number, snowFrac: number, wind: THREE.Vector3, rainColor: THREE.Color, snowColor: THREE.Color): void {
    const n = Math.round(this.max * THREE.MathUtils.clamp(amount, 0, 1));
    this.mesh.visible = n > 8;
    // Camera velocity (absolute, so origin shifts don't spike it).
    if (this.hasLast && realDt > 1e-4) {
      const k = 1 - Math.exp(-realDt * 8);
      const vx = (camAbs.x - this.lastCam.x) / realDt, vy = (camAbs.y - this.lastCam.y) / realDt, vz = (camAbs.z - this.lastCam.z) / realDt;
      if (Math.abs(vx) + Math.abs(vy) + Math.abs(vz) < 600) {
        this.camVel.x += (vx - this.camVel.x) * k;
        this.camVel.y += (vy - this.camVel.y) * k;
        this.camVel.z += (vz - this.camVel.z) * k;
      }
    }
    this.lastCam.copy(camAbs);
    this.hasLast = true;
    if (!this.mesh.visible) return;
    this.geo.instanceCount = n;
    const u = this.mat.uniforms;
    this.setCamAbs(camAbs.x, camAbs.y, camAbs.z);
    u.uTime.value = time % 600;
    u.uWind.value.copy(wind);
    u.uSnowFrac.value = snowFrac;
    u.uRainColor.value.copy(rainColor);
    u.uSnowColor.value.copy(snowColor);
    u.uOpacity.value = 0.22 + 0.2 * amount;
    void camera;
  }

  /** Wrap the drop box around this ABSOLUTE camera position (the shader centres it on `cameraPosition`). */
  setCamAbs(x: number, y: number, z: number): void {
    const b = this.box;
    (this.mat.uniforms.uCamMod.value as THREE.Vector3).set(((x % b.x) + b.x) % b.x, ((y % b.y) + b.y) % b.y, ((z % b.z) + b.z) % b.z);
  }

  /**
   * T2-N02 PiP: re-wrap the volume for another camera (`ox/oz` = floating-origin offset). Ground splash rings are
   * measured under the main camera: off for an inset camera, back on when `main` is true.
   */
  follow(cam: THREE.Camera, ox: number, oz: number, main: boolean): void {
    this.setCamAbs(cam.position.x + ox, cam.position.y, cam.position.z + oz);
    const u = this.mat.uniforms;
    if (!main) {
      if (!this.insetSplash) { this.insetSplash = true; this.splashSaved = u.uSplash.value as number; }
      u.uSplash.value = 0;
    } else if (this.insetSplash) {
      this.insetSplash = false;
      u.uSplash.value = this.splashSaved;
    }
  }
  private insetSplash = false;
  private splashSaved = 0;

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}
