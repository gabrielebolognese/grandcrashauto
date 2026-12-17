import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import { NUM_BONES, PIVOTS } from './rig';
import { EXT_PART_BASE } from './model';
import { PEOPLE_PAINT, PEOPLE_PAINT_GLSL } from '../fx/paint/people';

/**
 * Instanced GPU skinning: MeshStandardMaterial (and a depth material for optional shadow casting) patched via
 * onBeforeCompile. Per-vertex: aSkin (bone0, bone1, weight0, region), aPart. Per-instance:
 *   iAnimA = (rowA0, rowA1, fracA, weightB)   current clip: two baked frames + lerp
 *   iAnimB = (rowB0, rowB1, fracB, fade)      previous clip (crossfade) + dither fade-in/out
 *   iCol0  = packed sRGB (skin, top, bottom, shoes)
 *   iCol1  = packed sRGB (hair, acc, inner) + flags (bit 21 = X-ray silhouette, C01)
 *   iExtra = (headYaw, headPitch, packed shape, soot 0..1)
 * Part 4 (C01): iAnimA.x < 0 = a LIVE row (CPU-posed, written by LivePoses): row = -iAnimA.x - 1, read from uNpcLive
 * below NPC_LIVE_ROWS, else from uNpcFrozen (settled ragdolls). Everyone blinks (procedural, per person), static
 * crowds turn their heads toward uNpcLook (GPU rubberneck), soot darkens skin and clothes.
 */

