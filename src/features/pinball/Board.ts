import * as THREE from 'three';
import { sharedBasic } from '../../core/materials';
import { setUpdateRange } from '../../core/nogc';

/**
 * T6-N06 · the dot-matrix scoreboard: 128 × 32 orange dots, ONE InstancedMesh (instance colour per dot), redrawn at
 * 12 Hz into a level buffer and uploaded only where dots changed (one update range). A 5 × 7 font (scaled ×1..×3),
 * six little animations (flip, boom, air, drain, jackpot, tilt) + messages, the score while you play and attract mode
 * (title, the session high scores, the crash-test mascot) when nobody is on the table. It narrates you.
 */

export const COLS = 128;
export const ROWS = 32;

const FONT_SRC: Record<string, string> = {
  A: '01110 10001 10001 11111 10001 10001 10001', B: '11110 10001 10001 11110 10001 10001 11110',
  C: '01110 10001 10000 10000 10000 10001 01110', D: '11110 10001 10001 10001 10001 10001 11110',
  E: '11111 10000 10000 11110 10000 10000 11111', F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01110 10001 10000 10111 10001 10001 01111', H: '10001 10001 10001 11111 10001 10001 10001',
  I: '01110 00100 00100 00100 00100 00100 01110', J: '00111 00010 00010 00010 00010 10010 01100',
  K: '10001 10010 10100 11000 10100 10010 10001', L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001', N: '10001 10001 11001 10101 10011 10001 10001',
  O: '01110 10001 10001 10001 10001 10001 01110', P: '11110 10001 10001 11110 10000 10000 10000',
  Q: '01110 10001 10001 10001 10101 10010 01101', R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110', T: '11111 00100 00100 00100 00100 00100 00100',
  U: '10001 10001 10001 10001 10001 10001 01110', V: '10001 10001 10001 10001 10001 01010 00100',
  W: '10001 10001 10001 10101 10101 10101 01010', X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100', Z: '11111 00001 00010 00100 01000 10000 11111',
  '0': '01110 10001 10011 10101 11001 10001 01110', '1': '00100 01100 00100 00100 00100 00100 01110',
  '2': '01110 10001 00001 00010 00100 01000 11111', '3': '11111 00010 00100 00010 00001 10001 01110',
  '4': '00010 00110 01010 10010 11111 00010 00010', '5': '11111 10000 11110 00001 00001 10001 01110',
  '6': '00110 01000 10000 11110 10001 10001 01110', '7': '11111 00001 00010 00100 01000 01000 01000',
  '8': '01110 10001 10001 01110 10001 10001 01110', '9': '01110 10001 10001 01111 00001 00010 01100',
  '!': '00100 00100 00100 00100 00100 00000 00100', '.': '00000 00000 00000 00000 00000 01100 01100',
  ':': '00000 01100 01100 00000 01100 01100 00000', '-': '00000 00000 00000 11111 00000 00000 00000',
  '*': '00000 10101 01110 11111 01110 10101 00000', '?': '01110 10001 00001 00010 00100 00000 00100',
  ' ': '00000 00000 00000 00000 00000 00000 00000',
};
const FONT = new Map<string, Uint8Array>();
for (const k of Object.keys(FONT_SRC)) FONT.set(k, Uint8Array.from(FONT_SRC[k].split(' ').map((r) => parseInt(r, 2))));

export type BoardAnim = 'flip' | 'boom' | 'air' | 'drain' | 'saved' | 'jackpot' | 'tilt' | 'msg' | 'multiball' | 'warning';

export interface BoardInfo {
  playing: boolean;
  score: number;
  mult: number;
  jackpotLit: boolean;
  savers: number;
  high: readonly { name: string; score: number }[];
  broken: boolean;
}

// level colours (HDR: > 1 blooms)
const PAL = [new THREE.Color(0.09, 0.035, 0.012), new THREE.Color(0.55, 0.22, 0.05), new THREE.Color(1.1, 0.48, 0.1), new THREE.Color(2.4, 1.15, 0.3)];
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();

export class Board {
  readonly mesh: THREE.InstancedMesh;
  private readonly buf = new Uint8Array(COLS * ROWS);
  private readonly shown = new Uint8Array(COLS * ROWS).fill(255);
  private acc = 0;
  private t = 0;
  private anim: BoardAnim | null = null;
  private animT = 0;
  private animDur = 0;
  private line1 = '';
  private line2 = '';
  private attractT = 0;
  private low = false;
  // shatter: falling dots
  private fall: Float32Array | null = null;
  private fallT = -1;
  private seed = 1;

