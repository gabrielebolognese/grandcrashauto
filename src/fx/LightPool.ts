import * as THREE from 'three';

/**
 * A fixed set of PointLights created ONCE at init and kept in the scene at intensity 0 (never added/removed at
 * runtime: that would recompile every lit shader). Each frame, effects submit light requests (explosion flashes,
 * fire glows); the strongest N get a real light, the rest stay emissive-only.
 * Borrowers (police light bars, …) queue with `borrow()`: they rank below EVERY fx request and only take a slot the
 * fx left free (at most `maxBorrow` per frame). Borrow requests made after this frame's `end()` count for the next one.
 */

const MAX_REQ = 24;
const MAX_EXT = 8;

export class LightPool {
  readonly lights: THREE.PointLight[] = [];
  private n = 0;
  private reqX = new Float32Array(MAX_REQ);
  private reqY = new Float32Array(MAX_REQ);
  private reqZ = new Float32Array(MAX_REQ);
  private reqI = new Float32Array(MAX_REQ);
  private reqR = new Float32Array(MAX_REQ);
  private reqG = new Float32Array(MAX_REQ);
  private reqB = new Float32Array(MAX_REQ);
  private reqD = new Float32Array(MAX_REQ);
  private order = new Int32Array(MAX_REQ);
  // borrowers: x y z intensity r g b distance per request
  private ext = new Float32Array(MAX_EXT * 8);
  private extN = 0;
  /** Borrowed slots handed out by the last end(). */
  lent = 0;

  constructor(scene: THREE.Scene, count: number) {
    for (let i = 0; i < count; i++) {
      const l = new THREE.PointLight(0xffc080, 0, 60, 2);
      l.name = 'fx-light-' + i;
      l.castShadow = false;
      l.position.set(0, -1000, 0);
      scene.add(l);
      this.lights.push(l);
    }
  }

  begin(): void {
    this.n = 0;
  }

  request(x: number, y: number, z: number, intensity: number, r: number, g: number, b: number, distance: number): void {
    if (intensity <= 0.01) return;
    let i = this.n;
    if (i >= MAX_REQ) {
      // replace the weakest request if this one is stronger
      let w = 0;
      for (let k = 1; k < MAX_REQ; k++) if (this.reqI[k] < this.reqI[w]) w = k;
      if (this.reqI[w] >= intensity) return;
      i = w;
    } else this.n++;
    this.reqX[i] = x;
    this.reqY[i] = y;
    this.reqZ[i] = z;
    this.reqI[i] = intensity;
    this.reqR[i] = r;
    this.reqG[i] = g;
    this.reqB[i] = b;
    this.reqD[i] = distance;
  }

  /** A low-priority light for this frame (LOCAL); the strongest borrowers win the slots fx left free. */
  borrow(x: number, y: number, z: number, intensity: number, r: number, g: number, b: number, distance: number): void {
    if (!(intensity > 0.01) || !Number.isFinite(x + y + z)) return;
    const e = this.ext;
    let i = this.extN;
    if (i >= MAX_EXT) {
      let w = 0;
      for (let k = 1; k < MAX_EXT; k++) if (e[k * 8 + 3] < e[w * 8 + 3]) w = k;
      if (e[w * 8 + 3] >= intensity) return;
      i = w;
    } else this.extN++;
    const o = i * 8;
    e[o] = x;
    e[o + 1] = y;
    e[o + 2] = z;
    e[o + 3] = intensity;
    e[o + 4] = r;
    e[o + 5] = g;
    e[o + 6] = b;
    e[o + 7] = distance;
  }

  end(maxBorrow = 1): void {
    const n = this.n;
    for (let i = 0; i < n; i++) this.order[i] = i;
    // partial selection sort: strongest first (n is tiny)
    const m = Math.min(n, this.lights.length);
    for (let a = 0; a < m; a++) {
      let best = a;
      for (let b = a + 1; b < n; b++) if (this.reqI[this.order[b]] > this.reqI[this.order[best]]) best = b;
      const t = this.order[a];
      this.order[a] = this.order[best];
      this.order[best] = t;
    }
    for (let k = 0; k < this.lights.length; k++) {
      const l = this.lights[k];
      if (k < m) {
        const i = this.order[k];
        l.position.set(this.reqX[i], this.reqY[i], this.reqZ[i]);
        l.intensity = this.reqI[i];
        l.color.setRGB(this.reqR[i], this.reqG[i], this.reqB[i]);
        l.distance = this.reqD[i];
      } else {
        l.intensity = 0;
      }
    }
    // borrowers fill the free slots, strongest first (selection over a tiny list; picked ones are zeroed)
    const e = this.ext;
    let lent = 0;
    for (let k = m; k < this.lights.length && lent < maxBorrow; k++) {
      let best = -1;
      for (let j = 0; j < this.extN; j++) if (e[j * 8 + 3] > 0 && (best < 0 || e[j * 8 + 3] > e[best * 8 + 3])) best = j;
      if (best < 0) break;
      const o = best * 8;
      const l = this.lights[k];
      l.position.set(e[o], e[o + 1], e[o + 2]);
      l.intensity = e[o + 3];
      l.color.setRGB(e[o + 4], e[o + 5], e[o + 6]);
      l.distance = e[o + 7];
      e[o + 3] = 0;
      lent++;
    }
    this.lent = lent;
    this.extN = 0;
  }

  /** Origin shift: pending borrow requests are LOCAL. */
  shift(dx: number, dz: number): void {
    for (let j = 0; j < this.extN; j++) {
      this.ext[j * 8] -= dx;
      this.ext[j * 8 + 2] -= dz;
    }
  }

  off(): void {
    this.extN = 0;
    this.lent = 0;
    for (const l of this.lights) l.intensity = 0;
  }

  dispose(): void {
    for (const l of this.lights) {
      l.removeFromParent();
      l.dispose();
    }
    this.lights.length = 0;
  }
}