const PARS = /* glsl */ `
uniform highp sampler2D uNpcAnim;
uniform highp sampler2D uNpcLive;
uniform highp sampler2D uNpcFrozen;
uniform vec4 uNpcLook;
uniform float uNpcLookR;
uniform vec4 uNpcFlinch;
uniform vec3 uNpcPivots[${NUM_BONES}];
uniform float uNight;
uniform float uNpcTime;
uniform vec4 uNpcAura;
attribute vec4 aSkin;
attribute float aPart;
attribute vec4 iAnimA;
attribute vec4 iAnimB;
attribute vec4 iCol0;
attribute vec4 iCol1;
attribute vec4 iExtra;
${PEOPLE_PAINT_GLSL}
varying vec3 vNpcColor;
varying float vNpcFade;
varying float vNpcRough;
varying float vNpcEmit;
varying float vNpcXray;
varying vec3 vNpcGlow;
// H04 ki hair: how much this vertex glows (set by npcSkin, read by npcColor)
float npcKiTip = 0.0;
// C02: iExtra.w = soot as a plain float 0..1 (legacy writers) or packed sootQ + 256 * capeLift + 65536 * ext (npcExtraW)
float npcSoot = 0.0;
float npcCape = 0.0;
uint npcExt = 0u;
void npcDecodeExtra() {
  float w = iExtra.w;
  if (w < 1.001) {
    npcSoot = clamp(w, 0.0, 1.0);
    npcCape = 0.0;
    npcExt = 0u;
    return;
  }
  float f = floor(w + 0.5);
  float e = floor(f / 65536.0);
  float l = floor((f - e * 65536.0) / 256.0);
  npcSoot = (f - e * 65536.0 - l * 256.0) / 255.0;
  npcCape = l / 255.0;
  npcExt = uint(e);
}

vec3 npcUnpack(float v) {
  float f = floor(v + 0.5);
  float r = floor(f / 65536.0);
  float g = floor((f - r * 65536.0) / 256.0);
  float b = f - r * 65536.0 - g * 256.0;
  return vec3(r, g, b) / 255.0;
}
vec3 npcLin(vec3 c) {
  return mix(c * 0.0773993808, pow(c * 0.9478672986 + 0.0521327014, vec3(2.4)), step(0.04045, c));
}
vec4 npcA;
vec4 npcB;
// dynamic NPCs: CPU writes baked rows; static crowd members: rows derived from uNpcTime (no per-frame uploads)
void npcAnimSetup() {
#ifdef NPC_STATIC
  float fr = mod((uNpcTime + iAnimA.w) * iAnimA.z, iAnimA.y);
  float i0 = floor(fr);
  npcA = vec4(iAnimA.x + i0, iAnimA.x + mod(i0 + 1.0, iAnimA.y), fr - i0, 0.0);
  float fade = clamp((uNpcTime - iAnimB.x) / 0.6, 0.0, 1.0) * (1.0 - clamp((uNpcTime - iAnimB.y) / 0.6, 0.0, 1.0));
  npcB = vec4(0.0, 0.0, 0.0, fade);
  // C01: the boom reaches this fan dist/343 s after the flash: a short flinch blended over the loop (GPU only, so
  // the sound wave visibly ripples through a concert crowd). uNpcFlinch = (start row, frames, fps, duration).
  if (uNpcLookR > 0.0 && uNpcFlinch.y > 1.5) {
    vec3 npcO = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    float npcD = length(npcO.xz - uNpcLook.xz);
    float ft = uNpcTime - uNpcLook.w - npcD / 343.0;
    if (npcD < uNpcLookR && ft > 0.0 && ft < uNpcFlinch.w) {
      float ff = clamp(ft * uNpcFlinch.z, 0.0, uNpcFlinch.y - 1.001);
      float fi = floor(ff);
      npcB = vec4(uNpcFlinch.x + fi, uNpcFlinch.x + fi + 1.0, ff - fi, fade);
      npcA.w = smoothstep(0.0, 0.08, ft) * (1.0 - smoothstep(uNpcFlinch.w - 0.2, uNpcFlinch.w, ft));
    }
  }
#else
  npcA = iAnimA;
  npcB = iAnimB;
#endif
}
mat4 npcFetchT(highp sampler2D tex, float row, int bone) {
  ivec2 uv = ivec2(bone * 3, int(row + 0.5));
  vec4 a = texelFetch(tex, uv, 0);
  vec4 b = texelFetch(tex, uv + ivec2(1, 0), 0);
  vec4 c = texelFetch(tex, uv + ivec2(2, 0), 0);
  return mat4(a.x, b.x, c.x, 0.0, a.y, b.y, c.y, 0.0, a.z, b.z, c.z, 0.0, a.w, b.w, c.w, 1.0);
}
mat4 npcFetch(float row, int bone) {
  return npcFetchT(uNpcAnim, row, bone);
}
mat4 npcBone(int bone) {
#ifndef NPC_STATIC
  if (npcA.x < -0.5) {
    // live row (CPU pose, already crossfaded): no baked-frame lerp, no clip crossfade
    float r = -npcA.x - 1.0;
    if (r < NPC_LIVE_ROWS) return npcFetchT(uNpcLive, r, bone);
    return npcFetchT(uNpcFrozen, r - NPC_LIVE_ROWS, bone);
  }
#endif
  mat4 m = npcFetch(npcA.x, bone);
  if (npcA.z > 0.002) m += (npcFetch(npcA.y, bone) - m) * npcA.z;
  if (npcA.w > 0.002) {
    mat4 mb = npcFetch(npcB.x, bone);
    if (npcB.z > 0.002) mb += (npcFetch(npcB.y, bone) - mb) * npcB.z;
    m += (mb - m) * npcA.w;
  }
  return m;
}
void npcLook(inout vec3 p, inout vec3 n, vec2 look) {
  vec3 pv = uNpcPivots[3];
  float cy = cos(look.x), sy = sin(look.x), cp = cos(look.y), sp = sin(look.y);
  vec3 q = p - pv;
  q = vec3(q.x, q.y * cp - q.z * sp, q.y * sp + q.z * cp);
  q = vec3(q.x * cy + q.z * sy, q.y, -q.x * sy + q.z * cy);
  p = pv + q;
  n = vec3(n.x, n.y * cp - n.z * sp, n.y * sp + n.z * cp);
  n = vec3(n.x * cy + n.z * sy, n.y, -n.x * sy + n.z * cy);
}
bool npcBit(uint flags, uint b) { return ((flags >> b) & 1u) != 0u; }
// per-person random in [0,1) (packed colours are exact integers: mod first so the fraction stays precise)
float npcHash() {
  return fract(mod(iCol0.x, 4093.0) * 0.6180339887 + mod(iCol0.y, 2039.0) * 0.4142135624 + mod(iExtra.z, 1021.0) * 0.7320508);
}
// blink: one quick eyelid close at a random moment of every 4 s window (gaps 0.2–7.8 s, ~4 s on average)
float npcBlink() {
  float h = npcHash();
  float t = uNpcTime + h * 37.0;
  float k = floor(t * 0.25);
  float at = fract(sin(k * 91.7 + h * 311.0) * 43758.5453) * 3.7;
  float u = t - k * 4.0 - at;
  return (u > 0.0 && u < 0.16) ? sin(u * 19.6349541) : 0.0;
}
#ifdef NPC_STATIC
// GPU rubberneck (static crowds, zero CPU): heads snap toward the last big blast (uNpcLook.xyz, started at uNpcLook.w
// on the uNpcTime clock) within uNpcLookR metres: 0.3 s in, 2 s hold, 0.3 s out.
vec2 npcRubber() {
  float age = uNpcTime - uNpcLook.w;
  if (age < 0.0 || age > 2.6 || uNpcLookR <= 0.0) return vec2(0.0);
  mat4 im = modelMatrix * instanceMatrix;
  vec3 head = (im * vec4(0.0, 1.6, 0.0, 1.0)).xyz;
  vec3 d = uNpcLook.xyz - head;
  float hd = length(d.xz);
  if (hd > uNpcLookR) return vec2(0.0);
  vec3 fwd = (im * vec4(0.0, 0.0, 1.0, 0.0)).xyz;
  float rel = atan(d.x, d.z) - atan(fwd.x, fwd.z);
  rel = mod(rel + 3.14159265, 6.28318531) - 3.14159265;
  float env = smoothstep(0.0, 0.3, age) * (1.0 - smoothstep(2.3, 2.6, age));
  return vec2(clamp(rel, -1.3, 1.3), clamp(atan(-d.y, hd + 0.1), -0.6, 0.4)) * env;
}
#endif
#ifdef NPC_CROWD
// ── C04 Crowds 2.0: GPU behaviour of static crowd members (zero CPU per frame; written once per change) ──
// iAnimB = (spawnT, despawnT, mode start t0, packed mode + 8·a + 2048·b). Modes: 1 flee (a = turn, b = run length
// ×0.25 m), 2 walk back home (a = direction out, b = length), 3 film (a = focus slot, b = seconds ×0.25), 4 cheer / clap
// (a & 1, b = seconds ×0.25), 5 wave member (stands and cheers when the uNpcWave band passes its angle).
uniform vec4 uNpcMClip[8];  // per clip slot: (start row, frames, fps, speed m/s): 1 flee 2 walk 3 film 4 cheer 5 clap 6 wave
uniform vec4 uNpcFocus[4];  // film targets (LOCAL xyz)
uniform vec4 uNpcWave;      // (centre x, centre z, start t, rad/s); start < -1e5 = off
uniform vec4 uNpcWave2;     // (start angle, band width rad, duration s, 0)
float npcCYaw = 0.0;
vec3 npcCOff = vec3(0.0);
float npcCBusy = 0.0;
vec2 npcCLook = vec2(0.0);
float npcCFilm = 0.0;
float npcWrapA(float a) { return mod(a + 3.14159265, 6.28318531) - 3.14159265; }
vec4 npcSlotRows(int slot, float u) {
  vec4 c = uNpcMClip[slot];
  float fr = mod(max(u, 0.0) * c.z, max(c.y, 1.0));
  float i0 = floor(fr);
  return vec4(c.x + i0, c.x + mod(i0 + 1.0, max(c.y, 1.0)), fr - i0, 0.0);
}
// blend from the current pose (npcA) to the given rows with weight w (the old pose moves to npcB; the dither fade stays)
void npcUseRows(vec4 rows, float w) {
  if (w < 0.002) return;
  npcB = vec4(npcA.xyz, npcB.w);
  npcA = vec4(rows.xyz, 1.0 - w);
}
void npcCrowdSetup() {
  float m = floor(iAnimB.w + 0.5);
  if (m < 0.5) return;
  float mode = mod(m, 8.0);
  if (mode < 0.5) return;
  float pa = mod(floor(m / 8.0), 256.0);
  float pb = floor(m / 2048.0);
  if (mode > 4.5) {
    // the wave: a band sweeping round the bowl's centre; members stand and cheer as it passes their angle
    if (uNpcWave.z < -1.0e5) return;
    float wu = uNpcTime - uNpcWave.z;
    if (wu < 0.0 || wu > uNpcWave2.z) return;
    vec3 wo = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    float th = atan(wo.x - uNpcWave.x, wo.z - uNpcWave.y);
    float sg = uNpcWave.w < 0.0 ? -1.0 : 1.0;
    float d = npcWrapA(uNpcWave2.x + uNpcWave.w * wu - th) * sg;
    float W = max(0.05, uNpcWave2.y);
    float w = smoothstep(-0.35 * W, 0.0, d) * (1.0 - smoothstep(0.45 * W, W, d));
    w *= smoothstep(0.0, 0.8, wu) * (1.0 - smoothstep(uNpcWave2.z - 1.5, uNpcWave2.z, wu));
    npcUseRows(npcSlotRows(6, wu + iAnimA.w), w);
    return;
  }
  float u = uNpcTime - iAnimB.z;
  if (mode < 1.5) {
    // flee: turn away, sprint along the cleared direction (the CPU fades them out at the end)
    if (u < 0.0) return;
    float d = pa / 256.0 * 6.28318531 - 3.14159265;
    vec4 c = uNpcMClip[1];
    float s = min(max(u - 0.15, 0.0) * c.w, pb * 0.25 + 4.0);
    npcCYaw = d * smoothstep(0.0, 0.3, u);
    npcCOff = vec3(sin(d), 0.0, cos(d)) * s;
    npcCBusy = 1.0;
    npcUseRows(npcSlotRows(1, u + iAnimA.w), smoothstep(0.0, 0.2, u));
  } else if (mode < 2.5) {
    // walk back home from the end of the run (faded in at t0 by the CPU), then turn back to the old facing
    if (u < 0.0) return;
    float d = pa / 256.0 * 6.28318531 - 3.14159265;
    vec4 c = uNpcMClip[2];
    float L = pb * 0.25;
    float ta = L / max(c.w, 0.1);
    float back = npcWrapA(d + 3.14159265);
    if (u < ta) {
      npcCOff = vec3(sin(d), 0.0, cos(d)) * (L - u * c.w);
      npcCYaw = back;
      npcCBusy = 1.0;
      npcUseRows(npcSlotRows(2, u + iAnimA.w), 1.0);
    } else {
      float k = 1.0 - smoothstep(0.0, 0.6, u - ta);
      npcCYaw = back * k;
      npcCBusy = k;
      npcUseRows(npcSlotRows(2, u + iAnimA.w), k);
    }
  } else if (mode < 3.5) {
    // film: turn toward the focus, phone up, head tracking it
    float dur = pb * 0.25;
    if (u < 0.0 || u > dur + 0.8) return;
    vec4 f = uNpcFocus[int(pa) & 3];
    mat4 im = modelMatrix * instanceMatrix;
    vec3 o = (im * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vec3 fw = (im * vec4(0.0, 0.0, 1.0, 0.0)).xyz;
    float k = smoothstep(0.0, 0.7, u) * (1.0 - smoothstep(dur, dur + 0.8, u));
    npcCYaw = npcWrapA(atan(f.x - o.x, f.z - o.z) - atan(fw.x, fw.z)) * k;
    npcCBusy = k;
    npcCFilm = k;
    vec3 dd = f.xyz - o - vec3(0.0, 1.6, 0.0);
    npcCLook = vec2(0.0, clamp(atan(-dd.y, length(dd.xz) + 0.1), -0.6, 0.3)) * k;
    npcUseRows(npcSlotRows(3, u + iAnimA.w), smoothstep(0.0, 0.35, u) * (1.0 - smoothstep(dur, dur + 0.35, u)));
  } else {
    // cheer / clap for a few seconds over the base loop
    float dur = pb * 0.25;
    if (u < 0.0 || u > dur + 0.4) return;
    npcUseRows(npcSlotRows(mod(pa, 2.0) > 0.5 ? 5 : 4, u + iAnimA.w), smoothstep(0.0, 0.3, u) * (1.0 - smoothstep(dur, dur + 0.4, u)));
  }
}
#endif

void npcSkin(out vec3 outP, out vec3 outN) {
#ifdef NPC_CROWD
  if (iAnimA.y < 0.5) {
    // C04: an empty slot of a crowd block (collapsed, no skinning)
    npcB = vec4(0.0);
    outP = vec3(0.0, -1.0e4, 0.0);
    outN = vec3(0.0, 1.0, 0.0);
    return;
  }
#endif
  npcAnimSetup();
#ifdef NPC_CROWD
  npcCrowdSetup();
#endif
  npcDecodeExtra();
  uint flags = uint(iCol1.w + 0.5);
  vec3 p = position;
  vec3 n = normal;
  int b0 = int(aSkin.x + 0.5);
  int reg = int(aSkin.w + 0.5);
  int npcPart = int(aPart + 0.5);
  // ── body shape (bind space) ──
  float shp = floor(iExtra.z + 0.5);
  float qs = floor(shp / 65536.0);
  float qh = floor((shp - qs * 65536.0) / 256.0);
  float qg = shp - qs * 65536.0 - qh * 256.0;
  vec3 shape = vec3(qs, qh, qg) / 255.0 * 0.5 + 0.8; // shoulder, hip, girth
  float sx = p.x < 0.0 ? -1.0 : 1.0;
  if (b0 <= 2) {
    float wx = mix(shape.y, shape.x, smoothstep(1.0, 1.36, p.y));
    p.x *= wx * mix(1.0, shape.z, 0.55);
    p.z *= p.z > 0.0 ? shape.z : mix(1.0, shape.z, 0.5);
  } else if (b0 >= 4 && b0 <= 7) {
    float ax = sx * ${PIVOTS[4][0].toFixed(3)};
    float g = mix(1.0, shape.z, 0.5);
    float sc = (reg == 8 && npcBit(flags, 17u)) ? 1.13 : 1.0;
    p.x = ax * shape.x + (p.x - ax) * g * sc;
    p.z *= g * sc;
  } else if (b0 >= 8) {
    float lx = sx * ${PIVOTS[8][0].toFixed(3)};
    bool foot = (b0 == 10 || b0 == 13);
    float g = foot ? 1.0 : mix(1.0, shape.z, 0.6);
    float sc = (reg == 10 && npcBit(flags, 18u)) ? 1.14 : 1.0;
    p.x = lx * shape.y + (p.x - lx) * g * sc;
    if (!foot) p.z *= g * sc;
  }
  // ── H04 ki hair (iCol1.w bit 23): the strands float up and flare out in a slow sway (never spikes: the cap only
  // lifts, most at its lower edge), their tips glow in the aura colour (uNpcAura rgb, strength w) ──
  if (reg == 4 && npcBit(flags, 23u) && uNpcAura.w > 0.001) {
    vec3 hd = p - vec3(0.0, 1.652, 0.006);
    float edge = 1.0 - smoothstep(0.0, 0.11, hd.y);
    float sw = 0.5 + 0.5 * sin(uNpcTime * 2.7 + p.x * 37.0 + p.z * 29.0 + hd.y * 17.0);
    float k = min(uNpcAura.w, 1.5);
    vec2 out2 = hd.xz / max(0.02, length(hd.xz));
    p.xz += out2 * (0.004 + 0.022 * sw) * edge * k;
    p.y += (0.008 + (0.03 + 0.016 * sw) * edge) * k;
    npcKiTip = k * (0.2 + 0.8 * edge) * (0.6 + 0.4 * sw);
  }
  // ── C02 cape (ext part 4): swings back and up about the shoulder line by the owner's lift (0 standing → 1 at speed)
  // plus a travelling flutter; the hem moves most. Bind space, before skinning (it rides the chest bone). ──
  if (npcPart == ${EXT_PART_BASE + 4}) {
    vec3 q = p - vec3(0.0, 1.445, -0.1);
    float hang = clamp(-q.y, 0.0, 1.1);
    float lift = npcCape;
    float wave = sin(uNpcTime * (3.0 + 6.0 * lift) + hang * 7.0 + p.x * 5.0);
    float a = 0.1 + lift * 1.25 + (0.03 + 0.16 * lift) * wave * hang;
    float ca = cos(a), sa = sin(a);
    q = vec3(q.x, q.y * ca - q.z * sa, q.y * sa + q.z * ca);
    n = vec3(n.x, n.y * ca - n.z * sa, n.y * sa + n.z * ca);
    q.x += sin(uNpcTime * 2.3 + hang * 4.0) * 0.025 * hang * (0.3 + lift);
    q.z -= (0.02 + 0.05 * lift) * hang * (0.5 + 0.5 * sin(uNpcTime * 11.0 + hang * 9.0 - p.x * 6.0));
    p = vec3(0.0, 1.445, -0.1) + q;
  }
  // ── C02 bold brows (ext bit 5): thicker, lower, angled ──
  if (reg == 15 && ((npcExt >> 5u) & 1u) != 0u) p.y = 1.687 + (p.y - 1.689) * 1.9;
  // ── blink (pupils + eye whites squash onto the lid line) ──
  if (reg == 6 || reg == 18) p.y = 1.655 + (p.y - 1.655) * (1.0 - 0.9 * npcBlink());
  // ── head look: CPU yaw/pitch (+ the GPU rubberneck for static crowds) ──
  vec2 look = iExtra.xy;
#ifdef NPC_CROWD
  look += npcRubber() * (1.0 - npcCBusy) + npcCLook;
#elif defined(NPC_STATIC)
  look += npcRubber();
#endif
  // ── skinning (linear blend of two bones, each from a 2-clip crossfade) ──
  vec3 p0 = p; vec3 n0 = n;
  if (b0 == 3) npcLook(p0, n0, look);
  mat4 M0 = npcBone(b0);
  vec3 sp = (M0 * vec4(p0, 1.0)).xyz;
  vec3 sn = mat3(M0) * n0;
#ifndef NPC_RIGID
  float w0 = aSkin.z;
  if (w0 < 0.999) {
    int b1 = int(aSkin.y + 0.5);
    vec3 p1 = p; vec3 n1 = n;
    if (b1 == 3) npcLook(p1, n1, look);
    mat4 M1 = npcBone(b1);
    sp = sp * w0 + (M1 * vec4(p1, 1.0)).xyz * (1.0 - w0);
    sn = sn * w0 + (mat3(M1) * n1) * (1.0 - w0);
  }
#endif
  // ── optional parts (aPart 1..24 = flag bit aPart-1, ${EXT_PART_BASE}.. = C02 ext bit aPart-${EXT_PART_BASE}) ──
  if (npcPart > 0) {
    bool npcOn = npcPart >= ${EXT_PART_BASE} ? ((npcExt >> uint(npcPart - ${EXT_PART_BASE})) & 1u) != 0u : npcBit(flags, uint(npcPart - 1));
    if (!npcOn) sp = vec3(0.0, -50.0, 0.0);
  }
#ifdef NPC_CROWD
  if (npcCYaw != 0.0 || dot(npcCOff, npcCOff) > 0.0) {
    float ccy = cos(npcCYaw), csy = sin(npcCYaw);
    sp = vec3(sp.x * ccy + sp.z * csy, sp.y, -sp.x * csy + sp.z * ccy) + npcCOff;
    sn = vec3(sn.x * ccy + sn.z * csy, sn.y, -sn.x * csy + sn.z * ccy);
  }
#endif
  outP = sp;
  outN = normalize(sn);
}

void npcColor() {
  uint flags = uint(iCol1.w + 0.5);
  int reg = int(aSkin.w + 0.5);
  vec3 skin = npcUnpack(iCol0.x);
  vec3 top = npcUnpack(iCol0.y);
  vec3 bottom = npcUnpack(iCol0.z);
  vec3 c = skin;
  float rough = 0.85;
  vNpcEmit = 0.0;
  switch (reg) {
    case 0: c = skin; rough = 0.62; break;
    case 1: c = top; break;
    case 2: c = npcBit(flags, 22u) ? npcUnpack(iCol1.y) : npcBit(flags, 20u) ? top : bottom; break;
    case 3: c = npcUnpack(iCol0.w); rough = 0.5; break;
    case 4: c = npcUnpack(iCol1.x); rough = 0.55; if (int(aPart + 0.5) == ${EXT_PART_BASE + 1}) { c = mix(skin, c, 0.72); rough = 0.7; } break;
    case 5: c = npcUnpack(iCol1.y); rough = 0.7; break;
    case 6: c = vec3(0.13, 0.11, 0.15); rough = 0.3; break;
    case 7: c = npcBit(flags, 16u) ? top : skin; rough = npcBit(flags, 16u) ? 0.85 : 0.62; break;
    case 8: c = npcBit(flags, 22u) ? npcUnpack(iCol1.z) : npcBit(flags, 17u) ? top : skin; rough = npcBit(flags, 17u) || npcBit(flags, 22u) ? 0.85 : 0.62; break;
    case 9: c = npcBit(flags, 19u) ? skin : bottom; rough = npcBit(flags, 19u) ? 0.62 : 0.85; break;
    case 10: c = npcBit(flags, 22u) ? npcUnpack(iCol0.w) : npcBit(flags, 18u) ? bottom : skin; rough = npcBit(flags, 18u) || npcBit(flags, 22u) ? 0.85 : 0.62; break;
    case 11: c = npcBit(flags, 20u) ? top : bottom; break;
    case 12: c = vec3(0.07, 0.075, 0.09); rough = 0.25; break;
    case 13: c = npcUnpack(iCol1.z); break;
    case 14: c = vec3(0.94, 0.93, 0.9); rough = 0.6; break;
    case 15: c = npcUnpack(iCol1.x) * (((npcExt >> 5u) & 1u) != 0u ? 0.5 : 0.7); rough = 0.6; break;
    case 16: c = mix(skin, vec3(0.62, 0.3, 0.32), 0.45) * 0.82; rough = 0.5; break;
    case 17: c = vec3(0.45, 0.78, 0.95); rough = 0.2; vNpcEmit = 1.0; break;
    case 18: c = vec3(0.95, 0.94, 0.91); rough = 0.3; break;
    case 19: c = mix(skin, vec3(0.95, 0.5, 0.48), ((npcExt >> 6u) & 1u) != 0u ? 0.34 : 0.22); rough = 0.6; break;
    case 20: c = mix(skin, vec3(0.5, 0.27, 0.15), 0.5); rough = 0.6; break;
  }
#ifdef NPC_CROWD
  if (reg == 17 && npcCFilm > 0.01) {
    // C04: camera flashes twinkle across a filming crowd (a short HDR pop now and then; bloom catches it at night)
    float fh = npcHash();
    float ft = uNpcTime * 0.55 + fh * 13.0;
    float fr = fract(sin(floor(ft) * 12.9898 + fh * 78.233) * 43758.5453);
    float pop = fr > 0.7 ? 14.0 * (1.0 - smoothstep(0.0, 0.07, fract(ft))) : 0.0;
    vNpcEmit *= 1.0 + npcCFilm * (0.8 + pop);
  }
#endif
  // T8-N05: fresh paint from a nearby splat (GPU list, every person in it)
  c = npcPaintTint(c, position);
  // soot (C01): darken skin and clothes toward #2a2622 by up to 60 %, matte
  float soot = npcSoot;
  c = mix(c, vec3(0.165, 0.149, 0.133), soot * 0.6);
  rough = mix(rough, 0.95, soot);
  // X-ray (lightning, C01 / F05): near-black silhouette; the fragment adds an electric rim
  vNpcXray = npcBit(flags, 21u) ? 1.0 : 0.0;
  c = mix(c, vec3(0.02, 0.025, 0.03), vNpcXray);
  vNpcColor = npcLin(c);
  vNpcGlow = reg == 4 ? uNpcAura.rgb * npcKiTip * 1.7 : vec3(0.0);
  vNpcRough = rough;
  vNpcFade = npcB.w;
}
`;

