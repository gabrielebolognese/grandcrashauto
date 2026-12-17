import type { Field } from './Field';

/**
 * T8-N12 · the two armies as one SoA (LOCAL x / y / z, velocity, state, seed) plus the blocks they belong to. Blocks
 * are the only things the battle "AI" moves (an anchor = the block's front-centre + a facing); each soldier keeps a
 * formation slot (su = lateral offset, sv = depth behind the front row) and springs toward it, pairs up at the front
 * (Melee.ts), flees, flies, lies. Soldiers are allocated contiguously per block at deploy (no free list: a battle
 * never grows), the render (Render.ts) draws them from the same arrays.
 */

/** CPU state. */
export const ST = { none: 0, form: 1, fight: 2, fallen: 3, fly: 4, flee: 5, cheer: 6, hunt: 7, down: 8, shoot: 9 } as const;
/** GPU pose (iB.w). */
export const MODE = { hidden: 0, run: 1, stand: 2, fight: 3, shoot: 4, fallen: 5, flee: 6, fly: 7, cheer: 8 } as const;
/** Unit types. */
export const UNIT = { shield: 0, spear: 1, archer: 2, cavalry: 3 } as const;
export const SIDE_NAMES = ['iron', 'ember'] as const;

/** Block state. */
export const BS = { hold: 0, march: 1, charge: 2, fight: 3, rout: 4, back: 5, crescent: 6, bang: 7, hunt: 8, cheer: 9, gone: 10 } as const;

export interface Block {
  id: number;
  side: number;
  unit: number;
  /** Anchor = front-centre (LOCAL), facing (unit), anchor velocity. */
  ax: number;
  az: number;
  fx: number;
  fz: number;
  vx: number;
  vz: number;
  state: number;
  /** Seconds in this state. */
  st: number;
  cols: number;
  rows: number;
  first: number;
  count: number;
  total: number;
  alive: number;
  morale: number;
  /** Banner: 0 up → 1 down (dropped / routed). */
  banner: number;
  bannerDrop: boolean;
  /** Enemy block id this block marches on (−1 none, −2 = the player). */
  target: number;
  /** Contact (any pair formed) happened. */
  contact: boolean;
  /** Truce crescent slot (LOCAL). */
  tx: number;
  tz: number;
  /** Extent: half width (m), depth (m). */
  hw: number;
  depth: number;
  /** Deploy pose (field u, v) for resets. */
  u0: number;
  v0: number;
  /** Morale hit from the player (for rout reports). */
  shotT: number;
  /** Next target pick (sim clock). */
  pick: number;
  /** An enemy block is close: its soldiers look for fights. */
  near: boolean;
  /** Initial facing (rout = away from it). */
  f0x: number;
  f0z: number;
  /** Next dust puff behind the running block (sim clock). */
  dustT: number;
}

export function fract(v: number): number {
  return v - Math.floor(v);
}

