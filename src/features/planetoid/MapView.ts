import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { Planet } from './Planet';

const _u = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

export interface MapViewSource {
  readonly planet: Planet | null;
  readonly ringCount: number;
  readonly ringN: THREE.Vector3;
  readonly cracked: boolean;
}

/**
 * T2-N14 · the map on a planet (U02's `mapHooks.view`): an orthographic view of the planet from straight above you
 * (you in the middle, your heading up), the roads as great circles (the far side faint), the lake, the buildings, the
 * kickers, the debris ring as an ellipse with its shard count, Twin's moon where it hangs. A starfield behind. No tiles.
 */
export class MapView {
  private stars: Float32Array;

  constructor(
    private ctx: GameContext,
    private src: MapViewSource,
  ) {
    this.stars = new Float32Array(240);
    for (let i = 0; i < this.stars.length; i++) this.stars[i] = Math.random();
  }

  draw(g: CanvasRenderingContext2D, W: number, H: number, t: number): boolean {
    const p = this.src.planet;
    if (!p) return false;
    const C = p.centre;
    const R = p.def.R;
    // the frame: up = your radial, screen-up = your heading on the tangent plane
    const pos = this.ctx.engine.camera.position;
    const me = this.ctx.game.mode === 'car' && this.ctx.vehicle.active ? this.ctx.vehicle.state.position : pos;
    _u.subVectors(me, C);
    const dist = _u.length();
    if (dist < 1) _u.set(0, 1, 0);
    else _u.divideScalar(dist);
    const fw = this.ctx.game.mode === 'car' && this.ctx.vehicle.active ? this.ctx.vehicle.state.forward : this.ctx.engine.camera.getWorldDirection(_q);
    _f.copy(fw).addScaledVector(_u, -fw.dot(_u));
    if (_f.lengthSq() < 1e-4) _f.set(1, 0, 0).addScaledVector(_u, -_u.x);
    _f.normalize();
    _r.crossVectors(_f, _u); // screen right
    const disc = Math.min(W, H) * 0.3;
    const k = disc / R;
    const cx = W / 2, cy = H / 2;
    const proj = (v: THREE.Vector3): { x: number; y: number; z: number } => ({ x: cx + v.dot(_r) * k, y: cy - v.dot(_f) * k, z: v.dot(_u) });
    // space
    g.fillStyle = '#05060f';
    g.fillRect(0, 0, W, H);
    for (let i = 0; i < this.stars.length; i += 3) {
      const a = 0.35 + 0.65 * Math.abs(Math.sin(t * 0.0013 * (1 + this.stars[i + 2]) + i));
      g.fillStyle = `rgba(255,255,255,${(a * 0.8).toFixed(2)})`;
      g.fillRect(this.stars[i] * W, this.stars[i + 1] * H, 1.5, 1.5);
    }
    // the ring behind (far half), the planet, the ring in front
    this.ringHalf(g, proj, R, false);
    const grd = g.createRadialGradient(cx - disc * 0.3, cy - disc * 0.35, disc * 0.1, cx, cy, disc);
    grd.addColorStop(0, '#9ed27a');
    grd.addColorStop(0.75, '#4f9a5a');
    grd.addColorStop(1, '#2a5a3a');
    g.fillStyle = grd;
    g.beginPath();
    g.arc(cx, cy, disc, 0, Math.PI * 2);
    g.fill();
    if (this.src.cracked) {
      g.strokeStyle = 'rgba(255,120,40,0.9)';
      g.lineWidth = 3;
      g.beginPath();
      g.arc(cx, cy, disc, 0, Math.PI * 2);
      g.stroke();
    }
    // lake
    const L = p.shape.lake;
    if (L.r > 0) {
      _p.set(L.x, L.y, L.z).multiplyScalar(R);
      const s = proj(_p);
      if (s.z > -R * 0.2) {
        g.fillStyle = s.z > 0 ? '#2aa3c4' : 'rgba(42,163,196,0.35)';
        g.beginPath();
        g.arc(s.x, s.y, Math.max(3, L.r * R * k * Math.max(0.3, s.z / R)), 0, Math.PI * 2);
        g.fill();
      }
    }
    // roads: 3 great circles, front solid, back faint
    for (let which = 0; which < 3; which++) {
      let prev: { x: number; y: number; z: number } | null = null;
      for (let i = 0; i <= 96; i++) {
        Planet.circle(which, (i / 96) * Math.PI * 2, _p);
        _p.multiplyScalar(R);
        const s = proj(_p);
        if (prev) {
          const front = s.z > 0 && prev.z > 0;
          g.strokeStyle = front ? 'rgba(74,77,87,0.95)' : 'rgba(74,77,87,0.18)';
          g.lineWidth = front ? 3 : 1.5;
          g.beginPath();
          g.moveTo(prev.x, prev.y);
          g.lineTo(s.x, s.y);
          g.stroke();
        }
        prev = s;
      }
    }
    // buildings + kickers (front only)
    for (const b of p.buildings) {
      if (!b.alive) continue;
      const s = proj(b.c);
      if (s.z <= 0) continue;
      g.fillStyle = '#fff4e0';
      g.fillRect(s.x - 2, s.y - 2, 4, 4);
    }
    for (const kk of p.kickers) {
      const s = proj(_p.copy(kk.up).multiplyScalar(R));
      if (s.z <= 0) continue;
      g.fillStyle = kk.kind === 'launcher' ? '#ff5a8a' : kk.kind === 'orbit' ? '#ffc23a' : '#ff8a3a';
      g.beginPath();
      g.arc(s.x, s.y, 5, 0, Math.PI * 2);
      g.fill();
    }
    this.ringHalf(g, proj, R, true);
    // the moon
    const m = p.moon;
    if (m) {
      const s = proj(m.off);
      const mr = Math.max(4, m.shape.R * k);
      g.fillStyle = s.z > 0 ? '#b8b2cc' : 'rgba(184,178,204,0.4)';
      g.beginPath();
      g.arc(s.x, s.y, mr, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#fff';
      g.font = '600 12px system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText('moon', s.x, s.y - mr - 6);
    }
    // you (always the centre: you are on top), altitude
    const alt = Math.max(0, dist - R);
    const ys = cy - Math.min(disc * 0.25, alt * k * 0.2);
    g.save();
    g.translate(cx, ys);
    g.fillStyle = '#ff3a6a';
    g.strokeStyle = '#fff';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(0, -11);
    g.lineTo(8, 8);
    g.lineTo(0, 4);
    g.lineTo(-8, 8);
    g.closePath();
    g.fill();
    g.stroke();
    g.restore();
    g.fillStyle = '#fff';
    g.font = '700 16px system-ui, sans-serif';
    g.textAlign = 'center';
    g.fillText(`${p.def.icon} ${p.def.name} · R ${R} m${alt > 8 ? ` · ${Math.round(alt)} m up` : ''}`, cx, cy + disc + 34);
    g.font = '500 13px system-ui, sans-serif';
    g.fillStyle = 'rgba(255,255,255,0.7)';
    g.fillText(this.src.ringCount ? `💫 ${this.src.ringCount} shards in orbit` : '"earth" goes back', cx, cy + disc + 54);
    return true;
  }

  /** The debris ring (≈ 1.35 R circle in the ring plane) as an ellipse: one half behind the planet, one in front. */
  private ringHalf(g: CanvasRenderingContext2D, proj: (v: THREE.Vector3) => { x: number; y: number; z: number }, R: number, front: boolean): void {
    const n = this.src.ringCount;
    if (!n) return;
    const N = this.src.ringN;
    const e1 = _q.copy(Math.abs(N.y) < 0.95 ? _p.set(0, 1, 0) : _p.set(1, 0, 0)).cross(N).normalize();
    const e2 = new THREE.Vector3().crossVectors(N, e1);
    const a = Math.min(0.85, 0.25 + n / 1500);
    for (const rk of [1.2, 1.35, 1.5]) {
      g.strokeStyle = `rgba(255,236,200,${(a * (rk === 1.35 ? 1 : 0.5)).toFixed(2)})`;
      g.lineWidth = rk === 1.35 ? 2.5 : 1;
      let prev: { x: number; y: number; z: number } | null = null;
      for (let i = 0; i <= 72; i++) {
        const th = (i / 72) * Math.PI * 2;
        _p.copy(e1).multiplyScalar(Math.cos(th) * R * rk).addScaledVector(e2, Math.sin(th) * R * rk);
        const s = proj(_p);
        if (prev && (s.z >= 0) === front) {
          g.beginPath();
          g.moveTo(prev.x, prev.y);
          g.lineTo(s.x, s.y);
          g.stroke();
        }
        prev = s;
      }
    }
  }
}