const FRAG_PARS = /* glsl */ `
varying vec3 vNpcColor;
varying float vNpcFade;
varying float vNpcRough;
varying float vNpcEmit;
varying float vNpcXray;
varying vec3 vNpcGlow;
uniform float uNight;
`;

const DITHER = /* glsl */ `
  if (vNpcFade < 0.999) {
    float npcN = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (vNpcFade <= npcN) discard;
  }
`;

export interface NpcUniforms {
  uNpcAnim: { value: THREE.Texture | null };
  /** C01 live pose rows (CPU-posed characters) and frozen rows (settled ragdolls), RGBA32F, width 42. */
  uNpcLive: { value: THREE.Texture | null };
  uNpcFrozen: { value: THREE.Texture | null };
  /** C01 GPU rubberneck for static crowds: xyz = blast (LOCAL), w = start on the uNpcTime clock; radius (0 = off). */
  uNpcLook: { value: THREE.Vector4 };
  uNpcLookR: { value: number };
  /** C01 GPU flinch of static crowds: (start row, frames, fps, duration) of the flinch clip; y = 0 = off. */
  uNpcFlinch: { value: THREE.Vector4 };
  uNpcPivots: { value: THREE.Vector3[] };
  uNight: { value: number };
  uNpcTime: { value: number };
  /** H04 ki hair: the aura colour (linear rgb) + strength 0..1.5 of every instance with KI_HAIR_BIT (the hero). */
  uNpcAura: { value: THREE.Vector4 };
  /** C04 static crowd behaviour (NPC_CROWD): clip slots (start, frames, fps, speed m/s), film targets, the wave. */
  uNpcMClip: { value: THREE.Vector4[] };
  uNpcFocus: { value: THREE.Vector4[] };
  uNpcWave: { value: THREE.Vector4 };
  uNpcWave2: { value: THREE.Vector4 };
}