/** Cheap per-person hash → 0..1. */
export function hash1(i: number, salt: number): number {
  const s = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

export class Army {
  readonly cap: number;
  top = 0;
  /** Live soldiers per side (standing + fighting + fleeing: not fallen / flying / gone). */
  readonly up = [0, 0];
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly z: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  readonly yaw: Float32Array;
  readonly seed: Float32Array;
  readonly su: Float32Array;
  readonly sv: Float32Array;
  readonly tm: Float32Array;
  readonly end: Float32Array;
  readonly soot: Float32Array;
  readonly side: Uint8Array;
  readonly unit: Uint8Array;
  readonly blk: Uint8Array;
  readonly st: Uint8Array;
  readonly mode: Uint8Array;
  readonly urgent: Uint8Array;
  readonly foe: Int32Array;
  readonly next: Int32Array;
  readonly cell: Int32Array;
  blocks: Block[] = [];
  /** Lateral half-width of the main line (m), per side the rear field-u of the archers. */
  lineHalf = 100;
  readonly rearU = [0, 0];
  readonly frontU = [0, 0];
  // the dead (FIFO: the oldest fade when there are too many)
  private bodies: Int32Array;
  private bHead = 0;
  private bN = 0;

  constructor(cap: number, bodiesKeep: number) {
    this.cap = cap;
    this.x = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.z = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.yaw = new Float32Array(cap);
    this.seed = new Float32Array(cap);
    this.su = new Float32Array(cap);
    this.sv = new Float32Array(cap);
    this.tm = new Float32Array(cap);
    this.end = new Float32Array(cap);
    this.soot = new Float32Array(cap);
    this.side = new Uint8Array(cap);
    this.unit = new Uint8Array(cap);
    this.blk = new Uint8Array(cap);
    this.st = new Uint8Array(cap);
    this.mode = new Uint8Array(cap);
    this.urgent = new Uint8Array(cap);
    this.foe = new Int32Array(cap).fill(-1);
    this.next = new Int32Array(cap).fill(-1);
    this.cell = new Int32Array(cap).fill(-1);
    this.bodies = new Int32Array(Math.max(16, bodiesKeep));
  }

  /** Lay both armies out on the field: n per side. t = sim clock (born times). */
  deploy(F: Field, n: number, gap: number): void {
    this.clear();
    const nShield = Math.max(4, Math.round((n * 0.5) / 4));
    const nSpear = Math.max(3, Math.round((n * 0.15) / 4));
    const nArch = Math.max(3, Math.round((n * 0.25) / 3));
    const nCav = Math.max(1, Math.round((n * 0.1) / 2));
    const sp = 1.5;
    const sCols = Math.max(2, Math.round(Math.sqrt(nShield * 1.25)));
    const sRows = Math.ceil(nShield / sCols);
    const bw = sCols * sp;
    const gapB = 14;
    const lineW = 4 * bw + 3 * gapB;
    this.lineHalf = lineW / 2;
    const pRows = 3;
    const pCols = Math.ceil(nSpear / pRows);
    const pSp = bw / pCols;
    const aRows = 3;
    const aCols = Math.ceil(nArch / aRows);
    const aSp = Math.max(0.9, lineW / aCols);
    let wedgeRows = 1;
    while (wedgeRows * wedgeRows < nCav) wedgeRows++;
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? -1 : 1;
      // field u of the spear front; deeper = farther from the centre
      const front = sign * (gap / 2);
      const fx = s === 0 ? F.ax : -F.ax, fz = s === 0 ? F.az : -F.az;
      this.frontU[s] = front;
      const spearDepth = pRows * 1.3;
      const shieldFront = front + sign * (spearDepth + 2.5);
      const shieldDepth = sRows * sp;
      const archFront = shieldFront + sign * (shieldDepth + 14);
      for (let k = 0; k < 4; k++) {
        const v = (k - 1.5) * (bw + gapB);
        this.addBlock(F, s, UNIT.spear, front, v, fx, fz, pCols, pRows, pSp, 1.3, nSpear, false);
        this.addBlock(F, s, UNIT.shield, shieldFront, v, fx, fz, sCols, sRows, sp, sp, nShield, false);
      }
      for (let k = 0; k < 3; k++) {
        this.addBlock(F, s, UNIT.archer, archFront + sign * k * (aRows * 1.8 + 5), 0, fx, fz, aCols, aRows, aSp, 1.8, nArch, false);
      }
      this.rearU[s] = archFront + sign * 3 * (aRows * 1.8 + 5);
      for (const w of [-1, 1]) {
        this.addBlock(F, s, UNIT.cavalry, front + sign * 8, w * (this.lineHalf + 36), fx, fz, wedgeRows * 2 - 1, wedgeRows, 2.6, 3.2, nCav, true);
      }
    }
  }

  private addBlock(F: Field, side: number, unit: number, u: number, v: number, fx: number, fz: number, cols: number, rows: number, sp: number, sd: number, n: number, wedge: boolean): void {
    const id = this.blocks.length;
    const ax = F.wx(u, v), az = F.wz(u, v);
    const b: Block = {
      id, side, unit, ax, az, fx, fz, vx: 0, vz: 0, state: BS.hold, st: 0, cols, rows, first: this.top, count: 0, total: 0,
      alive: 0, morale: 1, banner: 0, bannerDrop: false, target: -1, contact: false, tx: ax, tz: az,
      hw: (cols * sp) / 2, depth: rows * sd, u0: u, v0: v, shotT: -99, pick: 0, near: false, f0x: fx, f0z: fz, dustT: 0,
    };
    const rx = -fz, rz = fx;
    let placed = 0;
    for (let r = 0; r < rows && placed < n; r++) {
      const inRow = wedge ? r * 2 + 1 : cols;
      for (let c = 0; c < inRow && placed < n && this.top < this.cap; c++) {
        const i = this.top++;
        const su = wedge ? (c - r) * sp : (c - (cols - 1) / 2) * sp;
        const sv = r * sd;
        const sd2 = hash1(i, side * 7 + 3);
        // a little disorder: nobody stands on a perfect lattice
        const jx = (hash1(i, 11) - 0.5) * sp * 0.25, jz = (hash1(i, 13) - 0.5) * sd * 0.25;
        this.su[i] = su + jx;
        this.sv[i] = sv + jz;
        const x = ax + rx * this.su[i] - fx * this.sv[i];
        const z = az + rz * this.su[i] - fz * this.sv[i];
        this.x[i] = x;
        this.z[i] = z;
        this.y[i] = F.ground(x, z);
        this.vx[i] = 0;
        this.vy[i] = 0;
        this.vz[i] = 0;
        this.yaw[i] = Math.atan2(fx, fz);
        this.seed[i] = sd2;
        this.side[i] = side;
        this.unit[i] = unit;
        this.blk[i] = id;
        this.st[i] = ST.form;
        this.mode[i] = MODE.stand;
        this.tm[i] = 0;
        this.end[i] = 0;
        this.soot[i] = 0;
        this.foe[i] = -1;
        this.urgent[i] = 1;
        this.up[side]++;
        placed++;
      }
    }
    b.count = placed;
    b.total = placed;
    b.alive = placed;
    this.blocks.push(b);
  }

  /** Slot target of soldier i (LOCAL) → out. */
  slot(i: number, out: { x: number; z: number }): void {
    const b = this.blocks[this.blk[i]];
    const rx = -b.fz, rz = b.fx;
    out.x = b.ax + rx * this.su[i] - b.fx * this.sv[i];
    out.z = b.az + rz * this.su[i] - b.fz * this.sv[i];
  }

  /** Is soldier i standing (can fight / be paired / is counted)? */
  standing(i: number): boolean {
    const s = this.st[i];
    return s === ST.form || s === ST.fight || s === ST.hunt || s === ST.shoot || s === ST.cheer || s === ST.flee || s === ST.down;
  }

  /** Remove from the standing count (falls / flies / gone). */
  private leave(i: number): void {
    if (!this.standing(i)) return;
    const s = this.side[i];
    this.up[s]--;
    const b = this.blocks[this.blk[i]];
    b.alive--;
    const f = this.foe[i];
    if (f >= 0) {
      if (this.foe[f] === i) {
        this.foe[f] = -1;
        if (this.st[f] === ST.fight) {
          this.st[f] = ST.form;
          this.urgent[f] = 1;
        }
      }
      this.foe[i] = -1;
    }
  }

  /** Soldier i falls dead where he stands (lies `fade` s). */
  fall(i: number, t: number, fade: number, push = 0, dirX = 0, dirZ = 0): void {
    this.leave(i);
    this.st[i] = ST.fallen;
    this.mode[i] = MODE.fallen;
    this.vx[i] = dirX * push;
    this.vz[i] = dirZ * push;
    this.vy[i] = 0;
    this.end[i] = t + fade;
    if (push > 0) this.yaw[i] = Math.atan2(dirX, dirZ);
    this.urgent[i] = 1;
    this.addBody(i, t);
  }

  /** Soldier i flies (ballistic, the GPU draws the arc; lands dead). */
  fly(i: number, vx: number, vy: number, vz: number): void {
    this.leave(i);
    this.st[i] = ST.fly;
    this.mode[i] = MODE.fly;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.end[i] = 0;
    this.urgent[i] = 1;
  }

  /** Gone at once (a C03 body took him, vaporised). */
  kill(i: number): void {
    this.leave(i);
    this.st[i] = ST.none;
    this.mode[i] = MODE.hidden;
    this.urgent[i] = 1;
  }

  /** A fallen body joins the FIFO; when full, the oldest starts fading. */
  addBody(i: number, t: number): void {
    const B = this.bodies, cap = B.length;
    if (this.bN === cap) {
      const old = B[this.bHead];
      if (this.st[old] === ST.fallen && (this.end[old] === 0 || this.end[old] > t + 1.5)) {
        this.end[old] = t + 1.5;
        this.urgent[old] = 1;
      }
      B[this.bHead] = i;
      this.bHead = (this.bHead + 1) % cap;
    } else {
      B[(this.bHead + this.bN) % cap] = i;
      this.bN++;
    }
  }

  clear(): void {
    for (let i = 0; i < this.top; i++) {
      this.st[i] = ST.none;
      this.mode[i] = MODE.hidden;
      this.urgent[i] = 1;
      this.foe[i] = -1;
    }
    this.top = 0;
    this.up[0] = 0;
    this.up[1] = 0;
    this.blocks = [];
    this.bHead = 0;
    this.bN = 0;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.top; i++) {
      this.x[i] -= dx;
      this.z[i] -= dz;
    }
    for (const b of this.blocks) {
      b.ax -= dx;
      b.az -= dz;
      b.tx -= dx;
      b.tz -= dz;
    }
  }
}