  constructor(private pitch: number, private y0: number) {
    const geo = new THREE.CircleGeometry(pitch * 0.42, 6);
    const mat = sharedBasic({ color: 0xffffff, toneMapped: false });
    const im = new THREE.InstancedMesh(geo, mat, COLS * ROWS);
    im.name = 'pinball.board';
    im.userData.owner = 'pinball';
    im.castShadow = false;
    im.receiveShadow = false;
    im.frustumCulled = true; // bounding sphere over every dot (computeBoundingSphere in layout)
    for (let i = 0; i < COLS * ROWS; i++) im.setColorAt(i, PAL[0]);
    this.mesh = im;
    this.layout(false);
  }

  static material(): THREE.Material {
    return sharedBasic({ color: 0xffffff, toneMapped: false });
  }

  /** Dot positions (low = phone: 64 × 16 dots of double size). */
  layout(low: boolean): void {
    this.low = low;
    const im = this.mesh;
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const i = r * COLS + c;
        const keep = !low || (r % 2 === 0 && c % 2 === 0);
        const k = low ? 2.1 : 1;
        _p.set((c - (COLS - 1) / 2 + (low ? 0.5 : 0)) * this.pitch, this.y0 + (ROWS - 1 - r - (low ? 0.5 : 0)) * this.pitch, 0);
        _s.setScalar(keep ? k : 0);
        _m.compose(_p, _q.identity(), _s);
        im.setMatrixAt(i, _m);
      }
    }
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
    im.frustumCulled = true;
    this.shown.fill(255);
    this.fall = null;
    this.fallT = -1;
    im.visible = true;
  }

  play(a: BoardAnim, l1 = '', l2 = '', dur = 2.2): void {
    this.anim = a;
    this.animT = 0;
    this.animDur = dur;
    this.line1 = l1.toUpperCase();
    this.line2 = l2.toUpperCase();
  }

  get busy(): boolean {
    return this.anim !== null;
  }

  /** The backbox died: every dot falls (3.5 s), then the board is dark. */
  shatter(): void {
    if (this.fallT >= 0) return;
    const n = COLS * ROWS;
    const f = (this.fall = new Float32Array(n * 6));
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / COLS), c = i % COLS;
      f[i * 6] = (c - (COLS - 1) / 2) * this.pitch;
      f[i * 6 + 1] = this.y0 + (ROWS - 1 - r) * this.pitch;
      f[i * 6 + 2] = 0;
      f[i * 6 + 3] = (this.rnd() - 0.5) * 14;
      f[i * 6 + 4] = this.rnd() * 10;
      f[i * 6 + 5] = -4 - this.rnd() * 22; // toward the viewer (board −Z faces the table after the group flip)
    }
    this.fallT = 0;
    this.mesh.frustumCulled = false; // dots fly out of the board's sphere
  }

  private rnd(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  update(rdt: number, info: BoardInfo, hz: number): void {
    if (this.fallT >= 0) {
      this.stepFall(rdt);
      return;
    }
    if (info.broken) return;
    this.t += rdt;
    if (this.anim) {
      this.animT += rdt;
      if (this.animT >= this.animDur) this.anim = null;
    }
    this.acc += rdt;
    if (this.acc < 1 / hz) return;
    this.acc = 0;
    this.draw(info);
    this.flush();
  }

  private stepFall(rdt: number): void {
    const f = this.fall;
    if (!f) return;
    this.fallT += rdt;
    const im = this.mesh;
    if (this.fallT > 3.6) {
      im.visible = false;
      this.fall = null;
      return;
    }
    const n = COLS * ROWS;
    const dt = Math.min(0.05, rdt);
    _s.setScalar(Math.max(0, 1 - this.fallT / 3.6) * (this.low ? 2 : 1));
    for (let i = 0; i < n; i++) {
      const o = i * 6;
      f[o + 4] -= 9.81 * dt;
      f[o] += f[o + 3] * dt;
      f[o + 1] += f[o + 4] * dt;
      f[o + 2] += f[o + 5] * dt;
      _p.set(f[o], f[o + 1], f[o + 2]);
      _m.compose(_p, _q.identity(), _s);
      im.setMatrixAt(i, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── drawing ───────────────────────────────
  private clear(): void {
    this.buf.fill(0);
  }

  px(x: number, y: number, l: number): void {
    x |= 0;
    y |= 0;
    if (x < 0 || y < 0 || x >= COLS || y >= ROWS) return;
    const i = y * COLS + x;
    if (l > this.buf[i]) this.buf[i] = l;
  }

  private text(s: string, x: number, y: number, l: number, k = 1): number {
    for (let ci = 0; ci < s.length; ci++) {
      const g = FONT.get(s[ci]) ?? FONT.get('?')!;
      for (let r = 0; r < 7; r++) {
        const bits = g[r];
        if (!bits) continue;
        for (let c = 0; c < 5; c++) {
          if (!(bits & (16 >> c))) continue;
          for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) this.px(x + c * k + a, y + r * k + b, l);
        }
      }
      x += 6 * k;
    }
    return x;
  }

  private width(s: string, k: number): number {
    return s.length * 6 * k - k;
  }

  private center(s: string, y: number, l: number, k = 1): void {
    this.text(s, Math.round((COLS - this.width(s, k)) / 2), y, l, k);
  }

  /** Biggest scale that fits. */
  private big(s: string, y: number, l: number, maxK = 3): void {
    let k = maxK;
    while (k > 1 && this.width(s, k) > COLS - 2) k--;
    const h = 7 * k;
    this.center(s, y < 0 ? Math.round((ROWS - h) / 2) : y, l, k);
  }

  private rect(x0: number, y0: number, x1: number, y1: number, l: number): void {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) this.px(x, y, l);
  }

  private circle(cx: number, cy: number, r: number, l: number): void {
    const n = Math.max(12, Math.round(r * 6));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      this.px(cx + Math.cos(a) * r, cy + Math.sin(a) * r * 0.9, l);
    }
  }

  /** A side-view car (body + cabin + wheels) rotated by `a` around (cx, cy). */
  private car(cx: number, cy: number, a: number, l: number, k = 1): void {
    const c = Math.cos(a), s = Math.sin(a);
    const put = (x: number, y: number) => this.px(cx + (x * c - y * s) * k, cy + (x * s + y * c) * k, l);
    for (let x = -8; x <= 8; x++) for (let y = -1; y <= 2; y++) put(x, y);
    for (let x = -4; x <= 4; x++) for (let y = -4; y <= -2; y++) put(x, y);
    for (const wx of [-5, 5]) for (let i = 0; i < 10; i++) put(wx + Math.cos(i) * 1.6, 3.5 + Math.sin(i) * 1.6);
  }

  /** The Crash Valley mascot: a crash-test dummy head (quartered target face, visor, grin). */
  private mascot(cx: number, cy: number, l: number): void {
    for (let y = -11; y <= 11; y++) {
      for (let x = -12; x <= 12; x++) {
        const d = (x * x) / 144 + (y * y) / 121;
        if (d > 1) continue;
        if (d > 0.78) this.px(cx + x, cy + y, l);
      }
    }
    // the quartered crash-test marker on the forehead
    for (let y = -8; y <= -3; y++) for (let x = -3; x <= 3; x++) if (x * x + (y + 5.5) * (y + 5.5) <= 10 && (x < 0) === (y < -5)) this.px(cx + x, cy + y, l);
    // eyes + grin
    this.rect(cx - 7, cy - 1, cx - 4, cy, l);
    this.rect(cx + 4, cy - 1, cx + 7, cy, l);
    for (let x = -6; x <= 6; x++) this.px(cx + x, cy + 5 + Math.round((x * x) / 18) * -1 + 1, l);
  }

  private draw(info: BoardInfo): void {
    this.clear();
    const a = this.anim;
    if (a) {
      this.drawAnim(a, this.animT, info);
      return;
    }
    if (info.playing) {
      this.text('SCORE', 2, 1, 1);
      if (info.mult > 1) this.text(`X${info.mult}`, 34, 1, 3);
      if (info.jackpotLit) this.text('JACKPOT LIT', 60, 1, (this.t * 3) % 2 < 1 ? 3 : 1);
      else this.text(`SAVE ${info.savers}`, 92, 1, 1);
      const s = fmt(info.score);
      this.big(s, 11, 3, 3);
      return;
    }
    // attract: title (scroll) → high scores → mascot
    this.attractT += 1 / 12;
    const ph = Math.floor(this.attractT / 6) % 3;
    if (ph === 0) {
      const msg = 'PINBALL VALLEY * CRASH VALLEY * YOUR CAR IS THE BALL * ';
      const w = this.width(msg, 2);
      const off = Math.floor((this.attractT * 40) % (w + 6));
      this.text(msg, COLS - off, 9, 3, 2);
      this.text(msg, COLS - off + w + 6, 9, 3, 2);
    } else if (ph === 1) {
      this.center('HIGH SCORES', 1, 2);
      const h = info.high;
      if (!h.length) this.center('NOBODY YET', 14, 3);
      for (let i = 0; i < Math.min(3, h.length); i++) {
        this.text(`${i + 1} ${h[i].name}`, 8, 10 + i * 8, 3);
        const sc = fmt(h[i].score);
        this.text(sc, COLS - 6 - this.width(sc, 1), 10 + i * 8, 2);
      }
    } else {
      this.mascot(20, 16, 3);
      this.text('DRIVE IN', 44, 6, 2);
      this.text('HOLD SPACE', 44, 15, 3);
      this.text('Q E FLIP', 44, 24, 2);
    }
  }

  private drawAnim(a: BoardAnim, t: number, info: BoardInfo): void {
    const blink = (t * 4) % 2 < 1;
    switch (a) {
      case 'flip':
        this.car(30, 16, t * 7, 3, 1.4);
        this.big('FLIP!', 9, 3, 2);
        this.text(this.line1, 70, 24, 2);
        break;
      case 'boom': {
        const r = t * 46;
        this.circle(64, 16, r, 3);
        this.circle(64, 16, r * 0.66, 2);
        for (let i = 0; i < 40; i++) {
          const ang = i * 2.4 + t, rr = (i % 7) * 3 + r * 0.4;
          this.px(64 + Math.cos(ang) * rr, 16 + Math.sin(ang) * rr * 0.8, 1 + (i % 3));
        }
        if (t > 0.35) this.big('BOOM', -1, blink ? 3 : 2, 3);
        break;
      }
      case 'air': {
        const k = Math.min(1, t / 1.2);
        for (let i = 0; i < 40 * k; i++) {
          const x = 4 + i * 3;
          const y = 26 - Math.sin((i / 40) * Math.PI) * 22;
          this.px(x, y, 1);
        }
        const i = 40 * k;
        this.car(4 + i * 3, 26 - Math.sin((i / 40) * Math.PI) * 22, t * 2, 3);
        this.center('NICE AIR', 2, 3, 2);
        this.center(this.line1, 20, 3, 1);
        break;
      }
      case 'drain':
      case 'saved': {
        const y = Math.min(28, t * t * 22);
        this.circle(64, y, 3, 3);
        this.big(a === 'saved' ? 'BALL SAVED' : 'DRAIN!', 4, blink ? 3 : 2, 2);
        if (this.line1) this.center(this.line1, 23, 2);
        break;
      }
      case 'jackpot':
        for (let i = 0; i < 16; i++) {
          const ang = (i / 16) * Math.PI * 2 + t;
          for (let r = 4; r < 70; r += 3) if (((r + t * 40) | 0) % 9 < 3) this.px(64 + Math.cos(ang) * r, 16 + Math.sin(ang) * r * 0.5, 1);
        }
        this.big('JACKPOT', 3, blink ? 3 : 2, 3);
        this.center(this.line1, 25, 3);
        break;
      case 'tilt':
        if (blink) this.rect(0, 0, COLS - 1, ROWS - 1, 1);
        this.big('T I L T', -1, 3, 3);
        break;
      case 'warning':
        this.big('WARNING', 3, blink ? 3 : 1, 3);
        this.center(this.line1 || 'DANGER OF TILT', 25, 2);
        break;
      case 'multiball':
        for (let i = 0; i < 6; i++) this.car(10 + i * 22, 22 + Math.sin(t * 6 + i) * 3, Math.sin(t * 3 + i) * 0.6, 2);
        this.big('MULTIBALL', 1, blink ? 3 : 2, 2);
        break;
      default:
        this.big(this.line1, this.line2 ? 2 : -1, 3, 3);
        if (this.line2) this.center(this.line2, 24, 2);
    }
    void info;
  }

  private flush(): void {
    const im = this.mesh;
    const col = im.instanceColor;
    if (!col) return;
    const b = this.buf, s = this.shown;
    let lo = -1, hi = -1;
    if (this.low) {
      // 64 × 16: each kept dot shows the brightest of its 2 × 2 block
      for (let r = 0; r < ROWS; r += 2) {
        for (let c = 0; c < COLS; c += 2) {
          const i = r * COLS + c;
          const l = Math.max(b[i], b[i + 1], b[i + COLS], b[i + COLS + 1]);
          if (s[i] === l) continue;
          s[i] = l;
          im.setColorAt(i, PAL[l]);
          if (lo < 0) lo = i;
          hi = i;
        }
      }
    } else {
      for (let i = 0; i < b.length; i++) {
        const l = b[i];
        if (s[i] === l) continue;
        s[i] = l;
        im.setColorAt(i, PAL[l]);
        if (lo < 0) lo = i;
        hi = i;
      }
    }
    if (lo >= 0) setUpdateRange(col, (hi - lo + 1) * 3, lo * 3);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

function fmt(n: number): string {
  const s = String(Math.max(0, Math.floor(n)));
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += '.';
    out += s[i];
  }
  return out;
}