/**
 * C02: the iExtra.w value for soot (0..1), cape lift (0..1) and the ext part byte (Appearance.ext). Without lift / ext
 * it stays the plain soot float every older writer uses; packed values are integers ≥ 2 (exact in a float32).
 */
export function npcExtraW(soot: number, lift: number, ext: number): number {
  const e = ext & 0xff;
  if (e === 0 && !(lift > 0.002)) return soot;
  let s = Math.round(Math.max(0, Math.min(1, soot)) * 255);
  const l = Math.round(Math.max(0, Math.min(1, lift)) * 255);
  if (e === 0 && l === 0 && s < 2) s = 2; // never ≤ 1.001: that reads as a plain soot float
  return s + l * 256 + e * 65536;
}

/** H04: iCol1.w flag bit of a character whose hair floats and glows in uNpcAura (CharacterHandle.setFlagBits). */
export const KI_HAIR_BIT = 2 ** 23;

/** Live rows in uNpcLive (the shader's NPC_LIVE_ROWS); fixed for the session by the first makeNpcUniforms call. */
let LIVE_ROWS = 320;

export function makeNpcUniforms(anim: THREE.Texture, live?: { live: THREE.Texture; frozen: THREE.Texture; liveRows: number }): NpcUniforms {
  if (live) LIVE_ROWS = live.liveRows;
  return {
    uNpcAnim: { value: anim },
    uNpcLive: { value: live?.live ?? null },
    uNpcFrozen: { value: live?.frozen ?? null },
    uNpcLook: { value: new THREE.Vector4(0, -1e6, 0, -1e6) },
    uNpcLookR: { value: 0 },
    uNpcFlinch: { value: new THREE.Vector4(0, 0, 0, 0) },
    uNpcPivots: { value: PIVOTS.map((p) => new THREE.Vector3(p[0], p[1], p[2])) },
    uNight: GLOBAL_UNIFORMS.uNight,
    uNpcTime: { value: 0 },
    uNpcAura: { value: new THREE.Vector4(1, 0.85, 0.4, 0) },
    uNpcMClip: { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, 1, 1, 0)) },
    uNpcFocus: { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, -1e4, 0, 0)) },
    uNpcWave: { value: new THREE.Vector4(0, 0, -1e6, 0) },
    uNpcWave2: { value: new THREE.Vector4(0, 0.5, 0, 0) },
  };
}

