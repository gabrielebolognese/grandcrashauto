import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { addUpdateRange, setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import { Army, MODE, ST } from './Army';
import { CLASH } from './config';

/**
 * T8-N12 · drawing two armies in two draw calls (the Human Tide's renderer, T8-N07, re-cut for soldiers):
 *  - FAR: a camera-facing quad per soldier whose fragment shader cuts the silhouette: helmet + crest, armour, a shield
 *    on the arm (tower shield / round / none for archers), the spear up, and for cavalry a galloping horse under the
 *    rider (a wider quad). Lying, flying, fleeing and cheering cuts too. Theme silhouettes: robots (box heads, antenna),
 *    toys (wind-up keys), bones (skeletons), snow (snowmen in top hats).
 *  - NEAR: the K nearest are ~20-box soldiers with procedural poses (march, shield-bang on the war drum, fight, draw
 *    the bow, fall, flee, tumble, cheer) and real horses.
 * 12 floats per soldier: x z vx vz · t0 y vy mode(+soot) · yaw code+seed born end, where code = side + 2 × unit.
 * The GPU extrapolates p(t) = p0 + v (t − t0) (+ gravity while flying); LOCAL coordinates, meshes noOriginShift.
 */

const STRIDE = 12;
const BLOCK = 128;

export const THEMES = ['legion', 'robots', 'toys', 'bones', 'snow'] as const;
export type ClashTheme = (typeof THEMES)[number];

const COMMON_PARS = /* glsl */ `
attribute vec4 iA;
attribute vec4 iB;
attribute vec4 iC;
uniform float uTT;
uniform vec2 uBang;
uniform float uTheme;
uniform float uTruce;
uniform vec3 uArm[2];
uniform vec3 uTrim[2];
uniform vec3 uMetal[2];
uniform vec3 uShield[2];
uniform vec3 uSkinC[3];
uniform vec3 uHorse[3];
float tHash(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
vec3 tRotX(vec3 p, vec3 piv, float a) {
  vec3 q = p - piv;
  float c = cos(a), s = sin(a);
  return vec3(q.x, q.y * c - q.z * s, q.y * s + q.z * c) + piv;
}
vec3 tRotZ(vec3 p, vec3 piv, float a) {
  vec3 q = p - piv;
  float c = cos(a), s = sin(a);
  return vec3(q.x * c - q.y * s, q.x * s + q.y * c, q.z) + piv;
}
vec3 tP; float tYaw; float tScale; float tSpd; float tAge; float tSeed; float tSoot; int tM; int tSide; int tUnit; int tTheme;
const vec3 T_CHAR = vec3(0.07, 0.065, 0.06);
void clashEval() {
  float m = iB.w;
  tM = int(m);
  tSoot = fract(m) * 1.111;
  float fly = tM == 7 ? 1.0 : 0.0;
  tAge = clamp(uTT - iB.x, 0.0, fly > 0.5 ? 4.0 : 0.7);
  tP = vec3(iA.x + iA.z * tAge, iB.y + iB.z * tAge - fly * 4.9 * tAge * tAge, iA.y + iA.w * tAge);
  tSpd = length(iA.zw);
  tYaw = (tSpd > 0.3 && (tM == 1 || tM == 6)) ? atan(iA.z, iA.w) : iC.x;
  float code = floor(iC.y);
  tSeed = iC.y - code;
  tSide = int(mod(code, 2.0));
  tUnit = int(code * 0.5 + 0.01);
  tTheme = int(uTheme + 0.5);
  tScale = (0.94 + 0.12 * tHash(tSeed * 91.0)) * clamp((uTT - iC.z) * 2.0, 0.0, 1.0);
  if (iC.w > 0.0) tScale *= clamp((iC.w - uTT) * 0.7, 0.0, 1.0);
  if (tM == 0) tScale = 0.0;
}
// the palette of a tone (0 skin · 1 armour · 2 trim · 3 metal · 4 wood · 5 horse · 6 shield), by theme
vec3 clashTone(int t) {
  int s = tSide;
  vec3 skin = uSkinC[int(tHash(tSeed * 31.0 + 1.0) * 2.99)];
  vec3 arm = uArm[s];
  vec3 trim = uTrim[s];
  vec3 metal = uMetal[s];
  vec3 shield = uShield[s];
  if (uTruce > 0.5 && tHash(tSeed * 57.0) < 0.5) shield = mix(uShield[0], uShield[1], step(0.5, tHash(tSeed * 13.0)));
  if (tTheme == 1) { skin = vec3(0.6, 0.64, 0.68); metal = vec3(0.32, 0.35, 0.4); }
  else if (tTheme == 2) { skin = vec3(1.0, 0.82, 0.66); metal = vec3(0.95, 0.75, 0.25); arm = arm * 1.15; }
  else if (tTheme == 3) { skin = vec3(0.9, 0.86, 0.76); arm = mix(vec3(0.24, 0.21, 0.19), arm, 0.35); metal = mix(metal, vec3(0.5), 0.5); }
  else if (tTheme == 4) { skin = vec3(0.95, 0.97, 1.0); arm = skin; metal = vec3(0.06, 0.06, 0.07); }
  if (t == 0) return skin;
  if (t == 1) return arm;
  if (t == 2) return tTheme == 4 ? trim * 1.3 : trim;
  if (t == 3) return metal;
  if (t == 4) return tTheme == 4 ? vec3(0.35, 0.22, 0.12) : vec3(0.42, 0.29, 0.17);
  if (t == 5) return uHorse[int(tHash(tSeed * 47.0) * 2.99)];
  return shield;
}
`;

// ───────────────────────────── NEAR: box soldiers ─────────────────────────────
const NEAR_PARS = COMMON_PARS + /* glsl */ `
attribute float aPart;
attribute float aTone;
varying vec3 vWCol;
vec3 wPos;
`;

const NEAR_POSE = /* glsl */ `
{
  clashEval();
  vec3 L = position;
  int part = int(aPart + 0.5);
  bool cav = tUnit == 3 && tM != 5 && tM != 7;
  bool horse = part >= 9;
  float ph = uTT * (2.0 + tSpd * (cav ? 0.9 : 2.2)) + tSeed * 40.0;
  float bang = tM == 2 ? uBang[tSide] : 0.0;
  if (horse && !cav) L = vec3(0.0);
  if (part == 6 && (tUnit == 2 || tM == 6 || tM == 5 || tM == 7 || tTheme == 4)) L = vec3(0.0);
  // shield size by unit (tower / medium / small)
  if (part == 6) {
    float k = tUnit == 0 ? 1.0 : tUnit == 1 ? 0.72 : 0.58;
    L = (L - vec3(0.3, 1.05, 0.2)) * vec3(k, k, 1.0) + vec3(0.3, 1.05 + (1.0 - k) * 0.15, 0.2);
    if (tM == 3) L = tRotX(L, vec3(0.0, 1.2, 0.0), -0.25);
  }
  // weapons: spear (full), sword (shield infantry), lance (cavalry), bow (archers, left hand)
  if (part == 7) {
    if (tUnit == 0) L.y = 0.81 + (L.y - 0.81) * 0.34;
    else if (tUnit == 2) { L.y = 0.81 + (L.y - 0.81) * 0.5; L.x = -L.x; L.z += 0.06; }
    else if (cav && tM == 1) L = tRotX(L, vec3(0.0, 0.81, 0.0), 1.25);
  }
  // themes: robot box heads + antenna, toys' wind-up key, bones' narrow ribs, snowmen's top hats
  if (tTheme == 1) {
    if (part == 1) L = (L - vec3(0.0, 1.62, 0.0)) * 1.4 + vec3(0.0, 1.66, 0.0);
    if (part == 8) L = (L - vec3(0.0, 1.76, 0.0)) * vec3(0.35, 2.4, 0.35) + vec3(0.0, 1.86, 0.0);
  } else if (tTheme == 2 && part == 8) {
    // the wind-up key on the back, turning
    L = (L - vec3(0.0, 1.82, 0.0)) * vec3(1.0, 1.4, 0.5);
    L = vec3(L.z, L.y, -L.x) + vec3(0.0, 1.22, -0.3);
    L = tRotZ(L, vec3(0.0, 1.22, -0.3), uTT * 4.0 + tSeed * 6.0);
  } else if (tTheme == 3 && part == 0) {
    L.x *= 0.62;
  } else if (tTheme == 4) {
    if (part == 8) L = (L - vec3(0.0, 1.7, 0.0)) * vec3(0.85, 2.6, 0.85) + vec3(0.0, 1.72, 0.0);
    if (part == 0 || part == 1) L = (L - vec3(0.0, 1.2, 0.0)) * vec3(1.25, 1.0, 1.25) + vec3(0.0, 1.2, 0.0);
  }
  float sw = 0.0;
  if (tM == 1 || tM == 6) sw = sin(ph) * clamp(tSpd * 0.2, 0.15, 0.9);
  else if (tM == 3) sw = sin(ph * 0.5) * 0.2;
  else if (tM == 7) sw = sin(uTT * 7.0 + tSeed * 17.0) * 0.6;
  // legs (hips); a rider straddles
  if (part == 2 || part == 3) {
    if (cav && tM != 7 && tM != 5) L = tRotZ(L, vec3(0.0, 0.92, 0.0), part == 2 ? 0.55 : -0.55);
    else L = tRotX(L, vec3(0.0, 0.92, 0.0), part == 2 ? sw : -sw);
  }
  // arms (shoulders) + what they hold
  bool leftArm = part == 4 || (part == 7 && tUnit == 2);
  bool rightArm = part == 5 || (part == 7 && tUnit != 2);
  if (leftArm || rightArm) {
    float a = rightArm ? sw * 1.1 : -sw * 1.1;
    if (tM == 2) a = rightArm ? (tUnit == 1 ? -0.15 * bang : -0.35 - 1.5 * bang) : -0.55;
    else if (tM == 3) a = rightArm ? -2.2 + sin(uTT * 9.0 + tSeed * 20.0) * 1.1 : -0.9;
    else if (tM == 4) a = rightArm ? -1.75 + 0.2 * sin(uTT * 2.0 + tSeed * 9.0) : -2.1;
    else if (tM == 6 || tM == 7) a = -2.6 + sin(uTT * 11.0 + tSeed * 20.0 + aPart * 1.9) * 0.5;
    else if (tM == 8) a = -2.8 + sin(uTT * 8.0 + tSeed * 20.0 + aPart * 1.9) * 0.4;
    else if (tM == 5) a = -0.4;
    else if (cav && tM == 1) a = rightArm ? -0.6 : -0.9;
    L = tRotX(L, vec3(0.0, 1.42, 0.0), a);
  }
  // horse legs gallop
  if (part >= 10 && part <= 13) {
    float g = clamp(tSpd * 0.12, 0.0, 1.0);
    float o = part == 10 ? 0.0 : part == 11 ? 1.3 : part == 12 ? 3.4 : 4.6;
    float hz = part <= 11 ? 0.6 : -0.45;
    L = tRotX(L, vec3(0.0, 1.0, hz), sin(uTT * (3.0 + tSpd * 0.6) + o + tSeed * 30.0) * 0.7 * g);
  }
  if (cav && !horse) L.y += 1.02;
  if (cav && tM == 1) L.y += abs(sin(uTT * (3.0 + tSpd * 0.6) + tSeed * 30.0)) * 0.08;
  float lean = tM == 1 ? clamp(tSpd * 0.03, 0.0, 0.2) : tM == 3 ? 0.16 : tM == 6 ? 0.25 : tM == 4 ? -0.1 : 0.0;
  if (!horse) L = tRotX(L, vec3(0.0, cav ? 1.02 : 0.0, 0.0), lean);
  if (tM == 1 && !cav) L.y += abs(sin(ph)) * 0.05 * clamp(tSpd * 0.4, 0.0, 1.0);
  if (tM == 8) L.y += abs(sin(uTT * 6.0 + tSeed * 9.0)) * 0.22;
  if (tM == 5) { L = tRotX(L, vec3(0.0), -1.5); L.y += 0.14; }
  if (tM == 7) {
    float a = tAge * (3.0 + tHash(tSeed * 13.0) * 4.0);
    L = tRotX(L, vec3(0.0, 0.95, 0.0), a);
    L = tRotZ(L, vec3(0.0, 0.95, 0.0), a * 0.6);
  }
  float cy = cos(tYaw), sy = sin(tYaw);
  wPos = vec3(L.x * cy + L.z * sy, L.y, -L.x * sy + L.z * cy) * tScale + tP;
  vWCol = clashTone(int(aTone + 0.5));
  if (part == 8 && tTheme == 1) vWCol = vec3(1.0, 0.25, 0.2);
  if (part == 6) {
    vec3 sp = position - vec3(0.3, 1.05, 0.2);
    float boss = length(sp.xy) < 0.12 ? 1.0 : 0.0;
    if (abs(sp.x) > 0.27 || abs(sp.y) > 0.42) vWCol = clashTone(3);
    else vWCol = mix(vWCol, clashTone(3), boss);
  }
  vWCol = mix(vWCol, T_CHAR, tSoot * 0.75);
  objectNormal = vec3(objectNormal.x * cy + objectNormal.z * sy, objectNormal.y, -objectNormal.x * sy + objectNormal.z * cy);
}
`;

// ───────────────────────────── FAR: silhouette quads ─────────────────────────────
const FAR_PARS = COMMON_PARS + /* glsl */ `
uniform vec2 uCamXZ;
uniform float uNear2;
uniform float uFar2;
varying vec2 vQ;
varying float vLie;
varying float vArms;
varying float vSw;
varying float vUnit;
varying float vFlip;
varying float vGal;
varying vec3 vSkin;
varying vec3 vArm;
varying vec3 vTrim;
varying vec3 vMetal;
varying vec3 vShield;
varying vec3 vHorse;
vec3 wPos;
`;

const FAR_POSE = /* glsl */ `
{
  clashEval();
  vec2 dd = tP.xz - uCamXZ;
  float d2 = dot(dd, dd);
  if (d2 < uNear2 || d2 > uFar2) tScale = 0.0;
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec2 rh = normalize(camR.xz + vec2(1e-5, 0.0));
  bool lie = tM == 5;
  bool cav = tUnit == 3 && tM != 5 && tM != 7;
  float W = lie ? 1.9 : cav ? 2.9 : 1.15;
  float H = lie ? 0.6 : cav ? 3.05 : tUnit == 1 ? 2.85 : 2.05;
  vec3 off = vec3(rh.x, 0.0, rh.y) * position.x * W + vec3(0.0, position.y * H, 0.0);
  if (tM == 5) off.y -= 0.3;
  if (tM == 7) off.y += 0.4 * sin(tAge * 5.0 + tSeed * 9.0);
  wPos = tP + off * tScale;
  vec2 tc = normalize(cameraPosition.xz - tP.xz + vec2(1e-4, 0.0));
  objectNormal = normalize(vec3(rh.x, 0.0, rh.y) * position.x * 1.6 + vec3(tc.x, 0.25, tc.y));
  vQ = lie ? vec2((position.y - 0.5) * 0.6, (position.x + 0.5) * 1.9) : vec2(position.x * W, position.y * H);
  vLie = lie ? 1.0 : 0.0;
  vArms = (tM == 6 || tM == 7 || tM == 8) ? 1.0 : (tM == 3 || tM == 4) ? 0.5 : 0.0;
  float ph = uTT * (2.0 + tSpd * 2.2) + tSeed * 40.0;
  vSw = (tM == 1 || tM == 6) ? sin(ph) * clamp(tSpd * 0.2, 0.15, 0.9) : tM == 3 ? 0.12 : 0.0;
  vUnit = float(cav ? 3 : (tUnit == 3 ? 0 : tUnit)) + (tM == 2 ? uBang[tSide] * 0.4 : 0.0) + (tM == 6 || tM == 7 ? 0.75 : 0.0);
  // the horse faces where it runs (screen-space sign)
  vec2 fw = vec2(sin(tYaw), cos(tYaw));
  vFlip = dot(fw, rh) >= 0.0 ? 1.0 : -1.0;
  vGal = uTT * (3.0 + tSpd * 0.6) + tSeed * 30.0;
  vGal = tSpd > 0.5 ? vGal : -1000.0;
  vSkin = clashTone(0);
  vArm = clashTone(1);
  vTrim = clashTone(2);
  vMetal = clashTone(3);
  vShield = clashTone(6);
  vHorse = clashTone(5);
  float sk = tSoot * 0.75;
  vSkin = mix(vSkin, T_CHAR, sk);
  vArm = mix(vArm, T_CHAR, sk);
  vTrim = mix(vTrim, T_CHAR, sk * 0.8);
  vShield = mix(vShield, T_CHAR, sk);
}
`;

const FAR_FRAG_PARS = /* glsl */ `
uniform float uTheme;
varying vec2 vQ;
varying float vLie;
varying float vArms;
varying float vSw;
varying float vUnit;
varying float vFlip;
varying float vGal;
varying vec3 vSkin;
varying vec3 vArm;
varying vec3 vTrim;
varying vec3 vMetal;
varying vec3 vShield;
varying vec3 vHorse;
// 0 skin · 1 armour · 2 trim · 3 metal · 4 shield · 5 horse · 6 wood
int clashPerson(vec2 q, int unit, float bang, bool flee) {
  float ax = abs(q.x);
  int th = int(uTheme + 0.5);
  vec2 hq = q - vec2(0.0, 1.6);
  float hr = th == 1 ? 0.0 : 0.0169;
  if (th == 1) { if (abs(hq.x) < 0.17 && abs(hq.y) < 0.16) return hq.y > 0.06 ? 3 : 0; }
  else if (dot(hq, hq) < hr) return (hq.y > -0.01 && th != 3) ? 3 : 0;
  // crest / antenna / top hat
  if (th == 4) { if (ax < 0.11 && q.y > 1.68 && q.y < 1.98) return 3; }
  else if (ax < 0.03 && q.y > 1.7 && q.y < (th == 1 ? 2.0 : 1.86)) return th == 1 ? 3 : 2;
  float tw = th == 3 ? 0.13 : th == 4 ? 0.26 : 0.21;
  if (ax < tw && q.y > 0.88 && q.y < 1.47) return 1;
  if (q.y <= 0.9) {
    float k = (0.9 - q.y) * 0.3 * vSw;
    if (abs(q.x - 0.1 - k) < 0.075 || abs(q.x + 0.1 + k) < 0.075) return th == 4 ? 1 : 2;
  }
  // shield on the left (screen) side
  if (!flee && unit != 2 && th != 4) {
    float sw = unit == 0 ? 0.28 : unit == 1 ? 0.21 : 0.17;
    float sh = unit == 0 ? 0.5 : unit == 1 ? 0.36 : 0.26;
    vec2 sq = q - vec2(-0.22, 1.08);
    if (abs(sq.x) < sw && abs(sq.y) < sh) return dot(sq, sq) < 0.008 ? 3 : 4;
  }
  // spear shaft + head
  if (unit == 1 && !flee && abs(q.x - 0.27) < 0.025 && q.y > 0.5 && q.y < 2.8) return q.y > 2.55 ? 3 : 6;
  // arms
  if (vArms > 0.75) {
    if (ax > 0.13 && ax < 0.24 && q.y > 1.3 && q.y < 1.98) return q.y > 1.86 ? 0 : 1;
  } else if (vArms > 0.25 || bang > 0.25) {
    if (ax > 0.16 && ax < 0.27 && q.y > 1.12 && q.y < 1.44) return 1;
    if (unit == 0 && q.x > 0.2 && q.x < 0.25 && q.y > 1.3 && q.y < 1.95) return 3;
  } else if (ax > 0.2 && ax < 0.29 && q.y > 0.86 && q.y < 1.45) return q.y < 0.96 ? 0 : 1;
  return -1;
}
`;

const FAR_FRAG = /* glsl */ `
{
  vec2 q = vQ;
  int unit = int(vUnit);
  float fu = fract(vUnit);
  bool flee = fu > 0.7;
  float bang = flee ? 0.0 : min(fu, 0.4) / 0.4;
  int part = -1;
  if (vLie > 0.5) {
    part = clashPerson(q, unit == 3 ? 0 : unit, 0.0, true);
  } else if (unit == 3) {
    // a rider on a galloping horse; the horse faces its run (vFlip)
    vec2 h = vec2(q.x * vFlip, q.y);
    part = clashPerson(vec2(q.x, q.y - 1.02), 3, 0.0, flee);
    if (part < 0) {
      vec2 b = (h - vec2(0.0, 1.22)) / vec2(0.78, 0.3);
      if (dot(b, b) < 1.0) part = 5;
      else if (h.x > 0.55 && h.x < 0.95 && h.y > 1.2 && h.y < 1.25 + (h.x - 0.55) * 1.4) part = 5;
      else {
        vec2 hd = (h - vec2(1.02, 1.74)) / vec2(0.24, 0.13);
        if (dot(hd, hd) < 1.0) part = 5;
        else if (h.x < -0.6 && h.x > -0.95 && h.y > 0.8 && h.y < 1.3 && abs(h.y - 1.3 + (-0.6 - h.x) * 1.2) < 0.08) part = 2;
        else if (h.y < 1.05) {
          for (int l = 0; l < 4; l++) {
            float lx = l == 0 ? 0.55 : l == 1 ? 0.42 : l == 2 ? -0.5 : -0.62;
            float o = l == 0 ? 0.0 : l == 1 ? 1.3 : l == 2 ? 3.4 : 4.6;
            float sw = vGal > -999.0 ? sin(vGal + o) * 0.25 : 0.0;
            float kx = lx + sw * (1.05 - h.y);
            if (abs(h.x - kx) < 0.06) { part = 5; break; }
          }
        }
      }
    }
  } else {
    part = clashPerson(q, unit, bang, flee);
  }
  if (part < 0) discard;
  diffuseColor.rgb = part == 0 ? vSkin : part == 1 ? vArm : part == 2 ? vTrim : part == 3 ? vMetal : part == 4 ? vShield : part == 5 ? vHorse : vec3(0.42, 0.29, 0.17);
}
`;

/** Side palettes (iron = steel blue, ember = red-bronze): armour, trim, metal, shield. */
const SIDE_COLORS: Record<'arm' | 'trim' | 'metal' | 'shield', [number, number]> = {
  arm: [0x56739b, 0xb4472e],
  trim: [0x232d47, 0x5e1a12],
  metal: [0xc9d2dc, 0xd29a45],
  shield: [0x4f86d6, 0xe8653a],
};
/** Theme overrides of the side armour / shield (robots blue / orange, toys tin colours). */
const THEME_SIDES: Partial<Record<ClashTheme, { arm: [number, number]; shield: [number, number] }>> = {
  robots: { arm: [0x3f7be0, 0xf08a24], shield: [0x8fc4ff, 0xffc067] },
  toys: { arm: [0x2f8cff, 0xff3b3b], shield: [0xffe14a, 0x5cd65c] },
};
const SKIN = [0xf1c9a5, 0xc99470, 0x8a5a3c];
const HORSE = [0x6b4428, 0x2b211c, 0xd8cfc0];

function v3(h: number): THREE.Vector3 {
  const c = new THREE.Color(h);
  return new THREE.Vector3(c.r, c.g, c.b);
}

/** The near soldier: ~20 boxes (parts: 0 torso/hips · 1 head · 2/3 legs · 4/5 arms · 6 shield · 7 weapon · 8 helmet+crest · 9 horse · 10–13 horse legs). */
function buildSoldierGeometry(): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], part: number[] = [], tone: number[] = [];
  const box = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, p: number, t: number) => {
    const x0 = cx - sx / 2, x1 = cx + sx / 2, y0 = cy - sy / 2, y1 = cy + sy / 2, z0 = cz - sz / 2, z1 = cz + sz / 2;
    const quad = (a: number[], b: number[], c: number[], d: number[], n: number[]) => {
      for (const v of [a, b, c, a, c, d]) {
        pos.push(v[0], v[1], v[2]);
        nor.push(n[0], n[1], n[2]);
        part.push(p);
        tone.push(t);
      }
    };
    quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
    quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
    quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
    quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);
    quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
  };
  box(0, 1.2, 0, 0.44, 0.54, 0.26, 0, 1); // torso (armour)
  box(0, 0.88, 0, 0.4, 0.18, 0.24, 0, 2); // hips (trim)
  box(0, 1.62, 0.01, 0.22, 0.25, 0.24, 1, 0); // head
  box(0, 1.77, 0, 0.27, 0.11, 0.29, 8, 3); // helmet
  box(0, 1.87, -0.02, 0.05, 0.13, 0.3, 8, 2); // crest
  box(0.1, 0.42, 0, 0.15, 0.84, 0.17, 2, 2); // left leg
  box(-0.1, 0.42, 0, 0.15, 0.84, 0.17, 3, 2); // right leg
  box(0.28, 1.12, 0, 0.11, 0.62, 0.13, 4, 1); // left arm
  box(-0.28, 1.12, 0, 0.11, 0.62, 0.13, 5, 1); // right arm
  box(0.3, 1.05, 0.2, 0.62, 0.95, 0.06, 6, 6); // shield (left, in front)
  box(-0.28, 1.3, 0.06, 0.05, 2.7, 0.05, 7, 4); // spear shaft (the sword / bow are this, scaled)
  box(-0.28, 2.6, 0.06, 0.09, 0.22, 0.04, 7, 3); // spear head
  // the horse (cavalry only): body, neck, head, tail, four legs
  box(0, 1.25, 0.05, 0.5, 0.55, 1.6, 9, 5);
  box(0, 1.62, 0.78, 0.28, 0.6, 0.34, 9, 5);
  box(0, 1.9, 1.05, 0.22, 0.24, 0.52, 9, 5);
  box(0, 1.2, -0.85, 0.09, 0.55, 0.12, 9, 2);
  box(0.17, 0.5, 0.6, 0.13, 1.0, 0.13, 10, 5);
  box(-0.17, 0.5, 0.6, 0.13, 1.0, 0.13, 11, 5);
  box(0.17, 0.5, -0.45, 0.13, 1.0, 0.13, 12, 5);
  box(-0.17, 0.5, -0.45, 0.13, 1.0, 0.13, 13, 5);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  g.setAttribute('aTone', new THREE.Float32BufferAttribute(tone, 1));
  return g;
}

