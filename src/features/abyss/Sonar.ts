import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ShipsSystem } from '../ships/Ships';
import { AB } from './config';
import type { AbyssSystem } from './System';
import { K_CHARGE, K_DECOY, K_MINE } from './Torpedoes';

/**
 * T7-N04 · sonar. Passive (2 Hz): ships (traffic + spawned), hunter subs, torpedoes, decoys within 6 km of your boat,
 * drawn as bearing brackets on the screen (DOM, `fade-cine`, label + range). Active PING: everything within 8 km for 6
 * s (brackets turn hot, echoes come back by range), and every AI warship within 8 km now knows where you are. Deep in
 * the periscope view (below periscope depth) the waterfall display: a scrolling bearing / time trace of the contacts.
 */

const MAXC = 18;
const _p = new THREE.Vector3();

interface Contact {
  kind: 'ship' | 'sub' | 'torp' | 'decoy';
  x: number;
  y: number;
  z: number;
  label: string;
  dist: number;
  bearing: number;
  hot: boolean;
}

export class Sonar {
  pingT = 0;
  count = 0;
  private scanT = 0;
  private contacts: Contact[] = [];
  private root: HTMLDivElement | null = null;
  private els: HTMLDivElement[] = [];
  private texts: string[] = [];
  private fall: HTMLCanvasElement | null = null;
  private fctx: CanvasRenderingContext2D | null = null;
  private fallT = 0;

  constructor(
    private ctx: GameContext,
    private sys: AbyssSystem,
  ) {
    for (let i = 0; i < MAXC; i++) this.contacts.push({ kind: 'ship', x: 0, y: 0, z: 0, label: '', dist: 0, bearing: 0, hot: false });
  }

  private ensureDom(): void {
    if (this.root) return;
    const r = document.createElement('div');
    r.className = 'ab-sonar fade-cine';
    for (let i = 0; i < MAXC; i++) {
      const e = document.createElement('div');
      e.className = 'ab-br';
      e.style.display = 'none';
      r.appendChild(e);
      this.els.push(e);
      this.texts.push('');
    }
    const c = document.createElement('canvas');
    c.className = 'ab-fall fade-cine';
    c.width = 180;
    c.height = 110;
    c.style.display = 'none';
    r.appendChild(c);
    this.fall = c;
    this.fctx = c.getContext('2d');
    document.body.appendChild(r);
    this.root = r;
  }

  ping(at: THREE.Vector3): string {
    this.pingT = AB.pingShowS;
    this.sys.sound.ping();
    this.ctx.events.emit('abyss.ping', { position: at });
    this.scanT = 0;
    this.scan();
    for (let i = 0; i < this.count; i++) this.sys.sound.echo(1.2 + (this.contacts[i].dist / 8000) * 4);
    const n = this.sys.hunters.alert(at, AB.pingRange);
    return `◉ PING · ${this.count} contact${this.count === 1 ? '' : 's'} in ${AB.pingRange / 1000} km${n ? ` · ${n} warship${n > 1 ? 's' : ''} heard you` : ''}`;
  }

