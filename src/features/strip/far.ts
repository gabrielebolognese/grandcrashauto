import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { GL, SG, squashVertex, stripMaterial } from './geo';
import { TOWERS } from './layout';
import type { Strip } from './Strip';

/**
 * T5-N04 · Far look of a strip (beyond STRIP.lodR, built with the S01 instance): ONE merged silhouette of the eight
 * towers (lit window grids + neon crowns on the shared facade material), the white sky beam from the Comet's roof
 * (3 km tall, gold for 30 s after a jackpot) and a pink glow dome on the horizon (additive, night only, fog-free so
 * it reads from 15 km). The beam stays on near the strip; the silhouette and the dome hide when the near build shows.
 */

export interface FarLod {
  group: THREE.Group;
  setNear(near: boolean, hidden: boolean): void;
  update(dt: number): void;
  /** Gold beam for `s` seconds. */
  gold(s: number): void;
  /** Beam on / off (the Comet fell). */
  beamOn: boolean;
  dispose(): void;
}

export function buildFar(s: Strip): FarLod {
  const group = new THREE.Group();
  group.name = 'strip-far';
  group.userData.owner = 'strip';
  // ── silhouette (strip frame via the child's yaw)
  const g = new SG();
  for (const t of TOWERS) {
    const y0 = s.dy(t.z) - 1;
    const hx = t.kind === 'sail' ? 18 : t.hx, hz = t.hz;
    const h = t.kind === 'dice' ? t.h : t.h;
    if (t.kind === 'dice') {
      for (let k = 0; k < 5; k++) g.box(t.x, y0 + 26 + 52 * k, t.z, 17, 26, 17, 0xfffaf0, GL.plain, k * 0.7 + Math.PI / 4);
      continue;
    }
    if (t.kind === 'crown') {
      g.boxMM(t.x - 32, y0, t.z - 32, t.x + 32, y0 + 120, t.z + 32, t.glass, GL.window);
      g.boxMM(t.x - 26, y0 + 120, t.z - 26, t.x + 26, y0 + 180, t.z + 26, t.glass, GL.window);
      g.boxMM(t.x - 20, y0 + 180, t.z - 20, t.x + 20, y0 + 225, t.z + 20, t.glass, GL.window);
      g.boxMM(t.x - 14, y0 + 225, t.z - 14, t.x + 14, y0 + 268, t.z + 14, t.accent, GL.neon);
      continue;
    }
    if (t.kind === 'corkscrew') {
      g.cyl(t.x, y0, t.z, 24, 20, y0 + h, 8, t.glass, GL.window, true, t.accent, GL.neon);
      continue;
    }
    g.boxMM(t.x - hx, y0, t.z - hz, t.x + hx, y0 + h, t.z + hz, t.glass, t.kind === 'jukebox' ? GL.eq : GL.window, t.accent, GL.neon);
    if (t.kind === 'liner') g.boxMM(t.x - 13, y0 + h, t.z - 62, t.x + 13, y0 + h + 30, t.z + 62, 0xfff4e0, GL.window);
  }
  const sil = new THREE.Mesh(g.build(), stripMaterial(true));
  sil.name = 'strip-far-silhouette';
  sil.userData.owner = 'strip';
  sil.rotation.y = s.f.yaw;
  sil.frustumCulled = false; // beyond the far plane: the far squash pulls it in (CPU culling would drop it)
  group.add(sil);

  // ── the sky beam (from the Comet's roof)
  const comet = TOWERS.find((t) => t.kind === 'comet')!;
  const top = new THREE.Vector3();
  s.rel(comet.x, s.dy(comet.z) - 1 + comet.h + 6, comet.z - comet.h * 0.2, top);
  const beamGeo = cone(4, 70, 3000, 12, 1, 0);
  const beamMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, side: THREE.DoubleSide });
  beamMat.name = 'strip.beam';
  beamMat.onBeforeCompile = squashVertex;
  beamMat.customProgramCacheKey = () => 'strip.beam.v1';
  const beam = new THREE.Mesh(beamGeo, beamMat);
  beam.name = 'strip-beam';
  beam.userData.owner = 'strip';
  beam.position.copy(top);
  beam.frustumCulled = false;
  beam.renderOrder = 4;
  group.add(beam);

  // ── the pink glow dome
  const domeGeo = dome(1500, 16, 6);
  const domeMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  domeMat.name = 'strip.dome';
  domeMat.onBeforeCompile = squashVertex;
  domeMat.customProgramCacheKey = () => 'strip.dome.v1';
  const dm = new THREE.Mesh(domeGeo, domeMat);
  dm.name = 'strip-dome';
  dm.userData.owner = 'strip';
  dm.position.set(0, 0, 0);
  dm.scale.set(1, 0.35, 2.2);
  dm.rotation.y = s.f.yaw;
  dm.renderOrder = 3;
  dm.frustumCulled = false;
  group.add(dm);

  let goldT = 0;
  let near = false;
  let hid = false;
  const api: FarLod = {
    group,
    beamOn: true,
    setNear(n, h) {
      near = n;
      hid = h;
      sil.visible = !n && !h;
      dm.visible = !n && !h;
      beam.visible = !h && api.beamOn;
    },
    update(dt) {
      if (goldT > 0) goldT = Math.max(0, goldT - dt);
      const night = Math.min(1, Math.max(0, GLOBAL_UNIFORMS.uNight.value));
      const k = 0.12 + 0.88 * night;
      const gk = Math.min(1, goldT / 2);
      beamMat.color.setRGB(k * (1 + 0.3 * gk), k * (1 - 0.12 * gk), k * (1 - 0.7 * gk));
      domeMat.color.setScalar(0.04 + 0.5 * night);
      beam.visible = !hid && api.beamOn;
      void near;
    },
    gold(sec) {
      goldT = Math.max(goldT, sec);
    },
    dispose() {
      sil.geometry.dispose();
      beamGeo.dispose();
      beamMat.dispose();
      domeGeo.dispose();
      domeMat.dispose();
      group.removeFromParent();
    },
  };
  api.setNear(false, false);
  return api;
}