export class ClashRender {
  readonly far: THREE.Mesh;
  readonly near: THREE.Mesh;
  private farGeo: THREE.InstancedBufferGeometry;
  private nearGeo: THREE.InstancedBufferGeometry;
  private farMat: THREE.MeshLambertMaterial;
  private nearMat: THREE.MeshLambertMaterial;
  private buf: Float32Array;
  private ib: THREE.InstancedInterleavedBuffer;
  private nbuf: Float32Array;
  private nib: THREE.InstancedInterleavedBuffer;
  private dirty: Uint8Array;
  private cursor = 0;
  private hist = new Int32Array(32);
  readonly nearCap: number;
  readonly nearIdx: Int32Array;
  nearN = 0;
  nearR = 0;
  /** Soldiers within 150 m of the camera (weighted), running ones among them (weighted), for the roar. */
  hear = 0;
  hearRun = 0;
  /** Soldiers drawn by a C01 body instead (Hands.ts): their box soldier hides. */
  readonly skip: Uint8Array;
  private U = {
    uTT: { value: 0 },
    uBang: { value: new THREE.Vector2() },
    uTheme: { value: 0 },
    uTruce: { value: 0 },
    uCamXZ: { value: new THREE.Vector2() },
    uNear2: { value: 0 },
    uFar2: { value: 1e12 },
    uArm: { value: SIDE_COLORS.arm.map(v3) },
    uTrim: { value: SIDE_COLORS.trim.map(v3) },
    uMetal: { value: SIDE_COLORS.metal.map(v3) },
    uShield: { value: SIDE_COLORS.shield.map(v3) },
    uSkinC: { value: SKIN.map(v3) },
    uHorse: { value: HORSE.map(v3) },
  };