  private add(kind: Contact['kind'], x: number, y: number, z: number, label: string, me: THREE.Vector3, range: number, hot: boolean): void {
    if (this.count >= MAXC) return;
    const dx = x - me.x, dz = z - me.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > range || d < 1) return;
    const c = this.contacts[this.count++];
    c.kind = kind;
    c.x = x;
    c.y = y;
    c.z = z;
    c.label = label;
    c.dist = d;
    c.bearing = Math.atan2(dx, dz);
    c.hot = hot;
  }

  private scan(): void {
    this.count = 0;
    const p = this.sys.player;
    if (!p || !this.sys.active) return;
    const me = p.sim.pos;
    const hot = this.pingT > 0;
    const range = hot ? AB.pingRange : AB.passiveRange;
    const S = this.ctx.ships as unknown as ShipsSystem | undefined;
    const o = this.ctx.origin.offset;
    // torpedoes first (the scary ones), then hunters, then ships
    const T = this.sys.torps;
    const D = T.D;
    for (let i = 0; i < T.N; i++) {
      const b = i * 16;
      if (D[b + 12] !== 1) continue;
      const k = D[b + 9];
      if (k === K_CHARGE || k === K_MINE) continue;
      const enemy = D[b + 10] === 1;
      if (k === K_DECOY) this.add('decoy', D[b], D[b + 1], D[b + 2], '🐋 DECOY', me, range, hot);
      else if (enemy) this.add('torp', D[b], D[b + 1], D[b + 2], '⚠ TORPEDO', me, range, true);
    }
    this.sys.hunters.contacts((x, y, z, label) => this.add('sub', x, y, z, label, me, range, hot));
    if (S) {
      for (const r of S.recs) {
        if (r.dead) continue;
        this.add('ship', r.ax - o.x, r.level, r.az - o.z, `${S.specs[r.type].name.toUpperCase()} #${r.id}`, me, range, hot);
      }
    }
  }

  update(realDt: number): void {
    if (this.pingT > 0) this.pingT -= realDt;
    const on = this.sys.active && this.ctx.game.state === 'driving';
    if (!on) {
      if (this.root) this.root.style.display = 'none';
      return;
    }
    this.ensureDom();
    this.root!.style.display = '';
    this.scanT -= realDt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      this.scan();
    }
    // brackets: project every contact (cheap: ≤ 18)
    const cam = this.ctx.engine.camera;
    const W = window.innerWidth, H = window.innerHeight;
    for (let i = 0; i < MAXC; i++) {
      const e = this.els[i];
      if (i >= this.count) {
        if (e.style.display !== 'none') e.style.display = 'none';
        continue;
      }
      const c = this.contacts[i];
      _p.set(c.x, c.y, c.z).project(cam);
      if (_p.z > 1 || Math.abs(_p.x) > 1.1 || Math.abs(_p.y) > 1.1) {
        if (e.style.display !== 'none') e.style.display = 'none';
        continue;
      }
      if (e.style.display === 'none') e.style.display = '';
      e.style.transform = `translate(${((_p.x + 1) * 0.5 * W) | 0}px, ${((1 - _p.y) * 0.5 * H) | 0}px)`;
      const t = `${c.label} · ${c.dist < 1000 ? `${Math.round(c.dist)} m` : `${(c.dist / 1000).toFixed(1)} km`}`;
      if (this.texts[i] !== t) {
        this.texts[i] = t;
        e.textContent = t;
        e.className = `ab-br ab-${c.kind}${c.hot ? ' ab-hot' : ''}`;
      }
    }
    // waterfall: deep, in the periscope view
    const deep = this.sys.cam.mode === 'periscope' && (this.sys.player?.sim.depth ?? 0) > AB.periscope + 6;
    if (this.fall) {
      if (deep !== (this.fall.style.display !== 'none')) this.fall.style.display = deep ? '' : 'none';
      if (deep) this.waterfall(realDt);
    }
  }

  private waterfall(realDt: number): void {
    const g = this.fctx;
    const c = this.fall;
    if (!g || !c) return;
    this.fallT -= realDt;
    if (this.fallT > 0) return;
    this.fallT = 0.25;
    // scroll down one row, write the new row: contacts by relative bearing (−180…180 → 0…w)
    g.drawImage(c, 0, 0, c.width, c.height - 1, 0, 1, c.width, c.height - 1);
    g.fillStyle = 'rgba(0,20,18,1)';
    g.fillRect(0, 0, c.width, 1);
    const yaw = this.sys.player?.sim.yaw ?? 0;
    for (let i = 0; i < this.count; i++) {
      const k = this.contacts[i];
      let rel = k.bearing - yaw;
      rel = Math.atan2(Math.sin(rel), Math.cos(rel));
      const x = ((rel / Math.PI + 1) * 0.5 * c.width) | 0;
      g.fillStyle = k.kind === 'torp' ? '#ff5a4a' : k.hot ? '#d8fff0' : k.kind === 'decoy' ? '#7fd8ff' : '#5fe0a8';
      g.fillRect(x - 1, 0, 3, 1);
    }
    // noise speckle
    g.fillStyle = 'rgba(80,200,160,0.35)';
    for (let n = 0; n < 6; n++) g.fillRect((Math.random() * c.width) | 0, 0, 1, 1);
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
  }
}