export function makeNpcMaterial(uniforms: NpcUniforms, rigid: boolean, statik = false, crowd = false): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, envMapIntensity: 0.5 });
  const defines: Record<string, string> = { NPC_LIVE_ROWS: `${LIVE_ROWS}.0` };
  if (rigid) defines.NPC_RIGID = '';
  if (statik) defines.NPC_STATIC = '';
  // C04: the static crowd manager's own meshes (GPU flee / film / cheer / wave modes, empty block slots)
  if (statik && crowd) defines.NPC_CROWD = '';
  mat.defines = defines;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms, PEOPLE_PAINT);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + PARS)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal; vec3 npcP; npcSkin(npcP, objectNormal); npcColor();')
      .replace('#include <begin_vertex>', 'vec3 transformed = npcP;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('void main() {', 'void main() {\n' + DITHER)
      .replace('#include <color_fragment>', 'diffuseColor.rgb *= vNpcColor;')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vNpcRough;')
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vNpcColor * vNpcEmit * (0.25 + 1.4 * uNight) + vNpcGlow;\n' + XRAY_RIM,
      );
  };
  mat.customProgramCacheKey = () => `npc-skin-v5-${rigid ? 'r' : 's'}${statik ? '-static' : ''}${statik && crowd ? '-c04' : ''}`;
  return mat;
}