  constructor(ctx: GameContext, readonly cap: number, parent: THREE.Object3D) {
    const mobile = ctx.quality.isMobile;
    this.nearCap = mobile ? CLASH.nearCapPhone : ctx.quality.level === 'low' ? Math.round(CLASH.nearCapPhone * 1.5) : CLASH.nearCap;
    this.buf = new Float32Array(cap * STRIDE);
    this.ib = new THREE.InstancedInterleavedBuffer(this.buf, STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.nbuf = new Float32Array(this.nearCap * STRIDE);
    this.nib = new THREE.InstancedInterleavedBuffer(this.nbuf, STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.dirty = new Uint8Array(Math.ceil(cap / BLOCK));
    this.nearIdx = new Int32Array(this.nearCap);
    this.skip = new Uint8Array(cap);

    const fg = new THREE.InstancedBufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    fg.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    fg.setIndex([0, 1, 2, 0, 2, 3]);
    this.attach(fg, this.ib);
    fg.instanceCount = 0;
    fg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.farGeo = fg;
    this.farMat = this.material('clash-far-v1', FAR_PARS, FAR_POSE, true);
    this.far = new THREE.Mesh(fg, this.farMat);

    const base = buildSoldierGeometry();
    const ng = new THREE.InstancedBufferGeometry();
    for (const k of ['position', 'normal', 'aPart', 'aTone']) ng.setAttribute(k, base.getAttribute(k));
    this.attach(ng, this.nib);
    ng.instanceCount = 0;
    ng.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.nearGeo = ng;
    this.nearMat = this.material('clash-near-v1', NEAR_PARS, NEAR_POSE, false);
    this.near = new THREE.Mesh(ng, this.nearMat);
    base.dispose();

    for (const m of [this.far, this.near]) {
      m.frustumCulled = false;
      m.userData.owner = 'clash';
      m.userData.noOriginShift = true;
      m.visible = false;
      parent.add(m);
    }
    this.far.name = 'clash.far';
    this.near.name = 'clash.near';
    try {
      warmMaterials(ctx, [
        { material: this.farMat, geometry: fg },
        { material: this.nearMat, geometry: ng },
      ]);
    } catch {
      /* best effort */
    }
  }

  setTheme(theme: ClashTheme): void {
    this.U.uTheme.value = Math.max(0, THEMES.indexOf(theme));
    const o = THEME_SIDES[theme];
    const arm = o?.arm ?? SIDE_COLORS.arm, sh = o?.shield ?? SIDE_COLORS.shield;
    for (let s = 0; s < 2; s++) {
      this.U.uArm.value[s].copy(v3(arm[s]));
      this.U.uShield.value[s].copy(v3(sh[s]));
    }
  }

  setBang(a: number, b: number): void {
    this.U.uBang.value.set(a, b);
  }

  setTruce(on: boolean): void {
    this.U.uTruce.value = on ? 1 : 0;
  }

  private attach(g: THREE.InstancedBufferGeometry, ib: THREE.InstancedInterleavedBuffer): void {
    g.setAttribute('iA', new THREE.InterleavedBufferAttribute(ib, 4, 0));
    g.setAttribute('iB', new THREE.InterleavedBufferAttribute(ib, 4, 4));
    g.setAttribute('iC', new THREE.InterleavedBufferAttribute(ib, 4, 8));
  }

  private material(key: string, pars: string, pose: string, far: boolean): THREE.MeshLambertMaterial {
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    mat.name = key;
    const U = this.U;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + pars)
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n' + pose)
        .replace('#include <begin_vertex>', 'vec3 transformed = wPos;');
      if (far) {
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\n' + FAR_FRAG_PARS)
          .replace('#include <color_fragment>', '#include <color_fragment>\n' + FAR_FRAG);
      } else {
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWCol;')
          .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = vWCol;');
      }
    };
    mat.customProgramCacheKey = () => key;
    return mat;
  }

