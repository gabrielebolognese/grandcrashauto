/**
 * O03 · Naive surface nets over a signed distance function (negative inside): one vertex per sign-changing cell (the
 * mean of its edge crossings), one quad per sign-changing grid edge, wound outward (checked against the edge's sign).
 * Sliced: a generator that yields every few x-slabs while sampling. Used for Skull Island (caves / tunnels a
 * heightfield cannot hold): fine grid for the look, coarse grid for the trimesh collider.
 */
export interface NetMesh {
  positions: Float32Array;
  indices: Uint32Array;
}

export function* surfaceNets(
  sdf: (x: number, y: number, z: number) => number,
  min: readonly [number, number, number],
  max: readonly [number, number, number],
  cell: number,
): Generator<void, NetMesh, void> {
  const nx = Math.ceil((max[0] - min[0]) / cell) + 1;
  const ny = Math.ceil((max[1] - min[1]) / cell) + 1;
  const nz = Math.ceil((max[2] - min[2]) / cell) + 1;
  const V = new Float32Array(nx * ny * nz);
  const at = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  for (let k = 0; k < nz; k++) {
    const z = min[2] + k * cell;
    for (let j = 0; j < ny; j++) {
      const y = min[1] + j * cell;
      for (let i = 0; i < nx; i++) V[at(i, j, k)] = sdf(min[0] + i * cell, y, z);
    }
    if (k % 3 === 2) yield;
  }
  // vertices
  const cx = nx - 1;
  const cy = ny - 1;
  const cz = nz - 1;
  const cellV = new Int32Array(cx * cy * cz).fill(-1);
  const pos: number[] = [];
  const cat = (i: number, j: number, k: number) => i + cx * (j + cy * k);
  const corner = new Float32Array(8);
  for (let k = 0; k < cz; k++) {
    for (let j = 0; j < cy; j++)
      for (let i = 0; i < cx; i++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const v = V[at(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1))];
          corner[c] = v;
          if (v < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0;
        let sy = 0;
        let sz = 0;
        let n = 0;
        // 12 edges: pairs of corners differing in one bit
        for (let a = 0; a < 8; a++)
          for (let bit = 1; bit < 8; bit <<= 1) {
            if (a & bit) continue;
            const b = a | bit;
            const va = corner[a];
            const vb = corner[b];
            if (va < 0 === vb < 0) continue;
            const t = va / (va - vb);
            sx += (a & 1) + (bit === 1 ? t : 0);
            sy += ((a >> 1) & 1) + (bit === 2 ? t : 0);
            sz += ((a >> 2) & 1) + (bit === 4 ? t : 0);
            n++;
          }
        cellV[cat(i, j, k)] = pos.length / 3;
        pos.push(min[0] + (i + sx / n) * cell, min[1] + (j + sy / n) * cell, min[2] + (k + sz / n) * cell);
      }
    if (k % 6 === 5) yield;
  }
  // quads: one per sign-changing edge, between the 4 cells around it
  const idx: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, nx0: number, ny0: number, nz0: number) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    // winding: the triangle normal must point along (nx0, ny0, nz0) (outward = toward the positive side)
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const ux = pos[b * 3] - ax, uy = pos[b * 3 + 1] - ay, uz = pos[b * 3 + 2] - az;
    const vx = pos[c * 3] - ax, vy = pos[c * 3 + 1] - ay, vz = pos[c * 3 + 2] - az;
    const tx = uy * vz - uz * vy;
    const ty = uz * vx - ux * vz;
    const tz = ux * vy - uy * vx;
    if (tx * nx0 + ty * ny0 + tz * nz0 >= 0) idx.push(a, b, c, a, c, d);
    else idx.push(a, c, b, a, d, c);
  };
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const v0 = V[at(i, j, k)];
        const in0 = v0 < 0;
        // x edge
        if (i < cx && j > 0 && k > 0 && j < cy && k < cz && in0 !== V[at(i + 1, j, k)] < 0) {
          const s = in0 ? 1 : -1;
          quad(cellV[cat(i, j - 1, k - 1)], cellV[cat(i, j, k - 1)], cellV[cat(i, j, k)], cellV[cat(i, j - 1, k)], s, 0, 0);
        }
        // y edge
        if (j < cy && i > 0 && k > 0 && i < cx && k < cz && in0 !== V[at(i, j + 1, k)] < 0) {
          const s = in0 ? 1 : -1;
          quad(cellV[cat(i - 1, j, k - 1)], cellV[cat(i, j, k - 1)], cellV[cat(i, j, k)], cellV[cat(i - 1, j, k)], 0, s, 0);
        }
        // z edge
        if (k < cz && i > 0 && j > 0 && i < cx && j < cy && in0 !== V[at(i, j, k + 1)] < 0) {
          const s = in0 ? 1 : -1;
          quad(cellV[cat(i - 1, j - 1, k)], cellV[cat(i, j - 1, k)], cellV[cat(i, j, k)], cellV[cat(i - 1, j, k)], 0, 0, s);
        }
      }
    if (k % 8 === 7) yield;
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}
