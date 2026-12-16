import * as THREE from 'three';

/**
 * G04 · Crate faces drawn once on a canvas (no assets): 'wood' = pine planks in a dark frame with a diagonal brace,
 * nail heads and a faded FRAGILE stencil; 'tnt' = red-painted planks, a black / yellow hazard band and a big TNT
 * stencil. Cached per look (shared by every crate of that look).
 */
const cache = new Map<string, THREE.CanvasTexture>();

export function crateTexture(look: 'wood' | 'tnt'): THREE.Texture {
  const hit = cache.get(look);
  if (hit) return hit;
  const S = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const g = cv.getContext('2d');
  if (!g) {
    const t = new THREE.CanvasTexture(cv);
    cache.set(look, t);
    return t;
  }
  const tnt = look === 'tnt';
  const base = tnt ? '#c9322c' : '#c99760';
  const dark = tnt ? '#7d1712' : '#7c5230';
  const light = tnt ? '#e24b3f' : '#ddb07a';
  // planks (5 horizontal boards with grain)
  g.fillStyle = base;
  g.fillRect(0, 0, S, S);
  let seed = tnt ? 99 : 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const boards = 5;
  for (let b = 0; b < boards; b++) {
    const y0 = (b * S) / boards;
    const h = S / boards;
    g.fillStyle = b % 2 ? light : base;
    g.globalAlpha = 0.35;
    g.fillRect(0, y0, S, h);
    g.globalAlpha = 1;
    g.strokeStyle = dark;
    g.globalAlpha = 0.18;
    g.lineWidth = 1;
    for (let k = 0; k < 7; k++) {
      const yy = y0 + 3 + rnd() * (h - 6);
      g.beginPath();
      g.moveTo(0, yy);
      for (let x = 0; x <= S; x += 32) g.lineTo(x, yy + Math.sin(x * 0.05 + k) * 1.6);
      g.stroke();
    }
    g.globalAlpha = 0.85;
    g.fillStyle = dark;
    g.fillRect(0, y0 + h - 2, S, 2);
    g.globalAlpha = 1;
  }
  // frame + diagonal brace
  const f = 24;
  g.fillStyle = dark;
  g.fillRect(0, 0, S, f);
  g.fillRect(0, S - f, S, f);
  g.fillRect(0, 0, f, S);
  g.fillRect(S - f, 0, f, S);
  g.fillStyle = tnt ? '#a8261f' : '#a87645';
  g.fillRect(3, 3, S - 6, f - 6);
  g.fillRect(3, S - f + 3, S - 6, f - 6);
  g.fillRect(3, 3, f - 6, S - 6);
  g.fillRect(S - f + 3, 3, f - 6, S - 6);
  if (!tnt) {
    g.save();
    g.translate(S / 2, S / 2);
    g.rotate(-Math.PI / 4);
    g.fillStyle = dark;
    g.fillRect(-S * 0.66, -13, S * 1.32, 26);
    g.fillStyle = '#b07e4c';
    g.fillRect(-S * 0.66, -10, S * 1.32, 20);
    g.restore();
  }
  // nail heads
  g.fillStyle = '#3a3a40';
  for (const [x, y] of [[12, 12], [S - 12, 12], [12, S - 12], [S - 12, S - 12], [S / 2, 12], [S / 2, S - 12], [12, S / 2], [S - 12, S / 2]]) {
    g.beginPath();
    g.arc(x, y, 3.2, 0, Math.PI * 2);
    g.fill();
  }
  if (tnt) {
    // hazard band + stencil
    const by = S * 0.36;
    const bh = S * 0.28;
    g.fillStyle = '#ffd23a';
    g.fillRect(f, by, S - 2 * f, bh);
    g.save();
    g.beginPath();
    g.rect(f, by, S - 2 * f, bh);
    g.clip();
    g.fillStyle = '#1f1f24';
    for (let x = -bh; x < S; x += 30) {
      g.beginPath();
      g.moveTo(x, by + bh);
      g.lineTo(x + 15, by + bh);
      g.lineTo(x + 15 + bh, by);
      g.lineTo(x + bh, by);
      g.closePath();
      g.fill();
    }
    g.restore();
    g.fillStyle = 'rgba(255,255,255,0.94)';
    g.strokeStyle = '#1f1f24';
    g.lineWidth = 6;
    g.font = '900 74px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.strokeText('TNT', S / 2, S / 2 + 2);
    g.fillText('TNT', S / 2, S / 2 + 2);
  } else {
    g.save();
    g.translate(S * 0.5, S * 0.72);
    g.rotate(-0.08);
    g.globalAlpha = 0.55;
    g.fillStyle = '#9b2f25';
    g.font = '800 22px system-ui, sans-serif';
    g.textAlign = 'center';
    g.fillText('FRAGILE', 0, 0);
    g.globalAlpha = 1;
    g.restore();
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  cache.set(look, t);
  return t;
}