  /** Write soldier i's current state as its GPU anchor (sim clock t). */
  anchor(A: Army, i: number, t: number): void {
    this.write(this.buf, i * STRIDE, A, i, t);
    this.dirty[(i / BLOCK) | 0] = 1;
  }

  private write(b: Float32Array, o: number, A: Army, i: number, t: number): void {
    b[o] = A.x[i];
    b[o + 1] = A.z[i];
    const m = A.mode[i];
    const still = m === MODE.fallen || m === MODE.cheer || m === MODE.fight || m === MODE.shoot;
    b[o + 2] = still ? 0 : A.vx[i];
    b[o + 3] = still ? 0 : A.vz[i];
    b[o + 4] = t;
    b[o + 5] = A.y[i];
    b[o + 6] = still ? 0 : A.vy[i];
    const so = A.soot[i];
    b[o + 7] = m === MODE.hidden ? 0 : m + (so > 0.004 ? Math.min(1, so) * 0.9 : 0);
    b[o + 8] = A.yaw[i];
    b[o + 9] = A.side[i] + 2 * A.unit[i] + Math.min(0.999, A.seed[i]);
    b[o + 11] = A.end[i];
  }

  /** Anchored velocity of soldier i (what the GPU extrapolates with). */
  vxOf(i: number): number {
    return this.buf[i * STRIDE + 2];
  }
  vzOf(i: number): number {
    return this.buf[i * STRIDE + 3];
  }

