import * as THREE from 'three';
import type { MallLayout } from './gen';
import { mixHex } from './shell';

/**
 * T5-N05 · the sign atlas (one CanvasTexture per mall): white lamp cell, the GALLERIA wordmark, one sign per shop
 * (name on the shop's colour). Layout matches shell.ts `atlasCell`. Phones get half the resolution.
 */
export function makeAtlas(m: MallLayout, phone: boolean): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const W = phone ? 1024 : 2048, H = W / 2;
  const cw = W / 8, ch = H / 16;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#1d2029';
  g.fillRect(0, 0, W, H);
  // lamp cell
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, cw, ch);
  // wordmark (cols 4..7, rows 0..3)
  {
    const x0 = W / 2, y0 = 0, w = W / 2, h = ch * 4;
    const grad = g.createLinearGradient(x0, y0, x0, y0 + h);
    grad.addColorStop(0, '#ffb38a');
    grad.addColorStop(1, '#ff7a6b');
    g.fillStyle = grad;
    g.fillRect(x0, y0, w, h);
    g.strokeStyle = '#fff4e0';
    g.lineWidth = h * 0.05;
    g.strokeRect(x0 + h * 0.08, y0 + h * 0.08, w - h * 0.16, h - h * 0.16);
    g.fillStyle = '#fff4e0';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `900 ${Math.round(h * 0.52)}px "Trebuchet MS", "Arial Black", sans-serif`;
    const title = m.kind === 'flagship' ? 'GALLERIA' : m.name.toUpperCase();
    fitText(g, title, x0 + w / 2, y0 + h * 0.47, w * 0.86, h * 0.52, 900);
    g.font = `700 ${Math.round(h * 0.13)}px "Trebuchet MS", sans-serif`;
    g.fillText(m.kind === 'flagship' ? '★  64 SHOPS · FOOD COURT · OPEN LATE  ★' : '★  SHOPS · FOOD · PARKING  ★', x0 + w / 2, y0 + h * 0.82);
  }
  // shop signs
  m.shops.forEach((s, i) => {
    const col = i % 8, row = 4 + Math.floor(i / 8);
    if (row > 15) return;
    const x = col * cw, y = row * ch;
    g.fillStyle = hex(mixHex(s.color, 0x1d2029, 0.25));
    g.fillRect(x, y, cw, ch);
    g.fillStyle = hex(mixHex(s.color, 0xffffff, 0.6));
    g.fillRect(x, y + ch - ch * 0.08, cw, ch * 0.08);
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    fitText(g, s.name, x + cw / 2, y + ch * 0.46, cw * 0.9, ch * 0.62, 800);
  });
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}

function fitText(g: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, size: number, weight: number): void {
  let s = Math.round(size);
  g.font = `${weight} ${s}px "Trebuchet MS", "Arial Black", sans-serif`;
  const w = g.measureText(text).width;
  if (w > maxW) {
    s = Math.max(8, Math.floor((s * maxW) / w));
    g.font = `${weight} ${s}px "Trebuchet MS", "Arial Black", sans-serif`;
  }
  g.fillText(text, x, y);
}

function hex(c: number): string {
  return `#${c.toString(16).padStart(6, '0')}`;
}