/** X-ray silhouette rim (iCol1.w bit 21): an electric fresnel glow around the near-black body. */
const XRAY_RIM = /* glsl */ `
  if (vNpcXray > 0.5) {
    float npcRim = 1.0 - abs(dot(normalize(normal), normalize(vViewPosition)));
    totalEmissiveRadiance += vec3(0.55, 0.85, 1.0) * (0.12 + 2.8 * pow(npcRim, 2.2));
  }
`;

export function makeNpcDepthMaterial(uniforms: NpcUniforms, rigid: boolean): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  const defines: Record<string, string> = { NPC_LIVE_ROWS: `${LIVE_ROWS}.0` };
  if (rigid) defines.NPC_RIGID = '';
  mat.defines = defines;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + PARS)
      .replace('#include <begin_vertex>', 'vec3 npcP; vec3 npcN; npcSkin(npcP, npcN); vec3 transformed = npcP;');
  };
  mat.customProgramCacheKey = () => (rigid ? 'npc-depth-rigid-v3' : 'npc-depth-v3');
  return mat;
}

/** Instanced soft blob shadows (one draw call). Instance attribute iShadow = opacity. */
export function makeBlobMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      { uColor: { value: new THREE.Color(0x2a2850) }, uOpacity: { value: 0.42 } },
    ]),
    vertexShader: /* glsl */ `
      attribute float iShadow;
      varying vec2 vUv;
      varying float vA;
      #include <common>
      #include <fog_pars_vertex>
      void main() {
        vUv = uv;
        vA = iShadow;
        vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying float vA;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec2 d = vUv * 2.0 - 1.0;
        float r = dot(d, d);
        float a = (1.0 - smoothstep(0.08, 1.0, r)) * uOpacity * vA;
        gl_FragColor = vec4(uColor, a);
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    fog: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}

/** H04 aura shell uniforms (one set per shell material: the hero's). */
export interface NpcAuraUniforms {
  /** Aura colour (linear rgb, HDR welcome: bloom picks it up) + strength (0 = gone, 1 = a form, 1.5 = the burst). */
  uAura: { value: THREE.Vector4 };
  /** x = time (s), y = flame scroll speed (m/s), z / w = push along the normal min / max (m). */
  uAuraT: { value: THREE.Vector4 };
  /** World direction the flames lick toward (up when hovering, streaming behind at speed), unit. */
  uAuraDir: { value: THREE.Vector3 };
}

export function makeNpcAuraUniforms(): NpcAuraUniforms {
  return {
    uAura: { value: new THREE.Vector4(1, 0.8, 0.3, 0) },
    uAuraT: { value: new THREE.Vector4(0, 1.6, 0.06, 0.22) },
    uAuraDir: { value: new THREE.Vector3(0, 1, 0) },
  };
}

/**
 * H04 · the aura shell: the SAME GPU skinning as the pedestrian material (one pooled character drawn a second time,
 * CharacterPool.addShell), every vertex pushed out along its normal by a scrolling flame noise (0.06–0.22 m), the tops
 * licking further along uAuraDir; additive, fresnel alpha (a flickering skin of light hugging the body), colour in
 * uniforms only (switching forms never recompiles). Front faces, no depth write, no shadow, no fog.
 */
export function makeNpcAuraMaterial(uniforms: NpcUniforms, aura: NpcAuraUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, ...aura } as unknown as Record<string, THREE.IUniform>,
    defines: { NPC_LIVE_ROWS: `${LIVE_ROWS}.0` },
    vertexShader: /* glsl */ `