  born(i: number, t: number): void {
    this.buf[i * STRIDE + 10] = t;
  }

  all(): void {
    this.dirty.fill(1);
  }

  /** Per frame: ring + urgent anchors, the near pick, uploads. cam = LOCAL camera position. */
  update(A: Army, t: number, dt: number, camX: number, camZ: number, live: boolean): void {
    this.U.uTT.value = t;
    const top = A.top;
    this.farGeo.instanceCount = top;
    this.far.visible = live && top > 0;
    if (!this.far.visible) {
      this.near.visible = false;
      this.nearN = 0;
      this.hear = 0;
      this.hearRun = 0;
      this.flush();
      return;
    }
    const per = Math.min(top, Math.ceil((top * Math.max(dt, 0.001)) / Math.max(0.05, CLASH.refreshS)));
    for (let k = 0; k < per; k++) {
      if (this.cursor >= top) this.cursor = 0;
      const i = this.cursor++;
      if (A.st[i] !== ST.none) this.anchor(A, i, t);
    }
    const urg = A.urgent;
    for (let i = 0; i < top; i++) {
      if (urg[i]) {
        urg[i] = 0;
        this.anchor(A, i, t);
      }
    }
    const b = this.buf;
    const R = CLASH.nearDist, R2 = R * R;
    const K = this.nearCap;
    const h = this.hist;
    h.fill(0);
    let cn = 0, hear = 0, run = 0;
    for (let i = 0; i < top; i++) {
      const d2 = this.d2(b, i, t, camX, camZ);
      if (d2 < 22500) {
        const w = 1 - d2 / 22500;
        hear += w;
        const vx = b[i * STRIDE + 2], vz = b[i * STRIDE + 3];
        if (vx * vx + vz * vz > 9) run += w;
      }
      if (d2 >= R2) continue;
      h[Math.min(31, ((d2 / R2) * 32) | 0)]++;
      cn++;
    }
    this.hear = hear;
    this.hearRun = run;
    let r2 = R2;
    if (cn > K) {
      let acc = 0, bk = 0;
      for (; bk < 32; bk++) {
        if (acc + h[bk] > K) break;
        acc += h[bk];
      }
      r2 = (bk / 32) * R2;
    }
    let nn = 0;
    const nb = this.nbuf;
    if (r2 > 0) {
      for (let i = 0; i < top && nn < K; i++) {
        if (this.d2(b, i, t, camX, camZ) >= r2) continue;
        this.nearIdx[nn] = i;
        const o = nn * STRIDE, oi = i * STRIDE;
        for (let k = 0; k < STRIDE; k++) nb[o + k] = b[oi + k];
        if (this.skip[i]) nb[o + 7] = 0;
        nn++;
      }
    }
    this.nearN = nn;
    this.nearR = Math.sqrt(r2);
    this.U.uNear2.value = r2;
    this.U.uCamXZ.value.set(camX, camZ);
    this.U.uFar2.value = CLASH.farDist * CLASH.farDist;
    this.nearGeo.instanceCount = nn;
    this.near.visible = nn > 0;
    if (nn > 0) setUpdateRange(this.nib, nn * STRIDE, 0);
    this.flush();
  }

