import type { ElementKind, Ending, RoadSpec } from './Path';

/**
 * T2-N15 · Share codes: a road spec as `sr1.<base64url>` (≤ ~2 kB for 4 km): control points quantised to 0.5 m and
 * delta-encoded as zigzag varints, rolls in degrees (delta), elements, ending, kicker angle, 'into' target. Paved
 * roads (a point every 4 m) keep every 3rd point and are rebuilt through the spline. ABSOLUTE coordinates.
 */

const KINDS: ElementKind[] = ['loop', 'corkscrew', 'gap', 'boost'];
const ENDS: Ending[] = ['kicker', 'wall', 'into', 'none'];

class W {
  b: number[] = [];
  u(v: number): void {
    v = Math.max(0, Math.floor(v));
    while (v >= 128) {
      this.b.push((v & 127) | 128);
      v = Math.floor(v / 128);
    }
    this.b.push(v);
  }
  i(v: number): void {
    v = Math.round(v);
    this.u(v >= 0 ? v * 2 : -v * 2 - 1);
  }
}

class R {
  p = 0;
  constructor(private b: Uint8Array) {}
  u(): number {
    let v = 0, m = 1;
    for (;;) {
      if (this.p >= this.b.length) throw new Error('short');
      const c = this.b[this.p++];
      v += (c & 127) * m;
      if (c < 128) return v;
      m *= 128;
    }
  }
  i(): number {
    const v = this.u();
    return v & 1 ? -(v + 1) / 2 : v / 2;
  }
}

export function encodeSpec(spec: RoadSpec): string {
  const w = new W();
  w.u(1); // version
  let ctrl = spec.ctrl;
  let rolls = spec.rolls;
  let raw = !!spec.raw;
  const n0 = Math.floor(ctrl.length / 3);
  if (raw && n0 > 120) {
    // keep every 3rd point (+ the last): the spline rebuilds the rest
    const c: number[] = [];
    const r: number[] = [];
    for (let i = 0; i < n0; i++) {
      if (i % 3 !== 0 && i !== n0 - 1) continue;
      c.push(ctrl[i * 3], ctrl[i * 3 + 1], ctrl[i * 3 + 2]);
      if (rolls) r.push(rolls[i]);
    }
    ctrl = c;
    rolls = rolls ? r : undefined;
    raw = false;
  }
  const hasRoll = !!rolls && rolls.length === ctrl.length / 3 && rolls.every((x) => Number.isFinite(x));
  w.u((raw ? 1 : 0) | (hasRoll ? 2 : 0) | (spec.into ? 4 : 0) | (spec.kickDeg !== undefined ? 8 : 0));
  w.u(Math.max(0, ENDS.indexOf(spec.ending)));
  if (spec.kickDeg !== undefined) w.u(Math.round(spec.kickDeg));
  if (spec.into) {
    w.i(spec.into.x);
    w.i(spec.into.y);
    w.i(spec.into.z);
  }
  w.u(spec.elements.length);
  for (const e of spec.elements) {
    w.u(Math.max(0, KINDS.indexOf(e.kind)));
    w.u(Math.round(Math.max(0, Math.min(1, e.at)) * 1000));
    w.u(Math.round(e.len ?? 0));
    w.u(Math.round(e.r ?? 0));
  }
  const n = Math.floor(ctrl.length / 3);
  w.u(n);
  let px = 0, py = 0, pz = 0, pr = 0;
  for (let i = 0; i < n; i++) {
    const x = Math.round(ctrl[i * 3] * 2), y = Math.round(ctrl[i * 3 + 1] * 2), z = Math.round(ctrl[i * 3 + 2] * 2);
    w.i(x - px);
    w.i(y - py);
    w.i(z - pz);
    px = x;
    py = y;
    pz = z;
    if (hasRoll) {
      const r = Math.round(((rolls![i] ?? 0) * 180) / Math.PI);
      w.i(r - pr);
      pr = r;
    }
  }
  let s = '';
  for (const c of w.b) s += String.fromCharCode(c);
  return 'sr1.' + btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeSpec(code: string): RoadSpec | string {
  const m = /^sr1\.([A-Za-z0-9_-]+)$/.exec(code.trim());
  if (!m) return 'error: not a sky-road code (sr1.…)';
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const r = new R(bytes);
    if (r.u() !== 1) return 'error: unknown code version';
    const fl = r.u();
    const ending = ENDS[r.u()] ?? 'kicker';
    const kickDeg = fl & 8 ? r.u() : undefined;
    const into = fl & 4 ? { x: r.i(), y: r.i(), z: r.i() } : null;
    const ne = r.u();
    const elements: RoadSpec['elements'] = [];
    for (let i = 0; i < ne && i < 64; i++) {
      const kind = KINDS[r.u()] ?? 'boost';
      const at = r.u() / 1000;
      const len = r.u();
      const rr = r.u();
      elements.push({ kind, at, len: len || undefined, r: rr || undefined });
    }
    const n = r.u();
    if (n < 2 || n > 5000) return 'error: bad code';
    const ctrl: number[] = [];
    const rolls: number[] = [];
    let px = 0, py = 0, pz = 0, pr = 0;
    for (let i = 0; i < n; i++) {
      px += r.i();
      py += r.i();
      pz += r.i();
      ctrl.push(px / 2, py / 2, pz / 2);
      if (fl & 2) {
        pr += r.i();
        rolls.push((pr * Math.PI) / 180);
      }
    }
    return { ctrl, rolls: fl & 2 ? rolls : undefined, raw: !!(fl & 1), elements, ending, into, kickDeg };
  } catch {
    return 'error: broken code';
  }
}