${PARS}
uniform vec4 uAura;
uniform vec4 uAuraT;
uniform vec3 uAuraDir;
varying vec3 vAN;
varying vec3 vAV;
varying float vAH;
float auraHash(vec3 q) {
  return fract(sin(dot(q, vec3(127.1, 311.7, 74.7))) * 43758.5453);
}
float auraNoise(vec3 q) {
  vec3 i = floor(q);
  vec3 f = fract(q);
  f = f * f * (3.0 - 2.0 * f);
  float a = mix(auraHash(i), auraHash(i + vec3(1.0, 0.0, 0.0)), f.x);
  float b = mix(auraHash(i + vec3(0.0, 1.0, 0.0)), auraHash(i + vec3(1.0, 1.0, 0.0)), f.x);
  float c = mix(auraHash(i + vec3(0.0, 0.0, 1.0)), auraHash(i + vec3(1.0, 0.0, 1.0)), f.x);
  float d = mix(auraHash(i + vec3(0.0, 1.0, 1.0)), auraHash(i + vec3(1.0, 1.0, 1.0)), f.x);
  return mix(mix(a, b, f.y), mix(c, d, f.y), f.z);
}
void main() {
  vec3 sp;
  vec3 sn;
  npcSkin(sp, sn);
  mat3 im = mat3(instanceMatrix);
  // the lick direction in model space (the instance rotation is orthonormal × the body scale)
  vec3 dirM = normalize(transpose(im) * uAuraDir);
  float t = uAuraT.x;
  vec3 q = sp * 3.4 - dirM * (t * uAuraT.y * 3.4);
  float h = auraNoise(q) * 0.62 + auraNoise(q * 2.3 + 7.13) * 0.38;
  float along = max(0.0, dot(sn, dirM));
  float k = clamp(uAura.w, 0.0, 1.6);
  float push = mix(uAuraT.z, uAuraT.w, h) * (0.7 + 0.6 * along) * k;
  vec3 pp = sp + sn * push + dirM * (along * h * h * uAuraT.w * 1.6 * k);
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(pp, 1.0);
  vAN = normalize(normalMatrix * (im * sn));
  vAV = -mv.xyz;
  vAH = h;
  gl_Position = projectionMatrix * mv;
}`,
    fragmentShader: /* glsl */ `