  private d2(b: Float32Array, i: number, t: number, camX: number, camZ: number): number {
    const o = i * STRIDE;
    const m = b[o + 7];
    if (m < 1) return Infinity;
    const lim = (m | 0) === MODE.fly ? 4 : 0.7;
    let age = t - b[o + 4];
    if (age < 0) age = 0;
    else if (age > lim) age = lim;
    const dx = b[o] + b[o + 2] * age - camX, dz = b[o + 1] + b[o + 3] * age - camZ;
    return dx * dx + dz * dz;
  }

  /** Soldier i's GPU position now (feet, LOCAL, the shaders' extrapolation) → out; false = hidden. */
  posOf(i: number, t: number, out: { x: number; y: number; z: number; yaw: number }): boolean {
    const b = this.buf, o = i * STRIDE;
    const m = b[o + 7];
    if (m < 1) return false;
    const fly = (m | 0) === MODE.fly;
    let age = t - b[o + 4];
    if (age < 0) age = 0;
    else if (age > (fly ? 4 : 0.7)) age = fly ? 4 : 0.7;
    out.x = b[o] + b[o + 2] * age;
    out.z = b[o + 1] + b[o + 3] * age;
    out.y = b[o + 5] + b[o + 6] * age - (fly ? 4.9 * age * age : 0);
    const vx = b[o + 2], vz = b[o + 3], mm = m | 0;
    out.yaw = vx * vx + vz * vz > 0.09 && (mm === MODE.run || mm === MODE.flee) ? Math.atan2(vx, vz) : b[o + 8];
    return true;
  }

  private flush(): void {
    const d = this.dirty, nB = d.length;
    let k = 0;
    while (k < nB) {
      if (!d[k]) {
        k++;
        continue;
      }
      const s = k;
      while (k < nB && d[k]) d[k++] = 0;
      const start = s * BLOCK * STRIDE;
      const end = Math.min(this.cap, k * BLOCK) * STRIDE;
      addUpdateRange(this.ib, start, end - start);
    }
  }

  dispose(): void {
    this.far.removeFromParent();
    this.near.removeFromParent();
    this.farGeo.dispose();
    this.nearGeo.dispose();
    this.farMat.dispose();
    this.nearMat.dispose();
  }
}
