import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { SiteShared } from './Showroom';
import { SHOWROOM } from './config';

/** S04 · Geometry + materials shared by every showroom site (created once, disposed with the feature). */

const _c = new THREE.Color();

/** Merges axis-aligned boxes with vertex colours (glow > 1 = brighter than white: the hall's light panels). */
export class BoxMerger {
  private geos: THREE.BufferGeometry[] = [];

  add(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, glow = 1, part = 0): void {
    const g = new THREE.BoxGeometry(Math.max(0.01, sx), Math.max(0.01, sy), Math.max(0.01, sz));
    g.translate(cx, cy, cz);
    paint(g, color, glow, part);
    this.geos.push(g);
  }

  addGeo(g: THREE.BufferGeometry, color: number, glow = 1, part = 0): void {
    paint(g, color, glow, part);
    this.geos.push(g);
  }

  build(): THREE.BufferGeometry {
    const out = mergeGeometries(this.geos) ?? new THREE.BufferGeometry();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    out.computeBoundingSphere();
    return out;
  }
}

function paint(g: THREE.BufferGeometry, color: number, glow: number, part: number): void {
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  const n = g.getAttribute('position').count;
  g.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array(n).fill(part), 1));
  const a = new Float32Array(n * 3);
  _c.setHex(color);
  for (let i = 0; i < n; i++) {
    a[i * 3] = _c.r * glow;
    a[i * 3 + 1] = _c.g * glow;
    a[i * 3 + 2] = _c.b * glow;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
}

/** A bright interior: the vertex colour also feeds a little emissive, so the hall reads lit even in its own shadow. */
function glowMaterial(k: number): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.05 });
  m.onBeforeCompile = (s) => {
    s.fragmentShader = s.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>\n  totalEmissiveRadiance += vColor.rgb * ${k.toFixed(3)} + max(vColor.rgb - 1.0, 0.0) * 1.6;`,
    );
  };
  m.customProgramCacheKey = () => `showroom-glow-${k.toFixed(3)}`;
  return m;
}

/**
 * The hall shell of ONE site: the glow material + a shadow-depth twin, both discarding the parts whose bit is set in
 * `hide.value` (bit p = shell part p: roof, walls, mezzanine, booth knocked down). Same program for every site.
 */
export function shellMaterials(hide: { value: number }): { mat: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial } {
  const decl = 'attribute float aPart;\nvarying float vPart;\n';
  const cut = 'if (vPart > 0.5 && mod(floor(uHide / exp2(vPart) + 0.001), 2.0) > 0.5) discard;\n';
  const vert = (src: string) => decl + src.replace('#include <begin_vertex>', '#include <begin_vertex>\n  vPart = aPart;');
  const frag = (src: string) => 'uniform float uHide;\nvarying float vPart;\n' + src.replace('#include <clipping_planes_fragment>', cut + '#include <clipping_planes_fragment>');
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.05 });
  mat.onBeforeCompile = (s) => {
    s.uniforms.uHide = hide;
    s.vertexShader = vert(s.vertexShader);
    s.fragmentShader = frag(s.fragmentShader).replace(
      '#include <emissivemap_fragment>',
      '#include <emissivemap_fragment>\n  totalEmissiveRadiance += vColor.rgb * 0.22 + max(vColor.rgb - 1.0, 0.0) * 1.6;',
    );
  };
  mat.customProgramCacheKey = () => 'showroom-shell';
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = (s) => {
    s.uniforms.uHide = hide;
    s.vertexShader = vert(s.vertexShader);
    s.fragmentShader = frag(s.fragmentShader);
  };
  depth.customProgramCacheKey = () => 'showroom-shell-depth';
  return { mat, depth };
}

export function createShared(): SiteShared {
  const shellMat = shellMaterials({ value: 0 }).mat; // warm-up twin of every site's shell material (same program)
  const paneMat = new THREE.MeshStandardMaterial({
    color: 0xbfe8f0, transparent: true, opacity: 0.26, roughness: 0.04, metalness: 0.55, depthWrite: false, side: THREE.DoubleSide,
  });
  const paneGeo = new THREE.BoxGeometry(1, 1, 0.06);
  // platform: white drum, coral spokes (they show the turn), aqua LED skirt, darker top disc
  const R = SHOWROOM.platformD / 2;
  const pm = new BoxMerger();
  pm.addGeo(new THREE.CylinderGeometry(R, R + 0.05, 0.25, 40).translate(0, 0.125, 0), 0xf4f1ea, 1);
  pm.addGeo(new THREE.CylinderGeometry(R - 0.25, R - 0.25, 0.02, 40).translate(0, 0.255, 0), 0x3a3f4a, 1);
  for (let i = 0; i < 3; i++) {
    const g = new THREE.BoxGeometry(2 * R - 0.6, 0.02, 0.16).rotateY((i * Math.PI) / 3).translate(0, 0.27, 0);
    pm.addGeo(g, 0xff7a6b, 1.2);
  }
  pm.addGeo(new THREE.CylinderGeometry(R + 0.08, R + 0.08, 0.05, 40, 1, true).translate(0, 0.04, 0), 0x9ff0ff, 2.2);
  const platGeo = pm.build();
  const platMat = glowMaterial(0.18);
  const doorGeo = new THREE.BoxGeometry(0.12, 1, 1);
  const doorMat = new THREE.MeshStandardMaterial({ color: 0xc9d3db, roughness: 0.4, metalness: 0.6 });
  return { shellMat, paneMat, paneGeo, platGeo, platMat, doorGeo, doorMat };
}

export function disposeShared(s: SiteShared): void {
  s.shellMat.dispose();
  s.paneMat.dispose();
  s.paneGeo.dispose();
  s.platGeo.dispose();
  s.platMat.dispose();
  s.doorGeo.dispose();
  s.doorMat.dispose();
}

/** Neon name sign: glowing script on a transparent canvas (generated, no assets). */
export function makeSignTexture(name: string): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 1024;
  cv.height = 164;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, cv.width, cv.height);
  // dark backing rail
  g.fillStyle = 'rgba(20,22,34,0.82)';
  roundRect(g, 6, 18, cv.width - 12, cv.height - 36, 26);
  g.fill();
  const text = name.toUpperCase();
  let size = 92;
  g.font = `900 ${size}px "Trebuchet MS", "Segoe UI", sans-serif`;
  while (g.measureText(text).width > cv.width - 90 && size > 30) {
    size -= 4;
    g.font = `900 ${size}px "Trebuchet MS", "Segoe UI", sans-serif`;
  }
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const cx = cv.width / 2, cy = cv.height / 2 + 4;
  // glow passes (pink), then the hot white core
  g.shadowColor = '#ff4fa3';
  for (const blur of [38, 22, 10]) {
    g.shadowBlur = blur;
    g.strokeStyle = '#ff6fb8';
    g.lineWidth = 9;
    g.strokeText(text, cx, cy);
  }
  g.shadowBlur = 8;
  g.shadowColor = '#ffd1ea';
  g.fillStyle = '#fff4fb';
  g.fillText(text, cx, cy);
  // aqua underline tube
  g.shadowColor = '#5cf2ff';
  g.shadowBlur = 18;
  g.strokeStyle = '#a8fbff';
  g.lineWidth = 6;
  g.beginPath();
  g.moveTo(80, cv.height - 30);
  g.lineTo(cv.width - 80, cv.height - 30);
  g.stroke();
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