uniform vec4 uAura;
uniform vec4 uAuraT;
varying vec3 vAN;
varying vec3 vAV;
varying float vAH;
void main() {
  float fres = 1.0 - abs(dot(normalize(vAN), normalize(vAV)));
  float rim = pow(fres, 1.4);
  float flick = 0.45 + 0.55 * smoothstep(0.25, 0.85, vAH);
  float a = clamp(uAura.w, 0.0, 1.6) * (0.05 + 0.95 * rim) * flick;
  vec3 col = uAura.rgb * (1.1 + 2.2 * rim * vAH);
  gl_FragColor = vec4(col, min(1.0, a));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    fog: false,
  });
  mat.name = 'npc-aura-shell';
  return mat;
}

/**
 * H08 · afterimage ghosts: the SAME GPU skinning as the pedestrian material (frozen copies of the hero, rows written by
 * CharacterPool.snapshot), drawn additive with a fresnel rim in the ki colour of each instance. Per instance `iGhost`
 * = (r, g, b, alpha) and `iGhostV` = (motion dir xyz world, smear m): horizontal slices of the body slide back along the
 * motion (a speed glitch), more as the ghost fades. No depth write, no shadow, no fog. One draw call for all ghosts.
 */
export function makeNpcGhostMaterial(uniforms: NpcUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...uniforms } as unknown as Record<string, THREE.IUniform>,
    defines: { NPC_LIVE_ROWS: `${LIVE_ROWS}.0` },
    vertexShader: /* glsl */ `
${PARS}
attribute vec4 iGhost;
attribute vec4 iGhostV;
varying vec3 vGN;
varying vec3 vGV;
varying vec4 vGC;
varying float vGS;
void main() {
  vec3 sp;
  vec3 sn;
  npcSkin(sp, sn);
  npcColor();
  mat3 im = mat3(instanceMatrix);
  vec3 dirM = transpose(im) * iGhostV.xyz;
  float dl = length(dirM);
  dirM = dl > 1e-4 ? dirM / dl : vec3(0.0);
  float slice = fract(sin(floor(sp.y * 9.0) * 91.7) * 43758.5453);
  float fadeK = 1.0 - clamp(iGhost.w, 0.0, 1.0);
  vec3 pp = sp - dirM * iGhostV.w * slice * (0.25 + fadeK) + sn * 0.02;
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(pp, 1.0);
  vGN = normalize(normalMatrix * (im * sn));
  vGV = -mv.xyz;
  vGC = vec4(mix(vNpcColor, iGhost.rgb, 0.65), iGhost.w);
  vGS = slice;
  gl_Position = projectionMatrix * mv;
}`,
    fragmentShader: /* glsl */ `
varying vec3 vGN;
varying vec3 vGV;
varying vec4 vGC;
varying float vGS;
void main() {
  float fres = 1.0 - abs(dot(normalize(vGN), normalize(vGV)));
  float rim = pow(fres, 1.8);
  float a = clamp(vGC.a, 0.0, 1.0);
  // scanline shimmer that thins out as it fades
  float scan = 0.65 + 0.35 * sin(gl_FragCoord.y * 1.7 + vGS * 6.283);
  vec3 col = vGC.rgb * (0.18 + 2.6 * rim) * scan * a;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    fog: false,
  });
  mat.name = 'npc-ghost';
  mat.customProgramCacheKey = () => 'npc-ghost';
  return mat;
}
