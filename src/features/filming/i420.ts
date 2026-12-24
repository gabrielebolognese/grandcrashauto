/**
 * FR-0029 · a frame as read from the GPU (RGBA, bottom row first) → I420 (planar Y, U, V; rows top-down), full range
 * BT.601: the numbers a JPEG holds, so ffmpeg takes the frame as it is (no flip, no colour conversion) and a fast
 * take has the colours of a classic one. 12 bits per pixel instead of 32 cross from the page to the recorder.
 * w and h are even. PURE: it runs in the frame worker from its own source text (`toI420.toString()`): no outer names.
 */
export function toI420(src: Uint8Array, w: number, h: number, out: Uint8Array): void {
  const hw = w >> 1;
  const uOff = w * h;
  const vOff = uOff + hw * (h >> 1);
  for (let y = 0; y < h; y += 2) {
    // picture rows y and y + 1 are the source's rows h - 1 - y and h - 2 - y
    let a = (h - 1 - y) * w * 4;
    let b = (h - 2 - y) * w * 4;
    let ya = y * w;
    let yb = ya + w;
    let c = (y >> 1) * hw;
    for (let x = 0; x < w; x += 2) {
      const r0 = src[a], g0 = src[a + 1], b0 = src[a + 2];
      const r1 = src[a + 4], g1 = src[a + 5], b1 = src[a + 6];
      const r2 = src[b], g2 = src[b + 1], b2 = src[b + 2];
      const r3 = src[b + 4], g3 = src[b + 5], b3 = src[b + 6];
      out[ya] = (77 * r0 + 150 * g0 + 29 * b0 + 128) >> 8;
      out[ya + 1] = (77 * r1 + 150 * g1 + 29 * b1 + 128) >> 8;
      out[yb] = (77 * r2 + 150 * g2 + 29 * b2 + 128) >> 8;
      out[yb + 1] = (77 * r3 + 150 * g3 + 29 * b3 + 128) >> 8;
      // chroma: the 2 × 2 block's mean
      const r = r0 + r1 + r2 + r3, g = g0 + g1 + g2 + g3, bl = b0 + b1 + b2 + b3;
      // (+ 511, not 512: pure red / blue stay at 255 instead of wrapping to 0)
      out[uOff + c] = ((-43 * r - 85 * g + 128 * bl + 511) >> 10) + 128;
      out[vOff + c] = ((128 * r - 107 * g - 21 * bl + 511) >> 10) + 128;
      a += 8;
      b += 8;
      ya += 2;
      yb += 2;
      c++;
    }
  }
}