/** Open cone along +Y: radius r0 at the base → r1 at h; vertex colours fade c0 → c1 (additive: black = invisible). */
function cone(r0: number, r1: number, h: number, n: number, c0: number, c1: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const rows = 6;
  for (let j = 0; j < rows; j++) {
    const ta = j / rows, tb = (j + 1) / rows;
    const ya = h * ta * ta, yb = h * tb * tb;
    const ra = r0 + (r1 - r0) * ta, rb = r0 + (r1 - r0) * tb;
    const ca = c0 + (c1 - c0) * Math.sqrt(ta), cb = c0 + (c1 - c0) * Math.sqrt(tb);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
      const P = (r: number, y: number, t: number) => pos.push(Math.cos(t) * r, y, Math.sin(t) * r);
      P(ra, ya, a);
      P(ra, ya, b);
      P(rb, yb, b);
      P(ra, ya, a);
      P(rb, yb, b);
      P(rb, yb, a);
      for (const c of [ca, ca, cb, ca, cb, cb]) col.push(c * 0.55, c * 0.62, c * 0.7);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}

/** Hemisphere (radius r): pink at the rim → black at the top. */
function dome(r: number, n: number, rows: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const pink = [1.0, 0.32, 0.62];
  for (let j = 0; j < rows; j++) {
    const ta = (j / rows) * (Math.PI / 2), tb = ((j + 1) / rows) * (Math.PI / 2);
    const fa = Math.pow(1 - j / rows, 2), fb = Math.pow(1 - (j + 1) / rows, 2);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
      const P = (t: number, p: number) => pos.push(Math.cos(t) * Math.cos(p) * r, Math.sin(t) * r, Math.cos(t) * Math.sin(p) * r);
      P(ta, a);
      P(tb, b);
      P(ta, b);
      P(ta, a);
      P(tb, a);
      P(tb, b);
      for (const f of [fa, fb, fa, fa, fb, fb]) col.push(pink[0] * f, pink[1] * f, pink[2] * f);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}
